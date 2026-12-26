import { describe, expect, it, vi } from 'vitest'
import type { PipelineObserver } from '@anvia/core/pipeline'
import {
  AttachmentStageError,
  classifyProviderError,
  createAdminAlertNotifier,
  retryTransient,
  runAttachmentPipeline,
  userMessageForAttachmentError,
  type AttachmentPipelineDeps,
  type AttachmentPipelineInput
} from './attachment-pipeline.js'

const MISTRAL_402_MSG =
  'API error occurred: Status 402 Body: {"object":"error","message":"You need a subscription to access this API.","type":"billing_no_api_budget_configured","param":null,"code":"2314","raw_status_code":402}'

const BASE_INPUT: AttachmentPipelineInput = {
  userId: '266412656',
  chatId: '266412656',
  fileId: 'AgACAgUAAxkBAAIH',
  mime: 'image/jpeg',
  ext: '.jpg',
  label: 'Screenshot',
  filename: 'photo.jpg',
  caption: 'Workflow coding agent. Simpanin yak'
}

function makeDeps(overrides: Partial<AttachmentPipelineDeps> = {}): AttachmentPipelineDeps {
  return {
    downloadFile: vi.fn(async () => new Uint8Array([1, 2, 3])),
    runOcr: vi.fn(async () => ({ markdown: 'OCR text content', mistralFileId: 'mistral-1' })),
    uploadToR2: vi.fn(async (key) => `r2://second-brain-archive/${key}`),
    runAgent: vi.fn(async () => ({ ok: true as const, reply: 'Siap, tersimpan!' })),
    notifyAdmin: vi.fn(async () => {}),
    retryDelaysMs: [0, 0],
    now: () => new Date('2026-12-26T15:32:00.000Z'),
    ...overrides
  }
}

describe('classifyProviderError', () => {
  it('classifies Mistral 402 billing body as auth_billing', () => {
    expect(classifyProviderError(new Error(MISTRAL_402_MSG))).toMatchObject({
      kind: 'auth_billing',
      statusCode: 402
    })
  })

  it('classifies 401 unauthorized as auth_billing', () => {
    expect(classifyProviderError(Object.assign(new Error('Unauthorized'), { statusCode: 401 }))).toMatchObject({
      kind: 'auth_billing',
      statusCode: 401
    })
  })

  it('classifies 429, 503, and timeout as transient', () => {
    expect(classifyProviderError(new Error('HTTP 429 rate limit'))).toMatchObject({ kind: 'transient', statusCode: 429 })
    expect(classifyProviderError(new Error('Status 503 service unavailable'))).toMatchObject({ kind: 'transient', statusCode: 503 })
    expect(classifyProviderError(new Error('request timeout'))).toMatchObject({ kind: 'transient' })
  })

  it('classifies 400 and 20MB limit as bad_input', () => {
    expect(classifyProviderError(new Error('HTTP 400 bad request'))).toMatchObject({ kind: 'bad_input', statusCode: 400 })
    expect(classifyProviderError(new Error('File exceeds 20MB limit'))).toMatchObject({ kind: 'bad_input' })
  })
})

describe('retryTransient', () => {
  it('retries transient errors until success', async () => {
    let calls = 0
    const result = await retryTransient(
      async () => {
        calls++
        if (calls < 3) throw new Error('HTTP 503 service unavailable')
        return 'ok'
      },
      { label: 'test', delaysMs: [0, 0] }
    )
    expect(result).toBe('ok')
    expect(calls).toBe(3)
  })

  it('never retries auth_billing or bad_input errors', async () => {
    let calls402 = 0
    await expect(
      retryTransient(
        async () => {
          calls402++
          throw new Error(MISTRAL_402_MSG)
        },
        { delaysMs: [0, 0] }
      )
    ).rejects.toThrow(/402/)
    expect(calls402).toBe(1)

    let calls400 = 0
    await expect(
      retryTransient(
        async () => {
          calls400++
          throw new Error('HTTP 400 invalid')
        },
        { delaysMs: [0, 0] }
      )
    ).rejects.toThrow(/400/)
    expect(calls400).toBe(1)
  })

  it('honors retryAfterMs clamped by maxRetryAfterMs when sleeping', async () => {
    const slept: number[] = []
    let calls = 0
    const result = await retryTransient(
      async () => {
        calls++
        if (calls === 1) throw Object.assign(new Error('HTTP 429 rate limit'), { statusCode: 429, retryAfterMs: 11_060 })
        if (calls === 2) throw Object.assign(new Error('HTTP 429 rate limit'), { statusCode: 429, retryAfterMs: 45_000 })
        return 'ok'
      },
      {
        delaysMs: [500, 1500],
        maxRetryAfterMs: 15_000,
        sleepFn: async (ms) => { slept.push(ms) }
      }
    )
    expect(result).toBe('ok')
    expect(slept).toEqual([11_060, 15_000])
  })
})

