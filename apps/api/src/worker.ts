import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from './generated/prisma/index.js'
import { Worker, type Job } from 'bullmq'
import { Redis } from 'ioredis'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { deleteMemoryVector, upsertMemoryChunks } from './vector.js'
import { archiveToR2 } from './r2.js'
import { embedTexts, EMBED_MODEL, EMBED_DIM } from './embed.js'
import { chunkMemoryContent } from './chunk.js'
import { extractImageText, resolveOcrConfig } from './ocr.js'

const runCurl = promisify(execFile)

const connectionString = process.env.DATABASE_URL
if (!connectionString) throw new Error('DATABASE_URL is required')
const redisUrl = process.env.REDIS_URL
if (!redisUrl) throw new Error('REDIS_URL is required')
const ocrConfig = resolveOcrConfig(process.env)
const telegramToken = process.env.TELEGRAM_BOT_TOKEN
if (!telegramToken) throw new Error('TELEGRAM_BOT_TOKEN is required')

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString }) })
const connection = new Redis(redisUrl, { maxRetriesPerRequest: null })
const MAX_RETRIES = 5
const MAX_FILE_BYTES = 20 * 1024 * 1024

async function downloadTelegramFile(fileId: string): Promise<Uint8Array> {
  const metaRaw = await runCurl('/usr/bin/curl', [
    '-s', '--max-time', '30',
    `https://api.telegram.org/bot${telegramToken}/getFile?file_id=${encodeURIComponent(fileId)}`
  ], { maxBuffer: 1024 * 1024 })
  const meta = JSON.parse(metaRaw.stdout) as { ok: boolean; result?: { file_path?: string } }
  const filePath = meta.result?.file_path
  if (!meta.ok || !filePath) throw new Error(`Telegram getFile failed: ${metaRaw.stdout.slice(0, 120)}`)
  const fileRaw = await runCurl('/usr/bin/curl', [
    '-s', '--fail', '--max-time', '60',
    `https://api.telegram.org/file/bot${telegramToken}/${filePath}`
  ], { maxBuffer: MAX_FILE_BYTES, encoding: 'buffer' })
  if (fileRaw.stdout.length > MAX_FILE_BYTES) throw new Error('File exceeds 20MB limit')
  return new Uint8Array(fileRaw.stdout)
}

// File → Vision OCR → R2 archive → markdown
async function ocrTelegramFile(fileId: string): Promise<{ text: string; mistralFileId: string | null; archiveUrl: string }> {
  console.log(`[photo] downloading from Telegram: ${fileId.slice(0, 20)}...`)
  const bytes = await downloadTelegramFile(fileId)
  console.log(`[photo] downloaded ${bytes.length} bytes, running Vision OCR (${ocrConfig.model})...`)
  const result = await extractImageText({ bytes, mime: 'image/jpeg', config: ocrConfig })
  console.log(`[photo] OCR done (${result.markdown.length} chars), archiving to R2...`)
  const key = `telegram/${new Date().toISOString().slice(0, 10)}/${fileId}.jpg`
  const archiveUrl = await archiveToR2(key, bytes, 'image/jpeg')
  console.log(`[photo] archived: ${archiveUrl}`)
  return {
    text: result.markdown,
    mistralFileId: result.ocrRef,
    archiveUrl
  }
}

async function processJob(job: Job<{ memoryId: string }>): Promise<void> {
  const memory = await prisma.memory.findUnique({ where: { id: job.data.memoryId } })
  if (!memory) {
    job.log('memory not found, skipping')
    return
  }
  if (memory.status === 'DONE') {
    await deleteMemoryVector(memory.id).catch((err) => {
      console.warn(`[worker] failed to delete DONE vector memory=${memory.id}: ${err instanceof Error ? err.message : err}`)
    })
    console.log(`[worker] SKIP DONE memory=${memory.id} (vector removed)`)
    return
  }

  let content = memory.content
  let sourceUrl = memory.sourceUrl

  if (memory.sourceType === 'photo' && memory.telegramFileId && !content.trim()) {
    const { text, mistralFileId, archiveUrl } = await ocrTelegramFile(memory.telegramFileId)
    content = text
    sourceUrl = archiveUrl
    await prisma.memory.update({
      where: { id: memory.id },
      data: { content, mistralFileId, sourceUrl: archiveUrl }
    })
  }

  const chunks = chunkMemoryContent(content)
  if (chunks.length === 0) throw new Error('No content to embed after OCR')

  console.log(`[worker] embedding memory=${memory.id} chars=${content.length} chunks=${chunks.length} model=${EMBED_MODEL}...`)
  const vectors = await embedTexts(chunks)
  const latest = await prisma.memory.findUnique({ where: { id: memory.id }, select: { status: true, blockerReason: true } })
  if (!latest || latest.status === 'DONE') {
    await deleteMemoryVector(memory.id).catch(() => {})
    console.log(`[worker] SKIP DONE/deleted after embed memory=${memory.id}`)
    return
  }

  await upsertMemoryChunks(
    memory.id,
    content,
    chunks.map((chunk, i) => ({ document: chunk, vector: vectors[i]! })),
    {
      userId: memory.userId,
      memoryId: memory.id,
      sourceType: memory.sourceType,
      sourceUrl,
      createdAt: memory.createdAt.toISOString(),
      createdAtMs: memory.createdAt.getTime(),
      embeddingModel: EMBED_MODEL,
      status: latest.status,
      blockerReason: latest.blockerReason
    }
  )

  await prisma.memory.update({
    where: { id: memory.id },
    data: {
      embeddingStatus: 'INDEXED',
      embeddingModel: EMBED_MODEL,
      embeddedAt: new Date(),
      embeddingError: null
    }
  })
}

const worker = new Worker('embedding', processJob, {
  connection,
  concurrency: 4
})

worker.on('completed', (job) => console.log(`[worker] SAVE OK memory=${job.data.memoryId}`))
worker.on('failed', (job, err) => {
  const maxAttempts = job?.opts.attempts ?? MAX_RETRIES
  const attemptsMade = job?.attemptsMade ?? 0
  const exhausted = attemptsMade >= maxAttempts
  console.error(`[worker] SAVE FAILED (${attemptsMade}/${maxAttempts}) memory=${job?.data.memoryId}: ${err.message}`)
  if (job?.data.memoryId) {
    void prisma.memory.update({
      where: { id: job.data.memoryId },
      data: {
        embeddingStatus: exhausted ? 'FAILED' : 'PENDING',
        embeddingError: err.message.slice(0, 500)
      }
    }).catch((updateErr) => {
      console.error(`[worker] failed to record embeddingError for memory=${job.data.memoryId}: ${updateErr instanceof Error ? updateErr.message : updateErr}`)
    })
  }
})
worker.on('error', (err) => console.error('worker error:', err.message))

console.log(`Embedding worker started on ${redisUrl}, model=${EMBED_MODEL} (dim=${EMBED_DIM}), ocr=${ocrConfig.model} (${ocrConfig.baseUrl})`)

// Non-fatal startup drift check: surface stale/unindexed memories when EMBED_MODEL changes.
void prisma.memory.count({
  where: {
    status: { not: 'DONE' },
    OR: [
      { embeddingStatus: { not: 'INDEXED' } },
      { embeddingModel: null },
      { embeddingModel: { not: EMBED_MODEL } }
    ]
  }
}).then((stale) => {
  if (stale > 0) {
    console.warn(`[worker] ${stale} memory row(s) need (re)indexing for model=${EMBED_MODEL}. Run: pnpm --dir apps/api run reindex`)
  }
}).catch(() => {})
