# Lifecycle Status pada Model Memory (`ACTIVE` / `BLOCKED` / `DONE`)

Status: Accepted (2026-12-28)

## Konteks

Pengguna sering menyimpan tugas/to-do (termasuk yang tertahan dependensi eksternal tanpa tanggal `remindAt`) sebagai `Memory`. Sebelumnya `Memory` bersifat append-only tanpa status, dan `Reminder` mewajibkan `remindAt: DateTime`. Akibatnya item yang sudah selesai tetap ikut masuk ke hasil default `search_memory` dan `list_memories`, mencemari jawaban serta memboroskan token input LLM.

## Opsi

1. **Tabel `Todo` terpisah**: memisahkan catatan dan to-do, tetapi menggandakan skema, indeks pencarian, dan tool agent/MCP padahal catatan user sering bertransformasi menjadi to-do atau referensi selesai.
2. **Kolom lifecycle di `Memory` + hapus vektor Qdrant saat `DONE` (dipilih)**: menambah `status` (`MemoryStatus`: `ACTIVE | BLOCKED | DONE`, default `ACTIVE`), `blockerReason`, dan `completedAt` langsung pada `Memory`, serta indeks `[userId, status, createdAt]`.

## Keputusan

- Menambah tool host-bound `update_memory_status` (in-process di `packages/agent` dan MCP di `apps/mcp-server`).
- `BLOCKED` menyimpan `blockerReason` opsional tanpa mewajibkan `remindAt` dan tetap muncul di pencarian/list default.
- `DONE` mengisi `completedAt`, memanggil `deleteMemoryVector(memoryId)` agar tidak memakan slot top-K Qdrant maupun token LLM, dan menyisakan baris terarsip di Postgres untuk kueri riwayat eksplisit (`includeDone: true` atau `status: 'DONE'`, yang langsung lewat Postgres lexical search tanpa memanggil embedding).
- Reopen dari `DONE` ke `ACTIVE` atau `BLOCKED` membersihkan `completedAt` (dan `blockerReason` bila `ACTIVE`), menyetel `embeddingStatus = PENDING`, lalu me-re-enqueue job embedding.
- `searchVectors` merekonsiliasi `status` dan `blockerReason` otoritatif dari Postgres sebelum memotong ke `topK` sehingga payload Qdrant yang usang atau race worker tidak membocorkan item `DONE`.
- `worker.ts` dan `reindex.ts` melewati baris `DONE` (dan memastikan vektornya terhapus).

## Konsekuensi

- Migrasi Postgres diperlukan (`20261228170500_memory_lifecycle_status`) dan semua baris lama otomatis berstatus `ACTIVE`.
- `searchVectors` melakukan satu query `findMany` tambahan berdasarkan ID kandidat hasil FTS+Qdrant untuk konsistensi status.
- Pengecualian `DONE` berlaku otomatis tanpa mengubah alur simpan catatan lama.
