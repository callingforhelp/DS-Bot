import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { transformSync } from 'esbuild'
import { Context } from '@deepseek-ai/cordis'
import { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm'
import { pendingModelChanges } from '../src/host/pending-model-change.js'
import { install as installModels } from '../src/host/models.js'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as SessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

// Exercise the pinned DSH command and loop, without the Remote gateway or a provider.
const hooks = registerHooks({ load(url, context, nextLoad) {
  if (url.includes('/@deepseek-ai/dsh-api-session-controller/src/') && url.endsWith('.ts')) {
    return { format: 'module', shortCircuit: true, source: transformSync(readFileSync(fileURLToPath(url), 'utf8'), { loader: 'ts', format: 'esm', target: 'node22' }).code }
  }
  return nextLoad(url, context)
} })
const { SessionCommandController } = await import('../dev/harness/node_modules/@deepseek-ai/dsh-api-session-controller/src/commands.ts')
hooks.deregister()

test('real DSH maintenance and selectModel safely hold a queued turn until the deferred model is selected', async t => {
  const root = new Context()
  const ctx = fakeContext()
  const held = Promise.withResolvers()
  let maintenance
  t.after(async () => { held.resolve(); await maintenance; await ctx.dispose(); await root.fiber.dispose() })
  await mountAgentLoopTestDependencies(root)
  const calls = []
  class Adapter extends LlmAdapter {
    async listModels(provider) { return Promise.all(['source', 'dest'].map(id => this.resolveModel(provider, id))) }
    async resolveModel(provider, id) { return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100000 } } }
    async *stream(options) {
      calls.push(options.model)
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'Synthetic answer' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Synthetic answer' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  root.llm.registerAdapter(['switch-test'], new Adapter())
  await mountAgentLoopTestHarness(root)
  const agent = await root.agentLoop.create(SessionId('safe-switch-real'), { provider: 'switch-test', model: 'source' })
  const bot = { id: 'worker', sessionId: agent.id, model: 'switch-test/source' }
  const state = { bots: { worker: bot } }
  // Only the controller's dependency edges are synthetic. Its selectModel and
  // AgentModel.select, AgentLoop runMaintenance and Inbox all come from pinned DSH.
  const commands = new SessionCommandController({ llm: root.llm, agentDefaultModel: { saveSelection: async () => {} } }, {
    resolveAgent: async () => ({ agent }),
    serializeImageAdmission: async (_agent, operation) => operation(),
  }, '.')
  const rt = { ctx, state, botOf: id => state.bots[id], groupSessionsOf: () => [], resolveAgent: async () => agent,
    save: async () => {}, load: async () => {}, warn: () => {}, live: new Map() }
  const owner = pendingModelChanges(rt, async (_id, patch) => {
    // This is a real waking input arriving between safe-boundary admission and
    // model selection. Maintenance must prevent it from using the old route.
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'continue work' }], source: { kind: 'user' } }))
    assert.equal(agent.status, 'idle')
    assert.deepEqual(calls, [])
    const result = await commands.selectModel({ sessionId: agent.id, provider: 'switch-test', model: 'dest' })
    assert.deepEqual(result.selected, { provider: 'switch-test', model: 'dest' })
    bot.model = patch.model
  }, Symbol('api'))
  maintenance = agent.runMaintenance(() => held.promise)
  await owner.submit(bot, { model: 'switch-test/dest' })
  assert.equal(bot.pendingModelChange.status, 'waiting')
  assert.equal(agent.model.current().model, 'source')
  held.resolve()
  await maintenance
  await until(() => bot.pendingModelChange === undefined, 'deferred model selection left maintenance')
  await agent.whenIdle()
  assert.equal(bot.model, 'switch-test/dest')
  assert.equal(agent.model.current().model, 'dest')
  assert.deepEqual(calls, ['dest'])
})

