import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { quotaExhausted } from '../src/host/models.js'
import { CHATGPT_SOL_ULTRAFAST, CHATGPT_SOL_ULTRAFAST_REF } from '../src/host/chatgpt.js'
import { fakeContext } from './fake-ctx.js'

const NEON = 'studio-pool/gemini-4-neon'
const LIFTGATE = 'liftgate/gemini-pro-orchestrator-neon'
// Models a Bot may already be on; none of them is in the shared failover list.
const DEEPSEEK = 'gmi/deepseek-ai/deepseek-v4.1-flash-1017'
const HYDROGEN = 'studio-pool/gemini-4-hydrogen'
const HYDROGEN_HIGH = 'liftgate/gemini-4-hydrogen-high'

const CATALOG = {
  'studio-pool': [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }, { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' }],
  liftgate: [{ id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' }, { id: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)' }],
  gmi: [{ id: 'deepseek-ai/deepseek-v4.1-flash-1017', name: 'DeepSeek-V4.1-Flash-1017' }],
  deepseek: [{ id: 'v4', name: 'DeepSeek V4' }],
}

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  whaleStored: true,
  bots: {
    m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Lead', model: NEON, appliedModel: NEON, instructions: '', createdAt: 1 },
    p1: { id: 'p1', sessionId: 'p1', name: 'Planner', role: 'Planning', model: NEON, appliedModel: NEON, instructions: '', createdAt: 2 },
    c1: { id: 'c1', sessionId: 'c1', name: 'Coder', role: 'Coding', model: DEEPSEEK, appliedModel: DEEPSEEK, instructions: '', createdAt: 3 },
  },
  rooms: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

function start({ team = TEAM, providers = CATALOG, stream } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-quota-failover-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  const calls = []
  const ctx = fakeContext()
  Object.assign(ctx, {
    llm: {
      listProviders: () => Object.keys(providers).map(id => ({ id, name: id })),
      listModels: async provider => providers[provider] ?? [],
      resolveModelInfo: async () => ({}),
      stream(options) {
        const chain = ctx.listeners.get('llm/stream') ?? []
        const run = index => (index < chain.length ? chain[index](options, () => run(index + 1)) : (async function* () {
          calls.push({ provider: options.provider, model: options.model })
          yield* (stream ?? defaultStream)(options)
        })())
        return run(0)
      },
    },
    workspaceRegistry: {
      get: () => undefined,
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'w1', path }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: 's1' }),
      resolveAgent: async sessionId => ({ agent: { id: sessionId, session: { id: sessionId, seq: 1 }, ctx: { tools: { register: () => () => {} } }, status: 'idle', runMaintenance: async fn => fn(AbortSignal.timeout(60_000)), followup: () => {}, steer: () => {} } }),
      selectModel: async () => {},
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const rt = createRuntime(ctx, { home })
  const tool = (name, args, sessionId) => rt.teamTools.find(d => d.name === name).execute(args, { agent: { id: sessionId } })
  const state = () => JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  const bot = id => rt.botOf(id)
  const collect = async (options) => {
    const chunks = []
    for await (const chunk of ctx.llm.stream(options)) chunks.push(chunk)
    return chunks
  }
  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return { ctx, rt, calls, tool, state, bot, collect, stop }
}

async function* defaultStream(options) {
  yield { type: 'text-delta', index: 0, text: `ok:${options.model}` }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

const step = (sessionId, ref, messages = [{ role: 'user', content: [{ type: 'text', text: 'Go' }] }]) => {
  const at = ref.indexOf('/')
  return { sessionId, provider: ref.slice(0, at), model: ref.slice(at + 1), messages }
}
// A model id can contain a slash, so a ref splits at its first one.
const route = ref => {
  const at = ref.indexOf('/')
  return { provider: ref.slice(0, at), model: ref.slice(at + 1) }
}
const finishError = failure => (async function* () {
  yield { type: 'finish', reason: { kind: 'error', failure } }
})
const throwError = error => ({
  [Symbol.asyncIterator]() {
    return { next: async () => { throw error } }
  },
})

test('quotaExhausted reads quota, rate-limit and usage-limit failures, and nothing else', () => {
  assert.equal(quotaExhausted({ code: 'QUOTA', message: 'no' }), true)
  assert.equal(quotaExhausted({ code: 'ACCOUNT_QUOTA' }), true)
  assert.equal(quotaExhausted({ code: 'RATE_LIMIT' }), true)
  assert.equal(quotaExhausted({ code: '429' }), true)
  assert.equal(quotaExhausted({ status: 429 }), true)
  assert.equal(quotaExhausted({ status: 402 }), true)
  assert.equal(quotaExhausted({ message: 'PI_AI_ERROR: You\'ve reached your usage limit for this model' }), true)
  assert.equal(quotaExhausted({ message: 'insufficient_quota' }), true)
  assert.equal(quotaExhausted({ message: 'RESOURCE_EXHAUSTED: rate limit exceeded' }), true)
  assert.equal(quotaExhausted({ message: 'Too many requests' }), true)

  assert.equal(quotaExhausted(undefined), false)
  // A structured failure that names its own kind is not overridden by its wording.
  assert.equal(quotaExhausted({ code: 'INVALID_REQUEST', status: 400, message: 'The response schema property "quota" is invalid' }), false)
  assert.equal(quotaExhausted({ code: 'INVALID_REQUEST', status: 400, message: 'Unsupported field: rate_limit' }), false)
  assert.equal(quotaExhausted({ status: 400, message: 'quota is not a number' }), false)
  // Account-level wording still counts wherever the provider puts it.
  assert.equal(quotaExhausted({ code: 'PI_AI_ERROR', status: 400, message: "You've reached your usage limit for this model" }), true)
  assert.equal(quotaExhausted({ code: 'AUTH', message: 'invalid key' }), false)
  assert.equal(quotaExhausted({ code: 'INVALID_REQUEST', status: 400 }), false)
  assert.equal(quotaExhausted({ code: 'CONTENT_POLICY' }), false)
  assert.equal(quotaExhausted({ code: 'ABORTED' }), false)
  assert.equal(quotaExhausted({ code: 'SERVER', status: 500 }), false)
  assert.equal(quotaExhausted({ code: 'TRANSPORT', message: 'socket hang up' }), false)
})

test('a local CLI quota failure cannot reroute its active step to a native model', async (t) => {
  const local = 'local-acp-agent-synthetic/default'
  const team = structuredClone(TEAM)
  team.bots.p1.model = local
  team.bots.p1.appliedModel = local
  const host = start({ team, stream: options => options.provider === 'local-acp-agent-synthetic'
    ? finishError({ code: 'LOCAL_AGENT_QUOTA', message: 'quota exhausted' })(options) : defaultStream(options) })
  t.after(host.stop)
  await host.rt.load()
  assert.equal(host.rt.isLocalAgentRef(local), true)
  const changes = []
  host.rt.scheduleQuotaModelChange = async (id, from, to, sessionId) => { changes.push({ id, from, to, sessionId }) }
  const chunks = await host.collect(step('p1', local))
  assert.deepEqual(host.calls, [route(local)], 'a live external turn must not run on a native model')
  assert.deepEqual(changes, [{ id: 'p1', from: local, to: NEON, sessionId: 'p1' }], 'request a safe-boundary change instead')
  assert.equal(chunks.at(-1).reason.failure.code, 'LOCAL_AGENT_QUOTA')
  assert.equal(host.bot('p1').model, local)
  assert.equal(host.bot('p1').appliedModel, local)
  assert.equal(host.state().bots.p1.model, local)
})

test('the real quota scheduling hook saves the selection and applies it only after the original physical turn is idle', async (t) => {
  const local = 'local-acp-agent-synthetic/default'
  const team = structuredClone(TEAM)
  team.bots.p1.model = local
  team.bots.p1.appliedModel = local
  const host = start({ team, stream: options => options.provider === 'local-acp-agent-synthetic'
    ? finishError({ code: 'LOCAL_AGENT_QUOTA', message: 'quota exhausted' })(options) : defaultStream(options) })
  t.after(host.stop)
  await host.rt.load()
  const resolve = host.ctx.sessionController.resolveAgent
  const original = (await resolve('p1')).agent
  original.status = 'running'
  original.model = { current: () => route(local) }
  host.ctx.sessionController.resolveAgent = async id => id === 'p1' ? { agent: original } : resolve(id)
  const chunks = await host.collect(step('p1', local))
  assert.equal(chunks.at(-1).reason.failure.code, 'LOCAL_AGENT_QUOTA')
  assert.deepEqual(host.calls, [route(local)])
  assert.equal(host.state().bots.p1.model, local)
  assert.deepEqual(host.state().bots.p1.pendingModelChange.quota, { from: local, sessionId: 'p1' })
  assert.equal(host.state().bots.p1.pendingModelChange.patch.model, NEON)
  assert.equal(host.state().bots.p1.pendingModelChange.status, 'waiting')
  // No duplicate, unauthorized target, stale source, or other Bot selection can
  // replace the existing durable request.
  assert.equal(await host.rt.scheduleQuotaModelChange('p1', local, LIFTGATE, 'p1'), false)
  assert.equal(await host.rt.scheduleQuotaModelChange('c1', local, NEON, 'p1'), false)
  original.status = 'idle'
  host.rt.state.questions.p1 = { id: 'synthetic-card', callId: 'synthetic-call' }
  await new Promise(resolve => setTimeout(resolve, 1100))
  assert.equal(host.state().bots.p1.model, local)
  delete host.rt.state.questions.p1
  const deadline = Date.now() + 5000
  while (host.state().bots.p1.pendingModelChange !== undefined && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(host.state().bots.p1.pendingModelChange, undefined)
  assert.equal(host.state().bots.p1.model, NEON)
  assert.equal(host.state().bots.p1.appliedModel, NEON)
  assert.deepEqual(host.calls, [route(local)], 'the failed external prompt is not automatically replayed')
})

for (const outcome of ['restored', 'superseded', 'stale-source']) {
  test(`a persisted automatic selection is ${outcome} at the safe boundary`, async t => {
    const local = 'local-acp-agent-synthetic/default'
    const team = structuredClone(TEAM)
    Object.assign(team.bots.p1, { model: local, appliedModel: local, pendingModelChange: {
      patch: { model: NEON, changeEngine: true }, quota: { from: local, sessionId: 'p1' }, status: 'waiting', requestedAt: 1,
    } })
    const host = start({ team })
    t.after(host.stop)
    await host.rt.load()
    const resolve = host.ctx.sessionController.resolveAgent
    const original = (await resolve('p1')).agent
    original.status = 'running'
    original.model = { current: () => route(outcome === 'stale-source' ? LIFTGATE : local) }
    host.ctx.sessionController.resolveAgent = async id => id === 'p1' ? { agent: original } : resolve(id)
    if (outcome === 'superseded') {
      await host.rt.updateBot('p1', { model: HYDROGEN, changeEngine: true })
      assert.equal(host.state().bots.p1.pendingModelChange.patch.model, HYDROGEN)
      assert.equal(host.state().bots.p1.pendingModelChange.quota, undefined)
      assert.equal(await host.rt.scheduleQuotaModelChange('p1', local, NEON, 'p1'), false)
    }
    original.status = 'idle'
    const deadline = Date.now() + 5000
    while (host.state().bots.p1.pendingModelChange?.status === 'waiting' && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25))
    while (host.state().bots.p1.pendingModelChange?.status === 'applying' && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25))
    const stored = host.state().bots.p1
    if (outcome === 'stale-source') {
      assert.equal(stored.model, local)
      assert.equal(stored.pendingModelChange.status, 'failed')
    } else {
      assert.equal(stored.model, outcome === 'restored' ? NEON : HYDROGEN)
      assert.equal(stored.pendingModelChange, undefined)
    }
    assert.deepEqual(host.calls, [], 'restoring a selection never restarts an old failed prompt')
  })
}

test('a native quota retry cannot override a newer pending user model change', async (t) => {
  const host = start({ stream: options => options.provider === 'studio-pool'
    ? finishError({ code: 'QUOTA', message: 'quota exhausted' })(options) : defaultStream(options) })
  t.after(host.stop)
  await host.rt.load()
  const pending = { patch: { model: HYDROGEN }, status: 'waiting', requestedAt: 1 }
  host.bot('p1').pendingModelChange = pending
  const chunks = await host.collect(step('p1', NEON))
  assert.equal(chunks.at(-1).reason.kind, 'stop')
  assert.deepEqual(host.calls, [route(NEON), route(LIFTGATE)])
  assert.equal(host.bot('p1').model, NEON)
  assert.equal(host.bot('p1').pendingModelChange, pending)
})

test('an ACP step cannot take the native executor of stale Bot route metadata', async (t) => {
  const local = 'local-acp-agent-synthetic/default'
  const team = structuredClone(TEAM)
  team.bots.p1.model = NEON
  team.bots.p1.appliedModel = NEON
  team.bots.p1.executorModel = LIFTGATE
  const host = start({ team })
  t.after(host.stop)
  await host.rt.load()
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'Go' }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'call-1', name: 'bash', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'call-1', content: [{ type: 'text', text: 'synthetic result' }] },
  ]
  const chunks = await host.collect(step('p1', local, messages))
  assert.equal(chunks.at(-1).reason.kind, 'stop')
  assert.deepEqual(host.calls, [route(local)])
})

