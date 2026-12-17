import { createTool } from '@anvia/core'
import { z } from 'zod'
import type { MemoryStore, ScheduleReminderFn, ToolDeps } from '../types.js'

/**
 * Maximum schedules allowed in a single `set_reminder` tool call.
 * Sized to cover a full month of daily reminders while staying safely inside
 * the agent's 2048-token output budget (including reasoning tokens + per-date
 * notes) and capping per-call DB/BullMQ write amplification.
 */
export const MAX_REMINDER_BATCH = 31

export const reminderScheduleItemSchema = z.object({
  remindAt: z
    .string()
    .datetime({ offset: true })
    .describe('ISO 8601 datetime with offset, e.g. 2026-09-12T15:00:00+07:00'),
  note: z
    .string()
    .max(200)
    .optional()
    .describe('Optional short per-date note appended to the shared reminder text')
})

export const setReminderSchedulesSchema = z
  .array(reminderScheduleItemSchema)
  .min(1)
  .max(MAX_REMINDER_BATCH)
  .describe(`One or more reminder schedules (max ${MAX_REMINDER_BATCH} per call)`)

export const setReminderOutputSchema = z.object({
  count: z.number().int().min(1),
  reminders: z.array(
    z.object({
      reminderId: z.string(),
      remindAt: z.string()
    })
  )
})

export type ReminderScheduleItem = z.infer<typeof reminderScheduleItemSchema>
export type SetReminderBatchResult = z.infer<typeof setReminderOutputSchema>

/**
 * Validate every item before writing anything (validate-all-before-write) and
 * deduplicate exact `(timestamp, text)` pairs within the same batch.
 */
export function prepareReminderBatch(
  text: string,
  schedules: readonly ReminderScheduleItem[],
  nowMs = Date.now()
): Array<{ text: string; remindAt: Date }> {
  const baseText = text.trim()
  if (!baseText) throw new Error('Reminder text must not be empty')
  if (schedules.length === 0) throw new Error('At least one schedule is required')
  if (schedules.length > MAX_REMINDER_BATCH) {
    throw new Error(`Too many schedules: max ${MAX_REMINDER_BATCH} per call`)
  }

  const seen = new Set<string>()
  const prepared: Array<{ text: string; remindAt: Date }> = []

  for (const item of schedules) {
    const when = new Date(item.remindAt)
    if (Number.isNaN(when.getTime())) throw new Error(`Invalid datetime: ${item.remindAt}`)
    if (when.getTime() < nowMs) throw new Error(`remindAt is in the past: ${item.remindAt}`)
    const note = item.note?.trim()
    const finalText = note ? `${baseText}\n${note}` : baseText
    const dedupKey = `${when.getTime()}\0${finalText}`
    if (seen.has(dedupKey)) continue
    seen.add(dedupKey)
    prepared.push({ text: finalText, remindAt: when })
  }

  return prepared
}

export async function executeSetReminderBatch(
  deps: { store: MemoryStore; scheduleReminder?: ScheduleReminderFn },
  params: {
    telegramUserId: string
    chatId: string
    text: string
    schedules: readonly ReminderScheduleItem[]
    nowMs?: number
  }
): Promise<SetReminderBatchResult> {
  const entries = prepareReminderBatch(params.text, params.schedules, params.nowMs)
  const reminders: Array<{ reminderId: string; remindAt: string }> = []

  for (const entry of entries) {
    const reminder = await deps.store.createReminder({
      telegramUserId: params.telegramUserId,
      chatId: params.chatId,
      text: entry.text,
      remindAt: entry.remindAt
    })
    if (deps.scheduleReminder) {
      await deps.scheduleReminder({
        reminderId: reminder.id,
        chatId: params.chatId,
        telegramUserId: params.telegramUserId,
        text: entry.text,
        deliverAt: reminder.remindAt
      })
    }
    reminders.push({
      reminderId: reminder.id,
      remindAt: reminder.remindAt.toISOString()
    })
  }

  return { count: reminders.length, reminders }
}

/**
 * chatId is NOT part of the LLM-facing schema. The host binds the trusted
 * chatId (from the Telegram update) at factory time — the model cannot
 * redirect reminders to another chat.
 */
export function createSetReminderTool(
  { store, scheduleReminder }: ToolDeps,
  trustedChatId: string,
  trustedTelegramUserId?: string
) {
  return createTool({
    name: 'set_reminder',
    description:
      `Schedule one or more reminders for the user in their current chat (up to ${MAX_REMINDER_BATCH} per call). ` +
      'Put shared message content in "text" and list ISO 8601 datetimes with timezone offset in "schedules" (with an optional short "note" per date).',
    inputSchema: z.object({
      telegramUserId: z.string().describe('Numeric Telegram user id'),
      text: z.string().min(1).describe('Shared reminder text'),
      schedules: setReminderSchedulesSchema
    }),
    outputSchema: setReminderOutputSchema,
    execute: async ({ telegramUserId, text, schedules }) => {
      const boundUserId = trustedTelegramUserId || telegramUserId
      if (!/^\d+$/.test(boundUserId)) throw new Error('telegramUserId must be numeric')
      const result = await executeSetReminderBatch(
        { store, scheduleReminder },
        {
          telegramUserId: boundUserId,
          chatId: trustedChatId,
          text,
          schedules
        }
      )
      console.log(
        `[tool] set_reminder OK count=${result.count} first=${result.reminders[0]?.remindAt ?? '-'} chat=${trustedChatId} user=${boundUserId} scheduled`
      )
      return result
    }
  })
}
