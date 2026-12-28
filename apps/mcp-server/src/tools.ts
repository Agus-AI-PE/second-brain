import { McpServer } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { z } from 'zod'
import type { MemoryStore, ScheduleReminderFn } from '@second-brain/agent'
import {
  MAX_REMINDER_BATCH,
  MEMORY_STATUSES,
  executeSetReminderBatch,
  parseOptionalDate,
  setReminderOutputSchema,
  setReminderSchedulesSchema
} from '@second-brain/agent'

const PREVIEW_CHARS = 400
const MAX_FULL_CONTENT_CHARS = 8_000

function toPreview(content: string): string {
  const clean = content.replace(/\s+/g, ' ').trim()
  return clean.length <= PREVIEW_CHARS ? clean : `${clean.slice(0, PREVIEW_CHARS).trimEnd()}…`
}

/**
 * Per-connection context, injected by the host via env of the stdio child
 * process. The LLM never sees or chooses these — they are bound at spawn,
 * mirroring the trustedChatId/attachment binding in packages/agent.
 */
const TELEGRAM_USER_ID = process.env.SB_TELEGRAM_USER_ID ?? ''
const CHAT_ID = process.env.SB_CHAT_ID ?? ''
const ATTACHMENT_SOURCE_URL = process.env.SB_ATTACHMENT_SOURCE_URL ?? ''
const ATTACHMENT_SOURCE_TYPE = process.env.SB_ATTACHMENT_SOURCE_TYPE ?? ''
const ATTACHMENT_TELEGRAM_FILE_ID = process.env.SB_ATTACHMENT_TELEGRAM_FILE_ID ?? ''
const ATTACHMENT_MISTRAL_FILE_ID = process.env.SB_ATTACHMENT_MISTRAL_FILE_ID ?? ''

type Deps = { store: MemoryStore; scheduleReminder?: ScheduleReminderFn }

