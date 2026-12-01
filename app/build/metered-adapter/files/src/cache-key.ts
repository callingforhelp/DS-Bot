import { createHmac, randomBytes } from 'node:crypto'
import type { Model, Api, SimpleStreamOptions } from '@earendil-works/pi-ai'
import { clampOpenAIPromptCacheKey } from '@earendil-works/pi-ai/api/openai-prompt-cache'
import type { PiAiRequestHeaderContext } from './types.ts'

export interface CacheKeyRequest extends PiAiRequestHeaderContext {
  /** Process-local equality token. Never log or persist it. */
  readonly routeScope: string
}
export type CacheKeyContribution = (request: CacheKeyRequest, key: string) => string | undefined
const salt = randomBytes(32)
const explicitAccount = () => !['OPENAI_ADMIN_KEY', 'OPENAI_CUSTOM_HEADERS', 'OPENAI_ORG_ID', 'OPENAI_PROJECT_ID'].some(k => process.env[k])

export function withCacheKey(options: SimpleStreamOptions, model: Model<Api>, request: PiAiRequestHeaderContext, contribute?: CacheKeyContribution): SimpleStreamOptions {
  if (!contribute || !options.apiKey || !request.sessionId || request.purpose !== undefined || options.cacheRetention === 'none' || !explicitAccount()
    || (model.api !== 'openai-responses' && model.api !== 'openai-completions') || !/^https:\/\/api\.openai\.com\/v1\/?$/.test(model.baseUrl)) return options
  // The exact resolved credential and prepared headers participate in equality, but never leave this adapter.
  const routeScope = createHmac('sha256', salt).update(JSON.stringify([request.provider, model.id, model.api, model.baseUrl,
    options.apiKey, model.headers, options.headers])).digest('hex')
  const metadata = Object.freeze({ ...request, routeScope })
  const previous = options.onPayload
  const keyOf = (payload: unknown) => payload !== null && typeof payload === 'object' && Object.hasOwn(payload, 'prompt_cache_key')
    ? (payload as Record<string, unknown>).prompt_cache_key : undefined
  return { ...options, async onPayload(payload, selected) {
    const original = keyOf(payload)
    const next = await previous?.(payload, selected) ?? payload
    // Require SDK eligibility before the previous callback and respect its edits afterward.
    if (!explicitAccount() || typeof original !== 'string' || original !== clampOpenAIPromptCacheKey(String(request.sessionId))
      || !next || typeof next !== 'object' || keyOf(next) !== original) return next
    const key = original
    const replacement = contribute(metadata, key)
    return typeof replacement === 'string' && replacement && replacement !== key
      ? { ...next, prompt_cache_key: clampOpenAIPromptCacheKey(replacement) } : next
  } }
}
