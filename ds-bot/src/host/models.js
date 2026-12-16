// Models. Every Bot runs on one model of its own, fixed when it is created and changed
// only in its settings or by a Main Bot. The team's first Main Bot has none until the
// user picks one in its chat. The Session keeps the selection durably.
import { BlockAssembler, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import { CODEX_PROVIDER, codexOwner, persistentWorker } from './local-agents/persistent-worker.js'
import { normalize, splitRef } from './text.js'
import { serviceOf } from './services.js'
import { isMissingSessionError, ownChatSessions, taskOfSession } from './threads.js'
import { CHATGPT_ASTRA_FAST_REF, CHATGPT_SOL_ULTRAFAST_REF } from './chatgpt.js'
import { effectiveModelRef, legacyModelMismatch, modelChangeHeld } from './pending-model-change.js'

const CATALOG_TTL_MS = 10_000
const ROUTE_WAIT_MS = 30_000
// Providers register one by one at every start; a provider that was added or removed
// re-applies the team's models once after the registrations settle (#1937).
const ADAPTERS_SYNC_MS = 100
// The DeepSeek account's sign-in grant (dsh-deepseek-account-platform).
const ACCOUNT_RECORD = 'deepseek-account-platform/default'
const TRANSIENT_LLM_CODES = new Set(['TRANSPORT', 'TIMEOUT', 'MALFORMED_RESPONSE'])
const MALFORMED_RETRIES = 2
const ORCHESTRATOR_MODEL = /^([^/]+)\/gemini-pro-orchestrator-/
const ARGON_MODEL = /^([^/]+)\/(?:gemini-pro-orchestrator-(?:g1-pro|argon)|gemini-4-argon(?:-[^/]+)?)$/
const NEON_ORCHESTRATOR_ID = 'gemini-pro-orchestrator-neon'
// Planner and Coder fail over between these two routes, from whatever model the Bot is on.
const QUOTA_FAILOVER_ROUTES = ['studio-pool/gemini-4-neon', 'liftgate/gemini-pro-orchestrator-neon']
const QUOTA_FAILOVER_BOTS = new Set(['planner', 'coder'])
const QUOTA_CODES = new Set(['QUOTA', 'ACCOUNT_QUOTA', 'RATE_LIMIT', '429'])
const NON_QUOTA_CODES = new Set(['AUTH', 'INVALID_CREDENTIAL', 'MISSING_CREDENTIAL', 'INVALID_REQUEST', 'CONTENT_POLICY', 'ABORTED', 'SERVER', 'TRANSPORT', 'TIMEOUT', 'MALFORMED_RESPONSE', 'EMPTY_RESPONSE'])
const QUOTA_PHRASE = /insufficient_quota|usage limit|resource_exhausted|too many requests|rate.?limit|\b429\b/i
const QUOTA_WORD = /\bquota\b/i
const isPlanTier = ref => ref === CHATGPT_SOL_ULTRAFAST_REF || ref === CHATGPT_ASTRA_FAST_REF
const tierUnavailable = ref => `${ref === CHATGPT_ASTRA_FAST_REF ? 'GPT-6.3 Astra Fast' : 'GPT-6.2 Sol Ultrafast'} is unavailable. Refresh ChatGPT models or choose another model.`
const EXECUTION_TOOLS = new Set(['apply_patch', 'edit', 'write', 'bash', 'pwsh', 'terminal_open', 'terminal_send'])
const CONTEXT_FORMS = new Set(['instructions', 'catalog', 'snapshot', 'notice'])
const CLOCK_KINDS = new Set(['ds-bot-time-context', 'time-context', 'runtime-context'])

function isExecutionCall(block) {
  if (EXECUTION_TOOLS.has(block.name)) return true
  if (block.name !== 'str_replace_editor') return false
  try { return JSON.parse(block.arguments)?.command !== 'view' } catch { return true }
}

function taskStart(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role !== 'user') continue
    if (!CONTEXT_FORMS.has(message.source?.form) && !CLOCK_KINDS.has(message.source?.kind)) return index
    const before = messages.findLast((previous, at) => at < index && (previous?.role === 'assistant' || previous?.role === 'tool'))
    if (before?.role !== 'tool') return index
  }
  return -1
}

function argonFallbackRef(ref, entries) {
  const match = ARGON_MODEL.exec(ref ?? '')
  if (!match) return undefined
  const neonRef = `${match[1]}/${NEON_ORCHESTRATOR_ID}`
  return entries.some(entry => entry.ref === neonRef) ? neonRef : undefined
}

// A failure that says the account's quota or rate limit is used up, not one that says
// the request itself was wrong: only the first can be answered by another account's route.
export function quotaExhausted(error) {
  if (error === undefined || error === null) return false
  const failure = error.failure ?? error
  const code = String(failure.code ?? '').toUpperCase()
  if (QUOTA_CODES.has(code)) return true
  const status = Number(failure.status)
  if (status === 429 || status === 402) return true
  if (NON_QUOTA_CODES.has(code)) return false
  const message = String(failure.message ?? error.message ?? error)
  if (QUOTA_PHRASE.test(message)) return true
  if (status >= 400 && status < 500) return false
  return QUOTA_WORD.test(message)
}

// Pure per-step 1+1 decision from the turn's messages since the last user message.
export function stepRouteDecision(messages = [], { reviewCadence = 12 } = {}) {
  const tail = messages.slice(taskStart(messages) + 1)
  const batches = []
  const calls = new Map()
  for (const message of tail) {
    if (message?.role === 'assistant') {
      for (const block of message.content ?? []) {
        if (block.type === 'tool-call') calls.set(block.id, isExecutionCall(block))
      }
      if (batches.length > 0) batches.at(-1).open = false
    }
    if (message?.role !== 'tool') continue
    if (!batches.at(-1)?.open) batches.push({ open: true, hasError: false, execution: false })
    const batch = batches.at(-1)
    batch.hasError ||= Boolean(message.isError)
    batch.execution ||= calls.get(message.toolCallId) === true
  }
  if (batches.length === 0) return { role: 'planner', reason: 'initial-plan', step: 0, consecutiveErrors: 0 }
  let sincePlan = 0
  let consecutiveErrors = 0
  for (let index = 0; index < batches.length; index += 1) {
    const batch = batches[index]
    if (batch.execution) sincePlan += 1
    consecutiveErrors = batch.hasError ? consecutiveErrors + 1 : 0
    const errorReview = consecutiveErrors >= 2
    const cadenceReview = reviewCadence > 0 && sincePlan >= reviewCadence
    if (index === batches.length - 1) {
      if (errorReview || cadenceReview) return { role: 'planner', reason: errorReview ? 'error-review' : 'cadence-review', step: batches.length, consecutiveErrors }
      return batch.execution
        ? { role: 'executor', reason: 'continuation', step: batches.length, consecutiveErrors }
        : { role: 'planner', reason: 'inspection', step: batches.length, consecutiveErrors }
    }
    if (!batch.execution || errorReview || cadenceReview) sincePlan = 0
    if (errorReview || cadenceReview) consecutiveErrors = 0
  }
}
// pi-ai's Google adapters end a Gemini stream that stops on a malformed tool call or response
// with exactly one of these errors, which dsh-llm-pi-ai classifies as PI_AI_ERROR. It is the
// same transient failure.
const GEMINI_MALFORMED = new Set([
  'Provider stopped with: MALFORMED_FUNCTION_CALL',
  'Provider stopped with: UNEXPECTED_TOOL_CALL',
  'Provider stopped with: MALFORMED_RESPONSE',
  'Unhandled stop reason: MALFORMED_RESPONSE',
])

function failureCode(failure) {
  const code = failure?.code
  return code === 'PI_AI_ERROR' && GEMINI_MALFORMED.has(failure?.message) ? 'MALFORMED_RESPONSE' : code
}

// dsh-llm-retry already spends the policy's budget on a failure under its own code.
function dshRetries(policy, code) {
  return policy?.mode === 'always' || (policy?.mode === 'normal' && Array.isArray(policy.retryableCodes) && policy.retryableCodes.includes(code))
}

function retryPolicyOf(ctx, provider) {
  try {
    const resolved = serviceOf(ctx, 'llm')?.providerRetryPolicy?.(provider)
    if (resolved !== undefined) return resolved
  } catch {}
  return resolveRetryPolicy(undefined, 'ds-bot')
}

function retryDelayMs(policy, failure, retry, backoff, random) {
  const initialDelayMs = backoff?.initialDelayMs ?? policy.initialDelayMs
  const maxDelayMs = backoff?.maxDelayMs ?? policy.maxDelayMs
  const jitterRatio = backoff?.jitterRatio ?? policy.jitterRatio
  const providerAfter = failure?.providerRetryAfterMs
  if (providerAfter !== undefined && Number.isFinite(providerAfter) && providerAfter > 0) {
    if (providerAfter <= maxDelayMs) return providerAfter
    if (policy.mode === 'normal') return undefined
  }
  const exponential = Math.min(initialDelayMs * 2 ** Math.min(retry - 1, 1024), maxDelayMs)
  const jitter = 1 - jitterRatio + 2 * jitterRatio * random()
  return Math.min(exponential * jitter, maxDelayMs)
}

