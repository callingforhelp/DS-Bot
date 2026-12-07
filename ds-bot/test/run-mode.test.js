import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { createRuntime } from '../index.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { answerSender } from '../src/host/turns.js'
import { probeSignIn } from '../src/host/local-agents/discover.js'
import { agentAvatar, badgeOf, isLocalRoute, modelsFor } from '../src/client/agent-routes.js'
import { avatarAfter, createPayload, runModeNotes, startModel } from '../src/client/bot-draft.js'
import { fakeContext } from './fake-ctx.js'

const FIXTURE = name => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url))
const settle = () => new Promise(resolve => setTimeout(resolve, 20))
const until = async (check, what = 'the condition') => {
  const end = Date.now() + 4000
  while (!await check()) {
    if (Date.now() > end) throw new Error(`until: ${what} did not hold within 4 s`)
    await settle()
  }
}
const textOf = message => message.content.map(block => block.text ?? '').join('')

const DS = 'ds/flash'
const CLI = 'local-acp-fake/default'
const CLI2 = 'local-acp-other/default'

const team = (bots = {}) => ({
  version: 1,
  mainBotIds: ['a'],
  workspaceId: 'w1',
  bots: {
    a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1, model: DS, appliedModel: DS },
    b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', createdAt: 2, model: DS, appliedModel: DS },
    ...bots,
  },
  rooms: {
    r1: { id: 'r1', name: 'Ops', members: ['a', 'b'], mode: 'admin', admin: 'a', named: true, sessions: { b: 'gb' } },
    r2: { id: 'r2', name: 'Dev', members: ['a', 'b'], mode: 'admin', admin: 'a', named: true, sessions: { b: 'gb2' } },
  },
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  prefs: {},
  revision: 0,
  localAgents: {
    custom: [
      { id: 'fake', name: 'Fake Agent', command: process.execPath, args: [FIXTURE('counting-acp.mjs'), '__STARTS__'] },
      { id: 'other', name: 'Other Agent', command: process.execPath, args: [FIXTURE('counting-acp.mjs'), '__STARTS__'] },
    ],
    sessions: {},
  },
})

// DSH's provider registry, as far as these rules use it: one model provider, and the
// routes the local agent adapter registers.
function fakeLlm() {
  const routes = new Map()
  return {
    calls: 0,
    async *stream() {
      this.calls += 1
      throw new Error('a switch of run mode makes no model call')
    },
    listProviders: () => [{ id: 'ds', name: 'DS' }, ...[...routes.keys()].map(id => ({ id, name: routes.get(id).providerInfo(id).name }))],
    listModels: async (provider) => {
      if (provider === 'ds') return [{ id: 'flash', name: 'Flash' }, { id: 'pro', name: 'Pro' }]
      if (!routes.has(provider)) throw new Error(`no adapter for ${provider}`)
      return routes.get(provider).listModels(provider)
    },
    resolveModelInfo: async (provider, model) => (routes.has(provider) ? routes.get(provider).resolveModel(provider, model) : {}),
    registerAdapter(list, adapter) {
      const put = (next) => { routes.clear(); for (const route of next) routes.set(route, adapter) }
      put(list)
      const handle = () => routes.clear()
      handle.replace = put
      return handle
    },
    routes,
  }
}

async function start(t, { saved = team(), presets } = {}) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ds-bot-run-mode-')))
  const dsh = join(root, 'dsh')
  const home = join(dsh, 'bot')
  const workspace = join(home, 'workspace')
  mkdirSync(workspace, { recursive: true })
  const starts = join(root, 'starts.log')
  writeFileSync(join(home, 'state.json'), JSON.stringify(saved).replaceAll('__STARTS__', starts.replaceAll('\\', '\\\\')))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = dsh

  const llm = fakeLlm()
  const headers = new Map()
  const services = presets === undefined ? {} : {
    agentPresets: {
      list: async () => presets,
      presetForSession: session => headers.get(session.id),
      defaultId: 'standard',
    },
  }
  const ctx = fakeContext({ services })
  const created = []
  const archived = []
  const selected = []
  // What each Session's last request went to, which requestHeader() folds from the log.
  const lastRoute = new Map()
  const agents = new Map()
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      const calls = []
      agents.set(sessionId, {
        id: sessionId,
        session: {
          id: sessionId, header: { cwd: workspace },
          requestHeader: () => (lastRoute.has(sessionId) ? { config: lastRoute.get(sessionId) } : undefined),
          deriveMessages: () => [],
        },
        calls,
        status: 'idle',
        followup(message) { calls.push(['followup', message]) },
        steer(message) { calls.push(['steer', message]) },
        inject(message) { calls.push(['inject', message]) },
        cancel() {},
        send(message, target) { calls.push(['send', message, target]) },
        async whenIdle() {},
        async runMaintenance(fn) { return fn(AbortSignal.timeout(60_000)) },
        inbox: {
          nextStep: [],
          nextTurn: [],
          remove(id) {
            for (const list of [this.nextStep, this.nextTurn]) {
              const at = list.findIndex(queued => queued.id === id)
              if (at !== -1) list.splice(at, 1)
            }
          },
          prepend(target, queued) { (target === 'next-turn' ? this.nextTurn : this.nextStep).unshift(queued) },
        },
      })
    }
    return agents.get(sessionId)
  }
  const registry = new Map([['w1', { id: 'w1', path: workspace, title: 'DS Bot' }]])
  Object.assign(ctx, {
    llm,
    workspaceRegistry: {
      get: id => registry.get(id),
      list: () => [...registry.values()],
      resolveByPath: async path => [...registry.values()].find(entry => entry.path === path),
      create: async (path) => { const entry = { id: 'w-new', path, title: 'DS Bot' }; registry.set(entry.id, entry); return entry },
      archiveSession: async (id, options) => { archived.push([id, options]) },
    },
    sessionController: {
      create: async (options) => {
        const sessionId = `s${created.length + 1}`
        created.push(options)
        headers.set(sessionId, options.agentPreset)
        return { sessionId }
      },
      prompt: async () => ({ accepted: true }),
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async ({ sessionId, provider, model }) => {
        if (provider !== 'ds' && !llm.routes.has(provider)) throw new Error(`no adapter for ${provider}`)
        selected.push([sessionId, `${provider}/${model}`])
      },
      page: async () => ({ records: [], hasMore: false }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return register(options)
  }
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })
  const call = async (endpoint, payload) => (await route.fetch(new Request('http://localhost/api/bot', {
    method: 'POST', body: JSON.stringify({ endpoint, payload }),
  }))).json()
  const tool = (name, args, sessionId) => rt.teamTools.find(def => def.name === name).execute(args, { agent: agentOf(sessionId), name, callId: 'c1' })
  // `modelSelection`: where the step is about to go, as DSH captured it for the step.
  const preStep = (sessionId, messages = [], step = 1, modelSelection) => ctx.listeners.get('agent/pre-step').at(-1)(
    { agent: agentOf(sessionId), messages, step, signal: AbortSignal.timeout(60_000), ...(modelSelection === undefined ? {} : { modelSelection }) }, async () => 'next')
  const state = () => JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  const handoffOf = sessionId => agentOf(sessionId).calls.filter(([kind, message]) => kind === 'followup' && message.source?.role === 'handoff').map(([, message]) => textOf(message)).at(-1)
  const startCount = () => (existsSync(starts) ? readFileSync(starts, 'utf8').trim().split('\n').length : 0)
  await tool('list_bots', {}, 'a')
  // Everything a route could not register for until the state load has finished.
  await until(() => llm.routes.has('local-acp-fake'), 'the custom routes')
  return { rt, ctx, llm, call, tool, preStep, state, agentOf, handoffOf, created, archived, selected, lastRoute, starts, startCount, root, headers }
}

for (const pick of ['ptc', 'removed']) {
  test(`a local run ignores the saved ${pick} preset in every conversation`, async (t) => {
    const saved = team()
    saved.bots.b.agentPreset = pick
    const env = await start(t, { saved, presets: [{ id: 'standard' }, { id: 'ptc' }] })
    for (const id of ['b', 'gb', 'gb2']) env.lastRoute.set(id, { provider: 'ds', model: 'flash' })
    const changed = await env.call('update-bot', { id: 'b', model: CLI, changeEngine: true })
    assert.equal(changed.ok, true, JSON.stringify(changed))
    await until(() => env.archived.length === 3, 'all conversations moved to the local agent')
    assert.equal(env.state().bots.b.agentPreset, pick)
    assert.deepEqual(env.created.map(row => row.agentPreset), ['standard', 'standard', 'standard'])
    assert.equal(await env.rt.botPresetOf(env.rt.botOf('b')), undefined)
    assert.equal(await env.rt.applyBotPreset(env.rt.botOf('b')), false)
    const copy = await env.call('duplicate-bot', { id: 'b' })
    assert.equal(copy.ok, true, JSON.stringify(copy))
    assert.equal(copy.value.agentPreset, pick)
    assert.equal(env.created.at(-1).agentPreset, 'standard')
    const fresh = await env.call('create-bot', { name: 'Local newcomer', model: CLI, agentPreset: pick })
    assert.equal(fresh.ok, true, JSON.stringify(fresh))
    assert.equal(env.created.at(-1).agentPreset, 'standard')
    if (pick === 'ptc') {
      const before = env.archived.length
      for (const id of [env.rt.chatOf('b'), ...env.rt.groupSessionsOf('b')]) {
        env.lastRoute.set(id, { provider: 'local-acp-fake', model: 'default' })
      }
      assert.equal((await env.call('update-bot', { id: 'b', model: DS, changeEngine: true })).ok, true)
      await until(() => env.archived.length === before + 3, 'all conversations moved back to DSH')
      assert.deepEqual(env.created.slice(-3).map(row => row.agentPreset), ['ptc', 'ptc', 'ptc'])
    }
  })
}

// -----------------------------------------------------------------------------
// Who may change what a Bot runs on.

test('a Bot cannot move itself or another Bot across run modes', async (t) => {
  const env = await start(t)
  const own = await env.tool('update_bot', { model: CLI }, 'b')
  assert.match(own, /Only the user can change what Writer runs on/)
  const other = await env.tool('update_bot', { bot: 'Writer', model: CLI }, 'a')
  assert.match(other, /Only the user can change what Writer runs on/)
  assert.equal(env.state().bots.b.model, DS)
})

test('a model inside the same run mode stays an ordinary change', async (t) => {
  const env = await start(t)
  assert.match(await env.tool('update_bot', { model: 'ds/pro' }, 'b'), /Updated Writer/)
  assert.equal(env.state().bots.b.model, 'ds/pro')
  assert.equal(env.state().bots.b.sessionId, 'b')
  assert.deepEqual(env.created, [])
})

test('the user has to confirm a change of run mode', async (t) => {
  const env = await start(t)
  const refused = await env.call('update-bot', { id: 'b', model: CLI })
  assert.equal(refused.ok, false)
  assert.match(refused.error.message, /needs a confirmation/)
  assert.equal(env.state().bots.b.model, DS)
  // Between two CLIs too.
  await env.call('update-bot', { id: 'b', model: CLI, changeEngine: true })
  assert.equal((await env.call('update-bot', { id: 'b', model: CLI2 })).ok, false)
  assert.equal(env.state().bots.b.model, CLI)
})

test('a Bot without a model of its own still moves to a CLI only by the user, confirmed', async (t) => {
  const env = await start(t, { saved: team({
    c: { id: 'c', name: 'Unset', role: '', sessionId: 'c', createdAt: 3, appliedModel: DS },
    d: { id: 'd', name: 'Fresh', role: '', sessionId: 'd', createdAt: 4 },
  }) })
  for (const name of ['Unset', 'Fresh']) {
    assert.match(await env.tool('update_bot', { bot: name, model: CLI }, 'a'), new RegExp(`Only the user can change what ${name} runs on`))
  }
  for (const id of ['c', 'd']) {
    const refused = await env.call('update-bot', { id, model: CLI })
    assert.equal(refused.ok, false)
    assert.match(refused.error.message, /needs a confirmation/)
  }
  assert.equal(env.state().bots.c.model, undefined)
  assert.equal(env.state().bots.d.model, undefined)
  // A model of DS Bot's own is an ordinary pick.
  assert.equal((await env.call('update-bot', { id: 'd', model: 'ds/pro' })).ok, true)
  assert.equal(env.state().bots.d.model, 'ds/pro')
})

