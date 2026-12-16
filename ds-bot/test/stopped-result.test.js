import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as realDelay } from 'node:timers/promises'
import { createRuntime } from '../index.js'
import { answerSender } from '../src/host/turns.js'
import { BOT_HOP_LIMIT, BOT_TURN_LIMIT } from '../src/host/bot-response-policy.js'
import { fakeContext } from './fake-ctx.js'

// A result that may not start a turn still has to reach the person waiting for it:
// it closes the work, keeps the answer and why on the caller's chat, shows once across
// a replay or a restart, and never runs a model.

const seed = () => ({
  version: 1,
  mainBotIds: ['a'],
  bots: {
    a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 },
    b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', createdAt: 2 },
  },
  rooms: {},
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  works: {},
  questions: {},
  prefs: {},
  revision: 0,
})

const started = new Map()

async function start(home) {
  const ctx = fakeContext()
  const agents = new Map()
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      const calls = []
      const inbox = { nextStep: [], nextTurn: [], remove: () => false }
      const keep = message => { calls.push(message) }
      agents.set(sessionId, { id: sessionId, session: { id: sessionId }, status: 'idle', calls, inbox, followup: keep, steer: keep, cancel() {} })
    }
    return agents.get(sessionId)
  }
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async path => ({ id: 'w1', path }), archiveSession: async () => {} },
    sessionController: {
      create: async () => ({ sessionId: 's1' }),
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
      inspect: async () => ({ events: [] }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => { route = options; return register(options) }
  const rt = createRuntime(ctx, { home })
  await rt.load()
  const call = async (endpoint, payload) => (await route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))).json()
  const host = { ctx, rt, agentOf, call, stop: () => ctx.dispose() }
  started.set(home, [...(started.get(home) ?? []), host])
  return host
}

