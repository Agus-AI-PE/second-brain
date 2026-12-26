import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from './generated/prisma/index.js'
import { Queue } from 'bullmq'
import { Redis } from 'ioredis'
import { pathToFileURL } from 'node:url'
import { downloadFromR2, parseR2Uri } from './r2.js'
import { chunkMemoryContent } from './chunk.js'
import { extractImageText, isSupportedVisionMime, mimeFromFilename, parseRetryAfterMs, resolveOcrConfig } from './ocr.js'

type BackfillArgs = {
  dryRun: boolean
  direct: boolean
  telegramUserId?: string
  limit?: number
  delayMs: number
}

const AUTH_BILLING_RE = /billing_no_api_budget|subscription|insufficient_quota|invalid.?api.?key|unauthorized|payment required/i

export function isAuthBillingError(err: unknown): boolean {
  if (err && typeof err === 'object') {
    const rec = err as Record<string, unknown>
    for (const key of ['statusCode', 'status', 'raw_status_code']) {
      const value = rec[key]
      if (value === 401 || value === 402 || value === 403) return true
    }
  }
  const message = err instanceof Error ? err.message : String(err)
  if (/"raw_status_code"\s*:\s*(401|402|403)\b/i.test(message)) return true
  if (/\b(?:status|HTTP)\s*[:=]?\s*(401|402|403)\b/i.test(message)) return true
  return AUTH_BILLING_RE.test(message)
}

export function getRateLimitWaitMs(err: unknown, maxWaitMs = 60_000): number | null {
  const rec = err && typeof err === 'object' ? (err as { statusCode?: unknown; retryAfterMs?: unknown }) : undefined
  const message = err instanceof Error ? err.message : String(err)
  const is429 = rec?.statusCode === 429 || /\b(?:status|HTTP)\s*[:=]?\s*429\b/i.test(message)
  if (!is429) return null
  const rawWait = typeof rec?.retryAfterMs === 'number' && Number.isFinite(rec.retryAfterMs)
    ? rec.retryAfterMs
    : (parseRetryAfterMs(null, message) ?? 15_000)
  return Math.min(Math.max(rawWait, 1000), maxWaitMs)
}

const MAX_429_RETRIES = 2

export function mergeOcrContent(existingContent: string, ocrMarkdown: string): string {
  const existing = existingContent.trim()
  const ocr = ocrMarkdown.trim()
  if (!ocr) return existing
  if (!existing) return ocr
  if (existing.includes(ocr)) return existing
  return `${existing}\n\n[OCR]\n${ocr}`
}

