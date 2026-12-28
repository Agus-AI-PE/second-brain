export type HybridCandidate = {
  memoryId: string
  content: string
  score: number
  sourceType: string
  sourceUrl: string | null
  createdAt: string
  status?: 'ACTIVE' | 'BLOCKED' | 'DONE'
  blockerReason?: string | null
}

const STOPWORDS = new Set([
  // Indonesian
  'yang', 'dan', 'dari', 'untuk', 'dengan', 'apa', 'ada', 'itu', 'ini', 'bisa',
  'sudah', 'belum', 'tadi', 'kemarin', 'tolong', 'cari', 'cariin', 'carikan',
  'simpan', 'catatan', 'tentang', 'berapa', 'bagaimana', 'dimana', 'kapan', 'siapa',
  'aku', 'saya', 'kamu', 'dia', 'kita', 'kami', 'mereka', 'atau', 'juga', 'lagi',
  'pernah', 'sudah', 'dong', 'nih', 'ya', 'di', 'ke', 'se', 'yg', 'utk', 'dgn',
  // English
  'the', 'and', 'for', 'with', 'what', 'about', 'how', 'from', 'that', 'this',
  'have', 'has', 'was', 'were', 'are', 'find', 'search', 'saved', 'note', 'notes',
  'you', 'your', 'my', 'me', 'in', 'on', 'at', 'to', 'of', 'is', 'it', 'an', 'or'
])

/**
 * Extract significant search tokens from a natural-language query for lexical
 * Postgres matching. Keeps 2-char domain terms (ui, ux, ai, db, go) while
 * stripping common Indonesian/English stopwords.
 */
export function extractSearchTerms(query: string, maxTerms = 10): string[] {
  const seen = new Set<string>()
  for (const raw of query.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (raw.length < 2 || STOPWORDS.has(raw)) continue
    seen.add(raw)
    if (seen.size >= maxTerms) break
  }
  return [...seen]
}

/** Escape SQL LIKE metacharacters so user text matches literally with ESCAPE '\'. */
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`)
}

export type FuseHybridOptions = {
  /** RRF smoothing constant (standard default: 60). */
  rrfK?: number
  semanticWeight?: number
  lexicalWeight?: number
}

/**
 * Merge dense semantic hits (Qdrant) and lexical/FTS hits (Postgres) using
 * weighted Reciprocal Rank Fusion (RRF).
 *
 * - Items matching in BOTH semantic and lexical lists receive both scores.
 * - Lexical gets a slight edge (1.15 vs 1.0) so an exact phrase/keyword match
 *   is never crowded out by loosely related semantic neighbors — and acts as a
 *   safety net whenever Qdrant is lagging or needs reindexing.
 */
export function fuseHybridResults(
  semantic: readonly HybridCandidate[],
  lexical: readonly HybridCandidate[],
  topK: number,
  options: FuseHybridOptions = {}
): HybridCandidate[] {
  const rrfK = options.rrfK ?? 60
  const semanticWeight = options.semanticWeight ?? 1.0
  const lexicalWeight = options.lexicalWeight ?? 1.15

  const byId = new Map<string, { item: HybridCandidate; rrfScore: number }>()

  const addList = (list: readonly HybridCandidate[], weight: number) => {
    list.forEach((item, index) => {
      const contribution = weight / (rrfK + index + 1)
      const existing = byId.get(item.memoryId)
      if (existing) {
        existing.rrfScore += contribution
        // Prefer richer content / non-null sourceUrl if one side lacks it.
        if (item.content.length > existing.item.content.length) {
          existing.item = { ...existing.item, content: item.content }
        }
        if (!existing.item.sourceUrl && item.sourceUrl) {
          existing.item = { ...existing.item, sourceUrl: item.sourceUrl }
        }
      } else {
        byId.set(item.memoryId, { item, rrfScore: contribution })
      }
    })
  }

  addList(semantic, semanticWeight)
  addList(lexical, lexicalWeight)

  return [...byId.values()]
    .sort((a, b) => {
      if (b.rrfScore !== a.rrfScore) return b.rrfScore - a.rrfScore
      return b.item.createdAt.localeCompare(a.item.createdAt)
    })
    .slice(0, topK)
    .map(({ item, rrfScore }) => ({
      ...item,
      score: Number(rrfScore.toFixed(4))
    }))
}
