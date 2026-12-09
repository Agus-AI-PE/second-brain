import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { chunkMemoryContent, CHUNK_THRESHOLD_CHARS, MAX_MEMORY_CHUNKS } from './chunk.js'

describe('chunkMemoryContent', () => {
  it('returns empty array for blank content', () => {
    assert.deepEqual(chunkMemoryContent('   \n\t  '), [])
  })

  it('keeps short content as a single chunk without splitting', () => {
    const short = 'Referensi web design untuk kurasi portfolio: https://directoryyy.com'
    assert.ok(short.length <= CHUNK_THRESHOLD_CHARS)
    assert.deepEqual(chunkMemoryContent(short), [short])
  })

  it('splits medium documents into overlapping chunks covering start and end', () => {
    const start = 'AWAL DOKUMEN: Panduan Kurasi Portfolio Web Design.'
    const middle = '\n\nParagraf isi tentang tipografi, grid layout, dan studi kasus visual. '.repeat(60)
    const end = '\n\nPENUTUP: Daftar situs referensi terbaik ada di https://directoryyy.com.'
    const doc = `${start}${middle}${end}`

    const chunks = chunkMemoryContent(doc)
    assert.ok(chunks.length > 1)
    assert.ok(chunks.length <= MAX_MEMORY_CHUNKS)
    assert.ok(chunks[0]?.includes('AWAL DOKUMEN'))
    assert.ok(chunks.at(-1)?.includes('https://directoryyy.com'))
  })

  it('scales chunk size for very long documents so tail stays covered within MAX_MEMORY_CHUNKS', () => {
    const head = 'HEAD_MARKER '
    const body = 'Isi laporan tahunan sangat panjang untuk pengujian chunking dokumen besar. '.repeat(900)
    const tail = ' TAIL_MARKER_999'
    const doc = `${head}${body}${tail}`
    assert.ok(doc.length > 50_000)

    const chunks = chunkMemoryContent(doc)
    assert.ok(chunks.length <= MAX_MEMORY_CHUNKS)
    assert.ok(chunks[0]?.includes('HEAD_MARKER'))
    assert.ok(chunks.at(-1)?.includes('TAIL_MARKER_999'))
  })
})
