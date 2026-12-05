// Continuous Mode (Bot-Chat Autonomous Driver): persistent multi-stage autonomous
// runs owned by a single Bot in its own chat, with stage-scoped policy budgets,
// hard stop gates, non-work progress guards, compaction snapshots, and a zero-token
// host stall reconciler.
import { randomUUID } from 'node:crypto'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { isSilentTurnText, isWorkTool } from './constants.js'
import { headOf } from './text.js'
import { output } from './tools.js'
import { newTaskContext } from './bot-response-policy.js'

export const DEFAULT_GATES = ['merge', 'push', 'release', 'decision']
export const NOTIFY_MODES = ['gates_and_milestones', 'milestones', 'verbose']
export const DEFAULT_NOTIFY = 'gates_and_milestones'
export const DEFAULT_MAX_TOTAL_TURNS = 40
export const DEFAULT_MAX_REWORKS_PER_STAGE = 4
export const DEFAULT_STALL_TIMEOUT_MS = 300_000
export const DEFAULT_MAX_RECOVERY_ATTEMPTS = 2
export const DEFAULT_RECONCILE_INTERVAL_MS = 60_000

const TITLE_MAX = 80
const BRIEF_MAX = 2000
const TEXT_MAX = 2000
const STAGE_TITLE_MAX = 80
const STAGE_ACCEPTANCE_MAX = 1000
const STAGES_MAX = 20
const GATES_MAX = 20
const GATE_MAX = 60
const REASON_MAX = 500
const EVENT_TEXT_MAX = 300
const EVENTS_MAX = 50
const PAST_MAX = 5

const runId = () => `run_${randomUUID().replace(/-/g, '').slice(0, 8)}`
const tooLong = (what, max) => `${what} is too long: at most ${max}.`
const tooMany = (what, max) => `At most ${max} ${what}.`
const required = (field, action) => `${field} is required for ${action}.`
const noRun = () => 'No continuous run is active. Start one with continuous_run draft or start.'
const wrongState = (run, action, allowed) => `The continuous run is ${run.status}; ${action} needs it to be ${allowed}.`
const isActiveLike = status => status === 'active' || status === 'waiting_gate' || status === 'paused'

export function touchContinuous(run, event, now = Date.now()) {
  run.revision = (run.revision ?? 0) + 1
  run.updatedAt = now
  if (event !== undefined) {
    run.events = [...(run.events ?? []), { at: now, ...event }].slice(-EVENTS_MAX)
  }
}

export function archiveContinuousRun(bot) {
  const run = bot?.continuous
  if (run === undefined) return
  bot.pastContinuous = [...(bot.pastContinuous ?? []), run].slice(-PAST_MAX)
  delete bot.continuous
}

function cleanGates(gates, action) {
  if (gates === undefined) return { gates: [...DEFAULT_GATES] }
  if (!Array.isArray(gates)) return { error: required('gates', action) }
  if (gates.length > GATES_MAX) return { error: tooMany('gates', GATES_MAX) }
  const out = []
  for (const item of gates) {
    const text = String(item ?? '').trim()
    if (text === '') continue
    if (text.length > GATE_MAX) return { error: tooLong('a gate', GATE_MAX) }
    if (!out.includes(text)) out.push(text)
  }
  return { gates: out }
}

function cleanNotify(value) {
  if (value === undefined) return { notify: DEFAULT_NOTIFY }
  const text = String(value).trim()
  if (!NOTIFY_MODES.includes(text)) {
    return { error: `notify must be one of ${NOTIFY_MODES.join(', ')}.` }
  }
  return { notify: text }
}

function cleanPositiveInt(value, fallback, field, { allowZero = false } = {}) {
  if (value === undefined) return { value: fallback }
  const num = Number(value)
  if (!Number.isInteger(num) || (allowZero ? num < 0 : num <= 0)) {
    return { error: `${field} must be ${allowZero ? 'a non-negative' : 'a positive'} integer.` }
  }
  return { value: num }
}

function cleanStages(list, action) {
  if (!Array.isArray(list) || list.length === 0) return { error: required('stages', action) }
  if (list.length > STAGES_MAX) return { error: tooMany('stages', STAGES_MAX) }
  const stages = []
  const usedIds = new Set()
  for (const [index, item] of list.entries()) {
    const n = index + 1
    const title = String(item?.title ?? '').trim()
    if (title === '') return { error: required(`stage ${n} title`, action) }
    if (title.length > STAGE_TITLE_MAX) return { error: tooLong(`stage ${n} title`, STAGE_TITLE_MAX) }
    const acceptance = String(item?.acceptance ?? '').trim()
    if (acceptance.length > STAGE_ACCEPTANCE_MAX) return { error: tooLong(`stage ${n} acceptance`, STAGE_ACCEPTANCE_MAX) }
    const rawId = String(item?.id ?? `S${n}`).trim() || `S${n}`
    const id = usedIds.has(rawId) ? `S${n}` : rawId
    usedIds.add(id)
    stages.push({
      id,
      title,
      acceptance,
      status: index === 0 ? 'active' : 'pending',
      reworks: 0,
      progressCount: 0,
      evidence: null,
      passedAt: null,
      workRefs: [],
    })
  }
  return { stages }
}

