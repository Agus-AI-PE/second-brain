import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { parseR2Uri } from './r2.js'
import { isAuthBillingError, mergeOcrContent } from './backfill-ocr.js'
import {
  DEFAULT_OCR_BASE_URL,
  DEFAULT_OCR_MODEL,
  extractImageText,
  isSupportedVisionMime,
  mimeFromFilename,
  stripThinkingTags
} from './ocr.js'

describe('parseR2Uri', () => {
  it('parses valid r2:// URIs into bucket, key, and filename', () => {
    assert.deepEqual(
      parseR2Uri('r2://second-brain-archive/telegram/2026-12-26/photo123.jpg'),
      {
        bucket: 'second-brain-archive',
        key: 'telegram/2026-12-26/photo123.jpg',
        filename: 'photo123.jpg'
      }
    )
  })

  it('rejects invalid or non-r2 URIs', () => {
    assert.equal(parseR2Uri('https://example.com/a.jpg'), null)
    assert.equal(parseR2Uri('r2://bucket-only'), null)
    assert.equal(parseR2Uri('r2://bucket/'), null)
    assert.equal(parseR2Uri('r2://bucket/folder/'), null)
  })
})

describe('mergeOcrContent', () => {
  it('returns OCR text when existing content is empty', () => {
    assert.equal(mergeOcrContent('  \n ', 'Extracted text'), 'Extracted text')
  })

  it('appends OCR text under [OCR] marker when caption already exists', () => {
    assert.equal(
      mergeOcrContent('Workflow coding agent dari mas indra', 'Pakai deepseek lalu neon'),
      'Workflow coding agent dari mas indra\n\n[OCR]\nPakai deepseek lalu neon'
    )
  })

  it('keeps existing content when OCR markdown is blank', () => {
    assert.equal(mergeOcrContent('Caption only', '   '), 'Caption only')
  })
})

describe('isAuthBillingError', () => {
  it('detects Mistral 402 billing JSON body and 401 status errors', () => {
    const mistral402 = new Error(
      'API error occurred: Status 402 Body: {"object":"error","message":"You need a subscription","type":"billing_no_api_budget_configured","raw_status_code":402}'
    )
    assert.equal(isAuthBillingError(mistral402), true)
    assert.equal(isAuthBillingError(Object.assign(new Error('Unauthorized'), { statusCode: 401 })), true)
  })

  it('returns false for transient 500/timeout errors', () => {
    assert.equal(isAuthBillingError(new Error('HTTP 503 service unavailable')), false)
    assert.equal(isAuthBillingError(new Error('request timeout')), false)
  })
})

describe('api ocr helpers', () => {
  it('strips thinking tags and detects vision MIME types', () => {
    assert.equal(stripThinkingTags('<think>hmm</think>\nHasil OCR'), 'Hasil OCR')
    assert.equal(mimeFromFilename('scan.WEBP'), 'image/webp')
    assert.equal(mimeFromFilename('doc.pdf'), 'application/pdf')
    assert.equal(isSupportedVisionMime('image/webp'), true)
    assert.equal(isSupportedVisionMime('application/pdf'), false)
  })

  it('calls OpenAI-compatible Vision endpoint and propagates statusCode on error', async () => {
    const okFetch: typeof fetch = async (url, init) => {
      assert.equal(url, `${DEFAULT_OCR_BASE_URL}/chat/completions`)
      assert.equal((init?.headers as Record<string, string>).Authorization, 'Bearer gsk_api')
      return new Response(
        JSON.stringify({ choices: [{ message: { content: '<think>x</think>Teks gambar' } }] }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }
    const ok = await extractImageText({
      bytes: new Uint8Array([1, 2, 3]),
      mime: 'image/jpeg',
      config: { baseUrl: DEFAULT_OCR_BASE_URL, apiKey: 'gsk_api', model: DEFAULT_OCR_MODEL },
      fetchImpl: okFetch
    })
    assert.deepEqual(ok, { markdown: 'Teks gambar', ocrRef: `vision:${DEFAULT_OCR_MODEL}` })

    const errFetch: typeof fetch = async () => new Response('rate limit', { status: 429 })
    await assert.rejects(
      () =>
        extractImageText({
          bytes: new Uint8Array([1]),
          mime: 'image/png',
          config: { baseUrl: DEFAULT_OCR_BASE_URL, apiKey: 'gsk_api', model: DEFAULT_OCR_MODEL },
          fetchImpl: errFetch
        }),
      (err: unknown) =>
        err instanceof Error &&
        (err as { statusCode?: number }).statusCode === 429 &&
        err.message.includes('HTTP 429')
    )
  })
})