test('moving to a local agent clears extra folders and excludes group grants', async (t) => {
  const env = await start(t)
  const extra = join(env.root, 'extra')
  mkdirSync(extra)
  assert.equal((await env.call('update-bot', { id: 'b', extraDirs: [extra] })).ok, true)
  assert.equal((await env.call('update-room', { id: 'r1', extraDirs: [extra] })).ok, true)
  assert.deepEqual(env.rt.extraDirsOfSession('b'), [extra])
  assert.deepEqual(env.rt.extraDirsOfSession('gb'), [extra])
  assert.equal((await env.call('update-bot', { id: 'b', model: CLI, changeEngine: true })).ok, true)
  assert.equal(env.state().bots.b.extraDirs, undefined)
  assert.deepEqual(env.rt.extraDirsOfSession('b'), [])
  assert.deepEqual(env.rt.extraDirsOfSession('gb'), [])
  assert.equal(env.ctx.sections.get('bot-extra-folders').text({ agent: { id: 'gb' } }), '')
  const refused = await env.call('update-bot', { id: 'b', extraDirs: [extra] })
  assert.equal(refused.ok, false)
  assert.match(refused.error.message, /runs on a local agent/)
  assert.equal(env.state().bots.b.extraDirs, undefined)
})

test('a Bot on a CLI keeps a model of it', async (t) => {
  const env = await start(t, { saved: team({ c: { id: 'c', name: 'Local', role: '', sessionId: 'c', createdAt: 3, model: CLI, appliedModel: CLI } }) })
  const cleared = await env.call('update-bot', { id: 'c', model: null })
  assert.equal(cleared.ok, false)
  assert.match(cleared.error.message, /keeps a model of it/)
  assert.equal(env.state().bots.c.model, CLI)
})

// -----------------------------------------------------------------------------
// The switch.

test('creating a local-agent Bot accepts only the selected engine’s exact SVG badge', async (t) => {
  const env = await start(t)
  const payload = createPayload({ name: 'Local', look: { shape: 'whale' }, model: CLI })
  assert.match(payload.avatar.image, /^data:image\/svg\+xml;base64,/)
  for (const avatar of [
    agentAvatar('local-claude-code'),
    { ...payload.avatar, image: payload.avatar.image + 'AAAA' },
  ]) {
    const refused = await env.call('create-bot', { ...payload, avatar })
    assert.equal(refused.ok, false)
    assert.match(refused.error.message, /PNG, JPEG, WebP, or GIF/)
  }
  for (const rejected of [
    await env.call('create-bot', { ...payload, model: DS }),
    await env.call('create-room', { members: ['a', 'b'], avatar: payload.avatar }),
  ]) {
    assert.equal(rejected.ok, false)
    assert.match(rejected.error.message, /PNG, JPEG, WebP, or GIF/)
  }
  const created = await env.call('create-bot', payload)
  assert.equal(created.ok, true)
  const { model, avatar } = env.state().bots[created.value.id]
  assert.equal(model, CLI)
  assert.deepEqual(avatar, payload.avatar)
  const copy = await env.call('duplicate-bot', { id: created.value.id })
  assert.equal(copy.ok, true)
  assert.deepEqual(copy.value.avatar, avatar)
})

test('switching to another CLI applies the new engine’s exact badge and model together', async (t) => {
  const engine = 'local-claude-code'
  const bot = { ...team().bots.b, model: `${engine}/default`, avatar: { shape: 'whale', ...agentAvatar(engine) } }
  const env = await start(t, { saved: team({ b: bot }) })
  const target = avatarAfter({ ...bot, engine }, CLI)
  assert.match(target.avatar.image, /^data:image\/svg\+xml;base64,/)
  assert.notEqual(target.avatar.image, bot.avatar.image)
  const patch = { id: 'b', model: CLI, ...target }
  const unconfirmed = await env.call('update-bot', patch)
  assert.equal(unconfirmed.ok, false)
  assert.match(unconfirmed.error.message, /needs a confirmation/)
  const wrongBadge = await env.call('update-bot', { ...patch, changeEngine: true, avatar: agentAvatar('local-cursor-cli') })
  assert.equal(wrongBadge.ok, false)
  assert.match(wrongBadge.error.message, /PNG, JPEG, WebP, or GIF/)
  assert.equal(env.state().bots.b.model, bot.model)
  assert.deepEqual(env.state().bots.b.avatar, bot.avatar)

  const switched = await env.call('update-bot', { ...patch, changeEngine: true })
  assert.equal(switched.ok, true)
  assert.equal(env.state().bots.b.model, CLI)
  assert.deepEqual(env.state().bots.b.avatar, target.avatar)
})

test('confirmed, the own chat and every group move on at once, with a handoff and no model call', async (t) => {
  const env = await start(t)
  for (const id of ['b', 'gb', 'gb2']) env.lastRoute.set(id, { provider: 'ds', model: 'flash' })
  const done = await env.call('update-bot', { id: 'b', model: CLI, changeEngine: true })
  assert.equal(done.ok, true)
  await until(() => env.created.length === 3, 'three fresh parts')
  await until(() => env.archived.length === 3, 'the earlier parts archived')
  const saved = env.state()
  const bot = saved.bots.b
  assert.equal(bot.segments.at(-1).sessionId, 'b')
  assert.equal(bot.segments.at(-1).fallback, 'engine')
  assert.notEqual(bot.sessionId, 'b')
  assert.equal(saved.rooms.r1.segments.b.at(-1).sessionId, 'gb')
  assert.notEqual(saved.rooms.r1.sessions.b, 'gb')
  assert.equal(saved.rooms.r2.segments.b.at(-1).sessionId, 'gb2')
  assert.equal(env.llm.calls, 0)
  for (const fresh of [bot.sessionId, saved.rooms.r1.sessions.b, saved.rooms.r2.sessions.b]) {
    assert.match(env.handoffOf(fresh), /the user changed what you run on, to Fake Agent/)
    assert.match(env.handoffOf(fresh), /You now run on Fake Agent\./)
    assert.ok(env.selected.some(([sessionId, ref]) => sessionId === fresh && ref === CLI), `${fresh} runs on the CLI`)
  }
  // The other member is left alone.
  assert.equal(saved.bots.a.segments, undefined)
})

test('a group conversation that never made a request needs no new part', async (t) => {
  const env = await start(t)
  env.lastRoute.set('b', { provider: 'ds', model: 'flash' })
  await env.call('update-bot', { id: 'b', model: CLI, changeEngine: true })
  await until(() => env.created.length === 1, 'one fresh part')
  await settle()
  assert.equal(env.state().rooms.r1.sessions.b, 'gb')
  assert.ok(env.selected.some(([sessionId, ref]) => sessionId === 'gb' && ref === CLI))
})

for (const [from, to] of [[DS, CLI], [CLI, DS], [DS, 'ds/pro']]) {
  test(`ordinary model switch ${from} to ${to} waits for the current turn and card`, async (t) => {
    const env = await start(t, { saved: team({ b: { ...team().bots.b, model: from, appliedModel: from } }) })
    const [provider, model] = from.split('/')
    env.lastRoute.set('b', { provider, model })
    const old = env.agentOf('b')
    old.status = 'running'
    let cancelled = 0
    old.cancel = () => { cancelled++ }
    const before = env.selected.length
    const result = await env.call('update-bot', { id: 'b', model: to, changeEngine: true })
    assert.equal(result.ok, true)
    assert.equal(env.state().bots.b.model, from)
    assert.equal(env.state().bots.b.pendingModelChange.status, 'waiting')
    assert.match(await env.tool('list_bots', { bot: 'Writer' }, 'a'), /waiting for a safe turn boundary/)
    assert.deepEqual(env.selected.slice(before), [])
    const input = createUserMessage({ content: [{ type: 'text', text: 'still needed' }], source: { kind: 'bot', role: 'reply', exchangeId: 'synthetic-peer-result' } })
    old.inbox.nextTurn.push(input)
    assert.equal(await env.preStep('b', [], 2, { provider, model }), 'next')
    assert.deepEqual(env.created, [])
    // A suspended question can outlive the DSH turn; idle alone is not enough.
    env.rt.state.questions.b = { id: 'question-fixture', callId: 'card-fixture' }
    old.status = 'idle'
    await new Promise(resolve => setTimeout(resolve, 1100))
    assert.equal(env.state().bots.b.model, from)
    assert.equal(env.rt.state.questions.b.callId, 'card-fixture')
    assert.equal(old.inbox.nextTurn[0].id, input.id)
    delete env.rt.state.questions.b
    await until(() => env.state().bots.b.model === to && env.state().bots.b.pendingModelChange === undefined, 'confirmed pending switch')
    if (env.rt.engineOf(from) !== env.rt.engineOf(to)) {
      await until(() => env.archived.some(([id]) => id === 'b'), 'fresh part after turn end')
      const fresh = env.state().bots.b.sessionId
      await until(() => env.agentOf(fresh).calls.some(([, message]) => message.source?.exchangeId === input.source.exchangeId && textOf(message) === textOf(input)), 'the queued peer result')
      assert.equal(env.agentOf(fresh).calls.filter(([, message]) => message.source?.exchangeId === input.source.exchangeId).length, 1)
      assert.match(env.handoffOf(fresh) ?? '', /./)
    } else {
      assert.equal(env.state().bots.b.sessionId, 'b')
      assert.equal(old.inbox.nextTurn[0].id, input.id)
    }
    assert.equal(cancelled, 0, 'ordinary model selection must not cancel live work')
  })
}

test('combined queued native peer result acquires receipt before ACP part intake', async t => {
  const env = await start(t)
  env.lastRoute.set('b', { provider: 'ds', model: 'flash' })
  const old = env.agentOf('b')
  old.status = 'running'
  const normal = old.followup.bind(old)
  old.followup = message => { normal(message); old.inbox.nextTurn.push(message) }
  const key = 'native-before-switch', id = `reply:${key}`
  const work = env.rt.openWork(key, { from: 'b', to: 'a', goal: 'Synthetic queued result' })
  assert.equal(answerSender(env.rt, 'a', { senderSessionId: 'b', exchangeId: key, workRef: work.ref }, 'RESULT-NATIVE-BEFORE-SWITCH'), true)
  await until(() => old.inbox.nextTurn.some(message => message.source?.exchangeId === id), 'native peer result queued')
  assert.equal(env.rt.coordination.getExternalReceipt(id), undefined)
  assert.equal(env.rt.coordination.deliveryStatus(id), 'enqueued')
  let beforeMove
  const forward = env.rt.followEngine
  env.rt.followEngine = botId => {
    beforeMove = env.rt.coordination.getExternalReceipt(id)
    return forward(botId)
  }
  const result = await env.call('update-bot', { id: 'b', model: CLI, changeEngine: true })
  assert.equal(result.ok, true)
  assert.equal(env.state().bots.b.pendingModelChange.status, 'waiting')
  old.status = 'idle'
  await until(() => env.archived.some(([sid]) => sid === 'b'), 'old part retired')
  assert.equal(beforeMove?.status, 'awaiting_host', 'receipt is durable before maintenance permits intake or part transfer')
  assert.equal(beforeMove.payload.sessionId, 'b')
  const dest = env.state().bots.b.sessionId
  const moved = env.agentOf(dest).calls.filter(([, message]) => message.source?.exchangeId === id)
  assert.equal(moved.length, 1)
  const message = moved[0][1]
  assert.ok(message.source.externalPeerReceipt)
  const before = env.rt.coordination.getExternalReceipt(id)
  assert.equal(before.status, 'awaiting_host')
  assert.equal(before.payload.sessionId, dest)
  assert.equal(before.payload.messageId, message.id)
  assert.equal(before.payload.route, 'local-acp-fake')
  for (const listener of env.ctx.listeners.get('session/event') ?? []) {
    if (listener.length >= 2) listener({ id: dest }, { type: 'user/message', data: message })
  }
  const row = env.rt.coordination.getExternalReceipt(id)
  assert.equal(row.status, 'pending')
  assert.equal(row.payload.hostSessionId, dest)
  // The current coordination owner waits for all cold/live copies to be flushed.
  await until(() => env.rt.coordination.deliveryStatus(id) === 'consumed', 'durable guarded host settlement')
  assert.equal(env.rt.coordination.deliveryStatus(id), 'consumed')
  assert.equal(env.rt.state.works?.[key], undefined)
})

test('a deferred selection cannot claim success when one member session refuses it', async (t) => {
  const env = await start(t)
  const old = env.agentOf('b')
  old.status = 'running'
  env.lastRoute.set('b', { provider: 'ds', model: 'flash' })
  await env.call('update-bot', { id: 'b', model: CLI, changeEngine: true })
  const originalSelect = env.ctx.sessionController.selectModel
  env.ctx.sessionController.selectModel = async request => {
    if (request.sessionId === 'gb' && request.provider === 'local-acp-fake') throw new Error('synthetic group selection rejection')
    return originalSelect(request)
  }
  old.status = 'idle'
  await until(() => env.state().bots.b.pendingModelChange?.status === 'failed', 'visible failed selection')
  assert.equal(env.state().bots.b.model, DS)
  assert.equal(env.state().bots.b.appliedModel, DS)
  assert.equal(env.selected.filter(([id]) => id === 'b').at(-1)[1], DS)
  assert.equal(env.selected.filter(([id]) => id === 'gb2').at(-1)[1], DS)
  assert.deepEqual(env.created, [])
  assert.match(await env.tool('list_bots', { bot: 'Writer' }, 'a'), /not applied .*pick the model again/i)
})