test('Planner fails over from studio-pool to liftgate and keeps the working model', async (t) => {
  for (const failure of [
    { code: 'QUOTA', message: 'quota exhausted' },
    { status: 429, message: 'Too many requests' },
    { message: 'PI_AI_ERROR: You\'ve reached your usage limit for this model' },
  ]) await t.test(`${failure.code ?? failure.status ?? 'usage-limit'}`, async (t) => {
    const { rt, calls, tool, collect, state, bot, stop } = start({
      ...TEAM,
      stream: (options) => (options.provider === 'studio-pool' ? finishError(failure)(options) : defaultStream(options)),
    })
    t.after(stop)
    await tool('list_bots', {}, 'm1')
    const warn = t.mock.method(rt, 'warn')

    const chunks = await collect(step('p1', NEON))
    assert.deepEqual(calls, [
      { provider: 'studio-pool', model: 'gemini-4-neon' },
      { provider: 'liftgate', model: 'gemini-pro-orchestrator-neon' },
    ])
    assert.equal(chunks.at(-1).type, 'finish')
    assert.equal(chunks.at(-1).reason.kind, 'stop')
    assert.equal(bot('p1').model, LIFTGATE)
    assert.equal(state().bots.p1.model, LIFTGATE)
    assert.match(String(warn.mock.calls[0]?.arguments[0] ?? ''), /quota/)
    assert.match(String(JSON.stringify(warn.mock.calls[0]?.arguments)), /Planner/)
  })

  await t.test('a thrown quota error before any output also fails over', async (t) => {
    const { calls, tool, collect, bot, stop } = start({
      ...TEAM,
      stream: (options) => (options.provider === 'studio-pool'
        ? throwError(Object.assign(new Error('quota exceeded'), { code: 'QUOTA' }))
        : defaultStream(options)),
    })
    t.after(stop)
    await tool('list_bots', {}, 'm1')
    await collect(step('p1', NEON))
    assert.deepEqual(calls, [
      { provider: 'studio-pool', model: 'gemini-4-neon' },
      { provider: 'liftgate', model: 'gemini-pro-orchestrator-neon' },
    ])
    assert.equal(bot('p1').model, LIFTGATE)
  })
})

