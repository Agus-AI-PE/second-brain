import type { ProviderConfig } from '@second-brain/agent'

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
