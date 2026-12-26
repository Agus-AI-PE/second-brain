import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { parseR2Uri } from './r2.js'
import { isAuthBillingError, mergeOcrContent } from './backfill-ocr.js'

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
