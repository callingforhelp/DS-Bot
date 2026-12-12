import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { install as installLedger } from '../src/host/ledger.js'
import { install as installSwarm } from '../src/host/swarm.js'
import { install as installSwarmTools } from '../src/host/swarm-tools.js'
import { isQuotaWorker, swarmCounts, swarmsForSession, workersOf } from '../src/client/swarm-model.js'

const host = (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-swarm-lc-'))
  const deliveries = []
  const sessions = new Map()
  let nextSessionId = 1

  const rt = {
    home,
    readOnly: () => undefined,
    warn: () => {},
    state: {},
    teamTools: [],
    cachedCatalog: () => [
      { provider: 'deepseek', model: 'deepseek-chat', name: 'DeepSeek Chat' },
      { provider: 'deepseek', model: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
    ],
    createSession: async (title) => {
      const id = `session-${nextSessionId++}`
      sessions.set(id, { title })
      return id
    },
    selectSessionModel: async (sessionId, model) => {
      const s = sessions.get(sessionId)
      if (s) s.model = model
      return { selected: model }
    },
    swarmDeliver: async (sessionId, text) => {
      deliveries.push({ sessionId, text })
    },
    ctx: {
      sessionController: {
        fork: async ({ sessionId }) => {
          const id = `session-fork-${nextSessionId++}`
          sessions.set(id, { title: `Fork of ${sessionId}` })
          return { sessionId: id }
        },
      },
      systemPrompt: {
        section: () => {},
      },
    },
  }

  installLedger(rt)
  installSwarm(rt)
  installSwarmTools(rt)

  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  return { rt, deliveries, sessions }
}

test('swarm lifecycle: create, add workers, post, and ring doorbells', async () => {
  const { rt, deliveries } = host(test)

  // 1. Create Swarm
  const swarm = rt.swarm.createSwarm({
    coordinatorSessionId: 'coord-session-1',
    title: 'Feature Swarm',
  })
  assert.equal(swarm.title, 'Feature Swarm')
  assert.equal(swarm.members.coordinator.sessionId, 'coord-session-1')

  // 2. Add workers with task slicing
  const added = await rt.swarm.addMembers(swarm.id, 'coordinator', {
    name: 'worker',
    brief: 'Implement slices', model: { provider: 'deepseek', model: 'deepseek-chat' },
    tasks: ['slice A', 'slice B'],
  })
  assert.equal(added.length, 2)
  assert.equal(added[0].name, 'worker-1')
  assert.equal(added[1].name, 'worker-2')

  // Verify doorbells were delivered on worker spawn
  assert.ok(deliveries.length >= 2)
  assert.ok(deliveries[0].text.includes('slice A'))
  assert.ok(deliveries[1].text.includes('slice B'))

  // 3. Status view
  const status = rt.swarm.statusView(swarm.id)
  assert.equal(status.members.length, 3)

  // 4. Tools integration for session
  const coordTools = rt.swarmToolsForSession('coord-session-1')
  assert.equal(coordTools.length, 4)
  const nonSwarmTools = rt.swarmToolsForSession('unknown-session')
  assert.equal(nonSwarmTools.length, 0)

  // 5. Turn hooks: start, end, quota failure
  rt.swarmHooks.turnStart(added[0].sessionId)
  assert.equal(swarm.members['worker-1'].status, 'working')

  rt.swarmHooks.turnEnd(added[0].sessionId)
  assert.equal(swarm.members['worker-1'].status, 'waiting')

  // Quota failure marks quota and stops member
  rt.swarmHooks.turnFailure(added[0].sessionId, { code: '429', message: 'Rate limit' })
  assert.equal(swarm.members['worker-1'].status, 'stopped')
  assert.equal(swarm.members['worker-1'].quota?.code, '429')

  // 6. Model switching
  await rt.swarm.switchMemberModel(swarm.id, 'coordinator', 'worker-1', {
    provider: 'deepseek',
    model: 'deepseek-reasoner',
  })
  assert.equal(swarm.members['worker-1'].model.model, 'deepseek-reasoner')
  assert.equal(swarm.members['worker-1'].status, 'waiting')

  // 7. Kill worker
  const killRes = await rt.swarm.killMember(swarm.id, 'coordinator', 'worker-2')
  assert.equal(killRes.member.status, 'killed')
  assert.equal(swarm.members['worker-2'].status, 'killed')

  // 8. Close swarm with decisions distillation
  const board = rt.swarm.boardOf(swarm.id)
  board.post({ agent: 'worker-1', text: '@coordinator [done] finished feat commit 0123456789abcdef', members: [] })

  let ingested = 0
  rt.ingestObservation = async () => { ingested += 1 }
  rt.recordProvenance = async () => {}

  const closeRes = await rt.swarm.closeSwarm(swarm.id, 'coordinator')
  assert.equal(closeRes.decisions, 1)
  assert.equal(closeRes.shas, 1)
  assert.equal(swarm.closed, true)
})

test('add reports immediate failure, running or waiting without waiting for completion', async t => {
  const { rt } = host(t)
  const tool = rt.teamTools.find(def => def.name === 'swarm')
  const add = name => tool.execute({ action: 'add', name, brief: 'Inspect', model: { provider: 'deepseek', model: 'deepseek-chat' } }, { agent: { id: 'mine' } })
  rt.live = new Map()
  rt.swarmDeliver = async id => {
    if (id === 'mine') return
    setImmediate(() => rt.swarmHooks.turnFailure(id, { code: 'TRANSPORT', message: 'private diagnostic' }))
  }
  assert.equal(await add('failed'), 'failed: stopped; check status and switch models or retry')
  rt.swarmDeliver = async id => {
    rt.live.set(id, { turn: {} })
    rt.swarmHooks.turnStart(id)
  }
  assert.equal(await add('busy'), 'busy: running; result pending')
  rt.swarmDeliver = async id => {
    rt.swarmHooks.turnStart(id)
    rt.swarmHooks.turnEnd(id)
  }
  assert.equal(await add('ready'), 'ready: waiting; check the board for results')
})

test('swarm bot bootstrap, channel/MCP endpoints, and client model contract work end-to-end', async t => {
  const { rt, deliveries } = host(t)
  rt.chatOwners = new Map([['bot-s1', 'b1']])
  rt.selfOf = id => (id === 'bot-s1' ? 'b1' : undefined)

  // Normal Bot session gets `swarm` from rt.teamTools and unlocks all 4 swarm tools on bootstrap.
  assert.equal(rt.swarmToolsForSession('bot-s1').length, 0)
  const swarmDef = rt.teamTools.find(d => d.name === 'swarm')
  assert.ok(swarmDef)
  const addOut = await swarmDef.execute(
    { action: 'add', name: 'helper', title: 'Alpha Swarm', brief: 'Inspect module', model: { provider: 'deepseek', model: 'deepseek-chat' } },
    { agent: { session: { id: 'bot-s1' } } },
  )
  assert.equal(addOut, 'helper: created; startup unconfirmed. Check swarm status.')
  assert.equal(rt.swarmToolsForSession('bot-s1').length, 4)

  // Map-keyed swarmsView + statusView compatibility with client swarm-model helpers.
  const viewMap = rt.swarmsView()
  const swIds = Object.keys(viewMap)
  assert.equal(swIds.length, 1)
  const swId = swIds[0]
  const forSession = swarmsForSession(viewMap, 'bot-s1')
  assert.equal(forSession.length, 1)
  assert.equal(forSession[0].ownerBotId, 'b1')
  // A queued doorbell is not a running turn.
  assert.equal(forSession[0].members[1].status, 'starting')
  assert.equal(swarmCounts(forSession[0]).working, 1)
  assert.equal(swarmCounts(forSession[0]).waiting, 0)

  // Turn hooks mark working -> waiting -> stopped/quota and expose quota cleanly to client helpers.
  const helperSession = rt.swarm.memberOf(rt.swarm.swarmOf(swId), 'helper').sessionId
  rt.swarmHooks.turnStart(helperSession)
  rt.swarmHooks.turnEnd(helperSession)
  assert.equal(swarmCounts(rt.swarmsView()[swId]).waiting, 1)
  assert.equal(swarmCounts(rt.swarmsView()[swId]).working, 1)
  rt.swarmHooks.turnFailure(helperSession, { code: '429', message: 'Quota' })
  assert.equal(isQuotaWorker(workersOf(rt.swarmsView()[swId]).find(w => w.name === 'helper')), true)
  assert.equal(swarmCounts(rt.swarmsView()[swId]).quota, 1)

  // swarmEndpoint supports all channel/MCP endpoint names, external mcp poster, and "provider/model" string switch.
  const epCreate = await rt.swarmEndpoint('swarm-create', { sessionId: 'bot-s2', ownerBotId: 'b2', title: 'Second' })
  assert.ok(epCreate.swarm?.id)
  const postRes = await rt.swarmEndpoint('swarm-post', { swarmId: swId, from: 'mcp:agy', text: '@helper check status' })
  assert.ok(postRes.post?.seq >= 1)
  const readRes = await rt.swarmEndpoint('swarm-read', { swarmId: swId, since: 0 })
  assert.ok(readRes.messages.some(m => m.agent === 'mcp:agy'))
  const modelsRes = await rt.swarmEndpoint('swarm-models', { swarmId: swId })
  assert.equal(modelsRes.models[0].id, 'deepseek/deepseek-chat')
  const switchRes = await rt.swarmEndpoint('swarm-switch-model', { swarmId: swId, name: 'helper', model: 'deepseek/deepseek-reasoner' })
  assert.equal(switchRes.member.model.model, 'deepseek-reasoner')
  assert.ok(deliveries.length >= 1)
  const closeRes = await rt.swarmEndpoint('swarm-close', { swarmId: swId })
  assert.equal(rt.swarmsView()[swId].status, 'closed')
  assert.equal(rt.swarmsView()[swId].closed, true)
  assert.equal(closeRes.closed, undefined)
})

const astra = { provider: 'local-codex-cli', model: 'gpt-6.3-astra', reasoningEffort: 'persistent' }
const explicit = { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' }
function planner(t) {
  const fixture = host(t)
  const { rt } = fixture
  const catalog = rt.cachedCatalog()
  rt.cachedCatalog = () => [...catalog, astra]
  rt.chatOwners = new Map([['parent', 'planner']])
  rt.state.bots = { planner: { name: 'Planner', model: 'deepseek/deepseek-chat', permission: 'workspace-write' } }
  rt.resolveAgent = async id => ({ session: { id, header: { cwd: rt.home } } })
  rt.ctx.get = key => key === 'sandboxPolicy' ? { resolve: () => ({ mode: 'workspace-write' }) } : { request() {}, overrideOf: () => undefined }
  rt.ctx.tools = { schemas: () => ['swarm', 'post_message', 'read_board', 'approve_agent_action'].map(name => ({ name })) }
  rt.isLocalAgentAvailable = () => true
  rt.localAgentModels = async () => [{ id: astra.model, reasoning: { efforts: [{ id: 'persistent' }] } }]
  rt.selectWorkerModel = async (id, route) => {
    assert.deepEqual(route, { ref: 'local-codex-cli/gpt-6.3-astra', effort: 'persistent' })
    await rt.selectSessionModel(id, astra)
  }
  const swarm = rt.swarm.createSwarm({ coordinatorSessionId: 'parent', ownerBotId: 'planner' })
  swarm.localCodexChosen = true
  const add = async (args = {}) => (await rt.swarm.addMembers(swarm.id, 'coordinator', { name: 'helper', brief: 'Work', ...args }))[0]
  return { ...fixture, swarm, add }
}

test('Planner defaults to an independent cold Astra Session; overrides and stored preferences survive', async t => {
  const { rt, sessions, swarm, add } = planner(t)
  const before = structuredClone(rt.state.bots)
  const worker = await add({ fork: 'coordinator' })
  assert.equal(worker.warm, false)
  assert.equal(worker.status, 'starting')
  assert.deepEqual(sessions.get(worker.sessionId).model, astra)
  const step = { sessionId: worker.sessionId, ...astra }
  assert.equal(await rt.swarm.checkStep(step), true)
  assert.equal(await rt.swarm.checkStep({ ...step, reasoningEffort: 'disabled' }), false)
  assert.equal(await rt.swarm.checkStep({ ...step, sessionId: 'parent' }), undefined)
  assert.deepEqual(rt.swarm.nativeWorker(worker.sessionId), { from: 'parent', workerRoute: { ref: 'local-codex-cli/gpt-6.3-astra', effort: 'persistent' } })
  assert.deepEqual((await add({ model: explicit })).model, explicit)
  swarm.defaultWorkerModel = explicit
  assert.deepEqual((await add()).model, explicit)
  assert.deepEqual(rt.state.bots, before)
  assert.equal(sessions.has('parent'), false)
})

for (const scenario of ['missing bridge', 'no consent', 'restricted tools', 'sandbox mismatch', 'effort mismatch', 'missing CLI', 'missing approval tool', 'unadvertised effort', 'wrong workspace', 'approval override']) {
  test(`native worker stops before enqueue: ${scenario}`, async t => {
    const { rt, add, deliveries, swarm } = planner(t)
    if (scenario === 'wrong workspace') rt.resolveAgent = async id => ({ session: { id, header: { cwd: id } } })
    if (scenario === 'approval override') rt.ctx.get = () => ({ request() {}, overrideOf: () => 'ask' })
    if (scenario === 'missing bridge') delete rt.selectWorkerModel
    if (scenario === 'no consent') delete swarm.localCodexChosen
    if (scenario === 'missing approval tool') rt.ctx.tools.schemas = () => ['swarm', 'post_message', 'read_board'].map(name => ({ name }))
    if (scenario === 'unadvertised effort') rt.localAgentModels = async () => [{ id: astra.model }]
    if (scenario === 'restricted tools') rt.ctx.tools.schemas = () => []
    if (scenario === 'sandbox mismatch') rt.ctx.get = () => ({ resolve: ({ session }) => ({ mode: session.id === 'parent' ? 'read-only' : 'danger-full-access' }) })
    if (scenario === 'effort mismatch') rt.selectWorkerModel = async () => { throw new Error('Mismatched selection') }
    if (scenario === 'missing CLI') rt.isLocalAgentAvailable = () => false
    const worker = await add()
    assert.equal(worker.status, 'stopped')
    assert.equal(worker.failure.code, 'SELECTION')
    assert.equal(deliveries.some(item => item.sessionId === worker.sessionId), false)
    assert.equal(rt.swarm.nativeWorker(worker.sessionId), undefined)
    assert.match(rt.swarm.readBoard(swarm.id, {}).messages.at(-1).text, /failed.*choose a model/i)
  })
}

test('default consent stays scoped, waits for durable storage and never overrides an explicit route', async t => {
  const { rt, swarm, add, sessions } = planner(t)
  swarm.localCodexChosen = false
  swarm.defaultWorkerModel = explicit
  const other = rt.swarm.createSwarm({ coordinatorSessionId: 'other', ownerBotId: 'planner' })
  const body = { swarmId: swarm.id, sessionId: 'parent', model: astra, localCodexChosen: true }
  const save = () => rt.swarmEndpoint('swarm-set-default', body, { userDefault: true })
  const gate = Promise.withResolvers()
  rt.save = options => options?.required ? gate.promise : undefined
  rt.readOnly = () => 'locked'
  assert.ok((await save()).error)
  rt.readOnly = () => undefined
  rt.chatOwners.set('parent', 'other-bot')
  assert.ok((await save()).error)
  rt.chatOwners.set('parent', 'planner')
  rt.isCustomerPart = () => true
  assert.ok((await save()).error)
  rt.isCustomerPart = () => false
  const pending = save()
  assert.ok((await save()).error)
  assert.equal(rt.swarm.statusView(swarm.id).needsLocalConsent, true)
  await assert.rejects(add(), /being saved/)
  assert.equal(sessions.size, 0)
  gate.resolve()
  assert.deepEqual((await pending).defaultWorkerModel, astra)
  assert.equal(other.localCodexChosen, false)
  assert.equal((await add()).status, 'starting')
  assert.deepEqual((await add({ model: explicit })).model, explicit)
})

test('health needs an actual completion; redacted failure, retry, restart and kill never replay', async t => {
  const { rt, add, swarm, deliveries } = planner(t)
  const worker = await add()
  const id = worker.sessionId
  const health = () => rt.swarm.statusView(swarm.id).defaultWorkerHealth.availability
  assert.equal(health(), 'unknown')
  rt.swarmHooks.turnStart(id)
  assert.equal(worker.status, 'starting')
  rt.swarmHooks.turnStart(id, true)
  assert.equal(worker.status, 'working')
  rt.swarmHooks.turnEnd(id)
  assert.equal(health(), 'available')
  rt.swarmHooks.turnFailure(id, { code: 'TRANSPORT', message: 'private-diagnostic' })
  assert.equal(health(), 'unavailable')
  assert.doesNotMatch(JSON.stringify([worker, rt.swarm.readBoard(swarm.id, {}), deliveries]), /private-diagnostic/)
  await rt.swarm.switchMemberModel(swarm.id, 'coordinator', worker.name, explicit)
  assert.equal(worker.failure, undefined)
  assert.equal(worker.status, 'waiting')
  assert.equal(deliveries.filter(item => item.sessionId === id).length, 1)
  await rt.swarm.post(swarm.id, { agent: 'user', text: '@helper new assignment' })
  assert.equal(worker.status, 'starting')
  installSwarm(rt)
  assert.equal(worker.status, 'stopped')
  assert.deepEqual(worker.model, explicit)
  rt.stopSession = async () => {}
  await rt.swarm.killMember(swarm.id, 'coordinator', worker.name)
  assert.equal(await rt.swarm.checkStep({ sessionId: id, ...explicit }), false)
})

test('customer and read-only contexts cannot add workers', async t => {
  const { rt, add, sessions } = planner(t)
  rt.readOnly = () => 'locked'
  await assert.rejects(add())
  rt.readOnly = () => undefined
  rt.isCustomerPart = () => true
  await assert.rejects(add())
  assert.equal(sessions.size, 0)
})

for (const helpers of [0, 1]) test(`only a user-directed coordinator can close its own swarm with ${helpers} helpers`, async t => {
  const { rt } = host(t)
  const swarm = rt.swarm.createSwarm({ coordinatorSessionId: 'mine' })
  const other = rt.swarm.createSwarm({ coordinatorSessionId: 'other' })
  const tool = rt.teamTools.find(def => def.name === 'swarm')
  const close = (id, args = {}) => tool.execute({ action: 'close', user_requested: true, ...args }, { agent: { session: { id } } })
  const stopped = [], kept = []
  rt.stopSession = async id => stopped.push(id)
  rt.ingestObservation = async note => kept.push(note)
  rt.live = new Map()
  await assert.rejects(close('mine'), /user request/i)
  rt.live.set('mine', { userInput: true })
  await assert.rejects(close('mine', { user_requested: false }), /user request/i)
  await assert.rejects(close('mine', { swarmId: other.id }), /own swarm/i)
  await assert.rejects(close('unknown'), /not a member/i)
  rt.readOnly = () => 'locked'
  await assert.rejects(close('mine'), /read.only/i)
  rt.readOnly = () => undefined
  if (helpers) {
    const [worker] = await rt.swarm.addMembers(swarm.id, 'coordinator', { name: 'helper', brief: 'Inspect' })
    rt.live.set(worker.sessionId, { userInput: true })
    await assert.rejects(close(worker.sessionId), /coordinator/i)
    rt.swarm.boardOf(swarm.id).post({ agent: 'helper', text: '[done] result', members: [] })
  }
  assert.equal(stopped.length, 0)
  assert.equal(JSON.parse(await close('mine')).decisions, helpers)
  assert.equal(kept.length, helpers)
  assert.deepEqual(stopped, helpers ? [swarm.members.helper.sessionId] : [])
  assert.equal(swarm.closed, true)
  assert.equal(rt.swarmOwners.has('mine'), false)
  assert.equal(rt.swarmOwners.get('other').swarmId, other.id)
  await assert.rejects(close('mine'), /not a member/i)
})

test('swarm-close cancels the worker and its queued bells, not the coordinator', async t => {
  const { rt } = host(t)
  const swarm = rt.swarm.createSwarm({ coordinatorSessionId: 'mine' })
  const [worker] = await rt.swarm.addMembers(swarm.id, 'coordinator', { name: 'helper', brief: 'Inspect' })
  const cancelled = [], removed = [], children = []
  rt.resolveAgent = async id => ({
    inbox: { nextTurn: [{ id: 1, source: { kind: 'swarm' } }, { id: 2, source: { kind: 'user' } }], remove: key => removed.push(key) },
    cancel: () => cancelled.push(id),
  })
  rt.stopSubagents = async id => children.push(id)
  const close = () => rt.swarmEndpoint('swarm-close', { swarmId: swarm.id })
  const results = await Promise.all([close(), close()])
  assert.deepEqual(results[0], { decisions: 0, shas: 0 })
  assert.deepEqual(results[1], results[0])
  await close()
  assert.deepEqual(cancelled, [worker.sessionId])
  assert.deepEqual(children, cancelled)
  assert.deepEqual(removed, [1])
  assert.equal(worker.status, 'stopped')
})

test('a coordinator can close its persisted swarm after restart', async t => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-swarm-restart-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const first = fakeContext()
  const before = createRuntime(first, { home })
  await before.load()
  const { id } = before.swarm.createSwarm({ coordinatorSessionId: 'mine' })
  await before.save()
  await first.dispose()
  const second = fakeContext()
  t.after(() => second.dispose())
  const after = createRuntime(second, { home })
  await after.load()
  assert.equal(after.swarm.swarmOf(id).coordinatorSessionId, 'mine')
  after.live.set('mine', { userInput: true })
  const tool = after.teamTools.find(def => def.name === 'swarm')
  await tool.execute({ action: 'close', user_requested: true }, { agent: { id: 'mine' } })
  assert.equal(after.swarm.swarmOf(id).closed, true)
})


test('only an operator picker can authorize the local route, never an MCP argument', async t => {
  const { rt, add, swarm } = planner(t)
  delete swarm.localCodexChosen
  const worker = await add()
  const body = { swarmId: swarm.id, name: worker.name, model: astra, userPicker: true }
  assert.ok((await rt.swarmEndpoint('swarm-switch-model', body)).error)
  assert.equal(swarm.localCodexChosen, undefined)
  const result = await rt.swarmEndpoint('swarm-switch-model', body, { userPicker: true })
  assert.deepEqual(result.member.model, astra)
  assert.equal(result.member.status, 'waiting')
  assert.equal(swarm.localCodexChosen, true)
  assert.equal((await add()).status, 'starting')
})


test('closing during native discovery cannot select or enqueue after cancellation', async t => {
  const { rt, add, swarm, deliveries } = planner(t)
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const models = rt.localAgentModels
  rt.localAgentModels = async () => { entered.resolve(); await release.promise; return models() }
  rt.stopSession = async () => {}
  let selected = false
  rt.selectWorkerModel = async () => { selected = true }
  const pending = add()
  await entered.promise
  await rt.swarm.closeSwarm(swarm.id, 'user')
  release.resolve()
  const worker = await pending
  assert.equal(worker.status, 'stopped')
  assert.equal(selected, false)
  assert.deepEqual(deliveries, [])
})
