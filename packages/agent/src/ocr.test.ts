import { describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_OCR_BASE_URL,
  DEFAULT_OCR_MAX_TOKENS,
  DEFAULT_OCR_MODEL,
  extractImageText,
  isSupportedVisionMime,
  mimeFromFilename,
  parseRetryAfterMs,
  resolveOcrConfig,
  stripThinkingTags
} from './ocr.js'

describe('ocr helpers', () => {
  it('resolves defaults (including Groq Qwen reasoning_effort=none) and requires OCR_API_KEY', () => {
    expect(() => resolveOcrConfig({})).toThrow(/OCR_API_KEY is required/)
    expect(resolveOcrConfig({ OCR_API_KEY: 'gsk_test' })).toEqual({
      baseUrl: DEFAULT_OCR_BASE_URL,
      apiKey: 'gsk_test',
      model: DEFAULT_OCR_MODEL,
      maxTokens: DEFAULT_OCR_MAX_TOKENS,
      reasoningEffort: 'none'
    })
    expect(
      resolveOcrConfig({
        OCR_BASE_URL: 'https://openrouter.ai/api/v1',
        OCR_API_KEY: 'or_test',
        OCR_MODEL: 'google/gemini-2.5-flash'
      })
    ).toEqual({
      baseUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'or_test',
      model: 'google/gemini-2.5-flash',
      maxTokens: DEFAULT_OCR_MAX_TOKENS
    })
  })

  it('parses Retry-After header and Groq OTPM wait hint', () => {
    expect(parseRetryAfterMs('12', '')).toBe(12_500)
    expect(
      parseRetryAfterMs(null, 'Rate limit reached ... Please try again in 10.559999999s. Need more tokens?')
    ).toBe(11_060)
    expect(parseRetryAfterMs(null, 'no wait hint')).toBeUndefined()
  })

  it('strips <think>...</think> blocks from model output', () => {
    expect(stripThinkingTags('<think>reading text...</think>\n\n# Judul\nIsi')).toBe('# Judul\nIsi')
    expect(stripThinkingTags('<THINK>internal</THINK>Plain text')).toBe('Plain text')
  })

  it('maps filenames to MIME types and checks supported vision MIMEs', () => {
    expect(mimeFromFilename('shot.JPG')).toBe('image/jpeg')
    expect(mimeFromFilename('pic.png')).toBe('image/png')
    expect(mimeFromFilename('meme.webp')).toBe('image/webp')
    expect(mimeFromFilename('anim.gif')).toBe('image/gif')
    expect(mimeFromFilename('scan.bmp')).toBe('image/bmp')
    expect(mimeFromFilename('doc.pdf')).toBe('application/pdf')
    expect(mimeFromFilename('notes.txt')).toBeNull()

    expect(isSupportedVisionMime('image/jpeg')).toBe(true)
    expect(isSupportedVisionMime('image/png')).toBe(true)
    expect(isSupportedVisionMime('application/pdf')).toBe(false)
  })
})

describe('extractImageText', () => {
  it('calls OpenAI-compatible chat/completions with data URL and strips thinking tags', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: '<think>ocr reasoning</think>\nWorkflow coding agent' } }]
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    )

    const bytes = new Uint8Array([1, 2, 3, 4])
    const result = await extractImageText({
      bytes,
      mime: 'image/jpeg',
      config: {
        baseUrl: 'https://api.groq.com/openai/v1/',
        apiKey: 'gsk_123',
        model: 'qwen/qwen3.8-27b',
        maxTokens: 900,
        reasoningEffort: 'none'
      },
      fetchImpl
    })

    expect(result).toEqual({
      markdown: 'Workflow coding agent',
      ocrRef: 'vision:qwen/qwen3.8-27b'
    })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const [url, init] = fetchImpl.mock.calls[0]!
    expect(url).toBe('https://api.groq.com/openai/v1/chat/completions')
    expect(init?.headers).toMatchObject({
      Authorization: 'Bearer gsk_123',
      'Content-Type': 'application/json'
    })
    const parsedBody = JSON.parse(String(init?.body))
    expect(parsedBody.model).toBe('qwen/qwen3.8-27b')
    expect(parsedBody.temperature).toBe(0)
    expect(parsedBody.max_tokens).toBe(900)
    expect(parsedBody.reasoning_effort).toBe('none')
    expect(parsedBody.messages[1].content[1].image_url.url).toBe(
      `data:image/jpeg;base64,${Buffer.from(bytes).toString('base64')}`
    )
  })

  it('attaches statusCode and retryAfterMs on HTTP error responses', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      new Response('{"error":{"message":"Please try again in 10.559999999s."}}', { status: 429 })
    )

    await expect(
      extractImageText({
        bytes: new Uint8Array([1]),
        mime: 'image/png',
        config: { baseUrl: DEFAULT_OCR_BASE_URL, apiKey: 'gsk_123', model: DEFAULT_OCR_MODEL },
        fetchImpl
      })
    ).rejects.toMatchObject({
      statusCode: 429,
      retryAfterMs: 11_060,
      message: expect.stringContaining('HTTP 429')
    })
  })

  it('rejects empty bytes and unsupported MIME types like PDF', async () => {
    const config = { baseUrl: DEFAULT_OCR_BASE_URL, apiKey: 'gsk_123', model: DEFAULT_OCR_MODEL }
    await expect(extractImageText({ bytes: new Uint8Array([]), mime: 'image/jpeg', config })).rejects.toThrow(/empty/i)
    await expect(extractImageText({ bytes: new Uint8Array([1]), mime: 'application/pdf', config })).rejects.toThrow(/unsupported/i)
  })
})
