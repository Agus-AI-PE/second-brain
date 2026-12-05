import { describe, expect, it, vi } from 'vitest'
import type { CompletionModel, CompletionRequest, CompletionResponse } from '@anvia/core'
import { ConversationMemoryStore } from './conversation-memory.js'
import { createMemoryAgent, runAgent } from './agent.js'
import { createFallbackCompletionModel, sanitizeModelRequest } from './providers/openai.js'

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2, cachedInputTokens: 0, cacheCreationInputTokens: 0 }

const noopMemory = () =>
  new ConversationMemoryStore({
    redis: {
      get: async () => null,
      set: async () => null,
      expire: async () => null,
      del: async () => null
    }
  })

const FULL_CAPS = {
  streaming: false, tools: true, toolChoice: false, imageInput: false,
  documentInput: false, outputSchema: false, reasoning: false
}

/** Model that throws on the first `throws` call(s), then replies. */
function flakyModel(error: Error, throws: number, reply = 'ok'): CompletionModel {
  let calls = 0
  return {
    provider: 'mock',
    modelId: 'mock-1',
    capabilities: FULL_CAPS,
    async completion(_request: CompletionRequest): Promise<CompletionResponse> {
      calls++
      if (calls <= throws) throw error
      return { choice: [{ type: 'text', text: reply }], usage, rawResponse: null }
    }
  } as unknown as CompletionModel
}

function agentWith(model: CompletionModel) {
  return createMemoryAgent({ model, store: {} as never, embed: async () => [], memory: noopMemory() })
}

describe('runAgent retry + failure kinds', () => {
  it('retries once on transient-looking failures the core retries miss (e.g. CF challenge HTML)', async () => {
    const model = flakyModel(new Error('Cloudflare challenge page returned instead of JSON'), 1)
    const completionSpy = vi.spyOn(model, 'completion')
    const result = await runAgent(agentWith(model), { telegramUserId: '123', chatId: '123', message: 'hello' })
    expect(result).toEqual({ ok: true, reply: 'ok' })
    expect(completionSpy).toHaveBeenCalledTimes(2)
  })

  it('does not retry non-transient failures', async () => {
    const model = flakyModel(new Error('invalid api key'), 1)
    const completionSpy = vi.spyOn(model, 'completion')
    const result = await runAgent(agentWith(model), { telegramUserId: '123', chatId: '123', message: 'hello' })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.kind).toBe('error')
    expect(result.message).toMatch(/invalid api key/)
    expect(completionSpy).toHaveBeenCalledTimes(1)
  })

  it('gives up after the single transient retry', async () => {
    const model = flakyModel(new Error('fetch failed'), 10)
    const result = await runAgent(agentWith(model), { telegramUserId: '123', chatId: '123', message: 'hello' })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.kind).toBe('error')
    expect(result.message).toMatch(/fetch failed/)
  }, 15_000)

  it('retries once on empty reply and returns error if still empty', async () => {
    let calls = 0
    const model: CompletionModel = {
      provider: 'mock',
      modelId: 'mock-1',
      capabilities: FULL_CAPS,
      async completion(): Promise<CompletionResponse> {
        calls++
        return { choice: [{ type: 'text', text: calls === 1 ? '   ' : 'recovered' }], usage, rawResponse: null }
      }
    } as unknown as CompletionModel
    const ok = await runAgent(agentWith(model), { telegramUserId: '123', chatId: '123', message: 'hello' })
    expect(ok).toEqual({ ok: true, reply: 'recovered' })
    expect(calls).toBe(2)

    const alwaysEmpty: CompletionModel = {
      provider: 'mock',
      modelId: 'mock-1',
      capabilities: FULL_CAPS,
      async completion(): Promise<CompletionResponse> {
        return { choice: [], usage, rawResponse: null }
      }
    } as unknown as CompletionModel
    const fail = await runAgent(agentWith(alwaysEmpty), { telegramUserId: '123', chatId: '123', message: 'hello' })
    expect(fail).toEqual({ ok: false, kind: 'error', message: 'Model returned empty reply' })
  })

  it('falls back when memory compaction returns empty summary instead of deadlocking the session', async () => {
    const data: Record<string, string> = {}
    const memory = new ConversationMemoryStore({
      redis: {
        async get(k) { return data[k] ?? null },
        async set(k, v) { data[k] = v },
        async expire() {},
        async del(k) { delete data[k] },
        async incr(k) { const n = Number(data[k] ?? '0') + 1; data[k] = String(n); return n },
        async eval(_s, _n, key, revKey, expected, next) {
          const rev = data[String(revKey)] ?? '0'
          if (rev !== String(expected)) return 0
          data[String(key)] = String(next)
          data[String(revKey)] = String(Number(rev) + 1)
          return 1
        }
      }
    })
    await memory.append({
      scope: { sessionId: 'tg:99' },
      runId: 'seed',
      turn: 1,
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'turn 1 ' + 'a'.repeat(400) }] },
        { role: 'assistant', content: [{ type: 'text', text: 'reply 1' }] },
        { role: 'user', content: [{ type: 'text', text: 'turn 2' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'reply 2' }] },
        { role: 'user', content: [{ type: 'text', text: 'turn 3' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'reply 3' }] }
      ] as never
    })

    const seenRequests: CompletionRequest[] = []
    const model: CompletionModel = {
      provider: 'mock',
      modelId: 'mock-1',
      capabilities: FULL_CAPS,
      async completion(request: CompletionRequest): Promise<CompletionResponse> {
        seenRequests.push(request)
        // Compactor call: return empty text (simulates reasoning-token exhaustion).
        if (request.instructions?.includes('Summarize the conversation transcript')) {
          return { choice: [], usage, rawResponse: null }
        }
        return { choice: [{ type: 'text', text: 'halo balik!' }], usage, rawResponse: null }
      }
    } as unknown as CompletionModel

    const agent = createMemoryAgent({
      model,
      store: {} as never,
      embed: async () => [],
      memory,
      compaction: { afterTokens: 50, recentTurns: 1 }
    })
    const result = await runAgent(agent, { telegramUserId: '99', chatId: '99', message: 'Hello' })
    expect(result).toEqual({ ok: true, reply: 'halo balik!' })
    expect(seenRequests.every((r) => r.providerOptions?.reasoning_effort === 'low')).toBe(true)
    const compactorReq = seenRequests.find((r) => r.instructions?.includes('Summarize the conversation transcript'))
    expect(compactorReq?.instructions).toContain('numbers, prices/amounts, dates/times')
    const compacted = await memory.load({ scope: { sessionId: 'tg:99' } })
    expect(compacted[0]?.role).toBe('system')
    expect(String(compacted[0]?.content)).toContain('Ringkasan otomatis (fallback)')
  })
})