test('Planner fails over back from liftgate to studio-pool', async (t) => {
  const { calls, tool, collect, state, bot, stop } = start({
    team: {
      ...TEAM,
      bots: {
        ...TEAM.bots,
        p1: { ...TEAM.bots.p1, model: LIFTGATE, appliedModel: LIFTGATE },
      },
    },
    stream: (options) => (options.provider === 'liftgate'
      ? finishError({ message: 'insufficient_quota' })(options)
      : defaultStream(options)),
  })
  t.after(stop)
  await tool('list_bots', {}, 'm1')

  await collect(step('p1', LIFTGATE))
  assert.deepEqual(calls, [
    { provider: 'liftgate', model: 'gemini-pro-orchestrator-neon' },
    { provider: 'studio-pool', model: 'gemini-4-neon' },
  ])
  assert.equal(bot('p1').model, NEON)
  assert.equal(state().bots.p1.model, NEON)
})

test('Coder fails over from any model it is on to the shared route list', async (t) => {
  for (const from of [DEEPSEEK, HYDROGEN, HYDROGEN_HIGH]) await t.test(`from ${from}`, async (t) => {
    const { calls, tool, collect, state, bot, stop } = start({
      team: {
        ...TEAM,
        bots: {
          ...TEAM.bots,
          c1: { ...TEAM.bots.c1, model: from, appliedModel: from },
        },
      },
      stream: (options) => (options.provider === route(from).provider && options.model === route(from).model
        ? finishError({ code: 'ACCOUNT_QUOTA', message: 'account quota used up' })(options)
        : defaultStream(options)),
    })
    t.after(stop)
    await tool('list_bots', {}, 'm1')

    // None of these models is in the failover list, so the step starts at its first entry.
    const chunks = await collect(step('c1', from))
    assert.deepEqual(calls, [route(from), route(NEON)])
    assert.equal(chunks.at(-1).reason.kind, 'stop')
    assert.equal(bot('c1').model, NEON)
    assert.equal(state().bots.c1.model, NEON)
  })
})

