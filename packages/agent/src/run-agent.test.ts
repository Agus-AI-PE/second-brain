import { describe, expect, it, vi } from 'vitest'
import { CompletionProviderOutputError } from '@anvia/core'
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

  it('returns user-safe too_large result without retrying on truncated-tool-call', async () => {
    const err = new CompletionProviderOutputError({
      kind: 'truncated-tool-call',
      finishReason: 'length'
    })
    const model = flakyModel(err, 10)
    const completionSpy = vi.spyOn(model, 'completion')
    const result = await runAgent(agentWith(model), { telegramUserId: '123', chatId: '123', message: 'banyak reminder' })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.kind).toBe('too_large')
    expect(result.message).toMatch(/pecah jadi beberapa chat/i)
    // shouldRetryModelCall skips deterministic output-limit truncations (no agent or runAgent retry).
    expect(completionSpy).toHaveBeenCalledTimes(1)
  })

  it('skips retry and returns too_large on malformed-tool-arguments at output limit, but retries below limit', async () => {
    const atDefaultLimit = new CompletionProviderOutputError({
      kind: 'malformed-tool-arguments',
      finishReason: 'stop',
      usage: { inputTokens: 100, outputTokens: 4096, totalTokens: 4196, cachedInputTokens: 0, cacheCreationInputTokens: 0 }
    })
    const limitedModel = flakyModel(atDefaultLimit, 10)
    const limitedSpy = vi.spyOn(limitedModel, 'completion')
    const limitedResult = await runAgent(agentWith(limitedModel), { telegramUserId: '123', chatId: '123', message: 'batch' })
    expect(limitedResult.ok).toBe(false)
    if (!limitedResult.ok) expect(limitedResult.kind).toBe('too_large')
    expect(limitedSpy).toHaveBeenCalledTimes(1)

    const atCustomLimit = new CompletionProviderOutputError({
      kind: 'malformed-tool-arguments',
      finishReason: 'stop',
      usage: { inputTokens: 100, outputTokens: 2048, totalTokens: 2148, cachedInputTokens: 0, cacheCreationInputTokens: 0 }
    })
    const customModel = flakyModel(atCustomLimit, 10)
    const customSpy = vi.spyOn(customModel, 'completion')
    const customAgent = createMemoryAgent({
      model: customModel,
      store: {} as never,
      embed: async () => [],
      memory: noopMemory(),
      maxOutputTokens: 2048
    })
    const customResult = await runAgent(customAgent, { telegramUserId: '123', chatId: '123', message: 'batch' })
    expect(customResult.ok).toBe(false)
    if (!customResult.ok) expect(customResult.kind).toBe('too_large')
    expect(customSpy).toHaveBeenCalledTimes(1)

    const belowLimit = new CompletionProviderOutputError({
      kind: 'malformed-tool-arguments',
      finishReason: 'stop',
      usage: { inputTokens: 100, outputTokens: 512, totalTokens: 612, cachedInputTokens: 0, cacheCreationInputTokens: 0 }
    })
    const retryModel = flakyModel(belowLimit, 1, 'recovered-from-malformed')
    const retrySpy = vi.spyOn(retryModel, 'completion')
    const retryResult = await runAgent(agentWith(retryModel), { telegramUserId: '123', chatId: '123', message: 'batch' })
    expect(retryResult).toEqual({ ok: true, reply: 'recovered-from-malformed' })
    expect(retrySpy).toHaveBeenCalledTimes(2)
  })

  it('returns too_large without retrying or storing empty turn when reasoning exhausts output limit', async () => {
    const data: Record<string, string> = {}
    const memory = new ConversationMemoryStore({
      redis: {
        async get(k) { return data[k] ?? null },
        async set(k, v) { data[k] = v },
        async expire() {},
        async del(k) { delete data[k] }
      }
    })
    const exhaustedModel: CompletionModel = {
      provider: 'mock',
      modelId: 'mock-1',
      capabilities: FULL_CAPS,
      async completion(): Promise<CompletionResponse> {
        return {
          choice: [{ type: 'reasoning', text: 'thinking too long...' }],
          finishReason: 'length',
          usage: {
            inputTokens: 500,
            outputTokens: 4096,
            totalTokens: 4596,
            cachedInputTokens: 0,
            cacheCreationInputTokens: 0,
            details: { output_reasoning_tokens: 4096 }
          },
          rawResponse: null
        }
      }
    } as unknown as CompletionModel
    const spy = vi.spyOn(exhaustedModel, 'completion')
    const agent = createMemoryAgent({
      model: exhaustedModel,
      store: {} as never,
      embed: async () => [],
      memory
    })
    const result = await runAgent(agent, { telegramUserId: '77', chatId: '77', message: 'aku mau lihat todo yg aktif' })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.kind).toBe('too_large')
      expect(result.message).toMatch(/pecah jadi beberapa chat/i)
    }
    expect(spy).toHaveBeenCalledTimes(1)
    expect(await memory.load({ scope: { sessionId: 'tg:77' } })).toEqual([])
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
    expect(seenRequests.every((r) => r.providerOptions?.reasoning_effort === 'none')).toBe(true)
    expect(seenRequests.every((r) => r.maxTokens === 4096)).toBe(true)
    const compactorReq = seenRequests.find((r) => r.instructions?.includes('Summarize the conversation transcript'))
    expect(compactorReq?.instructions).toContain('numbers, prices/amounts, dates/times')
    const compacted = await memory.load({ scope: { sessionId: 'tg:99' } })
    expect(compacted[0]?.role).toBe('system')
    expect(String(compacted[0]?.content)).toContain('Ringkasan otomatis (fallback)')
  })

  it('omits reasoning_effort providerOptions when reasoningEffort is null', async () => {
    const seenRequests: CompletionRequest[] = []
    const model: CompletionModel = {
      provider: 'mock',
      modelId: 'mock-1',
      capabilities: FULL_CAPS,
      async completion(request: CompletionRequest): Promise<CompletionResponse> {
        seenRequests.push(request)
        return { choice: [{ type: 'text', text: 'ok' }], usage, rawResponse: null }
      }
    } as unknown as CompletionModel
    const agent = createMemoryAgent({
      model,
      store: {} as never,
      embed: async () => [],
      memory: noopMemory(),
      reasoningEffort: null,
      compactionReasoningEffort: null
    })
    const result = await runAgent(agent, { telegramUserId: '123', chatId: '123', message: 'hi' })
    expect(result).toEqual({ ok: true, reply: 'ok' })
    expect(seenRequests[0]?.providerOptions?.reasoning_effort).toBeUndefined()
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

  it('skips primary during cooldown after a fallback failure and probes primary again after cooldown expires', async () => {
    let clock = 1_000
    const primary = flakyModel(Object.assign(new Error('503 This model is temporarily unavailable'), { status: 503 }), 1, 'from-primary')
    const fallback = flakyModel(new Error('unused'), 0, 'from-fallback')
    const primarySpy = vi.spyOn(primary, 'completion')
    const fallbackSpy = vi.spyOn(fallback, 'completion')
    const model = createFallbackCompletionModel(primary, fallback, { cooldownMs: 60_000, now: () => clock })

    // 1st call: primary fails 503 → fallback handles it and starts 60s cooldown.
    const r1 = await model.completion({} as CompletionRequest)
    expect(r1.choice[0]).toMatchObject({ type: 'text', text: 'from-fallback' })
    expect(primarySpy).toHaveBeenCalledTimes(1)
    expect(fallbackSpy).toHaveBeenCalledTimes(1)

    // 2nd call within 60s: skips primary completely, goes straight to fallback.
    clock += 30_000
    const r2 = await model.completion({} as CompletionRequest)
    expect(r2.choice[0]).toMatchObject({ type: 'text', text: 'from-fallback' })
    expect(primarySpy).toHaveBeenCalledTimes(1)
    expect(fallbackSpy).toHaveBeenCalledTimes(2)

    // 3rd call after 60s: cooldown expired, probes primary again and recovers.
    clock += 30_000
    const r3 = await model.completion({} as CompletionRequest)
    expect(r3.choice[0]).toMatchObject({ type: 'text', text: 'from-primary' })
    expect(primarySpy).toHaveBeenCalledTimes(2)
    expect(fallbackSpy).toHaveBeenCalledTimes(2)
  })

  it('clears cooldown if fallback fails during cooldown so the next attempt probes primary', async () => {
    let clock = 1_000
    let fallbackCalls = 0
    const primary = flakyModel(Object.assign(new Error('503 unavailable'), { status: 503 }), 1, 'primary-recovered')
    const fallback: CompletionModel = {
      provider: 'mock-fb',
      modelId: 'mock-fb-1',
      capabilities: FULL_CAPS,
      async completion(): Promise<CompletionResponse> {
        fallbackCalls++
        if (fallbackCalls === 2) throw Object.assign(new Error('429 rate limited'), { status: 429 })
        return { choice: [{ type: 'text', text: 'from-fallback' }], usage, rawResponse: null }
      }
    } as unknown as CompletionModel
    const primarySpy = vi.spyOn(primary, 'completion')
    const model = createFallbackCompletionModel(primary, fallback, { cooldownMs: 60_000, now: () => clock })

    // Primary fails → enters cooldown, fallback succeeds.
    await model.completion({} as CompletionRequest)
    expect(primarySpy).toHaveBeenCalledTimes(1)

    // During cooldown, fallback fails → cooldown resets.
    clock += 5_000
    await expect(model.completion({} as CompletionRequest)).rejects.toThrow(/429/)
    expect(primarySpy).toHaveBeenCalledTimes(1)

    // Next attempt immediately probes primary instead of staying stuck in cooldown.
    clock += 1_000
    const recovered = await model.completion({} as CompletionRequest)
    expect(recovered.choice[0]).toMatchObject({ type: 'text', text: 'primary-recovered' })
    expect(primarySpy).toHaveBeenCalledTimes(2)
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