describe('createFallbackCompletionModel', () => {
  it('switches to fallback on transient 503/429 errors', async () => {
    const primary = flakyModel(Object.assign(new Error('503 This model is temporarily unavailable'), { status: 503 }), 10)
    const fallback = flakyModel(new Error('unused'), 0, 'from-fallback')
    const model = createFallbackCompletionModel(primary, fallback)

    const result = await runAgent(agentWith(model), { telegramUserId: '123', chatId: '123', message: 'hello' })
    expect(result).toEqual({ ok: true, reply: 'from-fallback' })
  })

  it('switches to fallback when primary model is removed/unknown (400 Unknown model / 404 model_not_found)', async () => {
    const cases = [
      Object.assign(new Error('400 Unknown model. Call /v1/models to list the models for your key.'), { status: 400 }),
      Object.assign(new Error('404 The model `hy4-flash` does not exist or you do not have access to it.'), { status: 404, code: 'model_not_found' }),
      Object.assign(new Error('400 Model hy4-flash has been deprecated'), { status: 400 }),
      Object.assign(new Error('404 No endpoints found for hy4-flash'), { status: 404 })
    ]

    for (const err of cases) {
      const primary = flakyModel(err, 10)
      const fallback = flakyModel(new Error('unused'), 0, 'from-fallback')
      const model = createFallbackCompletionModel(primary, fallback)

      const result = await runAgent(agentWith(model), { telegramUserId: '123', chatId: '123', message: 'hello' })
      expect(result).toEqual({ ok: true, reply: 'from-fallback' })
    }
  })

  it('does not swallow unrelated client errors (e.g. 401 auth, 400 invalid payload/context length)', async () => {
    const cases = [
      Object.assign(new Error('401 Unauthorized'), { status: 401 }),
      Object.assign(new Error('400 Invalid parameter: temperature'), { status: 400 }),
      Object.assign(new Error("400 This model's maximum context length is 128000 tokens"), { status: 400 })
    ]

    for (const err of cases) {
      const primary = flakyModel(err, 10)
      const fallback = flakyModel(new Error('unused'), 0, 'should-not-run')
      const fallbackSpy = vi.spyOn(fallback, 'completion')
      const model = createFallbackCompletionModel(primary, fallback)

      const result = await runAgent(agentWith(model), { telegramUserId: '123', chatId: '123', message: 'hello' })
      expect(result.ok).toBe(false)
      expect(fallbackSpy).not.toHaveBeenCalled()
    }
  })
})

describe('sanitizeModelRequest', () => {
  it('strips temperature for GPT-5/6 and o-series models while preserving it for others', () => {
    const req = { chatHistory: [], tools: [], temperature: 0.2, maxTokens: 2048 } as unknown as CompletionRequest
    expect(sanitizeModelRequest('gpt-6-luna', req).temperature).toBeUndefined()
    expect(sanitizeModelRequest('gpt-5.6-luna', req).temperature).toBeUndefined()
    expect(sanitizeModelRequest('openai/gpt-6-luna', req).temperature).toBeUndefined()
    expect(sanitizeModelRequest('o3-mini', req).temperature).toBeUndefined()
    expect(sanitizeModelRequest('glm-4.7-flash', req).temperature).toBe(0.2)
    expect(sanitizeModelRequest('glm-5.3-flash', req).temperature).toBe(0.2)
  })
})
