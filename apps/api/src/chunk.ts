import { chunkText } from '@anvia/core/documents'

export const CHUNK_THRESHOLD_CHARS = 1_500
export const DEFAULT_CHUNK_SIZE = 1_600
export const DEFAULT_CHUNK_OVERLAP = 200
export const MAX_MEMORY_CHUNKS = 16

const SEPARATORS = ['\n\n', '\n', '. ', ' '] as const

/**
 * Split long memory content (OCR PDFs, scraped web pages) into overlapping
 * chunks for multi-vector Qdrant indexing. Short notes (<= CHUNK_THRESHOLD_CHARS)
 * stay as a single chunk to avoid extra embedding calls.
 *
 * Very long documents dynamically scale chunk size so the full document stays
 * covered within MAX_MEMORY_CHUNKS without silently dropping the tail.
 */
export function chunkMemoryContent(content: string): string[] {
  const trimmed = content.trim()
  if (!trimmed) return []
  if (trimmed.length <= CHUNK_THRESHOLD_CHARS) return [trimmed]

  let effectiveSize = Math.max(
    DEFAULT_CHUNK_SIZE,
    Math.ceil(trimmed.length / (MAX_MEMORY_CHUNKS - 1)) + DEFAULT_CHUNK_OVERLAP
  )

  for (let attempt = 0; attempt < 3; attempt++) {
    const overlap = Math.min(DEFAULT_CHUNK_OVERLAP, Math.floor(effectiveSize / 4))
    const chunks = chunkText({
      text: trimmed,
      strategy: 'recursive',
      maxSize: effectiveSize,
      overlap,
      separators: SEPARATORS
    })
      .map((c) => c.text.trim())
      .filter(Boolean)

    if (chunks.length === 0) return [trimmed]
    if (chunks.length <= MAX_MEMORY_CHUNKS) return chunks
    effectiveSize = Math.ceil(effectiveSize * 1.25)
  }

  // Guaranteed fallback: fixed-size chunks with exact budget fit.
  const fallbackSize = Math.ceil(trimmed.length / MAX_MEMORY_CHUNKS)
  const out: string[] = []
  for (let offset = 0; offset < trimmed.length; offset += fallbackSize) {
    const piece = trimmed.slice(offset, offset + fallbackSize).trim()
    if (piece) out.push(piece)
  }
  return out.slice(0, MAX_MEMORY_CHUNKS)
}
