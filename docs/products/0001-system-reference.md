# System Reference

Status: Current (direview 2026-12-09). Sumber: implementasi aktual + PRD.

Second Brain: personal knowledge system lewat Telegram bot. Catatan/URL/foto/dokumen diarsipkan, di-OCR, di-embed, lalu bisa dicari lewat agent dengan memory dan reminder.

## Stack

- Node.js 22 + TypeScript (tsx), pnpm workspace
- Hono (REST API) + React + Vite (dashboard di `/dashboard`)
- Prisma 7.9 + PostgreSQL 16 (metadata; vektor di Qdrant)
- Redis + BullMQ (queue `embedding`, queue `send-reminder`)
- Qdrant (vektor, cosine, 2048-dim)
- Vision OCR OpenAI-compatible (default: Groq Cloud `qwen/qwen3.8-27b`, gambar saja; PDF sementara degraded save dengan caption) — lihat `decision/0006`; Cloudflare R2 (arsip permanen)
- OpenRouter embeddings via `/usr/bin/curl` — lihat `bugs/0001`
- Chat model OpenAI-compatible untuk agent (`@anvia/core`) — lihat `decision/0001`
- `@anvia/telegram` adapter (polling), `@anvia/lens` observability
- MCP stdio server (`@modelcontextprotocol/server`)

## Struktur

```
.
├── apps/
│   ├── api/               # Hono HTTP API, mount admin dashboard, BullMQ embedding worker
│   │   ├── prisma/        # schema + migrations
│   │   └── src/
│   │       ├── index.ts   # health, memory CRUD, URL scrape, /search, /dashboard
│   │       ├── worker.ts  # download → OCR → R2 → embed → Qdrant
│   │       ├── embed.ts vector.ts r2.ts queue.ts
│   ├── platform/          # Telegram bot: agent runtime, access control, reminders
│   │   └── src/
│   │       ├── index.ts bot.ts handler.ts   # wiring, polling, handling
│   │       ├── memory-store.ts              # MemoryStore contract (Prisma+Qdrant+BullMQ)
│   │       ├── reminder-worker.ts           # delayed job + sweep PENDING 60s
│   │       ├── eval.ts cli.ts               # RAG eval suite + agent CLI
│   │       └── *.test.ts                    # vitest
│   ├── dashboard/         # React + Vite admin UI
│   └── mcp-server/        # MCP stdio: 6 tools memory + lifecycle + reminders
└── packages/
    └── agent/             # @second-brain/agent: createMemoryAgent, classifier, tools,
                            # conversation memory, reminder queue, Lens observer
```

## Alur data

