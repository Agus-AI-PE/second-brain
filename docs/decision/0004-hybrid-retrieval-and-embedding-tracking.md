# Hybrid Retrieval, Chunking & Embedding Tracking

Status: Accepted, 2026-12-09

## Konteks

Saat `EMBED_MODEL` diganti tanpa re-embed data lama, catatan sebelum pergantian model tetap ada di PostgreSQL (muncul di dashboard), tetapi tidak dapat ditemukan oleh `search_memory` yang sebelumnya hanya membaca dense vector dari Qdrant. Selain itu:

1. Tabel `Memory` tidak melacak status/model embedding, sehingga *drift* antar Postgres dan Qdrant tidak terdeteksi dan tidak ada jalur reindex resmi.
2. Pencarian dense-only (`topK=5`) tanpa filter tanggal atau lexical match mudah gagal pada exact keyword/URL/nama brand serta saat korpus membesar.
3. Dokumen panjang (OCR PDF/scrape artikel hingga 100K karakter) sebelumnya di-embed sebagai 1 vektor tunggal.

## Keputusan

1. **Embedding tracking & CLI reindex (`apps/api`)**:
   - Tambah kolom `embeddingStatus` (`PENDING` | `INDEXED` | `FAILED`), `embeddingModel`, `embeddedAt`, dan `embeddingError` pada `Memory`.
   - Worker mencatat status/model setelah upsert ke Qdrant, mencatat error saat retry habis, dan memberi peringatan saat startup jika ditemukan baris stale (`embeddingModel !== EMBED_MODEL` atau belum `INDEXED`).
   - Tambah CLI `pnpm --dir apps/api run reindex` (mendukung `--dry-run`, `--all`, `--direct`, `--user`, `--limit`) untuk backfill/re-embed secara idempoten.
2. **Multi-chunk indexing (`apps/api/src/chunk.ts`)**:
   - Catatan <= 1.500 karakter tetap 1 vektor; dokumen panjang dipecah dengan `chunkText` (`@anvia/core/documents`, recursive, maks 16 chunk dengan ukuran dinamis) dan di-upsert sebagai multi-embedding pada satu `memoryId` (`@anvia/qdrant` otomatis mengganti point lama dan deduplikasi saat search).
3. **Hybrid Search dengan RRF (`apps/platform/src/memory-store.ts` & `hybrid-search.ts`)**:
   - `searchVectors` menjalankan Qdrant semantic search paralel dengan Postgres lexical/FTS (`ILIKE` token + `to_tsvector('simple')` + `ts_rank_cd`), lalu menggabungkannya memakai weighted Reciprocal Rank Fusion (lexical weight 1.15 vs semantic 1.0).
   - Jika jalur semantic gagal sementara (mis. Cloudflare challenge), hasil lexical tetap dikembalikan agar keyword recall tetap hidup.
4. **Filter tanggal & tool recall lengkap (`packages/agent` & `apps/mcp-server`)**:
   - `search_memory` menerima `createdAfter`, `createdBefore`, `sourceType` (default `topK=8`, maks 15).
   - Tambah tool `list_memories` (browse kronologis + filter tanggal/keyword) dan `get_memory` (isi penuh hingga 8.000 karakter), sinkron di in-process agent tools (trusted-bound ke `trustedTelegramUserId`) dan MCP stdio server (`SB_TELEGRAM_USER_ID`).

## Konsekuensi

- Migrasi Prisma baru (`20261209070000_memory_embedding_tracking`) menandai seluruh baris lama sebagai `PENDING` + `embeddingModel = NULL`, sehingga `pnpm --dir apps/api run reindex` otomatis memproses semua data lama yang perlu di-embed ulang.
- Query Qdrant dengan filter tanggal tetap kompatibel dengan point lama via post-filter `meta.createdAt`, sambil mulai menulis `createdAtMs` numerik pada setiap upsert baru.
- MCP server kini mengekspos 5 tool (`save_memory`, `search_memory`, `list_memories`, `get_memory`, `set_reminder`), dengan fallback in-process yang identik di `packages/agent`.