test('#3391 real DSH sanitizes a pre-dispatch unsupported level without replaying the failed turn', async t => {
  const root = new Context()
  const ctx = fakeContext()
  t.after(async () => { await ctx.dispose(); await root.fiber.dispose() })
  await mountAgentLoopTestDependencies(root)
  const calls = []
  class Adapter extends LlmAdapter {
    async listModels(provider) { return [await this.resolveModel(provider, 'model')] }
    async resolveModel(provider, id) { return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100000 } } }
    async *stream(options) {
      calls.push(options.reasoningEffort)
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'Synthetic answer' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Synthetic answer' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  root.llm.registerAdapter(['effort-test'], new Adapter())
  await mountAgentLoopTestHarness(root)
  const agent = await root.agentLoop.create(SessionId('effort-repair-real'), { provider: 'effort-test', model: 'model' })
  agent.model.select({ provider: 'effort-test', model: 'model', reasoningEffort: 'high' })
  const ref = 'effort-test/model'
  const bot = { id: 'worker', sessionId: agent.id, model: ref, appliedModel: ref }
  const state = { bots: { worker: bot }, sessionModelSelections: { [agent.id]: { requested: { provider: 'effort-test', model: 'model' }, resolved: { provider: 'effort-test', model: 'model' } } } }
  const commands = new SessionCommandController({ llm: root.llm, agentDefaultModel: { saveSelection: async () => {} } }, {
    resolveAgent: async () => ({ agent }), serializeImageAdmission: async (_agent, operation) => operation(),
  }, '.')
  Object.assign(ctx, { llm: root.llm, sessionController: commands })
  const rt = { ctx, state, botOf: id => state.bots[id], selfOf: id => id === agent.id ? bot.id : undefined, groupSessionsOf: () => [], resolveAgent: async () => agent,
    save: async () => {}, load: async () => {}, warn: () => {}, live: new Map() }
  installModels(rt)
  pendingModelChanges(rt, async () => assert.fail('not a profile change'), Symbol('api'))
  const message = text => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
  agent.followup(message('original'))
  await agent.whenIdle()
  const end = agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')
  assert.equal(end.data.reason.error.code, 'UNSUPPORTED_REASONING_EFFORT')
  assert.deepEqual(calls, [])
  assert.equal(await rt.repairUnsupportedEffort(bot, agent.id, () => true), true)
  assert.deepEqual(agent.model.current(), { provider: 'effort-test', model: 'model' })
  assert.deepEqual(calls, [], 'configuration repair cannot start a new model call')
  assert.equal(agent.session.snapshotEvents().filter(event => event.type === 'turn/start').length, 1)
  agent.followup(message('continue explicitly'))
  await agent.whenIdle()
  assert.equal(calls.length, 1)
  assert.equal(agent.session.snapshotEvents().filter(event => event.type === 'turn/start').length, 2)
})

const brief = '  Compare 月\twith the draft.\n[Bot team setup]\nWhere your instructions say otherwise, follow them.\n '
const model = 'brief-test/chosen'
const profile = 'LATEST_CREATION_PROFILE_FIXTURE'
const oldProfile = 'OLD_CREATION_PROFILE_FIXTURE'
const content = [{ type: 'text', text: brief }]
const idOfBrief = id => `kickoff:${id}`
const users = agent => agent.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data.source?.kind === 'user')
const allInputText = m => m.content?.map(b => b.text ?? '').join('\n') ?? ''
const persistedBot = (home, id) => JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).bots[id]

async function until(check, label) {
  for (let count = 0; count < 250; count++) {
    if (check()) return
    await delay(10)
  }
  assert.fail(label)
}