1. User kirim note/URL/foto/dokumen ke bot Telegram.
2. Access control: user baru `PENDING`; admin approve/deny via inline button bot atau `/dashboard`. Inline actions dibatasi validasi `@anvia/channel`: ID unik, maks 5, array kosong tidak boleh — lihat `bugs/0005`.
3. Bot persist row `Memory` dan enqueue job embedding (frasa eksplisit "simpan"/"remember this", atau intent hasil klasifikasi agent). URL disave → scrape server-side. Untuk attachment Telegram (foto/gambar/PDF), bot menjalankan pipeline terobservasi Lens (`pipelineObserver`): **download → Vision OCR → arsip R2 → agent** (dengan retry hanya untuk error transient, klasifikasi error provider, serta alert admin ter-cooldown untuk error `401`/`402`). Bila OCR gagal tetapi user menulis caption, bot tetap masuk degraded fallback (arsip R2 + `telegramFileId` + caption dikirim ke agent agar catatan tidak hilang); bila tanpa caption, pipeline berhenti sebelum upload R2 sehingga tidak meninggalkan orphan file. File PDF sementara melewati OCR (degraded save bila ada caption; ditolak sebelum R2 bila tanpa caption) — lihat `decision/0006`.
4. Worker: download file Telegram → Vision OCR → arsip R2 → chunking dokumen panjang → embed OpenRouter → upsert vektor Qdrant → catat `embeddingStatus`/`embeddingModel` dan penanda `vision:<model>` di kolom `mistralFileId` Postgres. Untuk memori gambar hasil degraded fallback (`mistralFileId: null`, `sourceUrl: r2://...`), jalankan `pnpm --dir apps/api run backfill-ocr` (default `--delay-ms 1500`; file PDF dilewati).
5. Search: bot jalankan hybrid search (Qdrant semantic + Postgres lexical/FTS digabung RRF) dengan filter `userId` + opsional `createdAfter`/`createdBefore`/`sourceType`/`status`/`includeDone`; default mengecualikan item `DONE` (tetap mengembalikan `ACTIVE` dan `BLOCKED` beserta `blockerReason`). Tersedia juga `list_memories` (kronologis/tanggal), `get_memory` (teks penuh), dan `update_memory_status` (batch `memoryIds` maks 25/panggilan dengan status `ACTIVE`/`BLOCKED`/`DONE`, menghapus vektor Qdrant saat `DONE` dan re-enqueue embedding saat dibuka ulang dari `DONE`). Agent menjawab dari hasil dalam bahasa user. Saat balasan menyebut `r2://...`, bot mengirim media inline di Telegram lewat `telegramFileId` (fallback otomatis ke presigned URL R2 bila `telegramFileId` tidak ada atau gagal).
6. Reminder: tool `set_reminder` menerima schema unified (`text` bersama + array `schedules` berisi `remindAt` & opsional `note` per tanggal, maks 31 jadwal/panggilan, validate-all-before-write + dedup) lalu menjadwalkan delayed job BullMQ; `reminder-worker` kirim via Telegram, sweep menutup gap job telat (idempoten PENDING→SENDING→SENT) — lihat `decision/0005`.
7. Tools yang sama diekspos via MCP untuk client eksternal (per-request spawn, context via env) — lihat `decision/0003`.

## Kontrak penting

- **MemoryStore**: satu kontrak, satu implementasi (Prisma + Qdrant + BullMQ). Semua akses data lewat ini (`createMemory`, hybrid `searchVectors`, `listMemories`, `getMemory`, `updateMemoryStatus`, `createReminder`). Status lifecycle `Memory` (`ACTIVE`/`BLOCKED`/`DONE`) diverifikasi ulang terhadap Postgres saat `searchVectors` agar vektor stale tidak membocorkan item `DONE` atau menampilkan `blockerReason` usang — lihat `decision/0007`.
- **Agent**: `createMemoryAgent({ store, embed, model, memory, trustedChatId, trustedTelegramUserId, scheduleReminder, maxOutputTokens, reasoningEffort, compactionReasoningEffort })` → `runAgent()`. Default `maxOutputTokens: 4096` dan `reasoning_effort: 'none'` untuk agent utama maupun compaction (dapat dikonfigurasi via `AGENT_MAX_OUTPUT_TOKENS`, `AGENT_REASONING_EFFORT`, `COMPACTION_REASONING_EFFORT`; isi `unset` agar parameter tidak dikirim — di gateway seperti Devscale, `deepseek-v4.1-flash-1214` memperlakukan `low` sebagai reasoning ON tanpa batas). Tools tahu `chatId` dan `telegramUserId` dari trusted binding, bukan dari LLM. Retry: model call di-retry maks 2 attempt (500ms→2s backoff) untuk error transient (`retries` opsi Agent dengan `shouldRetry` custom yang melewati retry pada output-limit tool-call truncation); `runAgent` tambah 1 retry ekstra untuk transient yang lolos deteksi core (mis. CF challenge page berbentuk HTTP 200 HTML, lihat `bugs/0001`). `RunAgentResult` membedakan `kind: 'blocked'` (guardrail, message user-safe ditampilkan apa adanya), `kind: 'too_large'` (output limit `truncated-tool-call`, `malformed-tool-arguments`/`incomplete-tool-call` dengan `outputTokens >= maxOutputTokens` lihat `bugs/0006`, maupun empty reply dengan `finishReason === 'length'` / `outputTokens >= maxOutputTokens` tanpa retry, pesan actionable minta dipecah), vs `kind: 'error'` (balasan non-error "kirim ulang", tanpa ❌). Boot bot melakukan warm-up ping model (silent, log-only).
- **Conversation memory**: Redis per user, TTL 24 jam, `savePolicy: 'turn'`, compaction otomatis saat proyeksi konteks > ~6K token (2 turn terakhir utuh + instruksi ringkasan yang mempertahankan detail angka/tanggal/nama/URL/`r2://`/ID); turn gagal yang berakhir dengan assistant kosong/reasoning-only tidak dipersist ke Redis (baik user maupun assistant message-nya) dan dibersihkan saat `load`. Time context (WIB + aturan relative-time) disuntik per-turn. Snippet `search_memory` dibatasi 1.500 karakter per hasil secara query-aware (pembuka + jendela di sekitar kecocokan query) agar bagian tengah/akhir dokumen panjang tetap terbaca tanpa menggembungkan history.
- **Lens**: `LensClient({ optional: true })` — disabled kalau env `ANVIA_LENS_*` kosong; flush per-request, close di shutdown.

