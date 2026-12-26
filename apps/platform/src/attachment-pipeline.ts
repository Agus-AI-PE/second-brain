import { Pipeline, type PipelineObserver } from '@anvia/core/pipeline'
import type { AttachmentContext, RunAgentResult } from '@second-brain/agent'
import { z } from 'zod'

export type ProviderErrorKind = 'auth_billing' | 'transient' | 'bad_input' | 'unknown'

export type ClassifiedError = {
  kind: ProviderErrorKind
  statusCode?: number
  message: string
}

export type AttachmentStage = 'download' | 'ocr' | 'r2' | 'agent'

export class AttachmentStageError extends Error {
  readonly stage: AttachmentStage
  readonly classified: ClassifiedError

  constructor(stage: AttachmentStage, classified: ClassifiedError, cause?: unknown) {
    super(`[${stage}] ${classified.message}`, { cause })
    this.name = 'AttachmentStageError'
    this.stage = stage
    this.classified = classified
  }
}

const AUTH_BILLING_RE = /billing_no_api_budget|subscription|insufficient_quota|invalid.?api.?key|unauthorized|payment required/i
const BAD_INPUT_RE = /exceeds 20MB|cannot be empty|invalid file|unsupported/i
const TRANSIENT_RE = /fetch failed|econnreset|econnrefused|etimedout|und_err|timeout|timed out|abort|rate.?limit|service unavailable|bad gateway|gateway timeout|socket|network/i

function extractStatusCode(err: unknown, message: string): number | undefined {
  if (err && typeof err === 'object') {
    const rec = err as Record<string, unknown>
    for (const key of ['statusCode', 'status', 'raw_status_code']) {
      const value = rec[key]
      if (typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599) {
        return value
      }
    }
  }
  const patterns = [
    /"raw_status_code"\s*:\s*(\d{3})/i,
    /status\s*[:=]?\s*(\d{3})/i,
    /HTTP\s+(\d{3})/i
  ]
  for (const re of patterns) {
    const match = re.exec(message)
    if (match) {
      const parsed = Number(match[1])
      if (parsed >= 100 && parsed <= 599) return parsed
    }
  }
  return undefined
}

export function classifyProviderError(err: unknown): ClassifiedError {
  const message = err instanceof Error ? err.message : String(err)
  const statusCode = extractStatusCode(err, message)

  if (statusCode === 401 || statusCode === 402 || statusCode === 403 || AUTH_BILLING_RE.test(message)) {
    return { kind: 'auth_billing', ...(statusCode !== undefined ? { statusCode } : {}), message }
  }
  if (statusCode === 400 || statusCode === 413 || statusCode === 415 || statusCode === 422 || BAD_INPUT_RE.test(message)) {
    return { kind: 'bad_input', ...(statusCode !== undefined ? { statusCode } : {}), message }
  }
  if (statusCode === 408 || statusCode === 429 || (statusCode !== undefined && statusCode >= 500) || TRANSIENT_RE.test(message)) {
    return { kind: 'transient', ...(statusCode !== undefined ? { statusCode } : {}), message }
  }
  return { kind: 'unknown', ...(statusCode !== undefined ? { statusCode } : {}), message }
}

const DEFAULT_RETRY_DELAYS_MS = [500, 1500] as const
const DEFAULT_MAX_RETRY_AFTER_MS = 15_000

export async function retryTransient<T>(
  fn: () => Promise<T>,
  opts: {
    label?: string
    delaysMs?: readonly number[]
    maxRetryAfterMs?: number
    sleepFn?: (ms: number) => Promise<void>
  } = {}
): Promise<T> {
  const delays = opts.delaysMs ?? DEFAULT_RETRY_DELAYS_MS
  const label = opts.label ?? 'operation'
  const maxRetryAfterMs = opts.maxRetryAfterMs ?? DEFAULT_MAX_RETRY_AFTER_MS
  const sleep = opts.sleepFn ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn()
    } catch (err) {
      const classified = classifyProviderError(err)
      if (attempt >= delays.length || classified.kind !== 'transient') {
        throw err
      }
      const delay = delays[attempt]!
      const errRetryAfterMs = err && typeof err === 'object' && typeof (err as { retryAfterMs?: unknown }).retryAfterMs === 'number'
        ? (err as { retryAfterMs: number }).retryAfterMs
        : undefined
      const effectiveDelay = errRetryAfterMs !== undefined && errRetryAfterMs > 0 && (delay > 0 || opts.sleepFn !== undefined)
        ? Math.max(delay, Math.min(errRetryAfterMs, maxRetryAfterMs))
        : delay
      console.warn(`[bot] ${label} retry ${attempt + 1}/${delays.length} in ${effectiveDelay}ms: ${classified.message.slice(0, 200)}`)
      if (effectiveDelay > 0 || opts.sleepFn !== undefined) {
        await sleep(effectiveDelay)
      }
    }
  }
}

