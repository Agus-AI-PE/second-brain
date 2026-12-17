# Unified Batch Reminder Schema Under Output Token Cap

Status: Accepted, 2026-12-17

## Konteks

Saat pengguna meminta penjadwalan banyak pengingat sekaligus dalam satu pesan (mis. 22 jadwal puasa qadha dengan teks doa Arab berharakat yang sama), tool `set_reminder` sebelumnya hanya menerima satu jadwal per panggilan (`{ text, remindAt }`). Akibatnya:

1. Model (`gpt-6-luna` dengan `reasoning_effort: 'low'`) mencoba memanggil `set_reminder` puluhan kali secara paralel sambil mengulang teks yang sama di setiap payload JSON.
2. Output mentok di `maxTokens: 2048` (`finish_reason: 'length'`), sehingga `@anvia/core` melempar `CompletionProviderOutputError` (`kind: 'truncated-tool-call'`) dan mengulang 1× sesuai `RETRY_POLICY` (total ~30 detik dan 2× biaya dengan hasil gagal identik).
3. Di `apps/platform`, error tersebut jatuh ke fallback generik ("coba kirim ulang sebentar lagi"), padahal mengirim ulang pesan yang sama akan terus menabrak limit yang sama.

Kita tetap ingin **mengunci `maxTokens: 2048`** sebagai hard cap biaya dan latensi per turn.

## Opsi yang Dipertimbangkan

1. **Menaikkan `maxTokens` ke 4096/8192**: ditolak karena membuka risiko lonjakan biaya & latensi untuk seluruh request, serta tetap tidak menghilangkan duplikasi teks pada bulk reminder.
2. **Memecah menjadi beberapa turn lewat instruksi prompt**: ditolak sebagai solusi utama karena bersifat *soft constraint*, membengkakkan input token (~4×) dan latensi, serta rawan menabrak `maxTurns: 6` dengan *partial side-effect* (sebagian pengingat sudah masuk DB/BullMQ lalu duplikat jika pengguna kirim ulang).
3. **Menambah tool baru (`set_reminders`)**: ditolak karena menambah overhead definisi tool pada setiap chat dan berisiko LLM tetap memanggil `set_reminder` berulang kali secara paralel.
4. **Memperluas `set_reminder` menjadi satu schema unified berbasis array**: dipilih karena deterministik, 0% risiko salah pilih tool, overhead schema paling kecil, dan menghilangkan pengulangan teks utama.

## Keputusan

1. **Unified schema `set_reminder` (`packages/agent` & `apps/mcp-server`)**:
   - Menerima `text` (teks bersama, ditulis sekali) dan `schedules: Array<{ remindAt, note? }>` dengan `min(1)` dan `max(31)` (`MAX_REMINDER_BATCH = 31`).
   - Angka `31` dipilih untuk menutup kebutuhan jadwal harian 1 bulan penuh sekaligus tetap aman di dalam budget `maxTokens: 2048` (termasuk reasoning token dan `note` singkat per tanggal) serta membatasi amplifikasi tulis ke PostgreSQL dan Redis BullMQ.
   - Jika `note` diisi, teks final per pengingat digabung (`${text}\n${note}`); `note` kosong/spasi diabaikan.
   - `trustedTelegramUserId` dan `trustedChatId` sama-sama diikat dari host (tidak bisa dipilih LLM).
2. **Validasi atomik & deduplikasi (`prepareReminderBatch` / `executeSetReminderBatch`)**:
   - Seluruh item divalidasi (format ISO 8601 + tidak di masa lalu + batas 31) **sebelum** menulis baris DB atau enqueue BullMQ satu pun (*validate-all-before-write*).
   - Item duplikat persis `(timestamp, finalText)` dalam satu batch dideduplikasi otomatis.
3. **Output tool ramping & instruksi batas batch**:
   - Output tool hanya mengembalikan `{ count, reminders: [{ reminderId, remindAt }] }` tanpa mengulang `text` agar Turn 2 tidak boros token dan tidak mempercepat memory compaction (`6_000` token).
   - Jika pengguna meminta lebih dari 31 jadwal dalam satu pesan, `BASE_INSTRUCTIONS` mengarahkan bot untuk meminta pengguna memecah permintaan menjadi batch lebih kecil (mis. per bulan) alih-alih memanggil `set_reminder` berulang kali.
4. **Handling eksplisit `truncated-tool-call`**:
   - `RunAgentResult` menambah `kind: 'too_large'` untuk `CompletionProviderOutputError` (`kind: 'truncated-tool-call'`), tidak memicu retry ekstra di `runAgent`, dan langsung menampilkan pesan user-safe yang menyarankan memecah pesan.

## Konsekuensi

- Permintaan bulk reminder hingga 31 jadwal dengan teks bersama kini selesai dalam 2 turn LLM (1 batch tool call + 1 ringkasan) tanpa menaikkan `maxTokens: 2048`.
- Jumlah tool MCP tetap 5 (`save_memory`, `search_memory`, `list_memories`, `get_memory`, `set_reminder`) dengan implementasi dan validasi bersama dari `@second-brain/agent`.
- Schema input `set_reminder` berubah dari `remindAt: string` menjadi `schedules: [{ remindAt, note? }]` (aman karena seluruh pemanggil MCP berada di dalam monorepo ini).
- Kasus ekstrem yang tetap melampaui `2048` token (mis. puluhan pengingat heterogen dengan teks panjang berbeda-beda atau konten `save_memory` sangat panjang) kini gagal secara terkendali dengan arahan memecah pesan.
