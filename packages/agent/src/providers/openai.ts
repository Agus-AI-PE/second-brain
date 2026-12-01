import { OpenAIClient } from '@anvia/openai'
import type { CompletionModel } from '@anvia/core'

export type ProviderConfig = {
  baseUrl: string
  apiKey: string
  modelId: string
}

export function createCompletionModel(config: ProviderConfig): CompletionModel {
  const client = new OpenAIClient({
    apiKey: config.apiKey,
    baseUrl: config.baseUrl
  })
  return client.completionModel({
    modelId: config.modelId,
    api: 'chat'
  })
}

const FALLBACK_STATUS = new Set([408, 429, 500, 502, 503, 504])
const FALLBACK_PATTERN = /fetch failed|econnreset|econnrefused|etimedout|und_err|cloudflare|challenge|rate.?limit|too many requests|\b429\b|\b50[0234]\b|temporarily unavailable|service unavailable|bad gateway|timeout|timed out/i

function shouldFallback(err: unknown): boolean {
  if (err && typeof err === 'object' && 'status' in err && typeof err.status === 'number') {
    if (FALLBACK_STATUS.has(err.status)) return true
  }
  return err instanceof Error && FALLBACK_PATTERN.test(err.message)
}

/**
 * Wraps a primary CompletionModel with a fallback model on transient provider
 * failures (429/503/5xx/timeout/network). Non-transient errors (e.g. 400/401)
 * propagate immediately.
 */
export function createFallbackCompletionModel(
  primary: CompletionModel,
  fallback: CompletionModel
): CompletionModel {
  return {
    provider: primary.provider,
    modelId: primary.modelId,
    contextLimits: primary.contextLimits,
    capabilities: { ...primary.capabilities, streaming: false },
    controls: primary.controls,
    traceRequest: (request, options) => primary.traceRequest?.(request, options),
    async completion(request, options) {
      try {
        return await primary.completion(request, options)
      } catch (err) {
        if (!shouldFallback(err)) throw err
        console.warn(`[model] ${primary.modelId} failed (${err instanceof Error ? err.message : err}), falling back to ${fallback.modelId}`)
        return fallback.completion(request, options)
      }
    }
  }
}