export type NotifyAdminFn = (stage: AttachmentStage, classified: ClassifiedError) => Promise<void>

export function createAdminAlertNotifier(
  sendAlert: (text: string) => Promise<void>,
  cooldownMs = 15 * 60 * 1000,
  nowFn: () => number = Date.now
): NotifyAdminFn {
  const lastSentByKey = new Map<string, number>()
  return async (stage, classified) => {
    const key = `${stage}:${classified.kind}`
    const now = nowFn()
    const last = lastSentByKey.get(key)
    if (last !== undefined && now - last < cooldownMs) return
    lastSentByKey.set(key, now)
    const statusLabel = classified.statusCode ? ` (HTTP ${classified.statusCode})` : ''
    const snippet = classified.message.replace(/\s+/g, ' ').trim().slice(0, 280)
    const text = `⚠️ Alert provider [${stage}]${statusLabel}: ${classified.kind}\n\n${snippet}`
    try {
      await sendAlert(text)
    } catch (err) {
      console.error(`[bot] admin alert failed (${key}): ${err instanceof Error ? err.message : err}`)
    }
  }
}

export type AttachmentPipelineInput = {
  userId: string
  chatId: string
  fileId: string
  mime: string
  ext: string
  label: string
  filename: string
  caption?: string
}

export type AttachmentPipelineResult = {
  status: 'ok' | 'blocked' | 'too_large'
  reply: string
  degraded: boolean
  archiveUri: string
  ocrChars: number
}

export type AttachmentPipelineDeps = {
  downloadFile: (fileId: string) => Promise<Uint8Array>
  runOcr: (bytes: Uint8Array, filename: string, mime: string) => Promise<{ markdown: string; mistralFileId: string | null }>
  uploadToR2: (key: string, bytes: Uint8Array, contentType: string) => Promise<string>
  runAgent: (args: {
    chatId: string
    userId: string
    prompt: string
    attachment: AttachmentContext
  }) => Promise<RunAgentResult>
  notifyAdmin?: NotifyAdminFn
  pipelineObserver?: PipelineObserver
  retryDelaysMs?: readonly number[]
  now?: () => Date
}

const AttachmentInputSchema = z.object({
  userId: z.string(),
  chatId: z.string(),
  fileId: z.string(),
  label: z.string(),
  mime: z.string(),
  ext: z.string(),
  hasCaption: z.boolean()
})

function resolveSourceType(mime: string): string {
  if (mime === 'application/pdf') return 'pdf'
  if (mime.startsWith('image/')) return 'photo'
  return 'document'
}

