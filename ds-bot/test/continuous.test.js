import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { BOT_TURN_LIMIT } from '../src/host/bot-response-policy.js'
import {
  DEFAULT_GATES,
  approveContinuousGate,
  completeContinuousRun,
  draftContinuousRun,
  gateContinuousRun,
  pauseContinuousRun,
  passContinuousStage,
  recordContinuousProgress,
  resumeContinuousRun,
  reworkContinuousStage,
  startContinuousRun,
  stewardSnapshot,
  stopContinuousRun,
} from '../src/host/continuous.js'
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

async function startHost(t, { home: existingHome } = {}) {
  const home = existingHome ?? mkdtempSync(join(tmpdir(), 'ds-bot-continuous-'))
  if (existingHome === undefined) {
    writeFileSync(join(home, 'state.json'), JSON.stringify(seedState()))
  }
  const ctx = fakeContext()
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
    sessionController: { create: async () => ({ sessionId: 's1' }), resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }), selectModel: async () => {} },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const rt = createRuntime(ctx, { home })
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
  return { home, ctx, rt, agentOf, emit, tool }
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

  // Child closes its work but its return sits wedged as closed_unread.
  delete h.rt.state.works[work.exchangeId]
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

test('3. Stage-scoped budget resets BOT_TURN_LIMIT across stages while enforcing 8/stage and maxTotalTurns', async (t) => {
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

  // 4 turns per stage x 3 stages = 12 total turns (> BOT_TURN_LIMIT=8) succeeds cleanly.
  for (let s = 0; s < 3; s += 1) {
    for (let turn = 0; turn < 4; turn += 1) {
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
  assert.equal(h.rt.botOf('driver').continuous.totalTurns, 12)
  const completed = await h.tool('continuous_run', { action: 'complete', evidence: 'All green', summary: 'Shipped 3 stages' }, 'driver')
  assert.match(completed, /Complete\./)
  assert.equal(h.rt.continuousActiveTimerCount(), 0)

  // Single-stage loop against a responsibility-scoped Bot hits BOT_TURN_LIMIT (8) via fixed bot-response-policy.js.
  await h.tool('continuous_run', {
    action: 'start',
    title: 'Single-stage loop',
    objective: 'Verify per-stage cap',
    acceptance: 'Done',
    stages: [{ id: 'S1', title: 'Loop', acceptance: 'Done' }],
    max_total_turns: 20,
  }, 'driver')
  assert.equal(h.rt.botOf('driver').pastContinuous.length, 1, 'previous completed run archived to pastContinuous')

  for (let i = 1; i <= BOT_TURN_LIMIT; i += 1) {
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
  await assert.rejects(
    () => h.tool('delegate_work', { to: 'Planner', goal: 'Loop iteration 9', task_category: 'coordination' }, 'driver'),
    /task-turn-limit/,
  )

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

  // Approving gate re-activates run, re-attaches timer, and allows dispatch.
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
  await h.tool('continuous_run', { action: 'approve_gate', note: 'try once more' }, 'driver')

  // Real work tool increments progressCount via turns.js hook.
  h.emit('driver', 'turn/start', { turn: 2 })
  h.emit('driver', 'tool/call', { callId: 'c4', name: 'bash', arguments: '{"command":"npm test"}' })
  assert.equal(h.rt.botOf('driver').continuous.stages[0].progressCount, 1)

  // stewardSnapshot captures structured compaction-safe state.
  const snap = h.rt.continuousStewardSnapshot('driver')
  assert.equal(snap.title, 'Progress guard test')
  assert.equal(snap.status, 'active')
  assert.equal(snap.stageId, 'S1')
  assert.deepEqual(snap.gates, DEFAULT_GATES)

  // Own-chat turn/end invokes continuousSettled cleanly (and flushes any closed_unread work).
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
  assert.ok(approveContinuousGate(bot, { note: 'ok' }, 240).run)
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

  // tool/call + tool/ptc-dispatch-start with the same callId/subCallId count once.
  h.emit('driver', 'turn/start', { turn: 1 })
  h.emit('driver', 'tool/call', { callId: 'dup-1', name: 'edit', arguments: '{}' })
  h.emit('driver', 'tool/ptc-dispatch-start', { subCallId: 'dup-1', name: 'edit', arguments: {} })
  h.emit('driver', 'tool/ptc-dispatch-start', { subCallId: 'ptc-2', name: 'bash', arguments: '{}' })
  assert.equal(h.rt.botOf('driver').continuous.stages[0].progressCount, 2)
  h.emit('driver', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  // Unread flush matches exact work identity rather than any reply from the same peer.
  h.rt.restoreDelivery('driver', {
    fromId: 'planner',
    fromName: 'Planner',
    toId: 'driver',
    role: 'reply',
    replyTo: 'ex-other',
    workRef: 'W99',
    exchangeId: 'reply:ex-other',
    text: 'Wrong work reply',
  })
  const flushTarget = await h.rt.flushContinuousUnread('driver', 'W1', { exchangeId: 'ex-1', toBotId: 'planner' })
  assert.equal(flushTarget.flushed, true)
  assert.notEqual(flushTarget.source, 'unread-queue')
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