export function draftContinuousRun(bot, input = {}, now = Date.now()) {
  const existing = bot.continuous
  if (existing !== undefined && isActiveLike(existing.status)) {
    return { error: wrongState(existing, 'draft', 'new, drafting, complete or stopped') }
  }
  const brief = String(input.brief ?? '').trim()
  const title = String(input.title ?? '').trim()
  if (brief === '' && title === '') return { error: required('brief', 'draft') }
  if (brief.length > BRIEF_MAX) return { error: tooLong('brief', BRIEF_MAX) }
  if (title.length > TITLE_MAX) return { error: tooLong('title', TITLE_MAX) }
  const gates = cleanGates(input.gates, 'draft')
  if (gates.error !== undefined) return gates
  const notify = cleanNotify(input.notify)
  if (notify.error !== undefined) return notify
  if (existing?.status === 'complete' || existing?.status === 'stopped') archiveContinuousRun(bot)
  const drafting = bot.continuous?.status === 'drafting' ? bot.continuous : undefined
  if (drafting !== undefined) {
    if (brief !== '') drafting.brief = brief
    drafting.title = (title || brief.split('\n')[0] || drafting.title).slice(0, TITLE_MAX)
    if (input.gates !== undefined) drafting.gates = gates.gates
    if (input.notify !== undefined) drafting.notify = notify.notify
    touchContinuous(drafting, { kind: 'draft', text: headOf(brief || title, EVENT_TEXT_MAX) }, now)
    return { run: drafting }
  }
  const run = {
    id: runId(),
    title: (title || brief.split('\n')[0] || 'Continuous run').slice(0, TITLE_MAX),
    ...(brief !== '' ? { brief } : {}),
    objective: '',
    acceptance: '',
    status: 'drafting',
    gates: gates.gates,
    notify: notify.notify,
    stages: [],
    current: -1,
    taskContext: newTaskContext(),
    totalTurns: 0,
    maxTotalTurns: DEFAULT_MAX_TOTAL_TURNS,
    maxReworksPerStage: DEFAULT_MAX_REWORKS_PER_STAGE,
    stallTimeoutMs: DEFAULT_STALL_TIMEOUT_MS,
    maxRecoveryAttempts: DEFAULT_MAX_RECOVERY_ATTEMPTS,
    recoveryAttempts: 0,
    lastProgressAt: now,
    lastNudgeAt: null,
    pendingGate: null,
    openWorks: [],
    revision: 0,
    createdAt: now,
    updatedAt: now,
    events: [],
  }
  touchContinuous(run, { kind: 'draft', text: headOf(brief || run.title, EVENT_TEXT_MAX) }, now)
  bot.continuous = run
  return { run }
}

export function startContinuousRun(bot, input = {}, now = Date.now()) {
  const existing = bot.continuous
  if (existing !== undefined && isActiveLike(existing.status)) {
    return { error: wrongState(existing, 'start', 'new, drafting, complete or stopped') }
  }
  const objective = String(input.objective ?? '').trim()
  if (objective === '') return { error: required('objective', 'start') }
  if (objective.length > TEXT_MAX) return { error: tooLong('objective', TEXT_MAX) }
  const acceptance = String(input.acceptance ?? '').trim()
  if (acceptance === '') return { error: required('acceptance', 'start') }
  if (acceptance.length > TEXT_MAX) return { error: tooLong('acceptance', TEXT_MAX) }
  const titleRaw = String(input.title ?? '').trim()
  if (titleRaw.length > TITLE_MAX) return { error: tooLong('title', TITLE_MAX) }
  const stages = cleanStages(input.stages, 'start')
  if (stages.error !== undefined) return stages
  const gates = cleanGates(input.gates ?? existing?.gates, 'start')
  if (gates.error !== undefined) return gates
  const notify = cleanNotify(input.notify ?? existing?.notify)
  if (notify.error !== undefined) return notify
  const maxTotalTurns = cleanPositiveInt(input.maxTotalTurns ?? input.max_total_turns, DEFAULT_MAX_TOTAL_TURNS, 'max_total_turns')
  if (maxTotalTurns.error !== undefined) return maxTotalTurns
  const maxReworks = cleanPositiveInt(input.maxReworksPerStage ?? input.max_reworks_per_stage, DEFAULT_MAX_REWORKS_PER_STAGE, 'max_reworks_per_stage', { allowZero: true })
  if (maxReworks.error !== undefined) return maxReworks
  const stallTimeoutMs = cleanPositiveInt(input.stallTimeoutMs ?? input.stall_timeout_ms, DEFAULT_STALL_TIMEOUT_MS, 'stall_timeout_ms')
  if (stallTimeoutMs.error !== undefined) return stallTimeoutMs
  const maxRecovery = cleanPositiveInt(input.maxRecoveryAttempts ?? input.max_recovery_attempts, DEFAULT_MAX_RECOVERY_ATTEMPTS, 'max_recovery_attempts', { allowZero: true })
  if (maxRecovery.error !== undefined) return maxRecovery

  if (existing?.status === 'complete' || existing?.status === 'stopped') archiveContinuousRun(bot)
  const draft = bot.continuous?.status === 'drafting' ? bot.continuous : undefined
  const run = draft ?? {
    id: runId(),
    revision: 0,
    createdAt: now,
    events: [],
  }
  Object.assign(run, {
    title: (titleRaw || draft?.title || objective.split('\n')[0] || 'Continuous run').slice(0, TITLE_MAX),
    objective,
    acceptance,
    status: 'active',
    gates: gates.gates,
    notify: notify.notify,
    stages: stages.stages,
    current: 0,
    taskContext: newTaskContext(),
    totalTurns: 0,
    maxTotalTurns: maxTotalTurns.value,
    maxReworksPerStage: maxReworks.value,
    stallTimeoutMs: stallTimeoutMs.value,
    maxRecoveryAttempts: maxRecovery.value,
    recoveryAttempts: 0,
    lastProgressAt: now,
    lastNudgeAt: null,
    pendingGate: null,
    openWorks: [],
    updatedAt: now,
  })
  delete run.brief
  delete run.endedAt
  delete run.evidence
  delete run.summary
  delete run.reason
  touchContinuous(run, { kind: 'start', title: run.title, stages: run.stages.length }, now)
  bot.continuous = run
  return { run }
}

