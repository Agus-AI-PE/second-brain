import { Prisma, PrismaClient } from '../../api/src/generated/prisma/index.js'
import type { MemoryListInput, MemoryListResult, MemoryRecord, MemorySearchHit, MemorySearchInput, MemoryStore } from '@second-brain/agent'
import { Queue } from 'bullmq'
import type { Redis } from 'ioredis'
import { embedText } from './embed.js'
import { searchMemoryVectors } from './vector.js'
import { extractSearchSnippet } from './search-snippet.js'
import { escapeLikePattern, extractSearchTerms, fuseHybridResults, type HybridCandidate } from './hybrid-search.js'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

type LexicalRow = {
  id: string
  content: string
  sourceType: string
  sourceUrl: string | null
  createdAt: Date
  score: number
}

/**
 * Prisma-backed MemoryStore satisfying the @second-brain/agent contract.
 * Embedding goes through apps/api's shared embed module; vector search through Qdrant.
 */
export class PrismaMemoryStore implements MemoryStore {
  readonly embeddingQueue: Queue<{ memoryId: string }>

  constructor(
    private readonly prisma: PrismaClient,
    connection: Redis
  ) {
    this.embeddingQueue = new Queue<{ memoryId: string }>('embedding', {
      connection,
      defaultJobOptions: {
        attempts: 5,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: 100,
        removeOnFail: false
      }
    })
  }

  async resolveUserByTelegramId(telegramUserId: string) {
    return this.prisma.user.findUnique({
      where: { telegramUserId: BigInt(telegramUserId) },
      select: { id: true }
    })
  }

  async createMemory(input: {
    telegramUserId: string
    content: string
    sourceType: string
    sourceUrl: string | null
    telegramFileId?: string | null
    mistralFileId?: string | null
  }) {
    const user = await this.prisma.user.upsert({
      where: { telegramUserId: BigInt(input.telegramUserId) },
      update: {},
      create: { telegramUserId: BigInt(input.telegramUserId) }
    })
    const memory = await this.prisma.memory.create({
      data: {
        userId: user.id,
        content: input.content,
        sourceType: input.sourceType,
        sourceUrl: input.sourceUrl,
        telegramFileId: input.telegramFileId ?? null,
        mistralFileId: input.mistralFileId ?? null
      }
    })
    await this.embeddingQueue.add('embed', { memoryId: memory.id })
    console.log(`[platform] memory queued memory=${memory.id}`)
    return {
      id: memory.id,
      content: memory.content,
      sourceType: memory.sourceType,
      sourceUrl: memory.sourceUrl,
      createdAt: memory.createdAt
    }
  }

  async findAttachmentBySourceUrl(input: {
    telegramUserId: string
    sourceUrl: string
  }): Promise<{ sourceType: string; telegramFileId: string | null } | null> {
    const user = await this.resolveUserByTelegramId(input.telegramUserId)
    if (!user) return null
    return this.prisma.memory.findFirst({
      where: { userId: user.id, sourceUrl: input.sourceUrl },
      orderBy: { createdAt: 'desc' },
      select: { sourceType: true, telegramFileId: true }
    })
  }

  private async searchLexical(
    userId: string,
    query: string,
    limit: number,
    filters: { sourceType?: string; createdAfter?: Date; createdBefore?: Date }
  ): Promise<HybridCandidate[]> {
    const trimmed = query.trim()
    if (!trimmed) return []

    const phrasePattern = `%${escapeLikePattern(trimmed)}%`
    const terms = extractSearchTerms(trimmed)
    const termPatterns = terms.map((t) => `%${escapeLikePattern(t)}%`)

    const matchClauses = [
      Prisma.sql`(m."content" ILIKE ${phrasePattern} ESCAPE '\\' OR COALESCE(m."sourceUrl", '') ILIKE ${phrasePattern} ESCAPE '\\')`,
      Prisma.sql`to_tsvector('simple', COALESCE(m."content", '') || ' ' || COALESCE(m."sourceUrl", '')) @@ plainto_tsquery('simple', ${trimmed})`,
      ...termPatterns.map(
        (p) => Prisma.sql`(m."content" ILIKE ${p} ESCAPE '\\' OR COALESCE(m."sourceUrl", '') ILIKE ${p} ESCAPE '\\')`
      )
    ]

    const scoreParts = [
      Prisma.sql`(CASE WHEN m."content" ILIKE ${phrasePattern} ESCAPE '\\' OR COALESCE(m."sourceUrl", '') ILIKE ${phrasePattern} ESCAPE '\\' THEN 10.0 ELSE 0.0 END)`,
      Prisma.sql`ts_rank_cd(to_tsvector('simple', COALESCE(m."content", '') || ' ' || COALESCE(m."sourceUrl", '')), plainto_tsquery('simple', ${trimmed}))`,
      ...termPatterns.map(
        (p) => Prisma.sql`(CASE WHEN m."content" ILIKE ${p} ESCAPE '\\' OR COALESCE(m."sourceUrl", '') ILIKE ${p} ESCAPE '\\' THEN 2.0 ELSE 0.0 END)`
      )
    ]

    const sourceTypeFilter = filters.sourceType
      ? Prisma.sql`AND m."sourceType" = ${filters.sourceType}`
      : Prisma.empty
    const afterFilter = filters.createdAfter
      ? Prisma.sql`AND m."createdAt" >= ${filters.createdAfter}`
      : Prisma.empty
    const beforeFilter = filters.createdBefore
      ? Prisma.sql`AND m."createdAt" <= ${filters.createdBefore}`
      : Prisma.empty

    const rows = await this.prisma.$queryRaw<LexicalRow[]>(Prisma.sql`
      SELECT
        m."id",
        m."content",
        m."sourceType",
        m."sourceUrl",
        m."createdAt",
        (${Prisma.join(scoreParts, ' + ')})::double precision AS "score"
      FROM "Memory" m
      WHERE m."userId" = ${userId}::uuid
        ${sourceTypeFilter}
        ${afterFilter}
        ${beforeFilter}
        AND (${Prisma.join(matchClauses, ' OR ')})
      ORDER BY "score" DESC, m."createdAt" DESC
      LIMIT ${limit}
    `)

    return rows.map((r) => ({
      memoryId: r.id,
      content: r.content,
      score: Number(r.score),
      sourceType: r.sourceType,
      sourceUrl: r.sourceUrl,
      createdAt: r.createdAt instanceof Date ? r.createdAt.toISOString() : String(r.createdAt)
    }))
  }

