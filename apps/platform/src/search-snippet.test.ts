import { describe, expect, it } from 'vitest'
import { extractSearchSnippet, MAX_SEARCH_CONTENT_CHARS } from './search-snippet.js'

describe('extractSearchSnippet', () => {
  it('returns short content verbatim', () => {
    const text = 'Catatan pendek: beli kopi jam 5 sore.'
    expect(extractSearchSnippet(text, 'kopi')).toBe(text)
  })

  it('extracts opening header plus matching window from the bottom of a long document', () => {
    const header = 'JUDUL DOKUMEN: Laporan Keuangan Q4 2026 — Ringkasan Eksekutif.'
    const filler = ' Paragraf isi umum tentang operasional bulanan perusahaan.' .repeat(120)
    const tail = ' Total pajak final yang harus dibayar sebesar Rp 47.500.000 paling lambat 20 Desember 2026.'
    const doc = `${header}${filler}${tail}`
    expect(doc.length).toBeGreaterThan(5_000)

    const snippet = extractSearchSnippet(doc, 'berapa total pajak final yang harus dibayar?')
    expect(snippet.length).toBeLessThanOrEqual(MAX_SEARCH_CONTENT_CHARS + 1)
    expect(snippet).toContain('Laporan Keuangan Q4 2026')
    expect(snippet).toContain('Rp 47.500.000')
    expect(snippet).toContain('\n…\n')
  })

  it('extracts matching window from the middle of a long document with trailing ellipsis', () => {
    const header = 'Panduan Setup Server Produksi.'
    const before = ' Langkah persiapan awal dan instalasi paket dasar.' .repeat(70)
    const middle = ' Konfigurasi port Redis khusus staging adalah 6389 dengan password rahasia-staging-99.'
    const after = ' Catatan penutup dan daftar kontak tim operasional.' .repeat(70)
    const doc = `${header}${before}${middle}${after}`

    const snippet = extractSearchSnippet(doc, 'port redis staging')
    expect(snippet.length).toBeLessThanOrEqual(MAX_SEARCH_CONTENT_CHARS + 1)
    expect(snippet).toContain('Panduan Setup Server Produksi')
    expect(snippet).toContain('6389')
    expect(snippet.endsWith('…')).toBe(true)
  })

  it('falls back to plain prefix when match is near the top or purely semantic', () => {
    const doc = `Resep es kelapa jeruk nipis segar. ${'Bahan tambahan dan langkah pembuatan. '.repeat(80)}`
    const nearTop = extractSearchSnippet(doc, 'kelapa jeruk')
    expect(nearTop).not.toContain('\n…\n')
    expect(nearTop.endsWith('…')).toBe(true)
    expect(nearTop).toContain('Resep es kelapa jeruk nipis')

    const semanticOnly = extractSearchSnippet(doc, 'minuman dingin tropis')
    expect(semanticOnly).not.toContain('\n…\n')
    expect(semanticOnly.endsWith('…')).toBe(true)
    expect(semanticOnly.length).toBeLessThanOrEqual(MAX_SEARCH_CONTENT_CHARS + 1)
  })
})