export function recordContinuousProgress(bot, toolName, now = Date.now()) {
  const run = bot?.continuous
  if (run === undefined || run.status !== 'active') return { counted: false }
  if (toolName === 'continuous_run' || !isWorkTool(toolName)) return { counted: false }
  const stage = run.stages[run.current]
  if (stage !== undefined) stage.progressCount += 1
  run.recoveryAttempts = 0
  run.lastProgressAt = now
  touchContinuous(run, { kind: 'work_progress', stageId: stage?.id ?? null, tool: toolName }, now)
  return { counted: true, run }
}

export function recordContinuousWorkCompleted(bot, refOrExchangeId, { exchangeId, workRef, toBotId, unread = false, summary = '', replyText = '' } = {}, now = Date.now()) {
  const run = bot?.continuous
  if (run === undefined) return { ok: false, reason: 'no-continuous-run' }
  const work = run.openWorks.find(item =>
    (exchangeId !== undefined && item.exchangeId === exchangeId)
    || (workRef !== undefined && item.ref === workRef)
    || (refOrExchangeId !== undefined && (item.ref === refOrExchangeId || item.exchangeId === refOrExchangeId)),
  )
  if (work === undefined) return { ok: false, reason: 'unknown-work' }
  const wasWorking = work.status === 'working'
  work.status = unread ? 'closed_unread' : 'delivered'
  work.updatedAt = now
  if (toBotId !== undefined && work.toBotId === undefined) work.toBotId = toBotId
  const stage = run.stages[run.current]
  if (wasWorking && stage !== undefined) stage.progressCount += 1
  run.recoveryAttempts = 0
  run.lastProgressAt = now
  touchContinuous(run, {
    kind: 'work_completed',
    stageId: stage?.id ?? null,
    ref: work.ref,
    status: work.status,
    ...(summary ? { text: headOf(summary, EVENT_TEXT_MAX) } : {}),
  }, now)
  const silent = run.notify === 'gates_and_milestones' && isSilentTurnText(replyText)
  return { ok: true, work, run, notifyUser: !silent && run.notify === 'verbose' }
}

export function markContinuousWorkDelivered(bot, { exchangeId, workRef } = {}, now = Date.now()) {
  const run = bot?.continuous
  if (run === undefined) return false
  const work = run.openWorks.find(item =>
    (exchangeId !== undefined && item.exchangeId === exchangeId)
    || (workRef !== undefined && item.ref === workRef),
  )
  if (work === undefined || work.status === 'delivered') return false
  const wasWorking = work.status === 'working'
  work.status = 'delivered'
  work.updatedAt = now
  const stage = run.stages[run.current]
  if (wasWorking && stage !== undefined) stage.progressCount += 1
  run.recoveryAttempts = 0
  run.lastProgressAt = now
  touchContinuous(run, { kind: 'work_delivered', stageId: stage?.id ?? null, ref: work.ref }, now)
  return true
}

export function passContinuousStage(bot, input = {}, now = Date.now()) {
  const run = bot?.continuous
  if (run === undefined) return { error: noRun() }
  if (run.status !== 'active') return { error: wrongState(run, 'stage_pass', 'active') }
  const stage = run.stages[run.current]
  if (stage === undefined) return { error: 'Every stage has already passed. Call continuous_run complete with evidence and a summary.' }
  const evidence = String(input.evidence ?? '').trim()
  if (evidence === '') return { error: required('evidence', 'stage_pass') }
  if (evidence.length > TEXT_MAX) return { error: tooLong('evidence', TEXT_MAX) }
  if ((stage.progressCount ?? 0) <= 0) {
    return {
      error: `Stage ${stage.id} "${stage.title}" cannot pass before verified work progress has been recorded (inspection/meta tools and continuous_run do not count).`,
      code: 'no-verified-progress',
    }
  }
  stage.status = 'passed'
  stage.evidence = evidence
  stage.passedAt = now
  run.current += 1
  const next = run.stages[run.current]
  if (next !== undefined) next.status = 'active'
  // Fresh stage taskContext resets BOT_TURN_LIMIT per stage while run.totalTurns
  // continues enforcing maxTotalTurns across the whole run.
  run.taskContext = newTaskContext()
  run.recoveryAttempts = 0
  run.lastProgressAt = now
  touchContinuous(run, {
    kind: 'stage_pass',
    stageId: stage.id,
    nextStageId: next?.id ?? null,
    text: headOf(evidence, EVENT_TEXT_MAX),
  }, now)
  return { run, stage, next }
}

export function gateContinuousRun(bot, input = {}, now = Date.now()) {
  const run = bot?.continuous
  if (run === undefined) return { error: noRun() }
  if (run.status === 'complete' || run.status === 'stopped') {
    return { error: wrongState(run, 'gate', 'drafting, active, waiting_gate or paused') }
  }
  const kind = String(input.kind ?? 'decision').trim() || 'decision'
  if (kind.length > GATE_MAX) return { error: tooLong('kind', GATE_MAX) }
  const reason = String(input.reason ?? '').trim()
  if (reason.length > REASON_MAX) return { error: tooLong('reason', REASON_MAX) }
  const stage = run.stages[run.current]
  run.status = 'waiting_gate'
  run.pendingGate = { kind, reason, stageId: stage?.id ?? null, at: now }
  touchContinuous(run, { kind: 'gate', gate: kind, stageId: stage?.id ?? null, ...(reason ? { text: headOf(reason, EVENT_TEXT_MAX) } : {}) }, now)
  return { run, gate: run.pendingGate }
}

