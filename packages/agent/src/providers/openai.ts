import { OpenAIClient } from '@anvia/openai'
import type { CompletionModel, CompletionRequest } from '@anvia/core'

export type ProviderConfig = {
  baseUrl: string
  apiKey: string
  modelId: string
}

/**
 * Reasoning-family models (GPT-5/6, o-series) reject custom `temperature`
 * values on OpenAI-compatible chat endpoints with HTTP 400. Strip `temperature`
 * for these models across all callers (agent turns, memory compactor, judge).
 */
const NO_TEMPERATURE_MODEL = /^(?:openai\/)?(?:gpt-[56]|o[134])(?:\b|[-.])/i

export function sanitizeModelRequest(modelId: string, request: CompletionRequest): CompletionRequest {
  if (!NO_TEMPERATURE_MODEL.test(modelId) || request.temperature === undefined) return request
  const { temperature: _, ...rest } = request
  return rest
}

export function createCompletionModel(config: ProviderConfig): CompletionModel {
  const client = new OpenAIClient({
    apiKey: config.apiKey,
    baseUrl: config.baseUrl
  })
  const base = client.completionModel({
    modelId: config.modelId,
    api: 'chat'
  })
  if (!NO_TEMPERATURE_MODEL.test(config.modelId)) return base
  return {
    provider: base.provider,
    modelId: base.modelId,
    contextLimits: base.contextLimits,
    capabilities: { ...base.capabilities, streaming: false },
    controls: base.controls,
    traceRequest: (request, options) => base.traceRequest?.(sanitizeModelRequest(base.modelId, request), options),
    completion: (request, options) => base.completion(sanitizeModelRequest(base.modelId, request), options)
  }
}

const FALLBACK_STATUS = new Set([408, 429, 500, 502, 503, 504])
const FALLBACK_PATTERN = /fetch failed|econnreset|econnrefused|etimedout|und_err|cloudflare|challenge|rate.?limit|too many requests|\b429\b|\b50[0234]\b|temporarily unavailable|service unavailable|bad gateway|timeout|timed out/i
const MODEL_UNAVAILABLE_CODE = new Set(['model_not_found', 'unknown_model'])
const MODEL_UNAVAILABLE_PATTERN = /unknown.?model|invalid.?model|not a valid model|model[_ ]not[_ ]found|no endpoints found|model\b[^.\n]{0,60}\b(?:not found|does not exist|no longer (?:available|supported)|deprecated|removed|unavailable)/i

function shouldFallback(err: unknown): boolean {
  if (err && typeof err === 'object') {
    if ('status' in err && typeof err.status === 'number' && FALLBACK_STATUS.has(err.status)) {
      return true
    }
    if ('code' in err && typeof err.code === 'string' && MODEL_UNAVAILABLE_CODE.has(err.code.toLowerCase())) {
      return true
    }
  }
  return err instanceof Error && (FALLBACK_PATTERN.test(err.message) || MODEL_UNAVAILABLE_PATTERN.test(err.message))
}

const DEFAULT_FALLBACK_COOLDOWN_MS = 60_000

export type FallbackOptions = {
  /**
   * After a fallback-triggering primary failure, route directly to `fallback`
   * for this duration so subsequent messages do not stall on a down primary
   * gateway. Defaults to 60_000 ms (60s). Pass 0 to disable.
   */
  cooldownMs?: number
  /** Injectable clock for deterministic tests. Defaults to Date.now. */
  now?: () => number
}

/**
 * Wraps a primary CompletionModel with a fallback model on transient provider
 * failures (429/503/5xx/timeout/network) or when the primary model has been
 * removed/unknown on the provider (e.g. 400 Unknown model, 404 model_not_found).
 * Other client errors (e.g. 400 invalid payload, 401 auth) propagate immediately.
 */
export function createFallbackCompletionModel(
  primary: CompletionModel,
  fallback: CompletionModel,
  options?: FallbackOptions
): CompletionModel {
  const cooldownMs = options?.cooldownMs ?? DEFAULT_FALLBACK_COOLDOWN_MS
  const now = options?.now ?? Date.now
  let primaryCooldownUntil = 0

  return {
    provider: primary.provider,
    modelId: primary.modelId,
    contextLimits: primary.contextLimits,
    capabilities: { ...primary.capabilities, streaming: false },
    controls: primary.controls,
    traceRequest: (request, reqOptions) => primary.traceRequest?.(request, reqOptions),
    async completion(request, reqOptions) {
      if (cooldownMs > 0 && now() < primaryCooldownUntil) {
        try {
          return await fallback.completion(request, reqOptions)
        } catch (err) {
          // If fallback also fails during cooldown, clear cooldown so the next
          // retry can probe primary again in case it already recovered.
          primaryCooldownUntil = 0
          throw err
        }
      }
      try {
        return await primary.completion(request, reqOptions)
      } catch (err) {
        if (!shouldFallback(err)) throw err
        const cooldownNote = cooldownMs > 0 ? ` (cooldown ${Math.round(cooldownMs / 1000)}s)` : ''
        console.warn(`[model] ${primary.modelId} failed (${err instanceof Error ? err.message : err}), falling back to ${fallback.modelId}${cooldownNote}`)
        try {
          const response = await fallback.completion(request, reqOptions)
          if (cooldownMs > 0) {
            primaryCooldownUntil = now() + cooldownMs
          }
          return response
        } catch (fallbackErr) {
          console.warn(`[model] fallback ${fallback.modelId} also failed (${fallbackErr instanceof Error ? fallbackErr.message : fallbackErr}), preserving primary error`)
          throw err
        }
      }
    }
  }
}