test('a real suspended synthetic ACP approval keeps the old route until its exact answer settles', async t => {
  const env = await start(t, { saved: team({ b: { ...team().bots.b, model: CLI, appliedModel: CLI } }) })
  env.lastRoute.set('b', { provider: 'local-acp-fake', model: 'default' })
  const adapter = env.llm.routes.get('local-acp-fake')
  const first = message('m1', 'ask-permission')
  const options = { provider: 'local-acp-fake', model: 'default', sessionId: 'b', tools: [], signal: AbortSignal.timeout(15_000) }
  let card
  let finish
  for await (const chunk of adapter.stream({ ...options, messages: [first] })) {
    if (chunk.type === 'block-end' && chunk.block?.name === 'approve_agent_action') card = chunk.block
    if (chunk.type === 'finish') finish = chunk.reason
  }
  assert.equal(finish.kind, 'tool-calls')
  assert.ok(card, 'the synthetic ACP is suspended on its approval')
  assert.equal(env.rt.localAgentBusy('b'), true)
  assert.equal(env.agentOf('b').status, 'idle', 'the wrapper can report idle while the CLI is suspended')
  const result = await env.call('update-bot', { id: 'b', model: DS, changeEngine: true })
  assert.equal(result.ok, true)
  await new Promise(resolve => setTimeout(resolve, 1100))
  assert.equal(env.state().bots.b.model, CLI)
  assert.equal(env.state().bots.b.pendingModelChange.status, 'waiting')
  const answer = { id: 'm2', role: 'tool', content: [{ type: 'text', text: 'denied' }], toolCallId: card.id, isError: true, source: { kind: 'tool', callId: card.id } }
  let text = ''
  for await (const chunk of adapter.stream({ ...options, messages: [first, answer] })) {
    if (chunk.type === 'text-delta') text += chunk.text
    if (chunk.type === 'finish') finish = chunk.reason
  }
  assert.equal(finish.kind, 'stop')
  assert.match(text, /denied|cancelled/i)
  assert.equal(env.rt.localAgentBusy('b'), false)
  await until(() => env.state().bots.b.model === DS && env.state().bots.b.pendingModelChange === undefined, 'deferred native model')
  await until(() => env.archived.some(([id]) => id === 'b'), 'old ACP part archived after confirmation')
})

test('an explicit stop releases a suspended CLI before the deferred selection advances', async t => {
  const env = await start(t, { saved: team({ b: { ...team().bots.b, model: CLI, appliedModel: CLI } }) })
  env.lastRoute.set('b', { provider: 'local-acp-fake', model: 'default' })
  const adapter = env.llm.routes.get('local-acp-fake')
  const suspended = await send(adapter, 'b', [message('m1', 'ask-permission')])
  assert.equal(suspended.finish.kind, 'tool-calls')
  assert.equal(env.rt.localAgentBusy('b'), true)
  await env.call('update-bot', { id: 'b', model: DS, changeEngine: true })
  assert.equal(env.state().bots.b.pendingModelChange.status, 'waiting')
  // This is the existing explicit local-session shutdown, not a cancellation
  // requested by the deferred model change itself.
  await env.rt.closeLocalAgentSession('b', 'user stopped synthetic turn')
  assert.equal(env.rt.localAgentBusy('b'), false)
  await until(() => env.state().bots.b.model === DS && env.state().bots.b.pendingModelChange === undefined, 'deferred model after explicit stop')
  await until(() => env.archived.some(([id]) => id === 'b'), 'stopped CLI part archived')
})

for (const action of ['complete', 'stop']) test(`combined suspended ACP approval and pending switch: ${action}`, async t => {
  const env = await start(t, { saved: team({ b: { ...team().bots.b, model: CLI, appliedModel: CLI } }) })
  env.lastRoute.set('b', { provider: 'local-acp-fake', model: 'default' })
  const adapter = env.llm.routes.get('local-acp-fake')
  // Actual synthetic stdio ACP, card and adapter; only the unused network MCP
  // listener is omitted for the strict socket-free diagnostic gate.
  adapter.ensureMcp = async () => undefined
  const first = message('initial-card', 'ask-permission')
  const options = { provider: 'local-acp-fake', model: 'default', sessionId: 'b', tools: [], signal: AbortSignal.timeout(10000) }
  let card
  let finish
  for await (const chunk of adapter.stream({ ...options, messages: [first] })) {
    if (chunk.type === 'block-end' && chunk.block?.name === 'approve_agent_action') card = chunk.block
    if (chunk.type === 'finish') finish = chunk.reason
  }
  assert.equal(finish.kind, 'tool-calls')
  assert.ok(card)
  assert.equal((await env.call('update-bot', { id: 'b', model: DS, changeEngine: true })).ok, true)
  const key = `switch-card-${action}`, id = `reply:${key}`
  const work = env.rt.openWork(key, { from: 'b', to: 'a', goal: 'Synthetic result while approval waits' })
  assert.equal(answerSender(env.rt, 'a', { senderSessionId: 'b', exchangeId: key, workRef: work.ref }, 'RESULT-WHILE-SWITCH-WAITS'), true)
  await until(() => env.agentOf('b').calls.some(([, msg]) => msg.source?.exchangeId === id), 'waking peer result')
  const received = env.agentOf('b').calls.find(([, msg]) => msg.source?.exchangeId === id)[1]
  for (const listener of env.ctx.listeners.get('session/event') ?? []) {
    if (listener.length >= 2) listener({ id: 'b' }, { type: 'user/message', data: received })
  }
  assert.equal(env.rt.coordination.getExternalReceipt(id).status, 'pending')
  assert.equal(env.rt.localAgentBusy('b'), true)
  await assert.rejects(send(adapter, 'b', [first, received]), error => error.code === 'LOCAL_AGENT_BUSY')
  await new Promise(resolve => setTimeout(resolve, 1100))
  assert.equal(env.state().bots.b.pendingModelChange.status, 'waiting')
  assert.equal(env.state().bots.b.model, CLI)
  if (action === 'complete') {
    const answer = { id: 'decision', role: 'tool', content: [{ type: 'text', text: 'denied' }], toolCallId: card.id, isError: true, source: { kind: 'tool', callId: card.id } }
    const completed = await send(adapter, 'b', [first, received, answer])
    assert.equal(completed.finish.kind, 'stop')
    assert.equal(env.rt.coordination.getExternalReceipt(id).status, 'confirmed')
  } else {
    await env.rt.closeLocalAgentSession('b', 'synthetic explicit stop')
    assert.equal(env.rt.coordination.getExternalReceipt(id).status, 'pending')
  }
  await until(() => env.state().bots.b.model === DS && env.state().bots.b.pendingModelChange === undefined, 'safe native selection')
  await until(() => env.archived.some(([sid]) => sid === 'b'), 'old ACP part archived')
  const dest = env.state().bots.b.sessionId
  env.rt.observeExternalReceiptRoute(dest, 'ds')
  assert.equal(env.rt.coordination.getExternalReceipt(id).status, action === 'complete' ? 'confirmed' : 'held')
  assert.equal(env.rt.coordination.deliveryStatus(id), 'consumed')
  assert.equal(env.agentOf('b').calls.filter(([, msg]) => msg.source?.exchangeId === id).length, 1)
  assert.equal(env.agentOf(dest).calls.filter(([, msg]) => msg.source?.exchangeId === id).length, 0)
})

test('latest pending request supersedes an earlier one, including a request to keep the old route', async (t) => {
  const env = await start(t)
  const old = env.agentOf('b')
  old.status = 'running'
  env.lastRoute.set('b', { provider: 'ds', model: 'flash' })
  assert.equal((await env.call('update-bot', { id: 'b', model: CLI, changeEngine: true })).ok, true)
  assert.equal((await env.call('update-bot', { id: 'b', model: CLI2, changeEngine: true })).ok, true)
  assert.equal((await env.call('update-bot', { id: 'b', model: DS })).ok, true)
  assert.equal(env.state().bots.b.pendingModelChange.patch.model, DS)
  old.status = 'idle'
  await until(() => env.state().bots.b.pendingModelChange === undefined, 'last pending request applied')
  assert.equal(env.state().bots.b.model, DS)
  assert.deepEqual(env.created, [])
  assert.ok(env.selected.every(([, ref]) => ref !== CLI && ref !== CLI2))
})

test('pending model change saved before restart waits for recovered cards then applies', async (t) => {
  const saved = team()
  saved.bots.b.pendingModelChange = { patch: { model: CLI, changeEngine: true }, status: 'waiting', requestedAt: 1 }
  saved.questions.b = { id: 'retained-question', callId: 'retained-call', question: 'Synthetic?' }
  const env = await start(t, { saved })
  env.lastRoute.set('b', { provider: 'ds', model: 'flash' })
  await new Promise(resolve => setTimeout(resolve, 1100))
  assert.equal(env.state().bots.b.model, DS)
  assert.equal(env.rt.state.questions.b.callId, 'retained-call')
  delete env.rt.state.questions.b
  await until(() => env.state().bots.b.model === CLI && env.state().bots.b.pendingModelChange === undefined, 'restored intent applied')
})

test('coming back to the same run mode moves on again, in both directions', async (t) => {
  const env = await start(t)
  env.lastRoute.set('b', { provider: 'ds', model: 'flash' })
  await env.call('update-bot', { id: 'b', model: CLI, changeEngine: true })
  // The state names the fresh part before its handoff goes out; the earlier part is
  // archived only once the move has finished.
  await until(() => env.archived.some(([id]) => id === 'b'), 'the move to the CLI')
  const onCli = env.state().bots.b.sessionId
  env.lastRoute.set(onCli, { provider: 'local-acp-fake', model: 'default' })
  await env.call('update-bot', { id: 'b', model: DS, changeEngine: true })
  await until(() => env.archived.some(([id]) => id === onCli), 'the move back')
  const back = env.state().bots.b.sessionId
  assert.match(env.handoffOf(back), /to the model ds\/flash/)
  assert.equal(env.state().bots.b.segments.length, 2)
})

test('an earlier part of the other run mode, opened again, moves on at its next step', async (t) => {
  const env = await start(t, { saved: team({ c: { id: 'c', name: 'Old', role: '', sessionId: 'c', createdAt: 3, model: CLI, appliedModel: CLI } }) })
  env.lastRoute.set('c', { provider: 'ds', model: 'flash' })
  const step = await env.preStep('c', [], 1)
  assert.deepEqual(step, { kind: 'enter', messages: [] })
  await until(() => env.state().bots.c.sessionId !== 'c', 'the fresh part')
})

test('a part already on the Bot\'s run mode just goes on', async (t) => {
  const env = await start(t)
  env.lastRoute.set('b', { provider: 'ds', model: 'pro' })
  assert.equal(await env.preStep('b'), 'next')
  assert.deepEqual(env.created, [])
})

test('a part whose new route cannot be selected does not move on at every step', async (t) => {
  const env = await start(t)
  env.lastRoute.set('b', { provider: 'ds', model: 'flash' })
  await env.call('update-bot', { id: 'b', model: CLI, changeEngine: true })
  await until(() => env.state().bots.b.sessionId !== 'b', 'the fresh part')
  // The next pre-step of a part that made its request elsewhere stays put once it failed to follow.
  const fresh = env.state().bots.b.sessionId
  const select = env.ctx.sessionController.selectModel
  env.ctx.sessionController.selectModel = async () => { throw new Error('no route') }
  env.lastRoute.set(fresh, { provider: 'ds', model: 'flash' })
  assert.deepEqual(await env.preStep(fresh), { kind: 'enter', messages: [] })
  await until(() => env.state().bots.b.sessionId !== fresh, 'the second part')
  const stuck = env.state().bots.b.sessionId
  env.ctx.sessionController.selectModel = select
  env.lastRoute.set(stuck, { provider: 'ds', model: 'flash' })
  // Meanwhile it takes no step on the other side: its input waits in its inbox.
  const input = createUserMessage({ content: [{ type: 'text', text: 'wait for me' }], source: { kind: 'user' } })
  assert.deepEqual(await env.preStep(stuck, [input]), { kind: 'enter', messages: [] })
  assert.deepEqual(env.agentOf(stuck).inbox.nextTurn.map(textOf), ['wait for me'])
  assert.equal(env.state().bots.b.sessionId, stuck)
  // After the wait it tries again, and the input goes along.
  const now = Date.now.bind(Date)
  t.mock.method(Date, 'now', () => now() + 600_000)
  assert.deepEqual(await env.preStep(stuck), { kind: 'enter', messages: [] })
  await until(() => env.state().bots.b.sessionId !== stuck, 'the next try')
  const next = env.state().bots.b.sessionId
  await until(() => env.agentOf(next).calls.some(([, message]) => textOf(message) === 'wait for me'), 'the kept input')
})