test('Coder flips between the shared routes in both directions', async (t) => {
  for (const [from, to] of [
    [NEON, LIFTGATE],
    [LIFTGATE, NEON],
  ]) await t.test(`${from} -> ${to}`, async (t) => {
    const { calls, tool, collect, state, bot, stop } = start({
      team: {
        ...TEAM,
        bots: {
          ...TEAM.bots,
          c1: { ...TEAM.bots.c1, model: from, appliedModel: from },
        },
      },
      stream: (options) => (options.provider === route(from).provider && options.model === route(from).model
        ? finishError({ code: 'QUOTA', message: 'quota exhausted' })(options)
        : defaultStream(options)),
    })
    t.after(stop)
    await tool('list_bots', {}, 'm1')

    await collect(step('c1', from))
    assert.deepEqual(calls, [route(from), route(to)])
    assert.equal(bot('c1').model, to)
    assert.equal(state().bots.c1.model, to)
  })
})

test('Planner keeps the selected ChatGPT Ultrafast route on quota exhaustion or catalog removal', async t => {
  const models = [{ id: 'gpt-6.2-sol' }, { id: CHATGPT_SOL_ULTRAFAST }]
  const { rt, calls, collect, bot, stop } = start({
    team: { ...TEAM, bots: {
      ...TEAM.bots,
      p1: { ...TEAM.bots.p1, model: CHATGPT_SOL_ULTRAFAST_REF, appliedModel: CHATGPT_SOL_ULTRAFAST_REF },
    } },
    providers: { ...CATALOG, 'openai-chatgpt': models },
    stream: options => (options.model === CHATGPT_SOL_ULTRAFAST
      ? finishError({ code: 'QUOTA', message: 'quota exhausted' })(options)
      : defaultStream(options)),
  })
  t.after(stop)
  const overQuota = await collect(step('p1', CHATGPT_SOL_ULTRAFAST_REF))
  assert.deepEqual(calls, [route(CHATGPT_SOL_ULTRAFAST_REF)])
  assert.equal(overQuota.at(-1).reason.failure.code, 'QUOTA')
  assert.equal(bot('p1').model, CHATGPT_SOL_ULTRAFAST_REF)

  models.pop()
  await rt.catalog({ fresh: true })
  const withdrawn = await collect(step('p1', NEON))
  assert.match(withdrawn.at(-1).reason.failure.message, /Ultrafast.*unavailable/i)
  assert.deepEqual(calls, [route(CHATGPT_SOL_ULTRAFAST_REF)])
  assert.equal(bot('p1').model, CHATGPT_SOL_ULTRAFAST_REF)
})