function waitRetryDelay(delayMs, signal) {
  if (signal?.aborted) return Promise.resolve(false)
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve(true)
    }, delayMs)
    function onAbort() {
      clearTimeout(timer)
      resolve(false)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function abortedAssembler(failure) {
  const assembler = new BlockAssembler()
  assembler.push({ type: 'finish', reason: { kind: 'aborted', failure: failure ?? { code: 'ABORTED', message: 'aborted' } } })
  return assembler
}

function canRetryPolicy(policy, code, retry) {
  if (policy?.mode !== 'normal' && policy?.mode !== 'always') return false
  if (code === 'MALFORMED_RESPONSE') return retry <= (policy.mode === 'normal' ? Math.min(MALFORMED_RETRIES, policy.maxRetries) : MALFORMED_RETRIES)
  if (policy.mode === 'always') return true
  if (policy.mode !== 'normal') return false
  return Array.isArray(policy.retryableCodes) && policy.retryableCodes.includes(code) && retry <= policy.maxRetries
}

// Auxiliary calls (memory, learning, handoff, steward, OCR, side chats, browser_task)
// bypass the agent loop's `agent/request-error` hook, so `dsh-llm-retry` never sees
// their transport, stream-idle or malformed-response failures. Retry those transient codes on the same
// route with the provider's own retry policy, discarding partial chunks from failed attempts.
export async function assembleLlmStream(ctx, options, { signal, backoff, random = Math.random } = {}) {
  const service = serviceOf(ctx, 'llm')
  if (service === undefined) throw Object.assign(new Error('DS Bot is shutting down'), { code: 'ABORTED', failure: { code: 'ABORTED', message: 'DS Bot is shutting down' } })
  const fused = options.signal && signal ? AbortSignal.any([options.signal, signal]) : (options.signal ?? signal)
  const request = fused === options.signal ? options : { ...options, signal: fused }
  for (let retry = 1; ; retry += 1) {
    const assembler = new BlockAssembler()
    let thrown
    try {
      for await (const chunk of service.stream(request)) assembler.push(chunk)
    } catch (error) {
      thrown = error
    }
    if (thrown !== undefined) {
      const failure = thrown?.failure ?? { code: thrown?.code, message: thrown?.message || String(thrown) }
      const code = failureCode(failure) ?? thrown?.code
      if (fused?.aborted || !TRANSIENT_LLM_CODES.has(code)) throw thrown
      const policy = retryPolicyOf(ctx, options.provider)
      if (!canRetryPolicy(policy, code, retry)) throw thrown
      const delayMs = retryDelayMs(policy, failure, retry, backoff, random)
      if (delayMs === undefined) throw thrown
      if (!await waitRetryDelay(delayMs, fused)) throw fused?.reason ?? thrown
      continue
    }
    const finish = assembler.finish
    if (finish.kind !== 'error' || fused?.aborted) return assembler
    const failure = finish.failure
    const code = failureCode(failure)
    if (!TRANSIENT_LLM_CODES.has(code)) return assembler
    const policy = retryPolicyOf(ctx, options.provider)
    if (!canRetryPolicy(policy, code, retry)) return assembler
    const delayMs = retryDelayMs(policy, failure, retry, backoff, random)
    if (delayMs === undefined) return assembler
    if (!await waitRetryDelay(delayMs, fused)) return abortedAssembler({ code: 'ABORTED', message: failure?.message ?? 'aborted' })
  }
}

export function install(rt) {
  const { ctx, state } = rt

  const malformedRetries = new WeakMap()
  const singleToolRetries = new WeakMap()
  serviceOf(ctx, 'systemPrompt')?.context?.({
    name: 'ds-bot:single-tool-retry',
    order: 0,
    required: true,
    text: ({ agent, signal }) => {
      if (agent === undefined || signal === undefined || signal.aborted || singleToolRetries.get(signal) !== agent.id) return ''
      singleToolRetries.delete(signal)
      return 'For this response only, call at most one tool. If you need more than one tool, wait for the result before calling another.'
    },
  })
  ctx.on?.('agent/request-error', async (payload, next) => {
    const decided = await next()
    const { agent, turn, step, signal, failure } = payload
    const code = failureCode(failure)
    if (decided !== undefined || code !== 'MALFORMED_RESPONSE' || signal?.aborted || !rt.isBotSession(agent.id)) return decided
    let retries = malformedRetries.get(agent)
    if (retries?.turn !== turn || retries?.step !== step) {
      retries = { turn, step, count: 0 }
      malformedRetries.set(agent, retries)
    }
    const policy = payload.retryPolicy ?? retryPolicyOf(ctx, payload.provider)
    if (code !== failure.code && dshRetries(policy, failure.code)) return undefined
    if (!canRetryPolicy(policy, code, retries.count + 1)) return undefined
    retries.count += 1
    rt.warn(`Retrying malformed model response for ${agent.id} (turn ${turn}, step ${step}, retry ${retries.count}/${MALFORMED_RETRIES})`)
    if (!await waitRetryDelay(250, signal)) return undefined
    if (signal !== undefined && failure.code === 'MALFORMED_RESPONSE' && failure.message?.startsWith('Tool call "')) {
      singleToolRetries.set(signal, agent.id)
    }
    return { kind: 'retry' }
  }, { prepend: true })

  let closing = false
  let modelsSynced = null
  // A model service that cannot be read means the host is going away.
  const llm = () => closing ? undefined : serviceOf(ctx, 'llm')
  const readOnly = () => rt.readOnly?.() !== undefined
  const storeLoaded = () => rt.hasLoaded === undefined || rt.hasLoaded() === true
  let catalogCache = { at: 0, value: [] }
  // Routes DSH serves that cannot answer a request at all — a hosted loop engine
  // publishes one so its Sessions can be prompted. Once one refuses with
  // HOSTED_ENGINE_ROUTE it is remembered with the models its provider served then,
  // and nothing chooses it again until that provider serves different models.
  const refused = new Map()
  const answerable = entries => (refused.size === 0 ? entries : entries.filter(entry => !refused.has(entry.ref)))
  // The models a ref's provider serves, as a string to compare; undefined when it
  // cannot be listed, e.g. the provider is not registered.
  async function servedModels(ref) {
    const service = llm()
    if (service === undefined) return undefined
    try { return JSON.stringify(await service.listModels(splitRef(ref).provider)) } catch { return undefined }
  }
  // An adapter update may have replaced a refused placeholder with a real route, which
  // serves other models; the same models again are the same route, still refused.
  async function forgetChangedRefusals() {
    for (const [ref, served] of refused) {
      const now = await servedModels(ref)
      if (now !== undefined && now !== served) refused.delete(ref)
    }
  }
  // A model's thinking levels, resolved once and kept for a short while: they change
  // only with the provider, which also drops the catalog cache.
  const reasoningCache = new Map()
  let syncedKey
  const dropCatalog = () => { catalogCache = { at: 0, value: [] }; reasoningCache.clear() }
  // A key set or a sign-in may be the user's fix for a Bot's failed turn (turns.js); a
  // key removed or a sign-out is not. A provider added or removed changes whether a
  // Session's selection names a real adapter, so the team's models are applied again:
  // once after the burst of registrations a start makes, not once per registration,
  // and without a timer that keeps running (#1937).
  let adaptersSyncTimer
  const syncAfterAdapters = () => {
    if (closing || readOnly() || !storeLoaded()) return
    if (adaptersSyncTimer !== undefined) clearTimeout(adaptersSyncTimer)
    adaptersSyncTimer = setTimeout(() => {
      adaptersSyncTimer = undefined
      if (closing || readOnly() || !storeLoaded()) return
      void syncModels().catch(error => rt.warn('ds-bot: models after a provider change not applied: %s', error))
    }, ADAPTERS_SYNC_MS)
    adaptersSyncTimer.unref?.()
  }
  ctx.on?.('llm/adapters-updated', async () => {
    dropCatalog()
    syncedKey = undefined
    await forgetChangedRefusals()
    syncAfterAdapters()
  })
  ctx.on?.('credentials/reference-updated', async (ref) => {
    dropCatalog()
    if (await inPlace(credentials => credentials.describe(ref))) rt.unblockBots?.({ ref })
  })
  // A sign-in writes the account's record. A sign-out removes it, and so does a token
  // the provider refused, while the turn that failed on it still runs. Other plugins'
  // records (an OAuth token refresh) say nothing about the account.
  ctx.on?.('credentials/record-updated', async (key) => {
    dropCatalog()
    if (String(key) !== ACCOUNT_RECORD) return
    if (await inPlace(credentials => credentials.describeRecord(key))) rt.unblockBots?.({ signedIn: true })
  })
  ctx.on?.('settings/document-updated', dropCatalog)

  // Whether a credential is there after a change. One that cannot be read counts as
  // there, so a fix is not missed.
  async function inPlace(describe) {
    const credentials = ctx.get?.('credentials')
    if (credentials === undefined) return true
    try { return (await describe(credentials))?.configured !== false } catch { return true }
  }

  // Codex Persistent requires a native execution mode, not an inference effort.
  const persistentUnavailable = 'Persistent needs native Codex execution and is unavailable on DS Bot model routes.'
  const persistent = value => typeof value === 'string' && value.trim().toLowerCase() === 'persistent'
  const workerOf = (bot, id) => taskOfSession(bot, id)?.workerRoute
  const sharedSessions = bot => ownChatSessions(bot).filter(id => !workerOf(bot, id))

  // The thinking levels a model serves: `{efforts: [{id, name, description?}],
  // defaultEffort?}`, or undefined when it has none or the provider cannot say.
  async function reasoningOf(ref) {
    const now = Date.now()
    const cached = reasoningCache.get(ref)
    if (cached !== undefined && now - cached.at < CATALOG_TTL_MS) return cached.value
    const route = splitRef(ref)
    const service = llm()
    if (service === undefined) return undefined
    const info = route === undefined ? undefined : await service.resolveModelInfo?.(route.provider, route.model).catch(() => undefined)
    const value = info?.reasoning === undefined ? undefined : {
      efforts: (info.reasoning.efforts ?? []).filter(level => isLocal(ref) || !persistent(level.id)).map(effort => ({ id: effort.id, name: effort.name ?? effort.id, ...(effort.description ? { description: effort.description } : {}) })),
      ...(info.reasoning.defaultEffort === undefined || (!isLocal(ref) && persistent(info.reasoning.defaultEffort)) ? {} : { defaultEffort: info.reasoning.defaultEffort }),
    }
    const at = Date.now()
    for (const [key, entry] of reasoningCache) {
      if (at - entry.at >= CATALOG_TTL_MS) reasoningCache.delete(key)
    }
    reasoningCache.set(ref, { at, value })
    return value
  }

  // A provider's model list can change in DSH settings without any event, so a picker
  // that is about to be used asks for a `fresh` one. Entries for models a Bot uses
  // also carry their `reasoning`, so the picker can offer thinking levels.
  async function catalog({ fresh = false } = {}) {
    if (!fresh && Date.now() - catalogCache.at < CATALOG_TTL_MS && catalogCache.value.length > 0) return answerable(catalogCache.value)
    // The host is gone: the last answer stands, and no service is read again.
    const service = llm()
    if (service === undefined) return answerable(catalogCache.value)
    const entries = []
    for (const provider of service.listProviders()) {
      // A local-agent route owned by another adapter is not offered by DS Bot.
      if (rt.isLocalAgentRoute?.(provider.id) && rt.isLocalAgentAvailable?.(provider.id) === false) continue
      let models = []
      try { models = await service.listModels(provider.id) } catch { continue }
      for (const model of models) {
        entries.push({
          ref: `${provider.id}/${model.id}`,
          provider: provider.id,
          providerName: provider.name ?? provider.id,
          id: model.id,
          name: model.name ?? model.id,
          ...(model.inputModalities ? { input: [...model.inputModalities] } : {}),
        })
      }
    }
    // The host was disposed while the models were listed: keep the answer, skip the
    // work that would read other services.
    if (llm() === undefined) return answerable(entries)
    // DSH serves a provider's models whether or not its key is set; without one, every
    // turn on them fails.
    const missing = await rt.missingKeys?.([...new Set(entries.map(entry => entry.provider))]) ?? new Set()
    for (const entry of entries) if (missing.has(entry.provider)) entry.needsKey = true
    // A key can arrive without an event (an environment variable at the next start), so
    // a provider listed with its key again lifts what its missing key blocked.
    rt.unblockBots?.({ keyed: new Set(entries.filter(entry => !entry.needsKey).map(entry => entry.provider)) })
    const used = new Set(Object.values(state.bots ?? {}).flatMap(bot => [bot.model, bot.appliedModel].filter(Boolean)))
    await Promise.all(entries.filter(entry => used.has(entry.ref)).map(async (entry) => {
      const reasoning = await reasoningOf(entry.ref)
      if (reasoning !== undefined) entry.reasoning = reasoning
    }))
    catalogCache = { at: Date.now(), value: entries }
    return answerable(entries)
  }

  // The profile default model of DSH as set, served or not, and able to answer.
  const defaultRef = () => {
    const selection = ctx.get?.('agentDefaultModel')?.currentSelection?.()
    if (!selection?.provider || !selection?.model) return undefined
    const ref = `${selection.provider}/${selection.model}`
    return refused.has(ref) ? undefined : ref
  }
  // A model whose provider has no key fails every turn, so no Bot is given one unasked.
  const keyed = entries => entries.filter(entry => entry.needsKey !== true)
  const isLocal = ref => rt.isLocalAgentRef?.(ref) === true
  // Matches DSH's attachment admission (commands.js): a model rejects images only when
  // its resolved `inputModalities` is defined and omits 'image'. When `listModels` omits
  // `inputModalities`, confirm via `resolveModelInfo` before picking the route for a room.
  const acceptsImagesListed = entry => entry !== undefined && (entry.input === undefined || entry.input.includes('image'))
  async function acceptsImages(entry) {
    if (!acceptsImagesListed(entry)) return false
    if (entry.input !== undefined) return true
    const service = llm()
    if (typeof service?.resolveModelInfo !== 'function') return true
    try {
      const info = await service.resolveModelInfo(entry.provider, entry.id)
      return info?.inputModalities === undefined || info.inputModalities.includes('image')
    } catch {
      return true
    }
  }
  async function firstImageCapable(entries) {
    for (const entry of entries) {
      if (await acceptsImages(entry)) return entry.ref
    }
    return undefined
  }
  // Nor is a Bot given a local agent unasked: what it runs on changes only in its settings.
  const usableOf = entries => keyed(entries).filter(entry => !isLocal(entry.ref))
  // By the catalog as last listed, without waiting for a fresh one.
  const isUsable = ref => keyed(catalogCache.value).some(entry => entry.ref === ref)
  // The profile default model of DSH, when it is served and usable; else the first
  // usable model; else none.
  function pickDefault(entries) {
    const usable = usableOf(entries)
    const ref = defaultRef()
    // Neither a refused route nor one that fails for a missing key is picked.
    const list = answerable(usable)
    return list.find(entry => entry.ref === ref)?.ref ?? list[0]?.ref
  }
  const defaultModel = async () => pickDefault(await catalog())

  // The model a create that names none starts on: the team's pick while the catalog
  // still serves it, else the DSH default. A create fixes the ref then, so a later
  // change of either default leaves the Bot alone.
  const pickBotDefault = (entries) => {
    const preferred = state.prefs.defaultBotModel
    return !isLocal(preferred) && entries.some(entry => entry.ref === preferred) ? preferred : pickDefault(entries)
  }
  const defaultBotModel = async () => pickBotDefault(await catalog())

  // A local agent's model, by its full ref only, so a short name never moves a Bot onto
  // a CLI. Its CLI is asked only when DS Bot does not know the model yet.
  async function resolveLocalModel(ref) {
    const { provider, model } = splitRef(ref)
    if (rt.isLocalAgentAvailable?.(provider) === false) throw new Error(`Model ${ref} is not available: its local agent route is not registered`)
    const service = llm()
    if (service === undefined) throw new Error('DS Bot is shutting down')
    const known = await service.listModels(provider).catch(() => [])
    const probed = !known.some(entry => entry.id === model)
    const served = probed ? await rt.localAgentModels(provider) : known
    if (served.some(entry => entry.id === model)) {
      if (probed) dropCatalog()
      return ref
    }
    throw new Error(`Model ${ref} is not available. Available models: ${served.map(entry => `${provider}/${entry.id}`).join(', ') || 'none'}`)
  }

  // A full `provider/model` ref, or a model id or name that only one provider serves.
  async function resolveModel(text) {
    const wanted = String(text ?? '').trim()
    if (isLocal(wanted)) return resolveLocalModel(wanted)
    const entries = (await catalog({ fresh: true })).filter(entry => !isLocal(entry.ref))
    const exact = entries.find(entry => entry.ref === wanted)
    if (exact) return exact.ref
    const key = normalize(wanted)
    const named = entries.filter(entry => normalize(entry.id) === key || normalize(entry.name) === key)
    if (named.length === 1) return named[0].ref
    const known = entries.map(entry => entry.ref).join(', ') || 'none'
    throw new Error(named.length > 1
      ? `Model ${wanted} is served by more than one provider; use one of ${named.map(entry => entry.ref).join(', ')}`
      : `Model ${wanted} is not available. Available models: ${known}`)
  }

  // A Bot with no model yet waits for the user to pick one and changes nothing. A
  // model that is no longer served falls back to the last one it ran on, then the
  // default; a fallback is never one that needs a key, nor a local agent. A local
  // agent that is gone stays the Bot's: its turn fails with the repair card.
  // A withdrawn plan tier selection also stays on the Bot until the user changes it.
  async function desiredModel(bot, pendingModelChange) {
    const held = bot.pendingModelChange !== undefined || (rt.botOf?.(bot.id) === bot && legacyModelMismatch(bot, rt.engineOf))
    if (held && rt.modelChangeOwnsSelection?.(bot, pendingModelChange) !== true) return effectiveModelRef(bot, rt.engineOf)
    if (!bot.model) return undefined
    if (isLocal(bot.model) || isPlanTier(bot.model)) return bot.model
    const entries = await catalog()
    if (entries.some(entry => entry.ref === bot.model)) return bot.model
    const neon = argonFallbackRef(bot.model, usableOf(entries))
    if (neon !== undefined) return neon
    return usableOf(entries).some(entry => entry.ref === bot.appliedModel) ? bot.appliedModel : pickDefault(entries)
  }

  async function desiredExecutorModel(bot) {
    if (!bot || bot.executorModel === null) return undefined
    const primary = bot.appliedModel ?? bot.model
    if (!primary || isLocal(primary)) return undefined
    const entries = usableOf(await catalog())
    if (typeof bot.executorModel === 'string' && bot.executorModel !== '') {
      return entries.some(entry => entry.ref === bot.executorModel) ? bot.executorModel : undefined
    }
    const match = ORCHESTRATOR_MODEL.exec(primary) ?? ARGON_MODEL.exec(primary)
    if (!match) return undefined
    const neonRef = `${match[1]}/${NEON_ORCHESTRATOR_ID}`
    return neonRef !== primary && entries.some(entry => entry.ref === neonRef) ? neonRef : undefined
  }

  // The thinking level a Bot or request asked for, when the model it runs on serves it;
  // else the model's own default applies. A level the model does not have is ignored,
  // never sent: an explicit effort a provider does not know is a hard refusal there.
  async function supportedEffort(wanted, ref) {
    if (wanted === undefined || ref === undefined) return undefined
    if (!isLocal(ref) && persistent(wanted)) throw new Error(persistentUnavailable)
    const reasoning = await reasoningOf(ref)
    return reasoning?.efforts?.some(effort => effort.id === wanted) ? wanted : undefined
  }

  function desiredEffort(bot, ref, pendingModelChange) {
    const effort = modelChangeHeld(bot, rt.engineOf) && rt.modelChangeOwnsSelection?.(bot, pendingModelChange) !== true
      ? bot.appliedEffort : bot?.effort
    return supportedEffort(effort, ref)
  }

  // A thinking level id, or a name only one level of the model has, like resolveModel.
  async function resolveEffort(ref, text) {
    const wanted = String(text ?? '').trim()
    if (wanted === '') return undefined
    if (!isLocal(ref) && persistent(wanted)) throw new Error(persistentUnavailable)
    const reasoning = await reasoningOf(ref)
    const efforts = reasoning?.efforts ?? []
    if (efforts.length === 0) throw new Error(`Model ${ref} has no thinking levels`)
    const key = normalize(wanted)
    const named = efforts.filter(effort => normalize(effort.id) === key || normalize(effort.name) === key)
    if (named.length === 1) return named[0].id
    throw new Error(`Thinking level ${wanted} is not available for ${ref}. Available: ${efforts.map(effort => effort.name).join(', ')}`)
  }

  // The profile default model's thinking level, when the model a Bot starts on
  // serves it. A level the model does not know is ignored, like an inherited
  // `bot.effort` — the model's own default applies instead.
  async function defaultEffort(ref) {
    const wanted = ctx.get?.('agentDefaultModel')?.currentSelection?.()?.reasoningEffort
    if (ref === undefined || wanted === undefined) return undefined
    return resolveEffort(ref, wanted).catch(() => undefined)
  }

  // DSH's selectModel also saves the selection as the profile default model, in the
  // background. A Bot's model is its own, so the user's default is written back after
  // it. Selections run one at a time and wait for the write-back: profile writes land in
  // submission order, so the next one reads the user's default, not a Bot's.
  let selecting = Promise.resolve()
  // Recheck group Sessions after every restart: Bot-level applied fields cannot
  // prove that an older group Session received the member's thinking level.
  const sessionSelections = new Map()
  const selectedSessions = new Set()
  const freshModelSessions = new Set()

  // Cold Sessions avoid replay only when the checkpoint and our durable selection
  // agree. A composer change lost before a crash flushed the checkpoint remains
  // undetectable without a DSH freshness witness.
  const LISTING_TTL_MS = 15_000
  let listing
  async function listedSessions({ fresh = false } = {}) {
    if (!fresh && listing !== undefined && Date.now() - listing.at < LISTING_TTL_MS) return listing.records
    const query = serviceOf(ctx, 'sessionQuery')
    if (query?.listSessions === undefined) return undefined
    const records = new Map()
    for (const record of await query.listSessions()) records.set(record.header.id, record)
    let pruned = false
    for (const id of Object.keys(state.sessionModelSelections ?? {})) {
      if (records.has(id)) continue
      delete state.sessionModelSelections[id]
      pruned = true
    }
    if (pruned && !readOnly()) await rt.save()
    listing = { at: Date.now(), records }
    return records
  }

  // The selection a stored Session runs on, or undefined when this start can only learn
  // it by resuming the Session. A live Session is left to the call: the composer's own
  // model picker can move it at any time, and loading it costs nothing.
  async function recordedSelection(sessionId) {
    try {
      if (selectedSessions.has(sessionId)) return undefined
      const cache = serviceOf(ctx, 'sessionProjectionCache')
      if (cache?.cachedSnapshot === undefined) return undefined
      const record = (await listedSessions())?.get(sessionId)
      if (record === undefined || !record.persisted || record.live) return undefined
      if (ctx.sessions?.get?.(sessionId) !== undefined || serviceOf(ctx, 'agents')?.get?.(sessionId) !== undefined) return undefined
      const selection = cache.cachedSnapshot(record.header, ['modelSelection'])?.values?.modelSelection
      return selection?.next ?? selection?.lastUsed ?? undefined
    } catch (error) {
      rt.warn?.('ds-bot: the model selection %s runs on was not read: %s', sessionId, error)
      return undefined
    }
  }

  const differentEngines = (before, after) => !!before && !!after && rt.engineOf !== undefined
    && rt.engineOf(before) !== rt.engineOf(after)
  const refOf = selection => selection?.provider && selection?.model ? `${selection.provider}/${selection.model}` : undefined

  // A selected Bot may have a partially applied member/task route even if its
  // Bot-wide fields agree. Use current physical selection, not the destination
  // or a historical request on an already confirmed, idle part.
  async function conflictingSessionRoute(bot, sessionId, target) {
    if (rt.engineOf === undefined) return false
    const active = rt.activeLocalAgentRef?.(sessionId)
    if (differentEngines(active, target)) return true
    const witness = state.sessionModelSelections?.[sessionId]
    const resolved = witness?.resolved ?? witness
    const busy = rt.live?.get(sessionId)?.turn !== undefined || rt.localAgentBusy?.(sessionId) === true
      || state.questions?.[sessionId] !== undefined || state.views?.[sessionId] !== undefined
    let agent = serviceOf(ctx, 'agents')?.get?.(sessionId)
    if (!bot.appliedModel && witness === undefined && !busy && agent?.status !== 'running') return false // unselected first pick
    // Avoid restoring a cold Session merely to compare its persisted selection.
    // If the cache cannot establish it, the same resolver used by selection
    // provides the physical model and status.
    if (agent === undefined && !busy && active === undefined) {
      const recorded = await recordedSelection(sessionId)
      if (recorded?.provider && recorded?.model) return differentEngines(refOf(recorded), target)
    }
    try { agent ??= await rt.resolveAgent?.(sessionId) } catch (error) {
      if (!isMissingSessionError(error)) throw error
      return false // the normal missing-Session repair path owns this case
    }
    const running = busy || agent?.status === 'running'
    const historical = refOf(agent?.session?.requestHeader?.()?.config)
    if (!running && historical === undefined && witness === undefined && (freshModelSessions.has(sessionId) || !bot.appliedModel)) return false
    const physical = active ?? (running ? historical : undefined)
      ?? refOf(agent?.model?.current?.()) ?? refOf(resolved) ?? bot.appliedModel
    return differentEngines(physical, target)
  }

  function selectSessionModel(sessionId, { provider, model, reasoningEffort }, { force = false, stillWanted = () => true, pendingModelChange, confirmSelected } = {}) {
    if (readOnly()) return Promise.resolve()
    const target = `${provider}/${model}`
    // An independent worker is not a partially applied parent model change.
    const ownerOf = () => rt.swarm?.isWorker?.(sessionId) ? undefined : rt.botOf?.(rt.selfOf?.(sessionId))
    const owns = owner => rt.modelChangeOwnsSelection?.(owner, pendingModelChange) === true
    const checkFence = () => {
      const owner = ownerOf()
      if (owner === undefined || owns(owner)) return
      if (modelChangeHeld(owner, rt.engineOf)) {
        // A fresh part can inherit the confirmed route while the request waits.
        // No generic write may touch a live, previously selected or applying part.
        const existing = state.sessionModelSelections?.[sessionId] !== undefined || sessionSelections.has(sessionId)
        const busy = owner.pendingModelChange?.status === 'applying' || rt.localAgentBusy?.(sessionId) === true
          || rt.live?.get(sessionId)?.turn !== undefined || state.questions?.[sessionId] !== undefined || state.views?.[sessionId] !== undefined
        if (existing || busy || effectiveModelRef(owner, rt.engineOf) !== target) throw new Error('Model selection is waiting for its safe turn boundary')
      }
    }
    const checkPending = async () => {
      const owner = ownerOf()
      if (owner === undefined || owns(owner)) return
      if (legacyModelMismatch(owner, rt.engineOf) && owner.pendingModelChange === undefined) await rt.holdUnconfirmedModelChange?.(owner)
      checkFence()
      if (await conflictingSessionRoute(owner, sessionId, target)) {
        await rt.holdUnconfirmedModelChange?.(owner, owner.model ?? target)
        throw new Error('Model selection is waiting for its safe turn boundary')
      }
      checkFence()
    }
    const run = selecting.then(async () => {
      if (llm() === undefined || readOnly() || !stillWanted()) return
      const owner = ownerOf()
      if (legacyModelMismatch(owner, rt.engineOf) && !owns(owner) && owner.pendingModelChange === undefined) await rt.holdUnconfirmedModelChange?.(owner)
      checkFence()
      const route = { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) }
      if (!force) {
        const recorded = await recordedSelection(sessionId)
        const witnessed = state.sessionModelSelections?.[sessionId]
        const requested = witnessed?.requested ?? witnessed
        const resolved = witnessed?.resolved ?? witnessed
        if (recorded !== undefined && requested !== undefined && sameSelection(requested, route) && (sameSelection(recorded, resolved) || sameSelection(recorded, route))) {
          sessionSelections.set(sessionId, route)
          return { selected: route }
        }
      }
      if (!stillWanted()) return
      await checkPending()
      if (readOnly() || !stillWanted() || llm() === undefined) return
      checkFence()
      const defaults = ctx.get?.('agentDefaultModel')
      const before = defaults?.currentSelection?.()
      selectedSessions.add(sessionId)
      freshModelSessions.delete(sessionId)
      const result = await ctx.sessionController.selectModel({
        sessionId, provider, model,
        ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      })
      const saved = result?.selected ?? route
      const confirmed = confirmSelected === undefined || confirmSelected(result?.selected)
      if (confirmed) {
        state.sessionModelSelections ??= {}
        state.sessionModelSelections[sessionId] = { requested: { ...route }, resolved: { ...saved } }
      }
      if (llm() !== undefined && before?.provider && before?.model && !sameSelection(before, saved)) {
        await defaults.saveSelection(before).catch(error => rt.warn('ds-bot: the default model was not restored: %s', error))
      }
      if (!confirmed) return undefined
      await rt.save().catch(error => rt.warn?.('ds-bot: the model selection of %s was not saved: %s', sessionId, error))
      if (llm() === undefined) return result
      sessionSelections.set(sessionId, { provider, model, reasoningEffort })
      return result
    })
    selecting = run.catch(() => {})
    return run
  }

  const sameSelection = (a, b) => a.provider === b.provider && a.model === b.model && a.reasoningEffort === b.reasoningEffort

  // The Sessions that still owe their model selection, and whether the next try must
  // write one even when its record looks applied. Recorded per Session, so a retry
  // rewrites only what failed instead of forcing every part and group Session of the Bot
  // (#2002 review). A `force` that failed stays forced: the Session may still name the
  // provider that is gone while the Bot's record matches (#1937).
  // sessionId -> { botId, force }
  const sessionRetry = new Map()
  const noteSessionRetry = (botId, sessionId, force) => {
    const prior = sessionRetry.get(sessionId)
    sessionRetry.set(sessionId, { botId, force: force === true || prior?.force === true })
  }
  // A plain look that finds the record already matching did not rewrite the Session, so
  // it settles a forced record only when it was itself forced (#2002 review).
  const settleSessionRetry = (sessionId, force) => {
    const record = sessionRetry.get(sessionId)
    if (record === undefined) return
    if (record.force === true && force !== true) return
    sessionRetry.delete(sessionId)
  }
  const clearBotRetries = (botId) => {
    for (const [sessionId, record] of sessionRetry) if (record.botId === botId) sessionRetry.delete(sessionId)
  }
  const botHasRetry = (botId) => {
    for (const record of sessionRetry.values()) if (record.botId === botId) return true
    return false
  }
  const forcedSessionsOf = (botId) => {
    const forced = new Set()
    for (const [sessionId, record] of sessionRetry) if (record.botId === botId && record.force === true) forced.add(sessionId)
    return forced
  }
  // A Session the Bot no longer keeps — a group it left, a part moved on to a fresh one —
  // owes nothing, so its record goes (#2002 review).
  const pruneSessionRetries = (botId, held) => {
    for (const [sessionId, record] of sessionRetry) if (record.botId === botId && !held.has(sessionId)) sessionRetry.delete(sessionId)
  }
  const pruneOrphanBotRetries = () => {
    for (const [sessionId, record] of sessionRetry) if (state.bots?.[record.botId] === undefined) sessionRetry.delete(sessionId)
  }

  async function selectWorkerModel(sessionId, { ref, effort }) {
    if (!persistentWorker({ ref, effort }) && (isLocal(ref) || persistent(effort))) throw new Error(persistent(effort) ? persistentUnavailable : 'A worker cannot switch to a local CLI.')
    const route = { ...splitRef(ref), reasoningEffort: effort }
    const result = await selectSessionModel(sessionId, route, { force: true, confirmSelected: selected =>
      selected?.provider === route.provider && selected.model === route.model && (effort === undefined || selected.reasoningEffort === effort) })
    if (!result?.selected) throw new Error(`Could not confirm worker model ${ref} and its thinking level. No fallback was used.`)
  }

  async function syncBotRooms(botId) {
    for (const room of Object.values(state.rooms ?? {})) {
      if (room.members?.includes(botId)) await selectRoomSession(rt.sessionOfRoom?.(room) ?? room.sessionId ?? room.id, room)
    }
  }

  // `force` re-selects even when the record says it is applied: the composer's own
  // model picker can move the Session without telling this plugin. `forceSessions` does
  // the same for the named Sessions only, which is how a retry touches nothing else
  // (#2002 review).
  async function modelSelectionMatches(bot, pendingModelChange) {
    if (bot.sessionMissing !== undefined || botHasRetry(bot.id) || bot.blocked !== undefined) return false
    const ref = await desiredModel(bot, pendingModelChange)
    if (ref === undefined || bot.appliedModel !== ref) return false
    const effort = await desiredEffort(bot, ref, pendingModelChange)
    if (bot.appliedEffort !== effort) return false
    const wanted = { ...splitRef(ref), reasoningEffort: effort }
    for (const id of [...sharedSessions(bot), ...rt.groupSessionsOf(bot.id)]) {
      try {
        const agent = await rt.resolveAgent(id)
        // A live selection is authoritative; absent it, a saved witness alone
        // cannot prove that a composer override has not happened.
        const actual = agent.model?.current?.()
        if (!actual?.provider || !actual?.model || !sameSelection(actual, wanted)) return false
      } catch { return false }
    }
    return true
  }

  async function applyModel(bot, { force = false, forceSessions, syncGroups = true, requireAll = false, pendingModelChange } = {}) {
    const ownsBoundary = () => !modelChangeHeld(bot, rt.engineOf)
      ? pendingModelChange === undefined
      : rt.modelChangeOwnsSelection?.(bot, pendingModelChange) === true
    if (llm() === undefined || readOnly()) return undefined
    if (legacyModelMismatch(bot, rt.engineOf) && bot.pendingModelChange === undefined) await rt.holdUnconfirmedModelChange?.(bot)
    if (!ownsBoundary()) return undefined
    const requestedModel = bot.model
    const requestedEffort = bot.effort
    const stillWanted = () => ownsBoundary() && bot.model === requestedModel && bot.effort === requestedEffort && rt.botOf(bot.id) === bot
    const ref = await desiredModel(bot, pendingModelChange)
    if (!stillWanted()) return
    if (ref === undefined) {
      if (syncGroups) await syncBotRooms(bot.id)
      return ref
    }
    if (isPlanTier(ref) && !(await catalog()).some(entry => entry.ref === ref)) {
      throw Object.assign(new Error(tierUnavailable(ref)), { code: 'bot/refused' })
    }
    const effort = await desiredEffort(bot, ref, pendingModelChange)
    if (llm() === undefined || readOnly() || !stillWanted()) return
    const ownChanged = force || bot.appliedModel !== ref || (bot.appliedEffort ?? undefined) !== effort
    const route = { ...splitRef(ref), ...(effort === undefined ? {} : { reasoningEffort: effort }) }
    const own = sharedSessions(bot)
    const groups = rt.groupSessionsOf(bot.id)
    // A Session of a group this Bot left, or a part moved on to a fresh one, owes nothing.
    pruneSessionRetries(bot.id, new Set([...own, ...groups]))
    const forced = sessionId => force === true || forceSessions?.has(sessionId) === true || sessionRetry.get(sessionId)?.force === true
    // A Session owes its write when the Bot record changed, a retry/force names it, or
    // its last applied selection in this process differs from the desired route (e.g. a
    // background part succeeded on a fallback while another part failed before
    // `appliedModel` updated, and the preferred provider then returned).
    const owesWrite = (sessionId) => {
      if (ownChanged || forced(sessionId) || sessionRetry.has(sessionId)) return true
      const witnessed = state.sessionModelSelections?.[sessionId]
      const applied = sessionSelections.get(sessionId) ?? (witnessed?.requested ?? witnessed)
      return applied !== undefined && !sameSelection(applied, route)
    }
    // Check the whole set before any ordinary repair writes a partial selection.
    // A confirmed owner already holds all the maintenance boundaries.
    if (pendingModelChange === undefined && rt.engineOf !== undefined) {
      const candidates = [...new Set([...own, ...groups])]
      for (const sessionId of candidates) {
        if (bot.sessionMissing === sessionId || goneParts.has(sessionId)) continue
        if (await conflictingSessionRoute(bot, sessionId, ref)) {
          await rt.holdUnconfirmedModelChange?.(bot, bot.model ?? ref)
          return
        }
        if (!stillWanted()) return
      }
    }
    // A Bot's model is the model of every part of its own chat, the background ones
    // included: a part left on the old route would keep answering with the old model
    // while the settings show the new one. A part that cannot take it fails the change,
    // but the other parts are still written before the failure is reported: stopping at
    // the first one would leave the later parts unapplied with nothing recorded to retry
    // them once another pass has advanced the Bot's record (#2002 review).
    let currentMissed = false
    let healedCurrent = false
    let failure
    const mayHeal = (force || forceSessions !== undefined) && (
      (bot.sessionMissing !== undefined && own.includes(bot.sessionMissing))
      || own.some(id => goneParts.has(id))
      || groups.some(id => goneParts.has(id))
    )
    if (mayHeal) {
      const records = await listedSessions({ fresh: true }).catch(() => undefined)
      if (llm() === undefined || readOnly()) return ref
      if (records !== undefined) {
        if (bot.sessionMissing !== undefined && records.has(bot.sessionMissing)) {
          delete bot.sessionMissing
          healedCurrent = true
        }
        for (const sessionId of [...own, ...groups]) {
          if (goneParts.has(sessionId) && records.has(sessionId)) goneParts.delete(sessionId)
        }
      }
    }
    if (own.some(owesWrite)) {
      const currentChat = rt.chatOf?.(bot.id) ?? bot.sessionId ?? bot.id
      for (const sessionId of own) {
        if (!owesWrite(sessionId)) continue
        // A Session the library no longer holds cannot take a model, and retrying it
        // would repeat the same not-found on every sync. The Bot keeps the marker so the
        // client can offer a new Session, and a fresh part that replaces the lost one
        // takes the model as usual (#1929).
        if (bot.sessionMissing === sessionId || goneParts.has(sessionId)) {
          sessionRetry.delete(sessionId)
          if (sessionId === currentChat) currentMissed = true
          continue
        }
        const sessionForced = forced(sessionId)
        try {
          await selectSessionModel(sessionId, route, { force: sessionForced, stillWanted, pendingModelChange })
          if (llm() === undefined || readOnly() || !stillWanted()) return
          settleSessionRetry(sessionId, sessionForced)
        } catch (error) {
          if (isMissingSessionError(error)) {
            sessionRetry.delete(sessionId)
            if (sessionId === currentChat) {
              bot.sessionMissing = sessionId
              currentMissed = true
              rt.warn('ds-bot: the Session of %s is gone; a new session can replace it: %s', bot.name, sessionId)
              if (!readOnly()) await rt.save().catch(() => {})
            } else {
              goneParts.add(sessionId)
              rt.warn('ds-bot: a task Session of %s is gone; its model cannot be applied: %s', bot.name, sessionId)
            }
            continue
          }
          noteSessionRetry(bot.id, sessionId, sessionForced)
          failure ??= error
        }
      }
    }
    // Every group this Bot is in carries the same model on its member Session. One that
    // cannot take it keeps its own record, so the Bot's retry looks done only when every
    // Session it wrote did succeed (#1937, #2002 review).
    for (const sessionId of groups) {
      if (goneParts.has(sessionId)) {
        sessionRetry.delete(sessionId)
        continue
      }
      const sessionForced = forced(sessionId)
      const applied = sessionSelections.get(sessionId)
      if (!sessionForced && applied !== undefined && sameSelection(applied, route)) { settleSessionRetry(sessionId, false); continue }
      try {
        await selectSessionModel(sessionId, route, { force: sessionForced, stillWanted, pendingModelChange })
        if (llm() === undefined || readOnly() || !stillWanted()) return
        settleSessionRetry(sessionId, sessionForced)
      } catch (error) {
        if (isMissingSessionError(error)) {
          sessionRetry.delete(sessionId)
          goneParts.add(sessionId)
          rt.warn('ds-bot: group member Session %s for %s no longer exists; stopped retrying model selection: %s', sessionId, bot.name, error)
          continue
        }
        noteSessionRetry(bot.id, sessionId, sessionForced)
        if (requireAll) failure ??= error
        rt.warn('ds-bot: model for %s in a group not applied: %s', bot.name, error)
      }
    }
    if (!stillWanted()) return
    if (failure !== undefined) throw failure
    if (llm() === undefined || readOnly()) return ref
    if (ownChanged && !currentMissed) {
      bot.appliedModel = ref
      if (effort === undefined) delete bot.appliedEffort
      else bot.appliedEffort = effort
      await rt.save()
    } else if (healedCurrent) {
      await rt.save()
    }
    if (healedCurrent && bot.sessionMissing === undefined && bot.blocked === undefined && !readOnly()) {
      await rt.releaseKickoff?.(bot).catch(error => rt.warn('ds-bot: greeting for %s not sent: %s', bot.name, error))
    }
    if (ownChanged && syncGroups) await syncBotRooms(bot.id)
    return ref
  }

  // A group's own Session never asks the model (groups.js synthesizes its relay step),
  // but DSH resolves the Session's selection before every step and rejects image uploads
  // (MODEL_DOES_NOT_SUPPORT_IMAGES) when that selection declares text-only input. Keep
  // the group Session on an image-capable route when one is available so members with
  // vision (or OCR) can still receive pictures even when the team default is text-only.
  async function roomModel(sessionId, room = rt.roomOf?.(sessionId)) {
    const entries = await catalog()
    const fallback = pickBotDefault(entries)
    const byRef = new Map(entries.map(entry => [entry.ref, entry]))
    if (fallback !== undefined && await acceptsImages(byRef.get(fallback))) return fallback
    const memberRefs = (room?.members ?? []).map(id => state.bots?.[id]?.model ?? state.bots?.[id]?.appliedModel).filter(Boolean)
    const usable = answerable(usableOf(entries))
    const usableByRef = new Map(usable.map(entry => [entry.ref, entry]))
    const memberUsable = await firstImageCapable(memberRefs.map(ref => usableByRef.get(ref)).filter(Boolean))
    if (memberUsable !== undefined) return memberUsable
    const anyUsable = await firstImageCapable(usable)
    if (anyUsable !== undefined) return anyUsable
    const local = answerable(keyed(entries).filter(entry => isLocal(entry.ref)))
    const localByRef = new Map(local.map(entry => [entry.ref, entry]))
    const memberLocal = await firstImageCapable(memberRefs.map(ref => localByRef.get(ref)).filter(Boolean))
    if (memberLocal !== undefined) return memberLocal
    const anyLocal = await firstImageCapable(local)
    if (anyLocal !== undefined) return anyLocal
    return fallback
  }

  // The Sessions whose selection failed. The models may not change again, so the next
  // sync tries them once more instead of waiting for a change that never comes.
  // Sessions that are permanently gone (`session/not-found`) are dropped from retries
  // and logged once instead of spamming diagnostics on every sync tick (#2265).
  const roomRetry = new Map()
  const missingRoomSessions = new Set()
  // Active task or group member Sessions (not the foreground chat) whose Session is gone:
  // their model cannot be applied again this run, and they do not set `bot.sessionMissing`.
  const goneParts = new Set()
  async function selectRoomSession(sessionId, room = rt.roomOf?.(sessionId), { force = false } = {}) {
    if (readOnly()) return
    if (missingRoomSessions.has(sessionId)) {
      if (!force) {
        roomRetry.delete(sessionId)
        return
      }
      missingRoomSessions.delete(sessionId)
    }
    const forced = force === true || roomRetry.get(sessionId) === true
    try {
      const ref = await roomModel(sessionId, room)
      if (ref === undefined) return
      const route = splitRef(ref)
      const applied = sessionSelections.get(sessionId)
      if (!forced && applied !== undefined && sameSelection(applied, route)) { roomRetry.delete(sessionId); return }
      await selectSessionModel(sessionId, route, { force: forced })
      if (llm() === undefined || readOnly()) return
      roomRetry.delete(sessionId)
    } catch (error) {
      if (isMissingSessionError(error)) {
        roomRetry.delete(sessionId)
        missingRoomSessions.add(sessionId)
        rt.warn('ds-bot: group Session %s no longer exists; stopped retrying model selection: %s', sessionId, error)
        return
      }
      roomRetry.set(sessionId, forced)
      rt.warn('ds-bot: model for the group Session %s not applied: %s', sessionId, error)
    }
  }
  async function syncRoomSessions() {
    const rooms = Object.values(state.rooms ?? {})
    const current = new Set(rooms.map(room => rt.sessionOfRoom(room)))
    // A deleted group, or one moved on to a fresh part, no longer needs its old Session.
    for (const sessionId of roomRetry.keys()) if (!current.has(sessionId)) roomRetry.delete(sessionId)
    for (const sessionId of missingRoomSessions) if (!current.has(sessionId)) missingRoomSessions.delete(sessionId)
    for (const room of rooms) await selectRoomSession(rt.sessionOfRoom(room), room)
  }

  // A provider may register after the plugin starts; a greeting waits for its Bot's
  // model instead of failing with "no adapter registered".
  async function waitForModel(bot, ms = ROUTE_WAIT_MS) {
    const deadline = Date.now() + ms
    for (;;) {
      if (!bot.model) return undefined
      catalogCache = { at: 0, value: [] }
      const served = new Set((await catalog()).map(entry => entry.ref))
      if (llm() === undefined) return undefined
      if (served.has(bot.model) || Date.now() >= deadline) return desiredModel(bot)
      await new Promise((resolve) => {
        const timer = setTimeout(done, Math.min(2000, deadline - Date.now()))
        const off = ctx.on?.('llm/adapters-updated', done)
        function done() { clearTimeout(timer); off?.(); resolve() }
      })
    }
  }

  // Sequential, and again whenever the answerable models change (a refused route is
  // not one of them): a provider that registers late still gets its Bots' models selected.
  // A Session recorded as failed is retried on the next trigger even when the models are
  // the same, as every state refresh finds them.
  const HEAL_POLL_MS = 10_000
  let lastHealCheckAt = 0
  let healCheckPending = false
  let retryQueued = false
  const hasMissingSessions = () => Object.values(state.bots ?? {}).some(bot => bot.sessionMissing !== undefined)
    || goneParts.size > 0
    || missingRoomSessions.size > 0
  const healDue = () => hasMissingSessions() && !healCheckPending && (lastHealCheckAt === 0 || Date.now() - lastHealCheckAt >= HEAL_POLL_MS)
  const syncModels = () => {
    if (readOnly()) return modelsSynced ?? Promise.resolve()
    const key = answerable(catalogCache.value).map(entry => entry.ref).join(',')
    if (key !== syncedKey || Object.values(state.bots ?? {}).some(bot => bot.pendingModelChange === undefined && legacyModelMismatch(bot, rt.engineOf))) {
      syncedKey = key
      retryQueued = false
      modelsSynced = modelsSynced?.then(syncAll, syncAll) ?? syncAll()
    } else if (roomRetry.size > 0 || sessionRetry.size > 0 || healDue()) {
      if (!retryQueued) {
        retryQueued = true
        const run = () => { retryQueued = false; return syncRetry() }
        modelsSynced = modelsSynced?.then(run, run) ?? run()
      }
    }
    return modelsSynced
  }
  // Nothing awaits a sync (bootstrap starts one and drops the promise), so a failure
  // here, such as a catalog that cannot be read, is logged; the retry record stays.
  const syncRooms = () => syncRoomSessions().catch(error => rt.warn('ds-bot: models of the groups not applied: %s', error))
  // A marker is stale once the Session is back in the library (a restored archive) or
  // the Bot keeps that part nowhere: a later sync may apply a model to it again. A
  // Session that is still gone keeps its marker, so it is not tried on every sync.
  async function healMissingSessions({ force = false } = {}) {
    const healedBots = new Set()
    const healedParts = new Map()
    if (readOnly()) return { healedBots, healedParts }
    const bots = Object.values(state.bots ?? {})
    const lost = bots.filter(bot => bot.sessionMissing !== undefined)
    if (lost.length === 0 && goneParts.size === 0 && missingRoomSessions.size === 0) {
      return { healedBots, healedParts }
    }
    if (!force && (healCheckPending || (lastHealCheckAt !== 0 && Date.now() - lastHealCheckAt < HEAL_POLL_MS))) {
      return { healedBots, healedParts }
    }
    healCheckPending = true
    let records
    try {
      records = await listedSessions({ fresh: true }).catch(() => undefined)
    } finally {
      healCheckPending = false
      lastHealCheckAt = Date.now()
    }
    let changed = false
    for (const bot of lost) {
      const owned = ownChatSessions(bot).includes(bot.sessionMissing)
      if (owned && !(records?.has(bot.sessionMissing) ?? false)) continue
      delete bot.sessionMissing
      changed = true
      if (owned) healedBots.add(bot.id)
    }
    if (goneParts.size > 0) {
      const ownerOf = new Map()
      for (const bot of bots) {
        for (const sessionId of ownChatSessions(bot)) ownerOf.set(sessionId, bot.id)
        for (const sessionId of rt.groupSessionsOf?.(bot.id) ?? []) ownerOf.set(sessionId, bot.id)
      }
      for (const sessionId of [...goneParts]) {
        const botId = ownerOf.get(sessionId)
        if (botId === undefined) {
          goneParts.delete(sessionId)
          continue
        }
        if (!(records?.has(sessionId) ?? false)) continue
        goneParts.delete(sessionId)
        let set = healedParts.get(botId)
        if (set === undefined) { set = new Set(); healedParts.set(botId, set) }
        set.add(sessionId)
      }
    }
    if (missingRoomSessions.size > 0 && records !== undefined) {
      for (const sessionId of [...missingRoomSessions]) {
        if (!records.has(sessionId)) continue
        missingRoomSessions.delete(sessionId)
        roomRetry.set(sessionId, true)
      }
    }
    if (changed && !readOnly()) await rt.save().catch(() => {})
    return { healedBots, healedParts }
  }
  // A recorded failure is retried at the next trigger — a provider change, or the Bot's
  // next turn. Every recorded Session is written, forced or not: a Session with a record
  // owes its write even when the Bot's record already looks applied, because another
  // pass may have advanced it meanwhile (#2002 review). Only the Sessions recorded as
  // forced are written with `force`, so a retry rewrites nothing else of the Bot. Each
  // Session's record is cleared by its own successful write, inside applyModel.
  const retryBot = (bot, { syncGroups = false } = {}) => applyModel(bot, { syncGroups, forceSessions: forcedSessionsOf(bot.id) })
    .catch(error => rt.warn('ds-bot: model for %s not applied: %s', bot.name, error))
  async function syncAll() {
    if (readOnly()) return
    pruneOrphanBotRetries()
    const { healedBots, healedParts } = await healMissingSessions({ force: true }).catch(() => ({ healedBots: new Set(), healedParts: new Map() }))
    for (const bot of Object.values(state.bots)) {
      const botHealed = healedBots.has(bot.id)
      const partForced = healedParts.get(bot.id)
      const forceSessions = partForced === undefined
        ? forcedSessionsOf(bot.id)
        : new Set([...forcedSessionsOf(bot.id), ...partForced])
      await applyModel(bot, { force: botHealed, forceSessions, syncGroups: false })
        .catch(error => rt.warn('ds-bot: model for %s not applied: %s', bot.name, error))
      if (botHealed && bot.pendingModelChange === undefined && bot.sessionMissing === undefined && bot.blocked === undefined && !readOnly()) {
        await rt.releaseKickoff?.(bot).catch(error => rt.warn('ds-bot: greeting for %s not sent: %s', bot.name, error))
      }
    }
    await syncRooms()
  }
  // Only what failed or just healed is tried again; a Bot or group that is now applied costs nothing.
  async function syncRetry() {
    if (readOnly()) return
    const { healedBots, healedParts } = await healMissingSessions().catch(() => ({ healedBots: new Set(), healedParts: new Map() }))
    const botIds = new Set([
      ...[...sessionRetry.values()].map(record => record.botId),
      ...healedBots,
      ...healedParts.keys(),
    ])
    for (const botId of botIds) {
      const bot = state.bots?.[botId]
      if (bot === undefined) {
        clearBotRetries(botId)
        continue
      }
      const botHealed = healedBots.has(bot.id)
      const partForced = healedParts.get(bot.id)
      const forceSessions = partForced === undefined
        ? forcedSessionsOf(bot.id)
        : new Set([...forcedSessionsOf(bot.id), ...partForced])
      await applyModel(bot, { force: botHealed, forceSessions, syncGroups: false })
        .catch(error => rt.warn('ds-bot: model for %s not applied: %s', bot.name, error))
      if (botHealed && bot.pendingModelChange === undefined && bot.sessionMissing === undefined && bot.blocked === undefined && !readOnly()) {
        await rt.releaseKickoff?.(bot).catch(error => rt.warn('ds-bot: greeting for %s not sent: %s', bot.name, error))
      }
    }
    await syncRooms()
  }

  // A Bot's turn can only start on a Session DSH can reach, so its start is a good
  // moment for the one retry a recorded failure is waiting for (#1937). No record, no
  // work: a team whose models are applied never pays for this.
  async function retryModel(botId) {
    if (readOnly() || botId === undefined || !botHasRetry(botId)) return
    const bot = state.bots?.[botId]
    if (bot === undefined) {
      clearBotRetries(botId)
      return
    }
    await retryBot(bot, { syncGroups: true })
  }

  // Called only by the settings owner while this exact Session holds maintenance.
  // A request-level override or an already changed selection is not a stale Session
  // setting; never move the Bot to another route to repair a thinking level.
  async function sanitizeFailedEffort(bot, agent, failed, held) {
    const ref = refOf(failed)
    const current = () => agent.model?.current?.()
    const valid = () => held() && !readOnly() && llm() !== undefined && !modelChangeHeld(bot, rt.engineOf)
      && rt.selfOf(agent.id) === bot.id && bot.model === ref && bot.appliedModel === ref
      && (rt.activeLocalAgentRef?.(agent.id) ?? ref) === ref
    if (!ref || typeof failed.reasoningEffort !== 'string' || !valid()) return false
    const before = current()
    if (refOf(before) !== ref || before.reasoningEffort !== failed.reasoningEffort) return false
    const previous = { ...before }
    // Ask the selected model, not a stale catalog summary. An unavailable
    // description is no evidence that this level is unsupported.
    const info = await llm().resolveModelInfo?.(failed.provider, failed.model)
    if (info === undefined || info === null || !valid() || !current() || !sameSelection(current(), previous)) return false
    const supports = value => info.reasoning?.efforts?.some(effort => effort.id === value) === true
    if (supports(failed.reasoningEffort)) return false
    const effort = supports(bot.effort) ? bot.effort : undefined
    const route = { provider: failed.provider, model: failed.model, ...(effort === undefined ? {} : { reasoningEffort: effort }) }
    const matches = selection => refOf(selection) === ref && selection.reasoningEffort !== failed.reasoningEffort
      && (effort === undefined ? selection.reasoningEffort === undefined || supports(selection.reasoningEffort) : selection.reasoningEffort === effort)
    const confirmed = selected => {
      const actual = current()
      return valid() && matches(selected) && matches(actual) && sameSelection(selected, actual)
    }
    const result = await selectSessionModel(agent.id, route, {
      force: true,
      stillWanted: () => valid() && !!current() && sameSelection(current(), previous),
      confirmSelected: confirmed,
    })
    return result !== undefined && confirmed(result.selected)
  }

  // A turn refused before its request left — no adapter for the Session's provider, or
  // a model DSH no longer serves — names the Session whose own selection is wrong. That
  // Session is rewritten even when the Bot's record already looks applied; the other
  // Sessions of the Bot are left alone (#1937, #2002 review).
  async function reapplyModel(bot, sessionId) {
    if (readOnly() || bot === undefined || llm() === undefined || bot.pendingModelChange !== undefined) return
    if (sessionId === undefined) return applyModel(bot, { force: true })
    const worker = workerOf(bot, sessionId)
    if (worker) return selectWorkerModel(sessionId, worker)
    goneParts.delete(sessionId)
    if (bot.sessionMissing === sessionId) {
      delete bot.sessionMissing
      await rt.save().catch(() => {})
    }
    return applyModel(bot, { forceSessions: new Set([sessionId]) })
  }

  // A route that refused a request for not being a model endpoint: it stays out of
  // the catalog from now on, the Bots pinned to it move to what they would be given
  // today, and each of them re-selects even when its record looks applied (`force`):
  // its Session may still be on the route, or on another Bot's route in a group.
  async function routeRefused(ref, bot) {
    if (readOnly() || isPlanTier(ref)) return
    const served = await servedModels(ref)
    if (!refused.has(ref)) {
      refused.set(ref, served)
      rt.warn('ds-bot: %s is not a model endpoint, so it is not chosen again', ref)
      const entries = await catalog()
      const usable = usableOf(entries)
      const pinned = Object.values(state.bots).filter(other => !modelChangeHeld(other, rt.engineOf) && (other.model === ref || other.appliedModel === ref))
      // Force already requests a rewrite. Keep the last confirmed physical
      // model as evidence until that write actually succeeds.
      for (const other of pinned) {
        if (other.model === ref) other.model = argonFallbackRef(ref, usable) ?? pickDefault(entries)
      }
      await rt.save()
      for (const other of pinned) {
        if (other !== bot) await applyModel(other, { force: true }).catch(error => rt.warn('ds-bot: model for %s not applied: %s', other.name, error))
      }
    }
    if (bot !== undefined) await applyModel(bot, { force: true })
  }

  const forgetSessionModel = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return
    sessionSelections.delete(sessionId)
    selectedSessions.delete(sessionId)
    freshModelSessions.delete(sessionId)
    sessionRetry.delete(sessionId)
    roomRetry.delete(sessionId)
    missingRoomSessions.delete(sessionId)
    goneParts.delete(sessionId)
    if (state.sessionModelSelections !== undefined) delete state.sessionModelSelections[sessionId]
  }
  ctx.on?.('agent/disposed', ({ agent }) => {
    const id = agent?.id
    if (id === undefined) return
    sessionSelections.delete(id)
    selectedSessions.delete(id)
  })

  const lifetime = new AbortController()
  ctx.effect?.(() => () => {
    closing = true
    lifetime.abort()
    if (adaptersSyncTimer !== undefined) {
      clearTimeout(adaptersSyncTimer)
      adaptersSyncTimer = undefined
    }
    reasoningCache.clear()
    sessionSelections.clear()
    selectedSessions.clear()
    freshModelSessions.clear()
    sessionRetry.clear()
    roomRetry.clear()
    missingRoomSessions.clear()
    goneParts.clear()
    refused.clear()
  }, 'ds-bot: auxiliary llm retry')
  const assembleLlm = options => assembleLlmStream(ctx, options, { signal: lifetime.signal, backoff: rt.config?.llmRetryBackoff })

  const routedSteps = new WeakSet()
  // The session header still names the original route after a stream rewrite.
  const reroutedRefusals = new Map()
  function takeReroutedRefusal(sessionId) {
    const ref = reroutedRefusals.get(sessionId)
    reroutedRefusals.delete(sessionId)
    return ref
  }
  async function* streamReroutedStep(options, route, bot) {
    const ref = `${route.provider}/${route.model}`
    const reasoningEffort = bot === undefined
      ? await supportedEffort(options.reasoningEffort, ref)
      : await desiredEffort(bot, ref)
    const rewritten = { ...options, provider: route.provider, model: route.model, reasoningEffort }
    routedSteps.add(rewritten)
    rt.carryUsageTag?.(options.messages, rewritten.messages)
    const service = serviceOf(ctx, 'llm')
    if (service?.stream === undefined) throw Object.assign(new Error('DS Bot is shutting down'), { code: 'ABORTED' })
    for await (const chunk of service.stream(rewritten)) {
      if (chunk?.type === 'finish' && chunk.reason?.kind === 'error' && chunk.reason.failure?.code === 'HOSTED_ENGINE_ROUTE') {
        reroutedRefusals.set(options.sessionId, ref)
      }
      yield chunk
    }
  }

  async function quotaFallbackRefs(bot, activeRef) {
    if (bot === undefined || !QUOTA_FAILOVER_BOTS.has(normalize(bot.name))) return undefined
    if (isPlanTier(activeRef) || ARGON_MODEL.test(typeof activeRef === 'string' ? activeRef : '')) return undefined
    const usable = new Set(usableOf(await catalog()).map(entry => entry.ref))
    const at = typeof activeRef === 'string' ? QUOTA_FAILOVER_ROUTES.indexOf(activeRef) : -1
    const refs = []
    for (let hop = 1; hop <= QUOTA_FAILOVER_ROUTES.length; hop += 1) {
      const ref = QUOTA_FAILOVER_ROUTES[((at < 0 ? -1 : at) + hop) % QUOTA_FAILOVER_ROUTES.length]
      if (ref !== activeRef && usable.has(ref)) refs.push(ref)
    }
    return refs.length > 0 ? refs : undefined
  }

  async function adoptQuotaPeer(bot, peerRef, slot, ref, routedPrimary) {
    if (bot === undefined) return
    const live = rt.botOf?.(bot.id) ?? bot
    if (live[slot] === peerRef || modelChangeHeld(live, rt.engineOf)) return
    if (slot === 'model' ? live.model !== ref : live.model !== routedPrimary) return
    if (slot === 'executorModel' && live.executorModel !== undefined && live.executorModel !== ref) return
    live[slot] = peerRef
    delete live.blocked
    try { await rt.save?.() } catch (error) { rt.warn?.('ds-bot: the model switch of %s was not saved: %s', live.name, error) }
    if (slot !== 'model') return
    try { await applyModel(live, { force: true }) } catch (error) { rt.warn?.('ds-bot: the model switch of %s was not applied: %s', live.name, error) }
  }

  async function* quotaFailoverStep(stream, options, ref, refs, bot, slot, routedPrimary) {
    let emitted = false
    let attempt = stream
    let attemptRef = ref
    for (let hop = 0; ; hop += 1) {
      let ended = null
      let thrown = null
      try {
        for await (const chunk of attempt()) {
          if (chunk?.type === 'finish') {
            if (chunk.reason?.kind === 'error' && !emitted && !options.signal?.aborted && quotaExhausted(chunk.reason.failure)) {
              ended = chunk
              break
            }
            if (chunk.reason?.kind === 'stop' || chunk.reason?.kind === 'tool-calls') await adoptQuotaPeer(bot, attemptRef, slot, ref, routedPrimary)
            yield chunk
            return
          }
          if (chunk?.type !== 'usage') emitted = true
          yield chunk
        }
      } catch (error) {
        if (emitted || options.signal?.aborted || !quotaExhausted(error)) throw error
        thrown = error
      }
      const nextRef = ended === null && thrown === null ? undefined : refs[hop]
      if (nextRef === undefined) {
        if (ended !== null) yield ended
        else if (thrown !== null) throw thrown
        return
      }
      // Nothing emitted by the wrapper does not prove an external CLI prompt
      // had no effects. A cross-engine failure may schedule a future selection,
      // never run the same live step on another engine.
      if (rt.engineOf?.(attemptRef) !== rt.engineOf?.(nextRef)) {
        try {
          await rt.scheduleQuotaModelChange?.(bot?.id, attemptRef, nextRef, options.sessionId)
        } catch (error) {
          rt.warn?.('ds-bot: the quota model change of %s was not queued: %s', bot?.name ?? 'a Bot', error?.code ?? error?.name ?? 'error')
        }
        if (ended !== null) yield ended
        else if (thrown !== null) throw thrown
        return
      }
      rt.warn?.('ds-bot: %s ran out of quota on %s, retrying the step on %s', bot?.name ?? 'a Bot', attemptRef, nextRef)
      attemptRef = nextRef
      attempt = () => streamReroutedStep(options, splitRef(nextRef), bot)
    }
  }

  ctx.on?.('llm/stream', (options, next) => {
    if (routedSteps.has(options) || options.sessionId === undefined || options.purpose !== undefined || rt.ownRequest?.(options)) return next()
    return (async function* routeOrchestratorStep() {
      reroutedRefusals.delete(options.sessionId)
      await rt.load?.()
      if (!isLocal(`${options.provider}/${options.model}`) && persistent(options.reasoningEffort)) {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'INVALID_REQUEST', message: persistentUnavailable } } }
        return
      }
      const swarmStep = await rt.swarm?.checkStep?.(options)
      if (swarmStep !== undefined) {
        if (swarmStep) yield* next()
        else yield { type: 'finish', reason: { kind: 'error', failure: { code: 'SELECTION', message: 'Worker selection or permissions changed. No fallback was used.' } } }
        return
      }
      if (rt.roomOf?.(options.sessionId) !== undefined) {
        yield* next()
        return
      }
      const bot = rt.botOf?.(rt.selfOf?.(options.sessionId))
      const worker = workerOf(bot, options.sessionId)
      if (worker) {
        // Explicit workers never adopt the parent executor, failover or quota settings.
        const available = persistentWorker(worker)
          ? codexOwner(bot) && rt.isLocalAgentAvailable?.(CODEX_PROVIDER) === true
          : !isLocal(worker.ref) && (await catalog()).some(entry => entry.ref === worker.ref && !entry.needsKey)
        if (!available || `${options.provider}/${options.model}` !== worker.ref
          || (worker.effort !== undefined && worker.effort !== options.reasoningEffort)) {
          yield { type: 'finish', reason: { kind: 'error', failure: { code: 'INVALID_REQUEST', message: `Worker selection ${worker.ref} is unavailable or changed. No fallback was used.` } } }
          return
        }
        yield* next()
        return
      }
      const routedPrimary = bot?.model
      if (isPlanTier(routedPrimary) && !(await catalog()).some(entry => entry.ref === routedPrimary)) {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'INVALID_REQUEST', message: tierUnavailable(routedPrimary) } } }
        return
      }
      let slot = 'model'
      let stepRef = options.provider && options.model ? `${options.provider}/${options.model}` : ''
      let stepStream
      const plannerRef = bot?.appliedModel ?? bot?.model
      const execRef = bot === undefined ? undefined : await desiredExecutorModel(bot)
      if (plannerRef && execRef && execRef !== plannerRef && rt.engineOf?.(stepRef) === rt.engineOf?.(execRef)) {
        const decision = stepRouteDecision(options.messages ?? [], { reviewCadence: rt.config?.orchestratorReviewCadence ?? 12 })
        if (decision.role === 'executor') {
          const execRoute = splitRef(execRef)
          if (execRoute?.provider && execRoute?.model && (options.provider !== execRoute.provider || options.model !== execRoute.model)) {
            slot = 'executorModel'
            stepRef = execRef
            stepStream = () => streamReroutedStep(options, execRoute, bot)
          }
        }
      }
      const quotaRefs = await quotaFallbackRefs(bot, stepRef)
      if (quotaRefs !== undefined) {
        yield* quotaFailoverStep(stepStream ?? (() => next()), options, stepRef, quotaRefs, bot, slot, routedPrimary)
        return
      }
      if (stepStream !== undefined) {
        yield* stepStream()
        return
      }
      const neonRef = ARGON_MODEL.test(stepRef) ? argonFallbackRef(stepRef, usableOf(await catalog())) : undefined
      if (neonRef === undefined) {
        yield* next()
        return
      }
      const neonRoute = splitRef(neonRef)
      let emitted = false
      let fallback = false
      try {
        for await (const chunk of next()) {
          if (chunk?.type === 'finish') {
            if (chunk.reason?.kind === 'error' && !emitted && !options.signal?.aborted) {
              fallback = true
              break
            }
            yield chunk
            return
          }
          if (chunk?.type !== 'usage') emitted = true
          yield chunk
        }
      } catch (error) {
        if (emitted || options.signal?.aborted) throw error
        fallback = true
      }
      if (!fallback) return
      rt.warn?.('ds-bot: %s unavailable at runtime, falling back to %s', stepRef, neonRef)
      yield* streamReroutedStep(options, neonRoute, bot)
    })()
  })

  Object.assign(rt, {
    // Work that starts while the host runs can ask whether the host is still there.
    hostClosing: () => llm() === undefined,
    catalog, cachedCatalog: () => answerable(catalogCache.value), cachedDefault: () => pickDefault(catalogCache.value),
    defaultRef, defaultModel, defaultBotModel, defaultEffort, isUsable, resolveModel, desiredModel, desiredExecutorModel, reasoningOf, resolveEffort, desiredEffort,
    selectSessionModel, selectWorkerModel, applyModel, modelSelectionMatches, selectRoomSession, syncRoomSessions, waitForModel, syncModels, retryModel, reapplyModel, routeRefused, takeReroutedRefusal, dropCatalog, assembleLlm, forgetSessionModel,
    noteFreshModelSession: sessionId => freshModelSessions.add(sessionId),
    conflictingSessionRoute, sanitizeFailedEffort,
    quotaModelChangeAllowed: async (bot, from, to) => !!from && !!to && rt.engineOf?.(from) !== rt.engineOf?.(to)
      && (await quotaFallbackRefs(bot, from))?.includes(to) === true,
  })
}
