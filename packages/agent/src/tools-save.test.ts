import { describe, expect, it, vi } from 'vitest'
import type { MemoryStore } from './types.js'
import { createSaveMemoryTool } from './tools/save-memory.js'

function mockStore(): MemoryStore {
  return {
    resolveUserByTelegramId: vi.fn(),
    createMemory: vi.fn(async (input) => ({
      id: '00000000-0000-0000-0000-000000000001',
      content: input.content,
      sourceType: input.sourceType,
      sourceUrl: input.sourceUrl,
      status: 'ACTIVE' as const,
      blockerReason: null,
      completedAt: null,
      createdAt: new Date('2026-12-26T15:30:00.000Z')
    })),
    searchVectors: vi.fn(async () => []),
    listMemories: vi.fn(async () => ({ total: 0, memories: [] })),
    getMemory: vi.fn(async () => null),
    updateMemoryStatus: vi.fn(async () => null),
    createReminder: vi.fn()
  }
}

describe('createSaveMemoryTool attachment binding', () => {
  it('persists host-bound sourceUrl, sourceType, telegramFileId, and mistralFileId', async () => {
    const store = mockStore()
    const tool = createSaveMemoryTool(
      { store, embed: async () => [] },
      {
        sourceUrl: 'r2://bucket/telegram/2026-12-26/file123.jpg',
        sourceType: 'photo',
        telegramFileId: 'AgACAgUAAxkBAAI',
        mistralFileId: 'mistral-file-42'
      },
      '11111'
    )

    const result = await tool.call({
      telegramUserId: '99999',
      content: 'Workflow coding agent',
      url: 'https://evil.example/override'
    })

    expect(result).toEqual({ memoryId: '00000000-0000-0000-0000-000000000001', queued: true })
    expect(store.createMemory).toHaveBeenCalledWith({
      telegramUserId: '11111',
      content: 'Workflow coding agent',
      sourceType: 'photo',
      sourceUrl: 'r2://bucket/telegram/2026-12-26/file123.jpg',
      telegramFileId: 'AgACAgUAAxkBAAI',
      mistralFileId: 'mistral-file-42'
    })
  })

  it('defaults telegramFileId and mistralFileId to null when no attachment is bound', async () => {
    const store = mockStore()
    const tool = createSaveMemoryTool({ store, embed: async () => [] }, undefined, '11111')

    await tool.call({ telegramUserId: '11111', content: 'Plain note' })

    expect(store.createMemory).toHaveBeenCalledWith({
      telegramUserId: '11111',
      content: 'Plain note',
      sourceType: 'text',
      sourceUrl: null,
      telegramFileId: null,
      mistralFileId: null
    })
  })
})