test('a fresh part whose run mode did not apply waits instead of running on the other side', async (t) => {
  const env = await start(t)
  env.lastRoute.set('b', { provider: 'ds', model: 'flash' })
  const select = env.ctx.sessionController.selectModel
  // The fresh parts (s1, s2, …) cannot select the CLI.
  env.ctx.sessionController.selectModel = async (options) => {
    if (/^s\d+$/.test(options.sessionId) && options.provider === 'local-acp-fake') throw new Error('no route')
    return select(options)
  }
  await env.call('update-bot', { id: 'b', model: CLI, changeEngine: true })
  await until(() => env.state().bots.b.sessionId !== 'b', 'the fresh part')
  const fresh = env.state().bots.b.sessionId
  // It never made a request; the step it is about to take would go to a model.
  const input = createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })
  assert.deepEqual(await env.preStep(fresh, [input], 1, { provider: 'ds', model: 'flash' }), { kind: 'enter', messages: [] })
  assert.deepEqual(env.agentOf(fresh).inbox.nextTurn.map(textOf), ['hello'])
  assert.equal(env.state().bots.b.sessionId, fresh)
  // A step to what the Bot runs on goes on.
  assert.equal(await env.preStep(fresh, [], 1, { provider: 'local-acp-fake', model: 'default' }), 'next')
})

// -----------------------------------------------------------------------------
// No Bot lands on a local agent, or leaves one, by itself.

test('a fallback never crosses the line, in either direction', async (t) => {
  const env = await start(t, { saved: { ...team({ c: { id: 'c', name: 'Local', role: '', sessionId: 'c', createdAt: 3, model: 'local-acp-gone/default', appliedModel: 'local-acp-gone/default' } }) } })
  const { rt } = env
  // A CLI that is gone stays the Bot's own.
  assert.equal(await rt.desiredModel(rt.botOf('c')), 'local-acp-gone/default')
  // A model that is gone falls to a model, not to a CLI it last ran on.
  const lost = { id: 'x', model: 'ds/gone', appliedModel: CLI }
  assert.equal(await rt.desiredModel(lost), DS)
  // Nothing picks a CLI as a default.
  assert.equal(await rt.defaultModel(), DS)
  await env.call('set-prefs', { defaultBotModel: 'ds/pro' })
  assert.equal(await rt.defaultBotModel(), 'ds/pro')
  env.rt.state.prefs.defaultBotModel = CLI
  assert.equal(await rt.defaultBotModel(), DS)
})

for (const explicit of [false, true]) test('default model changes invalidate reviews opened during resolution; explicit reviewer=' + explicit, async t => {
  const { rt, call } = await start(t)
  if (explicit) rt.state.prefs.approvalModel = 'ds/flash'
  let release
  let started
  const reached = new Promise(resolve => { started = resolve })
  const holding = new Promise(resolve => { release = resolve })
  t.after(() => release())
  rt.resolveModel = async () => { started(); await holding; return 'ds/pro' }
  let pendingReview = false
  rt.cancelApprovalReviews = () => { pendingReview = false }
  const saving = call('set-prefs', { defaultBotModel: 'ds/pro' })
  await reached
  pendingReview = true
  release()
  assert.equal((await saving).ok, true)
  assert.equal(rt.state.prefs.defaultBotModel, 'ds/pro')
  assert.equal(pendingReview, explicit, 'a review opened while resolution waits must follow the committed model choice')
})

for (const field of ['approvalModel', 'defaultBotModel']) for (const next of ['ds/pro', null]) for (const stage of ['refresh', 'load', 'resolveModel']) {
  test('model saves keep the newest ' + field + '=' + next + ' while an older request waits in ' + stage, async t => {
    const { rt, call } = await start(t)
    let release
    let entered
    const reached = new Promise(resolve => { entered = resolve })
    const holding = new Promise(resolve => { release = resolve })
    t.after(() => release())
    const original = rt[stage]
    let held = false
    rt[stage] = async (...args) => {
      if (!held) { held = true; entered(); await holding }
      return original(...args)
    }
    let cancelled = 0
    rt.cancelApprovalReviews = () => { cancelled++ }
    const older = call('set-prefs', { [field]: 'ds/flash' })
    await reached
    assert.equal((await call('set-prefs', { [field]: next })).ok, true)
    const settledCancellations = cancelled
    release()
    assert.equal((await older).ok, true)
    assert.equal(rt.state.prefs[field], next ?? undefined)
    assert.equal(cancelled, settledCancellations, 'the obsolete selection must not invalidate reviews under the newer setting')
  })
}

test('a CLI cannot become the team default model', async (t) => {
  const env = await start(t)
  const refused = await env.call('set-prefs', { defaultBotModel: CLI })
  assert.equal(refused.ok, false)
  assert.match(refused.error.message, /cannot be the default model/)
})

test('a local Bot whose route is not registered yet keeps its applied model', async (t) => {
  const env = await start(t, { saved: team({ c: { id: 'c', name: 'Local', role: '', sessionId: 'c', createdAt: 3, model: CLI, appliedModel: CLI } }) })
  env.llm.routes.clear()
  await env.rt.applyModel(env.rt.botOf('c')).catch(() => {})
  assert.equal(env.rt.botOf('c').appliedModel, CLI)
  assert.equal(env.rt.botOf('c').model, CLI)
})

test('a route a Bot runs on stays registered when its CLI is gone', async (t) => {
  const env = await start(t, { saved: team({ c: { id: 'c', name: 'Local', role: '', sessionId: 'c', createdAt: 3, model: 'local-devin-cli/default', appliedModel: 'local-devin-cli/default' } }) })
  await until(() => env.llm.routes.has('local-devin-cli'), 'the route of the Bot')
  assert.ok((await env.rt.catalog({ fresh: true })).some(entry => entry.ref === 'local-devin-cli/default'))
})

test('a Bot created by a Bot on a CLI does not take that CLI', async (t) => {
  const env = await start(t, { saved: { ...team(), bots: { ...team().bots, a: { ...team().bots.a, model: CLI, appliedModel: CLI } } } })
  await env.tool('create_bot', { name: 'Fresh', role: 'New', instructions: 'Help.' }, 'a')
  const fresh = Object.values(env.state().bots).find(bot => bot.name === 'Fresh')
  assert.equal(fresh.model, DS)
})

test('a short name does not reach a CLI, a full ref does', async (t) => {
  const env = await start(t)
  await assert.rejects(env.rt.resolveModel('default'), /not available/)
  assert.equal(await env.rt.resolveModel(CLI), CLI)
  await assert.rejects(env.rt.resolveModel('local-acp-fake/not-there'), /not available/)
})

// -----------------------------------------------------------------------------
// Opening a menu is not slow.

test('state, models and a model menu start no CLI; a local Bot\'s menu starts its own, once', async (t) => {
  const env = await start(t)
  await env.call('state')
  await env.call('models')
  await env.tool('list_bot_models', {}, 'a')
  assert.equal(env.startCount(), 0, 'no CLI starts for the ordinary paths')
  const first = await env.call('local-agent-models', { route: 'local-acp-fake' })
  assert.deepEqual(first.value.map(model => model.id), ['default', 'fake-large', 'fake-small'])
  assert.equal(env.startCount(), 1)
  const second = await env.call('local-agent-models', { route: 'local-acp-fake' })
  assert.deepEqual(second.value, first.value)
  assert.equal(env.startCount(), 1, 'the second look reads what the CLI said')
  // What it said is now in the catalog, and a route nobody serves is not asked.
  assert.ok((await env.rt.catalog()).some(entry => entry.ref === 'local-acp-fake/fake-large'))
  assert.deepEqual((await env.call('local-agent-models', { route: 'nope' })).value, [])
})

// -----------------------------------------------------------------------------
// The adapter.

const message = (id, text, source = { kind: 'user' }) => ({ id, role: 'user', content: [{ type: 'text', text }], source })

function adapterFor(t, records = {}) {
  const engines = []
  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    customAgents: () => [{ id: 'fake', name: 'Fake', command: 'x', args: [] }],
    findExecutable: path => path,
    spawnEngine: (kind, route, spec) => {
      const engine = new AcpEngine(route, { ...spec, command: process.execPath, args: [FIXTURE('fake-acp.mjs')] }, { findExecutable: path => path })
      engines.push(engine)
      return engine
    },
    usedModels: () => ['used-one'],
    record: sessionId => records[sessionId],
    saveRecord: (sessionId, record) => { records[sessionId] = record },
    presetFor: () => 'workspace-write',
    cwdFor: async () => mkdtempSync(join(tmpdir(), 'dsb-cwd-')),
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    toolsFor: () => [],
  })
  t.after(() => adapter.dispose())
  return { adapter, engines, records }
}
const send = async (adapter, sessionId, messages, extra = {}) => {
  let text = ''
  let finish
  for await (const chunk of adapter.stream({ provider: 'local-acp-fake', model: 'default', sessionId, messages, tools: [], signal: AbortSignal.timeout(30_000), ...extra })) {
    if (chunk.type === 'text-delta') text += chunk.text
    if (chunk.type === 'finish') finish = chunk.reason
  }
  return { text, finish }
}

test('listing a route lists what DS Bot knows and starts nothing', async (t) => {
  const { adapter, engines } = adapterFor(t)
  const models = await adapter.listModels('local-acp-fake')
  assert.deepEqual(models.map(model => model.id), ['default', 'used-one'])
  assert.equal(engines.length, 0)
})

test('a probe that fails is tried again, and one that worked is not', async (t) => {
  const { adapter } = adapterFor(t)
  const asked = []
  adapter.engine = () => ({
    listModels: async () => {
      asked.push('asked')
      if (asked.length === 1) throw new Error('not yet')
      return [{ id: 'real', name: 'Real' }]
    },
  })
  assert.deepEqual((await adapter.probeModels('local-acp-fake')).map(model => model.id), ['default', 'used-one'])
  assert.deepEqual((await adapter.probeModels('local-acp-fake')).map(model => model.id), ['default', 'real', 'used-one'])
  await adapter.probeModels('local-acp-fake')
  assert.equal(asked.length, 2)
})

test('two looks at once ask the CLI once', async (t) => {
  const { adapter } = adapterFor(t)
  let asked = 0
  adapter.engine = () => ({ listModels: async () => { asked += 1; await settle(); return [] } })
  await Promise.all([adapter.probeModels('local-acp-fake'), adapter.probeModels('local-acp-fake')])
  assert.equal(asked, 1)
})

test('another model reopens the same CLI session and loses nothing of the answer', async (t) => {
  const { adapter, records } = adapterFor(t)
  const first = await send(adapter, 's1', [message('m1', 'hello')])
  assert.match(first.text, /^ok: /)
  const cliSession = records.s1.cliSessionId
  const second = await send(adapter, 's1', [message('m1', 'hello'), message('m2', 'again')], { model: 'fake-large' })
  assert.match(second.text, /ok: again/)
  assert.equal(second.finish.kind, 'stop')
  assert.equal(records.s1.cliSessionId, cliSession)
  assert.equal(records.s1.model, 'fake-large')
  assert.equal(adapter.live.get('s1').model, 'fake-large')
})

test('a model the CLI does not take fails the turn and does not count as applied', async (t) => {
  const { adapter, records } = adapterFor(t)
  await assert.rejects(send(adapter, 's1', [message('m1', 'hello')], { model: 'not-there' }), (error) => {
    assert.equal(error.code, 'LOCAL_AGENT_MODEL')
    assert.match(error.message, /did not switch to the model not-there/)
    return true
  })
  assert.equal(adapter.live.get('s1')?.engineSession, undefined)
  assert.equal(records.s1?.model, undefined)
  // A model it takes works in the same Session.
  const next = await send(adapter, 's1', [message('m1', 'hello')], { model: 'fake-large' })
  assert.match(next.text, /^ok: [^]*hello$/)
  assert.equal(records.s1.model, 'fake-large')
})

test('the process stopped for a reopen does not take the new one down', async (t) => {
  const { adapter } = adapterFor(t)
  await send(adapter, 's1', [message('m1', 'hello')])
  await send(adapter, 's1', [message('m1', 'hello'), message('m2', 'two')], { model: 'fake-large' })
  await new Promise(resolve => setTimeout(resolve, 200))
  const third = await send(adapter, 's1', [message('m1', 'hello'), message('m2', 'two'), message('m3', 'three')], { model: 'fake-large' })
  assert.match(third.text, /ok: three/)
})

