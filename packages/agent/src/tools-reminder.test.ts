import { describe, expect, it, vi } from 'vitest'
import {
  MAX_REMINDER_BATCH,
  createSetReminderTool,
  executeSetReminderBatch,
  prepareReminderBatch,
  setReminderSchedulesSchema
} from './tools/set-reminder.js'
import type { MemoryStore, ScheduleReminderFn } from './types.js'

const BASE_NOW = new Date('2026-12-17T14:00:00.000Z').getTime()

function mockStore(): MemoryStore {
  let seq = 0
  return {
    resolveUserByTelegramId: vi.fn(async () => ({ id: 'u-1' })),
    createMemory: vi.fn(),
    searchVectors: vi.fn(async () => []),
    listMemories: vi.fn(async () => ({ total: 0, memories: [] })),
    getMemory: vi.fn(async () => null),
    updateMemoryStatus: vi.fn(async () => null),
    createReminder: vi.fn(async (input) => ({
      id: `rem-${++seq}`,
      remindAt: input.remindAt
    }))
  }
}

describe('prepareReminderBatch', () => {
  it('appends non-empty note to shared text and ignores whitespace-only note', () => {
    const entries = prepareReminderBatch(
      '  Niat qadha puasa  ',
      [
        { remindAt: '2026-12-18T21:00:00+07:00', note: 'puasa Sabtu, 19 Des' },
        { remindAt: '2026-12-19T21:00:00+07:00', note: '   ' },
        { remindAt: '2026-12-20T21:00:00+07:00' }
      ],
      BASE_NOW
    )
    expect(entries).toEqual([
      { text: 'Niat qadha puasa\npuasa Sabtu, 19 Des', remindAt: new Date('2026-12-18T21:00:00+07:00') },
      { text: 'Niat qadha puasa', remindAt: new Date('2026-12-19T21:00:00+07:00') },
      { text: 'Niat qadha puasa', remindAt: new Date('2026-12-20T21:00:00+07:00') }
    ])
  })

  it('deduplicates exact (timestamp, finalText) entries within the same batch', () => {
    const entries = prepareReminderBatch(
      'Minum obat',
      [
        { remindAt: '2026-12-18T21:00:00+07:00' },
        { remindAt: '2026-12-18T14:00:00Z' }, // same instant, same text
        { remindAt: '2026-12-18T21:00:00+07:00', note: 'dosis malam' } // same instant, different text
      ],
      BASE_NOW
    )
    expect(entries).toHaveLength(2)
    expect(entries[0]?.text).toBe('Minum obat')
    expect(entries[1]?.text).toBe('Minum obat\ndosis malam')
  })

  it('enforces MAX_REMINDER_BATCH = 31 in both helper and Zod schema', () => {
    expect(MAX_REMINDER_BATCH).toBe(31)
    const ok31 = Array.from({ length: 31 }, (_, i) => ({
      remindAt: new Date(BASE_NOW + (i + 1) * 86_400_000).toISOString()
    }))
    expect(setReminderSchedulesSchema.safeParse(ok31).success).toBe(true)
    expect(prepareReminderBatch('Harian', ok31, BASE_NOW)).toHaveLength(31)

    const tooMany32 = [
      ...ok31,
      { remindAt: new Date(BASE_NOW + 32 * 86_400_000).toISOString() }
    ]
    expect(setReminderSchedulesSchema.safeParse(tooMany32).success).toBe(false)
    expect(() => prepareReminderBatch('Harian', tooMany32, BASE_NOW)).toThrow(/max 31/)
  })
})

describe('executeSetReminderBatch & set_reminder tool', () => {
  it('validates all schedules before writing anything (no partial writes on past date)', async () => {
    const store = mockStore()
    const scheduleReminder = vi.fn<ScheduleReminderFn>(async () => {})

    await expect(
      executeSetReminderBatch(
        { store, scheduleReminder },
        {
          telegramUserId: '111',
          chatId: '222',
          text: 'Tes atomik',
          schedules: [
            { remindAt: '2026-12-18T21:00:00+07:00' },
            { remindAt: '2026-12-17T20:00:00+07:00' } // before BASE_NOW (21:00 WIB)
          ],
          nowMs: BASE_NOW
        }
      )
    ).rejects.toThrow(/in the past/)

    expect(store.createReminder).not.toHaveBeenCalled()
    expect(scheduleReminder).not.toHaveBeenCalled()
  })

  it('creates and schedules a 22-item batch with compact output and enforces trusted user/chat ids', async () => {
    const store = mockStore()
    const scheduleReminder = vi.fn<ScheduleReminderFn>(async () => {})
    const tool = createSetReminderTool(
      { store, embed: async () => [], scheduleReminder },
      'chat-trusted',
      '11111'
    )

    const futureBase = Date.now() + 86_400_000
    const schedules = Array.from({ length: 22 }, (_, i) => ({
      remindAt: new Date(futureBase + i * 86_400_000).toISOString(),
      note: i === 21 ? 'Hari ke-24 / Lunas' : `Hari ke-${i + 1}`
    }))

    const result = await tool.call({
      telegramUserId: '99999', // must be overridden by trustedTelegramUserId
      text: 'Qadha Ramadan 1445',
      schedules
    })

    expect(result.count).toBe(22)
    expect(result.reminders).toHaveLength(22)
    expect(Object.keys(result.reminders[0] ?? {}).sort()).toEqual(['remindAt', 'reminderId'])
    expect(store.createReminder).toHaveBeenCalledTimes(22)
    expect(scheduleReminder).toHaveBeenCalledTimes(22)
    expect(store.createReminder).toHaveBeenLastCalledWith({
      telegramUserId: '11111',
      chatId: 'chat-trusted',
      text: 'Qadha Ramadan 1445\nHari ke-24 / Lunas',
      remindAt: new Date(schedules[21]!.remindAt)
    })
    expect(scheduleReminder).toHaveBeenLastCalledWith({
      reminderId: 'rem-22',
      chatId: 'chat-trusted',
      telegramUserId: '11111',
      text: 'Qadha Ramadan 1445\nHari ke-24 / Lunas',
      deliverAt: new Date(schedules[21]!.remindAt)
    })
  })
})
