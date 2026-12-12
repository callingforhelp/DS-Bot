import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { randomUUID } from 'node:crypto'
import { serviceOf } from './services.js'

export const CHATGPT_PROVIDER = 'openai-chatgpt'
export const CHATGPT_SOL = 'gpt-6.2-sol'
export const CHATGPT_SOL_ULTRAFAST = 'gpt-6.2-sol-dsbot-ultrafast'
export const CHATGPT_SOL_ULTRAFAST_REF = `${CHATGPT_PROVIDER}/${CHATGPT_SOL_ULTRAFAST}`
export const CHATGPT_ASTRA = 'gpt-6.3-astra'
export const CHATGPT_ASTRA_FAST = 'gpt-6.3-astra-dsbot-fast'
export const CHATGPT_ASTRA_FAST_REF = `${CHATGPT_PROVIDER}/${CHATGPT_ASTRA_FAST}`
const KEY_REF = 'OPENAI_CHATGPT_API_KEY'
const unsupported = () => ({ state: 'unsupported' })
const unavailable = () => Object.assign(new Error('The desktop ChatGPT connection did not respond.'), { code: 'bot/refused' })

export function appChatGPTRequest(method, body, ipc = process) {
  if (typeof ipc.send !== 'function') return Promise.reject(unavailable())
  const id = randomUUID()
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { ipc.off('message', receive); reject(unavailable()) }, method === 'chatgpt:sign-in' ? 310_000 : 120_000)
    const receive = message => {
      if (message?.type !== 'ds-bot:chatgpt-response' || message.id !== id) return
      clearTimeout(timeout)
      ipc.off('message', receive)
      if (message.error) reject(Object.assign(new Error('ChatGPT request could not complete. Check the connection status.'), { code: 'bot/refused', state: message.error.state }))
      else resolve(message.result)
    }
    ipc.on('message', receive)
    try { ipc.send({ type: 'ds-bot:chatgpt', id, method, body }, error => { if (error) receive({ type: 'ds-bot:chatgpt-response', id, error: true }) }) }
    catch { receive({ type: 'ds-bot:chatgpt-response', id, error: true }) }
  })
}

export function installRelayAffinity(rt, relayUrl) {
  const auxiliary = new AsyncLocalStorage()
  const forkCacheRoot = sid => {
    const owner = rt.taskOwners?.get(sid)
    const bot = rt.botOf?.(owner?.botId ?? rt.chatOwners?.get(sid))
    const record = owner ? bot?.tasks?.find(t => t.id === owner.taskId && t.sessionId === sid) : bot
    const affinity = record?.cacheAffinity
    return record?.sessionId === sid && affinity?.sessionId === sid ? affinity.root : undefined
  }
  // Proof is deliberately process-local. Restart, eviction, or a missing parent observation costs a cache miss.
  const seen = new Map()
  const pins = new Map()
  const remember = (map, sid, proof) => {
    map.delete(sid)
    if (map.size >= 2048) map.delete(map.keys().next().value)
    map.set(sid, proof)
  }
  rt.pinMeteredFork = from => {
    const proof = seen.get(from)
    if (proof) return child => {
      if (child !== from && seen.get(from) === proof) remember(pins, child, proof)
    }
  }
  rt.ctx.on?.('llm/stream', (options, next) => {
    if (options.purpose === undefined) seen.delete(options.sessionId)
    return next()
  })
  rt.ctx.on?.('llm-pi-ai/cache-key', (request, key, next) => {
    const current = next()
    const sid = request.sessionId
    if (current !== key || !sid || !request.routeScope || request.purpose !== undefined
      || !/^https:\/\/api\.openai\.com\/v1\/?$/.test(request.baseURL)
      || request.provider === CHATGPT_PROVIDER || auxiliary.getStore()) return current
    const root = forkCacheRoot(sid)
    const pin = pins.get(sid)
    if (!root) {
      if (rt.chatOwners?.has(sid) || rt.taskOwners?.has(sid)) remember(seen, sid, { root: sid, key, scope: request.routeScope })
      return current
    }
    if (pin?.root !== root || pin.scope !== request.routeScope) return current
    remember(seen, sid, pin)
    return pin.key
  })
  rt.forkCacheRoot = forkCacheRoot
  rt.withMemoryCacheKey = (sessionId, key, run) => auxiliary.run({ sessionId, key }, run)
  // DSH routing and any authorization/header contributors must always see the child.
  // Only our authenticated loopback relay gets the optional provider-cache hint.
  rt.ctx.on?.('llm-pi-ai/request-headers', (request, _headers, next) => {
    const headers = next()
    if (request.provider !== CHATGPT_PROVIDER || !request.baseURL || request.baseURL !== relayUrl() || !request.sessionId) return headers
    const aux = auxiliary.getStore()
    const key = aux?.sessionId === request.sessionId ? aux.key : request.purpose === undefined ? forkCacheRoot(request.sessionId) : undefined
    if (typeof key !== 'string' || !key) return headers
    if (!/^[\x21-\x7e]{1,64}$/.test(key) && aux?.key !== key) return headers
    const value = /^[\x21-\x7e]{1,64}$/.test(key) ? key : createHash('sha256').update(key).digest('hex')
    const out = new Headers(headers)
    out.set('x-ds-bot-cache-root', value)
    return out
  })
}