export function approveContinuousGate(bot, input = {}, now = Date.now()) {
  const run = bot?.continuous
  if (run === undefined) return { error: noRun() }
  if (run.status !== 'waiting_gate') return { error: wrongState(run, 'approve_gate', 'waiting_gate') }
  const gate = run.pendingGate
  const note = String(input.note ?? '').trim()
  if (note.length > REASON_MAX) return { error: tooLong('note', REASON_MAX) }
  run.status = 'active'
  run.pendingGate = null
  run.recoveryAttempts = 0
  run.lastProgressAt = now
  touchContinuous(run, { kind: 'gate_approved', gate: gate?.kind ?? null, ...(note ? { text: headOf(note, EVENT_TEXT_MAX) } : {}) }, now)
  return { run, gate }
}

export function reworkContinuousStage(bot, input = {}, now = Date.now()) {
  const run = bot?.continuous
  if (run === undefined) return { error: noRun() }
  if (run.status !== 'active') return { error: wrongState(run, 'stage_rework', 'active') }
  const stage = run.stages[run.current]
  if (stage === undefined) return { error: 'Every stage has already passed.' }
  const reason = String(input.reason ?? '').trim()
  if (reason === '') return { error: required('reason', 'stage_rework') }
  if (reason.length > REASON_MAX) return { error: tooLong('reason', REASON_MAX) }
  stage.reworks = (stage.reworks ?? 0) + 1
  run.lastProgressAt = now
  touchContinuous(run, { kind: 'stage_rework', stageId: stage.id, reworks: stage.reworks, text: headOf(reason, EVENT_TEXT_MAX) }, now)
  if (stage.reworks > run.maxReworksPerStage) {
    const gated = gateContinuousRun(bot, {
      kind: 'rework_limit',
      reason: `Stage ${stage.id} "${stage.title}" exceeded maxReworksPerStage (${run.maxReworksPerStage}): ${reason}`,
    }, now)
    return { run: gated.run, stage, gated: true, gate: gated.gate }
  }
  return { run, stage, gated: false }
}

export function pauseContinuousRun(bot, input = {}, now = Date.now()) {
  const run = bot?.continuous
  if (run === undefined) return { error: noRun() }
  if (run.status !== 'active') return { error: wrongState(run, 'pause', 'active') }
  const reason = String(input.reason ?? '').trim()
  if (reason.length > REASON_MAX) return { error: tooLong('reason', REASON_MAX) }
  run.status = 'paused'
  touchContinuous(run, { kind: 'pause', ...(reason ? { text: headOf(reason, EVENT_TEXT_MAX) } : {}) }, now)
  return { run }
}

export function resumeContinuousRun(bot, now = Date.now()) {
  const run = bot?.continuous
  if (run === undefined) return { error: noRun() }
  if (run.status !== 'paused') return { error: wrongState(run, 'resume', 'paused') }
  run.status = 'active'
  run.recoveryAttempts = 0
  run.lastProgressAt = now
  touchContinuous(run, { kind: 'resume' }, now)
  return { run }
}

export function completeContinuousRun(bot, input = {}, now = Date.now()) {
  const run = bot?.continuous
  if (run === undefined) return { error: noRun() }
  if (run.status !== 'active') return { error: wrongState(run, 'complete', 'active') }
  const openIdx = run.stages.findIndex(stage => stage.status !== 'passed')
  if (openIdx !== -1) {
    return { error: `Stage ${openIdx + 1} "${run.stages[openIdx].title}" has not passed yet. Pass every stage before complete.` }
  }
  const evidence = String(input.evidence ?? '').trim()
  if (evidence === '') return { error: required('evidence', 'complete') }
  if (evidence.length > TEXT_MAX) return { error: tooLong('evidence', TEXT_MAX) }
  const summary = String(input.summary ?? '').trim()
  if (summary === '') return { error: required('summary', 'complete') }
  if (summary.length > TEXT_MAX) return { error: tooLong('summary', TEXT_MAX) }
  run.status = 'complete'
  run.evidence = evidence
  run.summary = summary
  run.endedAt = now
  touchContinuous(run, { kind: 'complete', text: headOf(summary, EVENT_TEXT_MAX) }, now)
  return { run }
}

export function stopContinuousRun(bot, input = {}, now = Date.now()) {
  const run = bot?.continuous
  if (run === undefined) return { error: noRun() }
  if (!['drafting', 'active', 'waiting_gate', 'paused'].includes(run.status)) {
    return { error: wrongState(run, 'stop', 'drafting, active, waiting_gate or paused') }
  }
  const reason = String(input.reason ?? '').trim()
  if (reason === '') return { error: required('reason', 'stop') }
  if (reason.length > REASON_MAX) return { error: tooLong('reason', REASON_MAX) }
  run.status = 'stopped'
  run.reason = reason
  run.endedAt = now
  touchContinuous(run, { kind: 'stop', text: headOf(reason, EVENT_TEXT_MAX) }, now)
  return { run }
}

export function stewardSnapshot(bot) {
  const run = bot?.continuous
  if (run === undefined) return null
  const stage = run.stages[run.current]
  return {
    runId: run.id,
    title: run.title,
    status: run.status,
    stageIndex: run.current,
    stageCount: run.stages.length,
    stageId: stage?.id ?? null,
    stageTitle: stage?.title ?? null,
    openWorks: (run.openWorks ?? [])
      .filter(work => work.status !== 'delivered')
      .map(({ ref, exchangeId, toBotId, status }) => ({ ref, ...(exchangeId ? { exchangeId } : {}), toBotId, status })),
    pendingGate: run.pendingGate ?? null,
    gates: [...(run.gates ?? [])],
    totalTurns: run.totalTurns ?? 0,
    maxTotalTurns: run.maxTotalTurns ?? DEFAULT_MAX_TOTAL_TURNS,
  }
}

