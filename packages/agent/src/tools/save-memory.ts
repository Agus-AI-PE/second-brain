import { createTool } from '@anvia/core'
import { z } from 'zod'
import type { AttachmentContext, ToolDeps } from '../types.js'

/**
 * attachment is host-bound (archived Telegram file) — when present the memory
 * automatically links to the archived file; LLM cannot strip or fake it.
 */
export function createSaveMemoryTool(
  { store }: ToolDeps,
  attachment?: AttachmentContext,
  trustedTelegramUserId?: string
) {
  return createTool({
    name: 'save_memory',
    description: 'Save a piece of information the user wants to remember (note, link, fact). Returns a memory id.',
    inputSchema: z.object({
      telegramUserId: z.string().describe('Numeric Telegram user id of the owner'),
      content: z.string().min(1).max(100_000).describe('The text to remember'),
      url: z.string().url().optional().describe('Optional source URL')
    }),
    outputSchema: z.object({
      memoryId: z.string(),
      queued: z.boolean()
    }),
    execute: async ({ telegramUserId, content, url }) => {
      const boundUserId = trustedTelegramUserId || telegramUserId
      if (!/^\d+$/.test(boundUserId)) throw new Error('telegramUserId must be numeric')
      const sourceUrl = attachment?.sourceUrl ?? url ?? null
      const sourceType = attachment?.sourceType ?? (url ? 'url' : 'text')
      const memory = await store.createMemory({
        telegramUserId: boundUserId,
        content: content.slice(0, 100_000),
        sourceType,
        sourceUrl,
        telegramFileId: attachment?.telegramFileId ?? null,
        mistralFileId: attachment?.mistralFileId ?? null
      })
      console.log(`[tool] save_memory OK memory=${memory.id} user=${boundUserId} type=${sourceType}${sourceUrl ? ' src=linked' : ''}`)
      return { memoryId: memory.id, queued: true }
    }
  })
}