  async searchVectors(input: MemorySearchInput): Promise<MemorySearchHit[]> {
    const user = await this.resolveUserByTelegramId(input.telegramUserId)
    if (!user) return []

    const filters = {
      sourceType: input.sourceType,
      createdAfter: input.createdAfter,
      createdBefore: input.createdBefore
    }
    const candidateLimit = Math.max(input.topK * 3, 15)

    // Run Qdrant semantic search and Postgres lexical/FTS search in parallel.
    // Semantic errors degrade gracefully to lexical matches when available so
    // transient OpenRouter/Cloudflare hiccups don't blind keyword recall.
    let semanticError: unknown = null
    const [semantic, lexical] = await Promise.all([
      (async (): Promise<HybridCandidate[]> => {
        try {
          const vector = await embedText(input.query)
          // Qdrant payload stores the INTERNAL user id (see createMemory → upsertMemoryVector),
          // not the telegram id — resolve before filtering.
          const hits = await searchMemoryVectors(vector, user.id, candidateLimit, filters)
          return hits.map((h) => ({
            memoryId: h.id,
            content: h.content,
            score: h.score,
            sourceType: h.meta?.sourceType ?? 'text',
            sourceUrl: h.meta?.sourceUrl ?? null,
            createdAt: h.meta?.createdAt ?? new Date().toISOString()
          }))
        } catch (err) {
          semanticError = err
          console.warn(`[platform] semantic search failed, falling back to lexical: ${err instanceof Error ? err.message : err}`)
          return []
        }
      })(),
      this.searchLexical(user.id, input.query, candidateLimit, filters).catch((err) => {
        console.warn(`[platform] lexical search failed, continuing with semantic only: ${err instanceof Error ? err.message : err}`)
        return [] as HybridCandidate[]
      })
    ])

    if (semanticError && lexical.length === 0) {
      throw semanticError
    }

    const fused = fuseHybridResults(semantic, lexical, input.topK)
    return fused.map((h) => ({
      ...h,
      content: extractSearchSnippet(h.content, input.query)
    }))
  }

  async listMemories(input: MemoryListInput): Promise<MemoryListResult> {
    const user = await this.resolveUserByTelegramId(input.telegramUserId)
    if (!user) return { total: 0, memories: [] }

    const limit = Math.min(Math.max(1, input.limit), 50)
    const offset = Math.max(0, input.offset ?? 0)
    const keyword = input.keyword?.trim()

    const createdAtFilter =
      input.createdAfter || input.createdBefore
        ? {
            ...(input.createdAfter ? { gte: input.createdAfter } : {}),
            ...(input.createdBefore ? { lte: input.createdBefore } : {})
          }
        : undefined

    const where: Prisma.MemoryWhereInput = {
      userId: user.id,
      ...(input.sourceType ? { sourceType: input.sourceType } : {}),
      ...(createdAtFilter ? { createdAt: createdAtFilter } : {}),
      ...(keyword
        ? {
            OR: [
              { content: { contains: keyword, mode: 'insensitive' } },
              { sourceUrl: { contains: keyword, mode: 'insensitive' } }
            ]
          }
        : {})
    }

    const [rows, total] = await Promise.all([
      this.prisma.memory.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: limit,
        skip: offset,
        select: { id: true, content: true, sourceType: true, sourceUrl: true, createdAt: true }
      }),
      this.prisma.memory.count({ where })
    ])

    return { total, memories: rows }
  }

  async getMemory(input: { telegramUserId: string; memoryId: string }): Promise<MemoryRecord | null> {
    if (!UUID_RE.test(input.memoryId)) return null
    const user = await this.resolveUserByTelegramId(input.telegramUserId)
    if (!user) return null
    return this.prisma.memory.findFirst({
      where: { id: input.memoryId, userId: user.id },
      select: { id: true, content: true, sourceType: true, sourceUrl: true, createdAt: true }
    })
  }

  async createReminder(input: { telegramUserId: string; chatId: string; text: string; remindAt: Date }) {
    const user = await this.prisma.user.upsert({
      where: { telegramUserId: BigInt(input.telegramUserId) },
      update: {},
      create: { telegramUserId: BigInt(input.telegramUserId) }
    })
    const reminder = await this.prisma.reminder.create({
      data: {
        userId: user.id,
        chatId: BigInt(input.chatId),
        text: input.text,
        remindAt: input.remindAt
      }
    })
    return { id: reminder.id, remindAt: reminder.remindAt }
  }
}

export { embedText }