function buildAttachmentPrompt(params: {
  label: string
  caption: string
  ocrText: string
  ocrDegraded: ClassifiedError | null
  ocrUnsupportedPdf: boolean
}): string {
  const { label, caption, ocrText, ocrDegraded, ocrUnsupportedPdf } = params
  if (ocrUnsupportedPdf) {
    return [
      `Pengguna mengirim ${label} dengan caption, tetapi pembacaan teks otomatis (OCR) untuk file PDF belum diaktifkan saat ini.`,
      'File PDF asli sudah diarsipkan ke R2 dan akan otomatis tertaut ketika kamu memanggil save_memory.',
      'Caption adalah maksud pengguna (simpan, cari, atau konteks tambahan). Jika pengguna meminta menyimpan, panggil save_memory dengan isi caption/konteks tersebut dan sampaikan dengan jujur bahwa PDF serta catatannya sudah tersimpan tetapi ekstraksi teks otomatis untuk PDF belum aktif saat ini.',
      `Caption: "${caption}"`
    ].join('\n\n')
  }
  if (ocrDegraded) {
    return [
      `Pengguna mengirim ${label} dengan caption, tetapi layanan OCR sedang gagal sementara sehingga teks di dalam gambar/dokumen belum bisa diekstrak.`,
      'File asli sudah diarsipkan ke R2 dan akan otomatis tertaut ketika kamu memanggil save_memory.',
      'Caption adalah maksud pengguna (simpan, cari, atau konteks tambahan). Jika pengguna meminta menyimpan, panggil save_memory dengan isi caption/konteks tersebut dan sampaikan dengan jujur bahwa gambar serta catatannya sudah tersimpan tetapi ekstraksi teks OCR belum tersedia saat ini.',
      `Caption: "${caption}"`
    ].join('\n\n')
  }
  const parts = [`Pengguna mengirim ${label}.`]
  if (caption) {
    parts.push('Caption adalah maksud pengguna: bisa perintah simpan, perintah cari, atau konteks tambahan.')
    parts.push(`Caption: "${caption}"`)
  } else {
    parts.push('Tidak ada caption. Jika isinya tampak seperti informasi untuk disimpan, simpan atau tanyakan singkat bila ambigu.')
  }
  parts.push(`Isi OCR file:\n${ocrText.slice(0, 4000)}`)
  return parts.join('\n\n')
}

export async function runAttachmentPipeline(
  deps: AttachmentPipelineDeps,
  input: AttachmentPipelineInput
): Promise<AttachmentPipelineResult> {
  const caption = input.caption?.trim() ?? ''
  const sourceType = resolveSourceType(input.mime)
  const dateStr = (deps.now?.() ?? new Date()).toISOString().slice(0, 10)

  // Keep raw binary bytes in closure state so Lens (captureMode: 'full') never
  // serializes file payloads into trace spans.
  let bytes: Uint8Array | null = null
  let ocrText = ''
  let mistralFileId: string | null = null
  let ocrDegraded: ClassifiedError | null = null
  let ocrUnsupportedPdf = false
  let archiveUri = ''

  const pipeline = new Pipeline({
    id: 'telegram-attachment',
    name: 'Telegram Attachment Pipeline',
    inputSchema: AttachmentInputSchema,
    ...(deps.pipelineObserver
      ? { observability: { observers: { lens: deps.pipelineObserver }, primaryTrace: 'lens' as const } }
      : {})
  })
    .step({
      id: 'download',
      name: 'Download from Telegram',
      run: async () => {
        try {
          bytes = await retryTransient(() => deps.downloadFile(input.fileId), {
            label: 'telegram download',
            delaysMs: deps.retryDelaysMs
          })
          console.log(`[bot] FILE downloaded ${bytes.length} bytes`)
          return { byteLength: bytes.length }
        } catch (err) {
          throw new AttachmentStageError('download', classifyProviderError(err), err)
        }
      }
    })
    .step({
      id: 'ocr',
      name: 'Vision OCR',
      run: async () => {
        if (input.mime === 'application/pdf') {
          if (caption.length > 0) {
            ocrUnsupportedPdf = true
            console.warn('[bot] FILE PDF OCR skipped (degraded save with caption)')
            return { status: 'unsupported_degraded' as const, reason: 'pdf_ocr_disabled' }
          }
          throw new AttachmentStageError('ocr', { kind: 'bad_input', message: 'PDF_OCR_UNSUPPORTED' })
        }
        try {
          const ocrResult = await retryTransient(
            () => deps.runOcr(bytes!, `tg-${input.fileId}${input.ext}`, input.mime),
            { label: 'vision ocr', delaysMs: deps.retryDelaysMs }
          )
          ocrText = ocrResult.markdown
          mistralFileId = ocrResult.mistralFileId
          console.log(`[bot] FILE OCR done (${ocrText.length} chars)`)
          return { status: 'ok' as const, chars: ocrText.length, mistralFileId }
        } catch (err) {
          const classified = classifyProviderError(err)
          if (classified.kind === 'auth_billing') {
            await deps.notifyAdmin?.('ocr', classified)
          }
          if (caption.length > 0) {
            ocrDegraded = classified
            console.warn(`[bot] FILE OCR degraded (continuing with caption): ${classified.kind} ${classified.message.slice(0, 200)}`)
            return {
              status: 'degraded' as const,
              errorKind: classified.kind,
              ...(classified.statusCode !== undefined ? { statusCode: classified.statusCode } : {}),
              errorMessage: classified.message.slice(0, 300)
            }
          }
          throw new AttachmentStageError('ocr', classified, err)
        }
      }
    })
    .step({
      id: 'archive-r2',
      name: 'Archive to R2',
      run: async () => {
        const key = `telegram/${dateStr}/${input.fileId}${input.ext}`
        try {
          archiveUri = await deps.uploadToR2(key, bytes!, input.mime)
          console.log(`[bot] FILE archived ${archiveUri}`)
          return { archiveUri }
        } catch (err) {
          throw new AttachmentStageError('r2', classifyProviderError(err), err)
        }
      }
    })
    .step({
      id: 'agent',
      name: 'Run Memory Agent',
      run: async () => {
        const prompt = buildAttachmentPrompt({
          label: input.label,
          caption,
          ocrText,
          ocrDegraded,
          ocrUnsupportedPdf
        })
        const result = await deps.runAgent({
          chatId: input.chatId,
          userId: input.userId,
          prompt,
          attachment: {
            sourceUrl: archiveUri,
            sourceType,
            telegramFileId: input.fileId,
            mistralFileId
          }
        })
        if (!result.ok) {
          if (result.kind === 'blocked' || result.kind === 'too_large') {
            return {
              status: result.kind,
              reply: result.message,
              degraded: ocrDegraded !== null || ocrUnsupportedPdf
            }
          }
          throw new AttachmentStageError(
            'agent',
            classifyProviderError(new Error(result.message)),
            new Error(result.message)
          )
        }
        return {
          status: 'ok' as const,
          reply: result.reply,
          degraded: ocrDegraded !== null || ocrUnsupportedPdf
        }
      }
    })

  const runResult = await pipeline.run({
    input: {
      userId: input.userId,
      chatId: input.chatId,
      fileId: input.fileId,
      label: input.label,
      mime: input.mime,
      ext: input.ext,
      hasCaption: caption.length > 0
    },
    metadata: {
      userId: input.userId,
      sourceType,
      hasCaption: caption.length > 0
    }
  })

  return {
    status: runResult.output.status,
    reply: runResult.output.reply,
    degraded: runResult.output.degraded,
    archiveUri,
    ocrChars: ocrText.length
  }
}