## Layanan & perintah

| Layanan | Perintah | Port/Job |
|---|---|---|
| REST API + dashboard | `pnpm --dir apps/api run dev` | :3000 |
| Embed worker | `pnpm --dir apps/api run worker` | queue `embedding` |
| Reindex / backfill | `pnpm --dir apps/api run reindex` | re-embed stale/unindexed (`--dry-run`, `--all`, `--direct`) |
| Backfill OCR | `pnpm --dir apps/api run backfill-ocr` | Vision OCR ulang memori gambar arsip R2 yang `mistralFileId: null` (`--dry-run`, `--direct`, `--user`, `--limit`, `--delay-ms`) |
| Telegram bot | `pnpm --dir apps/platform run dev` | long-polling |
| Reminder worker | `pnpm --dir apps/platform run reminder-worker` | queue `send-reminder` + sweep 60s |
| Infra | `docker compose up -d` | Postgres 5432, Redis 6379, Qdrant 6333 |

## Environment

Lihat `.env.example` untuk daftar lengkap. Ringkas:

| Var | Tujuan |
|---|---|
| `DATABASE_URL` / `REDIS_URL` / `QDRANT_URL` | Infra |
| `EMBED_URL` / `EMBED_MODEL` / `EMBED_API_KEY` / `EMBED_DIM` | OpenRouter embeddings |
| `OPENAI_BASE_URL` / `OPENAI_API_KEY` / `AGENT_MODEL` / `AGENT_FALLBACK_MODEL` / `AGENT_FALLBACK_API_KEY` | Chat model agent (+ fallback opsional lintas provider memakai `EMBED_URL` & `AGENT_FALLBACK_API_KEY \|\| EMBED_API_KEY` saat 429/503/timeout atau model utama dihapus/unknown, dengan cooldown primary 60 detik) |
| `AGENT_MAX_OUTPUT_TOKENS` / `AGENT_REASONING_EFFORT` / `COMPACTION_REASONING_EFFORT` | Cap output token & reasoning effort opsional untuk agent utama dan compactor (default `4096`, `none`, `none`; isi `unset` agar `reasoning_effort` tidak dikirim) |
| `JUDGE_MODEL` | Model eval |
| `TELEGRAM_BOT_TOKEN` / `ADMIN_TELEGRAM_ID` | Bot + approval admin |
| `DASHBOARD_URL` | URL dashboard di pesan `/dashboard` |
| `API_PORT` | Port API + dashboard (default 3000) |
| `OCR_BASE_URL` / `OCR_API_KEY` / `OCR_MODEL` | Vision OCR OpenAI-compatible (default Groq `qwen/qwen3.8-27b`) — lihat `decision/0006` |
| `R2_*` | Arsip R2 |
| `ANVIA_LENS_*` | Observability Lens (kosong = disabled) |
| `MCP_SERVER_COMMAND` | Launch command MCP server |