test('a model change waits for the turn that runs', async (t) => {
  const { adapter } = adapterFor(t)
  const ended = send(adapter, 's1', [message('m1', 'hang')])
  await until(() => adapter.live.get('s1')?.state === 'running', 'the turn')
  const live = adapter.live.get('s1')
  assert.equal(await adapter.liveFor({ sessionId: 's1', provider: 'local-acp-fake', model: 'fake-large' }), live)
  await adapter.closeSession('s1')
  assert.equal(adapter.live.has('s1'), false)
  await Promise.race([ended, settle()])
})

test('closing a Session answers what its CLI waits on and lets the process go', async (t) => {
  const { adapter, engines, records } = adapterFor(t)
  const first = adapter.stream({ provider: 'local-acp-fake', model: 'default', sessionId: 's1', messages: [message('m1', 'ask-permission')], tools: [], signal: AbortSignal.timeout(30_000) })
  for await (const chunk of first) if (chunk.type === 'finish') assert.equal(chunk.reason.kind, 'tool-calls')
  assert.equal(adapter.live.get('s1').pending.size, 1)
  const child = engines[0].child
  const exited = child.exitCode !== null || child.signalCode !== null
    ? Promise.resolve()
    : new Promise((resolve) => {
      const done = () => { child.off('exit', done); child.off('close', done); resolve() }
      child.once('exit', done)
      child.once('close', done)
    })
  await adapter.closeSession('s1', 'moved on')
  assert.equal(adapter.live.has('s1'), false)
  assert.equal(engines[0].child, undefined)
  if (!child.killed && child.exitCode === null && child.signalCode === null) {
    let timer
    try {
      await Promise.race([
        exited,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('child process did not exit after closeSession')), 5_000)
          timer.unref?.()
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }
  assert.ok(child.killed || child.exitCode !== null || child.signalCode !== null, 'CLI child process should be terminated or exited')
  // The record stays, so opening that part again resumes the CLI session.
  assert.ok(records.s1.cliSessionId)
})

test('a fresh CLI session gets a long handoff word for word', async (t) => {
  const { adapter } = adapterFor(t)
  const prompts = []
  const prompt = AcpEngine.prototype.prompt
  t.after(() => { AcpEngine.prototype.prompt = prompt })
  AcpEngine.prototype.prompt = function (session, blocks, options) {
    prompts.push(blocks.map(block => block.text).join(''))
    return prompt.call(this, session, blocks, options)
  }
  const long = `[Handoff · part 2]\n${'x'.repeat(40_000)}\nthe end`
  const old = Array.from({ length: 20 }, (_, index) => message(`o${index}`, `old ${index} ${'y'.repeat(3000)}`))
  await send(adapter, 's1', [message('h', long, { kind: 'ds-bot', handoff: true }), ...old, message('m1', 'and now')])
  assert.ok(prompts[0].includes(long), 'the handoff is whole')
  assert.ok(prompts[0].endsWith('User: and now'), 'the latest input is last')
  assert.ok(prompts[0].length < long.length + 30_000, 'the rest keeps its window')
})

// -----------------------------------------------------------------------------
// Sign-in.

test('the sign-in check gives only yes, no or unknown', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-signin-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const script = (name, line) => {
    const path = join(dir, name)
    writeFileSync(path, `#!/bin/sh\necho '${line}'\n`)
    chmodSync(path, 0o755)
    return path
  }
  const check = { args: [] }
  if (process.platform !== 'win32') {
    assert.equal(await probeSignIn(script('in', 'Logged in using ChatGPT'), check), true)
    assert.equal(await probeSignIn(script('out', 'Not logged in.'), check), false)
    assert.equal(await probeSignIn(script('odd', 'token: secret-value'), check), null)
  }
  assert.equal(await probeSignIn(join(dir, 'missing'), check), null)
  assert.equal(await probeSignIn('x', undefined), null)
  // A credential file says yes; its absence says nothing; its content never leaves.
  mkdirSync(join(dir, '.tool'))
  writeFileSync(join(dir, '.tool', 'auth.json'), '{"token":"secret-value"}')
  assert.equal(await probeSignIn('x', { file: ['.tool', 'auth.json'] }, { home: dir }), true)
  assert.equal(await probeSignIn('x', { file: ['.tool', 'none.json'] }, { home: dir }), null)
})

// -----------------------------------------------------------------------------
// The form and the menus.

const CATALOG = [
  { ref: 'ds/flash', provider: 'ds', id: 'flash', name: 'Flash' },
  { ref: 'ds/nokey', provider: 'ds', id: 'nokey', name: 'No key', needsKey: true },
  { ref: 'local-devin-cli/default', provider: 'local-devin-cli', id: 'default', name: 'CLI default' },
  { ref: 'local-codex-cli/default', provider: 'local-codex-cli', id: 'default', name: 'CLI default' },
  { ref: 'local-codex-cli/gpt', provider: 'local-codex-cli', id: 'gpt', name: 'GPT' },
  { ref: 'local-acp-x/default', provider: 'local-acp-x', id: 'default', name: 'CLI default' },
]

test('a menu lists only what its Bot may pick', () => {
  const refs = ref => modelsFor(CATALOG, ref).map(model => model.ref)
  assert.deepEqual(refs('ds/flash'), ['ds/flash', 'ds/nokey'])
  assert.deepEqual(refs(undefined), ['ds/flash', 'ds/nokey'])
  assert.deepEqual(refs('local-codex-cli/gpt'), ['local-codex-cli/default', 'local-codex-cli/gpt'])
  assert.deepEqual(refs('local-acp-x/default'), ['local-acp-x/default'])
  assert.deepEqual(modelsFor(undefined, 'ds/flash'), [])
})

test('the form never starts on a local agent', () => {
  assert.equal(startModel({ models: CATALOG, prefs: { defaultBotModel: 'local-codex-cli/gpt' }, defaultModel: 'local-devin-cli/default' }), 'ds/flash')
  assert.equal(startModel({ models: CATALOG.filter(model => model.provider !== 'ds') }), '')
})

test('a new local Bot wears its CLI\'s logo only when it has no look of its own', () => {
  const look = { shape: 'whale', color: 'blue' }
  const worn = createPayload({ name: 'A', look, image: null, model: 'local-codex-cli/gpt' })
  assert.equal(worn.avatar.image, agentAvatar('local-codex-cli').image)
  const own = createPayload({ name: 'B', look, image: null, model: 'local-codex-cli/gpt', ownLook: true })
  assert.equal(own.avatar.image, undefined)
  const photo = createPayload({ name: 'C', look, image: 'data:image/png;base64,AA', model: 'local-codex-cli/gpt' })
  assert.equal(photo.avatar.image, 'data:image/png;base64,AA')
  assert.equal(createPayload({ name: 'D', look, image: null, model: 'ds/flash' }).avatar.image, undefined)
})

test('a Bot wearing its old CLI\'s logo changes it along; its own picture stays', () => {
  const logo = agentAvatar('local-codex-cli').image
  const wearing = { engine: 'local-codex-cli', avatar: { shape: 'whale', image: logo } }
  assert.deepEqual(avatarAfter(wearing, 'ds/flash'), { avatar: { shape: 'whale' } })
  assert.deepEqual(avatarAfter({ engine: 'local-codex-cli', avatar: { image: logo } }, 'ds/flash'), { avatar: null })
  assert.equal(avatarAfter(wearing, 'local-devin-cli/default').avatar.image, agentAvatar('local-devin-cli').image)
  assert.deepEqual(avatarAfter({ engine: 'local-codex-cli', avatar: { image: 'data:image/png;base64,AA' } }, 'ds/flash'), {})
  assert.deepEqual(avatarAfter({ avatar: { shape: 'whale' } }, 'local-codex-cli/default'), {})
})

test('the confirmation says what the change does to this Bot', () => {
  const roster = { rooms: [{ members: ['b'] }, { members: ['b', 'a'] }, { members: ['a'] }] }
  const plain = runModeNotes({ bot: { id: 'c' }, roster, target: 'ds/flash' })
  assert.equal(plain.length, 2)
  assert.match(plain[0], /^Its own chat starts/)
  const full = runModeNotes({ bot: { id: 'b', capabilities: ['x'], private: true }, roster, target: 'local-codex-cli/default', agent: { name: 'Codex', signedIn: false } })
  assert.match(full[0], /2 group chats/)
  assert.ok(full.some(note => /MCP servers and skills/.test(note)))
  assert.ok(full.some(note => /Codex is not signed in/.test(note)))
  assert.ok(full.some(note => /privacy rules/.test(note)))
  const toModel = runModeNotes({ bot: { id: 'b', capabilities: ['x'], private: true }, roster, target: 'ds/flash' })
  assert.equal(toModel.length, 2)
})

// The page reads the run mode from the route's prefix, so a model of DSH's own
// OpenCode provider is not shown as a local agent (#1059).
test('only prefixed routes count as local agents on the page', () => {
  assert.equal(isLocalRoute('opencode/glm-5'), false)
  assert.equal(isLocalRoute('local-opencode/default'), true)
  assert.deepEqual(badgeOf('local-codex-cli'), ['CX', 'green'])
  assert.deepEqual(badgeOf('local-acp-a1'), ['AC', 'rose'])
  assert.equal(badgeOf('codex-cli'), undefined)
})

// Independent synthetic controls; appended only in review test overlay.
test('independent: retrying desired model during an actual old-route turn waits', async t => {
  const env = await start(t)
  await env.rt.syncModels()
  // Simulate a previously recorded preference with a partial/failed selection:
  // the actual physical run is still native, despite the desired CLI preference.
  const bot = env.rt.botOf('b')
  bot.model = CLI
  bot.appliedModel = DS
  env.lastRoute.set('b', { provider: 'ds', model: 'flash' })
  const old = env.agentOf('b')
  old.status = 'running'
  const before = env.selected.length
  const result = await env.call('update-bot', { id: 'b', model: CLI, changeEngine: true })
  assert.equal(result.ok, true)
  assert.deepEqual(env.selected.slice(before).filter(([id]) => id === 'b'), [], 'no new physical model selection during old-route turn')
  assert.equal(bot.appliedModel, DS)
  assert.equal(bot.pendingModelChange?.status, 'waiting')
  old.status = 'idle'
})

test('independent: startup sync cannot advance a persisted applying switch past a recovered card', async t => {
  const saved = team()
  saved.bots.b.model = CLI
  saved.bots.b.appliedModel = DS
  // Crash after route preference is saved but before physical selectModel is confirmed.
  saved.bots.b.pendingModelChange = { patch: { model: CLI, changeEngine: true }, status: 'applying', requestedAt: 1 }
  saved.questions.b = { id: 'retained-question', callId: 'retained-call', question: 'Synthetic?' }
  const env = await start(t, { saved })
  env.lastRoute.set('b', { provider: 'ds', model: 'flash' })
  await env.rt.syncModels()
  assert.equal(env.rt.state.questions.b.callId, 'retained-call')
  assert.equal(env.rt.botOf('b').pendingModelChange?.status, 'applying')
  assert.equal(env.rt.botOf('b').appliedModel, DS, 'startup sync must not advance the held old route')
  assert.ok(!env.selected.some(([id, ref]) => id === 'b' && ref === CLI), 'held physical session must not select CLI')
})

test('independent: latest superseding pick waits for actual suspended ACP prompt to stop', async t => {
  const env = await start(t, { saved: team({ b: { ...team().bots.b, model: CLI, appliedModel: CLI } }) })
  env.lastRoute.set('b', { provider: 'local-acp-fake', model: 'default' })
  const adapter = env.llm.routes.get('local-acp-fake')
  // The synthetic approval peer does not consume team MCP; no listener is needed.
  adapter.ensureMcp = async () => undefined
  const first = message('independent-1', 'ask-permission')
  const suspended = await send(adapter, 'b', [first])
  assert.equal(suspended.finish.kind, 'tool-calls')
  assert.equal(env.rt.localAgentBusy('b'), true)
  await env.call('update-bot', { id: 'b', model: CLI2, changeEngine: true })
  await env.call('update-bot', { id: 'b', model: DS, changeEngine: true })
  assert.equal(env.rt.botOf('b').pendingModelChange.patch.model, DS)
  assert.equal(env.rt.botOf('b').appliedModel, CLI)
  await env.rt.closeLocalAgentSession('b', 'explicit synthetic stop')
  await until(() => env.rt.botOf('b').model === DS && env.rt.botOf('b').pendingModelChange === undefined, 'latest selection')
  assert.ok(!env.selected.some(([id, ref]) => id === 'b' && ref === CLI2))
})