describe('createAdminAlertNotifier', () => {
  it('deduplicates repeated alerts for the same stage and error kind within cooldown', async () => {
    let now = 1_000
    const sendAlert = vi.fn(async () => {})
    const notify = createAdminAlertNotifier(sendAlert, 60_000, () => now)

    await notify('ocr', { kind: 'auth_billing', statusCode: 402, message: 'no budget' })
    now += 30_000
    await notify('ocr', { kind: 'auth_billing', statusCode: 402, message: 'no budget again' })
    expect(sendAlert).toHaveBeenCalledTimes(1)

    now += 31_000
    await notify('ocr', { kind: 'auth_billing', statusCode: 402, message: 'still no budget' })
    expect(sendAlert).toHaveBeenCalledTimes(2)
  })
})

describe('runAttachmentPipeline', () => {
  it('runs stages in download -> ocr -> archive-r2 -> agent order and emits Lens observer events', async () => {
    const order: string[] = []
    const stages: string[] = []
    const runEnded = vi.fn()
    const observer: PipelineObserver = {
      startRun: () => ({
        startStage: (args) => {
          stages.push(args.node.id)
          return { end: () => {}, error: () => {} }
        },
        end: runEnded,
        error: () => {}
      })
    }

    const deps = makeDeps({
      downloadFile: vi.fn(async () => {
        order.push('download')
        return new Uint8Array([9, 8, 7])
      }),
      runOcr: vi.fn(async () => {
        order.push('ocr')
        return { markdown: 'Isi penting', mistralFileId: 'm-99' }
      }),
      uploadToR2: vi.fn(async (key) => {
        order.push('archive-r2')
        return `r2://bucket/${key}`
      }),
      runAgent: vi.fn(async () => {
        order.push('agent')
        return { ok: true as const, reply: 'Tersimpan!' }
      }),
      pipelineObserver: observer
    })

    const result = await runAttachmentPipeline(deps, BASE_INPUT)
    expect(result).toEqual({
      status: 'ok',
      reply: 'Tersimpan!',
      degraded: false,
      archiveUri: 'r2://bucket/telegram/2026-12-26/AgACAgUAAxkBAAIH.jpg',
      ocrChars: 'Isi penting'.length
    })
    expect(order).toEqual(['download', 'ocr', 'archive-r2', 'agent'])
    expect(stages).toEqual(['download', 'ocr', 'archive-r2', 'agent'])
    expect(runEnded).toHaveBeenCalledTimes(1)
    expect(deps.runAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        attachment: {
          sourceUrl: 'r2://bucket/telegram/2026-12-26/AgACAgUAAxkBAAIH.jpg',
          sourceType: 'photo',
          telegramFileId: 'AgACAgUAAxkBAAIH',
          mistralFileId: 'm-99'
        }
      })
    )
  })

  it('degrades gracefully on OCR 402 with caption: alerts admin, archives R2, and calls agent', async () => {
    const notifyAdmin = vi.fn(async () => {})
    const uploadToR2 = vi.fn(async (key) => `r2://bucket/${key}`)
    const runAgent = vi.fn(async () => ({ ok: true as const, reply: 'Catatan & file tersimpan (OCR belum tersedia).' }))
    const deps = makeDeps({
      runOcr: vi.fn(async () => {
        throw new Error(MISTRAL_402_MSG)
      }),
      notifyAdmin,
      uploadToR2,
      runAgent
    })

    const result = await runAttachmentPipeline(deps, BASE_INPUT)
    expect(result.status).toBe('ok')
    expect(result.degraded).toBe(true)
    expect(notifyAdmin).toHaveBeenCalledWith('ocr', expect.objectContaining({ kind: 'auth_billing', statusCode: 402 }))
    expect(uploadToR2).toHaveBeenCalledTimes(1)
    expect(runAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: expect.stringContaining('Workflow coding agent. Simpanin yak'),
        attachment: {
          sourceUrl: 'r2://bucket/telegram/2026-12-26/AgACAgUAAxkBAAIH.jpg',
          sourceType: 'photo',
          telegramFileId: 'AgACAgUAAxkBAAIH',
          mistralFileId: null
        }
      })
    )
  })

  it('aborts before R2 upload when OCR fails with 402 and there is no caption (zero orphan files)', async () => {
    const notifyAdmin = vi.fn(async () => {})
    const uploadToR2 = vi.fn(async () => 'r2://bucket/should-not-happen')
    const runAgent = vi.fn(async () => ({ ok: true as const, reply: 'no' }))
    const deps = makeDeps({
      runOcr: vi.fn(async () => {
        throw new Error(MISTRAL_402_MSG)
      }),
      notifyAdmin,
      uploadToR2,
      runAgent
    })

    let caught: unknown
    try {
      await runAttachmentPipeline(deps, { ...BASE_INPUT, caption: undefined })
    } catch (err) {
      caught = err
    }

    expect(caught).toBeInstanceOf(AttachmentStageError)
    expect((caught as AttachmentStageError).stage).toBe('ocr')
    expect((caught as AttachmentStageError).classified.kind).toBe('auth_billing')
    expect(notifyAdmin).toHaveBeenCalledTimes(1)
    expect(uploadToR2).not.toHaveBeenCalled()
    expect(runAgent).not.toHaveBeenCalled()
    expect(userMessageForAttachmentError(caught, 'FALLBACK')).toContain('OCR')
  })

  it('maps agent error to transient fallback reply instead of file error', async () => {
    const deps = makeDeps({
      runAgent: vi.fn(async () => ({ ok: false as const, kind: 'error' as const, message: 'LLM timeout' }))
    })

    let caught: unknown
    try {
      await runAttachmentPipeline(deps, BASE_INPUT)
    } catch (err) {
      caught = err
    }

    expect(caught).toBeInstanceOf(AttachmentStageError)
    expect((caught as AttachmentStageError).stage).toBe('agent')
    expect(userMessageForAttachmentError(caught, 'TRANSIENT_REPLY')).toBe('TRANSIENT_REPLY')
  })

  it('returns user-safe message for blocked and too_large agent results', async () => {
    const blocked = await runAttachmentPipeline(
      makeDeps({
        runAgent: vi.fn(async () => ({ ok: false as const, kind: 'blocked' as const, message: 'Diblok guardrail' }))
      }),
      BASE_INPUT
    )
    expect(blocked).toMatchObject({ status: 'blocked', reply: 'Diblok guardrail' })

    const tooLarge = await runAttachmentPipeline(
      makeDeps({
        runAgent: vi.fn(async () => ({ ok: false as const, kind: 'too_large' as const, message: 'Terlalu panjang' }))
      }),
      BASE_INPUT
    )
    expect(tooLarge).toMatchObject({ status: 'too_large', reply: 'Terlalu panjang' })
  })

  it('skips Vision OCR for PDF with caption and saves via degraded fallback without alerting admin', async () => {
    const runOcr = vi.fn()
    const notifyAdmin = vi.fn(async () => {})
    const uploadToR2 = vi.fn(async (key) => `r2://bucket/${key}`)
    const runAgent = vi.fn(async () => ({ ok: true as const, reply: 'PDF dan catatan tersimpan.' }))

    const result = await runAttachmentPipeline(
      makeDeps({ runOcr, notifyAdmin, uploadToR2, runAgent }),
      { ...BASE_INPUT, mime: 'application/pdf', ext: '.pdf', label: 'PDF', filename: 'dokumen.pdf', caption: 'Kontrak sewa' }
    )

    expect(result).toMatchObject({ status: 'ok', degraded: true })
    expect(runOcr).not.toHaveBeenCalled()
    expect(notifyAdmin).not.toHaveBeenCalled()
    expect(uploadToR2).toHaveBeenCalledTimes(1)
    expect(runAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: expect.stringContaining('PDF belum diaktifkan'),
        attachment: {
          sourceUrl: 'r2://bucket/telegram/2026-12-26/AgACAgUAAxkBAAIH.pdf',
          sourceType: 'pdf',
          telegramFileId: 'AgACAgUAAxkBAAIH',
          mistralFileId: null
        }
      })
    )
  })

  it('aborts before R2 upload for PDF without caption and returns helpful PDF hint', async () => {
    const runOcr = vi.fn()
    const notifyAdmin = vi.fn(async () => {})
    const uploadToR2 = vi.fn()

    let caught: unknown
    try {
      await runAttachmentPipeline(
        makeDeps({ runOcr, notifyAdmin, uploadToR2 }),
        { ...BASE_INPUT, mime: 'application/pdf', ext: '.pdf', label: 'PDF', filename: 'dokumen.pdf', caption: undefined }
      )
    } catch (err) {
      caught = err
    }

    expect(caught).toBeInstanceOf(AttachmentStageError)
    expect((caught as AttachmentStageError).stage).toBe('ocr')
    expect((caught as AttachmentStageError).classified.kind).toBe('bad_input')
    expect(runOcr).not.toHaveBeenCalled()
    expect(notifyAdmin).not.toHaveBeenCalled()
    expect(uploadToR2).not.toHaveBeenCalled()
    expect(userMessageForAttachmentError(caught, 'FALLBACK')).toContain('PDF')
  })
})
