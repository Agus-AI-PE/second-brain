import {
  DEFAULT_COMPACTION_REASONING_EFFORT,
  DEFAULT_MAX_OUTPUT_TOKENS,
  DEFAULT_REASONING_EFFORT,
  type ProviderConfig
} from '@second-brain/agent'

export type AgentRuntimeConfig = {
  maxOutputTokens: number
  reasoningEffort: string | null
  compactionReasoningEffort: string | null
}

function parseReasoningEffort(raw: string | undefined, fallback: string): string | null {
  const trimmed = raw?.trim()
  if (!trimmed) return fallback
  if (trimmed.toLowerCase() === 'unset') return null
  return trimmed
}

/**
 * Resolves agent output token cap and reasoning effort controls from env.
 * Defaults to Option A (`4096` tokens, `reasoning_effort: 'none'`) so
 * binary ON/OFF reasoning models (e.g. DeepSeek on Devscale Gateway) do not
 * exhaust the output budget before emitting text or tool calls.
 */
export function resolveAgentRuntimeConfig(
  env: Record<string, string | undefined>
): AgentRuntimeConfig {
  const rawMax = env.AGENT_MAX_OUTPUT_TOKENS?.trim()
  const parsedMax = rawMax ? Number(rawMax) : Number.NaN
  const maxOutputTokens = Number.isInteger(parsedMax) && parsedMax > 0
    ? parsedMax
    : DEFAULT_MAX_OUTPUT_TOKENS

  return {
    maxOutputTokens,
    reasoningEffort: parseReasoningEffort(env.AGENT_REASONING_EFFORT, DEFAULT_REASONING_EFFORT),
    compactionReasoningEffort: parseReasoningEffort(
      env.COMPACTION_REASONING_EFFORT,
      DEFAULT_COMPACTION_REASONING_EFFORT
    )
  }
}

/**
 * Resolves the optional fallback chat model config from environment variables.
 * Reuses `EMBED_URL` as the fallback provider base URL (e.g. OpenRouter) when
 * set, preferring `AGENT_FALLBACK_API_KEY` and falling back to `EMBED_API_KEY`.
 */
export function resolveFallbackModelConfig(
  env: Record<string, string | undefined>,
  primary: ProviderConfig
): ProviderConfig | null {
  const modelId = env.AGENT_FALLBACK_MODEL?.trim()
  if (!modelId) return null

  const embedBaseUrl = env.EMBED_URL?.trim()
  const baseUrl = embedBaseUrl || primary.baseUrl
  if (modelId === primary.modelId && baseUrl === primary.baseUrl) return null

  const apiKey = embedBaseUrl
    ? (env.AGENT_FALLBACK_API_KEY?.trim() || env.EMBED_API_KEY?.trim() || '')
    : (env.AGENT_FALLBACK_API_KEY?.trim() || primary.apiKey)

  if (!apiKey) {
    throw new Error('AGENT_FALLBACK_API_KEY or EMBED_API_KEY is required when AGENT_FALLBACK_MODEL is set')
  }

  return { baseUrl, apiKey, modelId }
}
