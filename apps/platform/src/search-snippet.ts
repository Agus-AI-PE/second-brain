/**
 * Cap per-hit memory content returned to the LLM so a single long OCR/scraped
 * document does not bloat conversation history on every subsequent turn.
 * Full content remains stored in Postgres/Qdrant.
 */
export const MAX_SEARCH_CONTENT_CHARS = 1_500

const STOPWORDS = new Set([
  // Indonesian
  'yang', 'dan', 'dari', 'untuk', 'dengan', 'apa', 'ada', 'itu', 'ini', 'bisa',
  'sudah', 'belum', 'tadi', 'kemarin', 'tolong', 'cari', 'cariin', 'carikan',
  'simpan', 'catatan', 'tentang', 'berapa', 'bagaimana', 'dimana', 'kapan', 'siapa',
  // English
  'the', 'and', 'for', 'with', 'what', 'about', 'how', 'from', 'that', 'this',
  'have', 'has', 'was', 'were', 'are', 'find', 'search', 'saved', 'note', 'notes'
])

function extractQueryTerms(query: string): string[] {
  const seen = new Set<string>()
  for (const raw of query.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (raw.length < 3 || STOPWORDS.has(raw)) continue
    seen.add(raw)
  }
  return [...seen]
}

function collectMatchPositions(haystack: string, term: string, limit = 20): number[] {
  const positions: number[] = []
  let idx = haystack.indexOf(term)
  while (idx !== -1 && positions.length < limit) {
    positions.push(idx)
    idx = haystack.indexOf(term, idx + term.length)
  }
  return positions
}

function snapToWordBoundary(text: string, index: number, maxShift = 30): number {
  if (index <= 0 || index >= text.length) return index
  if (/\s/.test(text[index - 1] ?? '')) return index
  const limit = Math.min(text.length, index + maxShift)
  for (let i = index; i < limit; i++) {
    if (/\s/.test(text[i] ?? '')) return i + 1
  }
  return index
}

/**
 * Extract a query-aware snippet up to `maxChars` from a memory hit:
 * - Short content (<= maxChars) is returned verbatim.
 * - Long content keeps a brief opening (~300 chars for title/context) plus a
 *   focused window around the densest keyword match from `query` so facts in
 *   the middle/end of long OCR PDFs or scraped articles remain visible.
 * - Falls back to the leading `maxChars` prefix when matches are already near
 *   the top or when the hit is purely semantic (no literal keyword overlap).
 */
export function extractSearchSnippet(
  content: string,
  query = '',
  maxChars = MAX_SEARCH_CONTENT_CHARS
): string {
  if (content.length <= maxChars) return content

  const prefixOnly = () => `${content.slice(0, maxChars).trimEnd()}…`
  const terms = extractQueryTerms(query)
  if (terms.length === 0 || maxChars < 400) return prefixOnly()

  const lower = content.toLowerCase()
  const matchesByTerm = terms
    .map((term) => ({ term, positions: collectMatchPositions(lower, term) }))
    .filter((entry) => entry.positions.length > 0)

  if (matchesByTerm.length === 0) return prefixOnly()

  const separator = '\n…\n'
  const headChars = Math.min(300, Math.floor(maxChars * 0.2))
  const windowBudget = maxChars - headChars - separator.length
  const leadIn = Math.floor(windowBudget * 0.25)

  // Evaluate candidate windows anchored at each match position.
  let bestPos = -1
  let bestDistinct = -1
  let bestTotal = -1
  for (const { positions } of matchesByTerm) {
    for (const pos of positions) {
      const start = Math.max(0, pos - leadIn)
      const end = start + windowBudget
      let distinct = 0
      let total = 0
      for (const other of matchesByTerm) {
        let count = 0
        for (const p of other.positions) {
          if (p >= start && p < end) count++
        }
        if (count > 0) {
          distinct++
          total += count
        }
      }
      if (distinct > bestDistinct || (distinct === bestDistinct && total > bestTotal)) {
        bestDistinct = distinct
        bestTotal = total
        bestPos = pos
      }
    }
  }

  // If the best match window already starts inside the opening header, a plain
  // prefix covers both the header and the match without an internal ellipsis.
  const rawStart = bestPos - leadIn
  if (rawStart <= headChars) return prefixOnly()

  const clampedStart = Math.min(rawStart, Math.max(headChars, content.length - windowBudget))
  const windowStart = snapToWordBoundary(content, clampedStart)
  const windowEnd = Math.min(content.length, windowStart + windowBudget)
  const head = content.slice(0, headChars).trimEnd()
  const body = content.slice(windowStart, windowEnd).trim()
  const suffix = windowEnd < content.length ? '…' : ''
  return `${head}${separator}${body}${suffix}`
}