test('a model outside the list starts at the first route that is served', async (t) => {
  const { calls, tool, collect, bot, stop } = start({
    providers: {
      gmi: [{ id: 'deepseek-ai/deepseek-v4.1-flash-1017' }],
      liftgate: [{ id: 'gemini-pro-orchestrator-neon' }],
    },
    stream: (options) => (options.provider === 'gmi'
      ? finishError({ code: 'QUOTA', message: 'quota exhausted' })(options)
      : defaultStream(options)),
  })
  t.after(stop)
  await tool('list_bots', {}, 'm1')

  // studio-pool/gemini-4-neon is not served, so the first entry is skipped for the second.
  await collect(step('c1', DEEPSEEK))
  assert.deepEqual(calls, [route(DEEPSEEK), route(LIFTGATE)])
  assert.equal(bot('c1').model, LIFTGATE)
})

test('every route out of quota is tried once, keeps the model, and surfaces the last failure', async (t) => {
  const { calls, tool, collect, state, bot, stop } = start({
    ...TEAM,
    stream: finishError({ code: 'QUOTA', message: 'quota exhausted' }),
  })
  t.after(stop)
  await tool('list_bots', {}, 'm1')

  const chunks = await collect(step('c1', DEEPSEEK))
  assert.deepEqual(calls, [route(DEEPSEEK), route(NEON), route(LIFTGATE)])
  assert.equal(chunks.at(-1).reason.kind, 'error')
  assert.equal(chunks.at(-1).reason.failure.code, 'QUOTA')
  assert.equal(bot('c1').model, DEEPSEEK)
  assert.equal(state().bots.c1.model, DEEPSEEK)
})

test('the switched model is what the next turn starts on', async (t) => {
  let quotaLeft = true
  const { calls, tool, collect, bot, stop } = start({
    ...TEAM,
    stream: (options) => (options.provider === 'studio-pool' && quotaLeft
      ? finishError({ code: 'QUOTA', message: 'quota exhausted' })(options)
      : defaultStream(options)),
  })
  t.after(stop)
  await tool('list_bots', {}, 'm1')

  await collect(step('p1', NEON))
  assert.equal(bot('p1').model, LIFTGATE)

  calls.length = 0
  quotaLeft = false
  await collect(step('p1', bot('p1').model))
  assert.deepEqual(calls, [{ provider: 'liftgate', model: 'gemini-pro-orchestrator-neon' }])
  assert.equal(calls.length, 1)
})

test('a Bot outside the pair keeps its model when its quota runs out', async (t) => {
  const { calls, tool, collect, state, bot, stop } = start({
    ...TEAM,
    stream: finishError({ code: 'QUOTA', message: 'quota exhausted' }),
  })
  t.after(stop)
  await tool('list_bots', {}, 'm1')

  const chunks = await collect(step('m1', NEON))
  assert.deepEqual(calls, [{ provider: 'studio-pool', model: 'gemini-4-neon' }])
  assert.equal(chunks.at(-1).reason.kind, 'error')
  assert.equal(bot('m1').model, NEON)
  assert.equal(state().bots.m1.model, NEON)
})

test('a failure that is not about quota does not fail over', async (t) => {
  for (const failure of [
    { code: 'INVALID_REQUEST', status: 400, message: 'bad request' },
    { code: 'INVALID_REQUEST', status: 400, message: 'Unsupported field: rate_limit' },
    { code: 'AUTH', status: 401, message: 'invalid key' },
    { code: 'CONTENT_POLICY', message: 'refused' },
    { code: 'SERVER', status: 500, message: 'upstream failed' },
  ]) await t.test(failure.code, async (t) => {
    const { rt, calls, tool, collect, bot, stop } = start({
      ...TEAM,
      stream: finishError(failure),
    })
    t.after(stop)
    await tool('list_bots', {}, 'm1')
    const warn = t.mock.method(rt, 'warn')

    const chunks = await collect(step('p1', NEON))
    assert.deepEqual(calls, [{ provider: 'studio-pool', model: 'gemini-4-neon' }], failure.code)
    assert.equal(chunks.at(-1).reason.kind, 'error')
    assert.equal(bot('p1').model, NEON)
    assert.equal(warn.mock.calls.filter(call => /quota/.test(String(call.arguments[0]))).length, 0)
  })
})

test('both routes out of quota retry once, keep the model, and surface the error', async (t) => {
  const { calls, tool, collect, state, bot, stop } = start({
    ...TEAM,
    stream: finishError({ code: 'QUOTA', message: 'quota exhausted' }),
  })
  t.after(stop)
  await tool('list_bots', {}, 'm1')

  const chunks = await collect(step('p1', NEON))
  assert.deepEqual(calls, [
    { provider: 'studio-pool', model: 'gemini-4-neon' },
    { provider: 'liftgate', model: 'gemini-pro-orchestrator-neon' },
  ])
  assert.equal(chunks.at(-1).reason.kind, 'error')
  assert.equal(chunks.at(-1).reason.failure.code, 'QUOTA')
  assert.equal(bot('p1').model, NEON)
  assert.equal(state().bots.p1.model, NEON)
})