const freshHome = (t, state = seed()) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-stopped-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(state))
  t.after(async () => {
    for (const host of started.get(home) ?? []) await host.stop()
    started.delete(home)
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
  return home
}
const stateOf = home => JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
// `id` is the request Chief gave Writer; `x1` is the work that request hangs under, so
// releasing its wait is what keeps Chief from being left waiting for a result.
const waitingFor = id => ({
  x1: { from: 'user', to: 'a', open: [id], results: [], at: 1 },
  [id]: { from: 'a', to: 'b', parent: 'x1', open: [], results: [], at: 2 },
})
const waitReleased = (home, id) => {
  const { works = {}, closedWorks = {} } = stateOf(home)
  return works[id] === undefined && closedWorks[id]?.status === 'closed' && works.x1?.open?.includes(id) === false
}
const settle = async (check, ms = 3000) => {
  const until = Date.now() + ms
  while (!check() && Date.now() < until) await realDelay(10)
  assert.ok(check(), 'condition not reached')
}

// Writer answered a request from Chief; that request's task is at its hop limit.
const route = (task, extra = {}) => ({ task, key: `k-${task}`, sender: 'a', recipient: 'b', hops: 1, trail: ['a'], ...extra })

test('a result over the hop limit closes its work and is kept once, without a turn', async (t) => {
  const state = seed()
  state.works = waitingFor('r1')
  state.botRouting = { events: {}, tasks: {}, findings: {} }
  const home = freshHome(t, state)
  const host = await start(home)
  const { rt } = host
  // Six hops are already spent: the answer that comes back may not open the seventh.
  const source = { kind: 'bot', role: 'request', exchangeId: 'r1', senderSessionId: 'a', routing: route('hop-task', { hops: BOT_HOP_LIMIT }) }

  answerSender(rt, 'b', source, 'The reference passes, with one note on hole spacing.')
  await settle(() => rt.stoppedResultsOf('a').length === 1 && waitReleased(home, source.exchangeId))
  // No model turn was started for Chief.
  assert.equal(host.agentOf('a').calls.length, 0)
  const [kept] = rt.stoppedResultsOf('a')
  assert.equal(kept.text, 'The reference passes, with one note on hole spacing.')
  assert.equal(kept.reason, 'chain-hop-limit')
  assert.equal(kept.fromName, 'Writer')
  assert.equal(kept.id, 'reply:r1')
  // The tracked work is closed, so Chief is not left waiting.
  assert.ok(waitReleased(home, 'r1'))
  // The entry is chat data of its own: the roster does not carry it, and the dock reads
  // it through the ordinary channel endpoint by the chat it belongs to.
  assert.doesNotMatch(JSON.stringify(await host.call('state', {})), /The reference passes/)
  const list = await host.call('stopped-results', { sessionId: 'a' })
  assert.equal(list.ok, true)
  assert.equal(list.value.length, 1)
  assert.equal(list.value[0].reason, 'chain-hop-limit')

  // A replay of the same result adds nothing and still wakes nobody.
  answerSender(rt, 'b', source, 'The reference passes, with one note on hole spacing.')
  await realDelay(60)
  assert.equal(rt.stoppedResultsOf('a').length, 1)
  assert.equal(host.agentOf('a').calls.length, 0)

  // A restart keeps exactly the one entry and starts no turn.
  await host.stop()
  const again = await start(home)
  assert.equal(again.rt.stoppedResultsOf('a').length, 1)
  assert.equal(again.agentOf('a').calls.length, 0)
  assert.equal((await again.call('stopped-results', { sessionId: 'a' })).value[0].text, 'The reference passes, with one note on hole spacing.')
})

test('a result over the task turn limit is kept the same way', async (t) => {
  const state = seed()
  state.works = waitingFor('r2')
  state.botRouting = { events: {}, tasks: { 'turn-task': BOT_TURN_LIMIT }, findings: {} }
  const home = freshHome(t, state)
  const host = await start(home)
  const { rt } = host
  const source = { kind: 'bot', role: 'request', exchangeId: 'r2', senderSessionId: 'a', routing: route('turn-task') }
  answerSender(rt, 'b', source, 'Round two is done.')
  // The hop ceiling is fine here; only the task's turns are gone.
  await settle(() => rt.stoppedResultsOf('a').length === 1 && waitReleased(home, source.exchangeId))
  assert.equal(rt.stoppedResultsOf('a')[0].reason, 'task-turn-limit')
  assert.equal(host.agentOf('a').calls.length, 0)
  assert.ok(waitReleased(home, 'r2'))
})

test('a result the policy may still admit wakes once and is never also kept', async (t) => {
  const state = seed()
  state.works = waitingFor('r3')
  state.botRouting = { events: {}, tasks: {}, findings: {} }
  const home = freshHome(t, state)
  const host = await start(home)
  const { rt } = host
  answerSender(rt, 'b', { kind: 'bot', role: 'request', exchangeId: 'r3', senderSessionId: 'a', routing: { task: 'ok-task', key: 'k3', sender: 'a', recipient: 'b', hops: 1, trail: ['a'] } }, 'All clear.')
  await settle(() => host.agentOf('a').calls.length === 1)
  assert.match(host.agentOf('a').calls[0].content.map(b => b.text).join(''), /All clear\./)
  assert.equal(rt.stoppedResultsOf('a').length, 0)
})

test('the entry is per group only from the group the result was refused in', async (t) => {
  const state = seed()
  state.rooms = {
    g1: { id: 'g1', sessionId: 'room-1', name: 'Build', members: ['a', 'b'], mode: 'admin', admin: 'a', sessions: { a: 'ga', b: 'gb' }, log: [], seq: 0, seen: {} },
    g2: { id: 'g2', name: 'Other', members: ['a', 'b'], mode: 'admin', admin: 'a', sessions: { a: 'ha', b: 'hb' }, log: [], seq: 0, seen: {} },
  }
  state.works = waitingFor('r4')
  const home = freshHome(t, state)
  const host = await start(home)
  const { rt } = host
  const source = { kind: 'bot', role: 'request', exchangeId: 'r4', senderSessionId: 'a', senderRoomId: 'g1', routing: route('group-task', { hops: BOT_HOP_LIMIT, roomId: 'g1' }) }
  answerSender(rt, 'gb', source, 'Group verdict: revise the toolpath.')
  await settle(() => rt.stoppedResultsOf('room-1').length === 1 && waitReleased(home, 'r4'))
  const list = sid => host.call('stopped-results', { sessionId: sid }).then(result => result.value)
  const [receipt] = await list('room-1')
  assert.equal(receipt.text, 'Group verdict: revise the toolpath.')
  assert.equal(receipt.reason, 'chain-hop-limit')
  assert.equal(host.agentOf('ga').calls.length, 0)
  for (const sid of ['g2', 'a', 'b']) assert.deepEqual(await list(sid), [], sid)
  assert.equal(answerSender(rt, 'gb', source, 'Duplicate group verdict.'), false)
  await host.stop()
  const again = await start(home)
  assert.deepEqual((await again.call('stopped-results', { sessionId: 'room-1' })).value, [receipt])
  assert.equal(again.agentOf('ga').calls.length, 0)
})


test('a refusal at admission survives a failure before the receipt is written', async t => {
  const state = seed()
  state.works = waitingFor('recover')
  const home = freshHome(t, state)
  const host = await start(home)
  const { rt } = host
  const append = rt.ledger.append
  rt.ledger.append = (book, entry) => {
    if (book === 'stopped-results-a') throw new Error('simulated receipt write failure')
    return append(book, entry)
  }
  const work = rt.closeWork('recover', 'Writer', 'Recover this result.')
  const reply = { fromId: 'b', toId: 'a', role: 'reply', exchangeId: 'reply:recover', replyTo: 'recover', work,
    parent: route('recovery-task', { hops: BOT_HOP_LIMIT }), text: 'Recover this result.' }
  await assert.rejects(rt.deliver(reply), { delivered: true })
  assert.equal(rt.unreadOf('a').find(args => args.exchangeId === reply.exchangeId)?.passiveReason, 'chain-hop-limit')
  assert.deepEqual(rt.stoppedResultsOf('a'), [])
  assert.equal(host.agentOf('a').calls.length, 0)
  await host.stop()

  const again = await start(home)
  // Startup may settle the now-unblocked parent completely. Both outcomes require
  // the exact child to be closed and no parent wait to survive.
  const released = () => {
    const { works = {}, closedWorks = {} } = stateOf(home)
    return waitReleased(home, 'recover') || (works.recover === undefined && closedWorks.recover?.status === 'closed'
      && works.x1 === undefined && closedWorks.x1?.status === 'closed')
  }
  await settle(() => again.rt.stoppedResultsOf('a').length === 1
    && released() && again.rt.unreadOf('a').length === 0, 6000)
  await again.rt.deliver(reply)
  const result = await again.call('stopped-results', { sessionId: 'a' })
  assert.deepEqual(result.value.map(item => [item.text, item.reason]), [['Recover this result.', 'chain-hop-limit']])
  assert.equal(again.agentOf('a').calls.length, 0)
})

for (const changeDuringStep of [false, true]) {
  test(`a policy change ${changeDuringStep ? 'during' : 'before'} dispatch keeps the queued result without model input`, async t => {
    const state = seed()
    state.works = waitingFor('dispatch')
    const home = freshHome(t, state)
    const { ctx, rt, agentOf, call, stop } = await start(home)
    const work = rt.closeWork('dispatch', 'Writer', 'Queued verdict.')
    const reply = { fromId: 'b', toId: 'a', role: 'reply', exchangeId: 'reply:dispatch', replyTo: 'dispatch', work, text: 'Queued verdict.' }
    await Promise.all([rt.deliver(reply), rt.deliver(reply)])
    const agent = agentOf('a')
    assert.equal(agent.calls.length, 1, 'normal admission enqueues a single reply')
    assert.equal(rt.unreadOf('a').length, 1)
    assert.deepEqual(rt.stoppedResultsOf('a'), [])
    const hook = ctx.listeners.get('agent/pre-step').find(callback => String(callback).includes('automaticSource'))
    assert.ok(hook)
    const messages = agent.calls.slice()
    if (!changeDuringStep) rt.state.bots.a.botResponse = { mode: 'off' }
    const step = () => hook({ agent, messages, step: 1 }, async () => {
      rt.state.bots.a.botResponse = { mode: 'off' }
      return { kind: 'enter', messages }
    })
    assert.deepEqual(await step(), { kind: 'enter', messages: [] })
    assert.ok(waitReleased(home, 'dispatch'))
    assert.deepEqual(rt.unreadOf('a'), [])
    assert.deepEqual(await step(), { kind: 'enter', messages: [] }, 'a stale inbox copy cannot reach the model')
    const { value: receipts } = await call('stopped-results', { sessionId: 'a' })
    assert.deepEqual(receipts.map(item => [item.text, item.reason]), [['Queued verdict.', 'recipient-off']])
    await stop()
    const again = await start(home)
    await again.rt.deliver(reply)
    assert.deepEqual((await again.call('stopped-results', { sessionId: 'a' })).value, receipts)
    assert.deepEqual(again.agentOf('a').calls, [])
  })
}