export function install(rt, { env = process.env, request = appChatGPTRequest, ipc = process } = {}) {
  const enabled = env.DS_BOT_APP === '1'
  const call = (method, body) => enabled ? request(method, body) : Promise.resolve(unsupported())
  let trustedRelay
  installRelayAffinity(rt, () => trustedRelay)
  let pending = Promise.resolve()
  const section = settings => settings.describe({ redactSecrets: true }).find(item => item.ns === 'llm-pi-ai')
  const synchronize = (status, refreshModels = false) => {
    const work = async () => {
      const settings = serviceOf(rt.ctx, 'settings')
      const credentials = serviceOf(rt.ctx, 'credentials')
      if (!settings || !credentials) throw unavailable()
      const current = section(settings)
      const previous = current?.value?.providers?.[CHATGPT_PROVIDER]
      if (status.state === 'signed-out' && !status.account) {
        if (current?.user?.providers?.[CHATGPT_PROVIDER]) {
          await settings.mutate('llm-pi-ai', [{ op: 'unset', path: ['providers', CHATGPT_PROVIDER] }], current.revision)
          await credentials.unset(KEY_REF)
          rt.dropCatalog()
        }
        return []
      }
      if (!previous && status.state !== 'connected' && !refreshModels) return []
      let models = previous?.models ?? []
      const route = await call('chatgpt:route')
      trustedRelay = /^http:\/\/127\.0\.0\.1:\d+\/v1$/.test(route.baseURL) ? route.baseURL : undefined
      await credentials.set(KEY_REF, route.secret)
      const write = async list => {
        const profile = { displayName: 'ChatGPT (plan)', api: 'openai-responses', baseURL: route.baseURL,
          apiKeyEnv: KEY_REF, models: list,
          ...(previous?.cacheRetention === 'none' ? { cacheRetention: 'none' } : {}),
          compat: { supportsDeveloperRole: true, ...(previous?.compat?.promptCacheKeyMode === 'disabled' ? { promptCacheKeyMode: 'disabled' } : {}) },
        }
        await settings.mutate('llm-pi-ai', [{ op: 'set', path: ['providers', CHATGPT_PROVIDER], value: profile }], section(settings)?.revision)
        rt.dropCatalog()
      }
      if (previous) await write(models)
      if (refreshModels || status.state === 'connected') {
        models = await call('chatgpt:models')
        if (models.length === 0 && previous?.models?.length) {
          const retained = previous.models.filter(model => ![CHATGPT_SOL_ULTRAFAST, CHATGPT_ASTRA_FAST].includes(typeof model === 'string' ? model : model?.id))
          if (retained.length > 0 && retained.length < previous.models.length) await write(retained)
        }
      }
      // Seed the route with bare ids/names so saveProviderModels writes the normalized
      // pi-ai fields (input, contextWindow, reasoningEfforts) without leaving extra keys.
      if (!previous && models.length) {
        await write(models.map(({ id, name }) => ({ id, ...(typeof name === 'string' && name.trim() !== '' ? { name: name.trim() } : {}) })))
      }
      if (models.length) await rt.saveProviderModels({ provider: CHATGPT_PROVIDER, models })
      return models
    }
    const result = pending.then(work)
    pending = result.catch(() => {})
    return result
  }
  const chatgpt = () => call('chatgpt:status')
  const chatgptSignIn = async body => {
    const status = await call('chatgpt:sign-in', { consent: body?.consent === true })
    if (enabled) await synchronize(status)
    return status
  }
  const chatgptModels = async () => {
    if (!enabled) return unsupported()
    return synchronize(await chatgpt(), true)
  }
  Object.assign(rt, { chatgpt, chatgptSignIn, chatgptModels,
    chatgptCancel: () => call('chatgpt:cancel'),
    chatgptSignOut: async () => {
      const status = await call('chatgpt:sign-out')
      if (enabled) await synchronize(status)
      return status
    },
  })
  if (enabled) rt.ctx.effect(() => {
    const changed = message => {
      if (message?.type === 'chatgpt:changed') rt.chatgptStatus = message.status
    }
    ipc.on('message', changed)
    void chatgpt().then(status => synchronize(status)).catch(() => rt.warn?.('ds-bot: ChatGPT route could not be refreshed.'))
    return () => ipc.off('message', changed)
  }, 'ds-bot: ChatGPT connection')
}
