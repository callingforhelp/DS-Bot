import assert from 'node:assert/strict'
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { answerSender } from '../src/host/turns.js'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { CodexEngine } from '../src/host/local-agents/codex.js'
import { questionReply } from '../src/host/parts.js'
import { BOT_TURN_LIMIT } from '../src/host/bot-response-policy.js'
import {
  DEFAULT_GATES,
  approveContinuousGate,
  completeContinuousRun,
  draftContinuousRun,
  gateContinuousRun,
  isExplicitGateApprovalText,
  markContinuousWorkDelivered,
  pauseContinuousRun,
  passContinuousStage,
  recordContinuousProgress,
  recordContinuousWorkCompleted,
  resumeContinuousRun,
  reworkContinuousStage,
  startContinuousRun,
  stewardSnapshot,
  stopContinuousRun,
} from '../src/host/continuous.js'
import { receiptKeyOf } from '../src/host/coordination.js'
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

async function startHost(t, { home: existingHome, sessionEvents, captureResume = false, captureFastStartup = false, liveAgents, failResolve } = {}) {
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
      resolveAgent: async (sessionId) => {
        if (failResolve?.(sessionId) === true) throw new Error('session temporarily unavailable')
        return { agent: agentOf(sessionId) }
      },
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
      if (ms === RESUME_DELAY_MS || (captureFastStartup && ms === 0)) {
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

test('1. Restart persistence resumes active stage + open work without duplicate dispatch', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-continuous-restart-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(seedState()))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))

  const h1 = await startHost(t, { home })
  const started = await h1.tool('continuous_run', {
    action: 'start',
    title: 'CAD WP1-WP5',
    objective: 'Deliver WP1-WP5 cleanly',
    acceptance: 'All tests green',
    stages: [
      { id: 'WP12', title: 'WP1+WP2 Semantic', acceptance: 'Reviewer PASS' },
      { id: 'WP3', title: 'WP3 F02 E2E', acceptance: 'Negative controls pass' },
    ],
  }, 'driver')
  assert.match(started, /Started stage 1 \(WP12/)
  assert.equal(h1.rt.continuousActiveTimerCount(), 1)

  const delegated = await h1.tool('delegate_work', {
    to: 'Planner',
    goal: 'Execute WP1+WP2',
    task_category: 'coordination',
    request_id: 'wp12-step1',
  }, 'driver')
  assert.match(delegated, /Delegated work #W1/)
  const run1 = h1.rt.botOf('driver').continuous
  assert.equal(run1.openWorks.length, 1)
  assert.equal(run1.openWorks[0].ref, 'W1')
  assert.equal(run1.openWorks[0].status, 'working')

  // Dispose host 1: timers must cleanly drop to 0.
  await h1.ctx.dispose()
  assert.equal(h1.rt.continuousActiveTimerCount(), 0)

  // Restart into host 2 reading the same persisted state.json.
  const h2 = await startHost(t, { home })
  const restored = h2.rt.botOf('driver').continuous
  assert.equal(restored.id, run1.id)
  assert.equal(restored.status, 'active')
  assert.equal(restored.current, 0)
  assert.equal(restored.openWorks.length, 1)
  assert.equal(restored.openWorks[0].ref, 'W1')
  assert.equal(h2.rt.continuousActiveTimerCount(), 1, 'active run re-attaches timer on startup')

  // Duplicate dispatch of still-open workRef or requestId must be blocked.
  const dupByRef = await h2.rt.continuousBeforeDispatch('driver', { toBotId: 'planner', workRef: 'W1' })
  assert.equal(dupByRef.ok, false)
  assert.equal(dupByRef.reason, 'duplicate-open-work')
  const dupByReq = await h2.rt.continuousBeforeDispatch('driver', { toBotId: 'planner', requestId: 'wp12-step1' })
  assert.equal(dupByReq.ok, false)
  assert.equal(dupByReq.reason, 'duplicate-open-work')

  await h2.ctx.dispose()
  assert.equal(h2.rt.continuousActiveTimerCount(), 0)
})

test('2. Zero-token healthy tick, direct unread-return flush, and bounded stall gating', async (t) => {
  const h = await startHost(t)
  await h.tool('continuous_run', {
    action: 'start',
    title: 'Stall recovery test',
    objective: 'Finish review cleanly',
    acceptance: 'Reviewer PASS',
    stages: [{ id: 'S1', title: 'Review', acceptance: 'PASS' }],
    stall_timeout_ms: 60_000,
    max_recovery_attempts: 2,
  }, 'driver')

  await h.tool('delegate_work', {
    to: 'Reviewer',
    goal: 'Review commit 4464c78',
    task_category: 'review',
  }, 'driver')
  const run = h.rt.botOf('driver').continuous
  const work = run.openWorks[0]
  assert.equal(work.status, 'working')

  // Even far past stallTimeoutMs, an actively working child spends 0 LLM wakes/tokens.
  run.lastProgressAt -= 600_000
  const beforeDriverCalls = h.agentOf('driver').calls.length
  const healthy = await h.rt.continuousReconcileTick('driver')
  assert.equal(healthy.action, 'noop')
  assert.equal(healthy.reason, 'child-working')
  assert.equal(h.agentOf('driver').calls.length, beforeDriverCalls)

  // Child closes its work and its current, bound reply sits stranded in unreadOf as closed_unread.
  delete h.rt.state.works[work.exchangeId]
  h.rt.restoreDelivery('driver', {
    fromId: 'reviewer',
    fromName: 'Reviewer',
    toId: 'driver',
    role: 'reply',
    replyTo: work.exchangeId,
    workRef: work.ref,
    exchangeId: `reply:${work.exchangeId}`,
    transferId: 'test-bound-stall-return', address: { foreground: true }, sessionId: 'driver',
    text: 'PASS on 4464c78',
  })
  h.rt.continuousWorkCompleted('driver', { exchangeId: work.exchangeId, workRef: work.ref, toBotId: 'reviewer', unread: true, replyText: 'PASS on 4464c78' })
  assert.equal(work.status, 'closed_unread')

  const flushed = await h.rt.continuousReconcileTick('driver')
  assert.equal(flushed.action, 'flushed_unread')
  assert.deepEqual(flushed.refs, [work.ref])
  assert.equal(work.status, 'delivered')
  // Direct host reply delivery woke driver with role 'reply' (not a continuous-check LLM nudge).
  const deliveredMsg = h.agentOf('driver').calls.at(-1)
  assert.equal(deliveredMsg.source.role, 'reply')
  assert.equal(run.recoveryAttempts, 0)

  // Within stall window -> zero-token noop.
  const quiet = await h.rt.continuousReconcileTick('driver')
  assert.equal(quiet.action, 'noop')
  assert.equal(quiet.reason, 'within-window')

  // Past stallTimeoutMs -> bounded [Continuous check] nudges, then waiting_gate ('stalled').
  run.lastProgressAt -= 61_000
  const n1 = await h.rt.continuousReconcileTick('driver')
  assert.equal(n1.action, 'nudged')
  assert.equal(n1.attempt, 1)
  const nudgeMsg1 = h.agentOf('driver').calls.at(-1)
  assert.equal(nudgeMsg1.source.role, 'continuous-check')
  assert.match(nudgeMsg1.content[0].text, /^\[Continuous check\]\n/)

  run.lastProgressAt -= 61_000
  const n2 = await h.rt.continuousReconcileTick('driver')
  assert.equal(n2.action, 'nudged')
  assert.equal(n2.attempt, 2)

  run.lastProgressAt -= 61_000
  const gated = await h.rt.continuousReconcileTick('driver')
  assert.equal(gated.action, 'gated_stalled')
  assert.equal(run.status, 'waiting_gate')
  assert.equal(run.pendingGate.kind, 'stalled')
  assert.equal(h.rt.continuousActiveTimerCount(), 0)
})

test('normal chat: fifteen automatic admissions survive restart; fresh user input starts a new task budget', async (t) => {
  const h = await startHost(t, { captureResume: true })
  h.emit('driver', 'turn/start', { turn: 1 })
  h.emit('driver', 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'Prepare fifteen supporting checks' }] })
  const parent = h.rt.live.get('driver').taskContext
  const dispatch = (host, i, requestId = `budget-check-${i}`) => host.tool('delegate_work', {
    to: 'Planner', goal: `Prepare supporting check ${i}`, task_category: 'coordination', request_id: requestId,
  }, 'driver')
  let lastReceipt
  for (let i = 1; i <= 15; i += 1) {
    lastReceipt = await dispatch(h, i)
    assert.match(lastReceipt, /Delegated work #W/)
  }
  const works = Object.keys(h.rt.state.works).sort()
  assert.equal(works.length, 15)
  assert.equal(h.rt.state.botRouting.tasks[parent.task], 15)
  const wakeCount = h.agentOf('planner').calls.length
  assert.equal(await dispatch(h, 15), lastReceipt, 'a request_id retry returns the original receipt')
  await assert.rejects(() => dispatch(h, 16), /task-turn-limit/)
  assert.equal(h.agentOf('planner').calls.length, wakeCount)
  assert.deepEqual(Object.keys(h.rt.state.works).sort(), works, 'refusal does not remove pending work')
  await h.rt.save({ required: true })
  assert.equal(JSON.parse(readFileSync(join(h.home, 'state.json'), 'utf8')).botRouting.tasks[parent.task], 15)
  await h.ctx.dispose()

  const restored = await startHost(t, { home: h.home, captureResume: true })
  assert.equal(restored.rt.state.botRouting.tasks[parent.task], 15)
  assert.deepEqual(Object.keys(restored.rt.state.works).sort(), works)
  assert.equal((await restored.rt.botResponse.reserve({ sender: 'driver', recipient: restored.rt.botOf('planner'), category: 'coordination', parent, event: 'continue-old-task' })).reason, 'task-turn-limit')
  assert.equal(restored.rt.state.botRouting.tasks[parent.task], 15)
  restored.emit('driver', 'turn/start', { turn: 2 })
  restored.emit('driver', 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'Continue with the next check' }] })
  const next = restored.rt.live.get('driver').taskContext
  assert.notEqual(next.task, parent.task)
  // The existing conservative request receipt for a refused named request is not
  // silently reset. This is a new, user-requested assignment with its own identity.
  await assert.rejects(() => dispatch(restored, 16), /Not sent again/)
  assert.match(await dispatch(restored, 16, 'budget-check-16-user-approved'), /Delegated work #W/)
  assert.equal(restored.rt.state.botRouting.tasks[next.task], 1)
  assert.equal(restored.rt.state.botRouting.tasks[parent.task], 15, 'new user input does not reset the old task')
})

async function passiveResultFixture(t) {
  const h = await startHost(t, { captureResume: true })
  h.ctx.sessionController.page = async () => ({ records: [], hasMore: false })
  h.emit('driver', 'turn/start', { turn: 1 })
  h.emit('driver', 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'Review the three artifacts' }] })
  const parent = h.rt.live.get('driver').taskContext
  const rows = []
  for (let i = 1; i <= 3; i += 1) {
    await h.tool('delegate_work', { to: 'Reviewer', goal: `Review artifact ${i}`, task_category: 'review' })
    const [id, work] = Object.entries(h.rt.state.works).at(-1)
    rows.push({ id, ref: work.ref, routing: work.routing, text: `Exact synthetic verdict ${i}: ` + 'complete evidence; '.repeat(i === 2 ? 230 : 202) })
  }
  const answer = async row => {
    const source = { kind: 'bot', role: 'request', senderSessionId: 'driver', exchangeId: row.id, workRef: row.ref, routing: row.routing }
    assert.equal(answerSender(h.rt, 'reviewer', source, row.text), true)
    await h.waitUntil(() => h.rt.deliveredReplyOf('reviewer', 'driver', row.id) !== undefined)
    assert.ok(h.rt.deliveredReplyOf('reviewer', 'driver', row.id))
    await h.rt.ledger.flush()
    assert.equal(answerSender(h.rt, 'reviewer', source, row.text), false)
  }
  const count = () => h.rt.state.botRouting.tasks[parent.task]
  assert.equal(count(), 3)
  const initialWake = h.agentOf('driver').calls.length
  await answer(rows[0])
  assert.equal(count(), 4, 'an admitted recipient turn consumes one slot, not a separate send charge')
  assert.equal(h.agentOf('driver').calls.length, initialWake + 1)
  const active = h.agentOf('driver').calls.at(-1)
  h.emit('driver', 'user/message', { id: active.id, source: active.source, content: active.content })
  for (let i = count(); i < BOT_TURN_LIMIT; i += 1) {
    const decision = await h.rt.botResponse.reserve({ sender: 'driver', recipient: h.rt.botOf('reviewer'), parent, category: 'review', event: `fill:${i}` })
    assert.equal(decision.allow, true)
  }
  const wake = h.agentOf('driver').calls.length
  await answer(rows[1])
  await answer(rows[2])
  assert.equal(count(), 15)
  assert.equal(h.agentOf('driver').calls.length, wake, 'passive replies never wake or inject')
  assert.equal(Object.keys(h.rt.state.works).length, 0)
  assert.equal(h.rt.coordination.getExternalReceipt(`reply:${rows[1].id}`), undefined)
  h.emit('driver', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await h.waitUntil(() => h.rt.live.get('driver')?.turn === undefined)
  assert.equal(h.rt.live.get('driver')?.turn, undefined)
  return { ...h, rows: rows.slice(1), parent, wake }
}

async function passiveStep(h, sid, messages, step = 1, final = { kind: 'enter', messages }) {
  const chain = h.ctx.listeners.get('agent/pre-step') ?? []
  const payload = { agent: h.agentOf(sid), step, messages, signal: AbortSignal.timeout(5000) }
  const run = index => index === chain.length ? Promise.resolve(final) : chain[index](payload, () => run(index + 1))
  return run(0)
}

const passiveNotice = decision => decision.messages?.filter(message => message.source?.kind === 'bot-passive-results') ?? []
const passiveText = message => message.content.map(block => block.text ?? '').join('\n')

test('passive result visibility: two completed reviews at the cap are discoverable without another admission', async (t) => {
  const h = await passiveResultFixture(t)
  const exchanges = h.rt.exchangesOf('driver', 'reviewer')
  for (const row of h.rows) {
    const reply = exchanges.find(entry => entry.id === `reply:${row.id}`)
    assert.equal(reply.passiveReason, 'task-turn-limit')
    assert.equal(reply.passiveRead, false)
    assert.match(h.rt.statusOf('driver'), /2.*completed results.*task-turn-limit/)
  }
  const input = createUserMessage({ content: [{ type: 'text', text: 'What results are ready?' }], source: { kind: 'user' } })
  assert.equal(passiveNotice(await passiveStep(h, 'driver', [])).length, 0)
  assert.equal(passiveNotice(await passiveStep(h, 'driver', [input], 1, { kind: 'reject' })).length, 0)
  assert.equal(passiveNotice(await passiveStep(h, 'driver', [input], 2)).length, 0)
  const notices = passiveNotice(await passiveStep(h, 'driver', [input]))
  assert.equal(notices.length, 1)
  for (const row of h.rows) assert.ok(passiveText(notices[0]).includes(`result:${row.ref}`))
  assert.equal(passiveNotice(await passiveStep(h, 'planner', [input])).length, 0)
  // An independently allowed automatic turn sees the pointer but does not buy
  // another turn for either completed result.
  const admitted = await h.rt.botResponse.reserve({ sender: 'planner', recipient: h.rt.botOf('driver'), event: 'separate-authorized-turn' })
  assert.ok(admitted.allow)
  assert.ok(await h.rt.botResponse.claim(admitted.routing))
  const automatic = createUserMessage({ content: [{ type: 'text', text: 'Separate authorized work' }], source: { kind: 'bot', role: 'request', senderSessionId: 'planner', routing: admitted.routing } })
  assert.equal(passiveNotice(await passiveStep(h, 'driver', [automatic])).length, 1)
  assert.equal(h.rt.state.botRouting.tasks[admitted.routing.task], 1)
  h.rt.botOf('driver').botResponse = { mode: 'off' }
  const refused = createUserMessage({ content: [{ type: 'text', text: 'Refused work' }], source: { kind: 'bot', role: 'request', senderSessionId: 'planner', exchangeId: 'denied-passive-step' } })
  assert.equal(passiveNotice(await passiveStep(h, 'driver', [refused])).length, 0)
  delete h.rt.botOf('driver').botResponse
  for (const row of h.rows) {
    const result = await h.tool('read_own_chat', { around: `result:${row.ref}` }, 'driver')
    assert.ok(result.endsWith(row.text), 'full result, not just the work title or preview')
  }
  assert.equal(passiveNotice(await passiveStep(h, 'driver', [input])).length, 0)
  assert.ok(h.rt.exchangesOf('driver', 'reviewer').filter(entry => entry.passiveReason === 'task-turn-limit').every(entry => entry.passiveRead))
  assert.equal(h.rt.state.botRouting.tasks[h.parent.task], 15)
  assert.equal(h.agentOf('driver').calls.length, h.wake)
  assert.equal(Object.keys(h.rt.state.works).length, 0)
})

test('passive result recovery: original pair ledger survives restart and part change with thread isolation', async (t) => {
  const h = await passiveResultFixture(t)
  const bot = h.rt.botOf('driver')
  bot.segments = [{ sessionId: 'driver', startedAt: 1, endedAt: Date.now() }]
  bot.sessionId = 'driver-fresh'
  await h.rt.save({ required: true })
  await h.ctx.dispose()
  const recovered = await startHost(t, { home: h.home, captureResume: true, sessionEvents: () => [] })
  await recovered.resumeFn()
  const passiveIds = new Set(h.rows.map(row => `reply:${row.id}`))
  assert.ok(recovered.agentOf('driver-fresh').calls.every(message => !passiveIds.has(message.source?.exchangeId)), 'startup must not replay a completed passive result')
  const listing = await recovered.tool('read_own_chat', { around: 'result:pending' }, 'driver-fresh')
  for (const row of h.rows) {
    assert.ok(listing.includes(`result:${row.ref}`))
    for (const wrong of ['planner', 'reviewer', 'g-driver']) {
      const denied = await recovered.tool('read_own_chat', { around: `result:${row.ref}` }, wrong)
      assert.ok(!denied.includes(row.text))
    }
    const full = await recovered.tool('read_own_chat', { around: `result:${row.ref}` }, 'driver-fresh')
    assert.ok(full.endsWith(row.text))
  }
  await recovered.rt.ledger.flush()
  assert.equal(recovered.agentOf('driver-fresh').calls.length, 0)
  assert.equal(recovered.rt.state.botRouting.tasks[h.parent.task], 15)
  assert.equal(Object.keys(recovered.rt.state.works).length, 0)
  await recovered.ctx.dispose()
  const again = await startHost(t, { home: h.home, captureResume: true })
  assert.match(await again.tool('read_own_chat', { around: 'result:pending' }, 'driver-fresh'), /No unread/)
  assert.ok((await again.tool('read_own_chat', { around: `result:${h.rows[0].ref}` }, 'driver-fresh')).endsWith(h.rows[0].text), 'read result stays in history')
  assert.equal(again.agentOf('driver-fresh').calls.length, 0)
})

test('passive result isolation: other refusal reasons remain passive and unrelated rooms cannot read a result', async (t) => {
  const h = await passiveResultFixture(t)
  await h.rt.deliver({ fromId: 'reviewer', toId: 'driver', role: 'reply', replyTo: 'group-work', exchangeId: 'reply:group-work', workRef: 'W200', sessionId: 'g-driver', address: { roomId: 'r1' }, text: 'group-only verdict', parent: h.parent })
  assert.match(await h.tool('read_own_chat', { around: 'result:pending' }, 'g-driver'), /result:W200/)
  assert.ok(!(await h.tool('read_own_chat', { around: 'result:W200' }, 'driver')).includes('group-only verdict'))
  assert.ok(!(await h.tool('read_own_chat', { around: 'result:W200', group: 'Ops' }, 'driver')).includes('group-only verdict'))
  const checking = Promise.withResolvers()
  const proceed = Promise.withResolvers()
  const redact = h.rt.redactCompleteText
  h.rt.redactCompleteText = async text => { checking.resolve(); await proceed.promise; return redact(text) }
  const read = h.tool('read_own_chat', { around: 'result:W200' }, 'g-driver')
  await checking.promise
  h.rt.roomOf('r1').members = ['planner']
  proceed.resolve()
  assert.ok(!(await read).includes('group-only verdict'))
  h.rt.redactCompleteText = redact
  h.rt.botOf('driver').botResponse = { mode: 'off' }
  await h.rt.deliver({ fromId: 'reviewer', toId: 'driver', role: 'reply', replyTo: 'off-work', exchangeId: 'reply:off-work', workRef: 'W201', text: 'off-policy verdict', parent: h.parent })
  const off = h.rt.exchangesOf('driver', 'reviewer').find(entry => entry.id === 'reply:off-work')
  assert.ok(off)
  assert.equal(off.passiveReason, undefined)
  assert.ok(!(await h.tool('read_own_chat', { around: 'result:W201' }, 'driver')).includes('off-policy verdict'))
  assert.equal(h.agentOf('driver').calls.length, h.wake)
  assert.equal(h.agentOf('g-driver').calls.length, 0)
  assert.equal(h.rt.state.botRouting.tasks[h.parent.task], 15)
})

test('passive result pagination: full attachment is redacted before pages, missing content stays unread', async (t) => {
  const h = await passiveResultFixture(t)
  const token = 'SYNTHETIC-CROSS-PAGE-PLACEHOLDER'
  const original = 'x'.repeat(19_990) + token + 'end'.repeat(7000)
  const clean = original.replace(token, '[hidden]')
  const file = { name: 'result.txt' }
  h.rt.fileText = async () => ({ text: original, whole: true })
  h.rt.redactCompleteText = async text => {
    assert.equal(text, original, 'redact entire attachment before slicing')
    return clean
  }
  await h.rt.deliver({ fromId: 'reviewer', toId: 'driver', role: 'reply', replyTo: 'large-work', exchangeId: 'reply:large-work', workRef: 'W202', text: 'short preview', files: [file], length: original.length, parent: h.parent })
  const first = await h.tool('read_own_chat', { around: 'result:W202' }, 'driver')
  assert.ok(!first.includes(token))
  const pending = () => h.rt.exchangesOf('driver', 'reviewer').find(entry => entry.id === 'reply:large-work').passiveRead
  assert.equal(pending(), false)
  const pages = []
  let result = first
  for (;;) {
    const match = /\n\nMore result text: call read_own_chat with around "([^"]+)" and offset (\d+)\./.exec(result)
    const end = match?.index ?? result.length
    pages.push(result.slice(result.indexOf('\n') + 1, end))
    if (!match) break
    const offset = Number(match[2])
    assert.match(await h.tool('read_own_chat', { around: match[1], offset: offset + 1 }, 'driver'), /continuation offset changed/)
    assert.equal(pending(), false)
    result = await h.tool('read_own_chat', { around: match[1], offset }, 'driver')
    assert.ok(!result.includes(token))
  }
  assert.equal(pages.join(''), clean)
  assert.equal(pending(), true)
  const markCount = h.rt.ledger.records('pair-driver-reviewer').filter(entry => entry.event === 'passive-result-read' && entry.id === 'reply:large-work').length
  assert.equal(markCount, 1)
  h.rt.fileText = async () => undefined
  await h.rt.deliver({ fromId: 'reviewer', toId: 'driver', role: 'reply', replyTo: 'missing-work', exchangeId: 'reply:missing-work', workRef: 'W203', text: 'short missing preview', files: [file], length: original.length, parent: h.parent })
  assert.match(await h.tool('read_own_chat', { around: 'result:W203' }, 'driver'), /full saved result.*unavailable/)
  assert.equal(h.rt.exchangesOf('driver', 'reviewer').find(entry => entry.id === 'reply:missing-work').passiveRead, false)
  assert.equal(h.agentOf('driver').calls.length, h.wake)
  assert.equal(h.rt.state.botRouting.tasks[h.parent.task], 15)
})

test('3. Stage-scoped budget resets BOT_TURN_LIMIT across stages while enforcing 15/stage and maxTotalTurns', async (t) => {
  const h = await startHost(t)
  await h.tool('continuous_run', {
    action: 'start',
    title: '3-stage pipeline',
    objective: 'Ship 3 stages',
    acceptance: 'All 3 stages green',
    stages: [
      { id: 'S1', title: 'WP1+WP2', acceptance: 'PASS' },
      { id: 'S2', title: 'WP3', acceptance: 'PASS' },
      { id: 'S3', title: 'WP5', acceptance: 'PASS' },
    ],
    max_total_turns: 20,
  }, 'driver')

  // 6 turns per stage x 3 stages = 18 total turns (> BOT_TURN_LIMIT=15), below the independent global cap of 20.
  for (let s = 0; s < 3; s += 1) {
    for (let turn = 0; turn < 6; turn += 1) {
      const receipt = await h.tool('delegate_work', {
        to: 'Planner',
        goal: `Stage ${s + 1} step ${turn + 1}`,
        task_category: 'coordination',
      }, 'driver')
      assert.match(receipt, /Delegated work #W/)
      const latest = h.rt.botOf('driver').continuous.openWorks.at(-1)
      delete h.rt.state.works[latest.exchangeId]
      h.rt.continuousWorkCompleted('driver', { exchangeId: latest.exchangeId, workRef: latest.ref, unread: false })
    }
    const passed = await h.tool('continuous_run', { action: 'stage_pass', evidence: `Stage ${s + 1} tests green` }, 'driver')
    assert.match(passed, s < 2 ? new RegExp(`Stage S${s + 1} passed`) : /Every stage passed/)
  }
  assert.equal(h.rt.botOf('driver').continuous.totalTurns, 18)
  const completed = await h.tool('continuous_run', { action: 'complete', evidence: 'All green', summary: 'Shipped 3 stages' }, 'driver')
  assert.match(completed, /Complete\./)
  assert.equal(h.rt.continuousActiveTimerCount(), 0)

  // Single-stage loop against a responsibility-scoped Bot hits the 15-turn cap independently of the global cap.
  await h.tool('continuous_run', {
    action: 'start',
    title: 'Single-stage loop',
    objective: 'Verify per-stage cap',
    acceptance: 'Done',
    stages: [{ id: 'S1', title: 'Loop', acceptance: 'Done' }],
    max_total_turns: 20,
  }, 'driver')
  assert.equal(h.rt.botOf('driver').pastContinuous.length, 1, 'previous completed run archived to pastContinuous')

  assert.equal(BOT_TURN_LIMIT, 15)
  for (let i = 1; i <= 15; i += 1) {
    const out = await h.tool('delegate_work', {
      to: 'Planner',
      goal: `Loop iteration ${i}`,
      task_category: 'coordination',
    }, 'driver')
    assert.match(out, /Delegated work #W/)
    const latest = h.rt.botOf('driver').continuous.openWorks.at(-1)
    delete h.rt.state.works[latest.exchangeId]
    h.rt.continuousWorkCompleted('driver', { exchangeId: latest.exchangeId, workRef: latest.ref, unread: false })
  }
  const exhausted = h.rt.botOf('driver').continuous
  const beforeRefusal = h.agentOf('planner').calls.length
  assert.equal(exhausted.totalTurns, 15)
  await assert.rejects(
    () => h.tool('delegate_work', { to: 'Planner', goal: 'Loop iteration 16', task_category: 'coordination' }, 'driver'),
    /task-turn-limit/,
  )
  assert.equal(exhausted.totalTurns, 15, 'refusal must not charge the independent run budget')
  assert.equal(h.agentOf('planner').calls.length, beforeRefusal, 'refused work does not wake the recipient')

  // Global maxTotalTurns ceiling trips waiting_gate ('budget_exhausted') across stages.
  await h.tool('continuous_run', { action: 'stop', reason: 'reset for global cap test' }, 'driver')
  await h.tool('continuous_run', {
    action: 'start',
    title: 'Global budget cap',
    objective: 'Hit max_total_turns',
    acceptance: 'Done',
    stages: [
      { id: 'A', title: 'A', acceptance: 'Done' },
      { id: 'B', title: 'B', acceptance: 'Done' },
    ],
    max_total_turns: 2,
  }, 'driver')
  await h.tool('delegate_work', { to: 'Planner', goal: 'Global 1', task_category: 'coordination' }, 'driver')
  const g1 = h.rt.botOf('driver').continuous.openWorks.at(-1)
  delete h.rt.state.works[g1.exchangeId]
  h.rt.continuousWorkCompleted('driver', { exchangeId: g1.exchangeId, workRef: g1.ref, unread: false })
  await h.tool('continuous_run', { action: 'stage_pass', evidence: 'A ok' }, 'driver')

  await h.tool('delegate_work', { to: 'Planner', goal: 'Global 2', task_category: 'coordination' }, 'driver')
  const g2 = h.rt.botOf('driver').continuous.openWorks.at(-1)
  delete h.rt.state.works[g2.exchangeId]
  h.rt.continuousWorkCompleted('driver', { exchangeId: g2.exchangeId, workRef: g2.ref, unread: false })

  await assert.rejects(
    () => h.tool('delegate_work', { to: 'Planner', goal: 'Global 3', task_category: 'coordination' }, 'driver'),
    /budget_exhausted/,
  )
  assert.equal(h.rt.botOf('driver').continuous.status, 'waiting_gate')
  assert.equal(h.rt.botOf('driver').continuous.pendingGate.kind, 'budget_exhausted')
  assert.equal(h.rt.continuousActiveTimerCount(), 0)
})

test('4. Hard stop gates and pause halt autonomous dispatch and detach timers until explicit approval/resume', async (t) => {
  const h = await startHost(t)
  await h.tool('continuous_run', {
    action: 'start',
    title: 'Gate enforcement',
    objective: 'Stop before merge',
    acceptance: 'Merged after user approval',
    stages: [{ id: 'S1', title: 'Prepare merge', acceptance: 'CI green' }],
    gates: ['merge', 'push', 'release'],
  }, 'driver')
  assert.equal(h.rt.continuousActiveTimerCount(), 1)

  const gated = await h.tool('continuous_run', { action: 'gate', kind: 'merge', reason: 'Ready to merge to dev' }, 'driver')
  assert.match(gated, /Waiting on gate \(merge\)/)
  assert.equal(h.rt.botOf('driver').continuous.status, 'waiting_gate')
  assert.equal(h.rt.continuousActiveTimerCount(), 0)

  // Prompt block renders <continuous_run status="waiting_gate"> in own chat, never in group chat.
  const ownPrompt = h.ctx.sections.get('bot-identity').text({ agent: { id: 'driver' } })
  const grpPrompt = h.ctx.sections.get('bot-identity').text({ agent: { id: 'g-driver' } })
  assert.match(ownPrompt, /<continuous_run status="waiting_gate">/)
  assert.doesNotMatch(grpPrompt, /<continuous_run/)

  // Autonomous delegation is blocked while waiting_gate.
  await assert.rejects(
    () => h.tool('delegate_work', { to: 'Planner', goal: 'Merge now', task_category: 'coordination' }, 'driver'),
    /waiting on gate \(merge\)/,
  )

  // Approving gate requires an intervening user message, then re-activates run, re-attaches timer, and allows dispatch.
  h.emit('driver', 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'Approved, go ahead and merge.' }] })
  const approved = await h.tool('continuous_run', { action: 'approve_gate', note: 'User approved merge' }, 'driver')
  assert.match(approved, /Gate \(merge\) approved/)
  assert.equal(h.rt.continuousActiveTimerCount(), 1)
  const sent = await h.tool('delegate_work', { to: 'Planner', goal: 'Proceed after approval', task_category: 'coordination' }, 'driver')
  assert.match(sent, /Delegated work #W/)

  // Pause detaches timer and blocks dispatch until resume.
  await h.tool('continuous_run', { action: 'pause', reason: 'User reviewing' }, 'driver')
  assert.equal(h.rt.continuousActiveTimerCount(), 0)
  await assert.rejects(
    () => h.tool('delegate_work', { to: 'Planner', goal: 'Work while paused', task_category: 'coordination' }, 'driver'),
    /paused/,
  )
  await h.tool('continuous_run', { action: 'resume' }, 'driver')
  assert.equal(h.rt.continuousActiveTimerCount(), 1)
})

test('5. Non-work tool guard, own-chat-only guard, rework-limit gate, stewardSnapshot, and continuousSettled', async (t) => {
  const h = await startHost(t)

  // Group chats and background tasks are refused with pointer to group_goal.
  const grpRefusal = await h.tool('continuous_run', { action: 'status' }, 'g-driver')
  assert.match(grpRefusal, /group_goal/)

  await h.tool('continuous_run', {
    action: 'start',
    title: 'Progress guard test',
    objective: 'Require real progress',
    acceptance: 'Tests pass',
    stages: [{ id: 'S1', title: 'Build', acceptance: 'Tests pass' }],
    max_reworks_per_stage: 1,
  }, 'driver')

  // NON_WORK_TOOLS (list_bots) and continuous_run itself must NOT increment progressCount
  // or reset recoveryAttempts when a turn ends without real work tools.
  h.rt.botOf('driver').continuous.recoveryAttempts = 1
  h.emit('driver', 'turn/start', { turn: 1 })
  h.emit('driver', 'tool/call', { callId: 'c1', name: 'list_bots', arguments: '{}' })
  h.emit('driver', 'tool/call', { callId: 'c2', name: 'continuous_run', arguments: '{"action":"status"}' })
  h.emit('driver', 'tool/ptc-dispatch-start', { subCallId: 'c3', name: 'read_own_chat', arguments: {} })
  assert.equal(h.rt.botOf('driver').continuous.stages[0].progressCount, 0)
  h.emit('driver', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal(h.rt.botOf('driver').continuous.recoveryAttempts, 1, 'meta-only turn must not reset recoveryAttempts')

  const premature = await h.tool('continuous_run', { action: 'stage_pass', evidence: 'claimed done' }, 'driver')
  assert.match(premature, /cannot pass before verified work progress/)

  // Rework bound: 1st rework allowed, 2nd exceeds max_reworks_per_stage=1 and trips rework_limit gate.
  const rw1 = await h.tool('continuous_run', { action: 'stage_rework', reason: 'lint failed' }, 'driver')
  assert.match(rw1, /Recorded rework 1\/1/)
  const rw2 = await h.tool('continuous_run', { action: 'stage_rework', reason: 'still failing' }, 'driver')
  assert.match(rw2, /rework_limit/)
  assert.equal(h.rt.botOf('driver').continuous.status, 'waiting_gate')
  assert.equal(h.rt.continuousActiveTimerCount(), 0)
  h.emit('driver', 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'Approved, go ahead and retry' }] })
  await h.tool('continuous_run', { action: 'approve_gate', note: 'try once more' }, 'driver')

  // Real work tool increments progressCount only upon successful completion via turns.js hook.
  h.emit('driver', 'turn/start', { turn: 2 })
  h.emit('driver', 'tool/call', { callId: 'c4', name: 'bash', arguments: '{"command":"npm test"}' })
  assert.equal(h.rt.botOf('driver').continuous.stages[0].progressCount, 0)
  h.emit('driver', 'tool/result', { callId: 'c4', isError: false, message: { isError: false } })
  assert.equal(h.rt.botOf('driver').continuous.stages[0].progressCount, 1)

  // stewardSnapshot captures structured compaction-safe state.
  const snap = h.rt.continuousStewardSnapshot('driver')
  assert.equal(snap.title, 'Progress guard test')
  assert.equal(snap.status, 'active')
  assert.equal(snap.stageId, 'S1')
  assert.deepEqual(snap.gates, DEFAULT_GATES)

  // Own-chat turn/end invokes continuousSettled cleanly (and flushes any closed_unread work).
  h.rt.restoreDelivery('driver', {
    fromId: 'reviewer',
    fromName: 'Reviewer',
    toId: 'driver',
    role: 'reply',
    replyTo: 'ex-88',
    workRef: 'W88',
    exchangeId: 'reply:ex-88',
    transferId: 'test-bound-w88-return', address: { foreground: true }, sessionId: 'driver',
    text: 'W88 done',
  })
  h.rt.botOf('driver').continuous.openWorks.push({ ref: 'W88', exchangeId: 'ex-88', toBotId: 'reviewer', status: 'closed_unread', updatedAt: Date.now() })
  h.emit('driver', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  const deadline = Date.now() + 2000
  while (h.rt.botOf('driver').continuous.openWorks.find(w => w.ref === 'W88').status !== 'delivered' && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(h.rt.botOf('driver').continuous.openWorks.find(w => w.ref === 'W88').status, 'delivered')

  // Stage pass now succeeds with verified progress + evidence.
  const passed = await h.tool('continuous_run', { action: 'stage_pass', evidence: 'npm test passed' }, 'driver')
  assert.match(passed, /Every stage passed/)
})

test('6. Stop, complete, pause, and dispose leave zero active timers and ignore stale ticks; pastContinuous capped at 5', async (t) => {
  const h = await startHost(t)
  for (let i = 1; i <= 7; i += 1) {
    await h.tool('continuous_run', {
      action: 'start',
      title: `Run ${i}`,
      objective: `Objective ${i}`,
      acceptance: 'Done',
      stages: [{ id: 'S1', title: 'Work', acceptance: 'Done' }],
    }, 'driver')
    assert.equal(h.rt.continuousActiveTimerCount(), 1)
    await h.tool('continuous_run', { action: 'stop', reason: `stop ${i}` }, 'driver')
    assert.equal(h.rt.continuousActiveTimerCount(), 0)
  }
  assert.equal(h.rt.botOf('driver').pastContinuous.length, 5)
  assert.equal(h.rt.botOf('driver').pastContinuous[0].title, 'Run 2')
  assert.equal(h.rt.botOf('driver').pastContinuous[4].title, 'Run 6')

  // Stale reconciler tick after stop is a safe noop.
  const stale = await h.rt.continuousReconcileTick('driver')
  assert.equal(stale.action, 'noop')
  assert.equal(stale.reason, 'not-active')

  // Verify persisted state on disk matches in-memory state.
  const saved = JSON.parse(readFileSync(join(h.home, 'state.json'), 'utf8'))
  assert.equal(saved.bots.driver.continuous.status, 'stopped')
  assert.equal(saved.bots.driver.pastContinuous.length, 5)
})

test('7. Pure transition helpers enforce state invariants directly', () => {
  const bot = { id: 'b1', name: 'Solo' }
  assert.ok(draftContinuousRun(bot, { brief: 'Draft plan' }, 100).run)
  assert.equal(bot.continuous.status, 'drafting')
  assert.ok(startContinuousRun(bot, { objective: 'Obj', acceptance: 'Acc', stages: [{ title: 'One' }] }, 200).run)
  assert.equal(bot.continuous.status, 'active')
  assert.equal(recordContinuousProgress(bot, 'continuous_run', 210).counted, false)
  assert.equal(recordContinuousProgress(bot, 'list_bots', 210).counted, false)
  assert.equal(recordContinuousProgress(bot, 'edit', 220).counted, true)
  assert.ok(gateContinuousRun(bot, { kind: 'push', reason: 'needs approval' }, 230).gate)
  assert.equal(bot.continuous.status, 'waiting_gate')
  assert.ok(approveContinuousGate(bot, { note: 'ok' }, 240).error, 'pure helper blocks self-approval without approved:true or user token')
  assert.ok(approveContinuousGate(bot, { note: 'ok', approved: true }, 240).run)
  assert.ok(pauseContinuousRun(bot, { reason: 'hold' }, 250).run)
  assert.ok(resumeContinuousRun(bot, 260).run)
  assert.equal(reworkContinuousStage(bot, { reason: 'fix edge case' }, 270).gated, false)
  assert.ok(passContinuousStage(bot, { evidence: 'unit tests green' }, 280).stage)
  assert.ok(completeContinuousRun(bot, { evidence: 'all green', summary: 'shipped' }, 290).run)
  assert.equal(stewardSnapshot(bot).status, 'complete')
  assert.ok(stopContinuousRun(bot, { reason: 'already done' }, 300).error)
})

test('8. Deduplicates tool/call vs ptc-dispatch-start, isolates unread flush by work identity, and clears cancelled works', async (t) => {
  const h = await startHost(t)
  await h.tool('continuous_run', {
    action: 'start',
    title: 'Dedup & correlation',
    objective: 'Verify exact counting and unread matching',
    acceptance: 'All assertions pass',
    stages: [{ id: 'S1', title: 'Check', acceptance: 'OK' }],
    stall_timeout_ms: 60_000,
  }, 'driver')

  // tool/result + tool/ptc-dispatch with the same callId/subCallId count once on successful completion.
  h.emit('driver', 'turn/start', { turn: 1 })
  h.emit('driver', 'tool/call', { callId: 'dup-1', name: 'edit', arguments: '{}' })
  h.emit('driver', 'tool/ptc-dispatch-start', { subCallId: 'dup-1', name: 'edit', arguments: {} })
  h.emit('driver', 'tool/ptc-dispatch-start', { subCallId: 'ptc-2', name: 'bash', arguments: '{}' })
  assert.equal(h.rt.botOf('driver').continuous.stages[0].progressCount, 0)
  h.emit('driver', 'tool/result', { callId: 'dup-1', isError: false })
  h.emit('driver', 'tool/ptc-dispatch', { subCallId: 'dup-1', name: 'edit', isError: false })
  h.emit('driver', 'tool/ptc-dispatch', { subCallId: 'ptc-2', name: 'bash', isError: false })
  assert.equal(h.rt.botOf('driver').continuous.stages[0].progressCount, 2)
  h.emit('driver', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  // Unread flush matches exact work identity rather than any reply from the same peer.
  // These are newly queued, bound replies, not an identityless legacy migration.
  h.rt.restoreDelivery('driver', {
    fromId: 'planner',
    fromName: 'Planner',
    toId: 'driver',
    role: 'reply',
    replyTo: 'ex-other',
    workRef: 'W99',
    exchangeId: 'reply:ex-other',
    transferId: 'test-bound-other', address: { foreground: true }, sessionId: 'driver',
    text: 'Wrong work reply',
  })
  const missingTarget = await h.rt.flushContinuousUnread('driver', 'W1', { exchangeId: 'ex-1', toBotId: 'planner' })
  assert.equal(missingTarget.flushed, false)
  assert.equal(missingTarget.reason, 'ambiguous-or-missing')
  h.rt.restoreDelivery('driver', {
    fromId: 'planner',
    fromName: 'Planner',
    toId: 'driver',
    role: 'reply',
    replyTo: 'ex-1',
    workRef: 'W1',
    exchangeId: 'reply:ex-1',
    transferId: 'test-bound-ex-1', address: { foreground: true }, sessionId: 'driver',
    text: 'Exact work reply',
  })
  const flushTarget = await h.rt.flushContinuousUnread('driver', 'W1', { exchangeId: 'ex-1', toBotId: 'planner' })
  assert.equal(flushTarget.flushed, true)
  assert.equal(flushTarget.source, 'unread-queue')
  assert.equal(h.agentOf('driver').calls.at(-1).source.replyTo, 'ex-1')

  // Cancelling an open work unblocks reconcileTick from remaining stuck in child-working.
  const exOpen = 'ex-cancel-1'
  h.rt.openWork(exOpen, { from: 'driver', to: 'planner', goal: 'Cancelled task' })
  const openRef = h.rt.workRefOf(exOpen)
  h.rt.continuousNoteDispatch('driver', { exchangeId: exOpen, ref: openRef, toBotId: 'planner' })
  assert.equal(h.rt.botOf('driver').continuous.openWorks.at(-1).status, 'working')
  h.rt.cancelWork(exOpen, { by: 'user', reason: 'no longer needed' })
  h.rt.botOf('driver').continuous.lastProgressAt -= 61_000
  const tick = await h.rt.continuousReconcileTick('driver')
  assert.equal(h.rt.botOf('driver').continuous.openWorks.at(-1).status, 'cancelled')
  assert.equal(tick.action, 'nudged')
})

test('9. W53-01 & W53-02: deliver_to:user respects gates/pause/budget, concurrent dispatch stays within maxTotalTurns, failed dispatch releases slot', async (t) => {
  const h = await startHost(t)
  await h.tool('continuous_run', {
    action: 'start',
    title: 'Budget & deliver_to:user',
    objective: 'Enforce strict global budget and gates across all delegation modes',
    acceptance: 'No overspend',
    stages: [{ id: 'S1', title: 'Dispatch', acceptance: 'OK' }],
    max_total_turns: 2,
  }, 'driver')

  // Paused and waiting_gate runs must block deliver_to: user for both when:now and when:queue.
  await h.tool('continuous_run', { action: 'pause', reason: 'hold' }, 'driver')
  await assert.rejects(
    () => h.tool('delegate_work', { to: 'Planner', goal: 'Speak to user', deliver_to: 'user', when: 'now', task_category: 'coordination' }, 'driver'),
    /paused/,
  )
  await assert.rejects(
    () => h.tool('delegate_work', { to: 'Planner', goal: 'Speak to user queued', deliver_to: 'user', when: 'queue', task_category: 'coordination' }, 'driver'),
    /paused/,
  )
  await h.tool('continuous_run', { action: 'resume' }, 'driver')

  await h.tool('continuous_run', { action: 'gate', kind: 'decision', reason: 'confirm' }, 'driver')
  await assert.rejects(
    () => h.tool('delegate_work', { to: 'Planner', goal: 'Bypass gate', deliver_to: 'user', when: 'now', task_category: 'coordination' }, 'driver'),
    /waiting on gate/,
  )
  h.emit('driver', 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'Proceed' }] })
  await h.tool('continuous_run', { action: 'approve_gate', note: 'approved' }, 'driver')

  // Confirmed non-delivery failure releases reservation without consuming global budget.
  const plannerAgent = h.agentOf('planner')
  const origFollowup = plannerAgent.followup
  const origSteer = plannerAgent.steer
  plannerAgent.followup = () => { throw new Error('simulated enqueue failure') }
  plannerAgent.steer = () => { throw new Error('simulated enqueue failure') }
  await assert.rejects(
    () => h.tool('delegate_work', { to: 'Planner', goal: 'Fails before delivery', deliver_to: 'user', task_category: 'coordination' }, 'driver'),
    /simulated enqueue failure/,
  )
  plannerAgent.followup = origFollowup
  plannerAgent.steer = origSteer
  assert.equal(h.rt.botOf('driver').continuous.totalTurns, 0)

  // Concurrent dispatch (3 parallel calls with max_total_turns=2) allows at most 2 and trips budget_exhausted on the 3rd.
  const results = await Promise.allSettled([
    h.tool('delegate_work', { to: 'Planner', goal: 'Parallel 1', deliver_to: 'user', task_category: 'coordination' }, 'driver'),
    h.tool('delegate_work', { to: 'Reviewer', goal: 'Parallel 2', task_category: 'review' }, 'driver'),
    h.tool('delegate_work', { to: 'Planner', goal: 'Parallel 3', deliver_to: 'user', task_category: 'coordination' }, 'driver'),
  ])
  const fulfilled = results.filter(r => r.status === 'fulfilled')
  const rejected = results.filter(r => r.status === 'rejected')
  assert.equal(fulfilled.length, 2)
  assert.equal(rejected.length, 1)
  assert.match(rejected[0].reason.message, /budget_exhausted/)
  assert.equal(h.rt.botOf('driver').continuous.totalTurns, 2)
  assert.equal(h.rt.botOf('driver').continuous.status, 'waiting_gate')
  assert.equal(h.rt.botOf('driver').continuous.pendingGate.kind, 'budget_exhausted')
})

test('10. W53-03, W53-09, W53-10, W53-11: gate approval requires user decision, draft cannot complete, pastOwners rejected, malformed state safe', async (t) => {
  const h = await startHost(t)

  // W53-10: retired pastOwners session and taskOwners session cannot mutate own-chat run.
  h.rt.pastOwners.set('driver-old-part', { botId: 'driver', seq: 1 })
  h.rt.chatOwners.set('driver-task-1', 'driver')
  h.rt.taskOwners.set('driver-task-1', { botId: 'driver', taskId: 't1' })
  assert.match(await h.tool('continuous_run', { action: 'draft', brief: 'Hijack' }, 'driver-old-part'), /own chat/)
  assert.match(await h.tool('continuous_run', { action: 'draft', brief: 'Hijack' }, 'driver-task-1'), /own chat/)

  // W53-09: draft -> gate -> approve_gate restores drafting (not active), and draft cannot complete.
  await h.tool('continuous_run', { action: 'draft', brief: 'Plan stages with user' }, 'driver')
  await h.tool('continuous_run', { action: 'gate', kind: 'decision', reason: 'Approve scope' }, 'driver')
  assert.equal(h.rt.botOf('driver').continuous.status, 'waiting_gate')

  // W53-03: bot cannot self-approve without an intervening human user message.
  const selfApproved = await h.tool('continuous_run', { action: 'approve_gate', note: 'self' }, 'driver')
  assert.match(selfApproved, /Cannot self-approve gate/)
  assert.equal(h.rt.botOf('driver').continuous.status, 'waiting_gate')

  // Real user message unlocks only this gate and restores previousStatus ('drafting').
  h.emit('driver', 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'Scope approved' }] })
  const approvedDraft = await h.tool('continuous_run', { action: 'approve_gate', note: 'user approved' }, 'driver')
  assert.match(approvedDraft, /Returned to drafting/)
  assert.equal(h.rt.botOf('driver').continuous.status, 'drafting')
  assert.equal(h.rt.continuousActiveTimerCount(), 0)

  // Completing a draft (0 stages) is refused.
  const completeDraft = await h.tool('continuous_run', { action: 'complete', evidence: 'none', summary: 'done' }, 'driver')
  assert.match(completeDraft, /active/)

  // Approval token is single-use: opening a second gate cannot reuse the prior user message.
  await h.tool('continuous_run', { action: 'gate', kind: 'decision', reason: 'Second gate' }, 'driver')
  const reuseToken = await h.tool('continuous_run', { action: 'approve_gate', note: 'reused' }, 'driver')
  assert.match(reuseToken, /Cannot self-approve gate/)

  // W53-11: malformed persisted state does not throw on startup/prompt/snapshot/status and recovers cleanly.
  const corruptHome = mkdtempSync(join(tmpdir(), 'ds-bot-continuous-corrupt-'))
  const corruptSeed = seedState()
  corruptSeed.bots.driver.continuous = { status: 'active' }
  writeFileSync(join(corruptHome, 'state.json'), JSON.stringify(corruptSeed))
  t.after(() => rmSync(corruptHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))

  const hCorrupt = await startHost(t, { home: corruptHome })
  assert.equal(hCorrupt.rt.continuousActiveTimerCount(), 0)
  assert.equal(hCorrupt.rt.continuousBlock(hCorrupt.rt.botOf('driver')), '')
  assert.equal(hCorrupt.rt.continuousStewardSnapshot('driver').status, 'corrupt')
  const statusText = await hCorrupt.tool('continuous_run', { action: 'status' }, 'driver')
  assert.match(statusText, /malformed/)
  const stopped = await hCorrupt.tool('continuous_run', { action: 'stop', reason: 'reset corrupt state' }, 'driver')
  assert.match(stopped, /was stopped/)
})

test('11. W53-04, W53-05, W53-06, W53-07, W53-08: unread dedup, strict identity, dropWork recovery, stage-attributed late reply, non-error tool completion', async (t) => {
  const h = await startHost(t)
  await h.tool('continuous_run', {
    action: 'start',
    title: 'Precision invariants',
    objective: 'Verify W53-04..08',
    acceptance: 'All pass',
    stages: [
      { id: 'S1', title: 'Stage 1', acceptance: 'S1 done' },
      { id: 'S2', title: 'Stage 2', acceptance: 'S2 done' },
    ],
    stall_timeout_ms: 60_000,
  }, 'driver')

  // W53-08: start events and failed tool calls award 0 progressCount.
  h.emit('driver', 'turn/start', { turn: 1 })
  h.emit('driver', 'tool/call', { callId: 'fail-1', name: 'bash', arguments: '{}' })
  h.emit('driver', 'tool/result', { callId: 'fail-1', isError: true, message: { isError: true } })
  h.emit('driver', 'tool/ptc-dispatch-start', { subCallId: 'fail-2', name: 'edit', arguments: {} })
  h.emit('driver', 'tool/ptc-dispatch', { subCallId: 'fail-2', name: 'edit', isError: true })
  assert.equal(h.rt.botOf('driver').continuous.stages[0].progressCount, 0)
  h.emit('driver', 'tool/call', { callId: 'ok-1', name: 'edit', arguments: '{}' })
  assert.equal(h.rt.botOf('driver').continuous.stages[0].progressCount, 0)
  h.emit('driver', 'tool/result', { callId: 'ok-1', isError: false })
  assert.equal(h.rt.botOf('driver').continuous.stages[0].progressCount, 1)
  h.emit('driver', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  // W53-07: work dispatched in S1 completing late after stage_pass to S2 must NOT credit S2.
  await h.tool('delegate_work', { to: 'Planner', goal: 'Late S1 work', task_category: 'coordination' }, 'driver')
  const s1Work = h.rt.botOf('driver').continuous.openWorks.at(-1)
  assert.equal(s1Work.stageId, 'S1')
  await h.tool('continuous_run', { action: 'stage_pass', evidence: 'S1 verified' }, 'driver')
  assert.equal(h.rt.botOf('driver').continuous.current, 1)
  delete h.rt.state.works[s1Work.exchangeId]
  h.rt.continuousWorkCompleted('driver', { exchangeId: s1Work.exchangeId, workRef: s1Work.ref, toBotId: 'planner', unread: false })
  assert.equal(h.rt.botOf('driver').continuous.stages[0].progressCount, 2)
  assert.equal(h.rt.botOf('driver').continuous.stages[1].progressCount, 0)

  // W53-04: ordinary reply already in parent live inbox while parent is busy is NOT redelivered a second time.
  await h.tool('delegate_work', { to: 'Planner', goal: 'Busy parent reply', task_category: 'coordination' }, 'driver')
  const busyWork = h.rt.botOf('driver').continuous.openWorks.at(-1)
  h.emit('driver', 'turn/start', { turn: 2 })
  h.emit('planner', 'turn/start', { turn: 1 })
  h.emit('planner', 'user/message', {
    source: {
      kind: 'bot',
      role: 'request',
      exchangeId: busyWork.exchangeId,
      workRef: busyWork.ref,
      senderSessionId: 'driver',
      senderName: 'Driver',
    },
    content: [{ type: 'text', text: '[Work]\nBusy parent reply' }],
  })
  h.emit('planner', 'assistant/message', { message: { content: [{ type: 'text', text: 'Completed busy work' }] } })
  const callsBeforeReply = h.agentOf('driver').calls.length
  h.emit('planner', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  for (let i = 0; i < 40 && (h.agentOf('driver').calls.length === callsBeforeReply || busyWork.status !== 'closed_unread'); i += 1) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(h.agentOf('driver').calls.length, callsBeforeReply + 1)
  assert.equal(busyWork.status, 'closed_unread')
  const busyTick = await h.rt.continuousReconcileTick('driver')
  assert.equal(busyTick.action, 'noop')
  assert.equal(busyTick.reason, 'reply-queued-busy')
  assert.equal(h.agentOf('driver').calls.length, callsBeforeReply + 1, 'must never enqueue a duplicate reply')
  h.emit('driver', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  h.emit('driver', 'user/message', {
    source: { kind: 'bot', role: 'reply', replyTo: busyWork.exchangeId, workRef: busyWork.ref, exchangeId: `reply:${busyWork.exchangeId}` },
    content: [{ type: 'text', text: 'Completed busy work' }],
  })
  assert.equal(busyWork.status, 'delivered')

  // W53-05: untagged reply from the same peer must NOT match a known exchangeId/workRef.
  h.rt.restoreDelivery('driver', {
    fromId: 'planner',
    fromName: 'Planner',
    toId: 'driver',
    role: 'reply',
    exchangeId: 'reply:untagged',
    text: 'Untagged reply from planner',
  })
  const untaggedRes = await h.rt.flushContinuousUnread('driver', 'W999', { exchangeId: 'ex-missing', toBotId: 'planner' })
  assert.equal(untaggedRes.flushed, false)
  assert.equal(untaggedRes.reason, 'ambiguous-or-missing')

  // W53-06: dropWork transitions working entry to interrupted so stall recovery is not blocked forever.
  await h.tool('delegate_work', { to: 'Planner', goal: 'Dropped task', task_category: 'coordination' }, 'driver')
  const droppedWork = h.rt.botOf('driver').continuous.openWorks.at(-1)
  assert.equal(droppedWork.status, 'working')
  h.rt.dropWork(droppedWork.exchangeId)
  assert.equal(droppedWork.status, 'interrupted')
  h.rt.botOf('driver').continuous.lastProgressAt -= 61_000
  const afterDrop = await h.rt.continuousReconcileTick('driver')
  assert.equal(afterDrop.action, 'nudged')
})

test('12. W53-12: default-installed host emits real user-visible inbox and mobile notification on timer-triggered gate', async (t) => {
  const h = await startHost(t)
  const inboxAdded = []
  h.rt.onInboxAdded(item => inboxAdded.push(item))

  await h.tool('continuous_run', {
    action: 'start',
    title: 'Default notify gate',
    objective: 'Emit real notification when stalled',
    acceptance: 'Done',
    stages: [{ id: 'S1', title: 'Run', acceptance: 'OK' }],
    stall_timeout_ms: 1000,
    max_recovery_attempts: 0,
  }, 'driver')

  const beforeDriverCalls = h.agentOf('driver').calls.length
  h.rt.botOf('driver').continuous.lastProgressAt -= 5000
  const gated = await h.rt.continuousReconcileTick('driver')
  assert.equal(gated.action, 'gated_stalled')

  // Real user-visible notification surfaces: inboxView + onInboxAdded + mobile notices feed, without waking the bot.
  assert.equal(h.agentOf('driver').calls.length, beforeDriverCalls, 'must not trigger unintended bot self-loop')
  const gateItem = h.rt.inboxView().items.find(item => item.kind === 'continuous-gate' && item.botId === 'driver')
  assert.ok(gateItem, 'waiting_gate appears in inboxView')
  assert.equal(gateItem.group, 'decide')
  assert.ok(inboxAdded.some(item => item.id === gateItem.id), 'onInboxAdded fired for waiting_gate')
  const mobileNotices = (await h.rt.mobileEndpoint('notices', { since: 0 })).notices
  assert.ok(mobileNotices.some(notice => notice.botId === 'driver' && notice.kind === 'paused'), 'mobile notice emitted')
})

test('13. W53-02 & W57-01: pre-wake persisted reservation prevents post-wake restart budget bypass; delivered:false clears request_id', async (t) => {
  const crashHome = mkdtempSync(join(tmpdir(), 'ds-bot-continuous-wake-crash-'))
  writeFileSync(join(crashHome, 'state.json'), JSON.stringify(seedState()))
  t.after(() => rmSync(crashHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))

  const h1 = await startHost(t, { home: crashHome })
  await h1.tool('continuous_run', {
    action: 'start',
    title: 'Crash right after wake',
    objective: 'Enforce maxTotalTurns=1 across crash between wake and continuousNoteDispatch',
    acceptance: 'No 2nd turn after restart',
    stages: [{ id: 'S1', title: 'Run', acceptance: 'OK' }],
    max_total_turns: 1,
  }, 'driver')

  // Capture persisted state.json right at the instant planner is woken (before continuousNoteDispatch runs).
  const plannerAgent = h1.agentOf('planner')
  const origSteer = plannerAgent.steer
  let diskAtWake
  plannerAgent.steer = (msg) => {
    origSteer(msg)
    diskAtWake = readFileSync(join(crashHome, 'state.json'), 'utf8')
    // Simulate failed enqueue with delivered:false on a separate test below, or abort process right here.
  }
  await h1.tool('delegate_work', { to: 'Planner', goal: 'First work', task_category: 'coordination' }, 'driver')
  assert.ok(diskAtWake, 'captured snapshot at recipient wake')
  const parsedAtWake = JSON.parse(diskAtWake)
  assert.equal(parsedAtWake.bots.driver.continuous.totalTurns, 0)
  assert.equal(parsedAtWake.bots.driver.continuous.openWorks.length, 0)
  assert.equal(parsedAtWake.bots.driver.continuous.pendingDispatches.length, 1)
  assert.equal(Object.keys(parsedAtWake.works).length, 1)
  await h1.ctx.dispose()

  // Restore the mid-wake snapshot into a fresh host: startup adoption reconciles pendingDispatches -> totalTurns=1 + openWorks=1.
  writeFileSync(join(crashHome, 'state.json'), diskAtWake)
  const h2 = await startHost(t, { home: crashHome })
  assert.equal(h2.rt.botOf('driver').continuous.totalTurns, 1)
  assert.equal(h2.rt.botOf('driver').continuous.openWorks.length, 1)
  assert.equal(h2.rt.botOf('driver').continuous.pendingDispatches, undefined)
  await assert.rejects(
    () => h2.tool('delegate_work', { to: 'Reviewer', goal: 'Second work must be blocked', task_category: 'review' }, 'driver'),
    /budget_exhausted/,
  )
  await h2.ctx.dispose()

  // W57-01: confirmed non-delivery (delivered:false) clears request_id receipt + pendingDispatches so retrying same request_id succeeds.
  const h3 = await startHost(t)
  await h3.tool('continuous_run', {
    action: 'start',
    title: 'Retry after non-delivery',
    objective: 'Allow retry after confirmed delivered:false',
    acceptance: 'OK',
    stages: [{ id: 'S1', title: 'Run', acceptance: 'OK' }],
    max_total_turns: 1,
  }, 'driver')
  const p3 = h3.agentOf('planner')
  const p3Steer = p3.steer
  p3.steer = () => { throw new Error('enqueue failed before wake') }
  await assert.rejects(
    () => h3.tool('delegate_work', { to: 'Planner', goal: 'Retryable task', task_category: 'coordination', request_id: 'req-w57-01' }, 'driver'),
    /enqueue failed before wake/,
  )
  p3.steer = p3Steer
  assert.equal(h3.rt.botOf('driver').continuous.totalTurns, 0)
  assert.equal(h3.rt.botOf('driver').continuous.pendingDispatches, undefined)
  const retried = await h3.tool('delegate_work', { to: 'Planner', goal: 'Retryable task', task_category: 'coordination', request_id: 'req-w57-01' }, 'driver')
  assert.match(retried, /Delegated work #W/)
  assert.equal(h3.rt.botOf('driver').continuous.totalTurns, 1)
})

test('14. W53-03, W53-04, W53-05: explicit gate approval only, claimed live-inbox check, strict queue-wide reply matching', async (t) => {
  const h = await startHost(t)
  await h.tool('continuous_run', {
    action: 'start',
    title: 'Approval & reply identity',
    objective: 'Verify W53-03, W53-04, W53-05',
    acceptance: 'All pass',
    stages: [{ id: 'S1', title: 'Verify', acceptance: 'OK' }],
  }, 'driver')

  // W53-03: questions, refusals, and non-approval chat never mint gateApproval.
  await h.tool('continuous_run', { action: 'gate', kind: 'merge', reason: 'Ready to merge' }, 'driver')
  for (const nonApproval of ['Why did it pause?', 'No, do not merge', 'Let me check the diff first', 'Hold on']) {
    h.emit('driver', 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: nonApproval }] })
    assert.match(await h.tool('continuous_run', { action: 'approve_gate', note: 'attempt' }, 'driver'), /Cannot self-approve gate/)
    assert.equal(h.rt.botOf('driver').continuous.status, 'waiting_gate')
  }
  // Explicit host API rejects stale gateId and accepts current gateId; question-reply card also requires explicit approval.
  const currentGateId = h.rt.botOf('driver').continuous.pendingGate.id
  const wrongGate = await h.rt.approveContinuousGate('driver', { gateId: 'gate_wrong', approved: true, note: 'wrong' })
  assert.match(wrongGate.error, /stale gate/)
  // An unbound/unrelated question card reply must NOT authorize the pending gate.
  h.emit('driver', 'user/message', {
    source: { kind: 'user-question-reply', callId: 'q_unrelated', outcome: 'answered' },
    content: [{ type: 'text', text: JSON.stringify({ kind: 'answer_to_pending_question', tool: 'ask_user', callId: 'q_unrelated', questions: [{ id: 'q_unrelated', question: 'Unrelated?' }], answers: [{ id: 'q_unrelated', selected: ['Approve'] }] }) }],
  })
  assert.match(await h.tool('continuous_run', { action: 'approve_gate', note: 'unrelated card' }, 'driver'), /Cannot self-approve gate/)
  // A bound gate question card authorizes the pending gate.
  await h.tool('ask_user', { gate_id: currentGateId, question: 'Approve merge gate?', options: [{ label: 'Approve' }, { label: 'Reject' }] }, 'driver')
  const boundReply = questionReply(h.rt.state.questions.driver, { selected: ['Approve'] })
  h.emit('driver', 'user/message', {
    source: boundReply.source,
    content: [{ type: 'text', text: boundReply.text }],
  })
  assert.match(await h.tool('continuous_run', { action: 'approve_gate', note: 'card approved' }, 'driver'), /Gate \(merge\) approved/)
  assert.equal(h.rt.botOf('driver').continuous.status, 'active')
  assert.notEqual(currentGateId, undefined)

  // W53-04: reply in agent/inbox/claimed -> user/message transition window is NOT redelivered twice.
  await h.tool('delegate_work', { to: 'Planner', goal: 'Claimed window work', task_category: 'coordination' }, 'driver')
  const claimedWork = h.rt.botOf('driver').continuous.openWorks.at(-1)
  h.emit('driver', 'turn/start', { turn: 1 })
  h.emit('planner', 'turn/start', { turn: 1 })
  h.emit('planner', 'user/message', {
    source: { kind: 'bot', role: 'request', exchangeId: claimedWork.exchangeId, workRef: claimedWork.ref, senderSessionId: 'driver', senderName: 'Driver' },
    content: [{ type: 'text', text: '[Work]\nClaimed window work' }],
  })
  h.emit('planner', 'assistant/message', { message: { content: [{ type: 'text', text: 'Done claimed' }] } })
  const callsBeforeClaim = h.agentOf('driver').calls.length
  h.emit('planner', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  for (let i = 0; i < 40 && (h.agentOf('driver').calls.length === callsBeforeClaim || claimedWork.status !== 'closed_unread'); i += 1) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(h.agentOf('driver').calls.length, callsBeforeClaim + 1)
  const replyMsg = h.agentOf('driver').calls.at(-1)
  // Simulate DSH claiming the reply out of agent.inbox before user/message runs.
  for (const listener of h.ctx.listeners.get('agent/inbox/claimed') ?? []) {
    listener({ agent: h.agentOf('driver'), message: replyMsg })
  }
  h.agentOf('driver').inbox.nextStep.length = 0
  h.agentOf('driver').inbox.nextTurn.length = 0
  assert.equal(h.rt.claimedOf('driver').length, 1)
  const claimedTick = await h.rt.continuousReconcileTick('driver')
  assert.equal(claimedTick.action, 'noop')
  assert.equal(claimedTick.reason, 'reply-queued-busy')
  assert.equal(h.agentOf('driver').calls.length, callsBeforeClaim + 1, 'claimed reply must never be redelivered')
  h.emit('driver', 'user/message', { source: replyMsg.source, content: replyMsg.content })
  h.emit('driver', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  // W53-05 Repro A: child reply with work=parentId ahead of replyTo=parentId must NOT hijack parent flush.
  // Model current bound rows here; the separate opaque legacy case below is unchanged.
  h.rt.restoreDelivery('driver', {
    fromId: 'planner',
    fromName: 'Planner',
    toId: 'driver',
    role: 'reply',
    replyTo: 'ex-child-first',
    work: 'ex-parent-second',
    workRef: 'W_CHILD',
    exchangeId: 'reply:ex-child-first',
    transferId: 'test-bound-child', address: { foreground: true }, sessionId: 'driver',
    text: 'Child reply ahead of parent',
  })
  h.rt.restoreDelivery('driver', {
    fromId: 'planner',
    fromName: 'Planner',
    toId: 'driver',
    role: 'reply',
    replyTo: 'ex-parent-second',
    workRef: 'W_PARENT',
    exchangeId: 'reply:ex-parent-second',
    transferId: 'test-bound-parent', address: { foreground: true }, sessionId: 'driver',
    text: 'True parent reply',
  })
  const parentFlush = await h.rt.flushContinuousUnread('driver', 'W_PARENT', { exchangeId: 'ex-parent-second', toBotId: 'planner' })
  assert.equal(parentFlush.flushed, true)
  assert.equal(parentFlush.exchangeId, 'reply:ex-parent-second')
  assert.equal(h.agentOf('driver').calls.at(-1).source.replyTo, 'ex-parent-second')
  // Child reply remains untouched in unreadOf.
  assert.equal(h.rt.unreadOf('driver').some(item => item.replyTo === 'ex-child-first'), true)

  // W53-05 Repro B: unique legacy workRef reply (no replyTo) succeeds even when exchangeId is supplied.
  h.rt.restoreDelivery('driver', {
    fromId: 'planner',
    fromName: 'Planner',
    toId: 'driver',
    role: 'reply',
    exchangeId: 'legacy-opaque-uuid-1',
    workRef: 'W_LEGACY',
    text: 'Legacy reply by workRef only',
  })
  const legacyFlush = await h.rt.flushContinuousUnread('driver', 'W_LEGACY', { exchangeId: 'ex-legacy-id', toBotId: 'planner' })
  assert.equal(legacyFlush.flushed, true)
  assert.equal(h.agentOf('driver').calls.at(-1).source.workRef, 'W_LEGACY')
})

test('15. W53-07, W53-08, W57-03: reservation-time stageId + legacy workRefs fallback, Codex start vs completion, centralized once-only credit', async (t) => {
  const h = await startHost(t)
  await h.tool('continuous_run', {
    action: 'start',
    title: 'Stage attribution & local CLI progress',
    objective: 'Verify W53-07, W53-08, W57-03',
    acceptance: 'All pass',
    stages: [
      { id: 'S1', title: 'Stage 1', acceptance: 'S1 ok' },
      { id: 'S2', title: 'Stage 2', acceptance: 'S2 ok' },
    ],
  }, 'driver')

  // W53-08: Codex item/started emits activity (must NOT credit progressCount); failed item/completed credits 0; successful item/completed credits 1.
  const codex = new CodexEngine('local-codex-cli', { name: 'Codex' }, { findExecutable: () => undefined })
  const thread = codex.threadFor('driver')
  thread.threadId = 'th-w53-08'
  thread.push = event => h.rt.noteLocalAgentEvent('driver', event)
  h.emit('driver', 'turn/start', { turn: 1 })
  codex.onNotice('item/started', { threadId: 'th-w53-08', turnId: 't1', item: { id: 'cmd-fail', type: 'commandExecution', command: 'npm test' } })
  assert.equal(h.rt.botOf('driver').continuous.stages[0].progressCount, 0, 'item/started must not credit progressCount')
  codex.onNotice('item/completed', { threadId: 'th-w53-08', turnId: 't1', item: { id: 'cmd-fail', type: 'commandExecution', command: 'npm test', exitCode: 1 } })
  assert.equal(h.rt.botOf('driver').continuous.stages[0].progressCount, 0, 'failed command must not credit progressCount')
  codex.onNotice('item/completed', { threadId: 'th-w53-08', turnId: 't1', item: { id: 'cmd-ok', type: 'commandExecution', command: 'npm test', exitCode: 0 } })
  codex.onNotice('item/completed', { threadId: 'th-w53-08', turnId: 't1', item: { id: 'cmd-ok', type: 'commandExecution', command: 'npm test', exitCode: 0 } })
  assert.equal(h.rt.botOf('driver').continuous.stages[0].progressCount, 1, 'successful completion credits once')
  h.emit('driver', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  // W53-07 Repro A: stage advances after reservation while attachLong is in flight; work still binds to S1.
  const origAttachLong = h.rt.attachLong
  let resumeAttach
  h.rt.attachLong = async (text) => {
    await new Promise(resolve => { resumeAttach = resolve })
    return { text, files: [] }
  }
  const pendingDelegate = h.tool('delegate_work', { to: 'Planner', goal: 'Started in S1', task_category: 'coordination' }, 'driver')
  for (let i = 0; i < 20 && resumeAttach === undefined; i += 1) await new Promise(resolve => setTimeout(resolve, 5))
  await h.tool('continuous_run', { action: 'stage_pass', evidence: 'S1 local tool done' }, 'driver')
  assert.equal(h.rt.botOf('driver').continuous.current, 1)
  resumeAttach()
  await pendingDelegate
  h.rt.attachLong = origAttachLong
  const delayedWork = h.rt.botOf('driver').continuous.openWorks.at(-1)
  assert.equal(delayedWork.stageId, 'S1', 'captured reservation stageId survives stage advance')
  delete h.rt.state.works[delayedWork.exchangeId]
  h.rt.continuousWorkCompleted('driver', { exchangeId: delayedWork.exchangeId, workRef: delayedWork.ref, unread: false })
  assert.equal(h.rt.botOf('driver').continuous.stages[0].progressCount, 2)
  assert.equal(h.rt.botOf('driver').continuous.stages[1].progressCount, 0)

  // W53-07 Repro B: legacy openWorks entry without stageId uses stages[].workRefs (never run.current).
  h.rt.botOf('driver').continuous.stages[0].workRefs.push('W_LEGACY_STAGE')
  h.rt.botOf('driver').continuous.openWorks.push({ ref: 'W_LEGACY_STAGE', exchangeId: 'ex-legacy-stage', toBotId: 'planner', status: 'working', updatedAt: Date.now() })
  h.rt.continuousWorkCompleted('driver', { exchangeId: 'ex-legacy-stage', workRef: 'W_LEGACY_STAGE', unread: false })
  assert.equal(h.rt.botOf('driver').continuous.stages[0].progressCount, 3)
  assert.equal(h.rt.botOf('driver').continuous.stages[1].progressCount, 0)

  // W57-03: recovery flush of closed_unread credits originating stage once; later completion callback does not double-credit.
  await h.tool('delegate_work', { to: 'Planner', goal: 'Recovered S2 work', task_category: 'coordination' }, 'driver')
  const s2Work = h.rt.botOf('driver').continuous.openWorks.at(-1)
  assert.equal(s2Work.stageId, 'S2')
  delete h.rt.state.works[s2Work.exchangeId]
  s2Work.status = 'closed_unread'
  h.rt.restoreDelivery('driver', {
    fromId: 'planner',
    fromName: 'Planner',
    toId: 'driver',
    role: 'reply',
    replyTo: s2Work.exchangeId,
    workRef: s2Work.ref,
    exchangeId: `reply:${s2Work.exchangeId}`,
    transferId: 'test-bound-s2-return', address: { foreground: true }, sessionId: 'driver',
    text: 'Recovered S2 reply',
  })
  const flushed = await h.rt.continuousReconcileTick('driver')
  assert.equal(flushed.action, 'flushed_unread')
  assert.equal(h.rt.botOf('driver').continuous.stages[1].progressCount, 1)
  h.rt.continuousWorkCompleted('driver', { exchangeId: s2Work.exchangeId, workRef: s2Work.ref, unread: false })
  assert.equal(h.rt.botOf('driver').continuous.stages[1].progressCount, 1, 'idempotent once-only credit')
  assert.match(await h.tool('continuous_run', { action: 'stage_pass', evidence: 'S2 recovered' }, 'driver'), /Every stage passed/)
})

test('16. W53-11 & W57-02: openWorks:[null] treated as corrupt safely; pause during reconcileTick save blocks nudge', async (t) => {
  // W53-11: openWorks: [null] fails validateContinuousRun without throwing on startup/status/prompt/snapshot.
  const corruptHome = mkdtempSync(join(tmpdir(), 'ds-bot-continuous-nullwork-'))
  t.after(() => rmSync(corruptHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const seed = seedState()
  seed.bots.driver.continuous = {
    id: 'run_bad',
    title: 'Corrupt openWorks',
    objective: 'Test',
    acceptance: 'Test',
    status: 'active',
    stages: [{ id: 'S1', title: 'S1', acceptance: 'OK', status: 'active', reworks: 0, progressCount: 0, evidence: null, passedAt: null, workRefs: [] }],
    current: 0,
    openWorks: [null],
  }
  writeFileSync(join(corruptHome, 'state.json'), JSON.stringify(seed))
  const hCorrupt = await startHost(t, { home: corruptHome })
  assert.equal(hCorrupt.rt.continuousActiveTimerCount(), 0)
  assert.equal(hCorrupt.rt.continuousBlock(hCorrupt.rt.botOf('driver')), '')
  assert.equal(hCorrupt.rt.continuousStewardSnapshot('driver').status, 'corrupt')
  assert.match(await hCorrupt.tool('continuous_run', { action: 'status' }, 'driver'), /malformed/)
  assert.match(await hCorrupt.tool('continuous_run', { action: 'stop', reason: 'clean null openWork' }, 'driver'), /was stopped/)
  await hCorrupt.ctx.dispose()

  // W57-02: pausing while reconcileTick awaits rt.save() before deliverNudge prevents wake.
  const h = await startHost(t)
  await h.tool('continuous_run', {
    action: 'start',
    title: 'Pause race test',
    objective: 'No nudge after pause',
    acceptance: 'Done',
    stages: [{ id: 'S1', title: 'Wait', acceptance: 'Done' }],
    stall_timeout_ms: 1000,
    max_recovery_attempts: 2,
  }, 'driver')
  h.rt.botOf('driver').continuous.lastProgressAt -= 5000
  const callsBeforeTick = h.agentOf('driver').calls.length
  const origSave = h.rt.save
  let injectedPause = false
  h.rt.save = async (...args) => {
    if (!injectedPause && h.rt.botOf('driver').continuous.recoveryAttempts === 1) {
      injectedPause = true
      await origSave(...args)
      await h.tool('continuous_run', { action: 'pause', reason: 'paused mid-save' }, 'driver')
      return
    }
    return origSave(...args)
  }
  const tick = await h.rt.continuousReconcileTick('driver')
  h.rt.save = origSave
  assert.equal(injectedPause, true)
  assert.equal(tick.action, 'noop')
  assert.equal(tick.reason, 'not-active')
  assert.equal(h.agentOf('driver').calls.length, callsBeforeTick, 'must never deliver Continuous check nudge after pause')
})

test('17. W53-02: restart pendingDispatch uses durable delivery evidence (pre-send vs deliver_to:user wake)', async (t) => {
  // Case A: snapshot before ordinary send (live work exists, zero wakes/deliveries/ledger records).
  const homeA = mkdtempSync(join(tmpdir(), 'ds-bot-continuous-w5302a-'))
  writeFileSync(join(homeA, 'state.json'), JSON.stringify(seedState()))
  t.after(() => rmSync(homeA, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))

  const hA1 = await startHost(t, { home: homeA })
  await hA1.tool('continuous_run', {
    action: 'start',
    title: 'W53-02 pre-send snapshot',
    objective: 'Do not charge or wedge unsent dispatch',
    acceptance: 'Done',
    stages: [{ id: 'S1', title: 'Stage 1', acceptance: 'Done' }],
    stall_timeout_ms: 1000,
    max_total_turns: 2,
  }, 'driver')
  const unsentExchangeId = 'ex-unsent-before-deliver'
  const unsentReservation = await hA1.rt.continuousBeforeDispatch('driver', {
    toBotId: 'planner',
    reservationId: 'res-unsent-1',
    toUser: false,
  })
  assert.equal(unsentReservation.ok, true)
  const opened = hA1.rt.openWork(unsentExchangeId, { from: 'driver', to: 'planner', goal: 'Never delivered' })
  const boundUnsent = await hA1.rt.continuousBindDispatch('driver', {
    reservationId: unsentReservation.reservationId,
    runId: unsentReservation.runId,
    exchangeId: unsentExchangeId,
    ref: opened.ref,
    toBotId: 'planner',
    toUser: false,
  })
  assert.equal(boundUnsent.ok, true)
  hA1.rt.botOf('driver').continuous.lastProgressAt -= 5000
  await hA1.rt.save()
  assert.equal(hA1.agentOf('planner').calls.length, 0)
  await hA1.ctx.dispose()

  const hA2 = await startHost(t, { home: homeA })
  await hA2.rt.adoptLiveWork?.()
  const runA2 = hA2.rt.botOf('driver').continuous
  assert.equal(runA2.totalTurns, 0, 'unsent pendingDispatch must not charge a turn')
  assert.equal((runA2.openWorks ?? []).some(w => w.exchangeId === unsentExchangeId), false, 'unsent dispatch must not mark child working')
  assert.equal(hA2.rt.state.works?.[unsentExchangeId], undefined, 'orphaned unsent live work must be dropped')
  assert.equal(runA2.pendingDispatches, undefined)
  runA2.lastProgressAt -= 5000
  const tickA2 = await hA2.rt.continuousReconcileTick('driver')
  assert.equal(tickA2.action, 'nudged', 'reconciler must not stay wedged in noop/child-working past stall timeout')
  await hA2.ctx.dispose()

  // Case B: snapshot after deliver_to:"user" wake on maxTotalTurns=1, even without ledger delivered ack.
  const homeB = mkdtempSync(join(tmpdir(), 'ds-bot-continuous-w5302b-'))
  writeFileSync(join(homeB, 'state.json'), JSON.stringify(seedState()))
  t.after(() => rmSync(homeB, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))

  const hB1 = await startHost(t, { home: homeB })
  await hB1.tool('continuous_run', {
    action: 'start',
    title: 'W53-02 toUser snapshot',
    objective: 'Enforce maxTotalTurns=1 across restart after deliver_to:user wake',
    acceptance: 'Done',
    stages: [{ id: 'S1', title: 'Stage 1', acceptance: 'Done' }],
    max_total_turns: 1,
  }, 'driver')
  // Simulate crash right after deliver() woke Planner, before continuousNoteDispatch committed totalTurns.
  hB1.rt.continuousNoteDispatch = () => {}
  const sentToUser = await hB1.tool('delegate_work', {
    to: 'Planner',
    goal: 'Answer user directly',
    deliver_to: 'user',
    task_category: 'coordination',
  }, 'driver')
  assert.match(sentToUser, /Delegated to Planner/)
  assert.equal(hB1.agentOf('planner').calls.length, 1, 'recipient woke once')
  assert.equal(hB1.rt.botOf('driver').continuous.totalTurns, 0, 'pre-crash totalTurns not yet committed')
  assert.equal(hB1.rt.botOf('driver').continuous.pendingDispatches?.length, 1)
  // Strip delivered ack line from pair ledger to prove missing ledger ack does not establish non-delivery.
  const ledgerPath = join(homeB, 'ledger', 'pair-driver-planner.jsonl')
  const linesWithoutAck = readFileSync(ledgerPath, 'utf8')
    .split('\n')
    .filter(line => line.trim() !== '' && JSON.parse(line).event !== 'delivered')
  assert.equal(linesWithoutAck.length > 0, true, 'pair ledger must still hold the written exchange record')
  writeFileSync(ledgerPath, `${linesWithoutAck.join('\n')}\n`)
  await hB1.rt.save()
  await hB1.ctx.dispose()

  const hB2 = await startHost(t, { home: homeB })
  await hB2.rt.adoptLiveWork?.()
  const runB2 = hB2.rt.botOf('driver').continuous
  assert.equal(runB2.totalTurns, 1, 'durable delivery record must charge 1 turn on restart')
  assert.equal(runB2.pendingDispatches, undefined)
  await assert.rejects(
    () => hB2.tool('delegate_work', {
      to: 'Planner',
      goal: 'Second delegation should exceed maxTotalTurns=1',
      task_category: 'coordination',
    }, 'driver'),
    /maxTotalTurns \(1\)/,
  )
  assert.equal(hB2.agentOf('planner').calls.length, 0, 'second delegation must not wake recipient')
  await hB2.ctx.dispose()
})

test('18. W53-03: gate approval binds to gate card, rejects unrelated/superseded cards, and clears on withdrawal', async (t) => {
  const h = await startHost(t)
  await h.tool('continuous_run', {
    action: 'start',
    title: 'W53-03 gate binding',
    objective: 'Test strict gate approval',
    acceptance: 'Done',
    stages: [{ id: 'S1', title: 'Stage 1', acceptance: 'Done' }],
  }, 'driver')
  const gatedText = await h.tool('continuous_run', { action: 'gate', kind: 'merge', reason: 'Approve merge?' }, 'driver')
  const gateId = h.rt.botOf('driver').continuous.pendingGate.id
  assert.match(gatedText, new RegExp(gateId))

  // 1. Unrelated ask_user card (without gate_id) cannot authorize the gate.
  await h.tool('ask_user', {
    question: 'Unrelated question?',
    options: [{ label: 'Approve' }, { label: 'No' }],
  }, 'driver')
  const unrelatedReply = questionReply(h.rt.state.questions.driver, { selected: ['Approve'] })
  h.emit('driver', 'user/message', { source: unrelatedReply.source, content: [{ type: 'text', text: unrelatedReply.text }] })
  assert.match(await h.tool('continuous_run', { action: 'approve_gate', note: 'unrelated' }, 'driver'), /Cannot self-approve gate/)

  // 2. Superseded bound card cannot authorize the gate once a newer bound card is issued.
  await h.tool('ask_user', {
    gate_id: gateId,
    question: 'Old merge gate prompt?',
    options: [{ label: 'Approve' }, { label: 'Reject' }],
  }, 'driver', { callId: 'call-gate-old' })
  const oldBoundQuestion = { ...h.rt.state.questions.driver }
  await h.tool('ask_user', {
    gate_id: gateId,
    question: 'Current merge gate prompt?',
    options: [{ label: 'Approve (Recommended)' }, { label: 'Reject' }],
  }, 'driver', { callId: 'call-gate-new' })
  const currentBoundQuestion = { ...h.rt.state.questions.driver }
  const staleBoundReply = questionReply(oldBoundQuestion, { selected: ['Approve'] })
  h.emit('driver', 'user/message', { source: staleBoundReply.source, content: [{ type: 'text', text: staleBoundReply.text }] })
  assert.match(await h.tool('continuous_run', { action: 'approve_gate', note: 'stale card' }, 'driver'), /Cannot self-approve gate/)

  // 3. Current bound card approves, then a subsequent plain-text refusal invalidates the unconsumed approval.
  const approveReply = questionReply(currentBoundQuestion, { selected: ['Approve (Recommended)'] })
  h.emit('driver', 'user/message', { source: approveReply.source, content: [{ type: 'text', text: approveReply.text }] })
  assert.equal(h.rt.botOf('driver').continuous.gateApproval?.gateId, gateId)
  h.emit('driver', 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'Actually no, hold off on merge.' }] })
  assert.equal(h.rt.botOf('driver').continuous.gateApproval, undefined, 'refusal must clear earlier unconsumed approval')
  assert.match(await h.tool('continuous_run', { action: 'approve_gate', note: 'after refusal' }, 'driver'), /Cannot self-approve gate/)

  // 4. Re-approve via bound card, then reject via bound card also clears approval.
  h.emit('driver', 'user/message', { source: approveReply.source, content: [{ type: 'text', text: approveReply.text }] })
  assert.equal(h.rt.botOf('driver').continuous.gateApproval?.gateId, gateId)
  const rejectReply = questionReply(currentBoundQuestion, { selected: ['Reject'] })
  h.emit('driver', 'user/message', { source: rejectReply.source, content: [{ type: 'text', text: rejectReply.text }] })
  assert.equal(h.rt.botOf('driver').continuous.gateApproval, undefined)
  assert.match(await h.tool('continuous_run', { action: 'approve_gate', note: 'after card reject' }, 'driver'), /Cannot self-approve gate/)

  // 5. Final approval on current bound card succeeds.
  h.emit('driver', 'user/message', { source: approveReply.source, content: [{ type: 'text', text: approveReply.text }] })
  assert.match(await h.tool('continuous_run', { action: 'approve_gate', note: 'approved' }, 'driver'), /Gate \(merge\) approved/)
})

test('19. W57-02, W53-08, W53-07, W53-11: replacement timer preserved, Codex plan excluded, unique stage IDs, corrupt gates:{}', async (t) => {
  // W57-02: stale reconcileTick held at save must not clear replacement run timer.
  const h = await startHost(t)
  await h.tool('continuous_run', {
    action: 'start',
    title: 'Run A',
    objective: 'Old run',
    acceptance: 'Done',
    stages: [{ id: 'S1', title: 'A1', acceptance: 'Done' }],
    stall_timeout_ms: 1000,
    max_recovery_attempts: 2,
  }, 'driver')
  const runAId = h.rt.botOf('driver').continuous.id
  assert.equal(h.rt.continuousActiveTimerCount(), 1)
  h.rt.botOf('driver').continuous.lastProgressAt -= 5000
  const origSave = h.rt.save
  let releaseHold
  let held = false
  h.rt.save = async (...args) => {
    if (!held && h.rt.botOf('driver').continuous?.id === runAId && h.rt.botOf('driver').continuous.recoveryAttempts === 1) {
      held = true
      await origSave(...args)
      await new Promise(resolve => { releaseHold = resolve })
      return
    }
    return origSave(...args)
  }
  const staleTickPromise = h.rt.continuousReconcileTick('driver')
  for (let i = 0; i < 40 && releaseHold === undefined; i += 1) await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(held, true)
  await h.tool('continuous_run', { action: 'stop', reason: 'replaced' }, 'driver')
  await h.tool('continuous_run', {
    action: 'start',
    title: 'Run B',
    objective: 'Replacement run',
    acceptance: 'Done',
    stages: [{ id: 'S1', title: 'B1', acceptance: 'Done' }],
  }, 'driver')
  const runBId = h.rt.botOf('driver').continuous.id
  assert.notEqual(runBId, runAId)
  assert.equal(h.rt.continuousActiveTimerCount(), 1, 'replacement run has one timer before stale tick releases')
  releaseHold()
  const staleTickResult = await staleTickPromise
  h.rt.save = origSave
  assert.equal(staleTickResult.action, 'noop')
  assert.equal(h.rt.botOf('driver').continuous.id, runBId)
  assert.equal(h.rt.botOf('driver').continuous.status, 'active')
  assert.equal(h.rt.continuousActiveTimerCount(), 1, 'stale tick must not clear replacement run timer')

  // W53-08: Codex item/completed for type "plan" must not raise progressCount or allow stage_pass.
  const codex = new CodexEngine('local-codex-cli', { name: 'Codex' }, { findExecutable: () => undefined })
  const thread = codex.threadFor('driver')
  thread.threadId = 'th-w53-08-plan'
  thread.push = event => h.rt.noteLocalAgentEvent('driver', event)
  h.emit('driver', 'turn/start', { turn: 1 })
  codex.onNotice('item/completed', {
    threadId: 'th-w53-08-plan',
    turnId: 't1',
    item: { id: 'plan-1', type: 'plan', text: 'Plan only, no tool ran' },
  })
  assert.equal(h.rt.botOf('driver').continuous.stages[0].progressCount, 0, 'plan completion must not credit progressCount')
  assert.match(await h.tool('continuous_run', { action: 'stage_pass', evidence: 'plan only' }, 'driver'), /cannot pass before verified work progress/i)
  await h.tool('continuous_run', { action: 'stop', reason: 'next subtest' }, 'driver')

  // W53-07: explicit duplicate stage IDs rejected; explicit S2 + omitted 2nd stage gets unique IDs and credits stage 2.
  const dupErr = await h.tool('continuous_run', {
    action: 'start',
    title: 'Dup IDs',
    objective: 'Reject duplicate IDs',
    acceptance: 'Done',
    stages: [
      { id: 'S1', title: 'One', acceptance: 'Done' },
      { id: 'S1', title: 'Two', acceptance: 'Done' },
    ],
  }, 'driver')
  assert.match(dupErr, /Duplicate stage id/i)

  await h.tool('continuous_run', {
    action: 'start',
    title: 'Unique generated IDs',
    objective: 'Avoid S2 collision',
    acceptance: 'Done',
    stages: [
      { id: 'S2', title: 'First stage', acceptance: 'Done' },
      { title: 'Second stage', acceptance: 'Done' },
    ],
  }, 'driver')
  const runUnique = h.rt.botOf('driver').continuous
  assert.deepEqual(runUnique.stages.map(s => s.id), ['S2', 'S3'])
  h.rt.continuousNoteToolProgress('driver', 'bash')
  await h.tool('continuous_run', { action: 'stage_pass', evidence: 'Stage 1 done' }, 'driver')
  assert.equal(runUnique.current, 1)
  await h.tool('delegate_work', { to: 'Planner', goal: 'Work in stage 2', task_category: 'coordination' }, 'driver')
  const w2 = runUnique.openWorks.at(-1)
  assert.equal(w2.stageId, 'S3')
  delete h.rt.state.works[w2.exchangeId]
  h.rt.continuousWorkCompleted('driver', { exchangeId: w2.exchangeId, workRef: w2.ref, unread: false })
  assert.equal(runUnique.stages[0].progressCount, 1)
  assert.equal(runUnique.stages[1].progressCount, 1)
  assert.match(await h.tool('continuous_run', { action: 'stage_pass', evidence: 'Stage 2 done' }, 'driver'), /Every stage passed/)

  // W53-11: persisted run with gates:{} fails validation safely without throwing in status, prompt, or steward snapshot.
  const badGatesHome = mkdtempSync(join(tmpdir(), 'ds-bot-continuous-badgates-'))
  t.after(() => rmSync(badGatesHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const badSeed = seedState()
  badSeed.bots.driver.continuous = {
    id: 'run_bad_gates',
    title: 'Corrupt gates object',
    objective: 'Test',
    acceptance: 'Test',
    status: 'active',
    gates: {},
    stages: [{ id: 'S1', title: 'S1', acceptance: 'OK', status: 'active', reworks: 0, progressCount: 0, evidence: null, passedAt: null, workRefs: [] }],
    current: 0,
  }
  writeFileSync(join(badGatesHome, 'state.json'), JSON.stringify(badSeed))
  const hBad = await startHost(t, { home: badGatesHome })
  assert.equal(hBad.rt.continuousActiveTimerCount(), 0)
  assert.equal(hBad.rt.continuousBlock(hBad.rt.botOf('driver')), '')
  assert.equal(hBad.rt.continuousStewardSnapshot('driver').status, 'corrupt')
  assert.match(await hBad.tool('continuous_run', { action: 'status' }, 'driver'), /malformed/)
  assert.match(await hBad.tool('continuous_run', { action: 'stop', reason: 'clean bad gates' }, 'driver'), /was stopped/)
  await hBad.ctx.dispose()
})

test('20. W53-02: held delegation from stopped run A cannot wake recipient or charge replacement run B', async (t) => {
  const h = await startHost(t)
  await h.tool('continuous_run', {
    action: 'start',
    title: 'Run A',
    objective: 'Held delegation isolation',
    acceptance: 'Done',
    max_total_turns: 1,
    stages: [{ id: 'S1', title: 'Work A', acceptance: 'Done' }],
  }, 'driver')

  // Hold Run A's delegation before delivery via attachLong.
  const origAttachLong = h.rt.attachLong
  let enteredAttachLong
  const attachEntered = new Promise(resolve => { enteredAttachLong = resolve })
  let releaseAttachLong
  const attachGate = new Promise(resolve => { releaseAttachLong = resolve })
  let holdOnce = true
  h.rt.attachLong = async (...args) => {
    if (holdOnce) {
      holdOnce = false
      enteredAttachLong()
      await attachGate
    }
    return await origAttachLong(...args)
  }

  const delegA = h.tool('delegate_work', { to: 'Planner', goal: 'Run A held task', task_category: 'coordination' }, 'driver')
  await attachEntered

  // Stop Run A and start replacement Run B with maxTotalTurns=1, then spend Run B's only turn.
  await h.tool('continuous_run', { action: 'stop', reason: 'replace with Run B' }, 'driver')
  await h.tool('continuous_run', {
    action: 'start',
    title: 'Run B',
    objective: 'Replacement run',
    acceptance: 'Done',
    max_total_turns: 1,
    stages: [{ id: 'S1', title: 'Work B', acceptance: 'Done' }],
  }, 'driver')
  await h.tool('delegate_work', { to: 'Planner', goal: 'Run B task', task_category: 'coordination' }, 'driver')
  assert.equal(h.agentOf('planner').calls.length, 1)
  assert.equal(h.rt.botOf('driver').continuous.totalTurns, 1)
  assert.equal(h.rt.botOf('driver').continuous.openWorks.length, 1)

  // Release Run A's held delegation: it must be rejected without waking Planner or charging Run B.
  releaseAttachLong()
  await assert.rejects(delegA, /superseded|no longer active|stale/i)
  assert.equal(h.agentOf('planner').calls.length, 1, 'held Run A delegation must not wake Planner')
  const runA = h.rt.botOf('driver').pastContinuous.at(-1)
  const runB = h.rt.botOf('driver').continuous
  assert.equal(runA.title, 'Run A')
  assert.equal(runA.totalTurns, 0)
  assert.equal(runA.openWorks.length, 0)
  assert.equal(runB.title, 'Run B')
  assert.equal(runB.totalTurns, 1)
  assert.equal(runB.openWorks.length, 1)
  assert.equal(Object.keys(h.rt.state.works ?? {}).length, 1, 'rejected Run A delegation must leave no live work')

  // Also verify holding during continuousBindDispatch save (after openWork) drops the orphaned work cleanly.
  await h.tool('continuous_run', { action: 'stop', reason: 'reset for save-hold' }, 'driver')
  for (const id of Object.keys(h.rt.state.works ?? {})) h.rt.dropWork(id)
  await h.tool('continuous_run', {
    action: 'start',
    title: 'Run C',
    objective: 'Save-window hold',
    acceptance: 'Done',
    max_total_turns: 1,
    stages: [{ id: 'S1', title: 'Work C', acceptance: 'Done' }],
  }, 'driver')
  const origSave = h.rt.save
  let enteredSave
  const saveEntered = new Promise(resolve => { enteredSave = resolve })
  let releaseSave
  const saveGate = new Promise(resolve => { releaseSave = resolve })
  let holdSaveOnce = true
  h.rt.save = async (opts) => {
    if (holdSaveOnce && opts?.required === true && (h.rt.botOf('driver').continuous?.pendingDispatches?.length ?? 0) > 0) {
      holdSaveOnce = false
      enteredSave()
      await saveGate
    }
    return await origSave(opts)
  }
  const delegC = h.tool('delegate_work', { to: 'Planner', goal: 'Run C save-held task', task_category: 'coordination' }, 'driver')
  await saveEntered
  await h.tool('continuous_run', { action: 'stop', reason: 'replace with Run D' }, 'driver')
  await h.tool('continuous_run', {
    action: 'start',
    title: 'Run D',
    objective: 'Replacement D',
    acceptance: 'Done',
    max_total_turns: 1,
    stages: [{ id: 'S1', title: 'Work D', acceptance: 'Done' }],
  }, 'driver')
  const callsBeforeD = h.agentOf('planner').calls.length
  await h.tool('delegate_work', { to: 'Planner', goal: 'Run D task', task_category: 'coordination' }, 'driver')
  assert.equal(h.agentOf('planner').calls.length, callsBeforeD + 1)
  releaseSave()
  await assert.rejects(delegC, /superseded|no longer active|stale/i)
  assert.equal(h.agentOf('planner').calls.length, callsBeforeD + 1, 'save-held Run C delegation must not wake Planner')
  assert.equal(h.rt.botOf('driver').continuous.totalTurns, 1)
  assert.equal(h.rt.botOf('driver').continuous.openWorks.length, 1)
  assert.equal(Object.keys(h.rt.state.works ?? {}).length, 1)
  h.rt.attachLong = origAttachLong
  h.rt.save = origSave
})

test('21. W53-07: tool completions credit originating stage captured at start, not new active stage', async (t) => {
  const h = await startHost(t)
  await h.tool('continuous_run', {
    action: 'start',
    title: 'Stage-scoped tool progress',
    objective: 'Credit start stage only',
    acceptance: 'Done',
    stages: [
      { id: 'S1', title: 'Read files', acceptance: 'Done' },
      { id: 'S2', title: 'Inspect via Codex', acceptance: 'Done' },
      { id: 'S3', title: 'Final verify', acceptance: 'Done' },
    ],
  }, 'driver')
  const run = h.rt.botOf('driver').continuous

  // Two read_file calls start in S1; first finishes and S1 passes; second finishes during S2.
  h.emit('driver', 'turn/start', { turn: 1 })
  h.emit('driver', 'tool/call', { callId: 'rf-1', name: 'read_file', arguments: '{"path":"a.txt"}' })
  h.emit('driver', 'tool/call', { callId: 'rf-2', name: 'read_file', arguments: '{"path":"b.txt"}' })
  h.emit('driver', 'tool/result', { callId: 'rf-1', name: 'read_file', isError: false })
  assert.deepEqual(run.stages.map(s => s.progressCount), [1, 0, 0])
  assert.match(await h.tool('continuous_run', { action: 'stage_pass', evidence: 'rf-1 read' }, 'driver'), /Stage S1 passed/)
  assert.equal(run.current, 1)

  h.emit('driver', 'tool/result', { callId: 'rf-2', name: 'read_file', isError: false })
  assert.deepEqual(run.stages.map(s => s.progressCount), [2, 0, 0], 'S1 tool completing during S2 must credit S1 only')
  assert.match(await h.tool('continuous_run', { action: 'stage_pass', evidence: 'no S2 work yet' }, 'driver'), /cannot pass before verified work progress/i)

  // Local-agent (Codex) tool started in S2 completing during S3 must credit S2, never S3.
  const codex = new CodexEngine('local-codex-cli', { name: 'Codex' }, { findExecutable: () => undefined })
  const thread = codex.threadFor('driver')
  thread.threadId = 'th-w53-07-stage'
  thread.push = event => h.rt.noteLocalAgentEvent('driver', event)
  codex.onNotice('item/started', { threadId: 'th-w53-07-stage', turnId: 't1', item: { id: 'cmd-1', type: 'commandExecution', command: 'ls' } })
  codex.onNotice('item/started', { threadId: 'th-w53-07-stage', turnId: 't1', item: { id: 'cmd-2', type: 'commandExecution', command: 'pwd' } })
  codex.onNotice('item/completed', { threadId: 'th-w53-07-stage', turnId: 't1', item: { id: 'cmd-1', type: 'commandExecution', command: 'ls', status: 'completed', exitCode: 0 } })
  assert.deepEqual(run.stages.map(s => s.progressCount), [2, 1, 0])
  assert.match(await h.tool('continuous_run', { action: 'stage_pass', evidence: 'S2 cmd-1 ran' }, 'driver'), /Stage S2 passed/)
  assert.equal(run.current, 2)
  codex.onNotice('item/completed', { threadId: 'th-w53-07-stage', turnId: 't1', item: { id: 'cmd-2', type: 'commandExecution', command: 'pwd', status: 'completed', exitCode: 0 } })
  assert.deepEqual(run.stages.map(s => s.progressCount), [2, 2, 0], 'S2 Codex tool completing during S3 must credit S2 only')
  assert.match(await h.tool('continuous_run', { action: 'stage_pass', evidence: 'no S3 work yet' }, 'driver'), /cannot pass before verified work progress/i)
})

test('22. W60-01: failed tools during recovery wakes extend window without resetting recoveryAttempts', async (t) => {
  const h = await startHost(t)
  await h.tool('continuous_run', {
    action: 'start',
    title: 'Bounded recovery on failed tools',
    objective: 'Enforce maxRecoveryAttempts',
    acceptance: 'Done',
    stall_timeout_ms: 60_000,
    max_recovery_attempts: 1,
    stages: [{ id: 'S1', title: 'Read', acceptance: 'Done' }],
  }, 'driver')
  const run = h.rt.botOf('driver').continuous
  run.lastProgressAt = Date.now() - 120_000

  const firstTick = await h.rt.continuousReconcileTick('driver')
  assert.deepEqual(firstTick, { action: 'nudged', attempt: 1 })
  assert.equal(run.recoveryAttempts, 1)

  // Recovery wake runs a read_file call that fails: extends lastProgressAt, must NOT reset recoveryAttempts.
  const beforeTool = run.lastProgressAt
  run.lastProgressAt = beforeTool - 30_000
  h.emit('driver', 'turn/start', { turn: 1 })
  h.emit('driver', 'tool/call', { callId: 'fail-read-1', name: 'read_file', arguments: '{"path":"missing.txt"}' })
  assert.equal(run.recoveryAttempts, 1, 'starting a tool must not reset recoveryAttempts')
  assert.ok(run.lastProgressAt >= beforeTool - 5_000, 'starting a tool extends activity window')
  h.emit('driver', 'tool/result', { callId: 'fail-read-1', name: 'read_file', isError: true })
  h.emit('driver', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(run.stages[0].progressCount, 0)
  assert.equal(run.recoveryAttempts, 1, 'failed tool turn must not reset recoveryAttempts on settle')
  assert.deepEqual(await h.rt.continuousReconcileTick('driver'), { action: 'noop', reason: 'within-window' })

  // Once the extended window expires with zero verified progress, recovery must gate instead of nudging again.
  run.lastProgressAt = Date.now() - 120_000
  const secondTick = await h.rt.continuousReconcileTick('driver')
  assert.deepEqual(secondTick, { action: 'gated_stalled' })
  assert.equal(run.status, 'waiting_gate')
  assert.equal(run.pendingGate.kind, 'stalled')
})

test('23. W53-03: plain-text gate approval rejects conditional and trailing-clause replies', async (t) => {
  const h = await startHost(t)
  await h.tool('continuous_run', {
    action: 'start',
    title: 'Strict gate approval parser',
    objective: 'Reject conditional approvals',
    acceptance: 'Done',
    stages: [{ id: 'S1', title: 'Ship', acceptance: 'Done' }],
  }, 'driver')
  await h.tool('continuous_run', { action: 'gate', kind: 'merge', reason: 'Approve merge?' }, 'driver')
  const run = h.rt.botOf('driver').continuous
  const gateId = run.pendingGate.id

  const conditionalReplies = [
    'Approve if tests pass',
    'Yes, wait for Bob',
    'Approve for staging',
    'Approve for staging only',
    'Go ahead, make sure CI is green',
    'Proceed, skip stage 2',
    'Approve, please update docs',
    '同意，先跑完测试',
    '批准，不要推到 main',
    '批准，顺便改一下文档',
  ]
  for (const text of conditionalReplies) {
    h.emit('driver', 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text }] })
    assert.equal(run.gateApproval, undefined, `must reject conditional reply: ${text}`)
    assert.match(await h.tool('continuous_run', { action: 'approve_gate', note: 'attempt' }, 'driver'), /Cannot self-approve gate/)
  }

  // A conditional reply following an unconsumed unqualified approval must clear gateApproval.
  h.emit('driver', 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'Approve merge gate' }] })
  assert.equal(run.gateApproval?.gateId, gateId)
  h.emit('driver', 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'Yes, make sure tests pass' }] })
  assert.equal(run.gateApproval, undefined, 'conditional follow-up must clear earlier unconsumed approval')
  assert.match(await h.tool('continuous_run', { action: 'approve_gate', note: 'after condition' }, 'driver'), /Cannot self-approve gate/)

  // Unqualified gate-ID approval (Chinese or English) succeeds.
  h.emit('driver', 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: `批准 ${gateId}` }] })
  assert.equal(run.gateApproval?.gateId, gateId)
  assert.match(await h.tool('continuous_run', { action: 'approve_gate', note: 'unqualified approval' }, 'driver'), /Gate \(merge\) approved/)
  assert.equal(run.status, 'active')
})

test('24. W53-11: orphaned persisted working child with ref only (#W42) reconciles on adoption and unblocks recovery', async (t) => {
  // Case A: live-work table is empty -> adoption marks #W42 interrupted; overdue ticks recover instead of child-working.
  const orphanHome = mkdtempSync(join(tmpdir(), 'ds-bot-continuous-w53-11-orphan-'))
  t.after(() => rmSync(orphanHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const staleTs = Date.now() - 600_000
  const orphanSeed = seedState()
  orphanSeed.works = {}
  orphanSeed.bots.driver.continuous = {
    id: 'run_orphan_w42',
    title: 'Orphaned ref child',
    objective: 'Reconcile ref-only child',
    acceptance: 'Done',
    status: 'active',
    gates: [...DEFAULT_GATES],
    notify: 'gates_and_milestones',
    stages: [{ id: 'S1', title: 'S1', acceptance: 'OK', status: 'active', reworks: 0, progressCount: 0, evidence: null, passedAt: null, workRefs: ['#W42'] }],
    current: 0,
    totalTurns: 1,
    maxTotalTurns: 10,
    maxReworksPerStage: 2,
    stallTimeoutMs: 60_000,
    maxRecoveryAttempts: 1,
    recoveryAttempts: 0,
    lastProgressAt: staleTs,
    lastNudgeAt: null,
    pendingGate: null,
    openWorks: [{ ref: '#W42', toBotId: 'planner', stageId: 'S1', status: 'working', updatedAt: staleTs }],
    updatedAt: staleTs,
  }
  writeFileSync(join(orphanHome, 'state.json'), JSON.stringify(orphanSeed))
  const hOrphan = await startHost(t, { home: orphanHome })
  const orphanRun = hOrphan.rt.botOf('driver').continuous
  assert.equal(orphanRun.openWorks[0].status, 'interrupted', 'adoption must mark unmatched ref-only child interrupted')
  assert.deepEqual(await hOrphan.rt.continuousReconcileTick('driver'), { action: 'nudged', attempt: 1 })
  orphanRun.lastProgressAt = Date.now() - 600_000
  assert.deepEqual(await hOrphan.rt.continuousReconcileTick('driver'), { action: 'gated_stalled' })
  await hOrphan.ctx.dispose()

  // Case B: matching live work W42 exists -> adoption populates exchangeId and keeps working.
  const liveHome = mkdtempSync(join(tmpdir(), 'ds-bot-continuous-w53-11-live-'))
  t.after(() => rmSync(liveHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const liveSeed = seedState()
  liveSeed.works = { 'ex-w42-live': { ref: 'W42', from: 'driver', to: 'planner', state: 'open', goal: 'Active child' } }
  liveSeed.bots.driver.continuous = {
    ...orphanSeed.bots.driver.continuous,
    id: 'run_live_w42',
    openWorks: [{ ref: '#W42', toBotId: 'planner', stageId: 'S1', status: 'working', updatedAt: staleTs }],
  }
  writeFileSync(join(liveHome, 'state.json'), JSON.stringify(liveSeed))
  const hLive = await startHost(t, { home: liveHome })
  const liveRun = hLive.rt.botOf('driver').continuous
  assert.equal(liveRun.openWorks[0].status, 'working')
  assert.equal(liveRun.openWorks[0].exchangeId, 'ex-w42-live')
  assert.deepEqual(await hLive.rt.continuousReconcileTick('driver'), { action: 'noop', reason: 'child-working' })
  await hLive.ctx.dispose()
})

test('25. W53-08: Codex imageView / image_view completion credits progressCount and permits stage_pass', async (t) => {
  const h = await startHost(t)
  await h.tool('continuous_run', {
    action: 'start',
    title: 'Codex imageView progress',
    objective: 'Inspect image via Codex',
    acceptance: 'Done',
    stages: [
      { id: 'S1', title: 'Inspect diagram', acceptance: 'Done' },
      { id: 'S2', title: 'Inspect photo', acceptance: 'Done' },
    ],
  }, 'driver')
  const run = h.rt.botOf('driver').continuous
  const codex = new CodexEngine('local-codex-cli', { name: 'Codex' }, { findExecutable: () => undefined })
  const thread = codex.threadFor('driver')
  thread.threadId = 'th-w53-08-img'
  thread.push = event => h.rt.noteLocalAgentEvent('driver', event)
  h.emit('driver', 'turn/start', { turn: 1 })

  // Failed imageView must not increment progress.
  codex.onNotice('item/started', { threadId: 'th-w53-08-img', turnId: 't1', item: { id: 'img-fail', type: 'imageView', path: '/tmp/missing.png' } })
  codex.onNotice('item/completed', { threadId: 'th-w53-08-img', turnId: 't1', item: { id: 'img-fail', type: 'imageView', path: '/tmp/missing.png', status: 'failed' } })
  assert.equal(run.stages[0].progressCount, 0)
  assert.match(await h.tool('continuous_run', { action: 'stage_pass', evidence: 'failed view' }, 'driver'), /cannot pass before verified work progress/i)

  // Successful imageView (without explicit status field, matching Codex schema) increments progress and enables stage_pass.
  codex.onNotice('item/started', { threadId: 'th-w53-08-img', turnId: 't1', item: { id: 'img-ok', type: 'imageView', path: '/tmp/diagram.png' } })
  codex.onNotice('item/completed', { threadId: 'th-w53-08-img', turnId: 't1', item: { id: 'img-ok', type: 'imageView', path: '/tmp/diagram.png' } })
  assert.equal(run.stages[0].progressCount, 1)
  assert.match(await h.tool('continuous_run', { action: 'stage_pass', evidence: 'Inspected diagram.png' }, 'driver'), /Stage S1 passed/)

  // snake_case image_view with status: completed also counts in S2.
  codex.onNotice('item/started', { threadId: 'th-w53-08-img', turnId: 't1', item: { id: 'img-ok-2', type: 'image_view', path: '/tmp/photo.png' } })
  codex.onNotice('item/completed', { threadId: 'th-w53-08-img', turnId: 't1', item: { id: 'img-ok-2', type: 'image_view', path: '/tmp/photo.png', status: 'completed' } })
  assert.equal(run.stages[1].progressCount, 1)
  assert.match(await h.tool('continuous_run', { action: 'stage_pass', evidence: 'Inspected photo.png' }, 'driver'), /Every stage passed/)
})

test('26. W53-07: ACP placeholder MCP: tool started in S1 and identified/completed in S2 credits S1 only', async (t) => {
  const h = await startHost(t)
  await h.tool('continuous_run', {
    action: 'start',
    title: 'ACP placeholder stage capture',
    objective: 'Capture stage on first placeholder tool_call',
    acceptance: 'Done',
    stages: [
      { id: 'S1', title: 'Stage 1', acceptance: 'Done' },
      { id: 'S2', title: 'Stage 2', acceptance: 'Done' },
    ],
  }, 'driver')
  const run = h.rt.botOf('driver').continuous
  const acp = new AcpEngine('local-cursor-cli', { name: 'Cursor' }, { findExecutable: () => undefined })
  const session = acp.sessionFor('driver')
  session.acpSessionId = 'acp-w53-07'
  session.push = event => (event.type === 'tool-complete'
    ? h.rt.noteLocalAgentToolComplete('driver', event)
    : h.rt.noteLocalAgentEvent('driver', event))

  h.emit('driver', 'turn/start', { turn: 1 })
  // Start anonymous placeholder MCP: tool in S1 (both non-team and team placeholders).
  acp.onNotice('session/update', {
    sessionId: 'acp-w53-07',
    update: { sessionUpdate: 'tool_call', toolCallId: 'mcp-s1-ext', title: 'MCP: tool', kind: 'other', status: 'pending', rawInput: {} },
  })
  acp.onNotice('session/update', {
    sessionId: 'acp-w53-07',
    update: { sessionUpdate: 'tool_call', toolCallId: 'mcp-s1-team', title: 'MCP: tool', kind: 'other', status: 'pending', rawInput: {} },
  })
  assert.deepEqual(run.stages.map(s => s.progressCount), [0, 0])

  // Complete one real S1 tool and advance to S2 while both placeholders are still pending.
  h.emit('driver', 'tool/call', { callId: 's1-bash', name: 'bash', arguments: '{"command":"pwd"}' })
  h.emit('driver', 'tool/result', { callId: 's1-bash', name: 'bash', isError: false })
  assert.match(await h.tool('continuous_run', { action: 'stage_pass', evidence: 'S1 bash ran' }, 'driver'), /Stage S1 passed/)
  assert.equal(run.current, 1)

  // Identify and complete both calls during S2.
  acp.onNotice('session/update', {
    sessionId: 'acp-w53-07',
    update: { sessionUpdate: 'tool_call_update', toolCallId: 'mcp-s1-team', title: 'dsbot: list_bots', rawInput: { providerIdentifier: 'dsbot', toolName: 'list_bots' } },
  })
  acp.onNotice('session/update', {
    sessionId: 'acp-w53-07',
    update: { sessionUpdate: 'tool_call_update', toolCallId: 'mcp-s1-team', status: 'completed' },
  })
  acp.onNotice('session/update', {
    sessionId: 'acp-w53-07',
    update: { sessionUpdate: 'tool_call_update', toolCallId: 'mcp-s1-ext', title: 'github: list_issues', rawInput: { providerIdentifier: 'github', toolName: 'list_issues' } },
  })
  acp.onNotice('session/update', {
    sessionId: 'acp-w53-07',
    update: { sessionUpdate: 'tool_call_update', toolCallId: 'mcp-s1-ext', status: 'completed' },
  })
  assert.deepEqual(run.stages.map(s => s.progressCount), [2, 0], 'S1 placeholder must credit S1 only, and team call must not credit')
  assert.match(await h.tool('continuous_run', { action: 'stage_pass', evidence: 'no S2 work' }, 'driver'), /cannot pass before verified work progress/i)
})

test('27. W60-01: failed or stopped subagent-settled notice does not reset recoveryAttempts', async (t) => {
  const h = await startHost(t)
  await h.tool('continuous_run', {
    action: 'start',
    title: 'Failed subagent settlement guard',
    objective: 'Enforce maxRecoveryAttempts on subagent failure notice',
    acceptance: 'Done',
    stall_timeout_ms: 60_000,
    max_recovery_attempts: 1,
    stages: [{ id: 'S1', title: 'Delegate', acceptance: 'Done' }],
  }, 'driver')
  const run = h.rt.botOf('driver').continuous
  run.lastProgressAt = Date.now() - 120_000

  assert.deepEqual(await h.rt.continuousReconcileTick('driver'), { action: 'nudged', attempt: 1 })
  assert.equal(run.recoveryAttempts, 1)

  // Failed subagent settlement notice must pass worked:false and preserve recoveryAttempts=1.
  h.emit('driver', 'turn/start', { turn: 1 })
  h.emit('driver', 'user/message', {
    source: { kind: 'subagent-settled', form: 'notice', senderSessionId: 'sub-fail-1', summary: 'Background subagent sub-fail-1 failed before it finished.' },
    content: [{ type: 'text', text: 'Background subagent sub-fail-1 failed before it finished.' }],
  })
  h.emit('driver', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(run.recoveryAttempts, 1, 'failed subagent-settled notice must not reset recoveryAttempts')
  assert.equal(run.stages[0].progressCount, 0)

  // Next overdue tick must gate instead of nudging again at attempt 1.
  run.lastProgressAt = Date.now() - 120_000
  assert.deepEqual(await h.rt.continuousReconcileTick('driver'), { action: 'gated_stalled' })
  assert.equal(run.status, 'waiting_gate')
  assert.equal(run.pendingGate.kind, 'stalled')
})

test('28. W53-02: stop/replacement during deliver awaits aborts before enqueue and reconciles cancelled ledger record', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-continuous-w53-02-deliver-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(seedState()))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))

  const h = await startHost(t, { home })
  await h.tool('continuous_run', {
    action: 'start',
    title: 'Run A',
    objective: 'Hold during deliver await',
    acceptance: 'Done',
    max_total_turns: 1,
    stages: [{ id: 'S1', title: 'Stage A', acceptance: 'Done' }],
  }, 'driver')

  const origEnsure = h.rt.ensureCapabilities
  let enteredCap
  const capEntered = new Promise(resolve => { enteredCap = resolve })
  let releaseCap
  const capGate = new Promise(resolve => { releaseCap = resolve })
  let holdCapOnce = true
  h.rt.ensureCapabilities = async (sid) => {
    if (holdCapOnce && sid === 'planner') {
      holdCapOnce = false
      enteredCap()
      await capGate
    }
    return await origEnsure(sid)
  }

  const delegA = h.tool('delegate_work', { to: 'Planner', goal: 'Run A deliver-held task', task_category: 'coordination' }, 'driver')
  await capEntered

  // Stop Run A, start Run B, and spend Run B\'s turn while Run A\'s deliver() is mid-await.
  await h.tool('continuous_run', { action: 'stop', reason: 'replaced during deliver' }, 'driver')
  await h.tool('continuous_run', {
    action: 'start',
    title: 'Run B',
    objective: 'Replacement B',
    acceptance: 'Done',
    max_total_turns: 1,
    stages: [{ id: 'S1', title: 'Stage B', acceptance: 'Done' }],
  }, 'driver')
  await h.tool('delegate_work', { to: 'Planner', goal: 'Run B task', task_category: 'coordination' }, 'driver')
  assert.equal(h.agentOf('planner').calls.length, 1)

  releaseCap()
  await assert.rejects(delegA, /superseded|no longer active|stale/i)
  h.rt.ensureCapabilities = origEnsure

  assert.equal(h.agentOf('planner').calls.length, 1, 'cancelled Run A deliver must not wake Planner')
  const runA = h.rt.botOf('driver').pastContinuous.at(-1)
  const runB = h.rt.botOf('driver').continuous
  assert.equal(runA.pendingDispatches, undefined)
  assert.equal(runA.totalTurns, 0)
  assert.equal(runB.totalTurns, 1)
  assert.equal(runB.openWorks.length, 1)
  assert.equal(Object.keys(h.rt.state.works ?? {}).length, 1)

  const ledgerLines = readFileSync(join(home, 'ledger', 'pair-driver-planner.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map(line => JSON.parse(line))
  const cancelledEntries = ledgerLines.filter(entry => entry.event === 'cancelled')
  assert.equal(cancelledEntries.length, 1)
  assert.equal(h.rt.hasExchangeRecord(cancelledEntries[0].id, 'driver', 'planner'), false)

  await h.rt.save()
  await h.ctx.dispose()
  const h2 = await startHost(t, { home })
  await h2.rt.adoptLiveWork?.()
  assert.equal(h2.rt.hasExchangeRecord(cancelledEntries[0].id, 'driver', 'planner'), false)
  assert.equal(h2.rt.botOf('driver').continuous.totalTurns, 1)
  await h2.ctx.dispose()
})

test('29. W53-03: plain-text gate approval rejects mismatched named actions/targets against pendingGate.kind', async (t) => {
  const h = await startHost(t)
  await h.tool('continuous_run', {
    action: 'start',
    title: 'Kind-scoped gate approvals',
    objective: 'Reject cross-kind plain-text approvals',
    acceptance: 'Done',
    stages: [{ id: 'S1', title: 'Gate checks', acceptance: 'Done' }],
  }, 'driver')
  const run = h.rt.botOf('driver').continuous

  // On a merge gate, mismatched named actions/targets must fail (even after a generic approval).
  await h.tool('continuous_run', { action: 'gate', kind: 'merge', reason: 'Approve merge?' }, 'driver')
  const mismatchedForMerge = [
    'Approve push',
    'Approve push gate',
    'Yes, push it',
    'Ship it',
    'Approve release',
    'Approve deploy',
    'Scope approved',
    'Approve plan',
    'Approve budget',
    '批准推送',
    '批准发布',
    '批准部署',
    '批准发布闸门',
  ]
  for (const text of mismatchedForMerge) {
    h.emit('driver', 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text }] })
    assert.equal(run.gateApproval, undefined, `merge gate must reject mismatched approval: ${text}`)
    assert.match(await h.tool('continuous_run', { action: 'approve_gate', note: 'attempt' }, 'driver'), /Cannot self-approve gate/)
  }
  h.emit('driver', 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'Approve merge' }] })
  assert.match(await h.tool('continuous_run', { action: 'approve_gate', note: 'matched merge' }, 'driver'), /Gate \(merge\) approved/)

  // On a push gate, merge/ship approvals must fail while push succeeds.
  await h.tool('continuous_run', { action: 'gate', kind: 'push', reason: 'Approve push?' }, 'driver')
  for (const text of ['Approve merge', 'Ship it', '批准合并']) {
    h.emit('driver', 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text }] })
    assert.equal(run.gateApproval, undefined, `push gate must reject: ${text}`)
  }
  h.emit('driver', 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'Approve push' }] })
  assert.match(await h.tool('continuous_run', { action: 'approve_gate', note: 'matched push' }, 'driver'), /Gate \(push\) approved/)

  // On a release gate, "Ship it" succeeds while deploy/merge fail.
  await h.tool('continuous_run', { action: 'gate', kind: 'release', reason: 'Approve release?' }, 'driver')
  for (const text of ['Approve merge', 'Approve deploy']) {
    h.emit('driver', 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text }] })
    assert.equal(run.gateApproval, undefined, `release gate must reject: ${text}`)
  }
  h.emit('driver', 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'Ship it' }] })
  assert.match(await h.tool('continuous_run', { action: 'approve_gate', note: 'ship it' }, 'driver'), /Gate \(release\) approved/)
})

test('30. W53-11: installed shared reply matcher normalizes #W42 vs W42 while preserving exchangeId precedence', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-continuous-w53-11-unread-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const staleTs = Date.now() - 600_000
  writeFileSync(join(home, 'state.json'), JSON.stringify(seedState()))

  // Persist both the unread 'W42' reply and the '#W42' working openWork before host restart.
  const h1 = await startHost(t, { home })
  h1.rt.restoreDelivery('driver', {
    fromId: 'planner',
    fromName: 'Planner',
    toId: 'driver',
    role: 'reply',
    workRef: 'W42',
    exchangeId: 'legacy-w42-reply',
    text: 'W42 reply payload',
  })
  h1.rt.state.works = {}
  h1.rt.botOf('driver').continuous = {
    id: 'run_unread_w42',
    title: 'Ref normalization',
    objective: 'Flush #W42 queued under W42',
    acceptance: 'Done',
    status: 'active',
    gates: [...DEFAULT_GATES],
    notify: 'gates_and_milestones',
    stages: [{ id: 'S1', title: 'S1', acceptance: 'OK', status: 'active', reworks: 0, progressCount: 0, evidence: null, passedAt: null, workRefs: ['#W42'] }],
    current: 0,
    totalTurns: 1,
    maxTotalTurns: 10,
    maxReworksPerStage: 2,
    stallTimeoutMs: 60_000,
    maxRecoveryAttempts: 1,
    recoveryAttempts: 0,
    lastProgressAt: staleTs,
    lastNudgeAt: null,
    pendingGate: null,
    openWorks: [{ ref: '#W42', toBotId: 'planner', stageId: 'S1', status: 'working', updatedAt: staleTs }],
    updatedAt: staleTs,
  }
  await h1.rt.save()
  await h1.ctx.dispose()

  const h = await startHost(t, { home })
  const run = h.rt.botOf('driver').continuous
  assert.equal(run.openWorks[0].status, 'closed_unread')
  assert.equal(h.rt.findContinuousQueuedReply(h.rt.unreadOf('driver'), '#W42')?.exchangeId, 'legacy-w42-reply')
  const tick = await h.rt.continuousReconcileTick('driver')
  assert.deepEqual(tick, { action: 'flushed_unread', refs: ['#W42'] })
  assert.equal(run.openWorks[0].status, 'delivered')
  assert.equal(run.stages[0].progressCount, 1)
  assert.equal(h.agentOf('driver').calls.some(msg => msg.source?.workRef === 'W42'), true)

  // Preserve exact exchangeId precedence even when normalized workRef matches another reply.
  h.rt.restoreDelivery('driver', {
    fromId: 'planner',
    fromName: 'Planner',
    toId: 'driver',
    role: 'reply',
    workRef: 'W99',
    replyTo: 'ex-other-99',
    exchangeId: 'reply:ex-other-99',
    text: 'Wrong exchange',
  })
  h.rt.restoreDelivery('driver', {
    fromId: 'planner',
    fromName: 'Planner',
    toId: 'driver',
    role: 'reply',
    workRef: 'W99',
    replyTo: 'ex-target-99',
    exchangeId: 'reply:ex-target-99',
    text: 'Target exchange',
  })
  assert.equal(h.rt.findContinuousQueuedReply(h.rt.unreadOf('driver'), '#W99', 'ex-target-99')?.exchangeId, 'reply:ex-target-99')
  assert.equal(h.rt.findContinuousQueuedReply(h.rt.unreadOf('driver'), '#W99', 'ex-missing-99'), undefined)
  await h.ctx.dispose()
})

test('31. W53-08: Codex plan item stays visible in activity without extending overdue stall deadline', async (t) => {
  const h = await startHost(t)
  await h.tool('continuous_run', {
    action: 'start',
    title: 'Codex plan stall deadline',
    objective: 'Plan item must not extend overdue deadline',
    acceptance: 'Done',
    stall_timeout_ms: 60_000,
    max_recovery_attempts: 1,
    stages: [{ id: 'S1', title: 'Work', acceptance: 'Done' }],
  }, 'driver')
  const run = h.rt.botOf('driver').continuous
  const overdueTs = Date.now() - 120_000
  run.lastProgressAt = overdueTs

  const codex = new CodexEngine('local-codex-cli', { name: 'Codex' }, { findExecutable: () => undefined })
  const thread = codex.threadFor('driver')
  thread.threadId = 'th-w53-08-plan-stall'
  thread.push = event => (event.type === 'tool-complete'
    ? h.rt.noteLocalAgentToolComplete('driver', event)
    : h.rt.noteLocalAgentEvent('driver', event))
  h.emit('driver', 'turn/start', { turn: 1 })

  codex.onNotice('item/started', {
    threadId: 'th-w53-08-plan-stall',
    turnId: 't1',
    item: { id: 'plan-start-1', type: 'plan', text: 'Planning next edits' },
  })
  assert.equal(h.rt.liveOf('driver').localDoing?.note, 'plan', 'plan activity must remain visible in liveDoing')
  assert.equal(h.rt.liveOf('driver').workToolCount ?? 0, 0)
  assert.equal(run.lastProgressAt, overdueTs, 'plan item must not extend overdue stall deadline')
  assert.equal(run.stages[0].progressCount, 0)
  assert.deepEqual(await h.rt.continuousReconcileTick('driver'), { action: 'nudged', attempt: 1 })

  // A recognized work-tool start still extends the deadline.
  codex.onNotice('item/started', {
    threadId: 'th-w53-08-plan-stall',
    turnId: 't1',
    item: { id: 'cmd-start-1', type: 'commandExecution', command: 'ls' },
  })
  assert.ok(run.lastProgressAt > overdueTs, 'recognized work-tool start must extend stall deadline')
  assert.equal(h.rt.liveOf('driver').workToolCount, 1)
  assert.deepEqual(await h.rt.continuousReconcileTick('driver'), { action: 'noop', reason: 'within-window' })
})

test('32. W53-02: startup replay rejects stopped, replaced, and paused runs while preserving active double-restart replay', async (t) => {
  // Case A: Run A queues a delegation to Planner, Run A is stopped and replaced by Run B,
  // then host restarts with empty Planner history -> startup replay must NOT wake Planner.
  const homeA = mkdtempSync(join(tmpdir(), 'ds-bot-continuous-w5302-replay-a-'))
  writeFileSync(join(homeA, 'state.json'), JSON.stringify(seedState()))
  t.after(() => rmSync(homeA, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))

  const h1 = await startHost(t, { home: homeA })
  await h1.tool('continuous_run', {
    action: 'start',
    title: 'Run A',
    objective: 'Queue delegation before stop and restart',
    acceptance: 'Done',
    max_total_turns: 2,
    stages: [{ id: 'S1', title: 'Stage A', acceptance: 'Done' }],
  }, 'driver')
  const runAId = h1.rt.botOf('driver').continuous.id

  // Hold deliver at ensureCapabilities so the delivery is persisted in coordination.sqlite
  // with continuousRunId/continuousReservationId/continuousStageId before Planner wakes.
  const origEnsure = h1.rt.ensureCapabilities
  let enteredCap
  const capEntered = new Promise(resolve => { enteredCap = resolve })
  let releaseCap
  const capGate = new Promise(resolve => { releaseCap = resolve })
  let holdOnce = true
  h1.rt.ensureCapabilities = async (sid) => {
    if (holdOnce && sid === 'planner') {
      holdOnce = false
      enteredCap()
      await capGate
    }
    return await origEnsure(sid)
  }
  const pendingDeleg = h1.tool('delegate_work', { to: 'Planner', goal: 'Run A queued work', task_category: 'coordination' }, 'driver')
  await capEntered
  const queuedBeforeStop = h1.rt.unreadOf('planner')
  assert.equal(queuedBeforeStop.length, 1)
  assert.equal(queuedBeforeStop[0].continuousRunId, runAId)
  assert.ok(typeof queuedBeforeStop[0].continuousReservationId === 'string' && queuedBeforeStop[0].continuousReservationId !== '')
  assert.equal(queuedBeforeStop[0].continuousStageId, 'S1')
  const savedArgs = structuredClone(queuedBeforeStop[0])

  // Stop Run A, start replacement Run B, and simulate crash/restart while savedArgs sits in coordination.sqlite.
  await h1.tool('continuous_run', { action: 'stop', reason: 'replaced by Run B' }, 'driver')
  await h1.tool('continuous_run', {
    action: 'start',
    title: 'Run B',
    objective: 'Replacement run',
    acceptance: 'Done',
    max_total_turns: 2,
    stages: [{ id: 'S1', title: 'Stage B', acceptance: 'Done' }],
  }, 'driver')
  releaseCap()
  await assert.rejects(pendingDeleg, /superseded|no longer active|stale/i)
  // Re-insert the pre-crash queued delivery (modeling a crash right after Run B started before cleanup).
  h1.rt.restoreDelivery('planner', savedArgs)
  await h1.rt.save()
  await h1.ctx.dispose()

  const h2 = await startHost(t, { home: homeA, captureResume: true, sessionEvents: () => [] })
  assert.equal(typeof h2.resumeFn, 'function', 'resumeAll must be scheduled for queued delivery')
  await h2.resumeFn()
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(h2.agentOf('planner').calls.length, 0, 'startup replay for stopped/replaced Run A must not wake Planner')
  assert.equal(h2.rt.unreadOf('planner').length, 0, 'stale queued delivery must be dropped')
  assert.equal(h2.rt.botOf('driver').continuous.totalTurns, 0, 'Run B must not be charged for Run A replay')
  assert.equal(h2.rt.botOf('driver').pastContinuous.at(-1).totalTurns, 0, 'stopped Run A must not charge unplayed delivery')
  await h2.ctx.dispose()

  // Case B: Paused run with an unplayed queued delivery must neither charge totalTurns nor wake Planner on restart.
  const homeB = mkdtempSync(join(tmpdir(), 'ds-bot-continuous-w5302-replay-b-'))
  writeFileSync(join(homeB, 'state.json'), JSON.stringify(seedState()))
  t.after(() => rmSync(homeB, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))

  const hb1 = await startHost(t, { home: homeB })
  await hb1.tool('continuous_run', {
    action: 'start',
    title: 'Paused replay guard',
    objective: 'Paused run must drop unplayed replay',
    acceptance: 'Done',
    max_total_turns: 2,
    stages: [{ id: 'S1', title: 'Stage 1', acceptance: 'Done' }],
  }, 'driver')
  const pausedRun = hb1.rt.botOf('driver').continuous
  const pausedRes = await hb1.rt.continuousBeforeDispatch('driver', { toBotId: 'planner' })
  await hb1.rt.continuousBindDispatch('driver', { reservationId: pausedRes.reservationId, runId: pausedRun.id, exchangeId: 'ex-paused-1', ref: 'W1', toBotId: 'planner' })
  hb1.rt.openWork('ex-paused-1', { from: 'driver', to: 'planner', goal: 'Paused work' })
  hb1.rt.restoreDelivery('planner', {
    fromId: 'driver',
    fromName: 'Driver',
    toId: 'planner',
    role: 'request',
    exchangeId: 'ex-paused-1',
    workRef: 'W1',
    text: 'Should not replay while paused',
    continuousRunId: pausedRun.id,
    continuousReservationId: pausedRes.reservationId,
    continuousStageId: 'S1',
  })
  await hb1.tool('continuous_run', { action: 'pause', reason: 'paused before restart' }, 'driver')
  await hb1.rt.save()
  await hb1.ctx.dispose()

  const hb2 = await startHost(t, { home: homeB, captureResume: true, sessionEvents: () => [] })
  assert.equal(hb2.rt.botOf('driver').continuous.totalTurns, 0, 'reconcilePendingDispatches must not charge unplayed paused delivery')
  assert.equal(hb2.rt.botOf('driver').continuous.openWorks.length, 0)
  assert.equal(typeof hb2.resumeFn, 'function')
  await hb2.resumeFn()
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(hb2.agentOf('planner').calls.length, 0, 'paused run must not wake Planner on startup replay')
  assert.equal(hb2.rt.unreadOf('planner').length, 0)
  assert.equal(hb2.rt.state.works['ex-paused-1'], undefined)
  await hb2.ctx.dispose()

  // Case C: Active run with queued deliver_to:user survives DOUBLE restart before replay and charges totalTurns exactly once.
  const homeC = mkdtempSync(join(tmpdir(), 'ds-bot-continuous-w5302-replay-c-'))
  writeFileSync(join(homeC, 'state.json'), JSON.stringify(seedState()))
  t.after(() => rmSync(homeC, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))

  const hc1 = await startHost(t, { home: homeC })
  await hc1.tool('continuous_run', {
    action: 'start',
    title: 'Active double restart replay',
    objective: 'Replay queued deliver_to:user after two restarts without double counting',
    acceptance: 'Done',
    max_total_turns: 1,
    stages: [{ id: 'S1', title: 'Stage 1', acceptance: 'Done' }],
  }, 'driver')
  const activeRun = hc1.rt.botOf('driver').continuous
  const activeRes = await hc1.rt.continuousBeforeDispatch('driver', { toBotId: 'planner', toUser: true })
  await hc1.rt.continuousBindDispatch('driver', {
    reservationId: activeRes.reservationId,
    runId: activeRun.id,
    exchangeId: 'ex-active-user-1',
    toBotId: 'planner',
    toUser: true,
  })
  hc1.rt.restoreDelivery('planner', {
    fromId: 'driver',
    fromName: 'Driver',
    toId: 'planner',
    role: 'request',
    audience: 'user',
    category: 'coordination',
    exchangeId: 'ex-active-user-1',
    text: 'Answer the user after restart',
    continuousRunId: activeRun.id,
    continuousReservationId: activeRes.reservationId,
    continuousStageId: 'S1',
  })
  await hc1.rt.save()
  await hc1.ctx.dispose()

  // Restart #1: syncTimers keeps pendingDispatch reserved with totalTurns=0 before enqueue, then crashes before resumeFn runs.
  const hc2 = await startHost(t, { home: homeC, captureResume: true, sessionEvents: () => [] })
  assert.equal(hc2.rt.botOf('driver').continuous.totalTurns, 0)
  assert.equal(hc2.rt.botOf('driver').continuous.pendingDispatches?.length, 1)
  await hc2.rt.save()
  await hc2.ctx.dispose()

  // Restart #2: pendingDispatch authorizes replay, wakes Planner once, charges totalTurns=1, and retains userDispatches until consumed.
  const hc3 = await startHost(t, { home: homeC, captureResume: true, sessionEvents: () => [] })
  assert.equal(typeof hc3.resumeFn, 'function')
  await hc3.resumeFn()
  await hc3.waitUntil(() => hc3.agentOf('planner').calls.length >= 1 && hc3.rt.botOf('driver').continuous.pendingDispatches === undefined)
  assert.equal(hc3.agentOf('planner').calls.length, 1, 'active deliver_to:user replay must still wake Planner after double restart')
  assert.equal(hc3.rt.botOf('driver').continuous.totalTurns, 1, 'replay must not double-count totalTurns')
  assert.equal(hc3.rt.botOf('driver').continuous.pendingDispatches, undefined)
  assert.equal(hc3.rt.botOf('driver').continuous.userDispatches?.length, 1)
  await hc3.ctx.dispose()
})

test('33. W60-01: subagent ownership persists across Run A->Run B replacement, stage advance, restart/adoptLiveWork, and applies at most once', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-continuous-w6001-subagent-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(seedState()))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))

  const makeSubAgent = id => ({
    id,
    status: 'running',
    session: { id, header: { origin: 'subagent', parentSession: 'driver' } },
  })
  const emitSub = (ctx, event, info) => {
    for (const fn of ctx.listeners.get(event) ?? []) fn.call({ session: { id: 'driver' } }, info)
  }

  // Start Run A and launch child sub-a under Run A / S1.
  const h1 = await startHost(t, { home, liveAgents: [makeSubAgent('sub-a')] })
  await h1.tool('continuous_run', {
    action: 'start',
    title: 'Run A',
    objective: 'Spawn subagent under Run A',
    acceptance: 'Done',
    stall_timeout_ms: 60_000,
    max_recovery_attempts: 1,
    stages: [{ id: 'S1', title: 'Stage A1', acceptance: 'Done' }],
  }, 'driver')
  emitSub(h1.ctx, 'subagent/start', { id: 'sub-a', runId: 'r-a1' })
  await h1.rt.save()

  // Stop Run A and start replacement Run B with max_recovery_attempts=1.
  await h1.tool('continuous_run', { action: 'stop', reason: 'switch to B' }, 'driver')
  await h1.tool('continuous_run', {
    action: 'start',
    title: 'Run B',
    objective: 'Replacement run must ignore Run A subagent settlement',
    acceptance: 'Done',
    stall_timeout_ms: 60_000,
    max_recovery_attempts: 1,
    stages: [
      { id: 'S1', title: 'Stage B1', acceptance: 'Done' },
      { id: 'S2', title: 'Stage B2', acceptance: 'Done' },
    ],
  }, 'driver')
  await h1.rt.save()
  await h1.ctx.dispose()

  // Reload host with sub-a (from Run A) and an untracked child still running, then call adoptLiveWork.
  const h2Agents = [makeSubAgent('sub-a'), makeSubAgent('sub-untracked')]
  const h2 = await startHost(t, { home, liveAgents: h2Agents })
  await h2.rt.adoptLiveWork()
  const runB = h2.rt.botOf('driver').continuous
  runB.lastProgressAt = Date.now() - 120_000
  assert.deepEqual(await h2.rt.continuousReconcileTick('driver'), { action: 'nudged', attempt: 1 })
  assert.equal(runB.recoveryAttempts, 1)

  // Successful settlement from Run A's child (and untracked adopted child) must NOT reset Run B's recoveryAttempts.
  emitSub(h2.ctx, 'subagent/end', { id: 'sub-a', runId: 'r-a1', stopReason: 'completed' })
  h2.emit('driver', 'user/message', {
    source: { kind: 'subagent-settled', form: 'notice', senderSessionId: 'sub-a', runId: 'r-a1' },
    content: [{ type: 'text', text: 'Subagent sub-a finished.' }],
  })
  emitSub(h2.ctx, 'subagent/end', { id: 'sub-untracked', stopReason: 'completed' })
  h2.emit('driver', 'user/message', {
    source: { kind: 'subagent-settled', form: 'notice', senderSessionId: 'sub-untracked' },
    content: [{ type: 'text', text: 'Subagent sub-untracked finished.' }],
  })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(runB.recoveryAttempts, 1, 'Run A and untracked adopted subagents must not reset Run B recoveryAttempts')

  // Next overdue tick must gate_stalled instead of nudging at attempt 1 again.
  runB.lastProgressAt = Date.now() - 120_000
  assert.deepEqual(await h2.rt.continuousReconcileTick('driver'), { action: 'gated_stalled' })
  assert.equal(runB.status, 'waiting_gate')

  // Approve gate to resume Run B on S1, spawn a Run B / S1 subagent, then restart while Run B / S1 is still active.
  await h2.rt.approveContinuousGate('driver', { gateId: runB.pendingGate.id, approved: true, note: 'resume B' })
  h2Agents.push(makeSubAgent('sub-b'), makeSubAgent('sub-b-late'))
  emitSub(h2.ctx, 'subagent/start', { id: 'sub-b', runId: 'r-b1' })
  emitSub(h2.ctx, 'subagent/start', { id: 'sub-b-late', runId: 'r-b-late' })
  assert.equal(h2.rt.continuousLookupSubagent('driver', { childId: 'sub-b', subagentRunId: 'r-b1' })?.runId, runB.id)
  await h2.rt.save()
  await h2.ctx.dispose()

  const h3 = await startHost(t, { home, liveAgents: [makeSubAgent('sub-b'), makeSubAgent('sub-b-late')] })
  const runB3 = h3.rt.botOf('driver').continuous
  runB3.lastProgressAt = Date.now() - 120_000
  assert.deepEqual(await h3.rt.continuousReconcileTick('driver'), { action: 'nudged', attempt: 1 })
  assert.equal(runB3.recoveryAttempts, 1)

  // First settlement of Run B's persisted S1 child resets recoveryAttempts from 1 -> 0 ONCE.
  emitSub(h3.ctx, 'subagent/end', { id: 'sub-b', runId: 'r-b1', stopReason: 'completed' })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(runB3.recoveryAttempts, 0, 'persisted same-run same-stage subagent settlement resets recoveryAttempts once')

  // Burn recovery attempt again; duplicate subagent-settled notice for the same r-b1 must NOT reset a second time.
  runB3.lastProgressAt = Date.now() - 120_000
  assert.deepEqual(await h3.rt.continuousReconcileTick('driver'), { action: 'nudged', attempt: 1 })
  h3.emit('driver', 'user/message', {
    source: { kind: 'subagent-settled', form: 'notice', senderSessionId: 'sub-b', runId: 'r-b1' },
    content: [{ type: 'text', text: 'Duplicate notice for r-b1' }],
  })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(runB3.recoveryAttempts, 1, 'duplicate settlement for the same subagent run must not apply twice')

  // Advance Run B from S1 -> S2; late settlement of sub-b-late (started in S1) must NOT reset S2 recoveryAttempts.
  h3.emit('driver', 'turn/start', { turn: 2 })
  h3.emit('driver', 'tool/call', { callId: 'c-s1', name: 'read', arguments: '{}' })
  h3.emit('driver', 'tool/result', { callId: 'c-s1', name: 'read', isError: false })
  h3.emit('driver', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  assert.match(await h3.tool('continuous_run', { action: 'stage_pass', evidence: 'S1 read complete' }, 'driver'), /Stage S1 passed/)
  runB3.lastProgressAt = Date.now() - 120_000
  assert.deepEqual(await h3.rt.continuousReconcileTick('driver'), { action: 'nudged', attempt: 1 })
  assert.equal(runB3.recoveryAttempts, 1)
  // Start a new run r-b2 on the SAME childId sub-b in S2, then deliver a stale notice for r-b1 -> must not hijack r-b2 or reset S2.
  emitSub(h3.ctx, 'subagent/start', { id: 'sub-b', runId: 'r-b2' })
  h3.emit('driver', 'user/message', {
    source: { kind: 'subagent-settled', form: 'notice', senderSessionId: 'sub-b', runId: 'r-b1' },
    content: [{ type: 'text', text: 'Late r-b1 notice while r-b2 is active' }],
  })
  emitSub(h3.ctx, 'subagent/end', { id: 'sub-b-late', runId: 'r-b-late', stopReason: 'completed' })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(runB3.recoveryAttempts, 1, 'S1 subagent settling during S2 must not reset S2 recoveryAttempts')
  assert.equal(h3.rt.hasSubagents('driver'), true, 'late r-b1 notice must not clear active r-b2 on same childId')
  await h3.ctx.dispose()
})

test('34. W64-01: confirmed deliver_to:user wake retains turn accounting if run completes during held session flush', async (t) => {
  const h = await startHost(t)
  await h.tool('continuous_run', {
    action: 'start',
    title: 'Complete during user-delegation flush',
    objective: 'Account confirmed deliver_to:user wake on completed run',
    acceptance: 'Done',
    max_total_turns: 2,
    stages: [{ id: 'S1', title: 'Final stage', acceptance: 'Done' }],
  }, 'driver')
  const run = h.rt.botOf('driver').continuous

  let enteredFlush
  const flushEntered = new Promise(resolve => { enteredFlush = resolve })
  let releaseFlush
  const flushGate = new Promise(resolve => { releaseFlush = resolve })
  let holdFlushOnce = true
  const origFlush = h.ctx.sessions.flush
  h.ctx.sessions.flush = async (session) => {
    if (holdFlushOnce && session?.id === 'planner') {
      holdFlushOnce = false
      enteredFlush()
      await flushGate
    }
    return await origFlush(session)
  }

  const deleg = h.tool('delegate_work', {
    to: 'Planner',
    goal: 'Present final note directly to user',
    deliver_to: 'user',
    task_category: 'coordination',
  }, 'driver')
  await flushEntered
  assert.equal(h.agentOf('planner').calls.length, 1, 'Planner already woke before flush resolved')

  // Complete an independent read, pass the final stage, and complete the run while flush is still held.
  h.emit('driver', 'turn/start', { turn: 1 })
  h.emit('driver', 'tool/call', { callId: 'c-read', name: 'read', arguments: '{}' })
  h.emit('driver', 'tool/result', { callId: 'c-read', name: 'read', isError: false })
  h.emit('driver', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.match(await h.tool('continuous_run', { action: 'stage_pass', evidence: 'Verified read' }, 'driver'), /Every stage passed/)
  assert.match(await h.tool('continuous_run', { action: 'complete', evidence: 'Verified', summary: 'All done' }, 'driver'), /Complete\./)
  assert.equal(run.status, 'complete')

  releaseFlush()
  const out = await deleg
  assert.match(out, /Delegated to Planner/)
  assert.equal(run.totalTurns, 1, 'completed run must still record confirmed deliver_to:user wake')
  assert.equal(run.pendingDispatches, undefined)
  assert.equal(run.events.some(ev => ev.kind === 'dispatch' && ev.toUser === true && ev.totalTurns === 1), true)
})

test('35. W53-11: exact exchangeId takes precedence over earlier child matching normalized workRef', async () => {
  const bot = {
    id: 'driver',
    continuous: {
      id: 'run_match_order',
      title: 'Exact exchangeId precedence',
      objective: 'Match exact exchangeId before normalized ref',
      acceptance: 'Done',
      status: 'active',
      gates: [...DEFAULT_GATES],
      notify: 'gates_and_milestones',
      stages: [
        { id: 'S1', title: 'Old stage', acceptance: 'Done', status: 'passed', reworks: 0, progressCount: 0, evidence: 'ok', passedAt: 1, workRefs: ['#W7'] },
        { id: 'S2', title: 'New stage', acceptance: 'Done', status: 'active', reworks: 0, progressCount: 0, evidence: null, passedAt: null, workRefs: ['W7'] },
      ],
      current: 1,
      totalTurns: 2,
      maxTotalTurns: 10,
      maxReworksPerStage: 2,
      stallTimeoutMs: 60_000,
      maxRecoveryAttempts: 1,
      recoveryAttempts: 0,
      lastProgressAt: 1,
      lastNudgeAt: null,
      pendingGate: null,
      openWorks: [
        { ref: '#W7', exchangeId: 'ex-old-7', toBotId: 'planner', stageId: 'S1', status: 'working', updatedAt: 1 },
        { ref: 'W7', exchangeId: 'ex-new-7', toBotId: 'planner', stageId: 'S2', status: 'working', updatedAt: 2 },
      ],
      updatedAt: 2,
    },
  }

  // Unmatched exchangeId with matching ref must NOT fall back to ex-old-7.
  const miss = recordContinuousWorkCompleted(bot, 'ex-missing-7', { exchangeId: 'ex-missing-7', workRef: 'W7', toBotId: 'planner' }, 10)
  assert.equal(miss.ok, false)
  const missInferred = recordContinuousWorkCompleted(bot, 'ex-missing-7', { workRef: 'W7', toBotId: 'planner' }, 10)
  assert.equal(missInferred.ok, false)

  // Completing ex-new-7 must match the second child and credit S2, leaving ex-old-7 untouched.
  const hit = recordContinuousWorkCompleted(bot, 'W7', { exchangeId: 'ex-new-7', workRef: 'W7', toBotId: 'planner', unread: true }, 20)
  assert.equal(hit.ok, true)
  assert.equal(hit.work.exchangeId, 'ex-new-7')
  assert.equal(bot.continuous.openWorks[0].status, 'working')
  assert.equal(bot.continuous.openWorks[1].status, 'closed_unread')

  // Delivering ex-new-7 must mark only ex-new-7 delivered and credit S2 only.
  assert.equal(markContinuousWorkDelivered(bot, { exchangeId: 'ex-new-7', workRef: 'W7', toBotId: 'planner' }, 30), true)
  assert.equal(bot.continuous.openWorks[0].status, 'working')
  assert.equal(bot.continuous.openWorks[1].status, 'delivered')
  assert.deepEqual(bot.continuous.stages.map(s => s.progressCount), [0, 1])
})

test('36. W64-02: custom gate kinds matching Object.prototype keys do not throw and enforce kind-scoped approval', async (t) => {
  const h = await startHost(t)
  await h.tool('continuous_run', {
    action: 'start',
    title: 'Prototype-safe custom gates',
    objective: 'Accept custom gate kinds without prototype lookup bugs',
    acceptance: 'Done',
    stages: [{ id: 'S1', title: 'Check custom gates', acceptance: 'Done' }],
  }, 'driver')

  for (const kind of ['constructor', 'toString', '__proto__', 'valueOf', 'hasOwnProperty']) {
    assert.equal(isExplicitGateApprovalText('Approve merge', { id: 'gate_proto', kind }), false)
    assert.equal(isExplicitGateApprovalText('Ship it', { id: 'gate_proto', kind }), false)
    assert.equal(isExplicitGateApprovalText(`Approve ${kind}`, { id: 'gate_proto', kind }), true)

    const gated = await h.tool('continuous_run', { action: 'gate', kind, reason: `Approve custom ${kind} gate?` }, 'driver')
    assert.match(gated, new RegExp(`Waiting on gate \\(${kind}\\)`))
    // Even with an unrelated open ask_user question, continuousUserMessage must not throw.
    await h.tool('ask_user', { question: 'Unrelated?', options: [{ label: 'Yes' }, { label: 'No' }] }, 'driver')
    h.emit('driver', 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'Approve merge' }] })
    assert.equal(h.rt.botOf('driver').continuous.gateApproval, undefined)
    assert.match(await h.tool('continuous_run', { action: 'approve_gate', note: 'wrong kind' }, 'driver'), /Cannot self-approve gate/)

    h.emit('driver', 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: `Approve ${kind}` }] })
    assert.equal(h.rt.botOf('driver').continuous.gateApproval?.gateId, h.rt.botOf('driver').continuous.pendingGate.id)
    assert.match(await h.tool('continuous_run', { action: 'approve_gate', note: `approved ${kind}` }, 'driver'), new RegExp(`Gate \\(${kind}\\) approved`))
  }
})

test('37. W53-02: upgrade from legacy untagged queued delivery rejects stopped run and replays active run', async (t) => {
  // Case A: legacy untagged queued delivery from a stopped run must NOT wake Planner on upgrade.
  const homeStopped = mkdtempSync(join(tmpdir(), 'ds-bot-continuous-w5302-legacy-stop-'))
  writeFileSync(join(homeStopped, 'state.json'), JSON.stringify(seedState()))
  t.after(() => rmSync(homeStopped, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))

  const h1 = await startHost(t, { home: homeStopped })
  await h1.tool('continuous_run', {
    action: 'start',
    title: 'Legacy stopped run',
    objective: 'Reject legacy untagged replay after stop',
    acceptance: 'Done',
    max_total_turns: 1,
    stages: [{ id: 'S1', title: 'S1', acceptance: 'Done' }],
  }, 'driver')
  const stoppedRun = h1.rt.botOf('driver').continuous
  const resA = await h1.rt.continuousBeforeDispatch('driver', { toBotId: 'planner' })
  const openedA = h1.rt.openWork('ex-legacy-stopped-1', { from: 'driver', to: 'planner', goal: 'Legacy stopped work' })
  await h1.rt.continuousBindDispatch('driver', {
    reservationId: resA.reservationId,
    runId: stoppedRun.id,
    exchangeId: 'ex-legacy-stopped-1',
    ref: openedA.ref,
    toBotId: 'planner',
  })
  // Legacy 30489bf queued deliveries lacked continuousRunId / continuousReservationId.
  h1.rt.restoreDelivery('planner', {
    fromId: 'driver',
    fromName: 'Driver',
    toId: 'planner',
    role: 'request',
    category: 'coordination',
    exchangeId: 'ex-legacy-stopped-1',
    workRef: openedA.ref,
    text: 'Legacy stopped request',
  })
  await h1.tool('continuous_run', { action: 'stop', reason: 'stopped before enqueue on legacy build' }, 'driver')
  await h1.rt.save()
  await h1.ctx.dispose()

  const h2 = await startHost(t, { home: homeStopped, captureResume: true, sessionEvents: () => [] })
  assert.equal(typeof h2.resumeFn, 'function')
  await h2.resumeFn()
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(h2.agentOf('planner').calls.length, 0, 'legacy untagged request from stopped run must not wake Planner')
  assert.equal(h2.rt.botOf('driver').continuous.status, 'stopped')
  assert.equal(h2.rt.botOf('driver').continuous.totalTurns, 0)
  assert.equal(h2.rt.botOf('driver').continuous.pendingDispatches, undefined)
  assert.equal(h2.rt.unreadOf('planner').length, 0)
  await h2.ctx.dispose()

  // Case B: legacy untagged queued delivery from an active run still replays once and charges once.
  const homeActive = mkdtempSync(join(tmpdir(), 'ds-bot-continuous-w5302-legacy-active-'))
  writeFileSync(join(homeActive, 'state.json'), JSON.stringify(seedState()))
  t.after(() => rmSync(homeActive, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))

  const ha1 = await startHost(t, { home: homeActive })
  await ha1.tool('continuous_run', {
    action: 'start',
    title: 'Legacy active run',
    objective: 'Replay legacy untagged active delegation once',
    acceptance: 'Done',
    max_total_turns: 1,
    stages: [{ id: 'S1', title: 'S1', acceptance: 'Done' }],
  }, 'driver')
  const activeRun = ha1.rt.botOf('driver').continuous
  const resB = await ha1.rt.continuousBeforeDispatch('driver', { toBotId: 'planner' })
  const openedB = ha1.rt.openWork('ex-legacy-active-1', { from: 'driver', to: 'planner', goal: 'Legacy active work' })
  await ha1.rt.continuousBindDispatch('driver', {
    reservationId: resB.reservationId,
    runId: activeRun.id,
    exchangeId: 'ex-legacy-active-1',
    ref: openedB.ref,
    toBotId: 'planner',
  })
  ha1.rt.restoreDelivery('planner', {
    fromId: 'driver',
    fromName: 'Driver',
    toId: 'planner',
    role: 'request',
    category: 'coordination',
    exchangeId: 'ex-legacy-active-1',
    workRef: openedB.ref,
    text: 'Legacy active request',
  })
  await ha1.rt.save()
  await ha1.ctx.dispose()

  const ha2 = await startHost(t, { home: homeActive, captureResume: true, sessionEvents: () => [] })
  assert.equal(ha2.rt.botOf('driver').continuous.totalTurns, 0)
  await ha2.resumeFn()
  await ha2.waitUntil(() => ha2.agentOf('planner').calls.length >= 1 && ha2.rt.botOf('driver').continuous.pendingDispatches === undefined)
  assert.equal(ha2.agentOf('planner').calls.length, 1, 'active legacy untagged request must replay once')
  assert.equal(ha2.rt.botOf('driver').continuous.totalTurns, 1)
  assert.equal(ha2.rt.botOf('driver').continuous.pendingDispatches, undefined)
  assert.equal(ha2.rt.botOf('driver').continuous.openWorks.length, 1)
  await ha2.ctx.dispose()
})

test('38. W64-01: restart distinguishes pre-enqueue ledger writes and queued pauses from confirmed wakes', async (t) => {
  // Case A: recipient wakes, run pauses before accounting commits, host reopens -> charge preserved & resume blocks 2nd wake.
  const homeA = mkdtempSync(join(tmpdir(), 'ds-bot-continuous-w6401-a-'))
  writeFileSync(join(homeA, 'state.json'), JSON.stringify(seedState()))
  t.after(() => rmSync(homeA, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))

  const ha1 = await startHost(t, { home: homeA })
  await ha1.tool('continuous_run', {
    action: 'start',
    title: 'Pause after wake before commit',
    objective: 'Retain confirmed wake across pause and reopen',
    acceptance: 'Done',
    max_total_turns: 1,
    stages: [{ id: 'S1', title: 'S1', acceptance: 'Done' }],
  }, 'driver')
  let enteredFlush
  const flushEntered = new Promise(resolve => { enteredFlush = resolve })
  let releaseFlush
  const flushGate = new Promise(resolve => { releaseFlush = resolve })
  const origFlush = ha1.ctx.sessions.flush
  let holdFlush = true
  ha1.ctx.sessions.flush = async (session) => {
    if (holdFlush && session?.id === 'planner') {
      holdFlush = false
      enteredFlush()
      await flushGate
    }
    return await origFlush(session)
  }
  const delegA = ha1.tool('delegate_work', { to: 'Planner', goal: 'Wake before pause', task_category: 'coordination' }, 'driver')
  await flushEntered
  assert.equal(ha1.agentOf('planner').calls.length, 1, 'recipient already woke before pause')
  await ha1.tool('continuous_run', { action: 'pause', reason: 'paused after wake before commit' }, 'driver')
  await ha1.rt.save()
  await ha1.ctx.dispose()
  releaseFlush()
  await delegA.catch(() => {})

  const ha2 = await startHost(t, { home: homeA, captureResume: true, sessionEvents: () => [] })
  const runA2 = ha2.rt.botOf('driver').continuous
  assert.equal(runA2.status, 'paused')
  assert.equal(runA2.totalTurns, 1, 'confirmed wake must be charged even after pause before accounting committed')
  assert.equal(runA2.pendingDispatches, undefined)
  await ha2.tool('continuous_run', { action: 'resume' }, 'driver')
  await assert.rejects(
    () => ha2.tool('delegate_work', { to: 'Planner', goal: 'Second wake must be blocked', task_category: 'coordination' }, 'driver'),
    /maxTotalTurns \(1\)/,
  )
  assert.equal(ha2.agentOf('planner').calls.length, 0)
  await ha2.ctx.dispose()

  // Case B: run completes after ledger write but BEFORE recipient enqueue -> zero wakes and zero turns on reopen.
  const homeB = mkdtempSync(join(tmpdir(), 'ds-bot-continuous-w6401-b-'))
  writeFileSync(join(homeB, 'state.json'), JSON.stringify(seedState()))
  t.after(() => rmSync(homeB, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))

  const hb1 = await startHost(t, { home: homeB })
  await hb1.tool('continuous_run', {
    action: 'start',
    title: 'Complete after ledger before enqueue',
    objective: 'No false charge when completed before enqueue',
    acceptance: 'Done',
    max_total_turns: 1,
    stages: [{ id: 'S1', title: 'S1', acceptance: 'Done' }],
  }, 'driver')
  hb1.emit('driver', 'turn/start', { turn: 1 })
  hb1.emit('driver', 'tool/call', { callId: 'c-work', name: 'read', arguments: '{}' })
  hb1.emit('driver', 'tool/result', { callId: 'c-work', name: 'read', isError: false })
  hb1.emit('driver', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  let enteredCap
  const capEntered = new Promise(resolve => { enteredCap = resolve })
  let releaseCap
  const capGate = new Promise(resolve => { releaseCap = resolve })
  const origCap = hb1.rt.ensureCapabilities
  let holdCap = true
  hb1.rt.ensureCapabilities = async (sid) => {
    if (holdCap && sid === 'planner') {
      holdCap = false
      enteredCap()
      await capGate
    }
    return await origCap(sid)
  }
  const delegB = hb1.tool('delegate_work', { to: 'Planner', goal: 'Written to ledger, never enqueued', task_category: 'coordination' }, 'driver')
  await capEntered
  assert.equal(hb1.agentOf('planner').calls.length, 0)
  const ledgerRaw = readFileSync(join(homeB, 'ledger', 'pair-driver-planner.jsonl'), 'utf8')
  assert.ok(ledgerRaw.trim().length > 0, 'pair ledger write already occurred before ensureCapabilities')
  await hb1.tool('continuous_run', { action: 'stage_pass', evidence: 'read passed' }, 'driver')
  await hb1.tool('continuous_run', { action: 'complete', evidence: 'done', summary: 'Completed before enqueue' }, 'driver')
  const savedRunB = structuredClone(hb1.rt.botOf('driver').continuous)
  const savedQueuedB = structuredClone(hb1.rt.unreadOf('planner')[0])
  releaseCap()
  await assert.rejects(delegB, /no longer active|stale/i)
  // Restore snapshot at the exact pre-enqueue complete state before reopen.
  hb1.rt.botOf('driver').continuous = savedRunB
  hb1.rt.restoreDelivery('planner', savedQueuedB)
  await hb1.rt.save()
  await hb1.ctx.dispose()

  const hb2 = await startHost(t, { home: homeB, captureResume: true, sessionEvents: () => [] })
  assert.equal(hb2.rt.botOf('driver').continuous.status, 'complete')
  assert.equal(hb2.rt.botOf('driver').continuous.totalTurns, 0, 'ledger write before enqueue must not charge completed run')
  await hb2.resumeFn()
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(hb2.agentOf('planner').calls.length, 0)
  assert.equal(hb2.rt.botOf('driver').continuous.totalTurns, 0)
  assert.equal(hb2.rt.botOf('driver').continuous.pendingDispatches, undefined)
  await hb2.ctx.dispose()

  // Case C: queued request paused between adoption and replay -> zero wakes and zero turns.
  const homeC = mkdtempSync(join(tmpdir(), 'ds-bot-continuous-w6401-c-'))
  writeFileSync(join(homeC, 'state.json'), JSON.stringify(seedState()))
  t.after(() => rmSync(homeC, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))

  const hc1 = await startHost(t, { home: homeC })
  await hc1.tool('continuous_run', {
    action: 'start',
    title: 'Pause between adoption and replay',
    objective: 'Do not charge unplayed queued delivery paused before replay',
    acceptance: 'Done',
    max_total_turns: 1,
    stages: [{ id: 'S1', title: 'S1', acceptance: 'Done' }],
  }, 'driver')
  const runC = hc1.rt.botOf('driver').continuous
  const resC = await hc1.rt.continuousBeforeDispatch('driver', { toBotId: 'planner' })
  const openedC = hc1.rt.openWork('ex-pause-between-1', { from: 'driver', to: 'planner', goal: 'Queued before pause' })
  await hc1.rt.continuousBindDispatch('driver', {
    reservationId: resC.reservationId,
    runId: runC.id,
    exchangeId: 'ex-pause-between-1',
    ref: openedC.ref,
    toBotId: 'planner',
  })
  hc1.rt.restoreDelivery('planner', {
    fromId: 'driver',
    fromName: 'Driver',
    toId: 'planner',
    role: 'request',
    exchangeId: 'ex-pause-between-1',
    workRef: openedC.ref,
    text: 'Queued request',
    continuousRunId: runC.id,
    continuousReservationId: resC.reservationId,
    continuousStageId: 'S1',
  })
  await hc1.rt.save()
  await hc1.ctx.dispose()

  const hc2 = await startHost(t, { home: homeC, captureResume: true, sessionEvents: () => [] })
  assert.equal(hc2.rt.botOf('driver').continuous.totalTurns, 0, 'adoption must not pre-charge unplayed delivery')
  await hc2.tool('continuous_run', { action: 'pause', reason: 'paused before replay' }, 'driver')
  await hc2.resumeFn()
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(hc2.agentOf('planner').calls.length, 0)
  assert.equal(hc2.rt.botOf('driver').continuous.totalTurns, 0)
  assert.equal(hc2.rt.botOf('driver').continuous.pendingDispatches, undefined)
  await hc2.ctx.dispose()
})

test('39. W69-01: active run retains unread deliver_to:user replay identity across restarts until consumed or cancelled', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-continuous-w6901-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(seedState()))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))

  const h1 = await startHost(t, { home })
  await h1.tool('continuous_run', {
    action: 'start',
    title: 'User-directed replay survival',
    objective: 'Preserve unread deliver_to:user request across restart',
    acceptance: 'Done',
    max_total_turns: 1,
    stages: [{ id: 'S1', title: 'S1', acceptance: 'Done' }],
  }, 'driver')
  const out = await h1.tool('delegate_work', {
    to: 'Planner',
    goal: 'Deliver answer directly to user',
    deliver_to: 'user',
    task_category: 'coordination',
  }, 'driver')
  assert.match(out, /Delegated to Planner/)
  assert.equal(h1.agentOf('planner').calls.length, 1)
  const sentCall = h1.agentOf('planner').calls[0]
  const run1 = h1.rt.botOf('driver').continuous
  assert.equal(run1.totalTurns, 1)
  assert.equal(run1.pendingDispatches, undefined)
  assert.equal(run1.userDispatches?.length, 1)
  await h1.rt.save()
  await h1.ctx.dispose()

  // Restart #1 with empty Planner inbox & history -> must replay once and keep totalTurns=1.
  const h2 = await startHost(t, { home, captureResume: true, sessionEvents: () => [] })
  assert.equal(typeof h2.resumeFn, 'function')
  await h2.resumeFn()
  await h2.waitUntil(() => h2.agentOf('planner').calls.length >= 1 && h2.rt.botOf('driver').continuous.totalTurns === 1)
  assert.equal(h2.agentOf('planner').calls.length, 1, 'unread deliver_to:user request must replay across restart')
  assert.equal(h2.rt.botOf('driver').continuous.totalTurns, 1, 'replay must retain exact single turn charge')
  assert.equal(h2.rt.botOf('driver').continuous.userDispatches?.length, 1, 'replay identity stays retained until consumed')
  await h2.rt.save()
  await h2.ctx.dispose()

  // Restart #2 still before consumption, then Planner consumes via user/message -> identity retires.
  const h3 = await startHost(t, { home, captureResume: true, sessionEvents: () => [] })
  await h3.resumeFn()
  await h3.waitUntil(() => h3.agentOf('planner').calls.length >= 1 && h3.rt.botOf('driver').continuous.totalTurns === 1)
  assert.equal(h3.agentOf('planner').calls.length, 1)
  assert.equal(h3.rt.botOf('driver').continuous.totalTurns, 1)
  h3.emit('planner', 'turn/start', { turn: 1 })
  h3.emit('planner', 'user/message', { source: sentCall.source, content: sentCall.content })
  h3.emit('planner', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal(h3.rt.botOf('driver').continuous.userDispatches, undefined, 'consumed deliver_to:user retires replay identity')
  await h3.ctx.dispose()
})

test('40. W60-01: late subagent-settled notice without runId from reused child ID does not clear or reset replacement child', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-continuous-w6001-reused-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(seedState()))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))

  const makeSubAgent = id => ({
    id,
    status: 'running',
    session: { id, header: { origin: 'subagent', parentSession: 'driver' } },
  })
  const emitSub = (ctx, event, info) => {
    for (const fn of ctx.listeners.get(event) ?? []) fn.call({ session: { id: 'driver' } }, info)
  }

  const liveAgents = [makeSubAgent('sub-reused')]
  const h1 = await startHost(t, { home, liveAgents })
  await h1.tool('continuous_run', {
    action: 'start',
    title: 'Run A',
    objective: 'First invocation on sub-reused',
    acceptance: 'Done',
    stall_timeout_ms: 60_000,
    max_recovery_attempts: 1,
    stages: [{ id: 'S1', title: 'S1', acceptance: 'Done' }],
  }, 'driver')
  emitSub(h1.ctx, 'subagent/start', { id: 'sub-reused', runId: 'r-old-1' })
  emitSub(h1.ctx, 'subagent/end', { id: 'sub-reused', runId: 'r-old-1', stopReason: 'completed' })

  // Stop Run A, start Run B, burn its only recovery attempt, and reuse sub-reused for invocation r-new-2.
  await h1.tool('continuous_run', { action: 'stop', reason: 'switch to Run B' }, 'driver')
  await h1.tool('continuous_run', {
    action: 'start',
    title: 'Run B',
    objective: 'Replacement child must ignore runId-less notice from r-old-1',
    acceptance: 'Done',
    stall_timeout_ms: 60_000,
    max_recovery_attempts: 1,
    stages: [{ id: 'S1', title: 'S1', acceptance: 'Done' }],
  }, 'driver')
  const runB = h1.rt.botOf('driver').continuous
  runB.lastProgressAt = Date.now() - 120_000
  assert.deepEqual(await h1.rt.continuousReconcileTick('driver'), { action: 'nudged', attempt: 1 })
  assert.equal(runB.recoveryAttempts, 1)

  emitSub(h1.ctx, 'subagent/start', { id: 'sub-reused', runId: 'r-new-2' })
  assert.equal(h1.rt.hasSubagents('driver'), true)

  // Installed DSH notice omits runId and carries senderSessionId + stopReason.
  h1.emit('driver', 'user/message', {
    source: { kind: 'subagent-settled', form: 'notice', senderSessionId: 'sub-reused', stopReason: 'completed', summary: 'Background subagent sub-reused finished.' },
    content: [{ type: 'text', text: 'Background subagent sub-reused finished.' }],
  })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(h1.rt.hasSubagents('driver'), true, 'runId-less notice for reused childId must not clear replacement invocation')
  assert.equal(runB.recoveryAttempts, 1, 'runId-less notice for reused childId must not reset recoveryAttempts')

  // Persist across restart and confirm the same protection holds after reload.
  await h1.rt.save()
  await h1.ctx.dispose()

  const h2 = await startHost(t, { home, liveAgents: [makeSubAgent('sub-reused')] })
  await h2.rt.adoptLiveWork()
  const runB2 = h2.rt.botOf('driver').continuous
  assert.equal(h2.rt.hasSubagents('driver'), true)
  h2.emit('driver', 'user/message', {
    source: { kind: 'subagent-settled', form: 'notice', senderSessionId: 'sub-reused', stopReason: 'completed', summary: 'Background subagent sub-reused finished.' },
    content: [{ type: 'text', text: 'Background subagent sub-reused finished.' }],
  })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(h2.rt.hasSubagents('driver'), true)
  assert.equal(runB2.recoveryAttempts, 1)

  // Only invocation-specific subagent/end clears the replacement child and credits recovery.
  emitSub(h2.ctx, 'subagent/end', { id: 'sub-reused', runId: 'r-new-2', stopReason: 'completed' })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(h2.rt.hasSubagents('driver'), false)
  assert.equal(runB2.recoveryAttempts, 0)
  await h2.ctx.dispose()
})

test('41. W64-01: consumption before sender flush finishes keeps durable charge across crash/restart', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-continuous-w6401-consume-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(seedState()))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))

  const h1 = await startHost(t, { home })
  await h1.tool('continuous_run', {
    action: 'start',
    title: 'Consume before flush completes',
    objective: 'Keep charge when user/message fires before sender flush returns',
    acceptance: 'Done',
    max_total_turns: 1,
    stages: [{ id: 'S1', title: 'S1', acceptance: 'Done' }],
  }, 'driver')

  // Hold delivery flush right after Planner wakes (send() already enqueued Planner's inbox).
  let enteredFlush
  const flushEntered = new Promise(resolve => { enteredFlush = resolve })
  let releaseFlush
  const flushGate = new Promise(resolve => { releaseFlush = resolve })
  const origFlush = h1.ctx.sessions.flush
  let holdOnce = true
  h1.ctx.sessions.flush = async (...args) => {
    if (holdOnce) {
      holdOnce = false
      enteredFlush()
      await flushGate
    }
    return await origFlush(...args)
  }

  const deleg = h1.tool('delegate_work', {
    to: 'Planner',
    goal: 'Consumed before flush completes',
    deliver_to: 'user',
    task_category: 'coordination',
  }, 'driver')
  await flushEntered
  assert.equal(h1.agentOf('planner').calls.length, 1)
  const sentCall = h1.agentOf('planner').calls[0]

  const savedBeforeFlush = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.equal(savedBeforeFlush.bots.driver.continuous.totalTurns, 0, 'state.json still at pre-flush totalTurns=0')
  assert.equal(savedBeforeFlush.bots.driver.continuous.pendingDispatches?.[0]?.enqueued, undefined, 'pre-flush state.json must not have enqueued:true yet')

  // Emit Planner's user/message receipt while flush is still held, then terminate host before state.json saves totalTurns or enqueued.
  h1.emit('planner', 'user/message', { source: sentCall.source, content: sentCall.content })
  // Dispose while sender flush is still frozen (simulating SIGKILL before deliver() writes delivered mark or continuousNoteDispatch).
  await h1.ctx.dispose()
  t.after(async () => {
    h1.ctx.sessions.flush = origFlush
    releaseFlush()
    await deleg.catch(() => {})
  })
  // Ensure pre-flush state.json is what restart sees (simulating SIGKILL before post-flush save).
  writeFileSync(join(home, 'state.json'), JSON.stringify(savedBeforeFlush))

  const h2 = await startHost(t, { home, captureResume: true, sessionEvents: () => [] })
  assert.equal(h2.rt.botOf('driver').continuous.totalTurns, 1, 'durable consumed marker must charge totalTurns=1 on restart')
  await h2.resumeFn()
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(h2.agentOf('planner').calls.length, 0, 'consumed delivery must not replay')
  assert.equal(h2.rt.botOf('driver').continuous.userDispatches, undefined)
  await assert.rejects(
    () => h2.tool('delegate_work', { to: 'Planner', goal: 'Second wake blocked', task_category: 'coordination' }, 'driver'),
    /maxTotalTurns \(1\)/,
  )
  assert.equal(h2.agentOf('planner').calls.length, 0)
  await h2.ctx.dispose()
})

test('42. W53-02: stopped legacy (30489bf-shape) run blocks unread deliver_to:user replay while allowing post-stop normal chat', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-continuous-w5302-legacy-user-'))
  const t0 = Date.now() - 20_000
  const tDispatch = t0 + 1_000
  const tStop = t0 + 5_000
  const tPostStop = t0 + 15_000
  const seed = seedState()
  seed.bots.driver.continuous = {
    id: 'run_legacy_stopped',
    title: 'Stopped legacy run',
    objective: 'Block legacy user dispatch replay',
    acceptance: 'Done',
    status: 'stopped',
    reason: 'User stopped run',
    gates: ['merge'],
    notify: 'milestones',
    stages: [{ id: 'S1', title: 'S1', acceptance: 'Done', status: 'active', reworks: 0, progressCount: 0, evidence: null, passedAt: null, workRefs: [] }],
    current: 0,
    totalTurns: 1,
    maxTotalTurns: 5,
    maxReworksPerStage: 3,
    stallTimeoutMs: 600_000,
    maxRecoveryAttempts: 3,
    recoveryAttempts: 0,
    lastProgressAt: tDispatch,
    lastNudgeAt: null,
    pendingGate: null,
    openWorks: [],
    revision: 2,
    createdAt: t0,
    updatedAt: tStop,
    endedAt: tStop,
    events: [
      { at: t0, kind: 'start', text: 'Started' },
      { at: tDispatch, kind: 'dispatch', stageId: 'S1', toBotId: 'planner', toUser: true, totalTurns: 1 },
      { at: tStop, kind: 'stop', text: 'User stopped run' },
    ],
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))

  const h1 = await startHost(t, { home })
  // Seed legacy untagged queued delivery created during the stopped run + normal post-stop delivery created after endedAt.
  h1.rt.coordination.upsertDelivery('planner', {
    fromId: 'driver',
    fromName: 'Driver',
    toId: 'planner',
    role: 'request',
    audience: 'user',
    category: 'coordination',
    exchangeId: 'ex-legacy-stopped-user-1',
    text: 'Stale stopped-run deliver_to:user request',
  }, tDispatch)
  h1.rt.coordination.upsertDelivery('planner', {
    fromId: 'driver',
    fromName: 'Driver',
    toId: 'planner',
    role: 'request',
    audience: 'user',
    category: 'coordination',
    exchangeId: 'ex-normal-post-stop-user-2',
    text: 'Post-stop normal chat deliver_to:user request',
  }, tPostStop)
  await h1.ctx.dispose()

  const h2 = await startHost(t, { home, captureResume: true, sessionEvents: () => [] })
  await h2.resumeFn()
  await h2.waitUntil(() => h2.agentOf('planner').calls.length >= 1)
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(h2.agentOf('planner').calls.length, 1, 'only post-stop normal chat should wake Planner')
  assert.equal(h2.agentOf('planner').calls[0].source.exchangeId, 'ex-normal-post-stop-user-2')
  assert.equal(h2.rt.botOf('driver').continuous.status, 'stopped')
  await h2.ctx.dispose()
})

test('43. W69-01: active parent-version (ce56a09-shape) tagged deliver_to:user recovers replay ownership on upgrade', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-continuous-w6901-upgrade-'))
  const t0 = Date.now() - 10_000
  const seed = seedState()
  seed.bots.driver.continuous = {
    id: 'run_ce56a09_active',
    title: 'Active parent-version run',
    objective: 'Recover charged user dispatch written before userDispatches existed',
    acceptance: 'Done',
    status: 'active',
    gates: ['merge'],
    notify: 'milestones',
    stages: [{ id: 'S1', title: 'S1', acceptance: 'Done', status: 'active', reworks: 0, progressCount: 0, evidence: null, passedAt: null, workRefs: [] }],
    current: 0,
    totalTurns: 2,
    maxTotalTurns: 2,
    maxReworksPerStage: 3,
    stallTimeoutMs: 600_000,
    maxRecoveryAttempts: 3,
    recoveryAttempts: 0,
    lastProgressAt: t0 + 1_000,
    lastNudgeAt: null,
    pendingGate: null,
    openWorks: [],
    revision: 2,
    createdAt: t0,
    updatedAt: t0 + 1_000,
    events: [
      { at: t0, kind: 'start', text: 'Started' },
      { at: t0 + 1_000, kind: 'dispatch', stageId: 'S1', toBotId: 'planner', toUser: true, totalTurns: 1 },
      { at: t0 + 1_500, kind: 'dispatch', stageId: 'S1', toBotId: 'planner', toUser: true, totalTurns: 2 },
    ],
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))

  const h1 = await startHost(t, { home })
  h1.rt.coordination.upsertDelivery('planner', {
    fromId: 'driver',
    fromName: 'Driver',
    toId: 'planner',
    role: 'request',
    audience: 'user',
    category: 'coordination',
    exchangeId: 'ex-ce56a09-user-1',
    continuousRunId: 'run_ce56a09_active',
    continuousReservationId: 'res-ce56a09-1',
    text: 'Active parent-version deliver_to:user request 1',
  }, t0 + 1_000)
  h1.rt.coordination.upsertDelivery('planner', {
    fromId: 'driver',
    fromName: 'Driver',
    toId: 'planner',
    role: 'request',
    audience: 'user',
    category: 'coordination',
    exchangeId: 'ex-ce56a09-user-2',
    continuousRunId: 'run_ce56a09_active',
    continuousReservationId: 'res-ce56a09-2',
    text: 'Active parent-version deliver_to:user request 2',
  }, t0 + 1_500)
  await h1.ctx.dispose()

  const h2 = await startHost(t, { home, captureResume: true, sessionEvents: () => [] })
  const planner = h2.agentOf('planner')
  const originalFollowup = planner.followup
  planner.followup = (message) => {
    const out = originalFollowup(message)
    if (message?.source?.exchangeId === 'ex-ce56a09-user-1') {
      h2.emit('planner', 'turn/start', { turn: 1 })
      h2.emit('planner', 'user/message', { source: message.source, content: message.content })
      h2.emit('planner', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
    }
    return out
  }
  await h2.resumeFn()
  await h2.waitUntil(() => h2.agentOf('planner').calls.length >= 2)
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(h2.agentOf('planner').calls.length, 2, 'both upgraded active deliver_to:user requests must replay even when the first is consumed mid-resume')
  assert.deepEqual(h2.agentOf('planner').calls.map(c => c.source.exchangeId), ['ex-ce56a09-user-1', 'ex-ce56a09-user-2'])
  assert.equal(h2.rt.botOf('driver').continuous.totalTurns, 2, 'recovery must not double-charge totalTurns')
  assert.equal(h2.rt.botOf('driver').continuous.userDispatches?.length, 1, 'unconsumed second request keeps userDispatches identity while consumed first is retired')
  await h2.ctx.dispose()
})

test('44. W72-01: 101+ unread deliver_to:user requests keep every replay identity across restart', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-continuous-w7201-101-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(seedState()))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))

  const h1 = await startHost(t, { home })
  const stages = Array.from({ length: 15 }, (_, idx) => ({ id: `S${idx + 1}`, title: `Stage ${idx + 1}`, acceptance: 'Done' }))
  await h1.tool('continuous_run', {
    action: 'start',
    title: 'Over 100 unread user dispatches',
    objective: 'Retain all replay identities until consumed',
    acceptance: 'Done',
    max_total_turns: 120,
    stages,
  }, 'driver')

  let sent = 0
  for (let s = 0; s < stages.length && sent < 101; s += 1) {
    for (let k = 0; k < 7 && sent < 101; k += 1) {
      sent += 1
      await h1.tool('delegate_work', {
        to: 'Planner',
        goal: `User request ${sent}`,
        deliver_to: 'user',
        when: 'queue',
        task_category: 'coordination',
      }, 'driver')
    }
    if (sent < 101) {
      h1.rt.continuousNoteToolProgress('driver', 'bash')
      await h1.tool('continuous_run', { action: 'stage_pass', evidence: `Stage ${s + 1} done` }, 'driver')
    }
  }
  const run1 = h1.rt.botOf('driver').continuous
  assert.equal(run1.totalTurns, 101)
  assert.equal(run1.userDispatches?.length, 101, 'all 101 unread replay identities must be retained')
  await h1.rt.save()
  await h1.ctx.dispose()

  const h2 = await startHost(t, { home, captureResume: true, sessionEvents: () => [] })
  // The startup timer detaches resumeAll; its return is not a completion signal.
  // Await reconciliation, then check exact identities rather than a call count.
  let replayDone = false
  const reconcile = h2.rt.reconcileTasksAfterRestart
  h2.rt.reconcileTasksAfterRestart = async (...args) => {
    try { return await reconcile?.(...args) } finally { replayDone = true }
  }
  await h2.resumeFn()
  await h2.waitUntil(() => replayDone, 20000)
  assert.ok(replayDone, 'startup reconciliation finished before the bounded deadline')
  const replayIds = h2.agentOf('planner').calls.map(message => message.source?.exchangeId)
  assert.equal(replayIds.length, 101, 'all 101 unread requests (including the 1st) must replay')
  assert.equal(new Set(replayIds).size, 101, 'no duplicate replay identity')
  assert.deepEqual(new Set(replayIds), new Set(run1.userDispatches.map(dispatch => dispatch.exchangeId)))
  assert.equal(h2.rt.botOf('driver').continuous.totalTurns, 101)
  assert.equal(h2.rt.botOf('driver').continuous.userDispatches?.length, 101)
  await h2.ctx.dispose()
})

test('45. W60-01: adopted active child restores persisted subagentRunId so late subagent/end(old) cannot clear new', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-continuous-w6001-adopted-old-end-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(seedState()))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))

  const makeSubAgent = id => ({
    id,
    status: 'running',
    session: { id, header: { origin: 'subagent', parentSession: 'driver' } },
  })
  const emitSub = (ctx, event, info) => {
    for (const fn of ctx.listeners.get(event) ?? []) fn.call({ session: { id: 'driver' } }, info)
  }

  const h1 = await startHost(t, { home, liveAgents: [makeSubAgent('sub-reused')] })
  await h1.tool('continuous_run', {
    action: 'start',
    title: 'Adopted subagent runId protection',
    objective: 'Old subagent/end must not clear adopted replacement run',
    acceptance: 'Done',
    stages: [{ id: 'S1', title: 'S1', acceptance: 'Done' }],
  }, 'driver')
  emitSub(h1.ctx, 'subagent/start', { id: 'sub-reused', runId: 'old' })
  emitSub(h1.ctx, 'subagent/end', { id: 'sub-reused', runId: 'old', stopReason: 'completed' })
  emitSub(h1.ctx, 'subagent/start', { id: 'sub-reused', runId: 'new' })
  assert.equal(h1.rt.hasSubagents('driver'), true)
  await h1.rt.save()
  await h1.ctx.dispose()

  const h2 = await startHost(t, { home, liveAgents: [makeSubAgent('sub-reused')] })
  await h2.rt.adoptLiveWork()
  assert.equal(h2.rt.hasSubagents('driver'), true)

  // Explicit subagent/end for old invocation must NOT clear adopted replacement invocation 'new'.
  emitSub(h2.ctx, 'subagent/end', { id: 'sub-reused', runId: 'old', stopReason: 'completed' })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(h2.rt.hasSubagents('driver'), true, 'subagent/end(runId=old) must not clear adopted new invocation')

  // Only subagent/end for the replacement invocation clears the active child.
  emitSub(h2.ctx, 'subagent/end', { id: 'sub-reused', runId: 'new', stopReason: 'completed' })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(h2.rt.hasSubagents('driver'), false)
  await h2.ctx.dispose()
})

test('46. W74 / W64-01: 501+ consumption receipts cannot prune un-saved Planner charge before restart', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-continuous-w74-501-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(seedState()))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))

  const h1 = await startHost(t, { home })
  await h1.tool('continuous_run', {
    action: 'start',
    title: '501 receipts prune guard',
    objective: 'Keep un-saved charge across 501+ consumed deliveries',
    acceptance: 'Done',
    max_total_turns: 1,
    stages: [{ id: 'S1', title: 'S1', acceptance: 'Done' }],
  }, 'driver')

  let enteredFlush
  const flushEntered = new Promise(resolve => { enteredFlush = resolve })
  let releaseFlush
  const flushGate = new Promise(resolve => { releaseFlush = resolve })
  const origFlush = h1.ctx.sessions.flush
  let holdOnce = true
  h1.ctx.sessions.flush = async (...args) => {
    if (holdOnce) {
      holdOnce = false
      enteredFlush()
      await flushGate
    }
    return await origFlush(...args)
  }

  const deleg = h1.tool('delegate_work', {
    to: 'Planner',
    goal: 'Single allowed turn',
    deliver_to: 'user',
    task_category: 'coordination',
  }, 'driver')
  await flushEntered
  const sentCall = h1.agentOf('planner').calls[0]
  const savedBeforeFlush = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.equal(savedBeforeFlush.bots.driver.continuous.totalTurns, 0)

  // Consume Planner's delivery, then churn 505 unrelated consumed deliveries so LIMIT 500 pruning runs.
  h1.emit('planner', 'user/message', { source: sentCall.source, content: sentCall.content })
  for (let i = 0; i < 505; i += 1) {
    const id = `ex-noise-${i}`
    h1.rt.coordination.upsertDelivery('reviewer', { fromId: 'planner', toId: 'reviewer', role: 'note', exchangeId: id, text: `noise ${i}` })
    h1.rt.coordination.markDeliveryConsumed(id)
  }

  await h1.ctx.dispose()
  t.after(async () => {
    h1.ctx.sessions.flush = origFlush
    releaseFlush()
    await deleg.catch(() => {})
  })
  writeFileSync(join(home, 'state.json'), JSON.stringify(savedBeforeFlush))

  const h2 = await startHost(t, { home, captureResume: true, sessionEvents: () => [] })
  assert.equal(h2.rt.botOf('driver').continuous.totalTurns, 1, 'durable continuous_exchanges keeps charge even past 500 consumed receipts')
  await h2.resumeFn()
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(h2.agentOf('planner').calls.length, 0)
  await assert.rejects(
    () => h2.tool('delegate_work', { to: 'Planner', goal: 'Second wake must be blocked', task_category: 'coordination' }, 'driver'),
    /maxTotalTurns \(1\)/,
  )
  assert.equal(h2.agentOf('planner').calls.length, 0)
  await h2.ctx.dispose()
})

test('47. W74 / W53-02: 30489bf 50-event overflow blocks paused run and visibly holds ambiguous pre-window normal request without dropping it', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-continuous-w74-w5302-overflow-'))
  const tDraft = Date.now() - 120_000
  const tDraftNormal = tDraft + 1_000
  const tStart = tDraft + 5_000
  const tPausedCont = tStart + 50_000
  // 65 progress events rotate both draft/start and early timestamps out of the 50-event window.
  const rotatedEvents = Array.from({ length: 50 }, (_, idx) => ({
    at: tStart + 15_000 + idx * 1_000,
    kind: 'work_progress',
    stageId: 'S1',
    tool: 'bash',
  }))
  const seed = seedState()
  seed.bots.driver.continuous = {
    id: 'run_legacy_paused_65',
    title: 'Paused 30489bf run with >50 events',
    objective: 'Never wake paused continuous request or drop ambiguous draft request',
    acceptance: 'Done',
    status: 'paused',
    gates: ['merge'],
    notify: 'milestones',
    stages: [{ id: 'S1', title: 'S1', acceptance: 'Done', status: 'active', reworks: 0, progressCount: 65, evidence: null, passedAt: null, workRefs: [] }],
    current: 0,
    totalTurns: 1,
    maxTotalTurns: 5,
    maxReworksPerStage: 3,
    stallTimeoutMs: 600_000,
    maxRecoveryAttempts: 3,
    recoveryAttempts: 0,
    lastProgressAt: tPausedCont,
    lastNudgeAt: null,
    pendingGate: null,
    openWorks: [],
    revision: 70,
    createdAt: tDraft,
    updatedAt: tStart + 65_000,
    events: rotatedEvents,
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))

  const h1 = await startHost(t, { home })
  h1.rt.coordination.upsertDelivery('planner', {
    fromId: 'driver',
    fromName: 'Driver',
    toId: 'planner',
    role: 'request',
    audience: 'user',
    category: 'coordination',
    exchangeId: 'ex-ambiguous-draft-normal',
    text: 'Draft-phase normal chat request',
  }, tDraftNormal)
  h1.rt.coordination.upsertDelivery('planner', {
    fromId: 'driver',
    fromName: 'Driver',
    toId: 'planner',
    role: 'request',
    audience: 'user',
    category: 'coordination',
    exchangeId: 'ex-proven-paused-continuous',
    text: 'Paused continuous request after event #15',
  }, tPausedCont)
  await h1.ctx.dispose()

  const failures = []
  const h2 = await startHost(t, { home, captureResume: true, sessionEvents: () => [] })
  const origNoteFailure = h2.rt.noteFailure
  h2.rt.noteFailure = (entry) => { failures.push(entry); return origNoteFailure?.(entry) }
  await h2.resumeFn()
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(h2.agentOf('planner').calls.length, 0, 'neither paused continuous request nor unverified ambiguous request should wake Planner')
  const held = h2.rt.coordination.listHeldDeliveries()
  assert.equal(held.some(d => d.exchangeId === 'ex-ambiguous-draft-normal'), true, 'unrecoverable ambiguous request must be visibly held, not deleted')
  assert.equal(h2.rt.botOf('driver').continuous.heldDispatches?.some(d => d.exchangeId === 'ex-ambiguous-draft-normal'), true)
  await h2.ctx.dispose()
})

test('48. W74-01: active 30489bf unread deliver_to:user replay preserves totalTurns=1 without double-charging', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-continuous-w7401-'))
  const t0 = Date.now() - 10_000
  const seed = seedState()
  seed.bots.driver.continuous = {
    id: 'run_30489bf_active_1',
    title: 'Active 30489bf run',
    objective: 'Replay once without incrementing totalTurns from 1 to 2',
    acceptance: 'Done',
    status: 'active',
    gates: ['merge'],
    notify: 'milestones',
    stages: [{ id: 'S1', title: 'S1', acceptance: 'Done', status: 'active', reworks: 0, progressCount: 0, evidence: null, passedAt: null, workRefs: [] }],
    current: 0,
    totalTurns: 1,
    maxTotalTurns: 5,
    maxReworksPerStage: 3,
    stallTimeoutMs: 600_000,
    maxRecoveryAttempts: 3,
    recoveryAttempts: 0,
    lastProgressAt: t0 + 1_000,
    lastNudgeAt: null,
    pendingGate: null,
    openWorks: [],
    revision: 2,
    createdAt: t0,
    updatedAt: t0 + 1_000,
    events: [
      { at: t0, kind: 'start', text: 'Started' },
      { at: t0 + 1_000, kind: 'dispatch', stageId: 'S1', toBotId: 'planner', toUser: true, totalTurns: 1 },
    ],
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))

  const h1 = await startHost(t, { home })
  h1.rt.coordination.upsertDelivery('planner', {
    fromId: 'driver',
    fromName: 'Driver',
    toId: 'planner',
    role: 'request',
    audience: 'user',
    category: 'coordination',
    exchangeId: 'ex-30489bf-unread-1',
    text: 'Unread 30489bf request',
  }, t0 + 1_000)
  await h1.ctx.dispose()

  const h2 = await startHost(t, { home, captureResume: true, sessionEvents: () => [] })
  await h2.resumeFn()
  await h2.waitUntil(() => h2.agentOf('planner').calls.length >= 1)
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(h2.agentOf('planner').calls.length, 1)
  assert.equal(h2.rt.botOf('driver').continuous.totalTurns, 1, 'replaying an already-charged 30489bf request must keep totalTurns=1')
  await h2.ctx.dispose()
})

test('49. W74 / W69-01: new dispatch before startup replay migrates ce56a09 unread request instead of dropping it', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-continuous-w74-w6901-newfirst-'))
  const t0 = Date.now() - 10_000
  const seed = seedState()
  seed.bots.driver.continuous = {
    id: 'run_ce56a09_pre_new',
    title: 'Active ce56a09 run',
    objective: 'New dispatch before resume must migrate old unread request first',
    acceptance: 'Done',
    status: 'active',
    gates: ['merge'],
    notify: 'milestones',
    stages: [{ id: 'S1', title: 'S1', acceptance: 'Done', status: 'active', reworks: 0, progressCount: 0, evidence: null, passedAt: null, workRefs: [] }],
    current: 0,
    totalTurns: 1,
    maxTotalTurns: 3,
    maxReworksPerStage: 3,
    stallTimeoutMs: 600_000,
    maxRecoveryAttempts: 3,
    recoveryAttempts: 0,
    lastProgressAt: t0 + 1_000,
    lastNudgeAt: null,
    pendingGate: null,
    openWorks: [],
    revision: 2,
    createdAt: t0,
    updatedAt: t0 + 1_000,
    events: [
      { at: t0, kind: 'start', text: 'Started' },
      { at: t0 + 1_000, kind: 'dispatch', stageId: 'S1', toBotId: 'planner', toUser: true, totalTurns: 1 },
    ],
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))

  const h1 = await startHost(t, { home })
  h1.rt.coordination.upsertDelivery('planner', {
    fromId: 'driver',
    fromName: 'Driver',
    toId: 'planner',
    role: 'request',
    audience: 'user',
    category: 'coordination',
    exchangeId: 'ex-ce56a09-old-unread',
    continuousRunId: 'run_ce56a09_pre_new',
    continuousReservationId: 'res-ce56a09-old',
    text: 'Old ce56a09 unread request',
  }, t0 + 1_000)
  await h1.ctx.dispose()

  const h2 = await startHost(t, { home, captureResume: true, sessionEvents: () => [] })
  // Fire a new deliver_to:user dispatch BEFORE resumeFn() runs.
  await h2.tool('delegate_work', {
    to: 'Planner',
    goal: 'New post-upgrade request before resume',
    deliver_to: 'user',
    when: 'queue',
    task_category: 'coordination',
  }, 'driver')
  assert.equal(h2.rt.botOf('driver').continuous.totalTurns, 2)
  assert.equal(h2.agentOf('planner').calls.length, 1)

  // Now resumeFn() runs: the old ce56a09 unread request must STILL replay (total calls = 2) and keep totalTurns = 2.
  await h2.resumeFn()
  await h2.waitUntil(() => h2.agentOf('planner').calls.length >= 2)
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(h2.agentOf('planner').calls.some(c => c.source.exchangeId === 'ex-ce56a09-old-unread'), true, 'old ce56a09 unread request must survive new dispatch before resume')
  assert.equal(h2.rt.botOf('driver').continuous.totalTurns, 2)
  await h2.ctx.dispose()
})

test('50. W74 / W72-01: upgrading non-empty 100-item userDispatches preserves evicted 1st of 101 unread requests', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-continuous-w74-w7201-legacy100-'))
  const t0 = Date.now() - 20_000
  const legacyUserDispatches = Array.from({ length: 100 }, (_, idx) => ({
    reservationId: `res-101-${idx + 2}`,
    exchangeId: `ex-101-${idx + 2}`,
  }))
  const seed = seedState()
  seed.bots.driver.continuous = {
    id: 'run_54455d0_100',
    title: 'Upgraded 100-item userDispatches run',
    objective: 'Recover 1st evicted unread request alongside items 2..101',
    acceptance: 'Done',
    status: 'active',
    gates: ['merge'],
    notify: 'milestones',
    stages: [{ id: 'S1', title: 'S1', acceptance: 'Done', status: 'active', reworks: 0, progressCount: 0, evidence: null, passedAt: null, workRefs: [] }],
    current: 0,
    totalTurns: 101,
    maxTotalTurns: 120,
    maxReworksPerStage: 3,
    stallTimeoutMs: 600_000,
    maxRecoveryAttempts: 3,
    recoveryAttempts: 0,
    lastProgressAt: t0 + 101,
    lastNudgeAt: null,
    pendingGate: null,
    openWorks: [],
    userDispatches: legacyUserDispatches,
    revision: 102,
    createdAt: t0,
    updatedAt: t0 + 101,
    events: [{ at: t0, kind: 'start', text: 'Started' }],
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))

  const h1 = await startHost(t, { home })
  for (let i = 1; i <= 101; i += 1) {
    h1.rt.coordination.upsertDelivery('planner', {
      fromId: 'driver',
      fromName: 'Driver',
      toId: 'planner',
      role: 'request',
      audience: 'user',
      category: 'coordination',
      exchangeId: `ex-101-${i}`,
      continuousRunId: 'run_54455d0_100',
      continuousReservationId: `res-101-${i}`,
      text: `Request ${i}`,
    }, t0 + i)
  }
  await h1.ctx.dispose()

  const h2 = await startHost(t, { home, captureResume: true, sessionEvents: () => [] })
  await h2.resumeFn()
  await h2.waitUntil(() => h2.agentOf('planner').calls.length >= 101, 15_000)
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(h2.agentOf('planner').calls.length, 101, 'all 101 requests including evicted 1st item must replay')
  assert.equal(h2.agentOf('planner').calls[0].source.exchangeId, 'ex-101-1')
  assert.equal(h2.rt.botOf('driver').continuous.totalTurns, 101)
  await h2.ctx.dispose()
})

test('51. W74-01: interrupted migration keeps totalTurns=1 for untagged and tagged legacy charges, then admits the 2nd delegation', async (t) => {
  const legacyRun = (id, t0) => ({
    id,
    title: 'Interrupted migration run',
    objective: 'Charge once across crash',
    acceptance: 'Done',
    status: 'active',
    gates: ['merge'],
    notify: 'milestones',
    stages: [{ id: 'S1', title: 'S1', acceptance: 'Done', status: 'active', reworks: 0, progressCount: 0, evidence: null, passedAt: null, workRefs: [] }],
    current: 0,
    totalTurns: 1,
    maxTotalTurns: 2,
    maxReworksPerStage: 3,
    stallTimeoutMs: 600_000,
    maxRecoveryAttempts: 3,
    recoveryAttempts: 0,
    lastProgressAt: t0 + 1_000,
    lastNudgeAt: null,
    pendingGate: null,
    openWorks: [],
    revision: 2,
    createdAt: t0,
    updatedAt: t0 + 1_000,
    events: [
      { at: t0, kind: 'start', text: 'Started' },
      { at: t0 + 1_000, kind: 'dispatch', stageId: 'S1', toBotId: 'planner', toUser: true, totalTurns: 1 },
    ],
  })
  // Both interrupted-migration row shapes must restore identity without re-charging:
  // the old-version shape (state_saved=1, no legacy_included) and the new shape
  // (state_saved=0, legacy_included=1), for untagged 30489bf and tagged ce56a09.
  for (const tagged of [false, true]) {
    for (const shape of ['saved', 'legacy']) {
      const label = `${tagged ? 'ce56a09-tagged' : '30489bf-untagged'}/${shape}`
      const home = mkdtempSync(join(tmpdir(), `ds-bot-continuous-w7401-${tagged ? 'tagged' : 'untagged'}-${shape}-`))
      t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
      const t0 = Date.now() - 10_000
      const runId = `run_w7401_${tagged ? 'ce56a09' : '30489bf'}_${shape}`
      const exchangeId = `ex-w7401-${tagged ? 'tagged' : 'untagged'}-${shape}`
      const seed = seedState()
      seed.bots.driver.continuous = legacyRun(runId, t0)
      writeFileSync(join(home, 'state.json'), JSON.stringify(seed))

      const h1 = await startHost(t, { home })
      h1.rt.coordination.upsertDelivery('planner', {
        fromId: 'driver',
        fromName: 'Driver',
        toId: 'planner',
        role: 'request',
        audience: 'user',
        category: 'coordination',
        exchangeId,
        ...(tagged ? { continuousRunId: runId, continuousReservationId: `res-${exchangeId}` } : {}),
        text: 'Interrupted migration request',
      }, t0 + 1_000)
      // SQLite recorded the charge, but state.json still has totalTurns=1 and no
      // chargedExchanges — the crash landed between the two writes.
      h1.rt.coordination.upsertContinuousExchange({
        exchangeId,
        botId: 'driver',
        runId,
        toBotId: 'planner',
        toUser: true,
        state: 'consumed',
        charged: true,
        stateSaved: shape === 'saved',
        legacyIncluded: shape === 'legacy',
      })
      h1.rt.coordination.markDeliveryConsumed(exchangeId)
      await h1.ctx.dispose()

      const h2 = await startHost(t, { home, captureResume: true, sessionEvents: () => [] })
      const run = h2.rt.botOf('driver').continuous
      assert.equal(run.totalTurns, 1, `${label}: interrupted charge must not double-count totalTurns`)
      assert.equal(run.chargedExchanges?.includes(exchangeId), true, `${label}: charge identity must be restored`)
      await h2.resumeFn()
      await new Promise(resolve => setTimeout(resolve, 40))
      assert.equal(h2.agentOf('planner').calls.length, 0, `${label}: consumed request must not replay`)
      await h2.tool('delegate_work', {
        to: 'Planner',
        goal: 'Second legitimate delegation',
        deliver_to: 'user',
        task_category: 'coordination',
      }, 'driver')
      assert.equal(h2.rt.botOf('driver').continuous.totalTurns, 2, `${label}: second delegation must be admitted`)
      await h2.ctx.dispose()
    }
  }

  // The migration itself must write legacy_included for both delivery shapes.
  for (const tagged of [false, true]) {
    const label = tagged ? 'ce56a09-tagged' : '30489bf-untagged'
    const home = mkdtempSync(join(tmpdir(), `ds-bot-continuous-w7401-mig-${tagged ? 'tagged' : 'untagged'}-`))
    t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
    const t0 = Date.now() - 10_000
    const runId = `run_w7401_mig_${tagged ? 'ce56a09' : '30489bf'}`
    const exchangeId = `ex-w7401-mig-${tagged ? 'tagged' : 'untagged'}`
    const seed = seedState()
    seed.bots.driver.continuous = legacyRun(runId, t0)
    writeFileSync(join(home, 'state.json'), JSON.stringify(seed))

    const h1 = await startHost(t, { home })
    h1.rt.coordination.upsertDelivery('planner', {
      fromId: 'driver',
      fromName: 'Driver',
      toId: 'planner',
      role: 'request',
      audience: 'user',
      category: 'coordination',
      exchangeId,
      ...(tagged ? { continuousRunId: runId, continuousReservationId: `res-${exchangeId}` } : {}),
      text: 'Migration write check',
    }, t0 + 1_000)
    await h1.ctx.dispose()

    const h2 = await startHost(t, { home })
    await h2.rt.continuousReconcileTick('driver')
    const row = h2.rt.coordination.getContinuousExchange(exchangeId)
    assert.equal(row?.charged, true, `${label}: migration must record the charge`)
    assert.equal(row?.legacyIncluded, true, `${label}: migration must mark the exchange legacy-included`)
    await h2.ctx.dispose()
  }
})

test('52. W76-02: consumed deliver_to:user request frees its reservation slot for the next delegation during a held sender flush', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-continuous-w7602-flush-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(seedState()))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))

  const h1 = await startHost(t, { home })
  await h1.tool('continuous_run', {
    action: 'start',
    title: 'Flush-held budget',
    objective: 'Second delegation admitted while first flush is held',
    acceptance: 'Done',
    max_total_turns: 2,
    stages: [{ id: 'S1', title: 'S1', acceptance: 'Done' }],
  }, 'driver')

  let enteredFlush
  const flushEntered = new Promise(resolve => { enteredFlush = resolve })
  let releaseFlush
  const flushGate = new Promise(resolve => { releaseFlush = resolve })
  const origFlush = h1.ctx.sessions.flush
  let holdOnce = true
  h1.ctx.sessions.flush = async (...args) => {
    if (holdOnce) {
      holdOnce = false
      enteredFlush()
      await flushGate
    }
    return await origFlush(...args)
  }

  const firstDeleg = h1.tool('delegate_work', {
    to: 'Planner',
    goal: 'First request',
    deliver_to: 'user',
    task_category: 'coordination',
  }, 'driver')
  await flushEntered
  const sentCall = h1.agentOf('planner').calls[0]
  assert.ok(sentCall)

  // Planner consumes the first request while the sender flush is still held.
  h1.emit('planner', 'user/message', { source: sentCall.source, content: sentCall.content })

  // The second delegation must still be admitted: the consumed exchange no longer
  // occupies a reservation slot.
  await h1.tool('delegate_work', {
    to: 'Reviewer',
    goal: 'Second request',
    deliver_to: 'user',
    task_category: 'review',
  }, 'driver')
  assert.equal(h1.rt.botOf('driver').continuous.totalTurns, 2)
  assert.equal(h1.agentOf('reviewer').calls.length, 1)

  releaseFlush()
  await firstDeleg
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(h1.rt.botOf('driver').continuous.totalTurns, 2, 'releasing the held flush must not double-charge')
  assert.equal(h1.agentOf('planner').calls.length, 1)
  await h1.ctx.dispose()
})

test('53. W53-02: legacy request older than retained pastContinuous history is held, not replayed; later normal chat replays', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-continuous-w5302-truncated-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(seedState()))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))

  const h1 = await startHost(t, { home })
  const startRun = () => h1.tool('continuous_run', {
    action: 'start',
    title: 'Cycle run',
    objective: 'Cycle run',
    acceptance: 'Done',
    stages: [{ id: 'S1', title: 'S1', acceptance: 'Done' }],
  }, 'driver')
  const stopRun = () => h1.tool('continuous_run', { action: 'stop', reason: 'cycle' }, 'driver')
  await startRun()
  // An unread legacy deliver_to:user request from the first run's era.
  h1.rt.coordination.upsertDelivery('planner', {
    fromId: 'driver',
    fromName: 'Driver',
    toId: 'planner',
    role: 'request',
    audience: 'user',
    category: 'coordination',
    exchangeId: 'ex-expired-run-request',
    text: 'Request from the expired run',
  }, Date.now() - 120_000)
  await stopRun()
  // Six more runs push the first run outside the five retained pastContinuous entries.
  for (let i = 0; i < 6; i += 1) {
    await startRun()
    await stopRun()
  }
  const bot = h1.rt.botOf('driver')
  assert.equal((bot.pastContinuous?.length ?? 0) >= 5, true, 'pastContinuous must be at retention cap')
  assert.equal(bot.pastContinuousTruncated === true || (bot.pastContinuous?.length ?? 0) >= 5, true)
  // Positive control: a normal-chat request created after the sixth run.
  h1.rt.coordination.upsertDelivery('planner', {
    fromId: 'driver',
    fromName: 'Driver',
    toId: 'planner',
    role: 'request',
    category: 'coordination',
    exchangeId: 'ex-post-truncation-chat',
    text: 'Normal chat after truncation',
  }, Date.now())
  await h1.ctx.dispose()

  const h2 = await startHost(t, { home, captureResume: true, sessionEvents: () => [] })
  await h2.resumeFn()
  await h2.waitUntil(() => h2.agentOf('planner').calls.length >= 1)
  await new Promise(resolve => setTimeout(resolve, 40))
  const calls = h2.agentOf('planner').calls
  assert.equal(calls.some(c => c.source?.exchangeId === 'ex-expired-run-request'), false, 'expired-run request must not wake Planner')
  assert.equal(calls.some(c => c.source?.exchangeId === 'ex-post-truncation-chat'), true, 'post-truncation normal chat must replay')
  assert.equal(h2.rt.coordination.listHeldDeliveries().some(d => d.exchangeId === 'ex-expired-run-request'), true, 'ambiguous expired-run request must be visibly held')
  await h2.ctx.dispose()
})

test('54. W76-03: held ambiguous request withdraws live inbox copies and stays held against later receipts', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-continuous-w7603-withdraw-'))
  const tDraft = Date.now() - 120_000
  const tDraftNormal = tDraft + 1_000
  const tStart = tDraft + 5_000
  const tPausedCont = tStart + 50_000
  const rotatedEvents = Array.from({ length: 50 }, (_, idx) => ({
    at: tStart + 15_000 + idx * 1_000,
    kind: 'work_progress',
    stageId: 'S1',
    tool: 'bash',
  }))
  const seed = seedState()
  seed.bots.driver.continuous = {
    id: 'run_legacy_paused_65',
    title: 'Paused 30489bf run with >50 events',
    objective: 'Never wake paused continuous request or drop ambiguous draft request',
    acceptance: 'Done',
    status: 'paused',
    gates: ['merge'],
    notify: 'milestones',
    stages: [{ id: 'S1', title: 'S1', acceptance: 'Done', status: 'active', reworks: 0, progressCount: 65, evidence: null, passedAt: null, workRefs: [] }],
    current: 0,
    totalTurns: 1,
    maxTotalTurns: 5,
    maxReworksPerStage: 3,
    stallTimeoutMs: 600_000,
    maxRecoveryAttempts: 3,
    recoveryAttempts: 0,
    lastProgressAt: tPausedCont,
    lastNudgeAt: null,
    pendingGate: null,
    openWorks: [],
    revision: 70,
    createdAt: tDraft,
    updatedAt: tStart + 65_000,
    events: rotatedEvents,
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))

  const priorPart = {
    id: 'planner-part-1',
    status: 'idle',
    session: { id: 'planner-part-1' },
    inbox: {
      nextStep: [],
      nextTurn: [],
      remove(id) {
        for (const list of [this.nextStep, this.nextTurn]) {
          const at = list.findIndex(message => message.id === id)
          if (at !== -1) { list.splice(at, 1); return true }
        }
        return false
      },
    },
  }

  const h1 = await startHost(t, { home })
  h1.rt.coordination.upsertDelivery('planner', {
    fromId: 'driver',
    fromName: 'Driver',
    toId: 'planner',
    role: 'request',
    audience: 'user',
    category: 'coordination',
    exchangeId: 'ex-ambiguous-draft-normal',
    receiptSessions: ['planner-part-1'],
    text: 'Draft-phase normal chat request',
  }, tDraftNormal)
  await h1.ctx.dispose()

  const h2 = await startHost(t, { home, captureResume: true, sessionEvents: () => [], liveAgents: [priorPart] })
  // Live copies of the ambiguous request sit in Planner's current inbox and a prior part.
  const liveSource = { kind: 'bot', form: 'relay', role: 'request', exchangeId: 'ex-ambiguous-draft-normal', senderSessionId: 'driver', senderName: 'Driver', audience: 'user' }
  h2.agentOf('planner').inbox.nextTurn.push({ id: 'live-held-1', source: liveSource })
  priorPart.inbox.nextTurn.push({ id: 'live-held-2', source: { ...liveSource } })
  let flushes = 0
  const origFlush = h2.ctx.sessions.flush
  h2.ctx.sessions.flush = async (...args) => { flushes += 1; return origFlush(...args) }

  await h2.resumeFn()
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(h2.rt.coordination.deliveryStatus('ex-ambiguous-draft-normal'), 'held')
  assert.equal(h2.rt.coordination.listHeldDeliveries().some(d => d.exchangeId === 'ex-ambiguous-draft-normal'), true)
  assert.equal(h2.agentOf('planner').inbox.nextTurn.length + h2.agentOf('planner').inbox.nextStep.length, 0, 'live inbox copies must be withdrawn')
  assert.equal(priorPart.inbox.nextTurn.length + priorPart.inbox.nextStep.length, 0, 'prior part copies must be withdrawn')
  assert.equal(flushes > 0, true, 'withdrawal must flush the Session')
  assert.equal(h2.agentOf('planner').calls.length, 0)

  // A later ordinary user/message receipt must not flip the held row to consumed.
  h2.emit('planner', 'user/message', {
    source: { kind: 'bot', role: 'request', exchangeId: 'ex-ambiguous-draft-normal', senderSessionId: 'driver' },
    content: [{ type: 'text', text: '[Driver]\nlate receipt' }],
  })
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(h2.rt.coordination.deliveryStatus('ex-ambiguous-draft-normal'), 'held', 'held delivery must never become consumed')
  await h2.ctx.dispose()
})

test('55. W64-01: repeated replay checks while state.json flush is held never mark a new charge saved prematurely', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-continuous-w6401-'))
  const crashCopy = mkdtempSync(join(tmpdir(), 'ds-bot-continuous-w6401-crash-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(seedState()))
  t.after(() => {
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    rmSync(crashCopy, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  const h1 = await startHost(t, { home })
  await h1.tool('continuous_run', {
    action: 'start',
    title: 'One-turn crash boundary',
    objective: 'Do not lose consumed turn on crash before state.json writes',
    acceptance: 'Done',
    max_total_turns: 1,
    stages: [{ id: 'S1', title: 'S1', acceptance: 'Done' }],
  }, 'driver')
  await h1.rt.save({ required: true })

  // Hold the sender flush while Planner consumes the first request.
  let releaseFlush
  const origFlush = h1.ctx.sessions.flush
  h1.ctx.sessions.flush = () => new Promise(resolve => { releaseFlush = () => resolve(origFlush()) })

  const delegatePromise = h1.tool('delegate_work', {
    to: 'Planner',
    goal: 'First turn within 1-turn budget',
    task_category: 'coordination',
  }, 'driver')
  await h1.waitUntil(() => h1.agentOf('planner').calls.length >= 1)
  const ex1 = h1.agentOf('planner').calls[0].source.exchangeId

  // Planner consumes ex1 while delegate_work is still waiting on sender flush.
  h1.emit('planner', 'turn/start', { turn: 1 })
  h1.emit('planner', 'user/message', {
    source: h1.agentOf('planner').calls[0].source,
    content: h1.agentOf('planner').calls[0].content,
  })
  h1.emit('planner', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  // Hold rt.save so state.json on disk still records totalTurns=0.
  let releaseSave
  const origSave = h1.rt.save
  h1.rt.save = () => new Promise(resolve => { releaseSave = () => resolve(origSave()) })

  const runId = h1.rt.botOf('driver').continuous.id
  const replayArgs = { fromId: 'driver', toId: 'planner', role: 'request', exchangeId: ex1, continuousRunId: runId }
  // Two replay checks run reconcileDurableContinuousExchanges twice before state.json flushes.
  h1.rt.continuousVerifyReplay(replayArgs)
  h1.rt.continuousVerifyReplay(replayArgs)

  const rowBeforeFlush = h1.rt.coordination.getContinuousExchange(ex1)
  assert.equal(rowBeforeFlush?.charged, true)
  assert.equal(rowBeforeFlush?.stateSaved, false, 'new charge must not be marked stateSaved before state.json actually writes')
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).bots.driver.continuous.totalTurns, 0)

  // Snapshot state.json + SQLite (including WAL/SHM) at the pre-flush crash boundary.
  for (const name of ['state.json', 'coordination.sqlite', 'coordination.sqlite-wal', 'coordination.sqlite-shm']) {
    if (existsSync(join(home, name))) copyFileSync(join(home, name), join(crashCopy, name))
  }

  // Release the held flushes on h1 so cleanup completes cleanly.
  h1.rt.save = origSave
  releaseSave?.()
  releaseFlush?.()
  await delegatePromise
  await h1.rt.save({ required: true })
  assert.equal(h1.rt.coordination.getContinuousExchange(ex1)?.stateSaved, true, 'real state.json write marks the charge saved')
  await h1.ctx.dispose()

  // Restart from the pre-flush crash copy: must restore totalTurns=1 and refuse Reviewer.
  const h2 = await startHost(t, { home: crashCopy, captureResume: true, sessionEvents: () => [] })
  assert.equal(h2.rt.botOf('driver').continuous.totalTurns, 1, 'restart must restore the consumed turn from SQLite')
  await assert.rejects(
    () => h2.tool('delegate_work', {
      to: 'Reviewer',
      goal: 'Should exceed 1-turn budget after restart',
      task_category: 'review',
    }, 'driver'),
    /maxTotalTurns|budget_exhausted|waiting_gate/i,
  )
  assert.equal(h2.agentOf('reviewer').calls.length, 0, 'Reviewer must not wake on an exhausted 1-turn budget')
  await h2.ctx.dispose()
})

test('56. W76-03 & W80-01: DSH discard events keep durable holds intact and a failed flush still withdraws other parts and retries', async (t) => {
  const tDraft = Date.now() - 120_000
  const tDraftNormal = tDraft + 5_000
  const tStart = tDraft + 10_000
  const rotatedEvents = Array.from({ length: 50 }, (_, idx) => ({ at: tStart + 15_000 + idx * 1_000, kind: 'stage_progress', stageId: 'S1' }))
  const makeFixture = (prefix) => {
    const home = mkdtempSync(join(tmpdir(), prefix))
    t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
    const seed = seedState()
    seed.bots.driver.continuous = {
      id: 'run_w7603_discard_hold',
      title: 'Rotated-events paused run',
      objective: 'Hold ambiguous draft-phase delivery',
      acceptance: 'Done',
      status: 'paused',
      gates: ['merge'],
      notify: 'milestones',
      stages: [{ id: 'S1', title: 'S1', acceptance: 'Done', status: 'active', reworks: 0, progressCount: 0, evidence: null, passedAt: null, workRefs: [] }],
      current: 0,
      totalTurns: 1,
      maxTotalTurns: 5,
      maxReworksPerStage: 3,
      stallTimeoutMs: 600_000,
      maxRecoveryAttempts: 3,
      recoveryAttempts: 0,
      lastProgressAt: tStart + 65_000,
      lastNudgeAt: null,
      pendingGate: null,
      openWorks: [],
      revision: 70,
      createdAt: tDraft,
      updatedAt: tStart + 65_000,
      events: rotatedEvents,
    }
    writeFileSync(join(home, 'state.json'), JSON.stringify(seed))
    return home
  }

  // Case A (W76-03): real DSH inbox removal emits agent/inbox/discarded synchronously.
  const homeA = makeFixture('ds-bot-continuous-w7603-discard-')
  const h1a = await startHost(t, { home: homeA })
  h1a.rt.coordination.upsertDelivery('planner', {
    fromId: 'driver',
    fromName: 'Driver',
    toId: 'planner',
    role: 'request',
    audience: 'user',
    category: 'coordination',
    exchangeId: 'ex-held-discard',
    receiptSessions: ['planner-part-1'],
    text: 'Ambiguous held request with discard event',
  }, tDraftNormal)
  await h1a.ctx.dispose()

  const makeEmittingInbox = (ctx, agentRef) => {
    const nextStep = []
    const nextTurn = []
    return {
      nextStep,
      nextTurn,
      remove(id) {
        for (const list of [nextStep, nextTurn]) {
          const at = list.findIndex(message => message.id === id)
          if (at !== -1) {
            const [removed] = list.splice(at, 1)
            for (const fn of ctx.listeners.get('agent/inbox/discarded') ?? []) {
              fn({ agent: agentRef(), message: removed })
            }
            return true
          }
        }
        return false
      },
    }
  }

  let priorPartA
  const h2a = await startHost(t, {
    home: homeA,
    captureResume: true,
    sessionEvents: () => [],
  })
  priorPartA = { id: 'planner-part-1', status: 'idle', session: { id: 'planner-part-1' } }
  priorPartA.inbox = makeEmittingInbox(h2a.ctx, () => priorPartA)
  const currAgentA = h2a.agentOf('planner')
  currAgentA.inbox = makeEmittingInbox(h2a.ctx, () => currAgentA)
  h2a.ctx.agents = new Map([['planner', currAgentA], ['planner-part-1', priorPartA]])
  const srcA = { kind: 'bot', form: 'relay', role: 'request', exchangeId: 'ex-held-discard', senderSessionId: 'driver', senderName: 'Driver', audience: 'user' }
  currAgentA.inbox.nextTurn.push({ id: 'msg-curr', source: srcA })
  priorPartA.inbox.nextTurn.push({ id: 'msg-old', source: { ...srcA } })

  await h2a.resumeFn()
  await h2a.waitUntil(() => currAgentA.inbox.nextTurn.length === 0 && priorPartA.inbox.nextTurn.length === 0)
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(currAgentA.inbox.nextTurn.length, 0)
  assert.equal(priorPartA.inbox.nextTurn.length, 0)
  assert.equal(h2a.rt.coordination.deliveryStatus('ex-held-discard'), 'held', 'host-initiated withdrawal must preserve durable held status even when DSH emits agent/inbox/discarded')
  assert.equal(h2a.rt.coordination.listHeldDeliveries().some(d => d.exchangeId === 'ex-held-discard'), true)
  await h2a.ctx.dispose()

  // Case B (W80-01): failing only the first session flush still withdraws the second part and retains the failed flush for retry.
  const homeB = makeFixture('ds-bot-continuous-w8001-flush-')
  const h1b = await startHost(t, { home: homeB })
  h1b.rt.coordination.upsertDelivery('planner', {
    fromId: 'driver',
    fromName: 'Driver',
    toId: 'planner',
    role: 'request',
    audience: 'user',
    category: 'coordination',
    exchangeId: 'ex-held-flush-fail',
    receiptSessions: ['planner-part-1'],
    text: 'Ambiguous held request with first flush failure',
  }, tDraftNormal)
  await h1b.ctx.dispose()

  const h2b = await startHost(t, { home: homeB, captureResume: true, sessionEvents: () => [] })
  const priorPartB = { id: 'planner-part-1', status: 'idle', session: { id: 'planner-part-1' } }
  priorPartB.inbox = makeEmittingInbox(h2b.ctx, () => priorPartB)
  const currAgentB = h2b.agentOf('planner')
  currAgentB.inbox = makeEmittingInbox(h2b.ctx, () => currAgentB)
  h2b.ctx.agents = new Map([['planner', currAgentB], ['planner-part-1', priorPartB]])
  const srcB = { kind: 'bot', form: 'relay', role: 'request', exchangeId: 'ex-held-flush-fail', senderSessionId: 'driver', senderName: 'Driver', audience: 'user' }
  currAgentB.inbox.nextTurn.push({ id: 'msg-curr-b', source: srcB })
  priorPartB.inbox.nextTurn.push({ id: 'msg-old-b', source: { ...srcB } })

  let failFirst = true
  const flushedSessions = []
  h2b.ctx.sessions.flush = async (session) => {
    if (session?.id === 'planner' && failFirst) {
      failFirst = false
      throw new Error('simulated first flush failure')
    }
    flushedSessions.push(session?.id)
  }

  await h2b.resumeFn()
  await h2b.waitUntil(() => currAgentB.inbox.nextTurn.length === 0 && priorPartB.inbox.nextTurn.length === 0 && flushedSessions.includes('planner-part-1'))
  assert.equal(currAgentB.inbox.nextTurn.length, 0, 'first part copy must be removed')
  assert.equal(priorPartB.inbox.nextTurn.length, 0, 'second part copy must still be withdrawn despite first flush error')
  assert.equal(flushedSessions.includes('planner-part-1'), true, 'second part must be flushed immediately')
  assert.equal(h2b.rt.coordination.deliveryStatus('ex-held-flush-fail'), 'held')

  // Retry succeeds once the first flush stops failing.
  const retriedOk = await h2b.rt.flushPendingWithdrawals()
  assert.equal(retriedOk, true)
  assert.equal(flushedSessions.includes('planner'), true, 'failed first flush must be retained and retried')
  await h2b.ctx.dispose()
})

test('57. W53-02: fresh host with 6 untruncated cycles (5 archived + 1 current) replays a provably ordinary request before run 1', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-continuous-w5302-untruncated-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(seedState()))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))

  const h1 = await startHost(t, { home })
  const tOrdinary = Date.now() - 10_000
  h1.rt.coordination.upsertDelivery('planner', {
    fromId: 'driver',
    fromName: 'Driver',
    toId: 'planner',
    role: 'request',
    audience: 'user',
    category: 'coordination',
    exchangeId: 'ex-ordinary-before-6-runs',
    text: 'Provably ordinary request before first continuous run',
  }, tOrdinary)

  // Run 6 full start/stop cycles: 5 archived in pastContinuous + 1 current, zero runs evicted.
  for (let i = 1; i <= 6; i += 1) {
    await h1.tool('continuous_run', {
      action: 'start',
      title: `Fresh run ${i}`,
      objective: `Cycle ${i}`,
      acceptance: 'Done',
      stages: [{ id: 'S1', title: 'S1', acceptance: 'Done' }],
    }, 'driver')
    await h1.tool('continuous_run', { action: 'stop', reason: `Done ${i}` }, 'driver')
  }
  const driver1 = h1.rt.botOf('driver')
  assert.equal(driver1.pastContinuous?.length, 5)
  assert.equal(driver1.pastContinuousTruncated, false, '6 cycles keep all 6 runs accounted for without truncation')
  await h1.rt.save({ required: true })
  await h1.ctx.dispose()

  const h2 = await startHost(t, { home, captureResume: true, sessionEvents: () => [] })
  await h2.resumeFn()
  await h2.waitUntil(() => h2.agentOf('planner').calls.length >= 1)
  assert.equal(h2.agentOf('planner').calls.length, 1, 'provably ordinary request must replay when no run was evicted')
  assert.equal(h2.agentOf('planner').calls[0].source.exchangeId, 'ex-ordinary-before-6-runs')

  // Starting a 7th cycle evicts run 1 and flips pastContinuousTruncated to true.
  await h2.tool('continuous_run', {
    action: 'start',
    title: 'Fresh run 7',
    objective: 'Cycle 7 evicts run 1',
    acceptance: 'Done',
    stages: [{ id: 'S1', title: 'S1', acceptance: 'Done' }],
  }, 'driver')
  assert.equal(h2.rt.botOf('driver').pastContinuousTruncated, true)
  await h2.ctx.dispose()
})

// ---- #W83 repair round (CM-9DCF-01..05) -------------------------------------------------
// A paused run whose draft-phase delivery is held (ambiguous ownership) gives every test
// below a durable delivery row to replay and withdraw.
const w83HeldHome = (t, prefix) => {
  const tDraft = Date.now() - 120_000
  const tStart = tDraft + 10_000
  const home = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const seed = seedState()
  seed.bots.driver.continuous = {
    id: 'run_w83_held',
    title: 'Held delivery run',
    objective: 'Hold ambiguous draft-phase delivery',
    acceptance: 'Done',
    status: 'paused',
    gates: ['merge'],
    notify: 'milestones',
    stages: [{ id: 'S1', title: 'S1', acceptance: 'Done', status: 'active', reworks: 0, progressCount: 0, evidence: null, passedAt: null, workRefs: [] }],
    current: 0,
    totalTurns: 1,
    maxTotalTurns: 5,
    maxReworksPerStage: 3,
    stallTimeoutMs: 600_000,
    maxRecoveryAttempts: 3,
    recoveryAttempts: 0,
    lastProgressAt: tStart + 65_000,
    lastNudgeAt: null,
    pendingGate: null,
    openWorks: [],
    revision: 70,
    createdAt: tDraft,
    updatedAt: tStart + 65_000,
    events: Array.from({ length: 50 }, (_, idx) => ({ at: tStart + 15_000 + idx * 1_000, kind: 'stage_progress', stageId: 'S1' })),
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed))
  return { home, queuedAt: tDraft + 5_000 }
}

const w83EmittingInbox = (ctx, agentRef) => {
  const nextStep = []
  const nextTurn = []
  return {
    nextStep,
    nextTurn,
    remove(id) {
      for (const list of [nextStep, nextTurn]) {
        const at = list.findIndex(message => message.id === id)
        if (at !== -1) {
          const [removed] = list.splice(at, 1)
          for (const fn of ctx.listeners.get('agent/inbox/discarded') ?? []) fn({ agent: agentRef(), message: removed })
          return true
        }
      }
      return false
    },
  }
}

const w83Delivery = (exchangeId, extra = {}) => ({
  fromId: 'driver',
  fromName: 'Driver',
  toId: 'planner',
  role: 'request',
  audience: 'user',
  category: 'coordination',
  exchangeId,
  receiptSessions: ['planner-part-1'],
  text: `Delivery ${exchangeId}`,
  ...extra,
})

const w83Src = (exchangeId, extra = {}) => ({ kind: 'bot', form: 'relay', role: 'request', exchangeId, senderSessionId: 'driver', senderName: 'Driver', audience: 'user', ...extra })

// Two physical parts: `planner` (current) and `planner-part-1`, each holding one copy of the exchange.
const w83TwoParts = (h, exchangeId) => {
  const prior = { id: 'planner-part-1', status: 'idle', session: { id: 'planner-part-1' } }
  prior.inbox = w83EmittingInbox(h.ctx, () => prior)
  const current = h.agentOf('planner')
  current.inbox = w83EmittingInbox(h.ctx, () => current)
  h.ctx.agents = new Map([['planner', current], ['planner-part-1', prior]])
  current.inbox.nextTurn.push({ id: `cur-${exchangeId}`, source: w83Src(exchangeId) })
  prior.inbox.nextTurn.push({ id: `old-${exchangeId}`, source: w83Src(exchangeId) })
  return { current, prior }
}

test('58. CM-9DCF-01: every receipt part loses its live copy before the first session flush is awaited', async (t) => {
  const { home, queuedAt } = w83HeldHome(t, 'ds-bot-continuous-cm9dcf01-')
  const h1 = await startHost(t, { home })
  h1.rt.coordination.upsertDelivery('planner', w83Delivery('ex-cm01'), queuedAt)
  await h1.ctx.dispose()

  const h2 = await startHost(t, { home, captureResume: true, sessionEvents: () => [] })
  const { current, prior } = w83TwoParts(h2, 'ex-cm01')
  let release
  const gate = new Promise(resolve => { release = resolve })
  const flushStarted = []
  h2.ctx.sessions.flush = async (session) => {
    flushStarted.push(session?.id)
    await gate
  }
  const resuming = h2.resumeFn()
  await h2.waitUntil(() => flushStarted.length > 0)
  assert.ok(flushStarted.length > 0, 'a withdrawal flush must have started')
  assert.equal(current.inbox.nextTurn.length, 0, 'current part copy is gone')
  assert.equal(prior.inbox.nextTurn.length, 0, 'prior part copy must be removed before the first flush finishes, not after it')
  release()
  await resuming
  await h2.ctx.dispose()
})

test('59. CM-9DCF-02: a failed withdrawal flush survives a restart and is swept at startup', async (t) => {
  const { home, queuedAt } = w83HeldHome(t, 'ds-bot-continuous-cm9dcf02-')
  const h1 = await startHost(t, { home })
  h1.rt.coordination.upsertDelivery('planner', w83Delivery('ex-cm02'), queuedAt)
  await h1.ctx.dispose()

  const h2 = await startHost(t, { home, captureResume: true, sessionEvents: () => [] })
  w83TwoParts(h2, 'ex-cm02')
  let failedFlushes = 0
  h2.ctx.sessions.flush = async () => { failedFlushes += 1; throw new Error('disk full') }
  await h2.resumeFn()
  await h2.waitUntil(() => failedFlushes >= 2)
  assert.ok(failedFlushes >= 2, 'both parts must have attempted (and failed) their flush')
  assert.equal(h2.rt.coordination.deliveryStatus('ex-cm02'), 'held')
  // Crash: the in-memory retry map is gone with the process; the failed flush must not be forgotten.
  await h2.ctx.dispose()

  const h3 = await startHost(t, { home, captureResume: true, sessionEvents: () => [] })
  const flushed = []
  h3.ctx.sessions.flush = async (session) => { flushed.push(session?.id) }
  await h3.resumeFn()
  await h3.waitUntil(() => flushed.length > 0)
  assert.ok(flushed.includes('planner'), `startup must retry the flush that failed before the crash (flushed: ${flushed})`)
  await h3.ctx.dispose()
})

test('60. CM-9DCF-03: a silent or dropped replay withdraws live copies before its durable row is forgotten', async (t) => {
  const { home, queuedAt } = w83HeldHome(t, 'ds-bot-continuous-cm9dcf03-')
  const h1 = await startHost(t, { home })
  h1.rt.coordination.upsertDelivery('planner', w83Delivery('ex-cm03', { role: 'note', wake: false }), queuedAt)
  await h1.ctx.dispose()

  const h2 = await startHost(t, { home, captureResume: true, sessionEvents: () => [] })
  const { current, prior } = w83TwoParts(h2, 'ex-cm03')
  current.inbox.nextTurn[0].source = w83Src('ex-cm03', { role: 'note' })
  prior.inbox.nextTurn[0].source = w83Src('ex-cm03', { role: 'note' })
  let release
  const gate = new Promise(resolve => { release = resolve })
  let flushing = false
  h2.ctx.sessions.flush = async () => { flushing = true; await gate }
  const resuming = h2.resumeFn()
  await h2.waitUntil(() => flushing)
  assert.equal(flushing, true, 'the withdrawal must flush its sessions')
  assert.notEqual(h2.rt.coordination.deliveryStatus('ex-cm03'), undefined, 'the durable row must outlive the unfinished withdrawal')
  release()
  await resuming
  assert.equal(current.inbox.nextTurn.length, 0, 'current part copy withdrawn')
  assert.equal(prior.inbox.nextTurn.length, 0, 'prior part copy withdrawn')
  await h2.ctx.dispose()
})

test('61. CM-9DCF-04: a receipt recorded while the history is read stops the second enqueue', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-continuous-cm9dcf04-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(seedState()))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const h1 = await startHost(t, { home })
  h1.rt.coordination.upsertDelivery('planner', w83Delivery('ex-cm04', { receiptSessions: undefined }), Date.now() - 10_000)
  await h1.ctx.dispose()

  let h2
  let consumedDuringRead = false
  h2 = await startHost(t, {
    home,
    captureResume: true,
    sessionEvents: () => {
      // The recipient takes the message up while the history is being read.
      if (!consumedDuringRead && h2 !== undefined) {
        consumedDuringRead = true
        h2.emit('planner', 'user/message', { source: w83Src('ex-cm04'), content: [{ type: 'text', text: 'x' }] })
      }
      return []
    },
  })
  await h2.resumeFn()
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(consumedDuringRead, true, 'the history read must have run')
  assert.equal(h2.rt.coordination.deliveryStatus('ex-cm04'), 'consumed')
  assert.equal(h2.agentOf('planner').calls.length, 0, 'a consumed delivery must not be enqueued again')
  await h2.ctx.dispose()
})

test('62. CM-9DCF-05: a replayed run-ID-less subagent notice is settled once, by message id', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-continuous-cm9dcf05-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(seedState()))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const sub = { id: 'sub-cm05', status: 'running', session: { id: 'sub-cm05', header: { origin: 'subagent', parentSession: 'driver' } } }
  const h = await startHost(t, { home, liveAgents: [sub] })
  await h.tool('continuous_run', {
    action: 'start',
    title: 'Replayed notice',
    objective: 'A replayed settlement notice counts once',
    acceptance: 'Done',
    stall_timeout_ms: 60_000,
    stages: [{ id: 'S1', title: 'S1', acceptance: 'Done' }],
  }, 'driver')
  for (const fn of h.ctx.listeners.get('subagent/start') ?? []) fn.call({ session: { id: 'driver' } }, { id: 'sub-cm05', runId: 'r-cm05' })
  let settled = 0
  const original = h.rt.continuousSettled
  h.rt.continuousSettled = (...args) => { settled += 1; return original?.(...args) }
  const notice = {
    id: 'notice-cm05',
    source: { kind: 'subagent-settled', form: 'notice', senderSessionId: 'sub-cm05', stopReason: 'completed', summary: 'Background subagent sub-cm05 finished.' },
    content: [{ type: 'text', text: 'Background subagent sub-cm05 finished.' }],
  }
  h.emit('driver', 'user/message', notice)
  h.emit('driver', 'user/message', notice)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(settled, 1, 'the replay of the same notice message must not settle the subagent a second time')
  await h.ctx.dispose()
})

// ---- #W102 design pass (CM-9DCF-02..05, W99-01..03) -------------------------------------
const w102PlainHome = (t, prefix) => {
  const home = mkdtempSync(join(tmpdir(), prefix))
  writeFileSync(join(home, 'state.json'), JSON.stringify(seedState()))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  return home
}
const w102Consumed = exchangeId => sid => (sid === 'planner'
  ? [{ type: 'user/message', data: { source: w83Src(exchangeId) } }]
  : [])
const w102Copies = (agent, exchangeId) => [...agent.inbox.nextStep, ...agent.inbox.nextTurn].filter(m => m.source?.exchangeId === exchangeId).length

test('63. CM-9DCF-02: a restored stale copy is removed before the startup retry flushes its Session', async (t) => {
  const { home, queuedAt } = w83HeldHome(t, 'ds-bot-continuous-cm9dcf02b-')
  const h1 = await startHost(t, { home })
  h1.rt.coordination.upsertDelivery('planner', w83Delivery('ex-cm02b'), queuedAt)
  await h1.ctx.dispose()

  const h2 = await startHost(t, { home, captureResume: true, sessionEvents: () => [] })
  w83TwoParts(h2, 'ex-cm02b')
  let failed = 0
  h2.ctx.sessions.flush = async () => { failed += 1; throw new Error('disk full') }
  await h2.resumeFn()
  await h2.waitUntil(() => failed >= 2)
  await h2.ctx.dispose()

  // The restarted Session reloads its last persisted inbox, consumed message included.
  const h3 = await startHost(t, { home, captureResume: true, sessionEvents: () => [] })
  const { current, prior } = w83TwoParts(h3, 'ex-cm02b')
  const agents = { planner: current, 'planner-part-1': prior }
  const seen = []
  h3.ctx.sessions.flush = async (session) => { seen.push({ id: session?.id, copies: w102Copies(agents[session?.id], 'ex-cm02b') }) }
  await h3.resumeFn()
  await h3.waitUntil(() => seen.some(s => s.id === 'planner-part-1'))
  assert.ok(seen.some(s => s.id === 'planner-part-1'), 'the prior part must be flushed at startup')
  assert.deepEqual(seen.filter(s => s.copies > 0), [], 'no flush may persist an inbox that still holds the withdrawn message')
  await h3.ctx.dispose()
})

test('64. W99-01: an older flush finishing cannot clear a newer withdrawal on the same Session', async (t) => {
  const home = w102PlainHome(t, 'ds-bot-continuous-w9901-')
  const h1 = await startHost(t, { home })
  h1.rt.coordination.upsertDelivery('planner', w83Delivery('ex-a'), Date.now() - 10_000)
  h1.rt.coordination.upsertDelivery('planner', w83Delivery('ex-b'), Date.now() - 9_000)
  await h1.ctx.dispose()

  const h2 = await startHost(t, { home, captureResume: true, sessionEvents: w102Consumed('ex-a') })
  const { current, prior } = w83TwoParts(h2, 'ex-a')
  current.inbox.nextTurn.push({ id: 'cur-ex-b', source: w83Src('ex-b') })
  prior.inbox.nextTurn.push({ id: 'old-ex-b', source: w83Src('ex-b') })
  const flushCalls = []
  let mode = 'fail'
  let olderTaken = false
  let olderStarted
  const started = new Promise(resolve => { olderStarted = resolve })
  let releaseOlder
  const gate = new Promise(resolve => { releaseOlder = resolve })
  h2.ctx.sessions.flush = async (session) => {
    flushCalls.push({ id: session?.id, mode })
    if (mode === 'fail') throw new Error('disk full')
    if (mode === 'older' && session?.id === 'planner-part-1') {
      if (!olderTaken) {
        olderTaken = true
        olderStarted()
        await gate
        return
      }
      throw new Error('the newer flush fails')
    }
  }
  await h2.resumeFn()
  await h2.waitUntil(() => flushCalls.some(c => c.id === 'planner-part-1'))
  assert.ok(flushCalls.some(c => c.id === 'planner-part-1'), 'the first withdrawal must try its flush')

  mode = 'older'
  const older = h2.rt.flushPendingWithdrawals()
  await started
  // While the older flush is in flight the recipient reads b; its other copy is withdrawn, and that flush fails.
  h2.emit('planner', 'user/message', { source: w83Src('ex-b'), content: [{ type: 'text', text: 'b' }] })
  assert.equal(w102Copies(prior, 'ex-b'), 0, 'the sibling copy of b is withdrawn')
  releaseOlder()
  await older
  await h2.waitUntil(() => flushCalls.filter(c => c.mode === 'older' && c.id === 'planner-part-1').length >= 2)

  mode = 'ok'
  const before = flushCalls.length
  const ok = await h2.rt.flushPendingWithdrawals()
  assert.equal(ok, true)
  assert.ok(flushCalls.slice(before).some(c => c.id === 'planner-part-1'), 'the newer withdrawal of b must still be pending after the older flush succeeded')
  await h2.ctx.dispose()
})

test('65. W99-02: a Session that cannot be resolved keeps its retry record and reports failure', async (t) => {
  const { home, queuedAt } = w83HeldHome(t, 'ds-bot-continuous-w9902-')
  const h1 = await startHost(t, { home })
  h1.rt.coordination.upsertDelivery('planner', w83Delivery('ex-w9902'), queuedAt)
  await h1.ctx.dispose()
  const h2 = await startHost(t, { home, captureResume: true, sessionEvents: () => [] })
  w83TwoParts(h2, 'ex-w9902')
  let failed = 0
  h2.ctx.sessions.flush = async () => { failed += 1; throw new Error('disk full') }
  await h2.resumeFn()
  await h2.waitUntil(() => failed >= 2)
  await h2.ctx.dispose()
  const journal = join(home, 'withdrawal-flushes.json')
  assert.equal(existsSync(journal), true, 'the failed flushes are on record')

  let unavailable = true
  const h3 = await startHost(t, { home, failResolve: () => unavailable })
  const flushed = []
  h3.ctx.sessions.flush = async (session) => { flushed.push(session?.id) }
  assert.equal(await h3.rt.flushPendingWithdrawals(), false, 'an unresolved Session is not a successful flush')
  assert.equal(existsSync(journal), true, 'the retry record must survive an unresolved Session')
  assert.deepEqual(flushed, [], 'nothing was flushed')
  unavailable = false
  assert.equal(await h3.rt.flushPendingWithdrawals(), true)
  assert.ok(flushed.includes('planner'), 'the Session is flushed once it resolves')
  await h3.ctx.dispose()
})

test('66. W99-03: a failed flush with an unwritable retry journal leaves the delivery row unsettled', async (t) => {
  const home = w102PlainHome(t, 'ds-bot-continuous-w9903-')
  const h1 = await startHost(t, { home })
  h1.rt.coordination.upsertDelivery('planner', w83Delivery('ex-w9903'), Date.now() - 10_000)
  await h1.ctx.dispose()
  // A directory where the journal file belongs: every journal write fails.
  mkdirSync(join(home, 'withdrawal-flushes.json'))

  const h2 = await startHost(t, { home, captureResume: true, sessionEvents: w102Consumed('ex-w9903') })
  const { prior } = w83TwoParts(h2, 'ex-w9903')
  let attempts = 0
  h2.ctx.sessions.flush = async () => { attempts += 1; throw new Error('disk full') }
  await h2.resumeFn()
  await h2.waitUntil(() => attempts >= 1)
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.ok(attempts >= 1, 'the withdrawal flush was attempted')
  assert.equal(w102Copies(prior, 'ex-w9903'), 0, 'the live copy is withdrawn')
  const status = h2.rt.coordination.deliveryStatus('ex-w9903')
  assert.notEqual(status, 'consumed', 'with no durable record of the cleanup the row must not be marked consumed')
  assert.notEqual(status, undefined, 'the delivery row must survive so a restart can retry the cleanup')
  await h2.ctx.dispose()
})

test('67. CM-9DCF-03: a live receipt in one part withdraws the sibling part copy', async (t) => {
  const home = w102PlainHome(t, 'ds-bot-continuous-cm9dcf03l-')
  const h1 = await startHost(t, { home })
  h1.rt.coordination.upsertDelivery('planner', w83Delivery('ex-cm03l'), Date.now() - 10_000)
  await h1.ctx.dispose()

  const h2 = await startHost(t, { home, captureResume: true, sessionEvents: () => [] })
  const { current, prior } = w83TwoParts(h2, 'ex-cm03l')
  await h2.resumeFn()
  await h2.waitUntil(() => h2.rt.coordination.deliveryStatus('ex-cm03l') !== undefined)
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(w102Copies(prior, 'ex-cm03l'), 1, 'recovery leaves the unread copies in place')
  // After the startup scan the current part reads its copy.
  current.inbox.nextTurn.length = 0
  h2.emit('planner', 'user/message', { source: w83Src('ex-cm03l'), content: [{ type: 'text', text: 'x' }] })
  await h2.waitUntil(() => w102Copies(prior, 'ex-cm03l') === 0)
  assert.equal(w102Copies(prior, 'ex-cm03l'), 0, 'the prior part must not keep a copy the other part consumed')
  await h2.waitUntil(() => h2.rt.coordination.deliveryStatus('ex-cm03l') === 'consumed')
  assert.equal(h2.rt.coordination.deliveryStatus('ex-cm03l'), 'consumed')
  await h2.ctx.dispose()
})

test('68. CM-9DCF-04: a receipt inside a joined message stops the duplicate enqueue', async (t) => {
  const home = w102PlainHome(t, 'ds-bot-continuous-cm9dcf04j-')
  const h1 = await startHost(t, { home })
  h1.rt.coordination.upsertDelivery('planner', w83Delivery('ex-cm04j', { receiptSessions: undefined }), Date.now() - 10_000)
  await h1.ctx.dispose()

  let h2
  let emitted = false
  h2 = await startHost(t, {
    home,
    captureResume: true,
    sessionEvents: () => {
      if (!emitted && h2 !== undefined) {
        emitted = true
        // One message, one turn: another exchange is the trigger and ex-cm04j joined it.
        h2.emit('planner', 'user/message', {
          source: w83Src('ex-cm04-trigger', { joined: [{ info: { exchangeId: 'ex-cm04j', senderSessionId: 'driver', role: 'request' } }] }),
          content: [{ type: 'text', text: 'x' }],
        })
      }
      return []
    },
  })
  await h2.resumeFn()
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(emitted, true, 'the history read must have run')
  assert.equal(h2.agentOf('planner').calls.filter(c => c.source?.exchangeId === 'ex-cm04j').length, 0, 'the joined request was read and must not be enqueued again')
  assert.equal(h2.rt.coordination.deliveryStatus('ex-cm04j'), 'consumed')
  await h2.ctx.dispose()
})

test('69. CM-9DCF-05: a reload keeps the settled notice ids, so a replayed notice cannot clear a replacement helper', async (t) => {
  const home = w102PlainHome(t, 'ds-bot-continuous-cm9dcf05r-')
  const sub = () => ({ id: 'sub-cm05r', status: 'running', session: { id: 'sub-cm05r', header: { origin: 'subagent', parentSession: 'driver' } } })
  const startSub = (h, runId) => { for (const fn of h.ctx.listeners.get('subagent/start') ?? []) fn.call({ session: { id: 'driver' } }, { id: 'sub-cm05r', runId }) }
  const notice = {
    id: 'notice-cm05r',
    source: { kind: 'subagent-settled', form: 'notice', senderSessionId: 'sub-cm05r', stopReason: 'completed', summary: 'Background subagent sub-cm05r finished.' },
    content: [{ type: 'text', text: 'Background subagent sub-cm05r finished.' }],
  }
  const h1 = await startHost(t, { home, liveAgents: [sub()] })
  startSub(h1, undefined)
  h1.emit('driver', 'user/message', notice)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(h1.rt.hasSubagents('driver'), false, 'helper 1 settled')
  await h1.rt.save({ required: true })
  await h1.ctx.dispose()

  const h2 = await startHost(t, { home, liveAgents: [sub()] })
  startSub(h2, undefined)
  assert.equal(h2.rt.hasSubagents('driver'), true, 'the replacement helper runs')
  h2.emit('driver', 'user/message', notice)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(h2.rt.hasSubagents('driver'), true, 'the replayed notice of helper 1 must not clear the replacement')
  await h2.ctx.dispose()
})

// ---- #W108 targeted fix (W104 findings) -------------------------------------------------
// h2-style first phase: a held delivery whose two parts both fail their flush, leaving a version 2 journal.
const w108Journal = async (t, prefix, exchangeId) => {
  const { home, queuedAt } = w83HeldHome(t, prefix)
  const h1 = await startHost(t, { home })
  h1.rt.coordination.upsertDelivery('planner', w83Delivery(exchangeId), queuedAt)
  await h1.ctx.dispose()
  const h2 = await startHost(t, { home, captureResume: true, sessionEvents: () => [] })
  w83TwoParts(h2, exchangeId)
  let failed = 0
  h2.ctx.sessions.flush = async () => { failed += 1; throw new Error('disk full') }
  await h2.resumeFn()
  await h2.waitUntil(() => failed >= 2)
  await h2.ctx.dispose()
  return home
}

test('70. W104 CM-9DCF-04: a joined reply with a pending request\'s exchange id never consumes the request', async (t) => {
  const home = w102PlainHome(t, 'ds-bot-continuous-w104-04-')
  const h1 = await startHost(t, { home })
  h1.rt.coordination.upsertDelivery('planner', w83Delivery('ex-w104-04', { receiptSessions: undefined }), Date.now() - 10_000)
  await h1.ctx.dispose()

  let h2
  let emitted = false
  h2 = await startHost(t, {
    home,
    captureResume: true,
    sessionEvents: () => {
      if (!emitted && h2 !== undefined) {
        emitted = true
        h2.emit('planner', 'user/message', {
          source: w83Src('ex-w104-04-trigger', { joined: [{ info: { exchangeId: 'ex-w104-04', senderSessionId: 'planner', role: 'reply' } }] }),
          content: [{ type: 'text', text: 'x' }],
        })
      }
      return []
    },
  })
  await h2.resumeFn()
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.equal(emitted, true, 'the history read must have run')
  assert.equal(h2.agentOf('planner').calls.filter(c => c.source?.exchangeId === 'ex-w104-04').length, 1, 'the request was never read and must be delivered once')
  assert.notEqual(h2.rt.coordination.deliveryStatus('ex-w104-04'), 'consumed')
  await h2.ctx.dispose()
})

test('71. W104 CM-9DCF-01: every owed Session is stripped of its stale copy before the first flush is awaited', async (t) => {
  const home = await w108Journal(t, 'ds-bot-continuous-w104-01-', 'ex-w104-01')
  const h3 = await startHost(t, { home, captureResume: true, sessionEvents: () => [] })
  const { current, prior } = w83TwoParts(h3, 'ex-w104-01')
  const agents = { planner: current, 'planner-part-1': prior }
  let release
  const gate = new Promise(resolve => { release = resolve })
  const firstFlush = []
  h3.ctx.sessions.flush = async (session) => {
    if (firstFlush.length === 0) {
      firstFlush.push(session?.id, w102Copies(prior, 'ex-w104-01'))
      await gate
    }
    return agents[session?.id]
  }
  const sweeping = h3.rt.flushPendingWithdrawals()
  await h3.waitUntil(() => firstFlush.length > 0)
  assert.equal(firstFlush.length, 2, 'a flush started')
  assert.equal(firstFlush[1], 0, 'the other Session must already be stripped while the first flush is awaited')
  release()
  assert.equal(await sweeping, true)
  await h3.ctx.dispose()
})

test('72. W104 CM-9DCF-02: a legacy bare-id journal strips copies the durable rows say were consumed, and fails closed when it cannot tell', async (t) => {
  const home = w102PlainHome(t, 'ds-bot-continuous-w104-02-')
  const h1 = await startHost(t, { home })
  h1.rt.coordination.upsertDelivery('planner', w83Delivery('ex-leg-consumed'), Date.now() - 10_000)
  h1.rt.coordination.upsertDelivery('planner', w83Delivery('ex-leg-pending'), Date.now() - 9_000)
  h1.rt.coordination.markDeliveryConsumed('ex-leg-consumed')
  await h1.ctx.dispose()
  const journal = join(home, 'withdrawal-flushes.json')
  writeFileSync(journal, JSON.stringify(['planner-part-1']))

  const h2 = await startHost(t, { home, captureResume: true, sessionEvents: () => [] })
  const { prior } = w83TwoParts(h2, 'ex-leg-consumed')
  prior.inbox.nextTurn.push({ id: 'old-ex-leg-pending', source: w83Src('ex-leg-pending') })
  const seen = []
  h2.ctx.sessions.flush = async (session) => { seen.push({ id: session?.id, consumed: w102Copies(prior, 'ex-leg-consumed'), pending: w102Copies(prior, 'ex-leg-pending') }) }
  assert.equal(await h2.rt.flushPendingWithdrawals(), true)
  assert.deepEqual(seen.filter(s => s.id === 'planner-part-1').map(s => s.consumed), [0], 'the consumed copy is stripped before the flush')
  assert.equal(w102Copies(prior, 'ex-leg-pending'), 1, 'an unread pending copy is not touched')
  assert.equal(existsSync(journal), false)
  await h2.ctx.dispose()

  // An inbox entry whose exchange has no durable row cannot be classified: keep the journal.
  writeFileSync(journal, JSON.stringify(['planner-part-1']))
  const h3 = await startHost(t, { home, captureResume: true, sessionEvents: () => [] })
  const { prior: prior3 } = w83TwoParts(h3, 'ex-leg-unknown')
  let flushes = 0
  h3.ctx.sessions.flush = async () => { flushes += 1 }
  assert.equal(await h3.rt.flushPendingWithdrawals(), false, 'an ambiguous legacy entry is not acknowledged')
  assert.equal(existsSync(journal), true, 'the journal is kept')
  assert.equal(flushes, 0)
  assert.equal(w102Copies(prior3, 'ex-leg-unknown'), 1)
  await h3.ctx.dispose()
})

test('73. W104 W99-03: a second receipt cannot settle a row whose cleanup is still unrecorded', async (t) => {
  const home = w102PlainHome(t, 'ds-bot-continuous-w104-03-')
  const h1 = await startHost(t, { home })
  h1.rt.coordination.upsertDelivery('planner', w83Delivery('ex-w104-03'), Date.now() - 10_000)
  await h1.ctx.dispose()
  mkdirSync(join(home, 'withdrawal-flushes.json'))

  const h2 = await startHost(t, { home, captureResume: true, sessionEvents: () => [] })
  const { current } = w83TwoParts(h2, 'ex-w104-03')
  let attempts = 0
  h2.ctx.sessions.flush = async () => { attempts += 1; throw new Error('disk full') }
  await h2.resumeFn()
  await h2.waitUntil(() => h2.rt.coordination.deliveryStatus('ex-w104-03') !== undefined)
  await new Promise(resolve => setTimeout(resolve, 60))
  current.inbox.nextTurn.length = 0   // the first Session read its copy
  h2.emit('planner', 'user/message', { source: w83Src('ex-w104-03'), content: [{ type: 'text', text: 'x' }] })
  await h2.waitUntil(() => attempts >= 1)
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.notEqual(h2.rt.coordination.deliveryStatus('ex-w104-03'), 'consumed', 'first receipt: cleanup unrecorded')
  h2.emit('planner-part-1', 'user/message', { source: w83Src('ex-w104-03'), content: [{ type: 'text', text: 'x' }] })
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.notEqual(h2.rt.coordination.deliveryStatus('ex-w104-03'), 'consumed', 'a second receipt from the owed part must not settle the row')
  assert.notEqual(h2.rt.coordination.deliveryStatus('ex-w104-03'), undefined)
  await h2.ctx.dispose()
})

test('74. W104 CM-9DCF-03: a duplicate copy in the consuming Session\'s own other queue is withdrawn too', async (t) => {
  const home = w102PlainHome(t, 'ds-bot-continuous-w104-05-')
  const h1 = await startHost(t, { home })
  h1.rt.coordination.upsertDelivery('planner', w83Delivery('ex-w104-05'), Date.now() - 10_000)
  await h1.ctx.dispose()

  const h2 = await startHost(t, { home, captureResume: true, sessionEvents: () => [] })
  const { current, prior } = w83TwoParts(h2, 'ex-w104-05')
  await h2.resumeFn()
  await h2.waitUntil(() => h2.rt.coordination.deliveryStatus('ex-w104-05') !== undefined)
  await new Promise(resolve => setTimeout(resolve, 60))
  // The Session reads its nextTurn copy; a duplicate is still in its nextStep.
  current.inbox.nextTurn.length = 0
  current.inbox.nextStep.push({ id: 'dup-ex-w104-05', source: w83Src('ex-w104-05') })
  h2.emit('planner', 'user/message', { id: 'cur-ex-w104-05', source: w83Src('ex-w104-05'), content: [{ type: 'text', text: 'x' }] })
  await h2.waitUntil(() => h2.rt.coordination.deliveryStatus('ex-w104-05') === 'consumed')
  assert.equal(w102Copies(current, 'ex-w104-05'), 0, 'the local duplicate must not stay runnable')
  assert.equal(w102Copies(prior, 'ex-w104-05'), 0, 'and neither may the sibling copy')
  await h2.ctx.dispose()
})

test('75. W104 W99-02: an unavailable sessions.flush is not a successful flush', async (t) => {
  const home = await w108Journal(t, 'ds-bot-continuous-w104-06-', 'ex-w104-06')
  const journal = join(home, 'withdrawal-flushes.json')
  assert.equal(existsSync(journal), true)
  const h3 = await startHost(t, { home, captureResume: true, sessionEvents: () => [] })
  h3.ctx.sessions.flush = undefined
  assert.equal(await h3.rt.flushPendingWithdrawals(), false, 'no flush service: nothing was flushed')
  assert.equal(existsSync(journal), true, 'the journal is kept')
  const flushed = []
  h3.ctx.sessions.flush = async (session) => { flushed.push(session?.id) }
  assert.equal(await h3.rt.flushPendingWithdrawals(), true)
  assert.ok(flushed.length >= 1)
  await h3.ctx.dispose()
})

test('76. W104 CM-9DCF-05: a notice id that could not be saved is not settled, so a reload cannot clear a replacement', async (t) => {
  const home = w102PlainHome(t, 'ds-bot-continuous-w104-07-')
  mkdirSync(join(home, 'settled-notices.json'))
  const sub = () => ({ id: 'sub-w104', status: 'running', session: { id: 'sub-w104', header: { origin: 'subagent', parentSession: 'driver' } } })
  const startSub = (h, runId) => { for (const fn of h.ctx.listeners.get('subagent/start') ?? []) fn.call({ session: { id: 'driver' } }, { id: 'sub-w104', runId }) }
  const notice = {
    id: 'notice-w104',
    source: { kind: 'subagent-settled', form: 'notice', senderSessionId: 'sub-w104', stopReason: 'completed', summary: 'Background subagent sub-w104 finished.' },
    content: [{ type: 'text', text: 'Background subagent sub-w104 finished.' }],
  }
  const h1 = await startHost(t, { home, liveAgents: [sub()] })
  startSub(h1, undefined)
  h1.emit('driver', 'user/message', notice)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(h1.rt.hasSubagents('driver'), true, 'without a durable record the notice does not settle the helper')
  await h1.rt.save({ required: true })
  await h1.ctx.dispose()

  const h2 = await startHost(t, { home, liveAgents: [sub()] })
  startSub(h2, undefined)
  assert.equal(h2.rt.hasSubagents('driver'), true)
  h2.emit('driver', 'user/message', notice)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(h2.rt.hasSubagents('driver'), true, 'the replayed notice must not clear the replacement helper')
  await h2.ctx.dispose()
})

// ---- #W113 targeted fix (W112 findings) -------------------------------------------------
// A delivery read while recovery's history read is in flight: `emitDuringRead` runs inside it.
const w113ReadRace = async (t, prefix, exchangeId, emitDuringRead, deliveryExtra = {}) => {
  const home = w102PlainHome(t, prefix)
  const h1 = await startHost(t, { home })
  h1.rt.coordination.upsertDelivery('planner', w83Delivery(exchangeId, { receiptSessions: undefined, ...deliveryExtra }), Date.now() - 10_000)
  await h1.ctx.dispose()
  let h2
  let emitted = false
  h2 = await startHost(t, {
    home,
    captureResume: true,
    sessionEvents: () => {
      if (!emitted && h2 !== undefined) {
        emitted = true
        emitDuringRead(h2)
      }
      return []
    },
  })
  await h2.resumeFn()
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.equal(emitted, true, 'the history read must have run')
  return h2
}
const w113Calls = (h, exchangeId) => h.agentOf('planner').calls.filter(c => c.source?.exchangeId === exchangeId).length

test('77. W112 W99-03: a receipt before resumeAll with unrecorded cleanup keeps the delivery row', async (t) => {
  const home = w102PlainHome(t, 'ds-bot-continuous-w112-01-')
  const h1 = await startHost(t, { home })
  h1.rt.coordination.upsertDelivery('planner', w83Delivery('ex-w112-01'), Date.now() - 10_000)
  await h1.ctx.dispose()
  mkdirSync(join(home, 'withdrawal-flushes.json'))

  const h2 = await startHost(t, { home, captureResume: true, sessionEvents: () => [] })
  const { current } = w83TwoParts(h2, 'ex-w112-01')
  let attempts = 0
  h2.ctx.sessions.flush = async () => { attempts += 1; throw new Error('disk full') }
  current.inbox.nextTurn.length = 0   // the Session read its copy before resumeAll ran
  h2.emit('planner', 'user/message', { source: w83Src('ex-w112-01'), content: [{ type: 'text', text: 'x' }] })
  await h2.waitUntil(() => attempts >= 1)
  assert.ok(attempts >= 1, 'the sibling copy flush was attempted and failed')
  await h2.resumeFn()
  await new Promise(resolve => setTimeout(resolve, 100))
  const status = h2.rt.coordination.deliveryStatus('ex-w112-01')
  assert.notEqual(status, undefined, 'the row must survive startup while its cleanup is owed and unrecorded')
  assert.notEqual(status, 'consumed')
  await h2.ctx.dispose()
})

test('78. W112 CM-9DCF-04: a joined reply followed by the matching request still counts the request', async (t) => {
  const h2 = await w113ReadRace(t, 'ds-bot-continuous-w112-02-', 'ex-w112-02', (h) => {
    h.emit('planner', 'user/message', {
      source: w83Src('ex-w112-02-trigger', { joined: [
        { info: { exchangeId: 'ex-w112-02', senderSessionId: 'driver', role: 'reply' } },
        { info: { exchangeId: 'ex-w112-02', senderSessionId: 'driver', role: 'request' } },
      ] }),
      content: [{ type: 'text', text: 'x' }],
    })
  })
  assert.equal(w113Calls(h2, 'ex-w112-02'), 0, 'the joined request was read and must not be enqueued again')
  assert.equal(h2.rt.coordination.deliveryStatus('ex-w112-02'), 'consumed')
  await h2.ctx.dispose()
})

test('79. W112 W112-01: a receipt in a Session outside the delivery\'s receipt parts does not consume it', async (t) => {
  const h2 = await w113ReadRace(t, 'ds-bot-continuous-w112-03-', 'ex-w112-03', (h) => {
    h.emit('reviewer', 'user/message', { source: w83Src('ex-w112-03'), content: [{ type: 'text', text: 'x' }] })
  })
  await h2.waitUntil(() => w113Calls(h2, 'ex-w112-03') >= 1)
  assert.equal(w113Calls(h2, 'ex-w112-03'), 1, 'Planner never read it: it must be delivered once')
  assert.notEqual(h2.rt.coordination.deliveryStatus('ex-w112-03'), 'consumed')
  await h2.ctx.dispose()
})

test('80. W112 CM-9DCF-01: no flush starts until every owed Session resolved and was stripped', async (t) => {
  const home = await w108Journal(t, 'ds-bot-continuous-w112-04-', 'ex-w112-04')
  let unavailable = true
  const h3 = await startHost(t, { home, failResolve: sid => unavailable && sid === 'planner-part-1' })
  const flushed = []
  h3.ctx.sessions.flush = async (session) => { flushed.push(session?.id) }
  assert.equal(await h3.rt.flushPendingWithdrawals(), false, 'one owed Session could not be resolved')
  assert.deepEqual(flushed, [], 'no flush may start while an owed Session is unresolved')
  unavailable = false
  assert.equal(await h3.rt.flushPendingWithdrawals(), true)
  assert.ok(flushed.includes('planner') && flushed.includes('planner-part-1'))
  await h3.ctx.dispose()
})

test('81. W112 CM-9DCF-02: a legacy journal also withdraws copies of held rows, and keeps unread ones', async (t) => {
  const home = w102PlainHome(t, 'ds-bot-continuous-w112-05-')
  const h1 = await startHost(t, { home })
  h1.rt.coordination.upsertDelivery('planner', w83Delivery('ex-leg-held'), Date.now() - 10_000)
  h1.rt.coordination.upsertDelivery('planner', w83Delivery('ex-leg-queued'), Date.now() - 9_000)
  h1.rt.coordination.markDeliveryHeld('ex-leg-held', 'legacy-ownership-unverified')
  await h1.ctx.dispose()
  writeFileSync(join(home, 'withdrawal-flushes.json'), JSON.stringify(['planner-part-1']))

  const h2 = await startHost(t, { home, captureResume: true, sessionEvents: () => [] })
  const { prior } = w83TwoParts(h2, 'ex-leg-held')
  prior.inbox.nextTurn.push({ id: 'old-ex-leg-queued', source: w83Src('ex-leg-queued') })
  const seen = []
  h2.ctx.sessions.flush = async (session) => { seen.push({ id: session?.id, held: w102Copies(prior, 'ex-leg-held'), queued: w102Copies(prior, 'ex-leg-queued') }) }
  assert.equal(await h2.rt.flushPendingWithdrawals(), true)
  assert.deepEqual(seen.filter(s => s.id === 'planner-part-1').map(s => s.held), [0], 'the held copy is withdrawn before the flush')
  assert.equal(w102Copies(prior, 'ex-leg-queued'), 1, 'an unread queued copy stays')
  await h2.ctx.dispose()
})

test('82. W112 CM-9DCF-03: a sibling copy sharing the consumed message id is still withdrawn', async (t) => {
  const home = w102PlainHome(t, 'ds-bot-continuous-w112-06-')
  const h1 = await startHost(t, { home })
  h1.rt.coordination.upsertDelivery('planner', w83Delivery('ex-w112-06'), Date.now() - 10_000)
  await h1.ctx.dispose()

  const h2 = await startHost(t, { home, captureResume: true, sessionEvents: () => [] })
  const { current, prior } = w83TwoParts(h2, 'ex-w112-06')
  current.inbox.nextTurn[0].id = 'shared-id'
  prior.inbox.nextTurn[0].id = 'shared-id'
  await h2.resumeFn()
  await h2.waitUntil(() => h2.rt.coordination.deliveryStatus('ex-w112-06') !== undefined)
  await new Promise(resolve => setTimeout(resolve, 60))
  current.inbox.nextTurn.length = 0
  h2.emit('planner', 'user/message', { id: 'shared-id', source: w83Src('ex-w112-06'), content: [{ type: 'text', text: 'x' }] })
  await h2.waitUntil(() => h2.rt.coordination.deliveryStatus('ex-w112-06') === 'consumed')
  assert.equal(w102Copies(prior, 'ex-w112-06'), 0, 'the sibling copy must go even when it carries the same message id')
  await h2.ctx.dispose()
})

test('83. W112 CM-9DCF-05: a notice deferred by an unwritable journal is settled and recorded once writes recover', async (t) => {
  const home = w102PlainHome(t, 'ds-bot-continuous-w112-07-')
  const noticeJournal = join(home, 'settled-notices.json')
  mkdirSync(noticeJournal)
  const sub = () => ({ id: 'sub-w112', status: 'running', session: { id: 'sub-w112', header: { origin: 'subagent', parentSession: 'driver' } } })
  const startSub = (h, runId) => { for (const fn of h.ctx.listeners.get('subagent/start') ?? []) fn.call({ session: { id: 'driver' } }, { id: 'sub-w112', runId }) }
  const notice = {
    id: 'notice-w112',
    source: { kind: 'subagent-settled', form: 'notice', senderSessionId: 'sub-w112', stopReason: 'completed', summary: 'Background subagent sub-w112 finished.' },
    content: [{ type: 'text', text: 'Background subagent sub-w112 finished.' }],
  }
  const h1 = await startHost(t, { home, liveAgents: [sub()] })
  startSub(h1, undefined)
  h1.emit('driver', 'user/message', notice)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(h1.rt.hasSubagents('driver'), true, 'the unrecorded notice is deferred')
  rmSync(noticeJournal, { recursive: true })   // writes recover before the reload
  await h1.rt.save({ required: true })
  await h1.ctx.dispose()

  const h2 = await startHost(t, { home, liveAgents: [sub()] })
  startSub(h2, undefined)
  assert.equal(h2.rt.hasSubagents('driver'), true, 'the replacement helper runs')
  h2.emit('driver', 'user/message', notice)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(h2.rt.hasSubagents('driver'), true, 'the old notice must not clear the replacement after the reload')
  await h2.ctx.dispose()
})

// ---- #W119 targeted fix (W118 findings) -------------------------------------------------
test('84. W118 W99-03: a read receipt whose cleanup was unrecorded settles its row once the cleanup finishes', async (t) => {
  const home = w102PlainHome(t, 'ds-bot-continuous-w118-01-')
  const h1 = await startHost(t, { home })
  h1.rt.coordination.upsertDelivery('planner', w83Delivery('ex-w118-01'), Date.now() - 10_000)
  await h1.ctx.dispose()
  const journal = join(home, 'withdrawal-flushes.json')
  mkdirSync(journal)

  const h2 = await startHost(t, { home, captureResume: true, sessionEvents: () => [] })
  const { current } = w83TwoParts(h2, 'ex-w118-01')
  let fail = true
  let attempts = 0
  h2.ctx.sessions.flush = async () => { attempts += 1; if (fail) throw new Error('disk full') }
  current.inbox.nextTurn.length = 0
  h2.emit('planner', 'user/message', { source: w83Src('ex-w118-01'), content: [{ type: 'text', text: 'x' }] })
  await h2.waitUntil(() => attempts >= 1)
  assert.equal(h2.rt.coordination.deliveryStatus('ex-w118-01'), 'queued', 'unrecorded cleanup keeps the row')
  rmSync(journal, { recursive: true })   // storage recovers
  fail = false
  assert.equal(await h2.rt.flushPendingWithdrawals(), true)
  assert.equal(h2.rt.coordination.deliveryStatus('ex-w118-01'), 'consumed', 'a flushed read receipt must not leave its row queued')
  assert.equal(existsSync(journal), false, 'the journal goes only after the row settled')
  await h2.ctx.dispose()
})

test('85. W118 CM-9DCF-01: a copy that remove() could not take out keeps every flush from starting', async (t) => {
  const home = w102PlainHome(t, 'ds-bot-continuous-w118-02-')
  const h1 = await startHost(t, { home })
  h1.rt.coordination.upsertDelivery('planner', w83Delivery('ex-w118-02'), Date.now() - 10_000)
  await h1.ctx.dispose()

  const h2 = await startHost(t, { home, captureResume: true, sessionEvents: () => [] })
  const { current, prior } = w83TwoParts(h2, 'ex-w118-02')
  let failing = true
  const flushed = []
  h2.ctx.sessions.flush = async (session) => { flushed.push(session?.id); if (failing) throw new Error('disk full') }
  current.inbox.nextTurn.length = 0
  h2.emit('planner', 'user/message', { source: w83Src('ex-w118-02'), content: [{ type: 'text', text: 'x' }] })
  await h2.waitUntil(() => flushed.length >= 2)
  failing = false
  flushed.length = 0
  // The prior Session's inbox still holds a copy that its remove() cannot take out.
  const realRemove = prior.inbox.remove
  prior.inbox.remove = () => false
  prior.inbox.nextTurn.push({ id: 'stale-ex-w118-02', source: w83Src('ex-w118-02') })
  assert.equal(await h2.rt.flushPendingWithdrawals(), false, 'a runnable copy is still in the prior inbox')
  assert.deepEqual(flushed, [], 'no Session may be flushed while a doomed copy remains')
  assert.equal(existsSync(join(home, 'withdrawal-flushes.json')), true, 'the journal stays')
  prior.inbox.remove = realRemove
  assert.equal(await h2.rt.flushPendingWithdrawals(), true)
  assert.ok(flushed.includes('planner-part-1'), 'once the copy is gone the prior Session is flushed')
  assert.equal(w102Copies(prior, 'ex-w118-02'), 0)
  await h2.ctx.dispose()
})

test('86. W118 CM-9DCF-02: a legacy journal withdraws cancelled copies and keeps the journal for an unknown row status', async (t) => {
  const home = w102PlainHome(t, 'ds-bot-continuous-w118-03-')
  const h1 = await startHost(t, { home })
  h1.rt.coordination.upsertDelivery('planner', w83Delivery('ex-w118-canc'), Date.now() - 10_000)
  h1.rt.coordination.upsertDelivery('planner', w83Delivery('ex-w118-mig'), Date.now() - 9_000)
  await h1.ctx.dispose()
  writeFileSync(join(home, 'withdrawal-flushes.json'), JSON.stringify(['planner-part-1']))

  const h2 = await startHost(t, { home, captureResume: true, sessionEvents: () => [] })
  const { prior } = w83TwoParts(h2, 'ex-w118-canc')
  prior.inbox.nextTurn.push({ id: 'old-mig', source: w83Src('ex-w118-mig') })
  const statuses = { 'ex-w118-canc': 'cancelled', 'ex-w118-mig': 'migrating' }
  const realList = h2.rt.coordination.listAllDeliveries.bind(h2.rt.coordination)
  h2.rt.coordination.listAllDeliveries = (...args) => realList(...args).map(row => ({ ...row, status: statuses[row.exchangeId] ?? row.status }))
  const seen = []
  h2.ctx.sessions.flush = async (session) => { seen.push({ id: session?.id, canc: w102Copies(prior, 'ex-w118-canc'), mig: w102Copies(prior, 'ex-w118-mig') }) }
  assert.equal(await h2.rt.flushPendingWithdrawals(), false, 'an unrecognized status cannot be classified')
  assert.deepEqual(seen, [], 'nothing is flushed while a status is unknown')
  assert.equal(existsSync(join(home, 'withdrawal-flushes.json')), true, 'the legacy journal stays')
  statuses['ex-w118-mig'] = 'queued'
  assert.equal(await h2.rt.flushPendingWithdrawals(), true)
  assert.deepEqual(seen.map(s => s.canc), [0], 'the cancelled copy is withdrawn before the flush')
  assert.equal(w102Copies(prior, 'ex-w118-mig'), 1, 'a pending copy stays')
  await h2.ctx.dispose()
})

test('87. W118 CM-9DCF-03: a duplicate left in the consuming Session after the take is withdrawn', async (t) => {
  const home = w102PlainHome(t, 'ds-bot-continuous-w118-04-')
  const h1 = await startHost(t, { home })
  h1.rt.coordination.upsertDelivery('planner', w83Delivery('ex-w118-04'), Date.now() - 10_000)
  await h1.ctx.dispose()

  const h2 = await startHost(t, { home, captureResume: true, sessionEvents: () => [] })
  const { current, prior } = w83TwoParts(h2, 'ex-w118-04')
  current.inbox.nextTurn[0].id = 'shared-id'
  prior.inbox.nextTurn[0].id = 'shared-id'
  await h2.resumeFn()
  await h2.waitUntil(() => h2.rt.coordination.deliveryStatus('ex-w118-04') !== undefined)
  await new Promise(resolve => setTimeout(resolve, 60))
  current.inbox.nextTurn.length = 0                                  // the taken message left its queue
  current.inbox.nextStep.length = 0
  current.inbox.nextStep.push({ id: 'shared-id', source: w83Src('ex-w118-04') })   // a runnable duplicate
  h2.emit('planner', 'user/message', { id: 'shared-id', source: w83Src('ex-w118-04'), content: [{ type: 'text', text: 'x' }] })
  await h2.waitUntil(() => h2.rt.coordination.deliveryStatus('ex-w118-04') === 'consumed')
  assert.equal(w102Copies(current, 'ex-w118-04'), 0, 'the duplicate still queued in the consuming Session must go')
  assert.equal(w102Copies(prior, 'ex-w118-04'), 0)
  await h2.ctx.dispose()
})

const w119Notice = (id, child) => ({
  id,
  source: { kind: 'subagent-settled', form: 'notice', senderSessionId: child, stopReason: 'completed', summary: `Background subagent ${child} finished.` },
  content: [{ type: 'text', text: `Background subagent ${child} finished.` }],
})

test('88. W118 W118-01: a deferred notice retried after the child id was reused settles only its own invocation', async (t) => {
  const home = w102PlainHome(t, 'ds-bot-continuous-w118-05-')
  const noticeJournal = join(home, 'settled-notices.json')
  mkdirSync(noticeJournal)
  const sub = { id: 'sub-w118', status: 'running', session: { id: 'sub-w118', header: { origin: 'subagent', parentSession: 'driver' } } }
  const h = await startHost(t, { home, liveAgents: [sub] })   // run A: adopted at startup
  const owners = [{ runId: null, stageId: null, settlementId: 'settle-B', subagentRunId: 'rb', failed: false }]
  h.rt.continuousRegisterSubagent = () => owners.shift()
  const settlements = []
  h.rt.continuousSettled = async (_bot, info) => { settlements.push(info.settlementId) }
  const fire = (name, info) => { for (const fn of h.ctx.listeners.get(name) ?? []) fn.call({ session: { id: 'driver' } }, info) }
  h.emit('driver', 'user/message', w119Notice('notice-w118', 'sub-w118'))
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(h.rt.hasSubagents('driver'), true, 'the notice is deferred')
  fire('subagent/end', { id: 'sub-w118' })
  fire('subagent/start', { id: 'sub-w118', runId: 'rb' })       // run B reuses the child id
  settlements.length = 0
  rmSync(noticeJournal, { recursive: true })                    // writes recover; the retry runs
  await h.waitUntil(() => settlements.length > 0)
  assert.equal(settlements.length, 1)
  assert.match(settlements[0], /^subagent-adopted:/, 'run A\'s notice settles run A, never run B\'s owner')
  assert.equal(h.rt.hasSubagents('driver'), true, 'run B is still running')
  await h.ctx.dispose()
})

test('89. W118 CM-9DCF-05: a snapshot taken before the retry timer still records the deferred notice', async (t) => {
  const home = w102PlainHome(t, 'ds-bot-continuous-w118-06-')
  const noticeJournal = join(home, 'settled-notices.json')
  mkdirSync(noticeJournal)
  const sub = () => ({ id: 'sub-w118b', status: 'running', session: { id: 'sub-w118b', header: { origin: 'subagent', parentSession: 'driver' } } })
  const startSub = (h) => { for (const fn of h.ctx.listeners.get('subagent/start') ?? []) fn.call({ session: { id: 'driver' } }, { id: 'sub-w118b' }) }
  const notice = w119Notice('notice-w118b', 'sub-w118b')
  const h1 = await startHost(t, { home, liveAgents: [sub()] })
  startSub(h1)
  h1.emit('driver', 'user/message', notice)
  assert.equal(h1.rt.hasSubagents('driver'), true, 'the unrecorded notice is deferred')
  rmSync(noticeJournal, { recursive: true })                    // writes recover
  await h1.rt.save({ required: true })                          // the snapshot, before the retry timer or stop hook
  const snapshot = mkdtempSync(join(tmpdir(), 'ds-bot-continuous-w118-06s-'))
  t.after(() => rmSync(snapshot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  cpSync(home, snapshot, { recursive: true })
  await h1.ctx.dispose()

  const h2 = await startHost(t, { home: snapshot, liveAgents: [sub()] })
  startSub(h2)
  assert.equal(h2.rt.hasSubagents('driver'), true, 'the replacement helper runs')
  h2.emit('driver', 'user/message', notice)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(h2.rt.hasSubagents('driver'), true, 'the old notice must not clear the replacement after the reload')
  await h2.ctx.dispose()
})

// ---- #W125 targeted fix (W122 findings) -------------------------------------------------
// A read request whose cleanup could not be recorded (journal unwritable, flush failing).
const w125Unrecorded = async (t, prefix, exchangeId) => {
  const home = w102PlainHome(t, prefix)
  const h1 = await startHost(t, { home })
  h1.rt.coordination.upsertDelivery('planner', w83Delivery(exchangeId), Date.now() - 10_000)
  await h1.ctx.dispose()
  const journal = join(home, 'withdrawal-flushes.json')
  mkdirSync(journal)
  const h2 = await startHost(t, { home, captureResume: true, sessionEvents: () => [] })
  const { current, prior } = w83TwoParts(h2, exchangeId)
  const state = { fail: true, attempts: 0 }
  h2.ctx.sessions.flush = async () => { state.attempts += 1; if (state.fail) throw new Error('disk full') }
  current.inbox.nextTurn.length = 0
  h2.emit('planner', 'user/message', { source: w83Src(exchangeId), content: [{ type: 'text', text: 'x' }] })
  await h2.waitUntil(() => state.attempts >= 1)
  assert.equal(h2.rt.coordination.deliveryStatus(exchangeId), 'queued', 'unrecorded cleanup keeps the row')
  return { h2, home, journal, state, current, prior }
}

test('90. W122 W122-01: a reply queued under the same exchange id is not consumed by the old request\'s cleanup', async (t) => {
  const { h2, journal, state } = await w125Unrecorded(t, 'ds-bot-continuous-w122-01-', 'ex-w122-01')
  h2.rt.coordination.upsertDelivery('planner', w83Delivery('ex-w122-01', { role: 'reply' }), Date.now())   // the unread reply
  rmSync(journal, { recursive: true })
  state.fail = false
  assert.equal(await h2.rt.flushPendingWithdrawals(), true, 'the old obligation is retired')
  assert.equal(h2.rt.coordination.deliveryStatus('ex-w122-01'), 'queued', 'the unread reply must stay queued')
  await h2.ctx.dispose()
})

test('91. W122 W99-03: a consumed write that changed nothing keeps the settlement and the journal', async (t) => {
  const { h2, journal, state } = await w125Unrecorded(t, 'ds-bot-continuous-w122-02-', 'ex-w122-02')
  const realMark = h2.rt.coordination.markDeliveryConsumed
  h2.rt.coordination.markDeliveryConsumed = () => 0
  rmSync(journal, { recursive: true })
  state.fail = false
  assert.equal(await h2.rt.flushPendingWithdrawals(), false, 'the row is not durably consumed yet')
  assert.equal(h2.rt.coordination.deliveryStatus('ex-w122-02'), 'queued')
  assert.equal(existsSync(journal), true, 'the journal keeps the settlement')
  h2.rt.coordination.markDeliveryConsumed = realMark
  assert.equal(await h2.rt.flushPendingWithdrawals(), true)
  assert.equal(h2.rt.coordination.deliveryStatus('ex-w122-02'), 'consumed')
  assert.equal(existsSync(journal), false)
  await h2.ctx.dispose()
})

test('92. W122 CM-9DCF-01: a copy the first remove() could not take out keeps the row and the obligation', async (t) => {
  const home = w102PlainHome(t, 'ds-bot-continuous-w122-03-')
  const h1 = await startHost(t, { home })
  h1.rt.coordination.upsertDelivery('planner', w83Delivery('ex-w122-03'), Date.now() - 10_000)
  await h1.ctx.dispose()
  const h2 = await startHost(t, { home, captureResume: true, sessionEvents: () => [] })
  const { current, prior } = w83TwoParts(h2, 'ex-w122-03')
  const realRemove = prior.inbox.remove
  prior.inbox.remove = () => false
  const flushed = []
  h2.ctx.sessions.flush = async (session) => { flushed.push(session?.id) }
  current.inbox.nextTurn.length = 0
  h2.emit('planner', 'user/message', { source: w83Src('ex-w122-03'), content: [{ type: 'text', text: 'x' }] })
  const journal = join(home, 'withdrawal-flushes.json')
  const receiptKey = receiptKeyOf(w83Src('ex-w122-03'))
  const journaled = () => {
    if (!existsSync(journal)) return false
    const data = JSON.parse(readFileSync(journal, 'utf8'))
    return data.version === 2 && data.sessions?.[prior.id]?.some(item =>
      item.exchangeId === 'ex-w122-03' && item.receiptKey === receiptKey &&
      item.settle?.sessionId === 'planner' && item.settle.receiptKey === receiptKey)
  }
  await h2.waitUntil(journaled)
  assert.equal(journaled(), true, 'the prior part must journal this receipt and its settlement')
  assert.notEqual(h2.rt.coordination.deliveryStatus('ex-w122-03'), 'consumed', 'a runnable copy remains: the row is not consumed')
  assert.equal(existsSync(join(home, 'withdrawal-flushes.json')), true, 'the obligation is journaled')
  assert.equal(await h2.rt.flushPendingWithdrawals(), false, 'the copy is still queued')
  prior.inbox.remove = realRemove
  assert.equal(await h2.rt.flushPendingWithdrawals(), true)
  assert.equal(w102Copies(prior, 'ex-w122-03'), 0)
  assert.equal(h2.rt.coordination.deliveryStatus('ex-w122-03'), 'consumed')
  await h2.ctx.dispose()
})

test('93. W122 W118-01: a retried failure notice never marks the replacement run\'s child failed', async (t) => {
  const home = w102PlainHome(t, 'ds-bot-continuous-w122-04-')
  const noticeJournal = join(home, 'settled-notices.json')
  mkdirSync(noticeJournal)
  const sub = { id: 'sub-w122', status: 'running', session: { id: 'sub-w122', header: { origin: 'subagent', parentSession: 'driver' } } }
  const h = await startHost(t, { home, liveAgents: [sub] })   // run A: adopted at startup
  const fire = (name, info) => { for (const fn of h.ctx.listeners.get(name) ?? []) fn.call({ session: { id: 'driver' } }, info) }
  const failed = { ...w119Notice('notice-w122', 'sub-w122') }
  failed.source = { ...failed.source, stopReason: 'failed' }
  h.emit('driver', 'user/message', failed)
  await new Promise(resolve => setTimeout(resolve, 10))
  fire('subagent/end', { id: 'sub-w122' })
  fire('subagent/start', { id: 'sub-w122', runId: 'rb' })     // run B reuses the child id
  const records = () => h.rt.botOf('driver').continuousSubagents
  const runB = records().findLast(r => r.subagentRunId === 'rb')
  assert.ok(runB !== undefined && runB.failed !== true, 'run B is registered and healthy')
  rmSync(noticeJournal, { recursive: true })                  // writes recover; the retry runs
  await h.waitUntil(() => records().some(r => r.failed === true))
  assert.equal(runB.failed, false, 'run B is still running: its flag must not change')
  assert.equal(records().find(r => r.subagentRunId === undefined)?.failed, true, 'run A is the one that failed')
  await h.ctx.dispose()
})

test('94. W122 CM-9DCF-05: the deferred notice id is on disk before state.json is published', async (t) => {
  const home = w102PlainHome(t, 'ds-bot-continuous-w122-05-')
  const noticeJournal = join(home, 'settled-notices.json')
  mkdirSync(noticeJournal)
  const sub = () => ({ id: 'sub-w122b', status: 'running', session: { id: 'sub-w122b', header: { origin: 'subagent', parentSession: 'driver' } } })
  const startSub = (h) => { for (const fn of h.ctx.listeners.get('subagent/start') ?? []) fn.call({ session: { id: 'driver' } }, { id: 'sub-w122b' }) }
  const notice = w119Notice('notice-w122b', 'sub-w122b')
  const h1 = await startHost(t, { home, liveAgents: [sub()] })
  startSub(h1)
  h1.emit('driver', 'user/message', notice)
  assert.equal(h1.rt.hasSubagents('driver'), true, 'the unrecorded notice is deferred')
  await h1.rt.save({ required: true })                        // drains earlier writes; the journal is still unwritable
  rmSync(noticeJournal, { recursive: true })                  // writes recover
  const snapshot = mkdtempSync(join(tmpdir(), 'ds-bot-continuous-w122-05s-'))
  t.after(() => rmSync(snapshot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  let taken = false
  // Runs right after state.json is renamed into place, before any saved listener.
  h1.rt.capabilitiesStateSaved = () => { if (!taken) { taken = true; cpSync(home, snapshot, { recursive: true }) } }
  await h1.rt.save({ required: true })
  assert.equal(taken, true)
  await h1.ctx.dispose()

  const h2 = await startHost(t, { home: snapshot, liveAgents: [sub()] })
  startSub(h2)
  h2.emit('driver', 'user/message', notice)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(h2.rt.hasSubagents('driver'), true, 'the old notice must not clear the replacement')
  await h2.ctx.dispose()
})

// ---- #W128 targeted fix (W127 findings) -------------------------------------------------
test('95. W127 W122-01: startup does not consume a reply that reuses a read request\'s exchange id', async (t) => {
  const h2 = await w113ReadRace(t, 'ds-bot-continuous-w127-01-', 'ex-w127-01', (h) => {
    // Driver's reply is queued under the request's exchange id, then Planner's request is read.
    h.rt.coordination.upsertDelivery('driver', w83Delivery('ex-w127-01', { role: 'reply', fromId: 'planner', toId: 'driver', receiptSessions: undefined }), Date.now())
    h.emit('planner', 'user/message', { source: w83Src('ex-w127-01'), content: [{ type: 'text', text: 'x' }] })
  })
  assert.equal(h2.rt.coordination.deliveryStatus('ex-w127-01'), 'queued', 'Driver\'s reply is unread: startup must not consume it')
  await h2.ctx.dispose()
})

test('96. W127 W127-01: an unavailable coordination lookup is neither absence nor confirmation', async (t) => {
  const { h2, journal, state } = await w125Unrecorded(t, 'ds-bot-continuous-w127-02-', 'ex-w127-02')
  h2.rt.coordination.upsertDelivery('planner', w83Delivery('ex-w127-02', { role: 'reply' }), Date.now())   // the unread reply
  const realList = h2.rt.coordination.listAllDeliveries
  const realLookup = h2.rt.coordination.lookupDelivery
  h2.rt.coordination.listAllDeliveries = () => []              // what an unavailable store reads as
  h2.rt.coordination.lookupDelivery = () => ({ ok: false })
  rmSync(journal, { recursive: true })
  state.fail = false
  assert.equal(await h2.rt.flushPendingWithdrawals(), false, 'the lookup is unavailable: nothing is confirmed')
  assert.equal(h2.rt.coordination.deliveryStatus('ex-w127-02'), 'queued', 'the reply must not be consumed')
  assert.equal(existsSync(journal), true, 'the journal stays')
  h2.rt.coordination.lookupDelivery = realLookup
  assert.equal(await h2.rt.flushPendingWithdrawals(), true)
  assert.equal(h2.rt.coordination.deliveryStatus('ex-w127-02'), 'queued', 'a stale settlement never consumes the replacement')
  h2.rt.coordination.listAllDeliveries = realList
  await h2.ctx.dispose()
})

test('97. W127 W127-02: a parent-format settlement without a recipient does not consume another recipient\'s request', async (t) => {
  const home = w102PlainHome(t, 'ds-bot-continuous-w127-03-')
  const h1 = await startHost(t, { home })
  h1.rt.coordination.upsertDelivery('reviewer', w83Delivery('ex-w127-03', { toId: 'reviewer', receiptSessions: undefined }), Date.now() - 10_000)
  await h1.ctx.dispose()
  const receiptKey = JSON.stringify(['ex-w127-03', 'request', false, false, false])
  const journal = join(home, 'withdrawal-flushes.json')
  writeFileSync(journal, JSON.stringify({ version: 2, sessions: { 'planner-part-1': [{ exchangeId: 'ex-w127-03', receiptKey, settle: { senderSessionId: 'driver', receiptKey } }] } }))

  const h2 = await startHost(t, { home, captureResume: true, sessionEvents: () => [] })
  assert.equal(await h2.rt.flushPendingWithdrawals(), false, 'the recipient cannot be established: the settlement is held')
  assert.equal(h2.rt.coordination.deliveryStatus('ex-w127-03'), 'queued', 'Reviewer\'s unread request must not be consumed')
  assert.equal(existsSync(journal), true, 'the journal stays')
  await h2.ctx.dispose()
})

test('98. W127 W99-03: a read request with no copies left keeps its settlement when the consumed write changes nothing', async (t) => {
  const home = w102PlainHome(t, 'ds-bot-continuous-w127-04-')
  const h1 = await startHost(t, { home })
  h1.rt.coordination.upsertDelivery('planner', w83Delivery('ex-w127-04', { receiptSessions: undefined }), Date.now() - 10_000)
  await h1.ctx.dispose()
  const journal = join(home, 'withdrawal-flushes.json')
  const h2 = await startHost(t, { home, captureResume: true, sessionEvents: () => [] })
  const realMark = h2.rt.coordination.markDeliveryConsumed
  h2.rt.coordination.markDeliveryConsumed = () => 0
  h2.emit('planner', 'user/message', { source: w83Src('ex-w127-04'), content: [{ type: 'text', text: 'x' }] })
  await h2.waitUntil(() => existsSync(journal))
  assert.equal(h2.rt.coordination.deliveryStatus('ex-w127-04'), 'queued')
  assert.equal(existsSync(journal), true, 'the unfinished settlement is on record')
  assert.equal(await h2.rt.flushPendingWithdrawals(), false, 'not durably consumed yet')
  h2.rt.coordination.markDeliveryConsumed = realMark
  assert.equal(await h2.rt.flushPendingWithdrawals(), true)
  assert.equal(h2.rt.coordination.deliveryStatus('ex-w127-04'), 'consumed')
  assert.equal(existsSync(journal), false)
  await h2.ctx.dispose()
})

test('99. W127 CM-9DCF-01: no Session is flushed on the first receipt while a matching copy stays runnable', async (t) => {
  const home = w102PlainHome(t, 'ds-bot-continuous-w127-05-')
  const h1 = await startHost(t, { home })
  h1.rt.coordination.upsertDelivery('planner', w83Delivery('ex-w127-05'), Date.now() - 10_000)
  await h1.ctx.dispose()
  const h2 = await startHost(t, { home, captureResume: true, sessionEvents: () => [] })
  const { current, prior } = w83TwoParts(h2, 'ex-w127-05')
  const realRemove = prior.inbox.remove
  prior.inbox.remove = () => false
  const flushed = []
  h2.ctx.sessions.flush = async (session) => { flushed.push(session?.id) }
  current.inbox.nextStep.push({ id: 'dup-ex-w127-05', source: w83Src('ex-w127-05') })   // Planner's own duplicate
  current.inbox.nextTurn.length = 0
  h2.emit('planner', 'user/message', { source: w83Src('ex-w127-05'), content: [{ type: 'text', text: 'x' }] })
  await h2.waitUntil(() => existsSync(join(home, 'withdrawal-flushes.json')))
  assert.deepEqual(flushed, [], 'the prior Session still holds a runnable copy: nothing is flushed')
  assert.equal(existsSync(join(home, 'withdrawal-flushes.json')), true, 'the obligations are journaled')
  assert.notEqual(h2.rt.coordination.deliveryStatus('ex-w127-05'), 'consumed')
  prior.inbox.remove = realRemove
  assert.equal(await h2.rt.flushPendingWithdrawals(), true)
  assert.ok(flushed.includes('planner') && flushed.includes('planner-part-1'))
  await h2.ctx.dispose()
})

test('100. W127 W127-03: the original owner\'s failed flag reaches disk after a deferred failure notice is retried', async (t) => {
  const home = w102PlainHome(t, 'ds-bot-continuous-w127-06-')
  const noticeJournal = join(home, 'settled-notices.json')
  mkdirSync(noticeJournal)
  const sub = { id: 'sub-w127', status: 'running', session: { id: 'sub-w127', header: { origin: 'subagent', parentSession: 'driver' } } }
  const h = await startHost(t, { home, liveAgents: [sub] })   // run A: adopted at startup
  const fire = (name, info) => { for (const fn of h.ctx.listeners.get(name) ?? []) fn.call({ session: { id: 'driver' } }, info) }
  const failed = w119Notice('notice-w127', 'sub-w127')
  failed.source = { ...failed.source, stopReason: 'failed' }
  h.emit('driver', 'user/message', failed)
  await new Promise(resolve => setTimeout(resolve, 10))
  fire('subagent/end', { id: 'sub-w127' })
  fire('subagent/start', { id: 'sub-w127', runId: 'rb' })
  await h.rt.save({ required: true })
  const onDisk = () => Object.values(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).bots ?? {}).flatMap(bot => bot.continuousSubagents ?? [])
  assert.equal(onDisk().find(r => r.subagentRunId === undefined)?.failed, false, 'nothing has failed yet')
  rmSync(noticeJournal, { recursive: true })                  // writes recover; the retry runs
  await h.waitUntil(() => onDisk().some(r => r.failed === true))
  assert.equal(onDisk().find(r => r.subagentRunId === undefined)?.failed, true, 'run A\'s failure is saved')
  assert.equal(onDisk().find(r => r.subagentRunId === 'rb')?.failed, false, 'run B is untouched')
  await h.ctx.dispose()
})

test('101. W127 CM-9DCF-05: a room switch publishes the deferred notice id before it renames state.json', async (t) => {
  const home = w102PlainHome(t, 'ds-bot-continuous-w127-07-')
  const noticeJournal = join(home, 'settled-notices.json')
  mkdirSync(noticeJournal)
  const sub = () => ({ id: 'sub-w127b', status: 'running', session: { id: 'sub-w127b', header: { origin: 'subagent', parentSession: 'driver' } } })
  const startSub = (h) => { for (const fn of h.ctx.listeners.get('subagent/start') ?? []) fn.call({ session: { id: 'driver' } }, { id: 'sub-w127b' }) }
  const notice = w119Notice('notice-w127b', 'sub-w127b')
  const h1 = await startHost(t, { home, liveAgents: [sub()] })
  startSub(h1)
  h1.emit('driver', 'user/message', notice)
  assert.equal(h1.rt.hasSubagents('driver'), true, 'the unrecorded notice is deferred')
  await h1.rt.save({ required: true })
  rmSync(noticeJournal, { recursive: true })                  // writes recover
  const room = { id: 'room-w127', name: 'W127', sessionId: 'room-old', parts: [] }
  h1.rt.state.rooms['room-w127'] = room
  const snapshot = mkdtempSync(join(tmpdir(), 'ds-bot-continuous-w127-07s-'))
  t.after(() => rmSync(snapshot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  let taken = false
  h1.rt.capabilitiesStateSaved = () => { if (!taken) { taken = true; cpSync(home, snapshot, { recursive: true }) } }
  await h1.rt.commitRoomPart(room, 'room-old', 'room-new', { id: 'seg-w127', sessionId: 'room-old' })
  assert.equal(taken, true)
  await h1.ctx.dispose()

  const h2 = await startHost(t, { home: snapshot, liveAgents: [sub()] })
  startSub(h2)
  h2.emit('driver', 'user/message', notice)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(h2.rt.hasSubagents('driver'), true, 'the old notice must not clear the replacement')
  await h2.ctx.dispose()
})

// ---- #W134 unified settlement redesign (W130 findings) ----------------------------------
test('102. W130 W127-01: a receipt read while the store is unreadable keeps its identity and never consumes another recipient\'s reply', async (t) => {
  const home = w102PlainHome(t, 'ds-bot-continuous-w130-01-')
  const h2 = await startHost(t, { home, captureResume: true, sessionEvents: () => [] })
  const realLookup = h2.rt.coordination.lookupDelivery
  const realList = h2.rt.coordination.listAllDeliveries
  const reply = id => h2.rt.coordination.upsertDelivery('driver', w83Delivery(id, { role: 'reply', fromId: 'planner', toId: 'driver', receiptSessions: undefined }), Date.now())
  const read = id => h2.emit('planner', 'user/message', { source: w83Src(id), content: [{ type: 'text', text: 'x' }] })
  // The list read comes back empty (what a failed read returns): that is not "no row".
  reply('ex-w130-01')
  h2.rt.coordination.listAllDeliveries = () => []
  read('ex-w130-01')
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(h2.rt.coordination.deliveryStatus('ex-w130-01'), 'queued', 'Driver\'s reply must not be consumed by Planner\'s receipt')
  h2.rt.coordination.listAllDeliveries = realList
  // The row lookup itself is unavailable: the receipt is held with its identity, then retired.
  reply('ex-w130-01b')
  h2.rt.coordination.lookupDelivery = () => ({ ok: false })
  read('ex-w130-01b')
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(h2.rt.coordination.deliveryStatus('ex-w130-01b'), 'queued')
  h2.rt.coordination.lookupDelivery = realLookup
  assert.equal(await h2.rt.flushPendingWithdrawals(), true, 'the held receipt is retired: it is not the reply\'s')
  assert.equal(h2.rt.coordination.deliveryStatus('ex-w130-01b'), 'queued')
  await h2.ctx.dispose()
})

test('103. W130 W99-03: a cold-history receipt whose consumed write changes nothing is journaled and retried', async (t) => {
  const home = w102PlainHome(t, 'ds-bot-continuous-w130-02-')
  const h1 = await startHost(t, { home })
  h1.rt.coordination.upsertDelivery('planner', w83Delivery('ex-w130-02', { receiptSessions: undefined }), Date.now() - 10_000)
  await h1.ctx.dispose()
  const journal = join(home, 'withdrawal-flushes.json')
  const h2 = await startHost(t, { home, captureResume: true, sessionEvents: w102Consumed('ex-w130-02') })
  const realMark = h2.rt.coordination.markDeliveryConsumed
  h2.rt.coordination.markDeliveryConsumed = () => 0
  await h2.resumeFn()
  await h2.waitUntil(() => existsSync(journal))
  assert.equal(h2.rt.coordination.deliveryStatus('ex-w130-02'), 'queued')
  assert.equal(existsSync(journal), true, 'the unconfirmed settlement is journaled')
  h2.rt.coordination.markDeliveryConsumed = realMark
  assert.equal(await h2.rt.flushPendingWithdrawals(), true)
  assert.equal(h2.rt.coordination.deliveryStatus('ex-w130-02'), 'consumed')
  assert.equal(existsSync(journal), false)
  await h2.ctx.dispose()
})

test('104. W130 W130-01: a receipt with no delivery row never charges another owner\'s reservation', async (t) => {
  const home = w102PlainHome(t, 'ds-bot-continuous-w130-03-')
  const h = await startHost(t, { home, captureResume: true, sessionEvents: () => [] })
  h.rt.coordination.upsertContinuousExchange({ exchangeId: 'ex-w130-03', botId: 'reviewer', runId: 'run-reviewer', state: 'reserved', toBotId: 'reviewer' })
  assert.equal(h.rt.coordination.getContinuousExchange('ex-w130-03')?.state, 'reserved')
  h.emit('planner', 'user/message', { source: w83Src('ex-w130-03'), content: [{ type: 'text', text: 'x' }] })
  await new Promise(resolve => setTimeout(resolve, 40))
  const exchange = h.rt.coordination.getContinuousExchange('ex-w130-03')
  assert.equal(exchange?.state, 'reserved', 'a missing delivery row cannot establish who owns the reservation')
  assert.equal(exchange?.charged, false)
  await h.ctx.dispose()
})

test('105. W130 CM-9DCF-01: a copy replaced by an equal message still blocks the flush', async (t) => {
  const home = w102PlainHome(t, 'ds-bot-continuous-w130-04-')
  const h1 = await startHost(t, { home })
  h1.rt.coordination.upsertDelivery('planner', w83Delivery('ex-w130-04'), Date.now() - 10_000)
  await h1.ctx.dispose()
  const h2 = await startHost(t, { home, captureResume: true, sessionEvents: () => [] })
  const { current, prior } = w83TwoParts(h2, 'ex-w130-04')
  const realRemove = prior.inbox.remove
  // remove() reports success but a new message object with the same source takes its place.
  prior.inbox.remove = (id) => {
    const at = prior.inbox.nextTurn.findIndex(message => message.id === id)
    if (at === -1) return false
    prior.inbox.nextTurn[at] = { ...prior.inbox.nextTurn[at], id: `${id}-again` }
    return true
  }
  const flushed = []
  h2.ctx.sessions.flush = async (session) => { flushed.push(session?.id) }
  current.inbox.nextTurn.length = 0
  h2.emit('planner', 'user/message', { source: w83Src('ex-w130-04'), content: [{ type: 'text', text: 'x' }] })
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.deepEqual(flushed, [], 'a matching copy is still runnable: nothing is flushed')
  assert.notEqual(h2.rt.coordination.deliveryStatus('ex-w130-04'), 'consumed')
  prior.inbox.remove = realRemove
  assert.equal(await h2.rt.flushPendingWithdrawals(), true)
  assert.equal(w102Copies(prior, 'ex-w130-04'), 0)
  assert.equal(h2.rt.coordination.deliveryStatus('ex-w130-04'), 'consumed')
  await h2.ctx.dispose()
})

test('106. W130 W130-02: a journaled settlement without a sender is still carried out after a reload', async (t) => {
  const home = w102PlainHome(t, 'ds-bot-continuous-w130-05-')
  const h1 = await startHost(t, { home })
  h1.rt.coordination.upsertDelivery('planner', w83Delivery('ex-w130-05'), Date.now() - 10_000)
  await h1.ctx.dispose()
  const receiptKey = JSON.stringify(['ex-w130-05', 'request', false, false, false])
  const journal = join(home, 'withdrawal-flushes.json')
  writeFileSync(journal, JSON.stringify({ version: 2, sessions: { 'planner-part-1': [{ exchangeId: 'ex-w130-05', receiptKey, settle: { receiptKey, sessionId: 'planner' } }] } }))
  const h2 = await startHost(t, { home, captureResume: true, sessionEvents: () => [] })
  assert.equal(await h2.rt.flushPendingWithdrawals(), true)
  assert.equal(h2.rt.coordination.deliveryStatus('ex-w130-05'), 'consumed', 'the read request must not be delivered again')
  assert.equal(existsSync(journal), false)
  await h2.ctx.dispose()
})

test('107. W130 W127-03: a deferred failure notice id is recorded only after the owner\'s failed flag is saved', async (t) => {
  const home = w102PlainHome(t, 'ds-bot-continuous-w130-06-')
  const noticeJournal = join(home, 'settled-notices.json')
  mkdirSync(noticeJournal)
  const sub = { id: 'sub-w130', status: 'running', session: { id: 'sub-w130', header: { origin: 'subagent', parentSession: 'driver' } } }
  const h = await startHost(t, { home, liveAgents: [sub] })   // run A: adopted at startup
  const fire = (name, info) => { for (const fn of h.ctx.listeners.get(name) ?? []) fn.call({ session: { id: 'driver' } }, info) }
  const failed = w119Notice('notice-w130', 'sub-w130')
  failed.source = { ...failed.source, stopReason: 'failed' }
  h.emit('driver', 'user/message', failed)
  await new Promise(resolve => setTimeout(resolve, 10))
  fire('subagent/end', { id: 'sub-w130' })
  fire('subagent/start', { id: 'sub-w130', runId: 'rb' })
  const realSave = h.rt.save
  h.rt.save = () => Promise.reject(new Error('state save failed'))
  rmSync(noticeJournal, { recursive: true })                  // notice writes recover; state saves do not
  await new Promise(resolve => setTimeout(resolve, 260))
  const noticeIds = () => (existsSync(noticeJournal) ? readFileSync(noticeJournal, 'utf8') : '')
  assert.equal(noticeIds().includes('notice-w130'), false, 'the notice is not recorded while the failure is unsaved')
  h.rt.save = realSave
  const onDisk = () => Object.values(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).bots ?? {}).flatMap(bot => bot.continuousSubagents ?? [])
  await h.waitUntil(() => noticeIds().includes('notice-w130'), 4000)
  assert.equal(onDisk().find(r => r.subagentRunId === undefined)?.failed, true, 'run A\'s failure reached disk before the notice was recorded')
  await h.ctx.dispose()
})

test('108. W130 CM-9DCF-05: a notice deferred during the room-switch write is on disk before the rename', async (t) => {
  const home = w102PlainHome(t, 'ds-bot-continuous-w130-07-')
  const noticeJournal = join(home, 'settled-notices.json')
  mkdirSync(noticeJournal)
  const sub = () => ({ id: 'sub-w130b', status: 'running', session: { id: 'sub-w130b', header: { origin: 'subagent', parentSession: 'driver' } } })
  const startSub = (h) => { for (const fn of h.ctx.listeners.get('subagent/start') ?? []) fn.call({ session: { id: 'driver' } }, { id: 'sub-w130b' }) }
  const notice = w119Notice('notice-w130b', 'sub-w130b')
  const h1 = await startHost(t, { home, liveAgents: [sub()] })
  startSub(h1)
  await h1.rt.save({ required: true })
  const room = { id: 'room-w130', name: 'W130', sessionId: 'room-old', parts: [] }
  h1.rt.state.rooms['room-w130'] = room
  const snapshot = mkdtempSync(join(tmpdir(), 'ds-bot-continuous-w130-07s-'))
  t.after(() => rmSync(snapshot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  let taken = false
  h1.rt.capabilitiesStateSaved = () => { if (!taken) { taken = true; cpSync(home, snapshot, { recursive: true }) } }
  let checks = 0
  // The notice arrives while the successor snapshot is being written (the second check runs after that write).
  const valid = () => {
    checks += 1
    if (checks === 2) {
      h1.emit('driver', 'user/message', notice)
      rmSync(noticeJournal, { recursive: true })              // writes recover right after
    }
    return true
  }
  await h1.rt.commitRoomPart(room, 'room-old', 'room-new', { id: 'seg-w130', sessionId: 'room-old' }, valid)
  assert.equal(taken, true)
  await h1.ctx.dispose()

  const h2 = await startHost(t, { home: snapshot, liveAgents: [sub()] })
  startSub(h2)
  h2.emit('driver', 'user/message', notice)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(h2.rt.hasSubagents('driver'), true, 'the old notice must not clear the replacement')
  await h2.ctx.dispose()
})

// A receipt can arrive before durable deliveries have been loaded into the live queue.
const w139Host = async (t, options = {}) => {
  const home = w102PlainHome(t, 'ds-bot-w139-')
  const h = await startHost(t, { home, captureResume: true, sessionEvents: () => [], ...options })
  t.after(() => h.ctx.dispose())
  return { h, home, db: h.rt.coordination }
}
const w139Read = (h, id) => h.emit('planner', 'user/message', { source: w83Src(id), content: [] })

test('109. W139 W127-01: recovering a same-key row validates the reading Session', async (t) => {
  const { h, db } = await w139Host(t)
  const id = 'receipt-109'
  db.upsertDelivery('reviewer', w83Delivery(id, { toId: 'reviewer', receiptSessions: [] }))
  const lookup = db.lookupDelivery
  db.lookupDelivery = () => { db.lookupDelivery = lookup; return { ok: false } }
  w139Read(h, id)
  await h.rt.flushPendingWithdrawals()
  assert.equal(db.deliveryStatus(id), 'queued')
})

test('110. W139 W137-01: delayed lookup still withdraws the sibling inbox copy', async (t) => {
  const { h, db } = await w139Host(t)
  const id = 'receipt-110'
  db.upsertDelivery('planner', w83Delivery(id))
  const { current, prior } = w83TwoParts(h, id)
  current.inbox.nextTurn.length = 0
  const lookup = db.lookupDelivery
  db.lookupDelivery = () => ({ ok: false })
  w139Read(h, id)
  assert.equal(await h.rt.flushPendingWithdrawals(), false)
  db.lookupDelivery = lookup
  assert.equal(await h.rt.flushPendingWithdrawals(), true)
  assert.equal(w102Copies(prior, id), 0)
  assert.equal(db.deliveryStatus(id), 'consumed')
})

test('111. W139 W99-03: a cold-history receipt survives a refused sibling removal', async (t) => {
  const id = 'receipt-111'
  const home = w102PlainHome(t, 'ds-bot-w139-cold-')
  const seed = await startHost(t, { home })
  seed.rt.coordination.upsertDelivery('planner', w83Delivery(id))
  await seed.ctx.dispose()
  const h = await startHost(t, { home, captureResume: true, sessionEvents: w102Consumed(id) })
  t.after(() => h.ctx.dispose())
  const { prior } = w83TwoParts(h, id)
  const remove = prior.inbox.remove
  let refused = false
  prior.inbox.remove = () => { refused = true; return false }
  await h.resumeFn()
  await h.waitUntil(() => refused && existsSync(join(home, 'withdrawal-flushes.json')))
  assert.ok(refused)
  assert.equal(h.rt.coordination.deliveryStatus(id), 'queued')
  prior.inbox.remove = remove
  assert.equal(await h.rt.flushPendingWithdrawals(), true)
  assert.equal(h.rt.coordination.deliveryStatus(id), 'consumed')
  assert.equal(w102Copies(prior, id), 0)
  await h.ctx.dispose()
  const next = await startHost(t, { home, captureResume: true, sessionEvents: () => [] })
  await next.resumeFn()
  assert.equal(next.rt.coordination.deliveryStatus(id), 'consumed')
  assert.equal(w113Calls(next, id), 0)
  await next.ctx.dispose()
})

test('112. W139 W127-02: a legacy settlement without a receipt key stays held', async (t) => {
  const home = w102PlainHome(t, 'ds-bot-w139-legacy-')
  const id = 'receipt-112'
  const journal = join(home, 'withdrawal-flushes.json')
  writeFileSync(journal, JSON.stringify({ version: 2, sessions: { planner: [
    { exchangeId: id, settle: { senderSessionId: 'driver' } },
  ] } }))
  const h = await startHost(t, { home, captureResume: true })
  t.after(() => h.ctx.dispose())
  h.rt.coordination.upsertDelivery('reviewer', w83Delivery(id, { toId: 'reviewer', receiptSessions: [] }))
  assert.equal(await h.rt.flushPendingWithdrawals(), false)
  assert.equal(h.rt.coordination.deliveryStatus(id), 'queued')
  assert.equal(existsSync(journal), true)
})

test('113. W139 CM-9DCF-01: legacy withdrawal checks the replacement message by receipt', async (t) => {
  const home = w102PlainHome(t, 'ds-bot-w139-legacy-copy-')
  writeFileSync(join(home, 'withdrawal-flushes.json'), JSON.stringify(['planner-part-1']))
  const h = await startHost(t, { home, captureResume: true })
  t.after(() => h.ctx.dispose())
  const id = 'receipt-113'
  h.rt.coordination.upsertDelivery('planner', w83Delivery(id))
  h.rt.coordination.markDeliveryConsumed(id)
  const { prior } = w83TwoParts(h, id)
  const remove = prior.inbox.remove
  prior.inbox.remove = msg => {
    const removed = remove(msg)
    if (removed) prior.inbox.nextTurn.push({ id: msg + '-again', source: w83Src(id) })
    return removed
  }
  let flushed = 0
  h.ctx.sessions.flush = async () => { flushed++ }
  assert.equal(await h.rt.flushPendingWithdrawals(), false)
  assert.equal(flushed, 0)
  prior.inbox.remove = remove
  assert.equal(await h.rt.flushPendingWithdrawals(), true)
})

test('114. W139 CM-9DCF-01: a copy arriving during flush still needs withdrawal', async (t) => {
  const { h, db, home } = await w139Host(t)
  const id = 'receipt-114'
  db.upsertDelivery('planner', w83Delivery(id))
  const { current, prior } = w83TwoParts(h, id)
  current.inbox.nextTurn.length = 0
  let reinsert = true
  h.ctx.sessions.flush = async () => {
    await Promise.resolve()
    if (reinsert) prior.inbox.nextTurn.push({ id: 'returned', source: w83Src(id) })
  }
  w139Read(h, id)
  await h.waitUntil(() => w102Copies(prior, id) > 0)
  assert.equal(await h.rt.flushPendingWithdrawals(), false)
  assert.equal(db.deliveryStatus(id), 'queued')
  assert.equal(existsSync(join(home, 'withdrawal-flushes.json')), true)
  reinsert = false
  assert.equal(await h.rt.flushPendingWithdrawals(), true)
  assert.equal(db.deliveryStatus(id), 'consumed')
  assert.equal(w102Copies(prior, id), 0)
})

test('115. W139 W130-01: only the matching sender and destination reservation is charged', async (t) => {
  const { h, db } = await w139Host(t)
  for (const [owner, dest, charged] of [['reviewer', 'driver', false], ['driver', 'reviewer', false], ['driver', 'planner', true]]) {
    const id = 'receipt-115-' + owner + '-' + dest
    db.upsertDelivery('planner', w83Delivery(id))
    db.upsertContinuousExchange({ exchangeId: id, botId: owner, runId: 'sample-run', toBotId: dest, toUser: true, state: 'reserved' })
    w139Read(h, id)
    await h.waitUntil(() => db.deliveryStatus(id) === 'consumed')
    assert.equal(db.deliveryStatus(id), 'consumed')
    assert.equal(db.getContinuousExchange(id).charged, charged, owner + ' to ' + dest)
    assert.equal(db.getContinuousExchange(id).state, charged ? 'consumed' : 'reserved')
  }
})

const w139Sub = () => ({ id: 'sub-139', status: 'running', session: { id: 'sub-139', header: { origin: 'subagent', parentSession: 'driver' } } })
const w139Failure = () => {
  const notice = w119Notice('failure-139', 'sub-139')
  notice.source.stopReason = 'failed'
  return notice
}
test('116. W139 W127-03: repeated pending failure waits for the original owner save', async (t) => {
  const { h, home } = await w139Host(t, { liveAgents: [w139Sub()] })
  const journal = join(home, 'settled-notices.json')
  mkdirSync(journal)
  const notice = w139Failure()
  h.emit('driver', 'user/message', notice)
  await h.rt.save({ required: true })
  const save = h.rt.save
  h.rt.save = async () => { throw new Error('state unavailable') }
  try {
    rmSync(journal, { recursive: true })
    h.emit('driver', 'user/message', notice)
    await Promise.resolve()
    assert.equal(JSON.parse(readFileSync(journal, 'utf8')).includes('driver\u0000failure-139'), false)
  } finally {
    h.rt.save = save
  }
  await h.waitUntil(() => JSON.parse(readFileSync(journal, 'utf8')).includes('driver\u0000failure-139'))
  const bot = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).bots.driver
  assert.equal(bot.continuousSubagents.find(row => row.childId === 'sub-139').failed, true)
})

test('117. W139 CM-9DCF-05: room publication preserves the failed invocation across reload', async (t) => {
  const home = w102PlainHome(t, 'ds-bot-w139-room-')
  const journal = join(home, 'settled-notices.json')
  mkdirSync(journal)
  const notice = w139Failure()
  const startSub = h => { for (const fn of h.ctx.listeners.get('subagent/start') ?? []) fn.call({ session: { id: 'driver' } }, { id: 'sub-139' }) }
  const h = await startHost(t, { home, liveAgents: [w139Sub()] })
  startSub(h)
  await h.rt.save({ required: true })
  const owner = h.rt.botOf('driver').continuousSubagents.at(-1).settlementId
  const room = { id: 'rotation', name: 'Rotation', sessionId: 'old', parts: [] }
  h.rt.state.rooms.rotation = room
  const snapshot = mkdtempSync(join(tmpdir(), 'ds-bot-w139-snapshot-'))
  t.after(() => rmSync(snapshot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  let taken = false
  h.rt.capabilitiesStateSaved = () => { if (!taken) { taken = true; cpSync(home, snapshot, { recursive: true }) } }
  let checks = 0
  await h.rt.commitRoomPart(room, 'old', 'new', { id: 'seg', sessionId: 'old' }, () => {
    if (++checks === 2) {
      h.emit('driver', 'user/message', notice)
      rmSync(journal, { recursive: true })
    }
    return true
  })
  assert.ok(taken)
  await h.ctx.dispose()
  const restored = await startHost(t, { home: snapshot, liveAgents: [w139Sub()] })
  t.after(() => restored.ctx.dispose())
  startSub(restored)
  restored.emit('driver', 'user/message', notice)
  assert.equal(restored.rt.hasSubagents('driver'), true)
  await restored.rt.save({ required: true })
  const bot = JSON.parse(readFileSync(join(snapshot, 'state.json'), 'utf8')).bots.driver
  assert.equal(bot.continuousSubagents.find(row => row.settlementId === owner).failed, true)
})

for (const retry of [false, true]) {
  test(`W139-01: restart resolves a cold receipt part (retry=${retry})`, async t => {
    const id = 'cold-receipt'
    const home = w102PlainHome(t, 'ds-bot-cold-receipt-')
    const journal = join(home, 'withdrawal-flushes.json')
    const first = await startHost(t, { home, captureResume: true })
    first.rt.coordination.upsertDelivery('planner', w83Delivery(id))
    first.rt.coordination.lookupDelivery = () => ({ ok: false })
    w139Read(first, id)
    assert.equal(await first.rt.flushPendingWithdrawals(), false)
    assert.equal(JSON.parse(readFileSync(journal)).uncheckedReceipts[0].reader, 'planner')
    await first.ctx.dispose()

    let unavailable = retry
    const old = 'planner-part-1'
    const host = await startHost(t, { home, captureResume: true, failResolve: sid => sid === old && unavailable })
    t.after(() => host.ctx.dispose())
    const prior = host.agentOf(old)
    prior.inbox.nextTurn.push({ id, source: w83Src(id) })
    const db = host.rt.coordination
    const flushed = []
    host.ctx.sessions.flush = async session => {
      if (session.id === old) flushed.push([db.deliveryStatus(id), w102Copies(prior, id)])
    }
    if (retry) {
      assert.equal(await host.rt.flushPendingWithdrawals(), false)
      assert.equal(db.deliveryStatus(id), 'queued')
      assert.ok(existsSync(journal))
      assert.equal(w102Copies(prior, id), 1)
      unavailable = false
    }
    assert.equal(await host.rt.flushPendingWithdrawals(), true)
    assert.deepEqual(flushed, [['queued', 0]])
    assert.equal(w102Copies(prior, id), 0)
    assert.equal(db.deliveryStatus(id), 'consumed')
    assert.equal(existsSync(journal), false)
  })
}

for (const retry of [false, true]) {
  test(`W142-01: live receipt withdraws a cold prior copy (retry=${retry})`, async t => {
    const id = 'live-cold-receipt'
    const old = 'planner-part-1'
    let unavailable = retry
    let attempts = 0
    const { h, home, db } = await w139Host(t, { failResolve: sid => {
      if (sid !== old) return false
      attempts++
      return unavailable
    } })
    const prior = h.agentOf(old)
    prior.inbox.nextTurn.push({ id, source: w83Src(id) })
    db.upsertDelivery('planner', w83Delivery(id))
    const flushed = []
    h.ctx.sessions.flush = async session => {
      if (session.id === old) flushed.push([db.deliveryStatus(id), w102Copies(prior, id)])
    }
    w139Read(h, id)
    const journal = join(home, 'withdrawal-flushes.json')
    if (retry) {
      await h.waitUntil(() => attempts > 0)
      assert.equal(db.deliveryStatus(id), 'queued')
      assert.ok(existsSync(journal))
      assert.equal(w102Copies(prior, id), 1)
      unavailable = false
      assert.equal(await h.rt.flushPendingWithdrawals(), true)
    }
    await h.waitUntil(() => db.deliveryStatus(id) === 'consumed' && !existsSync(journal))
    assert.ok(attempts > 0)
    assert.deepEqual(flushed, [['queued', 0]])
    assert.equal(db.deliveryStatus(id), 'consumed')
    assert.equal(existsSync(journal), false)
  })
}

test('W142-02: fast startup settles an unchecked-receipt-only journal', async t => {
  const home = w102PlainHome(t, 'ds-bot-fast-receipt-')
  const id = 'fast-receipt'
  const journal = join(home, 'withdrawal-flushes.json')
  writeFileSync(journal, JSON.stringify({ version: 2, sessions: {}, uncheckedReceipts: [
    { exchangeId: id, reader: 'planner', receiptKey: receiptKeyOf(w83Src(id)), senderSessionId: 'driver' },
  ] }))
  // The row becomes available after startup has selected its empty-queue path.
  const h = await startHost(t, { home, captureResume: true, captureFastStartup: true })
  h.rt.coordination.upsertDelivery('planner', w83Delivery(id))
  await h.resumeFn()
  await h.waitUntil(() => !existsSync(journal))
  assert.equal(h.rt.coordination.deliveryStatus(id), 'consumed')
  assert.equal(existsSync(journal), false)
})

test('W143-01: a live receipt settles without reopening the reading Session', async t => {
  const id = 'active-reader-receipt'
  const { h, home, db } = await w139Host(t, { failResolve: sid => sid === 'planner' })
  db.upsertDelivery('planner', w83Delivery(id, { receiptSessions: [] }))
  w139Read(h, id)
  assert.equal(db.deliveryStatus(id), 'consumed')
  assert.equal(existsSync(join(home, 'withdrawal-flushes.json')), false)
})

test('W143-01: the reading prior part still withdraws its live duplicate and cold destination copy', async t => {
  const id = 'active-prior-receipt'
  const { h, home, db } = await w139Host(t)
  const { current, prior } = w83TwoParts(h, id)
  h.ctx.agents.delete('planner')
  db.upsertDelivery('planner', w83Delivery(id))
  const flushed = []
  h.ctx.sessions.flush = async session => {
    flushed.push(session.id)
    assert.equal(w102Copies(current, id), 0)
    assert.equal(w102Copies(prior, id), 0)
    assert.equal(db.deliveryStatus(id), 'queued')
  }

  h.emit(prior.id, 'user/message', { source: w83Src(id), content: [] })
  assert.equal(w102Copies(prior, id), 0)
  await h.waitUntil(() => db.deliveryStatus(id) === 'consumed' && !existsSync(join(home, 'withdrawal-flushes.json')))
  assert.deepEqual(flushed.sort(), ['planner', 'planner-part-1'])
  assert.equal(db.deliveryStatus(id), 'consumed')
  assert.equal(existsSync(join(home, 'withdrawal-flushes.json')), false)
})

// Independent functional review controls (synthetic data only).
test('independent passive read: streamed UTF-8 attachment and concurrent final retrieval stay durable once', async t => {
  const h = await passiveResultFixture(t)
  const original = 'review evidence '.repeat(1450) + '中文🙂'.repeat(3000)
  const { fakeAttachments } = await import('./fake-ctx.js')
  const attachments = fakeAttachments()
  const get = h.ctx.get
  h.ctx.get = name => name === 'attachments' ? attachments : get(name)
  const long = await h.rt.attachLong(original, 'review.txt')
  assert.equal(long.length, original.length)
  assert.equal(long.files.length, 1)
  await h.rt.deliver({ fromId: 'reviewer', toId: 'driver', role: 'reply', replyTo: 'extra-long', exchangeId: 'reply:extra-long', workRef: 'W300', ...long, parent: h.parent })
  const slices = []
  let out = await h.tool('read_own_chat', { around: 'result:W300' }, 'driver')
  for (;;) {
    const more = /\n\nMore result text: call read_own_chat with around "([^"]+)" and offset (\d+)\./.exec(out)
    slices.push(out.slice(out.indexOf('\n') + 1, more?.index ?? out.length))
    if (!more) break
    const args = { around: more[1], offset: Number(more[2]) }
    const copies = await Promise.all([h.tool('read_own_chat', args, 'driver'), h.tool('read_own_chat', args, 'driver')])
    assert.equal(copies[0], copies[1])
    out = copies[0]
  }
  assert.equal(slices.join(''), original)
  await h.rt.ledger.flush()
  assert.equal(h.rt.ledger.records('pair-driver-reviewer').filter(r => r.event === 'passive-result-read' && r.id === 'reply:extra-long').length, 1)
  assert.equal(h.rt.state.botRouting.tasks[h.parent.task], 15)
  assert.equal(h.agentOf('driver').calls.length, h.wake)
  assert.equal(h.rt.coordination.getExternalReceipt('reply:extra-long'), undefined)
})

test('independent passive read: task retirement during a read preserves conversation scope and pending accounting', async t => {
  const h = await passiveResultFixture(t)
  const bot = h.rt.botOf('driver')
  const task = { id: 'review-task', sessionId: 'review-task-part', status: 'running', segments: [] }
  bot.tasks = [task]
  h.rt.chatOwners.set(task.sessionId, bot.id)
  h.rt.taskOwners.set(task.sessionId, { botId: bot.id, taskId: task.id })
  await h.rt.deliver({ fromId: 'reviewer', toId: 'driver', role: 'reply', replyTo: 'task-review', exchangeId: 'reply:task-review', workRef: 'W301', sessionId: task.sessionId, address: { taskId: task.id }, text: 'task review complete', parent: h.parent })
  assert.match(await h.tool('read_own_chat', { around: 'result:pending' }, task.sessionId), /result:W301/)
  assert.ok(!(await h.tool('read_own_chat', { around: 'result:W301' }, 'driver')).includes('task review complete'))
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const redact = h.rt.redactCompleteText
  h.rt.redactCompleteText = async text => { entered.resolve(); await release.promise; return redact(text) }
  const pending = h.tool('read_own_chat', { around: 'result:W301' }, task.sessionId)
  await entered.promise
  task.status = 'completed'
  release.resolve()
  assert.ok(!(await pending).includes('task review complete'))
  assert.equal(h.rt.exchangesOf('driver', 'reviewer').find(row => row.id === 'reply:task-review').passiveRead, false)
  assert.equal(h.rt.state.botRouting.tasks[h.parent.task], 15)
  assert.equal(h.agentOf(task.sessionId).calls.length, 0)
})

test('independent passive read: previously completed result remains retrievable after ordinary pair-cache eviction', async t => {
  const h = await passiveResultFixture(t)
  // Populate ordinary durable pair books using synthetic team identities. The ledger
  // intentionally maintains a bounded cache, so a cache reload is normal behavior.
  for (let i = 0; i < 34; i += 1) {
    const from = `review-peer-${i}`
    h.rt.state.bots[from] = { id: from, name: `Review peer ${i}`, sessionId: from, createdAt: 10 + i }
    const book = `pair-driver-${from}`
    const id = `reply:synthetic-${i}`
    h.rt.ledger.append(book, { id, from, to: 'driver', role: 'reply', replyTo: `synthetic-${i}`, workRef: `W${500 + i}`, text: `synthetic completed result ${i}`, time: 10 + i })
    h.rt.ledger.append(book, { event: 'delivered', id, sessionId: 'driver', passive: true, passiveReason: 'task-turn-limit', time: 10 + i })
    await h.rt.ledger.written(book)
  }
  const row = h.rows[0]
  const visible = await h.tool('read_own_chat', { around: 'result:pending' }, 'driver')
  assert.ok(visible.includes(`result:${row.ref}`))
  const priorItem = h.rt.passiveResultsOf('driver').find(item => item.record.id === `reply:${row.id}`)
  const freshItem = h.rt.passiveResultsOf('driver').find(item => item.record.id === `reply:${row.id}`)
  assert.deepEqual(priorItem.record, freshItem.record)
  assert.deepEqual(priorItem.mark, freshItem.mark)
  assert.notEqual(priorItem.record, freshItem.record, 'ledger eviction must reload equal records as new objects')
  assert.notEqual(priorItem.mark, freshItem.mark)
  const result = await h.tool('read_own_chat', { around: `result:${row.ref}` }, 'driver')
  const retry = await h.tool('read_own_chat', { around: `result:${row.ref}` }, 'driver')
  assert.equal(h.rt.state.botRouting.tasks[h.parent.task], 15)
  assert.equal(h.agentOf('driver').calls.length, h.wake)
  assert.ok(result.endsWith(row.text), 'valid result remains retrievable even if its pair book is reloaded')
  assert.equal(retry, result)
  assert.equal(h.rt.exchangesOf('driver', 'reviewer').find(item => item.id === `reply:${row.id}`).passiveRead, true)
  await h.rt.ledger.flush()
  assert.equal(h.rt.ledger.records('pair-driver-reviewer').filter(r => r.event === 'passive-result-read' && r.id === `reply:${row.id}`).length, 1)
  assert.ok(h.rt.ledger.cachedBooks() <= 32)
  assert.equal(Object.keys(h.rt.state.works).length, 0)
})

test('independent passive read: replaced or deleted records cannot authorize an in-progress read', async t => {
  const h = await passiveResultFixture(t)
  const book = 'pair-driver-reviewer'
  const row = h.rows[0]
  const original = h.rt.passiveResultsOf('driver').find(item => item.record.id === `reply:${row.id}`)
  const redact = h.rt.redactCompleteText
  const readDuring = async mutate => {
    const entered = Promise.withResolvers(), release = Promise.withResolvers()
    h.rt.redactCompleteText = async text => { entered.resolve(); await release.promise; return redact(text) }
    const pending = h.tool('read_own_chat', { around: `result:${row.ref}` }, 'driver')
    await entered.promise
    await mutate()
    release.resolve()
    const result = await pending
    h.rt.redactCompleteText = redact
    assert.match(result, /^No completed passive result/)
    assert.ok(!result.includes(row.text))
  }
  const replacement = { ...original.record, text: 'Replacement verdict, same work identity' }
  await readDuring(async () => {
    h.rt.ledger.append(book, replacement)
    h.rt.ledger.append(book, { ...original.mark, time: original.mark.time + 1 })
    await h.rt.ledger.written(book)
  })
  assert.equal(h.rt.exchangesOf('driver', 'reviewer').find(item => item.id === replacement.id).passiveRead, false)
  assert.ok((await h.tool('read_own_chat', { around: `result:${row.ref}` }, 'driver')).endsWith(replacement.text))
  await readDuring(async () => { h.rt.ledger.drop(book); await h.rt.ledger.flush(book) })
  assert.match(await h.tool('read_own_chat', { around: `result:${row.ref}` }, 'driver'), /^No completed passive result/)
  assert.equal(h.rt.state.botRouting.tasks[h.parent.task], 15)
  assert.equal(h.agentOf('driver').calls.length, h.wake)
  assert.equal(Object.keys(h.rt.state.works).length, 0)
})

test('independent passive read: changed delivery version cannot inherit a read marker or continuation', async t => {
  const h = await passiveResultFixture(t)
  const book = 'pair-driver-reviewer'
  const id = 'reply:version-test'
  const text = 'Same exact verdict content. '.repeat(1000)
  await h.rt.deliver({ fromId: 'reviewer', toId: 'driver', role: 'reply', replyTo: 'version-test', exchangeId: id, workRef: 'W302', text, parent: h.parent })
  const first = await h.tool('read_own_chat', { around: 'result:W302' }, 'driver')
  const more = /\n\nMore result text: call read_own_chat with around "([^"]+)" and offset (\d+)\./.exec(first)
  assert.ok(more)
  const args = { around: more[1], offset: Number(more[2]) }
  assert.ok((await h.tool('read_own_chat', args, 'driver')).endsWith(text.slice(args.offset)))
  const item = h.rt.passiveResultsOf('driver').find(item => item.record.id === id)
  assert.equal(item.read, true)
  // Rebuild the same pair with identical content and ID but a different delivery marker.
  // Retained old read evidence must not mark the new version as retrieved.
  const oldRead = h.rt.ledger.records(book).find(r => r.event === 'passive-result-read' && r.id === id)
  assert.ok(oldRead)
  h.rt.ledger.drop(book)
  await h.rt.ledger.flush(book)
  h.rt.ledger.append(book, item.record)
  h.rt.ledger.append(book, { ...item.mark, time: item.mark.time + 1 })
  h.rt.ledger.append(book, oldRead)
  await h.rt.ledger.written(book)
  assert.equal(h.rt.exchangesOf('driver', 'reviewer').find(row => row.id === id).passiveRead, false)
  assert.match(await h.tool('read_own_chat', args, 'driver'), /continuation offset changed/)
  assert.equal(h.rt.state.botRouting.tasks[h.parent.task], 15)
  assert.equal(h.agentOf('driver').calls.length, h.wake)
  assert.equal(Object.keys(h.rt.state.works).length, 0)
})
