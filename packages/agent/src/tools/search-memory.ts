import { createTool } from '@anvia/core'
import { z } from 'zod'
import { MEMORY_STATUSES, type ToolDeps } from '../types.js'
import { parseOptionalDate } from './date-filter.js'

export function createSearchMemoryTool({ store }: ToolDeps, trustedTelegramUserId?: string) {
  return createTool({
    name: 'search_memory',
    description:
      'Hybrid semantic + keyword search over the user\'s saved memories. Excludes DONE items by default (returns ACTIVE and BLOCKED with blockerReason). Pass status or includeDone=true only when explicitly asked about completed history.',
    inputSchema: z.object({
      telegramUserId: z.string().describe('Numeric Telegram user id to search within'),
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
        sourceUrl: z.string().nullable().describe('Source link if the memory was saved from a URL or archived file (r2:// = archived image/PDF)'),
        status: z.enum(MEMORY_STATUSES),
        blockerReason: z.string().nullable(),
        createdAt: z.string()
      }))
    }),
    execute: async ({ telegramUserId, query, topK, createdAfter, createdBefore, sourceType, status, includeDone }) => {
      const boundUserId = trustedTelegramUserId || telegramUserId
      if (!/^\d+$/.test(boundUserId)) throw new Error('telegramUserId must be numeric')
      const user = await store.resolveUserByTelegramId(boundUserId)
      if (!user) {
        console.log(`[tool] search_memory EMPTY (unknown user) user=${boundUserId}`)
        return { results: [] }
      }
      const hits = await store.searchVectors({
        telegramUserId: boundUserId,
        query,
        topK: topK ?? 8,
        createdAfter: parseOptionalDate(createdAfter, 'start'),
        createdBefore: parseOptionalDate(createdBefore, 'end'),
        sourceType: sourceType?.trim() || undefined,
        status,
        includeDone
      })
      console.log(`[tool] search_memory user=${boundUserId} query="${query}" hits=${hits.length}`)
      return { results: hits }
    }
  })
}