export function formatContinuousLedger(run) {
  if (run === undefined) return noRun()
  if (run.status === 'complete') {
    return `Continuous run "${run.title}" (${run.id}) is complete.\nSummary: ${run.summary ?? ''}\nEvidence: ${run.evidence ?? ''}`
  }
  if (run.status === 'stopped') {
    return `Continuous run "${run.title}" (${run.id}) was stopped${run.reason ? `: ${run.reason}` : ''}.`
  }
  if (run.status === 'drafting') {
    return [
      `Continuous run "${run.title}" (${run.id}) is drafting.`,
      ...(run.brief ? [`Brief: ${run.brief}`] : []),
      `Gates: ${(run.gates ?? []).join(', ') || 'none'}`,
    ].join('\n')
  }
  const lines = [
    `Continuous run: ${run.title} (${run.id}) [${run.status}]`,
    `Objective: ${run.objective}`,
    `Done when: ${run.acceptance}`,
    `Turns: ${run.totalTurns}/${run.maxTotalTurns} | Gates: ${(run.gates ?? []).join(', ') || 'none'} | Notify: ${run.notify}`,
  ]
  if (run.pendingGate !== null && run.pendingGate !== undefined) {
    lines.push(`Pending gate (${run.pendingGate.kind}): ${run.pendingGate.reason || 'awaiting explicit approval'}`)
  }
  lines.push('Stages:')
  run.stages.forEach((stage, index) => {
    const n = index + 1
    if (stage.status === 'passed') {
      lines.push(`[passed] ${n}. ${stage.id} ${stage.title}`)
    } else if (index === run.current) {
      lines.push(`[current] ${n}. ${stage.id} ${stage.title}${stage.acceptance ? ` — done when: ${stage.acceptance}` : ''} (progress: ${stage.progressCount}, reworks: ${stage.reworks}/${run.maxReworksPerStage})`)
    } else {
      lines.push(`[pending] ${n}. ${stage.id} ${stage.title}`)
    }
  })
  const open = (run.openWorks ?? []).filter(work => work.status !== 'delivered' && work.status !== 'cancelled')
  if (open.length > 0) {
    lines.push(`Open works: ${open.map(work => `${work.ref} (${work.status})`).join(', ')}`)
  }
  return lines.join('\n')
}