test('both routes out of quota with a thrown peer error retries once and keeps the model', async (t) => {
  const { calls, tool, collect, bot, stop } = start({
    ...TEAM,
    stream: (options) => throwError(Object.assign(new Error(`${options.model} quota exceeded`), { code: 'QUOTA' })),
  })
  t.after(stop)
  await tool('list_bots', {}, 'm1')

  await assert.rejects(collect(step('p1', NEON)), /quota exceeded/)
  assert.deepEqual(calls, [
    { provider: 'studio-pool', model: 'gemini-4-neon' },
    { provider: 'liftgate', model: 'gemini-pro-orchestrator-neon' },
  ])
  assert.equal(bot('p1').model, NEON)
})

test('an answer already started is not retried after a quota failure', async (t) => {
  const { calls, tool, collect, bot, stop } = start({
    ...TEAM,
    stream: async function* () {
      yield { type: 'text-delta', index: 0, text: 'partial answer' }
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA', message: 'quota exhausted' } } }
    },
  })
  t.after(stop)
  await tool('list_bots', {}, 'm1')

  const chunks = await collect(step('p1', NEON))
  assert.deepEqual(calls, [{ provider: 'studio-pool', model: 'gemini-4-neon' }])
  assert.deepEqual(chunks.map(chunk => chunk.type), ['text-delta', 'finish'])
  assert.equal(chunks[0].text, 'partial answer')
  assert.equal(chunks.at(-1).reason.kind, 'error')
  assert.equal(bot('p1').model, NEON)
})

test('an answer already started is not retried after a thrown quota error', async (t) => {
  const { calls, tool, collect, bot, stop } = start({
    ...TEAM,
    stream: async function* () {
      yield { type: 'text-delta', index: 0, text: 'partial answer' }
      throw Object.assign(new Error('quota exceeded'), { code: 'QUOTA' })
    },
  })
  t.after(stop)
  await tool('list_bots', {}, 'm1')

  await assert.rejects(collect(step('p1', NEON)), /quota exceeded/)
  assert.deepEqual(calls, [{ provider: 'studio-pool', model: 'gemini-4-neon' }])
  assert.equal(bot('p1').model, NEON)
})

test('a peer that is not served is not tried', async (t) => {
  const { rt, calls, tool, collect, bot, stop } = start({
    ...TEAM,
    providers: { 'studio-pool': [{ id: 'gemini-4-neon' }], deepseek: [{ id: 'v4' }] },
    stream: finishError({ code: 'QUOTA', message: 'quota exhausted' }),
  })
  t.after(stop)
  await tool('list_bots', {}, 'm1')
  const warn = t.mock.method(rt, 'warn')

  const chunks = await collect(step('p1', NEON))
  assert.deepEqual(calls, [{ provider: 'studio-pool', model: 'gemini-4-neon' }])
  assert.equal(chunks.at(-1).reason.kind, 'error')
  assert.equal(bot('p1').model, NEON)
  assert.equal(warn.mock.calls.length, 0)
})

test('a peer whose provider needs a key is not tried', async (t) => {
  const { rt, calls, tool, collect, bot, stop } = start({
    ...TEAM,
    stream: finishError({ code: 'QUOTA', message: 'quota exhausted' }),
  })
  t.after(stop)
  rt.missingKeys = async () => new Set(['liftgate'])
  rt.dropCatalog()
  await tool('list_bots', {}, 'm1')

  const chunks = await collect(step('p1', NEON))
  assert.deepEqual(calls, [{ provider: 'studio-pool', model: 'gemini-4-neon' }])
  assert.equal(chunks.at(-1).reason.kind, 'error')
  assert.equal(bot('p1').model, NEON)
})

test('the Argon fallback still takes the step before the quota pair is considered', async (t) => {
  const { calls, tool, collect, bot, stop } = start({
    team: {
      ...TEAM,
      bots: {
        ...TEAM.bots,
        p1: { ...TEAM.bots.p1, model: 'liftgate/gemini-pro-orchestrator-g1-pro', appliedModel: 'liftgate/gemini-pro-orchestrator-g1-pro' },
      },
    },
    providers: {
      ...CATALOG,
      liftgate: [{ id: 'gemini-pro-orchestrator-g1-pro' }, { id: 'gemini-pro-orchestrator-neon' }],
    },
    stream: (options) => (options.model === 'gemini-pro-orchestrator-g1-pro'
      ? finishError({ code: 'QUOTA', message: 'Argon quota exhausted' })(options)
      : defaultStream(options)),
  })
  t.after(stop)
  await tool('list_bots', {}, 'm1')

  await collect(step('p1', 'liftgate/gemini-pro-orchestrator-g1-pro'))
  assert.deepEqual(calls, [
    { provider: 'liftgate', model: 'gemini-pro-orchestrator-g1-pro' },
    { provider: 'liftgate', model: 'gemini-pro-orchestrator-neon' },
  ])
  // The Argon fallback reroutes the step only; the Bot's own model stays as it was.
  assert.equal(bot('p1').model, 'liftgate/gemini-pro-orchestrator-g1-pro')
})

