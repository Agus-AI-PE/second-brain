import { describe, expect, it } from 'vitest'
import { escapeLikePattern, extractSearchTerms, fuseHybridResults, type HybridCandidate } from './hybrid-search.js'

const hit = (overrides: Partial<HybridCandidate> & { memoryId: string }): HybridCandidate => ({
  content: 'sample content',
  score: 0.5,
  sourceType: 'text',
  sourceUrl: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  ...overrides
})

describe('extractSearchTerms', () => {
  it('keeps meaningful Indonesian/English tokens and 2-char domain terms while dropping stopwords', () => {
    expect(extractSearchTerms('tolong cariin referensi web design untuk kurasi portfolio ui/ux')).toEqual([
      'referensi',
      'web',
      'design',
      'kurasi',
      'portfolio',
      'ui',
      'ux'
    ])
  })

  it('deduplicates and caps extracted terms', () => {
    expect(extractSearchTerms('design design web web a b c', 2)).toEqual(['design', 'web'])
  })
})

describe('escapeLikePattern', () => {
  it('escapes SQL LIKE metacharacters literally', () => {
    expect(escapeLikePattern('100%_test\\path')).toBe('100\\%\\_test\\\\path')
  })
})

describe('fuseHybridResults', () => {
  it('ranks an exact lexical match #1 even when missing from Qdrant semantic results', () => {
    const semantic = [
      hit({ memoryId: 'sys-1', content: 'Litmus interactive system design', score: 0.72, sourceUrl: 'https://litmus.amarpandey.me/' }),
      hit({ memoryId: 'sys-2', content: 'SystemDesigner reference', score: 0.70, sourceUrl: 'https://systemdesigner.io/#/' }),
      hit({ memoryId: 'sys-3', content: 'Breakscale system design', score: 0.68, sourceUrl: 'https://breakscale.tech/' })
    ]
    const lexical = [
      hit({
        memoryId: 'web-15nov',
        content: 'Referensi web design untuk kurasi portfolio: https://directoryyy.com',
        score: 20.5,
        sourceType: 'url',
        sourceUrl: 'https://directoryyy.com',
        createdAt: '2026-11-15T10:00:00.000Z'
      })
    ]

    const fused = fuseHybridResults(semantic, lexical, 5)
    expect(fused[0]?.memoryId).toBe('web-15nov')
    expect(fused.map((r) => r.memoryId)).toEqual(['web-15nov', 'sys-1', 'sys-2', 'sys-3'])
  })

  it('boosts documents matched by both semantic and lexical search above single-source hits', () => {
    const semantic = [
      hit({ memoryId: 'a', score: 0.90 }),
      hit({ memoryId: 'both', score: 0.80, sourceUrl: null })
    ]
    const lexical = [
      hit({ memoryId: 'b', score: 12 }),
      hit({ memoryId: 'both', score: 8, sourceUrl: 'https://example.com', content: 'longer richer content from postgres' })
    ]

    const fused = fuseHybridResults(semantic, lexical, 5)
    expect(fused[0]?.memoryId).toBe('both')
    expect(fused[0]?.sourceUrl).toBe('https://example.com')
    expect(fused[0]?.content).toBe('longer richer content from postgres')
  })

  it('preserves semantic ranking when lexical returns no matches', () => {
    const semantic = [
      hit({ memoryId: 'sem-1', score: 0.85 }),
      hit({ memoryId: 'sem-2', score: 0.72 })
    ]
    const fused = fuseHybridResults(semantic, [], 5)
    expect(fused.map((r) => r.memoryId)).toEqual(['sem-1', 'sem-2'])
  })
})
