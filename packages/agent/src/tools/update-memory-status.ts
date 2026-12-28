import { createTool } from '@anvia/core'
import { z } from 'zod'
import { MEMORY_STATUSES, type MemoryStatus, type MemoryStore, type ToolDeps } from '../types.js'

/**
 * Maximum memory IDs allowed in a single `update_memory_status` call.
 * Matches `list_memories` page cap while staying safely inside the agent's
 * 2048-token output budget (including reasoning tokens).
 */
export const MAX_STATUS_UPDATE_BATCH = 25

export const updateMemoryStatusIdsSchema = z
  .array(z.string().min(1))
  .min(1)
  .max(MAX_STATUS_UPDATE_BATCH)
  .describe(
    `One or more memory UUIDs returned by search_memory or list_memories (max ${MAX_STATUS_UPDATE_BATCH} per call)`
  )

export const updateMemoryStatusOutputSchema = z.object({
  updatedCount: z.number().int().min(0),
  updated: z.array(
    z.object({
      memoryId: z.string(),
      status: z.enum(MEMORY_STATUSES),
      blockerReason: z.string().nullable(),
      completedAt: z.string().nullable()
    })
  ),
  notFound: z.array(z.string())
})

export type UpdateMemoryStatusBatchResult = z.infer<typeof updateMemoryStatusOutputSchema>

/**
 * Validate and deduplicate memory IDs before updating anything.
 */
export function prepareMemoryStatusBatch(memoryIds: readonly string[]): string[] {
  if (memoryIds.length === 0) throw new Error('At least one memoryId is required')
  if (memoryIds.length > MAX_STATUS_UPDATE_BATCH) {
    throw new Error(`Too many memoryIds: max ${MAX_STATUS_UPDATE_BATCH} per call`)
  }
  const seen = new Set<string>()
  const prepared: string[] = []
  for (const rawId of memoryIds) {
    const id = rawId.trim()
    if (!id) throw new Error('memoryId must not be empty')
    if (seen.has(id)) continue
    seen.add(id)
    prepared.push(id)
  }
  if (prepared.length === 0) throw new Error('At least one memoryId is required')
  return prepared
}

export async function executeUpdateMemoryStatusBatch(
  deps: { store: MemoryStore },
  params: {
    telegramUserId: string
    memoryIds: readonly string[]
    status: MemoryStatus
    blockerReason?: string
  }
): Promise<UpdateMemoryStatusBatchResult> {
  const ids = prepareMemoryStatusBatch(params.memoryIds)
  const updated: UpdateMemoryStatusBatchResult['updated'] = []
  const notFound: string[] = []

  for (const memoryId of ids) {
    const record = await deps.store.updateMemoryStatus({
      telegramUserId: params.telegramUserId,
      memoryId,
      status: params.status,
      blockerReason: params.blockerReason
    })
    if (!record) {
      notFound.push(memoryId)
      continue
    }
    updated.push({
      memoryId: record.id,
      status: record.status,
      blockerReason: record.blockerReason,
      completedAt: record.completedAt ? record.completedAt.toISOString() : null
    })
  }

  return {
    updatedCount: updated.length,
    updated,
    notFound
  }
}

export function createUpdateMemoryStatusTool({ store }: ToolDeps, trustedTelegramUserId?: string) {
  return createTool({
    name: 'update_memory_status',
    description:
      `Update the lifecycle status of one or more saved memories/to-dos in a single call (up to ${MAX_STATUS_UPDATE_BATCH} per call): ` +
      'ACTIVE (open or reopened), BLOCKED (pending indefinitely due to an external dependency — no reminder required, optional blockerReason), or DONE (completed and excluded from default search/list). ' +
      'Pass all memoryIds sharing the same status in one call rather than calling this tool repeatedly.',
    inputSchema: z.object({
      telegramUserId: z.string().describe('Numeric Telegram user id of the owner'),
      memoryIds: updateMemoryStatusIdsSchema,
      status: z.enum(MEMORY_STATUSES).describe('New lifecycle status applied to all memoryIds: ACTIVE, BLOCKED, or DONE'),
      blockerReason: z
        .string()
        .max(1_000)
        .optional()
        .describe('Optional reason/external dependency explaining why the item(s) are BLOCKED')
    }),
    outputSchema: updateMemoryStatusOutputSchema,
    execute: async ({ telegramUserId, memoryIds, status, blockerReason }) => {
      const boundUserId = trustedTelegramUserId || telegramUserId
      if (!/^\d+$/.test(boundUserId)) throw new Error('telegramUserId must be numeric')
      const result = await executeUpdateMemoryStatusBatch(
        { store },
        {
          telegramUserId: boundUserId,
          memoryIds,
          status,
          blockerReason
        }
      )
      console.log(
        `[tool] update_memory_status OK user=${boundUserId} status=${status} updated=${result.updatedCount} notFound=${result.notFound.length}`
      )
      return result
    }
  })
}