export function userMessageForAttachmentError(err: unknown, transientFallbackReply: string): string {
  if (err instanceof AttachmentStageError) {
    if (err.stage === 'agent') return transientFallbackReply
    if (err.stage === 'ocr') {
      if (err.classified.message === 'PDF_OCR_UNSUPPORTED') {
        return '📄 Saat ini pembacaan teks otomatis (OCR) baru mendukung gambar/screenshot ya. Kalau mau simpan PDF ini, kirim ulang sambil tambahkan caption singkat biar tetap tersimpan!'
      }
      if (err.classified.kind === 'auth_billing') {
        return '😅 Layanan pembaca teks (OCR) sedang bermasalah nih, jadi gambarnya belum bisa dibaca otomatis. Coba kirim ulang sambil kasih caption biar tetap tersimpan ya!'
      }
      if (err.classified.kind === 'transient') {
        return '😅 Layanan pembaca teks (OCR) lagi sibuk atau timeout nih. Coba kirim ulang sebentar lagi (atau kasih caption biar langsung tersimpan) ya!'
      }
    }
    if (err.stage === 'r2') {
      return '😅 File sudah terbaca, tapi penyimpanan arsip lagi gangguan nih. Coba kirim ulang sebentar lagi ya!'
    }
    if (err.stage === 'download') {
      if (err.classified.kind === 'bad_input') {
        return '😅 Ukuran filenya terlalu besar (maksimal 20MB) atau formatnya tidak valid nih. Coba kompres lalu kirim ulang ya!'
      }
      if (err.classified.kind === 'transient') {
        return '😅 Gagal mengunduh file dari Telegram karena gangguan jaringan nih. Coba kirim ulang sebentar lagi ya!'
      }
    }
  }
  return '😅 Waduh, filenya gagal dibaca nih! Pastikan filenya gak rusak, ukuran di bawah 20MB, dan teksnya jelas, lalu coba kirim ulang ya.'
}