function parseArgs(argv: readonly string[]): BackfillArgs {
  const args: BackfillArgs = {
    dryRun: false,
    direct: false,
    delayMs: 1500
  }
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]
    if (flag === '--dry-run') args.dryRun = true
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
  const ocrConfig = args.dryRun ? null : resolveOcrConfig(process.env)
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
        console.log(`[backfill-ocr] user ${args.telegramUserId} not found`)
        return
      }
      userIdFilter = user.id
    }

    const targets = await prisma.memory.findMany({
      where: {
        ...(userIdFilter ? { userId: userIdFilter } : {}),
        sourceType: { in: ['photo', 'pdf', 'document'] },
        mistralFileId: null,
        sourceUrl: { startsWith: 'r2://' }
      },
      orderBy: { createdAt: 'asc' },
      ...(args.limit ? { take: args.limit } : {}),
      select: {
        id: true,
        userId: true,
        content: true,
        sourceType: true,
        sourceUrl: true,
        createdAt: true
      }
    })

    console.log(`[backfill-ocr] selected=${targets.length}${args.dryRun ? ' (--dry-run)' : ''}${args.direct ? ' (--direct)' : ''}`)
    if (args.dryRun || targets.length === 0) {
      if (args.dryRun && targets.length > 0) {
        console.log(
          `[backfill-ocr] dry-run sample: oldest=${targets[0]!.createdAt.toISOString()} newest=${targets.at(-1)!.createdAt.toISOString()}`
        )
      }
      return
    }

    let ok = 0
    let skipped = 0
    let failed = 0
    for (let i = 0; i < targets.length; i++) {
      const m = targets[i]!
      const parsedUri = parseR2Uri(m.sourceUrl!)
      const mime = parsedUri ? mimeFromFilename(parsedUri.filename) : null
      if (!mime || !isSupportedVisionMime(mime)) {
        skipped++
        console.log(`[backfill-ocr] (${i + 1}/${targets.length}) SKIP unsupported mime (${mime ?? 'unknown'}) memory=${m.id}`)
        continue
      }
      try {
        const { bytes } = await downloadFromR2(m.sourceUrl!)
        let result: { markdown: string; ocrRef: string }
        for (let attempt = 0; ; attempt++) {
          try {
            result = await extractImageText({ bytes, mime, config: ocrConfig! })
            break
          } catch (ocrErr) {
            const waitMs = getRateLimitWaitMs(ocrErr)
            if (waitMs === null || attempt >= MAX_429_RETRIES) throw ocrErr
            console.warn(
              `[backfill-ocr] (${i + 1}/${targets.length}) rate limited (429) memory=${m.id}, waiting ${(waitMs / 1000).toFixed(1)}s before retry ${attempt + 1}/${MAX_429_RETRIES}`
            )
            await new Promise((r) => setTimeout(r, waitMs))
          }
        }
        const merged = mergeOcrContent(m.content, result.markdown)
        const mistralFileId = result.ocrRef
        if (!merged.trim()) {
          skipped++
          await prisma.memory.update({
            where: { id: m.id },
            data: { mistralFileId }
          })
          console.log(`[backfill-ocr] (${i + 1}/${targets.length}) SKIP empty OCR memory=${m.id}`)
          continue
        }

        await prisma.memory.update({
          where: { id: m.id },
          data: {
            content: merged,
            mistralFileId,
            embeddingStatus: 'PENDING',
            embeddingError: null
          }
        })

        if (args.direct) {
          const [{ EMBED_MODEL, embedTexts }, { upsertMemoryChunks }] = await Promise.all([
            import('./embed.js'),
            import('./vector.js')
          ])
          const chunks = chunkMemoryContent(merged)
          const vectors = await embedTexts(chunks)
          await upsertMemoryChunks(
            m.id,
            merged,
            chunks.map((chunk, idx) => ({ document: chunk, vector: vectors[idx]! })),
            {
              userId: m.userId,
              memoryId: m.id,
              sourceType: m.sourceType,
              sourceUrl: m.sourceUrl,
              createdAt: m.createdAt.toISOString(),
              createdAtMs: m.createdAt.getTime(),
              embeddingModel: EMBED_MODEL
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
        } else {
          await queue!.add(
            'embed',
            { memoryId: m.id },
            {
              attempts: 5,
              backoff: { type: 'exponential', delay: 5000 },
              removeOnComplete: 100,
              removeOnFail: false
            }
          )
        }
        ok++
        console.log(`[backfill-ocr] (${i + 1}/${targets.length}) OK memory=${m.id} ocr_chars=${result.markdown.length}`)
      } catch (err) {
        failed++
        const msg = err instanceof Error ? err.message : String(err)
        console.error(`[backfill-ocr] (${i + 1}/${targets.length}) FAILED memory=${m.id}: ${msg}`)
        if (isAuthBillingError(err)) {
          console.error('[backfill-ocr] stopping early due to OCR auth/billing error')
          break
        }
      }

      if (args.delayMs > 0 && i + 1 < targets.length) {
        await new Promise((r) => setTimeout(r, args.delayMs))
      }
    }
    console.log(`[backfill-ocr] finished: ok=${ok} skipped=${skipped} failed=${failed}`)
  } finally {
    await queue?.close()
    await redis?.quit()
    await prisma.$disconnect()
  }
}

const isEntrypoint = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (isEntrypoint) {
  main().catch((err) => {
    console.error('[backfill-ocr] FAILED:', err instanceof Error ? err.message : err)
    process.exit(1)
  })
}