test('independent: partial desired/applied mismatch cannot displace actual suspended ACP', async t => {
  const env = await start(t, { saved: team({ b: { ...team().bots.b, model: CLI, appliedModel: CLI } }) })
  await env.rt.syncModels()
  env.lastRoute.set('b', { provider: 'local-acp-fake', model: 'default' })
  const adapter = env.llm.routes.get('local-acp-fake')
  adapter.ensureMcp = async () => undefined
  const first = message('independent-2', 'ask-permission')
  const suspended = await send(adapter, 'b', [first])
  assert.equal(suspended.finish.kind, 'tool-calls')
  assert.equal(env.rt.localAgentBusy('b'), true)
  const bot = env.rt.botOf('b')
  // A partial selection witness: the requested destination is native but the
  // real old synthetic ACP operation still owns the pending approval.
  bot.model = DS
  const before = env.selected.length
  const result = await env.call('update-bot', { id: 'b', model: DS })
  assert.equal(result.ok, true)
  assert.equal(env.rt.localAgentBusy('b'), true)
  assert.deepEqual(env.selected.slice(before).filter(([id]) => id === 'b'), [], 'no physical route change during real suspended synthetic ACP')
  assert.equal(bot.appliedModel, CLI)
  assert.equal(bot.pendingModelChange?.status, 'waiting')
})

test('independent: applying recovery owns every physical selection and keeps the old card route', async t => {
  const saved = team({ b: { ...team().bots.b, model: DS, appliedModel: CLI, tasks: [{ id: 'task-1', sessionId: 'bt', status: 'running' }] } })
  saved.bots.b.pendingModelChange = { patch: { model: DS, changeEngine: true }, status: 'applying', requestedAt: 1 }
  saved.questions.b = { id: 'retained-question', callId: 'retained-call', question: 'Synthetic?' }
  const env = await start(t, { saved })
  const bot = env.rt.botOf('b')
  for (const id of ['b', 'gb', 'gb2', 'bt']) env.lastRoute.set(id, { provider: 'local-acp-fake', model: 'default' })
  const before = env.selected.length
  await env.rt.syncModels()
  await env.rt.applyModel(bot, { force: true, requireAll: true })
  await env.rt.reapplyModel(bot, 'b')
  await env.rt.retryModel('b')
  env.rt.dropCatalog()
  await env.rt.syncModels()
  assert.deepEqual(env.selected.slice(before).filter(([id]) => ['b', 'gb', 'gb2', 'bt'].includes(id)), [])
  assert.equal(await env.rt.desiredModel(bot), CLI)
  assert.equal(env.rt.engineOfBot(bot), 'local-acp-fake')
  assert.equal(env.rt.isLocalAgentSession('b'), true)
  assert.equal(await env.preStep('b', [], 2, { provider: 'local-acp-fake', model: 'default' }), 'next')
  assert.equal(env.rt.state.questions.b.callId, 'retained-call')
  assert.equal(bot.appliedModel, CLI)
  // A persisted 'applying' record is not a live selection capability.
  await env.rt.applyModel(bot, { force: true, pendingModelChange: bot.pendingModelChange })
  await assert.rejects(env.rt.selectSessionModel('b', { provider: 'ds', model: 'flash' }, { force: true }), /safe turn boundary/)
  assert.deepEqual(env.selected.slice(before).filter(([id]) => id === 'b'), [])
  delete env.rt.state.questions.b
  await until(() => bot.pendingModelChange === undefined && bot.appliedModel === DS, 'recovered pending selection')
  assert.ok(env.selected.some(([id, ref]) => id === 'b' && ref === DS))
})

test('independent: same desired destination waits for a partially selected group session', async t => {
  const env = await start(t)
  await env.rt.syncModels()
  const bot = env.rt.botOf('b')
  env.agentOf('gb').status = 'running'
  env.lastRoute.set('gb', { provider: 'local-acp-fake', model: 'default' })
  const before = env.selected.length
  const result = await env.call('update-bot', { id: 'b', model: DS })
  assert.equal(result.ok, true)
  assert.equal(bot.pendingModelChange?.status, 'waiting')
  assert.deepEqual(env.selected.slice(before), [])
  env.agentOf('gb').status = 'idle'
  await until(() => bot.pendingModelChange === undefined, 'group part became idle')
})

test('independent: a partially applied member ACP card keeps its physical route and exact answer', async t => {
  const env = await start(t)
  await env.rt.syncModels()
  env.lastRoute.set('gb', { provider: 'local-acp-fake', model: 'default' })
  const adapter = env.llm.routes.get('local-acp-fake')
  adapter.ensureMcp = async () => undefined
  const first = message('member-input', 'ask-permission')
  const options = { provider: 'local-acp-fake', model: 'default', sessionId: 'gb', tools: [], signal: AbortSignal.timeout(15_000) }
  let card
  for await (const chunk of adapter.stream({ ...options, messages: [first] })) {
    if (chunk.type === 'block-end' && chunk.block?.name === 'approve_agent_action') card = chunk.block
  }
  assert.ok(card)
  assert.equal(env.rt.localAgentBusy('gb'), true)
  const before = env.selected.length
  assert.equal((await env.call('update-bot', { id: 'b', model: DS })).ok, true)
  assert.equal(env.rt.botOf('b').pendingModelChange?.status, 'waiting')
  assert.equal(env.rt.isLocalAgentSession('gb'), true)
  assert.equal(await env.preStep('gb', [], 2, { provider: 'local-acp-fake', model: 'default' }), 'next')
  assert.deepEqual(env.selected.slice(before), [])
  const answer = { id: 'member-answer', role: 'tool', content: [{ type: 'text', text: 'denied' }], toolCallId: card.id, isError: true, source: { kind: 'tool', callId: card.id } }
  let finish
  for await (const chunk of adapter.stream({ ...options, messages: [first, answer] })) if (chunk.type === 'finish') finish = chunk.reason
  assert.equal(finish.kind, 'stop')
  await until(() => env.rt.botOf('b').pendingModelChange === undefined, 'member card answered before model selection')
  assert.equal(env.rt.botOf('b').appliedModel, DS)
})

test('independent: persisted in-flight change recovers under the boundary and rolls back a partial failure', async t => {
  const initial = await start(t)
  await initial.rt.syncModels()
  let applyingSnapshot
  const select = initial.ctx.sessionController.selectModel
  initial.ctx.sessionController.selectModel = async request => {
    if (request.sessionId === 'b' && request.provider === 'local-acp-fake') applyingSnapshot = initial.state()
    return select(request)
  }
  assert.equal((await initial.call('update-bot', { id: 'b', model: CLI, changeEngine: true })).ok, true)
  assert.equal(applyingSnapshot.bots.b.pendingModelChange.status, 'applying')
  assert.equal(applyingSnapshot.bots.b.model, CLI)
  assert.equal(applyingSnapshot.bots.b.appliedModel, DS)
  assert.equal(applyingSnapshot.bots.b.pendingModelChange.previousRoute.model, DS)
  // Reconstruct the host from the exact state observed before the first write.
  applyingSnapshot.questions.b = { id: 'recovered', callId: 'recovered-call', question: 'Synthetic?' }
  const recovered = await start(t, { saved: applyingSnapshot })
  const bot = recovered.rt.botOf('b')
  await recovered.rt.syncModels()
  assert.equal(bot.appliedModel, DS)
  assert.ok(!recovered.selected.some(([id, ref]) => id === 'b' && ref === CLI))
  const resumedSelect = recovered.ctx.sessionController.selectModel
  recovered.ctx.sessionController.selectModel = async request => {
    if (request.sessionId === 'gb' && request.provider === 'local-acp-fake') throw new Error('synthetic partial failure')
    return resumedSelect(request)
  }
  delete recovered.rt.state.questions.b
  await until(() => bot.pendingModelChange?.status === 'failed', 'failed recovered selection')
  assert.equal(bot.model, DS)
  assert.equal(bot.appliedModel, DS)
  for (const id of ['b', 'gb', 'gb2']) assert.equal(recovered.selected.filter(([sid]) => sid === id).at(-1)[1], DS)
  const before = recovered.selected.length
  await recovered.rt.reapplyModel(bot, 'gb')
  recovered.rt.dropCatalog()
  await recovered.rt.syncModels()
  assert.deepEqual(recovered.selected.slice(before).filter(([id]) => ['b', 'gb', 'gb2'].includes(id)), [])
  assert.equal(bot.pendingModelChange.status, 'failed')
})

test('independent: a verified idle same-model request makes no physical selection write', async t => {
  const env = await start(t)
  await env.rt.syncModels()
  for (const id of ['b', 'gb', 'gb2']) env.agentOf(id).model = { current: () => ({ provider: 'ds', model: 'flash' }) }
  const before = env.selected.length
  const result = await env.call('update-bot', { id: 'b', model: DS })
  assert.equal(result.ok, true)
  assert.equal(env.rt.botOf('b').pendingModelChange, undefined)
  assert.deepEqual(env.selected.slice(before).filter(([id]) => ['b', 'gb', 'gb2'].includes(id)), [])
})

// Combined SSR/receipt integration controls.
test('combined same desired ACP retry preserves queued native receipt boundary', async t => {
  const env = await start(t)
  env.lastRoute.set('b', { provider: 'ds', model: 'flash' })
  const old = env.agentOf('b')
  old.status = 'running'
  const normal = old.followup.bind(old)
  old.followup = message => { normal(message); old.inbox.nextTurn.push(message) }
  const key = 'native-before-switch-retry', id = `reply:${key}`
  const work = env.rt.openWork(key, { from: 'b', to: 'a', goal: 'Synthetic queued result' })
  assert.equal(answerSender(env.rt, 'a', { senderSessionId: 'b', exchangeId: key, workRef: work.ref }, 'RESULT-NATIVE-BEFORE-SWITCH'), true)
  await until(() => old.inbox.nextTurn.some(message => message.source?.exchangeId === id), 'native peer result queued')
  assert.equal(env.rt.coordination.getExternalReceipt(id), undefined)
  assert.equal(env.rt.coordination.deliveryStatus(id), 'enqueued')
  let beforeMove
  const forward = env.rt.followEngine
  env.rt.followEngine = botId => {
    beforeMove = env.rt.coordination.getExternalReceipt(id)
    return forward(botId)
  }
  // Preference already persisted, but the actual old native part still owns the turn.
  const bot = env.rt.botOf('b')
  bot.model = CLI
  const priorSelections = env.selected.length
  const result = await env.call('update-bot', { id: 'b', model: CLI })
  assert.deepEqual(env.selected.slice(priorSelections), [])
  assert.equal(bot.appliedModel, DS)
  assert.equal(env.rt.coordination.getExternalReceipt(id), undefined)
  assert.equal(result.ok, true)
  assert.equal(env.state().bots.b.pendingModelChange.status, 'waiting')
  old.status = 'idle'
  await until(() => env.archived.some(([sid]) => sid === 'b'), 'old part retired')
  assert.equal(beforeMove?.status, 'awaiting_host', 'receipt is durable before maintenance permits intake or part transfer')
  assert.equal(beforeMove.payload.sessionId, 'b')
  const dest = env.state().bots.b.sessionId
  const moved = env.agentOf(dest).calls.filter(([, message]) => message.source?.exchangeId === id)
  assert.equal(moved.length, 1)
  const message = moved[0][1]
  assert.ok(message.source.externalPeerReceipt)
  const before = env.rt.coordination.getExternalReceipt(id)
  assert.equal(before.status, 'awaiting_host')
  assert.equal(before.payload.sessionId, dest)
  assert.equal(before.payload.messageId, message.id)
  assert.equal(before.payload.route, 'local-acp-fake')
  for (const listener of env.ctx.listeners.get('session/event') ?? []) {
    if (listener.length >= 2) listener({ id: dest }, { type: 'user/message', data: message })
  }
  const row = env.rt.coordination.getExternalReceipt(id)
  assert.equal(row.status, 'pending')
  assert.equal(row.payload.hostSessionId, dest)
  // The current coordination owner waits for all cold/live copies to be flushed.
  await until(() => env.rt.coordination.deliveryStatus(id) === 'consumed', 'durable guarded host settlement')
  assert.equal(env.rt.coordination.deliveryStatus(id), 'consumed')
  assert.equal(env.rt.state.works?.[key], undefined)
})

