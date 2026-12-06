import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { RESUME_DELAY_MS } from '../src/host/resume.js'
import { fakeContext } from './fake-ctx.js'

const seedState = () => ({
  version: 1,
  mainBotIds: ['driver'],
  bots: {
    driver: { id: 'driver', name: 'Driver', role: 'Lead', sessionId: 'driver', createdAt: 1 },
    planner: {
      id: 'planner',
      name: 'Planner',
      role: 'Plan',
      sessionId: 'planner',
      createdAt: 2,
      responsibility: { preset: 'coordinator', categories: ['coordination', 'general'] },
    },
    reviewer: {
      id: 'reviewer',
      name: 'Reviewer',
      role: 'Review',
      sessionId: 'reviewer',
      createdAt: 3,
      responsibility: { preset: 'reviewer', categories: ['review'] },
    },
  },
  rooms: {
    r1: {
      id: 'r1',
      name: 'Ops',
      members: ['driver', 'planner'],
      mode: 'admin',
      admin: 'driver',
      named: true,
      sessions: { driver: 'g-driver', planner: 'g-planner' },
      log: [],
      seq: 0,
      seen: {},
    },
  },
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  prefs: {},
  revision: 0,
})

async function startHost(t, { home: existingHome, sessionEvents, captureResume = false, liveAgents } = {}) {
  const home = existingHome ?? mkdtempSync(join(tmpdir(), 'ds-bot-continuous-'))
  if (existingHome === undefined) {
    writeFileSync(join(home, 'state.json'), JSON.stringify(seedState()))
  }
  const services = liveAgents
    ? { agents: { list: () => liveAgents, get: id => liveAgents.find(a => a?.id === id || a?.session?.id === id) } }
    : {}
  const ctx = fakeContext({ services })
  const agents = new Map()
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      const calls = []
      const held = []
      const nextStep = []
      const inbox = {
        nextStep,
        nextTurn: held,
        remove(id) {
          for (const list of [nextStep, held]) {
            const at = list.findIndex(message => message.id === id)
            if (at !== -1) { list.splice(at, 1); return true }
          }
          return false
        },
      }
      const keep = list => message => { calls.push(message); list.push(message) }
      agents.set(sessionId, {
        id: sessionId,
        session: { id: sessionId },
        calls,
        inbox,
        followup: keep(held),
        steer: keep(nextStep),
        inject: keep(nextStep),
        status: 'idle',
      })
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
      ...(sessionEvents ? { inspect: async sid => ({ events: sessionEvents(sid) ?? [] }) } : {}),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const resumeFns = []
  const origSetTimeout = globalThis.setTimeout
  if (captureResume) {
    globalThis.setTimeout = (fn, ms, ...rest) => {
      if (ms === RESUME_DELAY_MS || (ms === 0 && String(fn).includes('fastStartup = rt.load()'))) {
        resumeFns.push(fn)
        return { unref() {} }
      }
      return origSetTimeout(fn, ms, ...rest)
    }
  }
  const resumeFn = captureResume ? (async () => { for (const fn of resumeFns) await fn() }) : undefined
  const waitUntil = async (predicate, timeoutMs = 2000) => {
    const deadline = Date.now() + timeoutMs
    while (!predicate() && Date.now() < deadline) {
      await new Promise(resolve => origSetTimeout(resolve, 10))
    }
  }
  let rt
  try {
    rt = createRuntime(ctx, { home })
  } finally {
    if (captureResume) globalThis.setTimeout = origSetTimeout
  }
  await rt.load()
  t.after(async () => {
    await ctx.dispose()
    if (existingHome === undefined) {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
  })
  let seq = 0
  const emit = (id, type, data) => {
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id }, { type, seq: ++seq, data })
    }
  }
  const tool = (name, args, sessionId = 'driver', exec = {}) =>
    (rt.teamTools.find(d => d.name === name) ?? ctx.registeredTools.get(name)).execute(args, { agent: { id: sessionId }, ...exec })
  return { home, ctx, rt, agentOf, emit, tool, resumeFn, waitUntil }
}

