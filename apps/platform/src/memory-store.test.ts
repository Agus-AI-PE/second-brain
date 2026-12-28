import { describe, expect, it, vi } from 'vitest'
import type { MemoryStatus } from '@second-brain/agent'

// Avoid top-level env checks inside ./embed.ts and ./vector.ts during unit tests.
vi.mock('./embed.js', () => ({
  embedText: vi.fn(async () => [0.1, 0.2])
}))
vi.mock('./vector.js', () => ({
  searchMemoryVectors: vi.fn(async () => []),
  deleteMemoryVector: vi.fn(async () => {})
}))

import { PrismaMemoryStore } from './memory-store.js'

type Row = {
  id: string
  userId: string
  content: string
  sourceType: string
  sourceUrl: string | null
  telegramFileId: string | null
  mistralFileId: string | null
  status: MemoryStatus
  blockerReason: string | null
  completedAt: Date | null
  embeddingStatus: 'PENDING' | 'INDEXED' | 'FAILED'
  embeddingError: string | null
  createdAt: Date
}

function createFakePrisma() {
  const users = new Map<string, { id: string; telegramUserId: bigint }>()
  const memories = new Map<string, Row>()
  let userSeq = 0
  let memSeq = 0
  const rawSqlCalls: Array<{ text: string; values: unknown[] }> = []

  const prisma = {
    user: {
      findUnique: vi.fn(async ({ where }: { where: { telegramUserId: bigint } }) => {
        for (const u of users.values()) {
          if (u.telegramUserId === where.telegramUserId) return { id: u.id }
        }
        return null
      }),
      upsert: vi.fn(async ({ where }: { where: { telegramUserId: bigint } }) => {
        for (const u of users.values()) {
          if (u.telegramUserId === where.telegramUserId) return u
        }
        const id = `00000000-0000-4000-8000-10000000${String(++userSeq).padStart(4, '0')}`
        const created = { id, telegramUserId: where.telegramUserId }
        users.set(id, created)
        return created
      })
    },
    memory: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const idx = String(++memSeq).padStart(12, '0')
        const row: Row = {
          id: `00000000-0000-4000-8000-${idx}`,
          userId: data.userId as string,
          content: data.content as string,
          sourceType: data.sourceType as string,
          sourceUrl: (data.sourceUrl as string | null) ?? null,
          telegramFileId: (data.telegramFileId as string | null) ?? null,
          mistralFileId: (data.mistralFileId as string | null) ?? null,
          status: 'ACTIVE',
          blockerReason: null,
          completedAt: null,
          embeddingStatus: 'PENDING',
          embeddingError: null,
          createdAt: new Date(Date.UTC(2026, 11, 28, 10, memSeq, 0))
        }
        memories.set(row.id, row)
        return row
      }),
      findFirst: vi.fn(async ({ where }: { where: { id?: string; userId?: string } }) => {
        for (const row of memories.values()) {
          if (where.id && row.id !== where.id) continue
          if (where.userId && row.userId !== where.userId) continue
          return row
        }
        return null
      }),
      findMany: vi.fn(async ({ where, take = 50, skip = 0 }: { where: Record<string, unknown>; take?: number; skip?: number }) => {
        return filterRows([...memories.values()], where)
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
          .slice(skip, skip + take)
      }),
      count: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
        return filterRows([...memories.values()], where).length
      }),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Partial<Row> }) => {
        const existing = memories.get(where.id)
        if (!existing) throw new Error('Row not found')
        const next: Row = { ...existing, ...data }
        memories.set(where.id, next)
        return next
      })
    },
    $queryRaw: vi.fn(async (sql: { strings?: readonly string[]; sql?: string; values?: readonly unknown[] }) => {
      const text = sql.sql ?? (sql.strings ? sql.strings.join('?') : String(sql))
      const values = [...(sql.values ?? [])]
      rawSqlCalls.push({ text, values })
      // Match simple userId/status/query semantics for unit tests.
      const userId = String(values.find((v) => typeof v === 'string' && users.has(v)) ?? '')
      const matchesStatus = (row: Row) => {
        if (text.includes(`m."status" <> 'DONE'`)) return row.status !== 'DONE'
        if (text.includes(`::"MemoryStatus"`)) {
          const wanted = values.find((v) => v === 'ACTIVE' || v === 'BLOCKED' || v === 'DONE')
          return row.status === wanted
        }
        return true
      }
      const queryText = values.find((v) => typeof v === 'string' && v.startsWith('%') && v.endsWith('%'))
      const needle = typeof queryText === 'string' ? queryText.slice(1, -1).toLowerCase() : ''
      return [...memories.values()]
        .filter((r) => r.userId === userId && matchesStatus(r))
        .filter((r) => !needle || r.content.toLowerCase().includes(needle))
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
        .map((r) => ({
          id: r.id,
          content: r.content,
          sourceType: r.sourceType,
          sourceUrl: r.sourceUrl,
          status: r.status,
          blockerReason: r.blockerReason,
          createdAt: r.createdAt,
          score: 10
        }))
    })
  }

  function filterRows(rows: Row[], where: Record<string, unknown>): Row[] {
    return rows.filter((row) => {
      if (where.userId && row.userId !== where.userId) return false
      if (where.id && typeof where.id === 'object' && 'in' in (where.id as Record<string, unknown>)) {
        const ids = (where.id as { in: string[] }).in
        if (!ids.includes(row.id)) return false
      }
      if (typeof where.status === 'string' && row.status !== where.status) return false
      if (where.status && typeof where.status === 'object' && 'not' in (where.status as Record<string, unknown>)) {
        if (row.status === (where.status as { not: string }).not) return false
      }
      if (where.sourceType && row.sourceType !== where.sourceType) return false
      if (Array.isArray(where.OR)) {
        const matched = where.OR.some((clause) => {
          const content = (clause as { content?: { contains?: string } }).content?.contains
          const url = (clause as { sourceUrl?: { contains?: string } }).sourceUrl?.contains
          if (content && row.content.toLowerCase().includes(content.toLowerCase())) return true
          if (url && (row.sourceUrl ?? '').toLowerCase().includes(url.toLowerCase())) return true
          return false
        })
        if (!matched) return false
      }
      return true
    })
  }

  return { prisma, memories, rawSqlCalls }
}