test('combined restored applying intent waits for card and registers queued native receipt', async t => {
  const saved = team()
  saved.bots.b.model = CLI
  saved.bots.b.appliedModel = DS
  saved.bots.b.pendingModelChange = { patch: { model: CLI, changeEngine: true }, status: 'applying', requestedAt: 1 }
  saved.questions.b = { id: 'synthetic-old-card', callId: 'old-call', question: 'Synthetic?' }
  const env = await start(t, { saved })
  env.lastRoute.set('b', { provider: 'ds', model: 'flash' })
  const old = env.agentOf('b')
  old.status = 'running'
  const normal = old.followup.bind(old)
  old.followup = message => { normal(message); old.inbox.nextTurn.push(message) }
  const key = 'native-before-switch-restored', id = `reply:${key}`
  const work = env.rt.openWork(key, { from: 'b', to: 'a', goal: 'Synthetic queued result' })
  assert.equal(answerSender(env.rt, 'a', { senderSessionId: 'b', exchangeId: key, workRef: work.ref }, 'RESULT-NATIVE-BEFORE-SWITCH'), true)
  await until(() => old.inbox.nextTurn.some(message => message.source?.exchangeId === id), 'native peer result queued')
  assert.equal(env.rt.coordination.getExternalReceipt(id), undefined)
  assert.equal(env.rt.coordination.deliveryStatus(id), 'enqueued')
  let beforeMove
  const forward = env.rt.followEngine
  env.rt.followEngine = botId => {
    beforeMove = env.rt.coordination.getExternalReceipt(id)
    return forward(botId)
  }
  const priorSelections = env.selected.length
  await env.rt.syncModels()
  assert.equal(env.rt.botOf('b').appliedModel, DS)
  assert.ok(!env.selected.slice(priorSelections).some(([sid]) => ['b','gb','gb2'].includes(sid)))
  assert.equal(env.rt.state.questions.b.callId, 'old-call')
  assert.equal(env.rt.coordination.getExternalReceipt(id), undefined)
  old.status = 'idle'
  delete env.rt.state.questions.b
  await until(() => env.archived.some(([sid]) => sid === 'b'), 'old part retired')
  assert.equal(beforeMove?.status, 'awaiting_host', 'receipt is durable before maintenance permits intake or part transfer')
  assert.equal(beforeMove.payload.sessionId, 'b')
  const dest = env.state().bots.b.sessionId
  const moved = env.agentOf(dest).calls.filter(([, message]) => message.source?.exchangeId === id)
  assert.equal(moved.length, 1)
  const message = moved[0][1]
  assert.ok(message.source.externalPeerReceipt)
  const before = env.rt.coordination.getExternalReceipt(id)
  assert.equal(before.status, 'awaiting_host')
  assert.equal(before.payload.sessionId, dest)
  assert.equal(before.payload.messageId, message.id)
  assert.equal(before.payload.route, 'local-acp-fake')
  for (const listener of env.ctx.listeners.get('session/event') ?? []) {
    if (listener.length >= 2) listener({ id: dest }, { type: 'user/message', data: message })
  }
  const row = env.rt.coordination.getExternalReceipt(id)
  assert.equal(row.status, 'pending')
  assert.equal(row.payload.hostSessionId, dest)
  // The current coordination owner waits for all cold/live copies to be flushed.
  await until(() => env.rt.coordination.deliveryStatus(id) === 'consumed', 'durable guarded host settlement')
  assert.equal(env.rt.coordination.deliveryStatus(id), 'consumed')
  assert.equal(env.rt.state.works?.[key], undefined)
})

test('combined same desired native retry keeps old ACP receipt and card owner', async t => {
  const action = 'complete'
  const env = await start(t, { saved: team({ b: { ...team().bots.b, model: CLI, appliedModel: CLI } }) })
  env.lastRoute.set('b', { provider: 'local-acp-fake', model: 'default' })
  const adapter = env.llm.routes.get('local-acp-fake')
  // Actual synthetic stdio ACP, card and adapter; only the unused network MCP
  // listener is omitted for the strict socket-free diagnostic gate.
  adapter.ensureMcp = async () => undefined
  const first = message('initial-card', 'ask-permission')
  const options = { provider: 'local-acp-fake', model: 'default', sessionId: 'b', tools: [], signal: AbortSignal.timeout(10000) }
  let card
  let finish
  for await (const chunk of adapter.stream({ ...options, messages: [first] })) {
    if (chunk.type === 'block-end' && chunk.block?.name === 'approve_agent_action') card = chunk.block
    if (chunk.type === 'finish') finish = chunk.reason
  }
  assert.equal(finish.kind, 'tool-calls')
  assert.ok(card)
  const bot = env.rt.botOf('b')
  bot.model = DS
  const before = env.selected.length
  assert.equal((await env.call('update-bot', { id: 'b', model: DS })).ok, true)
  assert.deepEqual(env.selected.slice(before), [])
  assert.equal(bot.appliedModel, CLI)
  const key = 'switch-card-mismatch', id = `reply:${key}`
  const work = env.rt.openWork(key, { from: 'b', to: 'a', goal: 'Synthetic result while approval waits' })
  assert.equal(answerSender(env.rt, 'a', { senderSessionId: 'b', exchangeId: key, workRef: work.ref }, 'RESULT-WHILE-SWITCH-WAITS'), true)
  await until(() => env.agentOf('b').calls.some(([, msg]) => msg.source?.exchangeId === id), 'waking peer result')
  const received = env.agentOf('b').calls.find(([, msg]) => msg.source?.exchangeId === id)[1]
  for (const listener of env.ctx.listeners.get('session/event') ?? []) {
    if (listener.length >= 2) listener({ id: 'b' }, { type: 'user/message', data: received })
  }
  assert.equal(env.rt.coordination.getExternalReceipt(id).status, 'pending')
  assert.equal(env.rt.localAgentBusy('b'), true)
  await assert.rejects(send(adapter, 'b', [first, received]), error => error.code === 'LOCAL_AGENT_BUSY')
  await new Promise(resolve => setTimeout(resolve, 1100))
  assert.equal(env.state().bots.b.pendingModelChange.status, 'waiting')
  assert.equal(env.state().bots.b.appliedModel, CLI)
  if (action === 'complete') {
    const answer = { id: 'decision', role: 'tool', content: [{ type: 'text', text: 'denied' }], toolCallId: card.id, isError: true, source: { kind: 'tool', callId: card.id } }
    const completed = await send(adapter, 'b', [first, received, answer])
    assert.equal(completed.finish.kind, 'stop')
    assert.equal(env.rt.coordination.getExternalReceipt(id).status, 'confirmed')
  } else {
    await env.rt.closeLocalAgentSession('b', 'synthetic explicit stop')
    assert.equal(env.rt.coordination.getExternalReceipt(id).status, 'pending')
  }
  await until(() => env.state().bots.b.model === DS && env.state().bots.b.pendingModelChange === undefined, 'safe native selection')
  await until(() => env.archived.some(([sid]) => sid === 'b'), 'old ACP part archived')
  const dest = env.state().bots.b.sessionId
  env.rt.observeExternalReceiptRoute(dest, 'ds')
  assert.equal(env.rt.coordination.getExternalReceipt(id).status, action === 'complete' ? 'confirmed' : 'held')
  assert.equal(env.rt.coordination.deliveryStatus(id), 'consumed')
  assert.equal(env.agentOf('b').calls.filter(([, msg]) => msg.source?.exchangeId === id).length, 1)
  assert.equal(env.agentOf(dest).calls.filter(([, msg]) => msg.source?.exchangeId === id).length, 0)
})


// Independent review controls for recovery of the legacy desired/applied mismatch
// without a pendingModelChange record (e.g. the prior application format).
test('final review: ordinary sync cannot advance legacy desired ACP while native turn runs', async t => {
  const env = await start(t)
  await env.rt.syncModels()
  const bot = env.rt.botOf('b')
  env.lastRoute.set('b', { provider: 'ds', model: 'flash' })
  env.agentOf('b').status = 'running'
  bot.model = CLI
  assert.equal(bot.appliedModel, DS)
  assert.equal(bot.pendingModelChange, undefined)
  const before = env.selected.length
  await env.rt.syncModels()
  assert.deepEqual(env.selected.slice(before).filter(([id]) => id === 'b'), [], 'ordinary sync must leave the actual running native route alone')
  assert.equal(bot.appliedModel, DS)
})

test('final review: ordinary sync cannot advance legacy desired native route while old ACP card waits', async t => {
  const env = await start(t, { saved: team({ b: { ...team().bots.b, model: CLI, appliedModel: CLI } }) })
  await env.rt.syncModels()
  env.lastRoute.set('b', { provider: 'local-acp-fake', model: 'default' })
  const adapter = env.llm.routes.get('local-acp-fake')
  adapter.ensureMcp = async () => undefined
  const first = message('final-review-card', 'ask-permission')
  const suspended = await send(adapter, 'b', [first])
  assert.equal(suspended.finish.kind, 'tool-calls')
  assert.equal(env.rt.localAgentBusy('b'), true)
  const bot = env.rt.botOf('b')
  bot.model = DS
  assert.equal(bot.appliedModel, CLI)
  assert.equal(bot.pendingModelChange, undefined)
  const before = env.selected.length
  await env.rt.syncModels()
  assert.equal(env.rt.localAgentBusy('b'), true)
  assert.deepEqual(env.selected.slice(before).filter(([id]) => id === 'b'), [], 'ordinary sync must not write native model while actual ACP approval remains suspended')
  assert.equal(bot.appliedModel, CLI)
})

test('final review: startup sync fences a saved legacy partial selection without intent', async t => {
  const saved = team({ b: { ...team().bots.b, model: CLI, appliedModel: DS } })
  saved.questions.b = { id: 'legacy-question', callId: 'legacy-call', question: 'Synthetic?' }
  const env = await start(t, { saved })
  env.lastRoute.set('b', { provider: 'ds', model: 'flash' })
  await env.rt.syncModels()
  assert.equal(env.rt.state.questions.b.callId, 'legacy-call')
  assert.ok(!env.selected.some(([id, ref]) => id === 'b' && ref === CLI), 'legacy saved mismatch with recovered card must not write destination')
  assert.equal(env.rt.botOf('b').appliedModel, DS)
})

for (const [oldRef, nextRef] of [[DS, CLI], [CLI, DS]]) {
  test(`legacy route matrix: ${oldRef} -> ${nextRef} is held across every ordinary selection entry`, async t => {
    const env = await start(t, { saved: team({ b: { ...team().bots.b, model: oldRef, appliedModel: oldRef } }) })
    await env.rt.syncModels()
    const bot = env.rt.botOf('b')
    const [oldProvider, oldModel] = oldRef.split('/')
    const [newProvider, newModel] = nextRef.split('/')
    env.agentOf('b').model = { current: () => ({ provider: oldProvider, model: oldModel }) }
    env.agentOf('b').status = 'running'
    env.lastRoute.set('b', { provider: oldProvider, model: oldModel })
    bot.model = nextRef
    const before = env.selected.length
    assert.equal(await env.rt.desiredModel(bot), oldRef, 'effective route before sync')
    assert.equal(env.rt.localAgentOf(bot), oldRef === CLI ? CLI : undefined)
    await assert.rejects(env.rt.selectSessionModel('b', { provider: newProvider, model: newModel }, { force: true }), /safe turn boundary/)
    assert.equal(bot.pendingModelChange?.status, 'failed')
    assert.equal(env.state().bots.b.pendingModelChange?.status, 'failed')
    await env.rt.applyModel(bot, { force: true, requireAll: true })
    await env.rt.reapplyModel(bot, 'b')
    await env.rt.retryModel('b')
    env.rt.dropCatalog()
    await env.rt.syncModels()
    assert.deepEqual(env.selected.slice(before).filter(([id]) => ['b', 'gb', 'gb2'].includes(id)), [])
    assert.equal(bot.appliedModel, oldRef)
    env.agentOf('b').status = 'idle'
    await env.rt.syncModels()
    assert.equal(bot.pendingModelChange?.status, 'failed', 'idle alone cannot authorize a legacy destination')
    const result = await env.call('update-bot', { id: 'b', model: nextRef, changeEngine: true })
    assert.equal(result.ok, true, JSON.stringify(result))
    await until(() => bot.pendingModelChange === undefined && bot.appliedModel === nextRef, 'explicitly confirmed model selection')
  })
}

for (const sessionId of ['gb', 'bt']) {
  test(`legacy route matrix: actual ${sessionId} engine disagreement blocks ordinary sync for the whole Bot`, async t => {
    const env = await start(t)
    await env.rt.syncModels()
    const bot = env.rt.botOf('b')
    // This is a live task, not an interrupted pre-start thread that recovery may close.
    bot.tasks = [{ id: 'task-1', title: 'Synthetic work', sessionId: 'bt', status: 'running' }]
    env.rt.taskOwners.set('bt', { botId: 'b', taskId: 'task-1' })
    const old = { provider: 'local-acp-fake', model: 'default' }
    env.agentOf(sessionId).model = { current: () => old }
    env.agentOf(sessionId).status = 'running'
    env.lastRoute.set(sessionId, old)
    env.rt.state.sessionModelSelections ??= {}
    env.rt.state.sessionModelSelections[sessionId] = { requested: old, resolved: old }
    const before = env.selected.length
    await env.rt.applyModel(bot, { force: true, requireAll: true })
    assert.equal(bot.pendingModelChange?.status, 'failed')
    assert.equal(bot.appliedModel, DS)
    assert.equal(env.rt.isLocalAgentSession(sessionId), true)
    assert.deepEqual(env.selected.slice(before).filter(([id]) => ['b', 'gb', 'gb2', 'bt'].includes(id)), [])
    await assert.rejects(env.rt.selectSessionModel(sessionId, { provider: 'ds', model: 'flash' }, { force: true }), /safe turn boundary/)
    env.agentOf(sessionId).status = 'idle'
    await env.tool('update_bot', { model: DS }, 'b')
    assert.equal(bot.pendingModelChange?.status, 'failed', 'Bot retry does not authorize an inconsistent physical engine')
    assert.deepEqual(env.selected.slice(before).filter(([id]) => ['b', 'gb', 'gb2', 'bt'].includes(id)), [])
  })
}