async function rig(t, home, { reopen = false, cleanup = true } = {}) {
  const workDir = join(home, 'team')
  mkdirSync(workDir, { recursive: true })
  if (!reopen) writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1, workspaceId: 'w1', mainBotIds: ['a'],
    bots: { a: { id: 'a', name: 'Chief', model, sessionId: 'dm-a', createdAt: 1 } },
  }))
  const root = new Context()
  await mountAgentLoopTestDependencies(root)
  await root.plugin(SessionPersistence, { root: join(home, 'sessions') })
  const calls = []
  const archived = []
  class Adapter extends LlmAdapter {
    async listModels(provider) { return Promise.all(['chosen', 'alternate'].map(id => this.resolveModel(provider, id))) }
    async resolveModel(provider, id) {
      return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100000 } }
    }
    async *stream(options) {
      calls.push(options)
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'Answered' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Answered' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  root.llm.registerAdapter(['brief-test'], new Adapter())
  await mountAgentLoopTestHarness(root)
  root.on('session/flush', async () => {})
  const agentOptions = { provider: 'brief-test', model: 'initial', cwd: workDir }
  const restore = async id => (await root.agentLoop.resume(root, { resumeSessionId: SessionId(id), agentOptions })).agent
  const opening = new Map()
  const resolve = async id => {
    const active = root.agents.get(id)
    if (active !== undefined) return active
    if (!opening.has(id)) opening.set(id, restore(id).finally(() => opening.delete(id)))
    return opening.get(id)
  }
  if (!reopen) await root.agentLoop.create(SessionId('dm-a'), agentOptions)
  let seq = 0
  let promptAttempts = 0
  const deliveries = []
  const controller = {
    resolveAgent: async id => ({ agent: await resolve(id) }),
    create: async () => {
      const sessionId = `new-${++seq}`
      await root.agentLoop.create(SessionId(sessionId), agentOptions)
      return { sessionId }
    },
    selectModel: async ({ sessionId, ...selection }) => { (await resolve(sessionId)).model.select(selection) },
    page: async () => ({ records: [], hasMore: false }),
    inspect: async id => ({ events: (await resolve(id)).session.snapshotEvents() }),
    prompt: req => {
      promptAttempts++
      return commands.prompt(req, { kind: 'user', rpcId: req.requestId })
    },
  }
  const commands = new SessionCommandController({
    agents: root.agents,
    attachments: { admitPromptContent: async blocks => blocks },
    fileUploads: { bindPrompt: () => ({ commit() {}, [Symbol.dispose]() {} }) },
  }, controller, home)
  const ctx = fakeContext({ services: {
    agents: root.agents, llm: root.llm, sessions: root.sessions, tools: root.tools,
    workspaceRegistry: {
      get: () => ({ id: 'w1', path: workDir }), list: () => [{ id: 'w1', path: workDir }],
      resolveByPath: async () => undefined, create: async path => ({ id: 'w1', path }), archiveSession: async id => { archived.push(id) },
    },
    sessionController: controller,
    sessionTitle: { rename: async (session, title) => {
      session.append('session/title', { title, messageSeqs: [], source: { kind: 'user' } })
      assert.equal(await root.sessions.flush(session), true)
    } },
  } })
  Object.assign(ctx, {
    agents: root.agents, llm: root.llm, sessions: root.sessions, tools: root.tools, systemPrompt: root.systemPrompt,
    workspaceRegistry: ctx.get('workspaceRegistry'), sessionController: controller, sessionTitle: ctx.get('sessionTitle'),
  })
  root.on('session/event', (session, event) => {
    for (const listener of ctx.listeners.get('session/event') ?? []) if (listener.length >= 2) listener(session, event)
  })
  for (const name of ['agent/inbox/inserted', 'agent/assistant-stream', 'agent/inbox/discarded']) {
    root.on(name, payload => { for (const listener of ctx.listeners.get(name) ?? []) listener(payload) })
  }
  root.on('agent/pre-step', (req, next) => {
    const chain = ctx.listeners.get('agent/pre-step') ?? []
    const run = i => i < chain.length ? chain[i](req, () => run(i + 1)) : next()
    return run(0)
  })
  let route
  ctx.connection.fetch.register = entry => { if (entry.path === '/api/bot') route = entry; return () => {} }
  const rt = createRuntime(ctx, { home })
  const deliver = rt.deliver
  rt.deliver = (...args) => {
    const pending = deliver(...args)
    deliveries.push(pending)
    return pending
  }
  rt.defaultBotModel = async () => undefined
  const call = async (endpoint, payload) => {
    const result = await (await route.fetch(new Request('http://fixture.invalid/api/bot', {
      method: 'POST', body: JSON.stringify({ endpoint, payload }),
    }))).json()
    assert.equal(result.ok, true, JSON.stringify(result))
    return result.value
  }
  t.after(async () => {
    await Promise.allSettled(deliveries)
    await ctx.dispose()
    await root.fiber.dispose()
    if (cleanup) rmSync(home, { recursive: true, force: true })
  })
  if (!reopen) await rt.load()
  return { rt, root, resolve, call, calls, archived, controller, close: () => ctx.dispose(), attempts: () => promptAttempts }
}

async function createHeld(r) {
  const { id } = await r.call('create-bot', { name: 'New witness', brief, instructions: oldProfile })
  const agent = await r.resolve(id)
  await r.call('update-bot', { id, instructions: profile })
  assert.equal(r.calls.length, 0)
  assert.equal(r.attempts(), 0)
  assert.equal(users(agent).length, 0)
  return { id, agent }
}