test('a peer that fails without answering does not become the saved model', async (t) => {
  for (const [label, failure] of [
    ['an auth error', { code: 'AUTH', status: 401, message: 'invalid key' }],
    ['a request error', { code: 'INVALID_REQUEST', status: 400, message: 'bad request' }],
  ]) await t.test(label, async (t) => {
    const { calls, tool, collect, state, bot, stop } = start({
      ...TEAM,
      stream: (options) => (options.provider === 'studio-pool'
        ? finishError({ code: 'QUOTA', message: 'quota exhausted' })(options)
        : finishError(failure)(options)),
    })
    t.after(stop)
    await tool('list_bots', {}, 'm1')

    const chunks = await collect(step('p1', NEON))
    assert.deepEqual(calls, [
      { provider: 'studio-pool', model: 'gemini-4-neon' },
      { provider: 'liftgate', model: 'gemini-pro-orchestrator-neon' },
    ])
    assert.equal(chunks.at(-1).reason.kind, 'error')
    assert.equal(bot('p1').model, NEON)
    assert.equal(state().bots.p1.model, NEON)
  })

  await t.test('an aborted finish', async (t) => {
    const { calls, tool, collect, state, bot, stop } = start({
      ...TEAM,
      stream: (options) => (options.provider === 'studio-pool'
        ? finishError({ code: 'QUOTA', message: 'quota exhausted' })(options)
        : (async function* () {
            yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'aborted' } } }
          })()),
    })
    t.after(stop)
    await tool('list_bots', {}, 'm1')

    const chunks = await collect(step('p1', NEON))
    assert.deepEqual(calls, [
      { provider: 'studio-pool', model: 'gemini-4-neon' },
      { provider: 'liftgate', model: 'gemini-pro-orchestrator-neon' },
    ])
    assert.equal(chunks.at(-1).reason.kind, 'aborted')
    assert.equal(bot('p1').model, NEON)
    assert.equal(state().bots.p1.model, NEON)
  })
})

