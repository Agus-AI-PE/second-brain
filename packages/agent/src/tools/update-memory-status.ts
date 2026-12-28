import { createTool } from '@anvia/core'
import { z } from 'zod'
import { MEMORY_STATUSES, type ToolDeps } from '../types.js'

export function createUpdateMemoryStatusTool({ store }: ToolDeps, trustedTelegramUserId?: string) {
  return createTool({
    name: 'update_memory_status',
    description:
      'Update the lifecycle status of a saved memory/to-do: ACTIVE (open or reopened), BLOCKED (pending indefinitely due to an external dependency — no reminder required, optional blockerReason), or DONE (completed and excluded from default search/list).',
    inputSchema: z.object({
      telegramUserId: z.string().describe('Numeric Telegram user id of the owner'),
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
    }),
    execute: async ({ telegramUserId, memoryId, status, blockerReason }) => {
      const boundUserId = trustedTelegramUserId || telegramUserId
      if (!/^\d+$/.test(boundUserId)) throw new Error('telegramUserId must be numeric')
      const updated = await store.updateMemoryStatus({
        telegramUserId: boundUserId,
        memoryId,
        status,
        blockerReason
      })
      if (!updated) {
        console.log(`[tool] update_memory_status NOT_FOUND user=${boundUserId} memory=${memoryId}`)
        return { updated: false, memory: null }
      }
      console.log(`[tool] update_memory_status OK user=${boundUserId} memory=${memoryId} status=${updated.status}`)
      return {
        updated: true,
        memory: {
          memoryId: updated.id,
          status: updated.status,
          blockerReason: updated.blockerReason,
          completedAt: updated.completedAt ? updated.completedAt.toISOString() : null
        }
      }
    }
  })
}