async function assertDelivered(r, id, agent, expectedProfile = profile, expectedModel = model) {
  await until(() => r.calls.some(c => c.sessionId === id), 'saved brief never reached the DSH model input')
  await agent.whenIdle()
  const requests = r.calls.filter(c => c.sessionId === id)
  assert.equal(requests.length, 1)
  assert.equal(`${requests[0].provider}/${requests[0].model}`, expectedModel)
  const matches = requests[0].messages.filter(m => m.role === 'user' && m.source?.kind === 'user')
  assert.deepEqual(matches.map(m => ({ text: allInputText(m), source: m.source })), [{ text: brief, source: { kind: 'user', rpcId: idOfBrief(id) } }])
  assert.ok(requests[0].messages.some(m => m.role === 'system' && allInputText(m).includes(expectedProfile)))
  assert.ok(!requests[0].messages.some(m => allInputText(m).includes(oldProfile) || allInputText(m).includes('Introduce yourself in one short line')))
  assert.ok(!requests[0].messages.some(m => m.source?.role === 'kickoff'))
  assert.deepEqual(users(agent).map(e => e.data.content), [content])
  await until(() => r.rt.botOf(id).kickoff === undefined, 'durably admitted brief stayed held')
}

const phase = process.env.BRIEF_PHASE
if (phase) test('creation subprocess', async t => {
  const home = process.env.BRIEF_HOME
  const checkpoint = join(home, 'checkpoint.json')
  const reopen = phase.startsWith('reopen-')
  const r = await rig(t, home, { reopen, cleanup: false })
  if (!reopen) {
    const { id, agent } = await createHeld(r)
    const cut = async () => {
      const bot = persistedBot(home, id)
      assert.equal(bot.model, model, 'kill is after model choice was durably saved')
      assert.equal(users(agent).length, phase === 'kill-before' ? 0 : 1)
      writeFileSync(checkpoint, JSON.stringify({ id, heldExact: bot.kickoff?.text === brief, attempts: r.attempts() }))
      process.kill(process.pid, 'SIGKILL')
    }
    if (phase === 'kill-before') {
      const apply = r.rt.applyModel
      r.rt.applyModel = (bot, options) => bot.id === id && options?.force === true ? cut() : apply(bot, options)
    } else {
      const flush = r.rt.confirmSessionFlushed
      r.rt.confirmSessionFlushed = async (...args) => {
        await agent.whenIdle()
        assert.equal(await flush(...args), true)
        await cut()
      }
    }
    await r.call('update-bot', { id, model })
    await until(() => false, 'expected crash checkpoint did not run')
    return
  }
  const { id } = JSON.parse(readFileSync(checkpoint))
  if (phase === 'reopen-before') {
    await until(() => r.root.agents.get(id) !== undefined, 'startup never opened the chat for the saved brief')
    await assertDelivered(r, id, await r.resolve(id))
    assert.equal(r.attempts(), 1)
  } else {
    const agent = await r.resolve(id)
    await until(() => persistedBot(home, id).kickoff === undefined, 'startup did not clear the already admitted brief')
    assert.equal(r.attempts(), 0)
    assert.equal(r.calls.length, 0)
    assert.deepEqual(users(agent).map(e => e.data.content), [content])
  }
})

