import { Prisma, PrismaClient } from '../../api/src/generated/prisma/index.js'
import type {
  MemoryListInput,
  MemoryListResult,
  MemoryRecord,
  MemorySearchHit,
  MemorySearchInput,
  MemoryStatus,
  MemoryStore
} from '@second-brain/agent'
import { Queue } from 'bullmq'
import type { Redis } from 'ioredis'
import { embedText } from './embed.js'
import { deleteMemoryVector, searchMemoryVectors } from './vector.js'
import { extractSearchSnippet } from './search-snippet.js'
import { escapeLikePattern, extractSearchTerms, fuseHybridResults, type HybridCandidate } from './hybrid-search.js'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const MEMORY_SELECT = {
  id: true,
  content: true,
  sourceType: true,
  sourceUrl: true,
  status: true,
  blockerReason: true,
  completedAt: true,
  createdAt: true
} as const

type LexicalRow = {
  id: string
  content: string
  sourceType: string
  sourceUrl: string | null
  status: MemoryStatus
  blockerReason: string | null
  createdAt: Date
  score: number
}

export type MemoryStoreDeps = {
  embed?: typeof embedText
  searchMemoryVectors?: typeof searchMemoryVectors
  deleteMemoryVector?: typeof deleteMemoryVector
  enqueueEmbed?: (memoryId: string) => Promise<void>
}

/**
 * Prisma-backed MemoryStore satisfying the @second-brain/agent contract.
 * Embedding goes through apps/api's shared embed module; vector search through Qdrant.
 */
export class PrismaMemoryStore implements MemoryStore {
  readonly embeddingQueue?: Queue<{ memoryId: string }>
  private readonly embedFn: typeof embedText
  private readonly searchVectorsFn: typeof searchMemoryVectors
  private readonly deleteVectorFn: typeof deleteMemoryVector
  private readonly enqueueEmbedFn: (memoryId: string) => Promise<void>

