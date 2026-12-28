import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from './generated/prisma/index.js'
import { Queue } from 'bullmq'
import { Redis } from 'ioredis'
import { EMBED_MODEL, EMBED_DIM, embedTexts } from './embed.js'
import { chunkMemoryContent } from './chunk.js'
import { deleteMemoryVector, upsertMemoryChunks } from './vector.js'

type ReindexArgs = {
  dryRun: boolean
  all: boolean
  direct: boolean
  telegramUserId?: string
  limit?: number
  delayMs: number
}

function parseArgs(argv: readonly string[]): ReindexArgs {
  const args: ReindexArgs = {
    dryRun: false,
    all: false,
    direct: false,
    delayMs: 250
  }
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]
    if (flag === '--dry-run') args.dryRun = true
    else if (flag === '--all') args.all = true
    else if (flag === '--direct') args.direct = true
    else if (flag === '--user' && argv[i + 1]) args.telegramUserId = argv[++i]
    else if (flag === '--limit' && argv[i + 1]) args.limit = Math.max(1, Number(argv[++i]) || 0)
    else if (flag === '--delay-ms' && argv[i + 1]) args.delayMs = Math.max(0, Number(argv[++i]) || 0)
  }
  return args
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const connectionString = process.env.DATABASE_URL
  if (!connectionString) throw new Error('DATABASE_URL is required')
  const redisUrl = process.env.REDIS_URL
  if (!args.direct && !args.dryRun && !redisUrl) {
    throw new Error('REDIS_URL is required unless --dry-run or --direct is used')
  }

  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString }) })
  const redis = !args.direct && !args.dryRun && redisUrl
    ? new Redis(redisUrl, { maxRetriesPerRequest: null })
    : null
  const queue = redis ? new Queue<{ memoryId: string }>('embedding', { connection: redis }) : null

  try {
    let userIdFilter: string | undefined
    if (args.telegramUserId) {
      if (!/^\d+$/.test(args.telegramUserId)) {
        throw new Error('--user must be a numeric telegramUserId')
      }
      const user = await prisma.user.findUnique({
        where: { telegramUserId: BigInt(args.telegramUserId) },
        select: { id: true }
      })
      if (!user) {
        console.log(`[reindex] user ${args.telegramUserId} not found`)
        return
      }
      userIdFilter = user.id
    }

    const ownerWhere = userIdFilter ? { userId: userIdFilter } : {}
    const baseWhere = { ...ownerWhere, status: { not: 'DONE' as const } }
    const staleWhere = args.all
      ? baseWhere
      : {
          ...baseWhere,
          OR: [
            { embeddingStatus: { not: 'INDEXED' as const } },
            { embeddingModel: null },
            { embeddingModel: { not: EMBED_MODEL } }
          ]
        }

    const [total, indexedCurrent, failedCount, doneCount, targets] = await Promise.all([
      prisma.memory.count({ where: baseWhere }),
      prisma.memory.count({
        where: { ...baseWhere, embeddingStatus: 'INDEXED', embeddingModel: EMBED_MODEL }
      }),
      prisma.memory.count({ where: { ...baseWhere, embeddingStatus: 'FAILED' } }),
      prisma.memory.count({ where: { ...ownerWhere, status: 'DONE' } }),
      prisma.memory.findMany({
        where: staleWhere,
        orderBy: { createdAt: 'asc' },
        ...(args.limit ? { take: args.limit } : {}),
        select: {
          id: true,
          userId: true,
          content: true,
          sourceType: true,
          sourceUrl: true,
          status: true,
          blockerReason: true,
          createdAt: true,
          embeddingStatus: true,
          embeddingModel: true
        }
      })
    ])

    console.log(
      `[reindex] model=${EMBED_MODEL} dim=${EMBED_DIM} total=${total} indexed_current=${indexedCurrent} failed=${failedCount} done_skipped=${doneCount} selected=${targets.length}${args.all ? ' (--all)' : ''}`
    )

    if (args.all && !args.dryRun && doneCount > 0) {
      const doneRows = await prisma.memory.findMany({
        where: { ...ownerWhere, status: 'DONE' },
        select: { id: true }
      })
      for (const row of doneRows) {
        await deleteMemoryVector(row.id).catch(() => {})
      }
      console.log(`[reindex] ensured ${doneRows.length} DONE vector(s) removed from Qdrant`)
    }

    if (args.dryRun || targets.length === 0) {
      if (args.dryRun && targets.length > 0) {
        console.log(
          `[reindex] dry-run sample: oldest=${targets[0]!.createdAt.toISOString()} newest=${targets.at(-1)!.createdAt.toISOString()}`
        )
      }
      return
    }

    if (args.direct) {
      let ok = 0
      let skipped = 0
      let failed = 0
      for (let i = 0; i < targets.length; i++) {
        const m = targets[i]!
        if (m.status === 'DONE') {
          await deleteMemoryVector(m.id).catch(() => {})
          skipped++
          console.log(`[reindex] (${i + 1}/${targets.length}) SKIP DONE memory=${m.id}`)
          continue
        }
        const chunks = chunkMemoryContent(m.content)
        if (chunks.length === 0) {
          skipped++
          console.log(`[reindex] (${i + 1}/${targets.length}) SKIP empty memory=${m.id}`)
          continue
        }
        try {
          const vectors = await embedTexts(chunks)
          await upsertMemoryChunks(
            m.id,
            m.content,
            chunks.map((chunk, idx) => ({ document: chunk, vector: vectors[idx]! })),
            {
              userId: m.userId,
              memoryId: m.id,
              sourceType: m.sourceType,
              sourceUrl: m.sourceUrl,
              createdAt: m.createdAt.toISOString(),
              createdAtMs: m.createdAt.getTime(),
              embeddingModel: EMBED_MODEL,
              status: m.status,
              blockerReason: m.blockerReason
            }
          )
          await prisma.memory.update({
            where: { id: m.id },
            data: {
              embeddingStatus: 'INDEXED',
              embeddingModel: EMBED_MODEL,
              embeddedAt: new Date(),
              embeddingError: null
            }
          })
          ok++
          console.log(`[reindex] (${i + 1}/${targets.length}) OK memory=${m.id} chunks=${chunks.length}`)
        } catch (err) {
          failed++
          const msg = err instanceof Error ? err.message : String(err)
          await prisma.memory.update({
            where: { id: m.id },
            data: { embeddingStatus: 'FAILED', embeddingError: msg.slice(0, 500) }
          }).catch(() => {})
          console.error(`[reindex] (${i + 1}/${targets.length}) FAILED memory=${m.id}: ${msg}`)
        }
        if (args.delayMs > 0 && i + 1 < targets.length) {
          await new Promise((r) => setTimeout(r, args.delayMs))
        }
      }
      console.log(`[reindex] direct run finished: ok=${ok} skipped=${skipped} failed=${failed}`)
      return
    }

    // Queue mode: mark PENDING and enqueue in batches for the embedding worker.
    const BATCH = 50
    let queued = 0
    for (let i = 0; i < targets.length; i += BATCH) {
      const slice = targets.slice(i, i + BATCH)
      const ids = slice.map((m) => m.id)
      await prisma.memory.updateMany({
        where: { id: { in: ids } },
        data: { embeddingStatus: 'PENDING', embeddingError: null }
      })
      await queue!.addBulk(
        slice.map((m) => ({
          name: 'embed',
          data: { memoryId: m.id },
          opts: {
            attempts: 5,
            backoff: { type: 'exponential', delay: 5000 },
            removeOnComplete: 100,
            removeOnFail: false
          }
        }))
      )
      queued += slice.length
      console.log(`[reindex] queued ${queued}/${targets.length}`)
    }
    console.log(`[reindex] done — ${queued} job(s) added to 'embedding' queue`)
  } finally {
    await queue?.close()
    await redis?.quit()
    await prisma.$disconnect()
  }
}

main().catch((err) => {
  console.error('[reindex] FAILED:', err instanceof Error ? err.message : err)
  process.exit(1)
})
