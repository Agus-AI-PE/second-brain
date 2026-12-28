import type { createTool } from '@anvia/core'

export const MEMORY_STATUSES = ['ACTIVE', 'BLOCKED', 'DONE'] as const
export type MemoryStatus = (typeof MEMORY_STATUSES)[number]

/**
 * A memory as stored by the application.
 */
export type MemoryRecord = {
  id: string
  content: string
  sourceType: string
  sourceUrl: string | null
  status: MemoryStatus
  blockerReason: string | null
  completedAt: Date | null
  createdAt: Date
}

export type MemorySearchInput = {
  telegramUserId: string
  query: string
  topK: number
  createdAfter?: Date
  createdBefore?: Date
  sourceType?: string
  status?: MemoryStatus
  includeDone?: boolean
}

export type MemorySearchHit = {
  memoryId: string
  content: string
  score: number
  sourceType: string
  sourceUrl: string | null
  status: MemoryStatus
  blockerReason: string | null
  createdAt: string
}

export type MemoryListInput = {
  telegramUserId: string
  limit: number
  offset?: number
  createdAfter?: Date
  createdBefore?: Date
  sourceType?: string
  keyword?: string
  status?: MemoryStatus
  includeDone?: boolean
}

export type MemoryListResult = {
  total: number
  memories: MemoryRecord[]
}

/**
 * Host-bound attachment metadata linked to a saved memory.
 * Never supplied or overridden by the LLM.
 */
export type AttachmentContext = {
  sourceUrl: string
  sourceType: string
  telegramFileId?: string
  mistralFileId?: string | null
}

/**
 * Storage contract the host application implements.
 * The agent package owns no database client.
 */
export interface MemoryStore {
  resolveUserByTelegramId(telegramUserId: string): Promise<{ id: string } | null>
  createMemory(input: {
    telegramUserId: string
    content: string
    sourceType: string
    sourceUrl: string | null
    telegramFileId?: string | null
    mistralFileId?: string | null
  }): Promise<MemoryRecord>
  searchVectors(input: MemorySearchInput): Promise<MemorySearchHit[]>
  listMemories(input: MemoryListInput): Promise<MemoryListResult>
  getMemory(input: { telegramUserId: string; memoryId: string }): Promise<MemoryRecord | null>
  updateMemoryStatus(input: {
    telegramUserId: string
    memoryId: string
    status: MemoryStatus
    blockerReason?: string | null
  }): Promise<MemoryRecord | null>
  createReminder(input: {
    telegramUserId: string
    chatId: string
    text: string
    remindAt: Date
  }): Promise<{ id: string; remindAt: Date }>
}

/**
 * Embedding contract — the host supplies its own embedding provider.
 */
export type EmbedFn = (text: string) => Promise<number[]>

/**
 * Schedules a delayed delivery job for a reminder.
 * Host supplies the queue so the package stays transport-agnostic.
 */
export type ScheduleReminderFn = (job: {
  reminderId: string
  chatId: string
  telegramUserId: string
  text: string
  deliverAt: Date
}) => Promise<void>

export type ToolDeps = {
  store: MemoryStore
  embed: EmbedFn
  scheduleReminder?: ScheduleReminderFn
}

export type AgentTool = ReturnType<typeof createTool>