test('an executor route that runs out of quota falls back to the paired route', async (t) => {
  const { calls, tool, collect, bot, stop } = start({
    team: {
      ...TEAM,
      bots: {
        ...TEAM.bots,
        p1: { ...TEAM.bots.p1, model: NEON, appliedModel: NEON, executorModel: LIFTGATE },
      },
    },
    stream: (options) => (options.provider === 'liftgate'
      ? finishError({ code: 'QUOTA', message: 'quota exhausted' })(options)
      : defaultStream(options)),
  })
  t.after(stop)
  await tool('list_bots', {}, 'm1')

  const continuation = [
    { role: 'user', content: [{ type: 'text', text: 'Edit the file' }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'edit', name: 'edit', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'edit', isError: false, content: [{ type: 'text', text: 'result' }] },
  ]
  const chunks = await collect({ sessionId: 'p1', provider: 'studio-pool', model: 'gemini-4-neon', messages: continuation })

  // The executor step ran on Liftgate, ran out of quota, and the paired Studio Pool route
  // answered instead of the turn ending in an error.
  assert.deepEqual(calls, [
    { provider: 'liftgate', model: 'gemini-pro-orchestrator-neon' },
    { provider: 'studio-pool', model: 'gemini-4-neon' },
  ])
  assert.equal(chunks.at(-1).type, 'finish')
  assert.equal(chunks.at(-1).reason.kind, 'stop')
  assert.equal(bot('p1').model, NEON)
})

test('a non-quota failure that mentions quota in its wording does not fail over', async (t) => {
  const { calls, tool, collect, bot, stop } = start({
    ...TEAM,
    stream: finishError({ code: 'INVALID_REQUEST', status: 400, message: 'The response schema property "quota" is invalid' }),
  })
  t.after(stop)
  await tool('list_bots', {}, 'm1')

  const chunks = await collect(step('p1', NEON))
  assert.deepEqual(calls, [{ provider: 'studio-pool', model: 'gemini-4-neon' }])
  assert.equal(chunks.at(-1).reason.kind, 'error')
  assert.equal(bot('p1').model, NEON)
})

test('a model chosen while the peer answers is not overwritten by the failover', async (t) => {
  let live
  const { rt, calls, tool, collect, state, bot, stop } = start({
    ...TEAM,
    stream: (options) => {
      if (options.provider === 'studio-pool') return finishError({ code: 'QUOTA', message: 'quota exhausted' })(options)
      return (async function* () {
        yield { type: 'text-delta', index: 0, text: 'ok' }
        // The user picks another model in the Bot's settings while this answer streams.
        await live.updateBot('p1', { model: 'deepseek/v4' })
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  })
  live = rt
  t.after(stop)
  await tool('list_bots', {}, 'm1')

  const chunks = await collect(step('p1', NEON))
  assert.deepEqual(calls, [
    { provider: 'studio-pool', model: 'gemini-4-neon' },
    { provider: 'liftgate', model: 'gemini-pro-orchestrator-neon' },
  ])
  assert.equal(chunks.at(-1).reason.kind, 'stop')
  assert.equal(bot('p1').model, 'deepseek/v4')
  assert.equal(state().bots.p1.model, 'deepseek/v4')
})

test('a peer that answers with tool calls is adopted, so the next step skips the exhausted route', async (t) => {
  const { calls, tool, collect, bot, stop } = start({
    ...TEAM,
    stream: (options) => (options.provider === 'studio-pool'
      ? finishError({ code: 'QUOTA', message: 'quota exhausted' })(options)
      : (async function* () {
          yield { type: 'text-delta', index: 0, text: 'calling a tool' }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
        })()),
  })
  t.after(stop)
  await tool('list_bots', {}, 'm1')

  const first = await collect(step('p1', NEON))
  assert.equal(first.at(-1).reason.kind, 'tool-calls')
  assert.equal(bot('p1').model, LIFTGATE)

  calls.length = 0
  await collect(step('p1', bot('p1').model))
  assert.deepEqual(calls, [{ provider: 'liftgate', model: 'gemini-pro-orchestrator-neon' }])
})

test('an executor route that runs out of quota moves the executor, not the primary', async (t) => {
  const { calls, tool, collect, bot, stop } = start({
    team: {
      ...TEAM,
      bots: {
        ...TEAM.bots,
        p1: { ...TEAM.bots.p1, model: 'deepseek/v4', appliedModel: 'deepseek/v4', executorModel: LIFTGATE },
      },
    },
    stream: (options) => (options.provider === 'liftgate'
      ? finishError({ code: 'QUOTA', message: 'quota exhausted' })(options)
      : defaultStream(options)),
  })
  t.after(stop)
  await tool('list_bots', {}, 'm1')

  const continuation = [
    { role: 'user', content: [{ type: 'text', text: 'Edit the file' }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'edit', name: 'edit', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'edit', isError: false, content: [{ type: 'text', text: 'result' }] },
  ]
  const chunks = await collect({ sessionId: 'p1', provider: 'deepseek', model: 'v4', messages: continuation })
  assert.deepEqual(calls, [
    { provider: 'liftgate', model: 'gemini-pro-orchestrator-neon' },
    { provider: 'studio-pool', model: 'gemini-4-neon' },
  ])
  assert.equal(chunks.at(-1).reason.kind, 'stop')
  // The failing selection was the executor, so it is the one that moves.
  assert.equal(bot('p1').model, 'deepseek/v4')
  assert.equal(bot('p1').executorModel, NEON)

  // The next continuation goes straight to the route that answered.
  calls.length = 0
  await collect({ sessionId: 'p1', provider: 'deepseek', model: 'v4', messages: continuation })
  assert.deepEqual(calls, [{ provider: 'studio-pool', model: 'gemini-4-neon' }])
})

test('a model chosen while the route lookup is pending is not overwritten', async (t) => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  let gated = false
  let botOf
  const { ctx, rt, calls, tool, collect, bot, state, stop } = start({
    ...TEAM,
    stream: (options) => (options.provider === 'studio-pool'
      ? finishError({ code: 'QUOTA', message: 'quota exhausted' })(options)
      : defaultStream(options)),
  })
  botOf = bot
  t.after(stop)
  await tool('list_bots', {}, 'm1')
  const listModels = ctx.llm.listModels
  ctx.llm.listModels = async (provider) => {
    if (!gated) {
      gated = true
      await gate
    }
    return listModels(provider)
  }
  rt.dropCatalog()

  // Hold the step inside its first catalog lookup, pick another model, then let it route.
  const pending = collect(step('p1', NEON))
  await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(gated, true, 'the step is parked in the catalog lookup')
  await rt.updateBot('p1', { model: 'deepseek/v4' })
  release()
  const chunks = await pending

  // The old Studio Pool request still answered on Liftgate, but the newer selection stays.
  assert.equal(chunks.at(-1).reason.kind, 'stop')
  assert.equal(botOf('p1').model, 'deepseek/v4')
  assert.equal(state().bots.p1.model, 'deepseek/v4')
  assert.equal(calls.filter(call => call.provider === 'liftgate').length, 1)
})

test('a model that answers is never abandoned for another', async (t) => {
  for (const [sessionId, botId, ref] of [
    ['p1', 'p1', NEON],
    ['c1', 'c1', DEEPSEEK],
  ]) await t.test(`${TEAM.bots[botId].name} on ${ref}`, async (t) => {
    const { rt, calls, tool, collect, state, bot, stop } = start({ ...TEAM })
    t.after(stop)
    await tool('list_bots', {}, 'm1')
    const warn = t.mock.method(rt, 'warn')
    const savedBefore = JSON.stringify(state().bots[botId])

    const chunks = await collect(step(sessionId, ref))

    // The answer came from the model the Bot is already on: one call, no retry, no switch.
    assert.equal(chunks.at(-1).type, 'finish')
    assert.equal(chunks.at(-1).reason.kind, 'stop')
    assert.deepEqual(calls, [route(ref)])
    assert.equal(bot(botId).model, ref)
    assert.equal(bot(botId).executorModel, undefined)
    assert.equal(state().bots[botId].model, ref)
    assert.equal(state().bots[botId].executorModel, undefined)
    assert.equal(JSON.stringify(state().bots[botId]), savedBefore)
    assert.equal(warn.mock.calls.filter(call => /quota/i.test(String(call.arguments[0]))).length, 0)
  })
})
