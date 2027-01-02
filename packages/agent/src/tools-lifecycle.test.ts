import { describe, expect, it, vi } from 'vitest'
import { createListMemoriesTool } from './tools/list-memories.js'
import { createSearchMemoryTool } from './tools/search-memory.js'
import { createUpdateMemoryStatusTool } from './tools/update-memory-status.js'
import type { MemoryStore } from './types.js'

function mockStore(): MemoryStore {
  return {
    resolveUserByTelegramId: vi.fn(async () => ({ id: 'u-1' })),
    createMemory: vi.fn(),
    searchVectors: vi.fn(async () => []),
    listMemories: vi.fn(async () => ({ total: 0, memories: [] })),
    getMemory: vi.fn(async () => null),
    updateMemoryStatus: vi.fn(async () => null),
    createReminder: vi.fn()
  }
}

describe('lifecycle tools (update_memory_status / status filters)', () => {
  it('update_memory_status enforces trustedTelegramUserId and forwards BLOCKED + blockerReason', async () => {
    const store = mockStore()
    vi.mocked(store.updateMemoryStatus).mockResolvedValueOnce({
      id: '00000000-0000-0000-0000-000000000010',
      content: 'Deploy webhook',
      sourceType: 'text',
      sourceUrl: null,
      status: 'BLOCKED',
      blockerReason: 'Waiting for legal sign-off',
      completedAt: null,
      createdAt: new Date('2026-12-28T00:00:00.000Z')
    })

    const tool = createUpdateMemoryStatusTool({ store, embed: async () => [] }, '11111')
    const out = await tool.call({
      telegramUserId: '99999',
      memoryIds: ['00000000-0000-0000-0000-000000000010'],
      status: 'BLOCKED',
      blockerReason: 'Waiting for legal sign-off'
    })

    expect(store.updateMemoryStatus).toHaveBeenCalledWith({
      telegramUserId: '11111',
      memoryId: '00000000-0000-0000-0000-000000000010',
      status: 'BLOCKED',
      blockerReason: 'Waiting for legal sign-off'
    })
    expect(out).toEqual({
      updatedCount: 1,
      updated: [{
        memoryId: '00000000-0000-0000-0000-000000000010',
        status: 'BLOCKED',
        blockerReason: 'Waiting for legal sign-off',
        completedAt: null
      }],
      notFound: []
    })
  })

  it('batches, trims, deduplicates memoryIds and reports notFound items', async () => {
    const store = mockStore()
    const id1 = '00000000-0000-0000-0000-000000000010'
    const id2 = '00000000-0000-0000-0000-000000000020'
    const completedAt = new Date('2027-01-02T04:00:00.000Z')
    vi.mocked(store.updateMemoryStatus)
      .mockResolvedValueOnce({
        id: id1,
        content: 'Task 1',
        sourceType: 'text',
        sourceUrl: null,
        status: 'DONE',
        blockerReason: null,
        completedAt,
        createdAt: new Date('2026-12-28T00:00:00.000Z')
      })
      .mockResolvedValueOnce(null)

    const tool = createUpdateMemoryStatusTool({ store, embed: async () => [] }, '11111')
    const out = await tool.call({
      telegramUserId: '99999',
      memoryIds: [`  ${id1}  `, id1, id2],
      status: 'DONE'
    })

    expect(store.updateMemoryStatus).toHaveBeenCalledTimes(2)
    expect(store.updateMemoryStatus).toHaveBeenNthCalledWith(1, {
      telegramUserId: '11111',
      memoryId: id1,
      status: 'DONE',
      blockerReason: undefined
    })
    expect(store.updateMemoryStatus).toHaveBeenNthCalledWith(2, {
      telegramUserId: '11111',
      memoryId: id2,
      status: 'DONE',
      blockerReason: undefined
    })
    expect(out).toEqual({
      updatedCount: 1,
      updated: [{
        memoryId: id1,
        status: 'DONE',
        blockerReason: null,
        completedAt: completedAt.toISOString()
      }],
      notFound: [id2]
    })
  })

  it('reports notFound when updateMemoryStatus returns null (not found or cross-user)', async () => {
    const store = mockStore()
    const tool = createUpdateMemoryStatusTool({ store, embed: async () => [] }, '22222')
    const out = await tool.call({
      telegramUserId: '11111',
      memoryIds: ['00000000-0000-0000-0000-000000000010'],
      status: 'DONE'
    })
    expect(store.updateMemoryStatus).toHaveBeenCalledWith({
      telegramUserId: '22222',
      memoryId: '00000000-0000-0000-0000-000000000010',
      status: 'DONE',
      blockerReason: undefined
    })
    expect(out).toEqual({
      updatedCount: 0,
      updated: [],
      notFound: ['00000000-0000-0000-0000-000000000010']
    })
  })

  it('forwards explicit status and includeDone to search_memory and list_memories', async () => {
    const store = mockStore()
    const searchTool = createSearchMemoryTool({ store, embed: async () => [] }, '11111')
    const listTool = createListMemoriesTool({ store, embed: async () => [] }, '11111')

    await searchTool.call({
      telegramUserId: '99999',
      query: 'invoice',
      status: 'DONE',
      includeDone: true
    })
    expect(store.searchVectors).toHaveBeenCalledWith({
      telegramUserId: '11111',
      query: 'invoice',
      topK: 8,
      createdAfter: undefined,
      createdBefore: undefined,
      sourceType: undefined,
      status: 'DONE',
      includeDone: true
    })

    await listTool.call({
      telegramUserId: '99999',
      includeDone: true
    })
    expect(store.listMemories).toHaveBeenCalledWith({
      telegramUserId: '11111',
      limit: 10,
      offset: 0,
      createdAfter: undefined,
      createdBefore: undefined,
      sourceType: undefined,
      keyword: undefined,
      status: undefined,
      includeDone: true
    })
  })
})