function makeHarness() {
  const fake = createFakePrisma()
  const vectorRows = new Map<string, { id: string; content: string; score: number; userId: string; status?: MemoryStatus; blockerReason?: string | null; createdAt: string }>()
  const embed = vi.fn(async () => [0.1, 0.2])
  const searchMemoryVectors = vi.fn(async (_vector: number[], userId: string, topK = 5, filters?: { status?: MemoryStatus; includeDone?: boolean }) => {
    const excludeDone = !filters?.includeDone && filters?.status !== 'DONE'
    return [...vectorRows.values()]
      .filter((v) => v.userId === userId && (!excludeDone || v.status !== 'DONE'))
      .sort((a, b) => b.score - a.score)
      .slice(0, topK)
      .map((v) => ({
        id: v.id,
        content: v.content,
        score: v.score,
        meta: {
          userId: v.userId,
          memoryId: v.id,
          sourceType: 'text',
          sourceUrl: null,
          createdAt: v.createdAt,
          status: v.status,
          blockerReason: v.blockerReason ?? null
        }
      }))
  })
  const deleteMemoryVector = vi.fn(async (id: string) => {
    vectorRows.delete(id)
  })
  const enqueueEmbed = vi.fn(async () => {})

  const store = new PrismaMemoryStore(fake.prisma as never, {} as never, {
    embed,
    searchMemoryVectors,
    deleteMemoryVector,
    enqueueEmbed
  })

  return { store, fake, vectorRows, embed, searchMemoryVectors, deleteMemoryVector, enqueueEmbed }
}

