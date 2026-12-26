export const DEFAULT_OCR_BASE_URL = 'https://api.groq.com/openai/v1'
export const DEFAULT_OCR_MODEL = 'qwen/qwen3.8-27b'
export const DEFAULT_OCR_MAX_TOKENS = 900

export type OcrConfig = {
  baseUrl: string
  apiKey: string
  model: string
  maxTokens?: number
  reasoningEffort?: string
}

const SUPPORTED_VISION_MIMES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/bmp'
])

const OCR_SYSTEM_PROMPT = [
  'Extract all visible text from the image verbatim into clean Markdown.',
  'Preserve headings, bullet lists, tables, code blocks, URLs, numbers, dates, and symbols accurately.',
  'If the image is mainly a diagram, chart, or UI screenshot with little text, briefly summarize the key visual info after any extracted text.',
  'Do not add preamble, explanations, or commentary.'
].join(' ')

export function resolveOcrConfig(env: NodeJS.ProcessEnv = process.env): OcrConfig {
  const baseUrl = env.OCR_BASE_URL?.trim() || DEFAULT_OCR_BASE_URL
  const apiKey = env.OCR_API_KEY?.trim() || ''
  if (!apiKey) throw new Error('OCR_API_KEY is required')
  const model = env.OCR_MODEL?.trim() || DEFAULT_OCR_MODEL

  const rawMaxTokens = env.OCR_MAX_TOKENS?.trim()
  const parsedMaxTokens = rawMaxTokens ? Number(rawMaxTokens) : Number.NaN
  const maxTokens = Number.isInteger(parsedMaxTokens) && parsedMaxTokens > 0
    ? parsedMaxTokens
    : DEFAULT_OCR_MAX_TOKENS

  const explicitReasoning = env.OCR_REASONING_EFFORT?.trim()
  let reasoningEffort: string | undefined
  if (explicitReasoning) {
    reasoningEffort = explicitReasoning.toLowerCase() === 'unset' ? undefined : explicitReasoning
  } else if (baseUrl.toLowerCase().includes('api.groq.com') && model.toLowerCase().startsWith('qwen/')) {
    // Disable thinking tokens on Groq Qwen to preserve free-tier 1,000 OTPM budget.
    reasoningEffort = 'none'
  }

  return {
    baseUrl,
    apiKey,
    model,
    maxTokens,
    ...(reasoningEffort ? { reasoningEffort } : {})
  }
}

export function parseRetryAfterMs(headerValue: string | null, errorBody: string): number | undefined {
  if (headerValue) {
    const trimmed = headerValue.trim()
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const seconds = Number(trimmed)
      if (Number.isFinite(seconds) && seconds >= 0) {
        return Math.ceil(seconds * 1000) + 500
      }
    }
  }
  const match = /try again in\s+(\d+(?:\.\d+)?)\s*(ms|s|m)\b/i.exec(errorBody)
  if (!match) return undefined
  const value = Number(match[1])
  const unit = match[2]!.toLowerCase()
  if (!Number.isFinite(value) || value < 0) return undefined
  if (unit === 'ms') return Math.ceil(value)
  if (unit === 's') return Math.ceil(value * 1000) + 500
  if (unit === 'm') return Math.ceil(value * 60_000) + 500
  return undefined
}

export function stripThinkingTags(text: string): string {
  return text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim()
}

export function mimeFromFilename(filename: string): string | null {
  const lower = filename.toLowerCase()
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg'
  if (lower.endsWith('.png')) return 'image/png'
  if (lower.endsWith('.webp')) return 'image/webp'
  if (lower.endsWith('.gif')) return 'image/gif'
  if (lower.endsWith('.bmp')) return 'image/bmp'
  if (lower.endsWith('.pdf')) return 'application/pdf'
  return null
}

export function isSupportedVisionMime(mime: string): boolean {
  return SUPPORTED_VISION_MIMES.has(mime.toLowerCase())
}

type ChatCompletionsResponse = {
  choices?: Array<{
    message?: {
      content?: string | Array<{ type?: string; text?: string }> | null
    }
  }>
}

function readMessageContent(json: ChatCompletionsResponse): string {
  const content = json.choices?.[0]?.message?.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => (part?.type === 'text' && typeof part.text === 'string' ? part.text : ''))
      .join('\n')
  }
  return ''
}

export async function extractImageText(input: {
  bytes: Uint8Array
  mime: string
  config: OcrConfig
  fetchImpl?: typeof fetch
  timeoutMs?: number
}): Promise<{ markdown: string; ocrRef: string }> {
  const { bytes, mime, config } = input
  if (bytes.byteLength === 0) {
    throw new Error('OCR image bytes cannot be empty')
  }
  if (!isSupportedVisionMime(mime)) {
    throw new Error(`Unsupported OCR image MIME type: ${mime}`)
  }

  // String concatenation (not new URL()) preserves baseUrl subpaths — docs/bugs/0004.
  const endpoint = `${config.baseUrl.replace(/\/$/, '')}/chat/completions`
  const dataUrl = `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`
  const fetchFn = input.fetchImpl ?? globalThis.fetch

  const response = await fetchFn(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      model: config.model,
      temperature: 0,
      max_tokens: config.maxTokens ?? DEFAULT_OCR_MAX_TOKENS,
      ...(config.reasoningEffort ? { reasoning_effort: config.reasoningEffort } : {}),
      messages: [
        { role: 'system', content: OCR_SYSTEM_PROMPT },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Extract all visible text from this image as clean Markdown.' },
            { type: 'image_url', image_url: { url: dataUrl } }
          ]
        }
      ]
    }),
    signal: AbortSignal.timeout(input.timeoutMs ?? 60_000)
  })

  if (!response.ok) {
    const rawBody = await response.text().catch(() => '')
    const snippet = rawBody.slice(0, 500)
    const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'), rawBody)
    throw Object.assign(
      new Error(`Vision OCR API error: HTTP ${response.status}${snippet ? ` ${snippet}` : ''}`),
      {
        statusCode: response.status,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {})
      }
    )
  }

  const json = (await response.json()) as ChatCompletionsResponse
  const markdown = stripThinkingTags(readMessageContent(json))
  return { markdown, ocrRef: `vision:${config.model}` }
}