// Two narrow intersections, synthetic host reloads only. Product runtime unchanged.
const receipt = (source) => ({ type: 'user/message', data: { source } })
const sourceOf = m => m.source
const byExchange = (h, sid, id) => h.agentOf(sid).calls.filter(m => m.source?.exchangeId === id)
async function boot(t, home, sessionEvents = () => [], prepare = () => {}) {
  const h = await startHost(t, { home, captureResume: true, sessionEvents })
  await prepare(h)
  let completed = false
  const original = h.rt.reconcileTasksAfterRestart
  h.rt.reconcileTasksAfterRestart = async (...args) => { try { return await original?.(...args) } finally { completed = true } }
  await h.resumeFn()
  await h.waitUntil(() => completed, 4000)
  assert.ok(completed, 'actual startup reconciliation completed')
  await h.rt.save({ required: true })
  await h.rt.flushInflight()
  return h
}

for (const consumeDuringWithdrawal of [false, true]) test(`closed tracked request: once-only charge and valid reply (receipt during withdrawal=${consumeDuringWithdrawal})`, async t => {
  const home = mkdtempSync(join(tmpdir(), 'intersect-charge-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(seedState()))
  const seed = await startHost(t, { home, captureResume: true, sessionEvents: () => [] })
  const x = 'synthetic-closed-request', reply = 'synthetic-completed-reply'
  await seed.tool('continuous_run', { action: 'start', title: 'Accounting check', objective: 'Record one confirmed dispatch', acceptance: 'One result', max_total_turns: 1, stages: [{ id: 'S', title: 'Local stage' }] })
  const reservation = await seed.rt.continuousBeforeDispatch('driver', { toBotId: 'planner' })
  assert.equal(reservation.ok, true)
  const work = seed.rt.openWork(x, { from: 'driver', to: 'planner', goal: 'Synthetic work' })
  await seed.rt.continuousBindDispatch('driver', { reservationId: reservation.reservationId, runId: reservation.runId, exchangeId: x, ref: work.ref, toBotId: 'planner' })
  seed.rt.restoreDelivery('planner', { toId: 'planner', fromId: 'driver', role: 'request', text: 'Synthetic work', exchangeId: x, workRef: work.ref, continuousRunId: reservation.runId, continuousReservationId: reservation.reservationId, continuousStageId: 'S', address: { foreground: true }, sessionId: 'planner' })
  // Persist a confirmed enqueue independently of the run's dispatch-accounting save.
  assert.ok(seed.rt.coordination.markDeliveryEnqueued(x) > 0)
  seed.rt.closeWork(x, 'Planner', 'Synthetic result')
  seed.rt.restoreDelivery('driver', { toId: 'driver', fromId: 'planner', role: 'reply', replyTo: x, text: 'Synthetic result', exchangeId: reply, workRef: work.ref, address: { foreground: true }, sessionId: 'driver' })
  await seed.rt.save({ required: true })
  await seed.rt.flushInflight()
  assert.equal(seed.rt.botOf('driver').continuous.totalTurns, 0)
  assert.equal(seed.rt.coordination.deliveryStatus(x), 'enqueued')
  await seed.ctx.dispose()
  let withdrawals = 0
  const h = await boot(t, home, () => [], h => {
    const a = h.agentOf('planner')
    h.ctx.agents = new Map([['planner', a]])
    a.inbox.nextTurn.push({ id: 'stale-request', source: { kind: 'bot', role: 'request', exchangeId: x } }, { id: 'unrelated', source: { kind: 'user' } })
    const flush = h.ctx.sessions.flush
    h.ctx.sessions.flush = async session => {
      if (session.id === 'planner' && !a.inbox.nextTurn.some(m => m.id === 'stale-request')) {
        withdrawals++
        if (consumeDuringWithdrawal) assert.ok(h.rt.coordination.markDeliveryConsumed(x) > 0)
      }
      return flush(session)
    }
  })
  const run = h.rt.botOf('driver').continuous
  assert.equal(withdrawals, 1, 'closed request inbox withdrawal flushed once')
  assert.deepEqual(h.agentOf('planner').inbox.nextTurn.map(m => m.id), ['unrelated'])
  assert.equal(byExchange(h, 'planner', x).length, 0)
  assert.equal(h.rt.unreadOf('planner').some(m => m.exchangeId === x), false)
  assert.equal(h.rt.coordination.deliveryStatus(x), consumeDuringWithdrawal ? 'consumed' : undefined)
  assert.equal(run.totalTurns, 1)
  assert.equal(run.events.filter(e => e.kind === 'dispatch').length, 1)
  assert.equal(run.pendingDispatches, undefined)
  const valid = byExchange(h, 'driver', reply)
  assert.equal(valid.length, 1)
  assert.equal(valid[0].source.replyTo, x)
  h.emit('driver', 'user/message', { source: valid[0].source, content: valid[0].content })
  await h.rt.flushInflight()
  await h.rt.save({ required: true })
  await h.ctx.dispose()
  const again = await boot(t, home, sid => sid === 'driver' ? [receipt(sourceOf(valid[0]))] : [])
  assert.equal(byExchange(again, 'planner', x).length, 0)
  assert.equal(byExchange(again, 'driver', reply).length, 0)
  assert.equal(again.rt.botOf('driver').continuous.totalTurns, 1)
  assert.equal(again.rt.botOf('driver').continuous.events.filter(e => e.kind === 'dispatch').length, 1)
  assert.equal(again.rt.coordination.deliveryStatus(x), consumeDuringWithdrawal ? 'consumed' : undefined)
  console.log('ACCOUNTING', JSON.stringify({ receiptDuringWithdrawal: consumeDuringWithdrawal, obsoleteWakes: 0, validResults: 1, dispatchCharges: 1, requestMarker: again.rt.coordination.deliveryStatus(x) ?? null }))
  await again.ctx.dispose()
})

for (const alreadyConsumed of [false, true]) test(`pending peer result: hold through rotated history read error (old receipt=${alreadyConsumed})`, async t => {
  const home = mkdtempSync(join(tmpdir(), 'intersect-obligation-'))
  const state = seedState()
  state.bots.driver.segments = [{ sessionId: 'driver-old' }]
  writeFileSync(join(home, 'state.json'), JSON.stringify(state))
  const seed = await startHost(t, { home, captureResume: true, sessionEvents: () => [] })
  const x = 'synthetic-work', reply = 'synthetic-obligation-result', id = 'peer-result:synthetic-work'
  const work = seed.rt.openWork(x, { from: 'driver', to: 'planner', goal: 'Synthetic review' })
  seed.rt.closeWork(x, 'Planner', 'Synthetic result')
  assert.ok(seed.rt.coordination.commitObligation({ id, kind: 'peer_result', ownerId: x, botId: 'driver', address: { foreground: true }, deliveryId: reply, payload: { toId: 'driver', fromId: 'planner', sessionId: 'driver-old', address: { foreground: true }, role: 'reply', exchangeId: reply, replyTo: x, workRef: work.ref, text: 'Synthetic result' } }))
  await seed.rt.save({ required: true })
  await seed.ctx.dispose()
  const oldSource = { kind: 'bot', form: 'relay', role: 'reply', exchangeId: reply, replyTo: x }
  const initialReads = []
  const h = await boot(t, home, sid => { initialReads.push(sid); if (sid === 'driver-old') throw Error('fixture: history temporarily unavailable'); return [] })
  assert.ok(initialReads.includes('driver-old'))
  assert.equal(byExchange(h, 'driver', reply).length, 0)
  assert.equal(byExchange(h, 'driver-old', reply).length, 0)
  assert.equal(h.rt.coordination.listPendingObligations().filter(o => o.id === id && o.payload.sessionId === 'driver-old').length, 1)
  await h.ctx.dispose()
  const reads = []
  const again = await boot(t, home, sid => { reads.push(sid); return alreadyConsumed && sid === 'driver-old' ? [receipt(oldSource)] : [] })
  assert.ok(reads.includes('driver-old'), 'original receipt location checked again')
  const valid = byExchange(again, 'driver', reply)
  assert.equal(valid.length, alreadyConsumed ? 0 : 1)
  assert.equal(byExchange(again, 'driver-old', reply).length, 0)
  assert.equal(again.rt.coordination.listPendingObligations().some(o => o.id === id), false)
  if (!alreadyConsumed) {
    assert.equal(valid[0].source.replyTo, x)
    again.emit('driver', 'user/message', { source: valid[0].source, content: valid[0].content })
    await again.rt.save({ required: true })
    await again.rt.flushInflight()
  }
  await again.ctx.dispose()
  const final = await boot(t, home, sid => sid === 'driver-old' && alreadyConsumed ? [receipt(oldSource)] : sid === 'driver' && !alreadyConsumed ? [receipt(valid[0].source)] : [])
  assert.equal(byExchange(final, 'driver', reply).length, 0)
  assert.equal(final.rt.coordination.listPendingObligations().some(o => o.id === id), false)
  console.log('OBLIGATION', JSON.stringify({ oldReceipt: alreadyConsumed, firstBootWakes: 0, originalPartRechecked: true, secondBootWakes: valid.length, thirdBootWakes: 0, pendingAfterRecovery: 0 }))
  await final.ctx.dispose()
})

for (const location of ['driver-old', 'driver']) test(`W76-01: queued update already in live ${location} inbox is not replayed`, async t => {
  const home = mkdtempSync(join(tmpdir(), 'w76-inbox-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const state = seedState()
  state.bots.driver.segments = [{ sessionId: 'driver-old' }]
  writeFileSync(join(home, 'state.json'), JSON.stringify(state))
  const seed = await startHost(t, { home, captureResume: true, sessionEvents: () => [] })
  const id = 'w76-update'
  seed.rt.restoreDelivery('driver-old', { toId: 'driver', fromId: 'planner', role: 'update', text: 'Ordinary update', exchangeId: id, address: { foreground: true }, sessionId: 'driver-old' })
  await seed.rt.flushInflight()
  await seed.rt.save({ required: true })
  await seed.ctx.dispose()
  const source = { kind: 'bot', role: 'update', exchangeId: id }
  const h = await boot(t, home, () => [], host => {
    const a = host.agentOf(location)
    host.ctx.agents = new Map([[location, a]])
    a.inbox.nextTurn.push({ id: 'existing-update', source })
  })
  assert.equal(byExchange(h, 'driver', id).length, 0, 'do not enqueue a second copy in the current part')
  assert.equal(byExchange(h, 'driver-old', id).length, 0)
  assert.deepEqual(h.agentOf(location).inbox.nextTurn.map(m => m.id), ['existing-update'])
  assert.ok(h.rt.unreadOf('driver').some(m => m.exchangeId === id), 'unconsumed update remains recoverable')
  await h.ctx.dispose()
  const again = await boot(t, home, sid => sid === location ? [receipt(source)] : [])
  assert.equal(byExchange(again, 'driver', id).length, 0)
  assert.equal(again.rt.unreadOf('driver').some(m => m.exchangeId === id), false)
  await again.ctx.dispose()
})

async function seedW76Obligation(t) {
  const home = mkdtempSync(join(tmpdir(), 'w76-peer-result-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const state = seedState()
  state.bots.driver.segments = [{ sessionId: 'driver-old' }]
  writeFileSync(join(home, 'state.json'), JSON.stringify(state))
  const seed = await startHost(t, { home, captureResume: true, sessionEvents: () => [] })
  const x = 'w76-result-work', reply = 'w76-peer-result', id = 'peer-result:w76-result-work'
  const work = seed.rt.openWork(x, { from: 'driver', to: 'planner', goal: 'Ordinary review' })
  seed.rt.closeWork(x, 'Planner', 'Ordinary result')
  assert.ok(seed.rt.coordination.commitObligation({ id, kind: 'peer_result', ownerId: x, botId: 'driver', address: { foreground: true }, deliveryId: reply, payload: { toId: 'driver', fromId: 'planner', sessionId: 'driver-old', address: { foreground: true }, role: 'reply', exchangeId: reply, replyTo: x, workRef: work.ref, text: 'Ordinary result' } }))
  await seed.rt.save({ required: true })
  await seed.rt.flushInflight()
  await seed.ctx.dispose()
  return { home, x, reply, id }
}

const pendingPeer = (h, id) => h.rt.coordination.listPendingObligations().find(o => o.id === id)

test('W76-04: unavailable history holds a pending peer result until consumption can be checked', async t => {
  const { home, x, reply, id } = await seedW76Obligation(t)
  const h = await boot(t, home, () => [], host => { delete host.ctx.sessionController.inspect })
  assert.equal((await h.rt.readSessionEvidence('driver')).status, 'unavailable')
  assert.equal((await h.rt.readSessionEvidence('driver-old')).status, 'unavailable')
  assert.equal(byExchange(h, 'driver', reply).length, 0)
  assert.equal(byExchange(h, 'driver-old', reply).length, 0)
  assert.equal(pendingPeer(h, id)?.payload.sessionId, 'driver-old')
  await h.ctx.dispose()
  const again = await boot(t, home, () => [])
  const messages = byExchange(again, 'driver', reply)
  assert.equal(messages.length, 1)
  assert.equal(messages[0].source.replyTo, x)
  assert.equal(pendingPeer(again, id), undefined)
  again.emit('driver', 'user/message', { source: messages[0].source, content: messages[0].content })
  await again.rt.save({ required: true })
  await again.rt.flushInflight()
  await again.ctx.dispose()
  const final = await boot(t, home, sid => sid === 'driver' ? [receipt(messages[0].source)] : [])
  assert.equal(byExchange(final, 'driver', reply).length, 0)
  assert.equal(pendingPeer(final, id), undefined)
  await final.ctx.dispose()
})

for (const receivedIn of ['driver', 'driver-old']) test(`W76-05: positive peer-result receipt in ${receivedIn} settles despite other history read error`, async t => {
  const { home, x, reply, id } = await seedW76Obligation(t)
  const source = { kind: 'bot', role: 'reply', exchangeId: reply, replyTo: x }
  const h = await boot(t, home, sid => {
    if (sid === receivedIn) return [receipt(source)]
    if (sid === 'driver' || sid === 'driver-old') throw Error('fixture: other part unreadable')
    return []
  })
  assert.equal(byExchange(h, 'driver', reply).length, 0)
  assert.equal(byExchange(h, 'driver-old', reply).length, 0)
  assert.equal(pendingPeer(h, id), undefined, 'a matching receipt positively establishes consumption')
  await h.ctx.dispose()
  const again = await boot(t, home, sid => sid === receivedIn ? [receipt(source)] : [])
  assert.equal(byExchange(again, 'driver', reply).length, 0)
  assert.equal(pendingPeer(again, id), undefined)
  await again.ctx.dispose()
})

for (const location of ['driver-old', 'driver']) test(`W76-01: pending peer_result obligation already in live ${location} inbox sends zero duplicates`, async t => {
  const { home, x, reply, id } = await seedW76Obligation(t)
  const source = { kind: 'bot', form: 'relay', role: 'reply', exchangeId: reply, replyTo: x }
  const h = await boot(t, home, () => [], host => {
    const a = host.agentOf(location)
    host.ctx.agents = new Map([[location, a]])
    a.inbox.nextTurn.push({ id: 'live-peer-result', source })
  })
  assert.equal(byExchange(h, 'driver', reply).length, 0, 'must not send a second copy when live inbox already has the peer result')
  assert.equal(byExchange(h, 'driver-old', reply).length, 0)
  assert.deepEqual(h.agentOf(location).inbox.nextTurn.map(m => m.id), ['live-peer-result'])
  assert.equal(pendingPeer(h, id), undefined)
  await h.ctx.dispose()
})

test('W80-02: confirmed receipt in current part settles row and withdraws stale live inbox copy in prior part', async t => {
  const home = mkdtempSync(join(tmpdir(), 'w80-stale-inbox-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const state = seedState()
  state.bots.driver.segments = [{ sessionId: 'driver-old' }]
  writeFileSync(join(home, 'state.json'), JSON.stringify(state))
  const seed = await startHost(t, { home, captureResume: true, sessionEvents: () => [] })
  const id = 'w80-stale-update'
  const source = { kind: 'bot', role: 'update', exchangeId: id }
  seed.rt.restoreDelivery('driver-old', { toId: 'driver', fromId: 'planner', sessionId: 'driver-old', address: { foreground: true }, role: 'update', exchangeId: id, text: 'Already consumed update' })
  await seed.rt.flushInflight()
  await seed.rt.save({ required: true })
  await seed.ctx.dispose()

  let flushedOld = 0
  const h = await boot(t, home, sid => sid === 'driver' ? [receipt(source)] : [], host => {
    const oldAgent = host.agentOf('driver-old')
    host.ctx.agents = new Map([['driver-old', oldAgent], ['driver', host.agentOf('driver')]])
    oldAgent.inbox.nextTurn.push({ id: 'stale-copy-old', source })
    const origFlush = host.ctx.sessions.flush
    host.ctx.sessions.flush = async (session) => {
      if (session?.id === 'driver-old') flushedOld += 1
      return origFlush(session)
    }
  })
  assert.equal(byExchange(h, 'driver', id).length, 0)
  assert.equal(byExchange(h, 'driver-old', id).length, 0)
  assert.equal(h.rt.coordination.deliveryStatus(id), 'consumed', 'confirmed receipt must take precedence over stale inbox copy')
  assert.equal(h.rt.unreadOf('driver').some(m => m.exchangeId === id), false)
  assert.deepEqual(h.agentOf('driver-old').inbox.nextTurn, [], 'stale live inbox copy in driver-old must be withdrawn')
  assert.equal(flushedOld, 1, 'withdrawing stale copy must flush driver-old')
  await h.ctx.dispose()
})
