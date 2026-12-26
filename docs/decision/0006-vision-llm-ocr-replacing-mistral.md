# Replace Mistral OCR with OpenAI-Compatible Vision LLM OCR

Status: Accepted, 2026-12-27

## Konteks

Sejak 21 September 2026, Mistral menonaktifkan paket gratis untuk seluruh endpoint API langsung sehingga pemanggilan `mistral-ocr-latest` mengembalikan HTTP `402` (`billing_no_api_budget_configured`, code `2314`) pada workspace tanpa billing berbayar. Karena Second Brain adalah personal project tanpa budget paid tier Mistral, seluruh alur OCR gambar (Telegram bot, embed worker, dan `backfill-ocr`) terhenti.

## Opsi yang Dipertimbangkan

1. **Tetap Mistral OCR berbayar**: ditolak karena tidak ada budget langganan API Mistral.
2. **Hardcode SDK provider baru (mis. Groq SDK)**: ditolak karena mengikat aplikasi ke satu vendor lagi dan menambah dependency (`pnpm-lock.yaml`).
3. **Client Vision LLM OpenAI-compatible via env generik**: dipilih karena tanpa dependency baru, mudah pindah provider (Groq Cloud, OpenRouter, Gemini OpenAI-compat, Ollama lokal) hanya lewat `.env`, dan memakai limit gambar 20 MB di Groq (`qwen/qwen3.8-27b`) yang cocok dengan batas Telegram.

## Keputusan

1. **Konfigurasi env generik (`OCR_BASE_URL`, `OCR_API_KEY`, `OCR_MODEL`)**:
   - Default `OCR_BASE_URL="https://api.groq.com/openai/v1"` dan `OCR_MODEL="qwen/qwen3.8-27b"`.
   - `MISTRAL_API_KEY` tidak lagi diwajibkan oleh bot, worker, maupun `backfill-ocr`.
   - Endpoint dibentuk via string concatenation `${baseUrl}/chat/completions` (mengikuti `docs/bugs/0004`).
2. **Modul Vision OCR (`packages/agent/src/ocr.ts` dan mirror `apps/api/src/ocr.ts`)**:
   - Mengirim gambar sebagai `data:<mime>;base64,...` dengan `temperature: 0` dan prompt OCR verbatim ke Markdown.
   - Membersihkan blok `<think>...</think>` dari keluaran model Qwen 3.x sebelum disimpan.
   - Melempar error berproperti `statusCode` (dan `retryAfterMs` hasil parse `Retry-After` / `"Please try again in Xs"`) agar tetap kompatibel dengan `classifyProviderError`, retry transient, dan alert admin `401`/`402`.
   - Mitigasi limit free tier Groq `1.000` OTPM (*output tokens per minute*): default `max_tokens: 900` (`OCR_MAX_TOKENS`), otomatis kirim `reasoning_effort: "none"` untuk model `qwen/*` di Groq (`OCR_REASONING_EFFORT`), serta auto-wait & retry HTTP `429` di `backfill-ocr` (maks 2×, cap 60 detik) dan `retryTransient` (cap 15 detik).
   - `apps/api/src/ocr.ts` dimirror seperti `embed.ts`/`vector.ts` agar `apps/api` tetap tidak bergantung pada `@second-brain/agent` maupun mengubah `pnpm-lock.yaml`.
3. **PDF sementara di-defer ke degraded save**:
   - Groq Vision tidak menerima file `.pdf` mentah.
   - PDF **dengan caption**: skip OCR (tanpa alert admin), tetap arsipkan ke R2, simpan `telegramFileId` + caption via agent, dan beri tahu user bahwa ekstraksi teks PDF belum aktif.
   - PDF **tanpa caption**: berhenti sebelum upload R2 (0 orphan file) dan sarankan kirim ulang dengan caption singkat.
   - `backfill-ocr` melewati file non-gambar (termasuk PDF) tanpa menandai `mistralFileId`, dan memakai default `--delay-ms 1500` agar aman dari rate limit free tier Groq.
4. **Tanpa migrasi database**:
   - Kolom `Memory.mistralFileId` dipakai kembali sebagai penanda OCR selesai dengan format `vision:<model>` (mis. `vision:qwen/qwen3.8-27b`).

## Konsekuensi

- OCR gambar kembali berjalan di free tier Groq Cloud dan bisa dipindah ke provider OpenAI-compatible lain tanpa perubahan kode.
- Ekstraksi teks PDF otomatis sementara belum tersedia sampai ditambahkan parser PDF lokal / renderer halaman ke gambar di iterasi berikutnya.
- Nama kolom `mistralFileId` di schema DB bersifat historis hingga dirapikan pada migrasi terpisah.
- Dependency `@anvia/mistral` dibiarkan tetap di `package.json`/`pnpm-lock.yaml` pada perubahan ini agar image build (`--frozen-lockfile`) tidak berubah di luar scope.
