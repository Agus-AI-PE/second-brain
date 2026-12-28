import { describe, expect, it, vi } from 'vitest'
import { createGetMemoryTool } from './tools/get-memory.js'
import { createListMemoriesTool } from './tools/list-memories.js'
import { createSearchMemoryTool } from './tools/search-memory.js'
import { parseOptionalDate } from './tools/date-filter.js'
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

describe('parseOptionalDate', () => {
  it('resolves date-only strings against Asia/Jakarta day boundaries', () => {
    expect(parseOptionalDate('2026-11-27', 'start')?.toISOString()).toBe('2026-11-26T17:00:00.000Z')
    expect(parseOptionalDate('2026-11-27', 'end')?.toISOString()).toBe('2026-11-27T16:59:59.999Z')
  })

  it('passes through full ISO datetimes and handles empty/invalid inputs', () => {
    expect(parseOptionalDate('2026-11-15T10:00:00+07:00', 'start')?.toISOString()).toBe('2026-11-15T03:00:00.000Z')
    expect(parseOptionalDate(undefined, 'start')).toBeUndefined()
    expect(parseOptionalDate('   ', 'end')).toBeUndefined()
    expect(() => parseOptionalDate('not-a-date', 'start')).toThrow(/Invalid date filter/)
  })
})

describe('recall tools trust binding and filters', () => {
  it('search_memory enforces trustedTelegramUserId and forwards date/type filters with default topK=8', async () => {
    const store = mockStore()
    const tool = createSearchMemoryTool({ store, embed: async () => [] }, '11111')

    await tool.call({
      telegramUserId: '99999',
      query: 'referensi web design',
      createdBefore: '2026-11-27',
      sourceType: 'url'
    })

    expect(store.resolveUserByTelegramId).toHaveBeenCalledWith('11111')
    expect(store.searchVectors).toHaveBeenCalledWith({
      telegramUserId: '11111',
      query: 'referensi web design',
      topK: 8,
      createdAfter: undefined,
      createdBefore: new Date('2026-11-27T23:59:59.999+07:00'),
      sourceType: 'url'
    })
  })

  it('list_memories enforces trustedTelegramUserId and truncates long content previews', async () => {
    const store = mockStore()
    const longContent = 'A'.repeat(600)
    vi.mocked(store.listMemories).mockResolvedValueOnce({
      total: 1,
      memories: [{
        id: '00000000-0000-0000-0000-000000000001',
        content: longContent,
        sourceType: 'text',
        sourceUrl: null,
        status: 'ACTIVE',
        blockerReason: null,
        completedAt: null,
        createdAt: new Date('2026-11-15T00:00:00.000Z')
      }]
    })
    const tool = createListMemoriesTool({ store, embed: async () => [] }, '11111')

    const out = await tool.call({
      telegramUserId: '99999',
      createdBefore: '2026-11-27',
      keyword: 'portfolio'
    })

    expect(store.listMemories).toHaveBeenCalledWith({
      telegramUserId: '11111',
      limit: 10,
      offset: 0,
      createdAfter: undefined,
      createdBefore: new Date('2026-11-27T23:59:59.999+07:00'),
      sourceType: undefined,
      keyword: 'portfolio'
    })
    expect(out.total).toBe(1)
    expect(out.memories[0]?.preview.length).toBeLessThanOrEqual(401)
    expect(out.memories[0]?.preview.endsWith('…')).toBe(true)
  })

  it('get_memory enforces trustedTelegramUserId and marks content > 8k chars as truncated', async () => {
    const store = mockStore()
    vi.mocked(store.getMemory).mockResolvedValueOnce({
      id: '00000000-0000-0000-0000-000000000002',
      content: 'B'.repeat(9_000),
      sourceType: 'pdf',
      sourceUrl: 'r2://bucket/doc.pdf',
      status: 'ACTIVE',
      blockerReason: null,
      completedAt: null,
      createdAt: new Date('2026-11-15T00:00:00.000Z')
    })
    const tool = createGetMemoryTool({ store, embed: async () => [] }, '11111')

    const out = await tool.call({
      telegramUserId: '99999',
      memoryId: '00000000-0000-0000-0000-000000000002'
    })

    expect(store.getMemory).toHaveBeenCalledWith({
      telegramUserId: '11111',
      memoryId: '00000000-0000-0000-0000-000000000002'
    })
    expect(out.found).toBe(true)
    expect(out.memory?.truncated).toBe(true)
    expect(out.memory?.totalChars).toBe(9_000)
    expect(out.memory?.content.length).toBeLessThanOrEqual(8_001)
  })
})
