# Provider Returns Non-`length` `finish_reason` on Truncated Tool Calls

Status: Active workaround

## Gejala

Saat output LLM mentok di `maxTokens` (`2048`) ketika membangun payload tool call (mis. banyak parallel tool calls), respons gagal dengan error:

```
Completion provider returned tool call "<id>" with malformed JSON arguments.
```

Alih-alih mengembalikan `CompletionProviderOutputError` berjenis `truncated-tool-call`, `@anvia/openai` melempar `malformed-tool-arguments`. Dampaknya:

1. Policy retry bawaan `@anvia/core` menganggap `malformed-tool-arguments` sebagai retryable sehingga mengirim ulang request yang persis sama (2× token & latensi, mis. `2 × 2,048 = 4,096` output tokens, tetap gagal identik).
2. Guard `kind: 'too_large'` di `runAgent` terlewati, sehingga user menerima fallback generik *"coba kirim ulang sebentar lagi"* alih-alih arahan memecah pesan.

## Penyebab

Sebagian gateway/provider OpenAI-compatible menetapkan `finish_reason: "tool_calls"` (atau `"stop"`) berdasarkan keberadaan array `message.tool_calls`, meskipun `completion_tokens` sudah menyentuh batas `max_tokens`.

Di `@anvia/openai`, `assertSafeOpenAIChatToolFinishReason` hanya melempar `kind: "truncated-tool-call"` jika `finish_reason === "length"`. Ketika `finish_reason` bukan `"length"`, parser lanjut ke `JSON.parse(fn.arguments)` pada JSON yang terpotong dan melempar `kind: "malformed-tool-arguments"`.

## Workaround

Di `packages/agent/src/agent.ts`:

- `isTruncatedToolCallError()` mengklasifikasikan `CompletionProviderOutputError` sebagai output-limit truncation baik saat `kind === 'truncated-tool-call'` **maupun** saat `kind` adalah `'malformed-tool-arguments'` / `'incomplete-tool-call'` dengan `usage.outputTokens >= MAX_OUTPUT_TOKENS` (`2048`), sehingga `runAgent` tetap mengembalikan `kind: 'too_large'`.
- `RETRY_POLICY` memakai `shouldRetryModelCall` custom yang mempertahankan perilaku retry default `@anvia/core`, tetapi mengembalikan `false` pada semua error yang terdeteksi oleh `isTruncatedToolCallError()` agar tidak membuang 2× token untuk kegagalan deterministik.
- Malformed JSON yang benar-benar terjadi di bawah cap (`outputTokens < 2048`) tetap di-retry seperti biasa.
