import { createCompletionModel } from './providers/openai.js'
import { createMemoryAgent, runAgent } from './agent.js'
import { detectIntent, isExplicitSave } from './intent.js'
import { parseReminderTime } from './reminder.js'

export { MEMORY_STATUSES } from './types.js'
export type {
  AttachmentContext,
  MemoryStatus,
  MemoryRecord,
  MemorySearchInput,
  MemorySearchHit,
  MemoryListInput,
  MemoryListResult,
  MemoryStore,
  EmbedFn,
  ToolDeps,
  ScheduleReminderFn
} from './types.js'
export {
  createMemoryAgent,
  runAgent,
  DEFAULT_MAX_OUTPUT_TOKENS,
  DEFAULT_REASONING_EFFORT,
  DEFAULT_COMPACTION_REASONING_EFFORT,
  DEFAULT_COMPACTION_RECENT_TURNS
} from './agent.js'
export type { CreateAgentOptions, RunAgentResult } from './agent.js'
export { createCompletionModel, createFallbackCompletionModel } from './providers/openai.js'
export type { ProviderConfig, FallbackOptions } from './providers/openai.js'
export { createSaveMemoryTool } from './tools/save-memory.js'
export { createSearchMemoryTool } from './tools/search-memory.js'
export { createListMemoriesTool } from './tools/list-memories.js'
export { createGetMemoryTool } from './tools/get-memory.js'
export {
  createUpdateMemoryStatusTool,
  MAX_STATUS_UPDATE_BATCH,
  updateMemoryStatusIdsSchema,
  updateMemoryStatusOutputSchema,
  prepareMemoryStatusBatch,
  executeUpdateMemoryStatusBatch,
  type UpdateMemoryStatusBatchResult
} from './tools/update-memory-status.js'
export {
  createSetReminderTool,
  MAX_REMINDER_BATCH,
  reminderScheduleItemSchema,
  setReminderSchedulesSchema,
  setReminderOutputSchema,
  prepareReminderBatch,
  executeSetReminderBatch,
  type ReminderScheduleItem,
  type SetReminderBatchResult
} from './tools/set-reminder.js'
export { parseOptionalDate } from './tools/date-filter.js'
export { BASE_INSTRUCTIONS } from './prompts/base-instructions.js'
export { detectIntent, isExplicitSave, type Intent } from './intent.js'
export { parseReminderTime, type ReminderParseResult } from './reminder.js'
export { ConversationMemoryStore, type ConversationMemoryOptions, type RedisLike } from './conversation-memory.js'
export { reminderQueue, type ReminderJobData } from './reminder-queue.js'
export {
  DEFAULT_OCR_BASE_URL,
  DEFAULT_OCR_MODEL,
  DEFAULT_OCR_MAX_TOKENS,
  resolveOcrConfig,
  parseRetryAfterMs,
  stripThinkingTags,
  mimeFromFilename,
  isSupportedVisionMime,
  extractImageText,
  type OcrConfig
} from './ocr.js'
