import { createTool } from '@anvia/core'
import { z } from 'zod'
import { MEMORY_STATUSES, type ToolDeps } from '../types.js'
import { parseOptionalDate } from './date-filter.js'

const PREVIEW_CHARS = 400

function toPreview(content: string): string {
  const clean = content.replace(/\s+/g, ' ').trim()
  return clean.length <= PREVIEW_CHARS ? clean : `${clean.slice(0, PREVIEW_CHARS).trimEnd()}…`
}

export function createListMemoriesTool({ store }: ToolDeps, trustedTelegramUserId?: string) {
  return createTool({
    name: 'list_memories',
    description:
      'Browse the user\'s saved memories chronologically (newest first) with optional date range, sourceType, keyword, or lifecycle status filter. Excludes DONE items by default (returns ACTIVE and BLOCKED with blockerReason); pass status or includeDone=true only for completed history.',
    inputSchema: z.object({
      telegramUserId: z.string().describe('Numeric Telegram user id of the owner'),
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
    }),
    execute: async ({ telegramUserId, limit, offset, createdAfter, createdBefore, sourceType, keyword, status, includeDone }) => {
      const boundUserId = trustedTelegramUserId || telegramUserId
      if (!/^\d+$/.test(boundUserId)) throw new Error('telegramUserId must be numeric')
      const res = await store.listMemories({
        telegramUserId: boundUserId,
        limit: limit ?? 10,
        offset: offset ?? 0,
        createdAfter: parseOptionalDate(createdAfter, 'start'),
        createdBefore: parseOptionalDate(createdBefore, 'end'),
        sourceType: sourceType?.trim() || undefined,
        keyword: keyword?.trim() || undefined,
        status,
        includeDone
      })
      console.log(`[tool] list_memories user=${boundUserId} returned=${res.memories.length}/${res.total}`)
      return {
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
    }
  })
}