export function registerMemoryTools(server: McpServer, deps: Deps): McpServer {
  const { store, scheduleReminder } = deps
  server.registerTool(
    'save_memory',
    {
      description: 'Save a piece of information the user wants to remember (note, link, fact). Returns a memory id.',
      inputSchema: z.object({
        content: z.string().min(1).max(100_000).describe('The text to remember'),
        url: z.string().url().optional().describe('Optional source URL')
      }),
      outputSchema: z.object({ memoryId: z.string(), queued: z.boolean() })
    },
    async ({ content, url }) => {
      const sourceUrl = ATTACHMENT_SOURCE_URL || url || null
      const sourceType = ATTACHMENT_SOURCE_TYPE || (url ? 'url' : 'text')
      const memory = await store.createMemory({
        telegramUserId: TELEGRAM_USER_ID,
        content: content.slice(0, 100_000),
        sourceType,
        sourceUrl,
        telegramFileId: ATTACHMENT_TELEGRAM_FILE_ID || null,
        mistralFileId: ATTACHMENT_MISTRAL_FILE_ID || null
      })
      console.log(`[mcp-server] save_memory OK memory=${memory.id} user=${TELEGRAM_USER_ID} type=${sourceType}`)
      const output = { memoryId: memory.id, queued: true }
      return { content: [{ type: 'text' as const, text: JSON.stringify(output) }], structuredContent: output }
    }
  )

  server.registerTool(
    'search_memory',
    {
      description:
        "Hybrid semantic + keyword search over the user's saved memories. Excludes DONE items by default (returns ACTIVE and BLOCKED with blockerReason). Pass status or includeDone=true only for completed history.",
      inputSchema: z.object({
        query: z.string().min(1).describe('Natural-language or keyword search query'),
        topK: z.number().int().min(1).max(15).optional().describe('Max results, default 8'),
        createdAfter: z.string().optional().describe('Optional lower bound date (YYYY-MM-DD or ISO 8601)'),
        createdBefore: z.string().optional().describe('Optional upper bound date (YYYY-MM-DD or ISO 8601)'),
        sourceType: z.string().optional().describe('Optional source filter: text, url, photo, pdf, document'),
        status: z.enum(MEMORY_STATUSES).optional().describe('Optional lifecycle filter: ACTIVE, BLOCKED, or DONE'),
        includeDone: z.boolean().optional().describe('Set true only when explicitly searching completed/DONE history')
      }),
      outputSchema: z.object({
        results: z.array(z.object({
          memoryId: z.string(),
          content: z.string(),
          score: z.number(),
          sourceType: z.string(),
          sourceUrl: z.string().nullable(),
          status: z.enum(MEMORY_STATUSES),
          blockerReason: z.string().nullable(),
          createdAt: z.string()
        }))
      })
    },
    async ({ query, topK, createdAfter, createdBefore, sourceType, status, includeDone }) => {
      const hits = await store.searchVectors({
        telegramUserId: TELEGRAM_USER_ID,
        query,
        topK: topK ?? 8,
        createdAfter: parseOptionalDate(createdAfter, 'start'),
        createdBefore: parseOptionalDate(createdBefore, 'end'),
        sourceType: sourceType?.trim() || undefined,
        status,
        includeDone
      })
      console.log(`[mcp-server] search_memory user=${TELEGRAM_USER_ID} query="${query}" hits=${hits.length}`)
      const output = { results: hits }
      return { content: [{ type: 'text' as const, text: JSON.stringify(output) }], structuredContent: output }
    }
  )

  server.registerTool(
    'list_memories',
    {
      description:
        "Browse the user's saved memories chronologically (newest first) with optional date range, sourceType, keyword, or lifecycle status filter. Excludes DONE items by default; pass status or includeDone=true only for completed history.",
      inputSchema: z.object({
        limit: z.number().int().min(1).max(25).optional().describe('Max memories to return, default 10'),
        offset: z.number().int().min(0).optional().describe('Pagination offset, default 0'),
        createdAfter: z.string().optional().describe('Optional lower bound date (YYYY-MM-DD or ISO 8601)'),
        createdBefore: z.string().optional().describe('Optional upper bound date (YYYY-MM-DD or ISO 8601)'),
        sourceType: z.string().optional().describe('Optional source filter: text, url, photo, pdf, document'),
        keyword: z.string().optional().describe('Optional case-insensitive substring filter on content or sourceUrl'),
        status: z.enum(MEMORY_STATUSES).optional().describe('Optional lifecycle filter: ACTIVE, BLOCKED, or DONE'),
        includeDone: z.boolean().optional().describe('Set true only when explicitly listing completed/DONE history')
      }),
      outputSchema: z.object({
        total: z.number(),
        memories: z.array(z.object({
          memoryId: z.string(),
          preview: z.string(),
          sourceType: z.string(),
          sourceUrl: z.string().nullable(),
          status: z.enum(MEMORY_STATUSES),
          blockerReason: z.string().nullable(),
          createdAt: z.string()
        }))
      })
    },
    async ({ limit, offset, createdAfter, createdBefore, sourceType, keyword, status, includeDone }) => {
      const res = await store.listMemories({
        telegramUserId: TELEGRAM_USER_ID,
        limit: limit ?? 10,
        offset: offset ?? 0,
        createdAfter: parseOptionalDate(createdAfter, 'start'),
        createdBefore: parseOptionalDate(createdBefore, 'end'),
        sourceType: sourceType?.trim() || undefined,
        keyword: keyword?.trim() || undefined,
        status,
        includeDone
      })
      console.log(`[mcp-server] list_memories user=${TELEGRAM_USER_ID} returned=${res.memories.length}/${res.total}`)
      const output = {
        total: res.total,
        memories: res.memories.map((m) => ({
          memoryId: m.id,
          preview: toPreview(m.content),
          sourceType: m.sourceType,
          sourceUrl: m.sourceUrl,
          status: m.status,
          blockerReason: m.blockerReason,
          createdAt: m.createdAt.toISOString()
        }))
      }
      return { content: [{ type: 'text' as const, text: JSON.stringify(output) }], structuredContent: output }
    }
  )

  server.registerTool(
    'get_memory',
    {
      description: 'Retrieve the full stored content of a specific memory by memoryId.',
      inputSchema: z.object({
        memoryId: z.string().min(1).describe('UUID of the memory returned by search_memory or list_memories')
      }),
      outputSchema: z.object({
        found: z.boolean(),
        memory: z.object({
          memoryId: z.string(),
          content: z.string(),
          truncated: z.boolean(),
          totalChars: z.number(),
          sourceType: z.string(),
          sourceUrl: z.string().nullable(),
          status: z.enum(MEMORY_STATUSES),
          blockerReason: z.string().nullable(),
          completedAt: z.string().nullable(),
          createdAt: z.string()
        }).nullable()
      })
    },
    async ({ memoryId }) => {
      const m = await store.getMemory({ telegramUserId: TELEGRAM_USER_ID, memoryId })
      if (!m) {
        console.log(`[mcp-server] get_memory NOT_FOUND user=${TELEGRAM_USER_ID} memory=${memoryId}`)
        const output = { found: false, memory: null }
        return { content: [{ type: 'text' as const, text: JSON.stringify(output) }], structuredContent: output }
      }
      const truncated = m.content.length > MAX_FULL_CONTENT_CHARS
      const content = truncated ? `${m.content.slice(0, MAX_FULL_CONTENT_CHARS).trimEnd()}…` : m.content
      console.log(`[mcp-server] get_memory OK user=${TELEGRAM_USER_ID} memory=${memoryId} chars=${m.content.length}`)
      const output = {
        found: true,
        memory: {
          memoryId: m.id,
          content,
          truncated,
          totalChars: m.content.length,
          sourceType: m.sourceType,
          sourceUrl: m.sourceUrl,
          status: m.status,
          blockerReason: m.blockerReason,
          completedAt: m.completedAt ? m.completedAt.toISOString() : null,
          createdAt: m.createdAt.toISOString()
        }
      }
      return { content: [{ type: 'text' as const, text: JSON.stringify(output) }], structuredContent: output }
    }
  )

  server.registerTool(
    'update_memory_status',
    {
      description:
        'Update the lifecycle status of a saved memory/to-do: ACTIVE (open/reopened), BLOCKED (waiting on an external dependency, no reminder required, optional blockerReason), or DONE (completed and excluded from default search/list).',
      inputSchema: z.object({
        memoryId: z.string().min(1).describe('UUID of the memory/to-do returned by search_memory or list_memories'),
        status: z.enum(MEMORY_STATUSES).describe('New lifecycle status: ACTIVE, BLOCKED, or DONE'),
        blockerReason: z
          .string()
          .max(1_000)
          .optional()
          .describe('Optional reason/external dependency explaining why the item is BLOCKED')
      }),
      outputSchema: z.object({
        updated: z.boolean(),
        memory: z.object({
          memoryId: z.string(),
          status: z.enum(MEMORY_STATUSES),
          blockerReason: z.string().nullable(),
          completedAt: z.string().nullable()
        }).nullable()
      })
    },
    async ({ memoryId, status, blockerReason }) => {
      const updated = await store.updateMemoryStatus({
        telegramUserId: TELEGRAM_USER_ID,
        memoryId,
        status,
        blockerReason
      })
      if (!updated) {
        console.log(`[mcp-server] update_memory_status NOT_FOUND user=${TELEGRAM_USER_ID} memory=${memoryId}`)
        const output = { updated: false, memory: null }
        return { content: [{ type: 'text' as const, text: JSON.stringify(output) }], structuredContent: output }
      }
      console.log(`[mcp-server] update_memory_status OK user=${TELEGRAM_USER_ID} memory=${memoryId} status=${updated.status}`)
      const output = {
        updated: true,
        memory: {
          memoryId: updated.id,
          status: updated.status,
          blockerReason: updated.blockerReason,
          completedAt: updated.completedAt ? updated.completedAt.toISOString() : null
        }
      }
      return { content: [{ type: 'text' as const, text: JSON.stringify(output) }], structuredContent: output }
    }
  )

  server.registerTool(
    'set_reminder',
    {
      description:
        `Schedule one or more reminders for the user in their current chat (up to ${MAX_REMINDER_BATCH} per call). ` +
        'Put shared message content in "text" and list ISO 8601 datetimes with timezone offset in "schedules" (with an optional short "note" per date).',
      inputSchema: z.object({
        text: z.string().min(1).describe('Shared reminder text'),
        schedules: setReminderSchedulesSchema
      }),
      outputSchema: setReminderOutputSchema
    },
    async ({ text, schedules }) => {
      const output = await executeSetReminderBatch(
        { store, scheduleReminder },
        {
          telegramUserId: TELEGRAM_USER_ID,
          chatId: CHAT_ID,
          text,
          schedules
        }
      )
      console.log(
        `[mcp-server] set_reminder OK count=${output.count} first=${output.reminders[0]?.remindAt ?? '-'} chat=${CHAT_ID}`
      )
      return { content: [{ type: 'text' as const, text: JSON.stringify(output) }], structuredContent: output }
    }
  )
  return server
}

/** Build the env the stdio child receives for one request. Empty strings = unset. */
export function contextEnv(input: {
  telegramUserId: string
  chatId: string
  attachment?: { sourceUrl: string; sourceType: string }
}): Record<string, string> {
  const env: Record<string, string> = {
    SB_TELEGRAM_USER_ID: input.telegramUserId,
    SB_CHAT_ID: input.chatId
  }
  if (input.attachment) {
    env.SB_ATTACHMENT_SOURCE_URL = input.attachment.sourceUrl
    env.SB_ATTACHMENT_SOURCE_TYPE = input.attachment.sourceType
  }
  return env
}