describe('PrismaMemoryStore lifecycle (ACTIVE / BLOCKED / DONE)', () => {
  it('1. creates a to-do memory with default status ACTIVE and no blockerReason/completedAt', async () => {
    const { store, enqueueEmbed } = makeHarness()

    const created = await store.createMemory({
      telegramUserId: '11111',
      content: 'Todo: migrate staging database',
      sourceType: 'text',
      sourceUrl: null
    })

    expect(created.status).toBe('ACTIVE')
    expect(created.blockerReason).toBeNull()
    expect(created.completedAt).toBeNull()
    expect(enqueueEmbed).toHaveBeenCalledWith(created.id)
  })

  it('2. updates a to-do to BLOCKED with an external blockerReason (no remindAt required)', async () => {
    const { store, deleteMemoryVector, enqueueEmbed } = makeHarness()
    const created = await store.createMemory({
      telegramUserId: '11111',
      content: 'Todo: deploy billing webhook',
      sourceType: 'text',
      sourceUrl: null
    })
    enqueueEmbed.mockClear()

    const blocked = await store.updateMemoryStatus({
      telegramUserId: '11111',
      memoryId: created.id,
      status: 'BLOCKED',
      blockerReason: '  Waiting for finance API approval  '
    })

    expect(blocked?.status).toBe('BLOCKED')
    expect(blocked?.blockerReason).toBe('Waiting for finance API approval')
    expect(blocked?.completedAt).toBeNull()
    expect(deleteMemoryVector).not.toHaveBeenCalled()
    expect(enqueueEmbed).not.toHaveBeenCalled()
  })

  it('3. returns both ACTIVE and BLOCKED items in default search_memory and list_memories (preserving latest blockerReason)', async () => {
    const { store, fake, vectorRows } = makeHarness()
    const active = await store.createMemory({
      telegramUserId: '11111',
      content: 'Todo: audit API latency',
      sourceType: 'text',
      sourceUrl: null
    })
    const blocked = await store.createMemory({
      telegramUserId: '11111',
      content: 'Todo: finalize API contract',
      sourceType: 'text',
      sourceUrl: null
    })
    const userId = fake.memories.get(active.id)!.userId
    // Simulate stale Qdrant metadata written before blocker update.
    vectorRows.set(active.id, { id: active.id, content: active.content, score: 0.9, userId, status: 'ACTIVE', createdAt: active.createdAt.toISOString() })
    vectorRows.set(blocked.id, { id: blocked.id, content: blocked.content, score: 0.85, userId, status: 'ACTIVE', blockerReason: null, createdAt: blocked.createdAt.toISOString() })

    await store.updateMemoryStatus({
      telegramUserId: '11111',
      memoryId: blocked.id,
      status: 'BLOCKED',
      blockerReason: 'Menunggu review tim backend'
    })

    const listed = await store.listMemories({ telegramUserId: '11111', limit: 10 })
    expect(listed.total).toBe(2)
    expect(listed.memories.map((m) => [m.id, m.status, m.blockerReason])).toEqual([
      [blocked.id, 'BLOCKED', 'Menunggu review tim backend'],
      [active.id, 'ACTIVE', null]
    ])

    const hits = await store.searchVectors({ telegramUserId: '11111', query: 'API', topK: 8 })
    expect(hits).toHaveLength(2)
    const blockedHit = hits.find((h) => h.memoryId === blocked.id)
    expect(blockedHit?.status).toBe('BLOCKED')
    expect(blockedHit?.blockerReason).toBe('Menunggu review tim backend')
    expect(fake.rawSqlCalls.at(-1)?.text).toContain(`m."status" <> 'DONE'`)
  })

  it('4. marks a to-do DONE, calls deleteMemoryVector, sets completedAt, and excludes it from default search/list (even if Qdrant still has a stale point)', async () => {
    const { store, fake, vectorRows, deleteMemoryVector } = makeHarness()
    const todoDone = await store.createMemory({
      telegramUserId: '11111',
      content: 'Todo: renew domain SSL',
      sourceType: 'text',
      sourceUrl: null
    })
    const todoOpen = await store.createMemory({
      telegramUserId: '11111',
      content: 'Todo: renew staging SSL',
      sourceType: 'text',
      sourceUrl: null
    })
    const userId = fake.memories.get(todoDone.id)!.userId
    vectorRows.set(todoDone.id, { id: todoDone.id, content: todoDone.content, score: 0.99, userId, status: 'ACTIVE', createdAt: todoDone.createdAt.toISOString() })
    vectorRows.set(todoOpen.id, { id: todoOpen.id, content: todoOpen.content, score: 0.70, userId, status: 'ACTIVE', createdAt: todoOpen.createdAt.toISOString() })

    const updated = await store.updateMemoryStatus({
      telegramUserId: '11111',
      memoryId: todoDone.id,
      status: 'DONE'
    })

    expect(updated?.status).toBe('DONE')
    expect(updated?.completedAt).toBeInstanceOf(Date)
    expect(updated?.blockerReason).toBeNull()
    expect(deleteMemoryVector).toHaveBeenCalledWith(todoDone.id)

    // Simulate a stale vector left behind after a failed delete/race:
    // it must NOT leak into results OR crowd out topK=1 slot.
    vectorRows.set(todoDone.id, { id: todoDone.id, content: todoDone.content, score: 0.99, userId, status: 'ACTIVE', createdAt: todoDone.createdAt.toISOString() })

    const searchHits = await store.searchVectors({ telegramUserId: '11111', query: 'SSL', topK: 1 })
    expect(searchHits.map((h) => h.memoryId)).toEqual([todoOpen.id])

    const listRes = await store.listMemories({ telegramUserId: '11111', limit: 10 })
    expect(listRes.total).toBe(1)
    expect(listRes.memories.map((m) => m.id)).toEqual([todoOpen.id])
  })

  it('5. supports explicit DONE/includeDone history lookup, re-enqueues on reopen, and enforces telegramUserId isolation', async () => {
    const { store, embed, enqueueEmbed } = makeHarness()
    const user1Done = await store.createMemory({
      telegramUserId: '11111',
      content: 'Todo: finish invoice Q4',
      sourceType: 'text',
      sourceUrl: null
    })
    await store.createMemory({
      telegramUserId: '22222',
      content: 'Todo: user 2 invoice secret',
      sourceType: 'text',
      sourceUrl: null
    })

    await store.updateMemoryStatus({
      telegramUserId: '11111',
      memoryId: user1Done.id,
      status: 'DONE'
    })

    // User 2 cannot read or update User 1's memory.
    expect(await store.getMemory({ telegramUserId: '22222', memoryId: user1Done.id })).toBeNull()
    expect(
      await store.updateMemoryStatus({
        telegramUserId: '22222',
        memoryId: user1Done.id,
        status: 'ACTIVE'
      })
    ).toBeNull()

    // Explicit includeDone & status:'DONE' lookups return User 1's completed row only.
    const listAll = await store.listMemories({ telegramUserId: '11111', limit: 10, includeDone: true })
    expect(listAll.memories.map((m) => [m.id, m.status])).toEqual([[user1Done.id, 'DONE']])

    const listDoneOnly = await store.listMemories({ telegramUserId: '11111', limit: 10, status: 'DONE' })
    expect(listDoneOnly.total).toBe(1)
    expect(listDoneOnly.memories[0]?.id).toBe(user1Done.id)

    embed.mockClear()
    const searchDone = await store.searchVectors({ telegramUserId: '11111', query: 'invoice', topK: 8, status: 'DONE' })
    expect(embed).not.toHaveBeenCalled()
    expect(searchDone.map((h) => [h.memoryId, h.status])).toEqual([[user1Done.id, 'DONE']])

    // Reopening DONE -> ACTIVE clears completedAt and re-enqueues embedding.
    enqueueEmbed.mockClear()
    const reopened = await store.updateMemoryStatus({
      telegramUserId: '11111',
      memoryId: user1Done.id,
      status: 'ACTIVE'
    })
    expect(reopened?.status).toBe('ACTIVE')
    expect(reopened?.completedAt).toBeNull()
    expect(reopened?.blockerReason).toBeNull()
    expect(enqueueEmbed).toHaveBeenCalledWith(user1Done.id)
  })
})
