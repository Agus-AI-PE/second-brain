import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const runCurl = promisify(execFile)

const embedUrl = process.env.EMBED_URL
if (!embedUrl) throw new Error('EMBED_URL is required')

const embedEndpoint = `${embedUrl.replace(/\/$/, '')}/embeddings`
const EMBED_MODEL = process.env.EMBED_MODEL ?? 'openai/text-embedding-3-small'
const EMBED_DIM = Number(process.env.EMBED_DIM ?? 2048)

type EmbedResponse = { data?: Array<{ index?: number; embedding?: number[] }> }

async function requestEmbeddings(input: string | string[]): Promise<number[][]> {
  const { stdout: raw } = await runCurl('/usr/bin/curl', [
    '-s', '--fail', '--max-time', '60',
    embedEndpoint,
    '-H', `authorization: Bearer ${process.env.EMBED_API_KEY ?? ''}`,
    '-H', 'content-type: application/json',
    '--data-binary', JSON.stringify({ model: EMBED_MODEL, input })
  ], { maxBuffer: 50 * 1024 * 1024 })
  if (raw.includes('<!DOCTYPE')) {
    throw new Error('Embed API blocked by Cloudflare challenge page (retry later)')
  }
  const start = raw.indexOf('{')
  if (start === -1) throw new Error('Embed API returned no JSON')
  const json = JSON.parse(raw.slice(start)) as EmbedResponse
  const rows = json.data ?? []
  const ordered = rows.every((r) => typeof r.index === 'number')
    ? [...rows].sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
    : rows
  const vectors = ordered.map((r) => r.embedding)
  const expectedCount = Array.isArray(input) ? input.length : 1
  if (vectors.length !== expectedCount) {
    throw new Error(`Unexpected embedding count: got ${vectors.length}, want ${expectedCount}`)
  }
  for (const vector of vectors) {
    if (!Array.isArray(vector) || vector.length !== EMBED_DIM) {
      throw new Error(`Unexpected embedding dimension: got ${vector?.length ?? 'none'}, want ${EMBED_DIM}`)
    }
  }
  return vectors as number[][]
}

// ponytail: uses /usr/bin/curl instead of node fetch — OpenRouter's Cloudflare serves a
// JS challenge page to undici (node fetch) on this network. Ceiling: breaks if CF
// escalates to interactive challenge. Upgrade path: curl-impersonate or an embedding
// gateway (self-hosted tei/ollama) with no bot protection in front.
export async function embedText(text: string): Promise<number[]> {
  const [vector] = await requestEmbeddings(text)
  return vector!
}

/**
 * Embed one or more chunks. Sends a single batched request first and falls back
 * to sequential single-string calls if an upstream provider rejects array input.
 */
export async function embedTexts(texts: readonly string[]): Promise<number[][]> {
  if (texts.length === 0) return []
  if (texts.length === 1) return [await embedText(texts[0]!)]
  try {
    return await requestEmbeddings([...texts])
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    // Don't multiply requests during Cloudflare challenges or dimension mismatches.
    if (/cloudflare|dimension/i.test(message)) throw err
    const out: number[][] = []
    for (const text of texts) {
      out.push(await embedText(text))
    }
    return out
  }
}

export { EMBED_MODEL, EMBED_DIM }