export function install(rt, options = {}) {
  const { ctx } = rt
  const now = options.now ?? (() => Date.now())
  const defaultIntervalMs = options.reconcileIntervalMs ?? DEFAULT_RECONCILE_INTERVAL_MS
  const notifyUser = options.notifyUser ?? (() => {})
  const deliverUnreadHook = options.deliverUnread
  const sendNudgeHook = options.sendNudge

  /** @type {Map<string, ReturnType<typeof setInterval>>} */
  const timers = new Map()
  let disposed = false

  const getRun = botId => rt.botOf?.(botId)?.continuous

  const stopTimer = (botId) => {
    const handle = timers.get(botId)
    if (handle !== undefined) {
      clearInterval(handle)
      timers.delete(botId)
    }
  }

  const startTimer = (botId, intervalMs = defaultIntervalMs) => {
    stopTimer(botId)
    if (disposed || rt.readOnly?.() !== undefined) return false
    const run = getRun(botId)
    if (run === undefined || run.status !== 'active') return false
    const ms = Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : defaultIntervalMs
    const handle = setInterval(() => {
      void reconcileTick(botId).catch(error => rt.warn?.('ds-bot: continuous reconcile for %s failed: %s', botId, error))
    }, ms)
    handle.unref?.()
    timers.set(botId, handle)
    return true
  }

  const syncTimers = () => {
    if (disposed || rt.readOnly?.() !== undefined) {
      for (const botId of timers.keys()) stopTimer(botId)
      return
    }
    const activeIds = new Set()
    for (const bot of Object.values(rt.state?.bots ?? {})) {
      if (bot?.id !== undefined && bot.continuous?.status === 'active') {
        activeIds.add(bot.id)
        if (!timers.has(bot.id)) startTimer(bot.id)
      }
    }
    for (const botId of timers.keys()) {
      if (!activeIds.has(botId)) stopTimer(botId)
    }
  }

  let offAdopted
  const disposeTimers = () => {
    disposed = true
    offAdopted?.()
    offAdopted = undefined
    for (const botId of timers.keys()) stopTimer(botId)
  }

  offAdopted = rt.onAdopted?.(() => syncTimers())
  if (typeof ctx?.effect === 'function') {
    ctx.effect(() => {
      syncTimers()
      return () => disposeTimers()
    }, 'ds-bot: continuous mode reconciler')
  } else {
    syncTimers()
  }

  function continuousBlock(bot) {
    const run = bot?.continuous
    if (run === undefined || run.status === 'complete' || run.status === 'stopped') return ''
    const ledger = formatContinuousLedger(run)
    const duty = run.status === 'drafting'
      ? 'Align the stages, acceptance checks, and stop gates with the user, then call continuous_run start.'
      : run.status === 'waiting_gate'
        ? `Hard stop gate (${run.pendingGate?.kind ?? 'decision'}) is active. Do NOT delegate new work or advance stages until the user approves and continuous_run approve_gate is called.`
        : run.status === 'paused'
          ? 'Continuous run is paused. Do not delegate stage work until continuous_run resume is called.'
          : run.stages[run.current] === undefined
            ? 'Every stage passed. Verify the overall acceptance criteria, then call continuous_run complete with evidence and summary.'
            : 'Execute the current stage autonomously. Only pass a stage with continuous_run stage_pass once verified work progress and evidence exist. Trip continuous_run gate before any configured stop gate.'
    return [`<continuous_run status="${run.status}">`, ledger, duty, '</continuous_run>'].join('\n')
  }

  function continuousNoteToolProgress(botId, toolName) {
    const bot = rt.botOf?.(botId)
    const res = recordContinuousProgress(bot, toolName, now())
    if (res.counted) void rt.save?.().catch(() => {})
    return res
  }

  async function continuousBeforeDispatch(botId, { toBotId, workRef, requestId } = {}) {
    const bot = rt.botOf?.(botId)
    const run = bot?.continuous
    if (run === undefined || run.status === 'complete' || run.status === 'stopped' || run.status === 'drafting') {
      return { ok: true }
    }
    if (run.status === 'waiting_gate') {
      const gateKind = run.pendingGate?.kind ?? 'gate'
      return {
        ok: false,
        reason: 'run-waiting_gate',
        message: `Not sent: continuous run "${run.title}" is waiting on gate (${gateKind}). Wait for explicit user approval and call continuous_run approve_gate first.`,
      }
    }
    if (run.status === 'paused') {
      return {
        ok: false,
        reason: 'run-paused',
        message: `Not sent: continuous run "${run.title}" is paused. Resume it with continuous_run resume before delegating work.`,
      }
    }
    if (run.totalTurns >= run.maxTotalTurns) {
      const gated = gateContinuousRun(bot, {
        kind: 'budget_exhausted',
        reason: `Reached maxTotalTurns (${run.maxTotalTurns})`,
      }, now())
      stopTimer(botId)
      await rt.save?.().catch(() => {})
      if (gated.gate !== undefined) {
        notifyUser({ type: 'gate', botId, runId: run.id, gate: gated.gate.kind, reason: gated.gate.reason, stageId: gated.gate.stageId })
      }
      return {
        ok: false,
        reason: 'continuous-total-turn-limit',
        message: `Not sent: continuous run "${run.title}" reached maxTotalTurns (${run.maxTotalTurns}) and entered waiting_gate (budget_exhausted).`,
      }
    }
    const open = run.openWorks ?? []
    if ((workRef !== undefined && open.some(item => item.ref === workRef && item.status === 'working'))
      || (requestId !== undefined && open.some(item => item.requestId === requestId && item.status === 'working'))) {
      return {
        ok: false,
        reason: 'duplicate-open-work',
        message: `Not sent: work ${workRef ?? requestId} is already open and working in continuous run "${run.title}".`,
      }
    }
    return { ok: true, taskContext: run.taskContext, toBotId }
  }

  function continuousNoteDispatch(botId, { exchangeId, ref, toBotId, requestId, routing } = {}) {
    const bot = rt.botOf?.(botId)
    const run = bot?.continuous
    if (run === undefined || run.status !== 'active') return false
    const ts = now()
    const workRef = ref ?? exchangeId
    if (routing?.task !== undefined && routing.task === run.taskContext?.task) {
      run.taskContext = routing
    }
    run.totalTurns = (run.totalTurns ?? 0) + 1
    run.lastProgressAt = ts
    run.recoveryAttempts = 0
    run.openWorks ??= []
    if (!run.openWorks.some(item => (exchangeId !== undefined && item.exchangeId === exchangeId) || (workRef !== undefined && item.ref === workRef))) {
      run.openWorks.push({
        ref: workRef,
        ...(exchangeId !== undefined ? { exchangeId } : {}),
        toBotId,
        ...(requestId !== undefined ? { requestId } : {}),
        status: 'working',
        updatedAt: ts,
      })
    }
    const stage = run.stages[run.current]
    if (stage !== undefined && workRef !== undefined && !stage.workRefs.includes(workRef)) {
      stage.workRefs.push(workRef)
    }
    touchContinuous(run, {
      kind: 'dispatch',
      stageId: stage?.id ?? null,
      toBotId,
      ref: workRef,
      totalTurns: run.totalTurns,
    }, ts)
    void rt.save?.().catch(() => {})
    return true
  }

  function continuousWorkCompleted(botId, info = {}) {
    const bot = rt.botOf?.(botId)
    const res = recordContinuousWorkCompleted(bot, info.workRef ?? info.exchangeId, info, now())
    if (!res.ok) return res
    void rt.save?.().catch(() => {})
    if (res.notifyUser) {
      notifyUser({ type: 'work_completed', botId, runId: res.run.id, ref: res.work.ref, summary: info.summary ?? '' })
    }
    return res
  }

  function continuousWorkDelivered(botId, info = {}) {
    const bot = rt.botOf?.(botId)
    const changed = markContinuousWorkDelivered(bot, info, now())
    if (changed) void rt.save?.().catch(() => {})
    return changed
  }

  async function flushUnreadEntry(botId, run, work) {
    if (typeof deliverUnreadHook === 'function') {
      await deliverUnreadHook({ botId, runId: run.id, ref: work.ref, exchangeId: work.exchangeId, toBotId: work.toBotId })
      return
    }
    if (typeof rt.flushContinuousUnread === 'function') {
      await rt.flushContinuousUnread(botId, work.ref, { exchangeId: work.exchangeId, toBotId: work.toBotId })
    }
  }

  async function deliverNudge(botId, run, attempt, stage) {
    const text = `Continuous run "${run.title}" (${run.id}), stage ${stage ? `${stage.id} "${stage.title}"` : 'completion'}: no progress detected for ${Math.round((run.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS) / 1000)}s (recovery check ${attempt}/${run.maxRecoveryAttempts}). Take the next concrete step, pass the stage with evidence, complete the run, or trip a gate if blocked.`
    if (typeof sendNudgeHook === 'function') {
      await sendNudgeHook({ botId, runId: run.id, text: '[Continuous check]', detail: text, attempt, stageId: stage?.id ?? null })
      return
    }
    if (typeof rt.deliver === 'function') {
      await rt.deliver({
        toId: botId,
        fromName: 'DS Bot',
        role: 'continuous-check',
        text,
        recordExchange: false,
      })
    }
  }

  const matchesQueuedReply = (args, work) => {
    if (args?.role !== 'reply') return false
    if (work.exchangeId !== undefined && (
      args.replyTo === work.exchangeId
      || args.work === work.exchangeId
      || args.exchangeId === `reply:${work.exchangeId}`
      || args.exchangeId === `late-reply:${work.exchangeId}`
    )) return true
    if (work.exchangeId !== undefined && args.replyTo !== undefined) return false
    return work.ref !== undefined && args.workRef === work.ref
  }

  async function flushClosedUnread(botId, run) {
    const chatSid = rt.chatOf?.(botId)
    const liveWorks = rt.state?.works ?? {}
    const unreadQueue = chatSid !== undefined ? (rt.unreadOf?.(chatSid) ?? []) : []
    let stateChanged = false

    // Correlate any tracked 'working' work whose live work node already closed:
    // promote queued replies to 'closed_unread', and resolve externally cancelled or
    // already-closed works so stale entries never freeze stall recovery forever.
    for (const work of run.openWorks ?? []) {
      if (work.status !== 'working' || work.exchangeId === undefined) continue
      if (Object.hasOwn(liveWorks, work.exchangeId)) continue
      if (unreadQueue.some(args => matchesQueuedReply(args, work))) {
        work.status = 'closed_unread'
        work.updatedAt = now()
        stateChanged = true
        continue
      }
      const closed = rt.closedWorkOf?.(work.exchangeId)
      if (closed?.status === 'cancelled') {
        work.status = 'cancelled'
        work.updatedAt = now()
        const stage = run.stages[run.current]
        touchContinuous(run, { kind: 'work_cancelled', stageId: stage?.id ?? null, ref: work.ref }, work.updatedAt)
        stateChanged = true
      } else if (closed?.status === 'closed') {
        work.status = 'delivered'
        work.updatedAt = now()
        stateChanged = true
      }
    }

    // Direct host-level recovery for wedged closed_unread child returns (0 LLM nudges).
    const wedged = (run.openWorks ?? []).filter(work => work.status === 'closed_unread')
    if (wedged.length > 0) {
      const ts = now()
      const refs = []
      try {
        for (const work of wedged) {
          await flushUnreadEntry(botId, run, work)
          work.status = 'delivered'
          work.updatedAt = ts
          refs.push(work.ref)
        }
      } finally {
        if (refs.length > 0) {
          run.recoveryAttempts = 0
          run.lastProgressAt = ts
          touchContinuous(run, { kind: 'reconcile_flushed_unread', refs }, ts)
          await rt.save?.().catch(() => {})
        } else if (stateChanged) {
          await rt.save?.().catch(() => {})
        }
      }
      return { action: 'flushed_unread', refs }
    }

    if (stateChanged) await rt.save?.().catch(() => {})
    return undefined
  }

  async function reconcileTick(botId) {
    const bot = rt.botOf?.(botId)
    const run = bot?.continuous
    if (run === undefined || run.status !== 'active') {
      stopTimer(botId)
      return { action: 'noop', reason: 'not-active' }
    }

    // 1. Correlate closed child works and flush wedged closed_unread returns directly.
    const flushed = await flushClosedUnread(botId, run)
    if (flushed !== undefined) return flushed

    // 2. While any child work is actively running, spend zero LLM tokens.
    const liveWorks = rt.state?.works ?? {}
    const hasTrackedWorking = (run.openWorks ?? []).some(work => work.status === 'working')
    const hasLiveWorking = Object.values(liveWorks).some(work => work?.from === botId && (work.state ?? 'open') === 'open')
    if (hasTrackedWorking || hasLiveWorking) {
      return { action: 'noop', reason: 'child-working' }
    }

    // 3. Within normal progress window: stay quiet.
    const ts = now()
    if (ts - (run.lastProgressAt ?? run.updatedAt ?? ts) < (run.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS)) {
      return { action: 'noop', reason: 'within-window' }
    }

    // 4. Stalled past timeout: bounded recovery nudges, then gate for human input.
    if ((run.recoveryAttempts ?? 0) >= (run.maxRecoveryAttempts ?? DEFAULT_MAX_RECOVERY_ATTEMPTS)) {
      const gated = gateContinuousRun(bot, {
        kind: 'stalled',
        reason: `No progress after ${run.recoveryAttempts} recovery check${run.recoveryAttempts === 1 ? '' : 's'}`,
      }, ts)
      stopTimer(botId)
      await rt.save?.().catch(() => {})
      if (gated.gate !== undefined) {
        notifyUser({ type: 'gate', botId, runId: run.id, gate: gated.gate.kind, reason: gated.gate.reason, stageId: gated.gate.stageId })
      }
      return { action: 'gated_stalled' }
    }

    run.recoveryAttempts = (run.recoveryAttempts ?? 0) + 1
    run.lastNudgeAt = ts
    run.lastProgressAt = ts
    const stage = run.stages[run.current]
    touchContinuous(run, { kind: 'reconcile_nudge', attempt: run.recoveryAttempts, stageId: stage?.id ?? null }, ts)
    await rt.save?.().catch(() => {})
    await deliverNudge(botId, run, run.recoveryAttempts, stage)
    return { action: 'nudged', attempt: run.recoveryAttempts }
  }

  async function continuousSettled(botId, { worked = false } = {}) {
    const bot = rt.botOf?.(botId)
    const run = bot?.continuous
    if (run === undefined || run.status !== 'active') return { action: 'noop', reason: 'not-active' }
    if (worked === true) {
      run.lastProgressAt = now()
      run.recoveryAttempts = 0
      await rt.save?.().catch(() => {})
    }
    const flushed = await flushClosedUnread(botId, run)
    if (flushed !== undefined) return flushed
    return { action: 'noop', reason: 'settled' }
  }

  rt.teamTools.push(defineTool({
    name: 'continuous_run',
    description: 'Manage a persistent multi-stage autonomous run in your own chat (use group_goal in groups). Actions: status, draft, start, stage_pass, stage_rework, gate, approve_gate, pause, resume, complete, stop.',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['status', 'draft', 'start', 'stage_pass', 'stage_rework', 'gate', 'approve_gate', 'pause', 'resume', 'complete', 'stop'],
      },
      title: { type: 'string' },
      brief: { type: 'string' },
      objective: { type: 'string' },
      acceptance: { type: 'string' },
      stages: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string' },
            title: { type: 'string' },
            acceptance: { type: 'string' },
          },
        },
      },
      gates: { type: 'array', items: { type: 'string' } },
      notify: { type: 'string', enum: NOTIFY_MODES },
      max_total_turns: { type: 'integer' },
      max_reworks_per_stage: { type: 'integer' },
      stall_timeout_ms: { type: 'integer' },
      max_recovery_attempts: { type: 'integer' },
      evidence: { type: 'string' },
      summary: { type: 'string' },
      reason: { type: 'string' },
      kind: { type: 'string' },
      note: { type: 'string' },
    },
    output,
    async execute(args, exec) {
      await rt.load?.()
      const self = rt.selfOf?.(exec.agent?.id)
      const bot = rt.botOf?.(self)
      if (bot === undefined) return 'Only Bots on the team can use continuous_run.'
      if (rt.groupOwners?.has(exec.agent?.id) || rt.taskOwners?.has(exec.agent?.id)) {
        return 'continuous_run is only available in your own chat. For group chat workflows, use group_goal instead.'
      }
      const action = String(args.action ?? '')
      if (action === 'status') return formatContinuousLedger(bot.continuous)

      let result
      let nextText = ''
      const ts = now()
      switch (action) {
        case 'draft':
          result = draftContinuousRun(bot, args, ts)
          nextText = 'Draft saved. Align any open decisions with the user, then call continuous_run start.'
          break
        case 'start':
          result = startContinuousRun(bot, args, ts)
          if (result.error === undefined) startTimer(bot.id)
          nextText = result.run ? `Started stage 1 (${result.run.stages[0].id} "${result.run.stages[0].title}").` : ''
          break
        case 'stage_pass':
          result = passContinuousStage(bot, args, ts)
          if (result.error === undefined) {
            if (result.run.notify === 'milestones' || result.run.notify === 'verbose') {
              notifyUser({ type: 'milestone', botId: bot.id, runId: result.run.id, stageId: result.stage.id, nextStageId: result.next?.id ?? null, evidence: result.stage.evidence })
            }
            nextText = result.next !== undefined
              ? `Stage ${result.stage.id} passed. Stage ${result.run.current + 1} (${result.next.id} "${result.next.title}") is active with a fresh per-stage turn budget.`
              : 'Every stage passed. Verify the overall acceptance criteria, then call continuous_run complete.'
          }
          break
        case 'stage_rework':
          result = reworkContinuousStage(bot, args, ts)
          if (result.error === undefined && result.gated) {
            stopTimer(bot.id)
            notifyUser({ type: 'gate', botId: bot.id, runId: result.run.id, gate: result.gate.kind, reason: result.gate.reason, stageId: result.gate.stageId })
            nextText = `Stage ${result.stage.id} exceeded maxReworksPerStage (${result.run.maxReworksPerStage}) and entered waiting_gate (${result.gate.kind}).`
          } else if (result.error === undefined) {
            nextText = `Recorded rework ${result.stage.reworks}/${result.run.maxReworksPerStage} for stage ${result.stage.id}.`
          }
          break
        case 'gate':
          result = gateContinuousRun(bot, args, ts)
          if (result.error === undefined) {
            stopTimer(bot.id)
            notifyUser({ type: 'gate', botId: bot.id, runId: result.run.id, gate: result.gate.kind, reason: result.gate.reason, stageId: result.gate.stageId })
            nextText = `Waiting on gate (${result.gate.kind}). Ask the user for approval; do not delegate new work until approve_gate.`
          }
          break
        case 'approve_gate':
          result = approveContinuousGate(bot, args, ts)
          if (result.error === undefined) {
            startTimer(bot.id)
            nextText = `Gate (${result.gate?.kind ?? 'gate'}) approved. Continuous run is active again.`
          }
          break
        case 'pause':
          result = pauseContinuousRun(bot, args, ts)
          if (result.error === undefined) {
            stopTimer(bot.id)
            nextText = 'Paused. Reconciler timer detached.'
          }
          break
        case 'resume':
          result = resumeContinuousRun(bot, ts)
          if (result.error === undefined) {
            startTimer(bot.id)
            nextText = 'Resumed. Continue the active stage.'
          }
          break
        case 'complete':
          result = completeContinuousRun(bot, args, ts)
          if (result.error === undefined) {
            stopTimer(bot.id)
            notifyUser({ type: 'complete', botId: bot.id, runId: result.run.id, summary: result.run.summary, evidence: result.run.evidence })
            nextText = 'Complete. Reconciler timer detached.'
          }
          break
        case 'stop':
          result = stopContinuousRun(bot, args, ts)
          if (result.error === undefined) {
            stopTimer(bot.id)
            nextText = 'Stopped. Reconciler timer detached.'
          }
          break
        default:
          return `Unknown action ${action}.`
      }
      if (result.error !== undefined) return result.error
      await rt.save?.()
      const ledger = formatContinuousLedger(bot.continuous)
      return nextText === '' ? ledger : `${ledger}\n${nextText}`
    },
  }))

  Object.assign(rt, {
    continuousBlock,
    continuousBeforeDispatch,
    continuousNoteDispatch,
    continuousNoteToolProgress,
    continuousWorkCompleted,
    continuousWorkDelivered,
    continuousSettled,
    continuousReconcileTick: reconcileTick,
    continuousStewardSnapshot: botId => stewardSnapshot(rt.botOf?.(botId)),
    continuousStartTimer: startTimer,
    continuousStopTimer: stopTimer,
    continuousActiveTimerCount: () => timers.size,
    continuousDispose: disposeTimers,
  })
}