for (const knownModel of [CLI, DS]) test(`legacy route matrix: suspended member approval on ${knownModel} metadata can answer before sync`, async t => {
  const env = await start(t, { saved: team({ b: { ...team().bots.b, model: knownModel, appliedModel: knownModel } }) })
  await env.rt.syncModels()
  const adapter = env.llm.routes.get('local-acp-fake')
  adapter.ensureMcp = async () => undefined
  const first = message('legacy-member-card', 'ask-permission')
  const options = { provider: 'local-acp-fake', model: 'default', sessionId: 'gb', tools: [], signal: AbortSignal.timeout(15_000) }
  let card
  for await (const chunk of adapter.stream({ ...options, messages: [first] })) if (chunk.type === 'block-end' && chunk.block?.name === 'approve_agent_action') card = chunk.block
  assert.ok(card)
  const bot = env.rt.botOf('b')
  bot.model = DS
  assert.equal(env.rt.isLocalAgentSession('gb'), true)
  const before = env.selected.length
  assert.equal(await env.preStep('gb', [], 2, { provider: 'local-acp-fake', model: 'default' }), 'next')
  await env.rt.syncModels()
  assert.equal(bot.pendingModelChange?.status, 'failed')
  const answer = { id: 'legacy-member-answer', role: 'tool', content: [{ type: 'text', text: 'denied' }], toolCallId: card.id, isError: true, source: { kind: 'tool', callId: card.id } }
  let finish
  for await (const chunk of adapter.stream({ ...options, messages: [first, answer] })) if (chunk.type === 'finish') finish = chunk.reason
  assert.equal(finish.kind, 'stop')
  assert.equal(bot.pendingModelChange?.status, 'failed')
  assert.equal(bot.appliedModel, knownModel)
  assert.deepEqual(env.selected.slice(before).filter(([id]) => ['b', 'gb', 'gb2'].includes(id)), [])
})

test('legacy route matrix: provider refusal cannot erase the confirmed CLI before fallback', async t => {
  const env = await start(t, { saved: team({ b: { ...team().bots.b, model: CLI, appliedModel: CLI } }) })
  await env.rt.syncModels()
  const bot = env.rt.botOf('b')
  env.agentOf('b').status = 'running'
  env.lastRoute.set('b', { provider: 'local-acp-fake', model: 'default' })
  const before = env.selected.length
  await env.rt.routeRefused(CLI, bot)
  assert.equal(bot.appliedModel, CLI)
  assert.equal(bot.pendingModelChange?.status, 'failed')
  assert.equal(await env.rt.desiredModel(bot), CLI)
  assert.deepEqual(env.selected.slice(before).filter(([id]) => ['b', 'gb', 'gb2'].includes(id)), [])
})

test('legacy route matrix: restart and fresh part inherit only confirmed old engine', async t => {
  const first = await start(t, { saved: team({ b: { ...team().bots.b, model: DS, appliedModel: CLI } }) })
  await first.rt.syncModels()
  const recovered = await start(t, { saved: first.state() })
  await recovered.rt.syncModels()
  const bot = recovered.rt.botOf('b')
  assert.equal(bot.pendingModelChange?.status, 'failed')
  assert.equal(bot.appliedModel, CLI)
  assert.equal(await recovered.rt.desiredModel(bot), CLI)
  const id = await recovered.rt.createSession('Fresh legacy group member', { bot })
  const room = recovered.rt.roomOf('r1')
  room.sessions.b = id
  recovered.rt.groupOwners.set(id, { botId: 'b', roomId: room.id })
  // A genuinely new DSH Session can have a different profile default before
  // its first saved selection. It inherits the confirmed CLI, not the request.
  recovered.agentOf(id).model = { current: () => ({ provider: 'ds', model: 'flash' }) }
  await recovered.rt.selectSessionModel(id, { provider: 'local-acp-fake', model: 'default' })
  assert.deepEqual(recovered.selected.filter(([sid]) => sid === id), [[id, CLI]])
  await assert.rejects(recovered.rt.selectSessionModel(id, { provider: 'ds', model: 'flash' }, { force: true }), /safe turn boundary/)
  assert.equal(bot.appliedModel, CLI)
})

const staleEffort = { provider: 'ds', model: 'flash', reasoningEffort: 'high' }
async function effortRepairFixture(t, outcome = 'success') {
  const env = await start(t)
  await env.rt.syncModels()
  await until(() => env.rt.hasPendingTurnRecovery('b') !== true)
  const bot = env.rt.botOf('b')
  const agent = env.agentOf('b')
  let actual = { ...staleEffort }
  let inMaintenance = false
  const writes = []
  agent.model = { current: () => ({ ...actual }) }
  agent.runMaintenance = async fn => {
    assert.equal(agent.status, 'idle')
    inMaintenance = true
    try { return await fn(new AbortController().signal) } finally { inMaintenance = false }
  }
  env.rt.state.sessionModelSelections.b = { requested: { provider: 'ds', model: 'flash' }, resolved: { provider: 'ds', model: 'flash' } }
  const original = env.ctx.sessionController.selectModel
  env.ctx.sessionController.selectModel = async request => {
    if (request.sessionId !== 'b') return original(request)
    assert.equal(inMaintenance, true, 'repair owns the physical maintenance boundary')
    writes.push(request)
    if (outcome === 'throw') throw new Error('selection failed')
    const selected = { provider: request.provider, model: request.model, ...(request.reasoningEffort !== undefined ? { reasoningEffort: request.reasoningEffort } : {}) }
    if (outcome === 'success') actual = selected
    if (outcome === 'wrong-route') actual = { provider: 'ds', model: 'pro' }
    if (outcome === 'no-evidence') return undefined
    return { selected }
  }
  return { ...env, bot, agent, writes, actual: () => actual, repair: current => env.rt.repairUnsupportedEffort(bot, 'b', current ?? (() => true)) }
}

test('#3391 sanitation repairs only the exact idle Session despite an already matching witness', async t => {
  const f = await effortRepairFixture(t)
  f.agentOf('gb').status = 'running'
  f.agentOf('gb2').status = 'running'
  const groupWrites = f.selected.length
  assert.equal(await f.repair(), true)
  assert.deepEqual(f.actual(), { provider: 'ds', model: 'flash' })
  assert.deepEqual(f.writes, [{ sessionId: 'b', provider: 'ds', model: 'flash' }])
  assert.equal(f.selected.length, groupWrites, 'unrelated busy group Sessions are not reselected')
  assert.equal(f.agent.calls.length, 0, 'sanitation does not wake the Bot')
  assert.equal(await f.repair(), false, 'already corrected configuration is not rewritten')
  assert.equal(f.writes.length, 1)
})

for (const kind of ['pending', 'card', 'busy-cli', 'legacy-mismatch', 'newer-turn', 'retired', 'read-only']) {
  test(`#3391 sanitation holds ${kind} without changing selection or waking`, async t => {
    const f = await effortRepairFixture(t)
    let current = true
    if (kind === 'pending') f.bot.pendingModelChange = { patch: { model: CLI }, status: 'failed' }
    if (kind === 'card') f.rt.state.questions.b = { id: 'q', callId: 'c' }
    if (kind === 'busy-cli') f.rt.localAgentBusy = sid => sid === 'b'
    if (kind === 'legacy-mismatch') f.bot.model = CLI
    if (kind === 'newer-turn') current = false
    if (kind === 'retired') f.bot.sessionId = 's-rotated'
    if (kind === 'read-only') f.rt.readOnly = () => 'test read-only'
    assert.equal(await f.repair(() => current), false)
    assert.deepEqual(f.writes, [])
    assert.deepEqual(f.actual(), staleEffort)
    assert.equal(f.agent.calls.length, 0)
  })
}

for (const outcome of ['no-evidence', 'no-op', 'wrong-route', 'throw']) {
  test(`#3391 sanitation rejects ${outcome} physical write evidence`, async t => {
    const f = await effortRepairFixture(t, outcome)
    const witness = structuredClone(f.rt.state.sessionModelSelections.b)
    if (outcome === 'throw') await assert.rejects(f.repair(), /selection failed/)
    else assert.equal(await f.repair(), false)
    assert.equal(f.writes.length, 1)
    assert.deepEqual(f.rt.state.sessionModelSelections.b, witness)
    assert.equal(f.agent.calls.length, 0)
  })
}

test('#3391 sanitation rechecks generation after the old Agent becomes idle', async t => {
  const f = await effortRepairFixture(t)
  let release, entered
  const wait = new Promise(resolve => { entered = resolve })
  f.agent.status = 'running'
  f.agent.whenIdle = () => new Promise(resolve => { release = resolve; entered() })
  let stillCurrent = true
  const repair = f.repair(() => stillCurrent)
  await wait
  stillCurrent = false
  f.agent.status = 'idle'
  release()
  assert.equal(await repair, false)
  assert.deepEqual(f.writes, [])
})

test('#3391 explicit settings changes resanitize every stale part only after the shared boundary', async t => {
  const env = await start(t)
  await env.rt.syncModels()
  const bot = env.rt.botOf('b')
  const ids = ['b', 'gb', 'gb2']
  const selections = new Map(ids.map(id => [id, { ...staleEffort }]))
  const locks = new Set()
  for (const id of ids) {
    const agent = env.agentOf(id)
    agent.model = { current: () => selections.get(id) }
    agent.runMaintenance = async fn => {
      locks.add(id)
      try { return await fn(new AbortController().signal) } finally { locks.delete(id) }
    }
    env.rt.state.sessionModelSelections[id] = { requested: { provider: 'ds', model: 'flash' }, resolved: { provider: 'ds', model: 'flash' } }
  }
  const writes = []
  const select = env.ctx.sessionController.selectModel
  env.ctx.sessionController.selectModel = async request => {
    if (!ids.includes(request.sessionId)) return select(request)
    assert.deepEqual([...locks].sort(), [...ids].sort(), 'settings change holds every member maintenance boundary')
    const selected = { provider: request.provider, model: request.model, ...(request.reasoningEffort !== undefined ? { reasoningEffort: request.reasoningEffort } : {}) }
    selections.set(request.sessionId, selected)
    writes.push(request)
    return { selected }
  }
  env.agentOf('gb').status = 'running'
  assert.equal((await env.call('update-bot', { id: 'b', model: DS, effort: null })).ok, true)
  assert.equal(bot.pendingModelChange?.status, 'waiting')
  assert.deepEqual(writes, [])
  env.agentOf('gb').status = 'idle'
  await until(() => bot.pendingModelChange === undefined, 'settings change confirmed')
  assert.deepEqual(writes.map(request => request.sessionId).sort(), [...ids].sort())
  assert.ok(writes.every(request => request.reasoningEffort === undefined))
})

test('#3391 sanitation honors a supported saved level and never strips a valid actual level', async t => {
  const f = await effortRepairFixture(t)
  f.bot.effort = 'low'
  f.llm.resolveModelInfo = async () => ({ reasoning: { efforts: [{ id: 'high' }, { id: 'low' }] } })
  assert.equal(await f.repair(), false, 'supported physical level is not a stale setting')
  assert.deepEqual(f.writes, [])
  f.llm.resolveModelInfo = async () => ({ reasoning: { efforts: [{ id: 'low' }] } })
  assert.equal(await f.repair(), true)
  assert.deepEqual(f.actual(), { provider: 'ds', model: 'flash', reasoningEffort: 'low' })
  assert.equal(f.agent.calls.length, 0)
})

test('#3391 sanitation rechecks supersession while reading the catalog', async t => {
  const f = await effortRepairFixture(t)
  let release, entered
  const waiting = new Promise(resolve => { entered = resolve })
  f.llm.resolveModelInfo = () => new Promise(resolve => { release = resolve; entered() })
  const repair = f.repair()
  await waiting
  f.bot.effort = 'newer'
  release({})
  assert.equal(await repair, false)
  assert.deepEqual(f.writes, [])
})

test('#3391 sanitation does not trust a stale request-level effort when actual selection is different', async t => {
  const f = await effortRepairFixture(t)
  assert.equal(await f.repair(), true)
  f.agent.model = { current: () => ({ provider: 'ds', model: 'pro', reasoningEffort: 'high' }) }
  assert.equal(await f.repair(), false)
  assert.equal(f.writes.length, 1)
})
