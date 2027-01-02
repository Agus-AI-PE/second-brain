import { describe, expect, it } from 'vitest'
import { resolveAgentRuntimeConfig, resolveFallbackModelConfig } from './model-config.js'

const primary = {
  baseUrl: 'https://gateway.example.com/v1',
  apiKey: 'primary-key',
  modelId: 'gpt-6-luna'
}

describe('resolveFallbackModelConfig', () => {
  it('returns null when AGENT_FALLBACK_MODEL is unset or blank', () => {
    expect(resolveFallbackModelConfig({}, primary)).toBeNull()
    expect(resolveFallbackModelConfig({ AGENT_FALLBACK_MODEL: '   ' }, primary)).toBeNull()
  })

  it('uses EMBED_URL and falls back to EMBED_API_KEY when AGENT_FALLBACK_API_KEY is omitted', () => {
    const cfg = resolveFallbackModelConfig(
      {
        EMBED_URL: 'https://openrouter.ai/api/v1',
        EMBED_API_KEY: 'embed-key',
        AGENT_FALLBACK_MODEL: 'nvidia/nemotron-3-ultra-550b-a55b:free'
      },
      primary
    )
    expect(cfg).toEqual({
      baseUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'embed-key',
      modelId: 'nvidia/nemotron-3-ultra-550b-a55b:free'
    })
  })

  it('prefers AGENT_FALLBACK_API_KEY over EMBED_API_KEY when both are set', () => {
    const cfg = resolveFallbackModelConfig(
      {
        EMBED_URL: 'https://openrouter.ai/api/v1',
        EMBED_API_KEY: 'embed-key',
        AGENT_FALLBACK_API_KEY: 'dedicated-fallback-key',
        AGENT_FALLBACK_MODEL: 'nvidia/nemotron-3-ultra-550b-a55b:free'
      },
      primary
    )
    expect(cfg).toEqual({
      baseUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'dedicated-fallback-key',
      modelId: 'nvidia/nemotron-3-ultra-550b-a55b:free'
    })
  })

  it('throws if EMBED_URL fallback is configured without AGENT_FALLBACK_API_KEY or EMBED_API_KEY', () => {
    expect(() =>
      resolveFallbackModelConfig(
        {
          EMBED_URL: 'https://openrouter.ai/api/v1',
          AGENT_FALLBACK_MODEL: 'nvidia/nemotron-3-ultra-550b-a55b:free'
        },
        primary
      )
    ).toThrow(/AGENT_FALLBACK_API_KEY or EMBED_API_KEY is required/)
  })

  it('allows same modelId across different baseUrls, but skips identical provider + modelId', () => {
    expect(
      resolveFallbackModelConfig(
        {
          EMBED_URL: 'https://openrouter.ai/api/v1',
          EMBED_API_KEY: 'embed-key',
          AGENT_FALLBACK_MODEL: 'gpt-6-luna'
        },
        primary
      )
    ).toEqual({
      baseUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'embed-key',
      modelId: 'gpt-6-luna'
    })

    expect(
      resolveFallbackModelConfig({ AGENT_FALLBACK_MODEL: 'gpt-6-luna' }, primary)
    ).toBeNull()
  })
})

describe('resolveAgentRuntimeConfig', () => {
  it('defaults to Option A (4096 tokens, reasoning_effort=none for main and compaction)', () => {
    expect(resolveAgentRuntimeConfig({})).toEqual({
      maxOutputTokens: 4096,
      reasoningEffort: 'none',
      compactionReasoningEffort: 'none'
    })
  })

  it('parses explicit overrides and maps "unset" to null', () => {
    expect(
      resolveAgentRuntimeConfig({
        AGENT_MAX_OUTPUT_TOKENS: '8192',
        AGENT_REASONING_EFFORT: 'low',
        COMPACTION_REASONING_EFFORT: 'UNSET'
      })
    ).toEqual({
      maxOutputTokens: 8192,
      reasoningEffort: 'low',
      compactionReasoningEffort: null
    })
  })

  it('falls back to 4096 on invalid or non-positive AGENT_MAX_OUTPUT_TOKENS', () => {
    for (const bad of ['', '   ', '0', '-50', '12.5', 'abc']) {
      expect(resolveAgentRuntimeConfig({ AGENT_MAX_OUTPUT_TOKENS: bad }).maxOutputTokens).toBe(4096)
    }
  })
})