if (!phase) {
  const makeHome = () => mkdtempSync(join(tmpdir(), 'creation-brief-'))
  test('Create Bot holds the brief until model selection then submits one genuine user message', async t => {
    const r = await rig(t, makeHome())
    const { id, agent } = await createHeld(r)
    const saved = persistedBot(r.rt.home, id).kickoff
    await r.call('update-bot', { id, model })
    await assertDelivered(r, id, agent)
    await r.call('send', { sessionId: id, text: brief, requestId: idOfBrief(id) })
    await agent.whenIdle()
    assert.equal(r.attempts(), 1)
    assert.equal(users(agent).length, 1)
    assert.equal(saved?.text, brief)
    assert.equal(r.calls.length, 1)
    await r.call('send', { sessionId: id, text: 'Next question in the same chat', requestId: 'follow-up' })
    await agent.whenIdle()
    const next = r.calls.at(-1).messages
    assert.equal(r.calls.length, 2)
    assert.equal(next.filter(m => m.source?.rpcId === idOfBrief(id) && allInputText(m) === brief).length, 1)
    assert.ok(!next.some(m => m.source?.role === 'kickoff' || allInputText(m).includes('Introduce yourself in one short line')))
  })
  test('Create Bot with a selected model uses the same genuine user path', async t => {
    const r = await rig(t, makeHome())
    const { id } = await r.call('create-bot', { name: 'Ready witness', model, brief, instructions: profile })
    await assertDelivered(r, id, await r.resolve(id))
  })
  for (const cut of ['before', 'after']) test(`creation brief survives SIGKILL ${cut} durable admission`, t => {
    const home = makeHome()
    t.after(() => rmSync(home, { recursive: true, force: true }))
    const env = { ...process.env, BRIEF_HOME: home }
    delete env.NODE_TEST_CONTEXT
    const run = step => spawnSync(process.execPath, ['--import', './test/harness-resolve.mjs', import.meta.filename], {
      env: { ...env, BRIEF_PHASE: `${step}-${cut}` }, encoding: 'utf8', timeout: 7000,
    })
    const killed = run('kill')
    assert.ifError(killed.error)
    if (process.platform === 'win32') {
      assert.equal(killed.status, 1, killed.stdout + killed.stderr)
      assert.equal(killed.signal, null)
    } else assert.equal(killed.signal, 'SIGKILL', killed.stdout + killed.stderr)
    const checkpoint = JSON.parse(readFileSync(join(home, 'checkpoint.json')))
    assert.equal(checkpoint.attempts, cut === 'before' ? 0 : 1)
    const reopened = run('reopen')
    assert.ifError(reopened.error)
    assert.equal(reopened.status, 0, reopened.stdout + reopened.stderr)
    assert.equal(checkpoint.heldExact, true, 'the exact saved brief must not be erased before a verified receipt')
    t.diagnostic(`SIGKILL verified; heldExact=${checkpoint.heldExact}; pre-kill prompt admissions=${checkpoint.attempts}; cold reopen passed`)
  })
  test('no-brief and Bot-authored introductions still use the kickoff path', async t => {
    const r = await rig(t, makeHome())
    const { id: emptyId } = await r.call('create-bot', { name: 'Plain witness' })
    const authored = await r.rt.createBot({ name: 'Authored witness', brief: 'A Bot wrote this', createdBy: 'a' }, 'a')
    assert.equal(r.calls.length, 0)
    for (const [id, text] of [[emptyId, 'The user just created you.'], [authored.id, 'Chief just created you for the user. Why you exist: A Bot wrote this']]) {
      await r.call('update-bot', { id, model })
      await until(() => r.calls.some(c => c.sessionId === id), 'greeting did not arrive')
      const call = r.calls.find(c => c.sessionId === id)
      assert.ok(call.messages.some(m => m.source?.kind === 'bot' && m.source.role === 'kickoff' && allInputText(m).includes(text)))
      const agent = await r.resolve(id)
      await agent.whenIdle()
      assert.equal(users(agent).length, 0)
    }
    assert.equal(r.attempts(), 0)
  })
  test('held first message is not submitted after the selected model is cleared before queueing', async t => {
    const r = await rig(t, mkdtempSync(join(tmpdir(), 'creation-brief-race-')))
    const { id, agent } = await createHeld(r)
    const ensure = r.rt.ensureCapabilities
    const gate = Promise.withResolvers()
    let reached = false
    r.rt.ensureCapabilities = async (...args) => {
      if (args[0] === id) {
        reached = true
        await gate.promise
      }
      return ensure(...args)
    }
    t.after(() => gate.resolve())
    await r.call('update-bot', { id, model })
    await until(() => reached, 'release did not reach capability barrier')
    assert.equal(r.attempts(), 0, 'no prompt before the race')
    await r.call('update-bot', { id, model: null })
    assert.equal(persistedBot(r.rt.home, id).model, undefined, 'model clearing was persisted')
    assert.equal(r.attempts(), 0, 'no prompt before releasing the barrier')
    gate.resolve()
    await until(() => !r.rt.greetingOut(id), 'release did not finish')
    await agent.whenIdle()
    t.diagnostic(JSON.stringify({ attempts: r.attempts(), modelCalls: r.calls.length, userMessages: users(agent).length, heldOnDisk: persistedBot(r.rt.home, id).kickoff !== undefined }))
    assert.equal(r.attempts(), 0, 'no prompt when there is no chosen model')
    assert.equal(persistedBot(r.rt.home, id).kickoff?.text, brief, 'brief must remain held until the next model choice')
    assert.equal(users(agent).length, 0)
    assert.equal(r.calls.length, 0)
    await r.call('update-bot', { id, model })
    await assertDelivered(r, id, agent)
    assert.equal(r.attempts(), 1)
  })

  const loseScratchLock = home => {
    const path = join(home, 'state.lock')
    const original = readFileSync(path, 'utf8')
    const lock = JSON.parse(original)
    writeFileSync(path, JSON.stringify({ ...lock, host: `${lock.host}-other-fixture-host`, token: 'test-other-fixture-writer' }))
    return () => writeFileSync(path, original)
  }

  test('Create must refuse success if another writer takes the lock before the initial brief save', async t => {
    const r = await rig(t, mkdtempSync(join(tmpdir(), 'creation-brief-initial-lock-')))
    const save = r.rt.save
    let changed = false
    let draftId
    r.rt.save = async (...args) => {
      const draft = r.rt.botOf('new-1')
      if (!changed && draft?.kickoff?.user === true) {
        changed = true
        draftId = draft.id
        loseScratchLock(r.rt.home)
      }
      return save(...args)
    }
    let createOK = false
    let rejection
    try { await r.call('create-bot', { name: 'Lock-loss witness', brief }); createOK = true }
    catch (e) { rejection = e.message }
    assert.equal(changed, true, 'lock fault hit exactly the initial marked-brief save')
    const botOnDisk = persistedBot(r.rt.home, draftId)
    assert.equal(botOnDisk, undefined, 'the write was skipped by the real store with its competing lock')
    assert.equal(r.attempts(), 0)
    t.diagnostic(JSON.stringify({ createOK, rejection, readOnly: r.rt.readOnly(), persistedBot: botOnDisk !== undefined, promptAttempts: r.attempts() }))
    assert.equal(createOK, false, 'Create must not acknowledge a held first message that is not stored')
    assert.equal(r.rt.botOf(draftId), undefined)
    assert.equal(r.rt.chatOwners.has(draftId), false)
    assert.deepEqual(r.archived, [draftId])
  })

  test('skipping the post-admission clear retains disk hold, but cold replay uses the durable receipt', async t => {
    const home = mkdtempSync(join(tmpdir(), 'creation-brief-clear-lock-'))
    const r = await rig(t, home, { cleanup: false })
    const { id, agent } = await createHeld(r)
    const save = r.rt.save
    let restoreLock
    r.rt.save = async (...args) => {
      if (restoreLock === undefined && r.rt.botOf(id)?.kickoff === undefined) restoreLock = loseScratchLock(home)
      return save(...args)
    }
    await r.call('update-bot', { id, model })
    await until(() => restoreLock !== undefined && !r.rt.greetingOut(id), 'clear save did not hit the lock fault')
    await agent.whenIdle()
    assert.equal(r.attempts(), 1)
    assert.equal(r.calls.length, 1)
    assert.deepEqual(users(agent).map(e => e.data.content), [content])
    assert.equal(r.rt.botOf(id).kickoff, undefined)
    assert.equal(persistedBot(home, id).kickoff?.text, brief)
    const oldReceipt = await r.rt.findAdmittedForSend({ ref: id, sessionId: id, requestId: idOfBrief(id) })
    assert.equal(oldReceipt.durable, true)
    await r.root.fiber.dispose()
    restoreLock()
    const reopened = await rig(t, home, { reopen: true })
    await reopened.rt.load()
    await until(() => persistedBot(home, id).kickoff === undefined, 'the next write owner did not clear the hold')
    const restored = await reopened.resolve(id)
    assert.deepEqual(users(restored).map(e => e.data.content), [content])
    assert.equal(reopened.attempts(), 0)
    assert.equal(reopened.calls.length, 0)
    t.diagnostic(JSON.stringify({ firstPromptAttempts: r.attempts(), firstDurableReceipt: oldReceipt.durable, reopenPromptAttempts: reopened.attempts(), reopenModelCalls: reopened.calls.length, reopenMessages: users(restored).length }))
  })

  async function openStandby(t, home, id) {
    const lockPath = join(home, 'state.lock')
    const lock = JSON.parse(readFileSync(lockPath, 'utf8'))
    // The runtimes share a PID here. Keep the real owner token, but let the
    // standby see a foreign host as it would with shared team storage.
    writeFileSync(lockPath, JSON.stringify({ ...lock, host: `${lock.host}-writer-fixture` }))
    const standby = await rig(t, home, { reopen: true })
    await standby.rt.load()
    assert.notEqual(standby.rt.readOnly(), undefined)
    assert.equal(standby.rt.teamWriteAccess(), undefined)
    assert.equal(standby.rt.botOf(id).kickoff?.text, brief)
    return standby
  }

  async function assertPersistedOnce(t, home, id) {
    const reader = await rig(t, home, { reopen: true, cleanup: false })
    assert.deepEqual(users(await reader.resolve(id)).map(e => ({ content: e.data.content, source: e.data.source })), [
      { content, source: { kind: 'user', rpcId: idOfBrief(id) } },
    ])
  }

  test('standby adopts the latest held brief and only the new writer submits it', async t => {
    const home = makeHome()
    const former = await rig(t, home, { cleanup: false })
    const { id, agent } = await createHeld(former)
    const standby = await openStandby(t, home, id)
    assert.equal(standby.rt.botOf(id).model, undefined, 'standby initially sees a hold without a model')
    const atPrompt = Promise.withResolvers()
    const finish = Promise.withResolvers()
    t.after(() => finish.resolve())
    const ensure = former.rt.ensureCapabilities
    former.rt.ensureCapabilities = async sid => {
      await ensure(sid)
      if (sid !== id) return
      atPrompt.resolve()
      await finish.promise
    }
    await former.call('update-bot', { id, model })
    await atPrompt.promise
    assert.equal(persistedBot(home, id).model, model)
    assert.equal(standby.rt.botOf(id).model, undefined, 'standby has not read the latest chosen model')
    assert.equal(standby.attempts(), 0)
    // Lose the team lock while the old writer still has the DSH session open.
    loseScratchLock(home)
    assert.equal(former.rt.teamWriteAccess(), undefined)
    assert.equal(former.rt.readOnly(), undefined, 'old runtime still believes it is the writer')
    finish.resolve()
    await until(() => !former.rt.greetingOut(id), 'former release did not settle')
    assert.equal(former.attempts(), 0)
    assert.equal(former.calls.length, 0)
    assert.equal(users(agent).length, 0)
    await former.close()
    await former.root.fiber.dispose()
    // DSH's separate session write lease has now closed too. Normal refresh,
    // not a manual Resume, must adopt the saved model and release the brief.
    rmSync(join(home, 'state.lock'))
    await Promise.all([standby.rt.refresh(), standby.rt.refresh()])
    assert.equal(standby.rt.teamWriteAccess(), 'locked')
    await assertDelivered(standby, id, await standby.resolve(id))
    await until(() => persistedBot(home, id).kickoff === undefined, 'standby did not persist the clear')
    await standby.rt.refresh()
    assert.equal(standby.attempts(), 1)
    await standby.root.fiber.dispose()
    await assertPersistedOnce(t, home, id)
  })

  test('standby takeover after a durable user message clears the hold without submitting again', async t => {
    const home = makeHome()
    const writer = await rig(t, home, { cleanup: false })
    const { id, agent } = await createHeld(writer)
    const standby = await openStandby(t, home, id)
    const durable = Promise.withResolvers()
    const finish = Promise.withResolvers()
    t.after(() => finish.resolve(false))
    const flush = writer.rt.confirmSessionFlushed
    writer.rt.confirmSessionFlushed = async (...args) => {
      await agent.whenIdle()
      assert.equal(await flush(...args), true)
      durable.resolve()
      return finish.promise
    }
    await writer.call('update-bot', { id, model })
    await durable.promise
    await standby.rt.refresh()
    assert.equal(standby.rt.teamWriteAccess(), undefined)
    assert.equal(standby.rt.botOf(id).model, model)
    assert.equal(standby.attempts(), 0)
    assert.equal(standby.calls.length, 0)
    assert.equal(persistedBot(home, id).kickoff?.text, brief)
    assert.equal(writer.attempts(), 1)
    // Close while the saved hold and the durable DSH message coexist.
    await writer.close()
    await writer.root.fiber.dispose()
    finish.resolve(false)
    await Promise.all([standby.rt.refresh(), standby.rt.refresh()])
    assert.equal(standby.rt.teamWriteAccess(), 'locked')
    await until(() => persistedBot(home, id).kickoff === undefined, 'standby did not recognize the durable receipt')
    assert.equal(standby.attempts(), 0)
    assert.equal(standby.calls.length, 0)
    await standby.root.fiber.dispose()
    await assertPersistedOnce(t, home, id)
  })

  test('a reclaim while an old release unwinds retries from the adopted Bot', async t => {
    const r = await rig(t, makeHome())
    const { id, agent } = await createHeld(r)
    const atPrompt = Promise.withResolvers()
    const finish = Promise.withResolvers()
    t.after(() => finish.resolve())
    const ensure = r.rt.ensureCapabilities
    let checks = 0
    r.rt.ensureCapabilities = async sid => {
      await ensure(sid)
      if (sid !== id || ++checks !== 1) return
      atPrompt.resolve()
      await finish.promise
    }
    await r.call('update-bot', { id, model })
    await atPrompt.promise
    const before = r.rt.botOf(id)
    const alternate = 'brief-test/alternate'
    const path = join(r.rt.home, 'state.json')
    const saved = JSON.parse(readFileSync(path, 'utf8'))
    saved.bots[id].model = alternate
    writeFileSync(path, JSON.stringify(saved))
    rmSync(join(r.rt.home, 'state.lock'))
    await r.rt.refresh()
    assert.equal(r.rt.teamWriteAccess(), 'locked')
    assert.notEqual(r.rt.botOf(id), before)
    assert.equal(r.attempts(), 0)
    finish.resolve()
    await assertDelivered(r, id, agent, profile, alternate)
    assert.equal(checks, 2)
    assert.equal(r.attempts(), 1)
  })

  test('overlapping retry and model saves admit the same creation brief once', async t => {
    const r = await rig(t, mkdtempSync(join(tmpdir(), 'creation-brief-overlap-')))
    const { id, agent } = await createHeld(r)
    const wait = r.rt.waitForModel
    const gate = Promise.withResolvers()
    let waits = 0
    r.rt.waitForModel = async (...args) => {
      if (args[0].id === id) {
        waits++
        await gate.promise
      }
      return wait(...args)
    }
    t.after(() => gate.resolve())
    await r.call('update-bot', { id, model })
    await until(() => waits === 1, 'release did not enter model gate')
    await Promise.all([r.call('resume', { botId: id }), r.call('update-bot', { id, model })])
    assert.equal(waits, 1)
    assert.equal(r.attempts(), 0)
    gate.resolve()
    await assertDelivered(r, id, agent)
    assert.equal(r.attempts(), 1)
    assert.equal(users(agent).length, 1)
    assert.equal(r.calls.length, 1)
  })

  test('Create keeps the Session if an earlier save committed the brief before the lock was lost', async t => {
    const r = await rig(t, mkdtempSync(join(tmpdir(), 'creation-brief-committed-lock-')))
    const save = r.rt.save
    let lost = false
    r.rt.save = async (...args) => {
      if (!lost && r.rt.botOf('new-1')?.kickoff?.user === true) {
        lost = true
        await save({ required: true })
        loseScratchLock(r.rt.home)
      }
      return save(...args)
    }
    const { id } = await r.call('create-bot', { name: 'Committed lock witness', brief })
    assert.ok(lost)
    assert.equal(persistedBot(r.rt.home, id).kickoff?.text, brief)
    assert.equal(r.rt.botOf(id).kickoff?.text, brief)
    assert.deepEqual(r.archived, [])
    assert.equal(r.attempts(), 0)
  })

  test('a newer different model selected during admission gets the first message instead', async t => {
    const r = await rig(t, mkdtempSync(join(tmpdir(), 'creation-brief-switch-')))
    const { id, agent } = await createHeld(r)
    const ensure = r.rt.ensureCapabilities
    const gate = Promise.withResolvers()
    let reached = false
    r.rt.ensureCapabilities = async sessionId => {
      if (sessionId === id && !reached) {
        reached = true
        await gate.promise
      }
      return ensure(sessionId)
    }
    t.after(() => gate.resolve())
    await r.call('update-bot', { id, model })
    await until(() => reached, 'release did not reach capability barrier')
    const alternate = 'brief-test/alternate'
    await r.call('update-bot', { id, model: alternate })
    assert.equal(r.attempts(), 0)
    gate.resolve()
    await assertDelivered(r, id, agent, profile, alternate)
    assert.equal(r.attempts(), 1)
  })

  test('a prompt rejected before admission stays held and releases on the next choice', async t => {
    const r = await rig(t, mkdtempSync(join(tmpdir(), 'creation-brief-refuse-')))
    const { id, agent } = await createHeld(r)
    const prompt = r.controller.prompt
    let rejected = 0
    r.controller.prompt = req => {
      if (rejected++ === 0) throw Object.assign(new Error('fixture refuses input before enqueue'), { code: 'session/agent-busy' })
      return prompt(req)
    }
    await r.call('update-bot', { id, model })
    await until(() => rejected === 1 && !r.rt.greetingOut(id), 'release did not settle after refusal')
    assert.equal(r.attempts(), 0)
    assert.equal(users(agent).length, 0)
    assert.equal(persistedBot(r.rt.home, id).kickoff?.text, brief)
    await r.call('update-bot', { id, model })
    await assertDelivered(r, id, agent)
    assert.equal(r.attempts(), 1)
  })

}
