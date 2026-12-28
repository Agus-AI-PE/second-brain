import { createTool } from '@anvia/core'
import { z } from 'zod'
import { MEMORY_STATUSES, type ToolDeps } from '../types.js'

const MAX_FULL_CONTENT_CHARS = 8_000

export function createGetMemoryTool({ store }: ToolDeps, trustedTelegramUserId?: string) {
  return createTool({
    name: 'get_memory',
    description:
      'Retrieve the full stored content of a specific memory by memoryId (e.g., when a search_memory or list_memories snippet is truncated).',
    inputSchema: z.object({
      telegramUserId: z.string().describe('Numeric Telegram user id of the owner'),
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
    }),
    execute: async ({ telegramUserId, memoryId }) => {
      const boundUserId = trustedTelegramUserId || telegramUserId
      if (!/^\d+$/.test(boundUserId)) throw new Error('telegramUserId must be numeric')
      const m = await store.getMemory({ telegramUserId: boundUserId, memoryId })
      if (!m) {
        console.log(`[tool] get_memory NOT_FOUND user=${boundUserId} memory=${memoryId}`)
        return { found: false, memory: null }
      }
      const truncated = m.content.length > MAX_FULL_CONTENT_CHARS
      const content = truncated ? `${m.content.slice(0, MAX_FULL_CONTENT_CHARS).trimEnd()}…` : m.content
      console.log(`[tool] get_memory OK user=${boundUserId} memory=${memoryId} chars=${m.content.length}`)
      return {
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
    }
  })
}