  constructor(
    private readonly prisma: PrismaClient,
    connection: Redis,
    deps?: MemoryStoreDeps
  ) {
    this.embedFn = deps?.embed ?? embedText
    this.searchVectorsFn = deps?.searchMemoryVectors ?? searchMemoryVectors
    this.deleteVectorFn = deps?.deleteMemoryVector ?? deleteMemoryVector
    if (deps?.enqueueEmbed) {
      this.enqueueEmbedFn = deps.enqueueEmbed
    } else {
      const queue = new Queue<{ memoryId: string }>('embedding', {
        connection,
        defaultJobOptions: {
          attempts: 5,
          backoff: { type: 'exponential', delay: 5000 },
          removeOnComplete: 100,
          removeOnFail: false
        }
      })
      this.embeddingQueue = queue
      this.enqueueEmbedFn = async (memoryId: string) => {
        await queue.add('embed', { memoryId })
      }
    }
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
  }): Promise<MemoryRecord> {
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
      },
      select: MEMORY_SELECT
    })
    await this.enqueueEmbedFn(memory.id)
    console.log(`[platform] memory queued memory=${memory.id}`)
    return memory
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
    filters: {
      sourceType?: string
      createdAfter?: Date
      createdBefore?: Date
      status?: MemoryStatus
      includeDone?: boolean
    }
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
    const statusFilter = filters.status
      ? Prisma.sql`AND m."status" = ${filters.status}::"MemoryStatus"`
      : filters.includeDone
        ? Prisma.empty
        : Prisma.sql`AND m."status" <> 'DONE'`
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
        m."status",
        m."blockerReason",
        m."createdAt",
        (${Prisma.join(scoreParts, ' + ')})::double precision AS "score"
      FROM "Memory" m
      WHERE m."userId" = ${userId}::uuid
        ${sourceTypeFilter}
        ${statusFilter}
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
      status: r.status,
      blockerReason: r.blockerReason,
      createdAt: r.createdAt instanceof Date ? r.createdAt.toISOString() : String(r.createdAt)
    }))
  }

  async searchVectors(input: MemorySearchInput): Promise<MemorySearchHit[]> {
    const user = await this.resolveUserByTelegramId(input.telegramUserId)
    if (!user) return []

    const filters = {
      sourceType: input.sourceType,
      createdAfter: input.createdAfter,
      createdBefore: input.createdBefore,
      status: input.status,
      includeDone: input.includeDone
    }
    const candidateLimit = Math.max(input.topK * 3, 15)
    // DONE items are removed from Qdrant; explicit DONE history lookups go straight to Postgres lexical search.
    const skipSemantic = input.status === 'DONE'

    // Run Qdrant semantic search and Postgres lexical/FTS search in parallel.
    // Semantic errors degrade gracefully to lexical matches when available so
    // transient OpenRouter/Cloudflare hiccups don't blind keyword recall.
    let semanticError: unknown = null
    const [semantic, lexical] = await Promise.all([
      skipSemantic
        ? Promise.resolve<HybridCandidate[]>([])
        : (async (): Promise<HybridCandidate[]> => {
            try {
              const vector = await this.embedFn(input.query)
              // Qdrant payload stores the INTERNAL user id (see createMemory → upsertMemoryVector),
              // not the telegram id — resolve before filtering.
              const hits = await this.searchVectorsFn(vector, user.id, candidateLimit, filters)
              return hits.map((h) => ({
                memoryId: h.id,
                content: h.content,
                score: h.score,
                sourceType: h.meta?.sourceType ?? 'text',
                sourceUrl: h.meta?.sourceUrl ?? null,
                status: h.meta?.status ?? 'ACTIVE',
                blockerReason: h.meta?.blockerReason ?? null,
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

    const fused = fuseHybridResults(semantic, lexical, semantic.length + lexical.length)
    if (fused.length === 0) return []

    // Reconcile status/blockerReason against Postgres before truncating to topK so
    // stale Qdrant payloads never leak DONE rows, crowd out ACTIVE/BLOCKED slots,
    // or show an outdated blockerReason.
    const metaRows = await this.prisma.memory.findMany({
      where: {
        id: { in: fused.map((h) => h.memoryId) },
        userId: user.id
      },
      select: { id: true, status: true, blockerReason: true }
    })
    const metaById = new Map(metaRows.map((r) => [r.id, r]))

    return fused
      .flatMap((h) => {
        const meta = metaById.get(h.memoryId)
        if (!meta) return []
        const allowed = input.status
          ? meta.status === input.status
          : input.includeDone || meta.status !== 'DONE'
        if (!allowed) return []
        return [{
          ...h,
          status: meta.status,
          blockerReason: meta.blockerReason,
          content: extractSearchSnippet(h.content, input.query)
        }]
      })
      .slice(0, input.topK)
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

    const statusFilter: Prisma.MemoryWhereInput = input.status
      ? { status: input.status }
      : input.includeDone
        ? {}
        : { status: { not: 'DONE' } }

    const where: Prisma.MemoryWhereInput = {
      userId: user.id,
      ...statusFilter,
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
        select: MEMORY_SELECT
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
      select: MEMORY_SELECT
    })
  }

  async updateMemoryStatus(input: {
    telegramUserId: string
    memoryId: string
    status: MemoryStatus
    blockerReason?: string | null
  }): Promise<MemoryRecord | null> {
    if (!UUID_RE.test(input.memoryId)) return null
    const user = await this.resolveUserByTelegramId(input.telegramUserId)
    if (!user) return null

    const existing = await this.prisma.memory.findFirst({
      where: { id: input.memoryId, userId: user.id },
      select: { id: true, status: true, blockerReason: true }
    })
    if (!existing) return null

    const nextStatus = input.status
    const blockerReason = nextStatus === 'BLOCKED'
      ? input.blockerReason !== undefined
        ? (input.blockerReason?.trim() || null)
        : (existing.status === 'BLOCKED' ? existing.blockerReason : null)
      : null
    const completedAt = nextStatus === 'DONE' ? new Date() : null
    const shouldReembed = existing.status === 'DONE' && nextStatus !== 'DONE'

    const updated = await this.prisma.memory.update({
      where: { id: existing.id },
      data: {
        status: nextStatus,
        blockerReason,
        completedAt,
        ...(shouldReembed ? { embeddingStatus: 'PENDING', embeddingError: null } : {})
      },
      select: MEMORY_SELECT
    })

    if (nextStatus === 'DONE') {
      await this.deleteVectorFn(updated.id).catch((err) => {
        console.warn(`[platform] failed to delete vector for DONE memory=${updated.id}: ${err instanceof Error ? err.message : err}`)
      })
    } else if (shouldReembed) {
      await this.enqueueEmbedFn(updated.id)
      console.log(`[platform] memory re-queued after reopen memory=${updated.id} status=${nextStatus}`)
    }

    return updated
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
