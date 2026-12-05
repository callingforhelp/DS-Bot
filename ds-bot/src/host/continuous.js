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
const gateId = () => `gate_${randomUUID().replace(/-/g, '').slice(0, 8)}`
const VALID_STATUSES = new Set(['drafting', 'active', 'waiting_gate', 'paused', 'complete', 'stopped'])
const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const invalidRunError = (run, action) => {
  const v = validateContinuousRun(run)
  return `Continuous run state is malformed (${v.reason}); cannot ${action}. Reset it with continuous_run stop or continuous_run draft.`
}
const stageOfWork = (run, work) => {
  if (work.stageId !== undefined) return work.stageId === null ? undefined : run.stages.find(item => item.id === work.stageId)
  if (typeof work.ref === 'string' && work.ref !== '') {
    return run.stages.find(item => Array.isArray(item.workRefs) && item.workRefs.includes(work.ref))
  }
  return undefined
}
function creditWorkProgress(run, work) {
  if (!isPlainObject(work) || work.progressCredited === true) return false
  const stage = stageOfWork(run, work)
  work.progressCredited = true
  if (stage === undefined) return false
  stage.progressCount = (stage.progressCount ?? 0) + 1
  return true
}
function isExplicitGateApprovalText(rawText, sourceKind) {
  let candidate = typeof rawText === 'string' ? rawText : ''
  if (sourceKind === 'user-question-reply') {
    try {
      const parsed = JSON.parse(candidate)
      if (parsed?.kind === 'answer_to_pending_handoff') return false
      if (parsed?.kind === 'answer_to_pending_question' && Array.isArray(parsed.answers)) {
        candidate = parsed.answers
          .flatMap(ans => [...(Array.isArray(ans?.selected) ? ans.selected : []), ...(typeof ans?.custom === 'string' ? [ans.custom] : [])])
          .join(' ')
      }
    } catch {
      // Fall through to plain-text evaluation.
    }
  }
  const text = String(candidate ?? '').replace(/\s+/g, ' ').trim()
  if (text === '') return false
  if (/[?？]/.test(text)) return false
  if (/\b(?:no|nope|nah|don't|do\s+not|not|never|stop|cancel|reject|deny|denied|hold|wait|abort|decline|refuse|pause)\b/i.test(text)) return false
  if (/(?:不要|不用|不行|不可|不能|别|勿|拒绝|不同意|不批准|不通过|取消|暂停|停止|等等|先别|先不)/.test(text)) return false
  if (/\b(?:why|what|when|where|who|how|maybe|perhaps|later|let\s+me|checking|hold\s+on|not\s+yet)\b/i.test(text)) return false
  const enAction = '(?:merge|push|release|retry|continue|proceed|do\\s+it|deploy|run|ship(?:\\s+it)?)'
  const enLead = `(?:yes(?:[\\s,!.:-]+(?:approve|approved|proceed|continue|go\\s+ahead|${enAction}|lgtm))?|approve(?:\\s+(?:the\\s+)?(?:gate|it|this|now|${enAction}))?|(?:(?:the\\s+)?(?:scope|gate|plan|merge|push|release|change|changes)\\s+)?approved|proceed(?:\\s+(?:now|please|with\\s+.*))?|go\\s+ahead(?:\\s+(?:now|please|and\\s+${enAction}.*))?|continue(?:\\s+(?:now|please))?|lgtm|ship\\s+it|confirmed?)`
  const enTail = `(?:[\\s,!.:;]+(?:please|thanks|thank\\s+you|now|approved?|proceed(?:\\s+(?:now|please|and\\s+${enAction}.*))?|go\\s+ahead(?:\\s+(?:now|please|and\\s+${enAction}.*))?|continue|and\\s+${enAction}.*))`
  if (new RegExp(`^${enLead}${enTail}?[.!]*$`, 'i').test(text)) {
    return true
  }
  return /^(?:好的?[\s，,！!。.]*)?(?:确认|批准|同意|通过|放行|可以继续|允许继续|批准通过|确认通过)(?:[\s，,！!。.]*(?:吧|了|执行|合并|发布|继续|推进|重试))?[。！!]*$/.test(text)
}

export function validateContinuousRun(run) {
  if (!isPlainObject(run)) return { ok: false, reason: 'run is not an object' }
  if (typeof run.id !== 'string' || run.id.trim() === '') return { ok: false, reason: 'missing run.id' }
  if (!VALID_STATUSES.has(run.status)) return { ok: false, reason: `invalid status ${String(run.status)}` }
  if (!Array.isArray(run.stages)) return { ok: false, reason: 'missing stages array' }
  for (const [index, stage] of run.stages.entries()) {
    if (!isPlainObject(stage) || typeof stage.id !== 'string' || stage.id.trim() === '' || typeof stage.title !== 'string') {
      return { ok: false, reason: `invalid stage at index ${index}` }
    }
    if (stage.workRefs !== undefined && (!Array.isArray(stage.workRefs) || stage.workRefs.some(ref => typeof ref !== 'string'))) {
      return { ok: false, reason: `invalid stage.workRefs at index ${index}` }
    }
  }
  if (run.openWorks !== undefined) {
    if (!Array.isArray(run.openWorks)) return { ok: false, reason: 'invalid openWorks array' }
    for (const [index, work] of run.openWorks.entries()) {
      if (!isPlainObject(work) || typeof work.status !== 'string' || work.status.trim() === '') {
        return { ok: false, reason: `invalid openWork at index ${index}` }
      }
    }
  }
  if (run.pendingDispatches !== undefined) {
    if (!Array.isArray(run.pendingDispatches)) return { ok: false, reason: 'invalid pendingDispatches array' }
    for (const [index, pending] of run.pendingDispatches.entries()) {
      if (!isPlainObject(pending) || typeof pending.reservationId !== 'string' || pending.reservationId === '' || typeof pending.exchangeId !== 'string' || pending.exchangeId === '') {
        return { ok: false, reason: `invalid pendingDispatch at index ${index}` }
      }
    }
  }
  if (run.pendingGate !== undefined && run.pendingGate !== null) {
    if (!isPlainObject(run.pendingGate) || typeof run.pendingGate.kind !== 'string' || run.pendingGate.kind.trim() === '') {
      return { ok: false, reason: 'invalid pendingGate' }
    }
  }
  const waitingFromDraft = run.status === 'waiting_gate' && run.pendingGate?.previousStatus === 'drafting'
  if (waitingFromDraft) {
    if (!Number.isInteger(run.current) || run.current < -1 || run.current > run.stages.length) {
      return { ok: false, reason: `invalid current stage index ${String(run.current)}` }
    }
  } else if (isActiveLike(run.status)) {
    if (!Number.isInteger(run.current) || run.current < 0 || run.current > run.stages.length) {
      return { ok: false, reason: `invalid current stage index ${String(run.current)}` }
    }
  }
  return { ok: true }
}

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
  const validExisting = existing === undefined || validateContinuousRun(existing).ok
  if (validExisting && existing !== undefined && isActiveLike(existing.status)) {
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
  if (!validExisting) delete bot.continuous
  else if (existing?.status === 'complete' || existing?.status === 'stopped') archiveContinuousRun(bot)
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
  const validExisting = existing === undefined || validateContinuousRun(existing).ok
  if (validExisting && existing !== undefined && isActiveLike(existing.status)) {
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
  const gates = cleanGates(input.gates ?? (validExisting ? existing?.gates : undefined), 'start')
  if (gates.error !== undefined) return gates
  const notify = cleanNotify(input.notify ?? (validExisting ? existing?.notify : undefined))
  if (notify.error !== undefined) return notify
  const maxTotalTurns = cleanPositiveInt(input.maxTotalTurns ?? input.max_total_turns, DEFAULT_MAX_TOTAL_TURNS, 'max_total_turns')
  if (maxTotalTurns.error !== undefined) return maxTotalTurns
  const maxReworks = cleanPositiveInt(input.maxReworksPerStage ?? input.max_reworks_per_stage, DEFAULT_MAX_REWORKS_PER_STAGE, 'max_reworks_per_stage', { allowZero: true })
  if (maxReworks.error !== undefined) return maxReworks
  const stallTimeoutMs = cleanPositiveInt(input.stallTimeoutMs ?? input.stall_timeout_ms, DEFAULT_STALL_TIMEOUT_MS, 'stall_timeout_ms')
  if (stallTimeoutMs.error !== undefined) return stallTimeoutMs
  const maxRecovery = cleanPositiveInt(input.maxRecoveryAttempts ?? input.max_recovery_attempts, DEFAULT_MAX_RECOVERY_ATTEMPTS, 'max_recovery_attempts', { allowZero: true })
  if (maxRecovery.error !== undefined) return maxRecovery

  if (!validExisting) delete bot.continuous
  else if (existing?.status === 'complete' || existing?.status === 'stopped') archiveContinuousRun(bot)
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
  delete run.gateApproval
  touchContinuous(run, { kind: 'start', title: run.title, stages: run.stages.length }, now)
  bot.continuous = run
  return { run }
}

export function touchContinuousProgress(bot, toolName, now = Date.now()) {
  const run = bot?.continuous
  if (!validateContinuousRun(run).ok || run.status !== 'active') return false
  if (toolName === 'continuous_run' || !isWorkTool(toolName)) return false
  run.recoveryAttempts = 0
  run.lastProgressAt = now
  return true
}

export function recordContinuousProgress(bot, toolName, now = Date.now()) {
  const run = bot?.continuous
  if (!validateContinuousRun(run).ok || run.status !== 'active') return { counted: false }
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
  if (!validateContinuousRun(run).ok) return { ok: false, reason: 'no-continuous-run' }
  const work = (run.openWorks ?? []).find(item =>
    (exchangeId !== undefined && item.exchangeId === exchangeId)
    || (workRef !== undefined && item.ref === workRef)
    || (refOrExchangeId !== undefined && (item.ref === refOrExchangeId || item.exchangeId === refOrExchangeId)),
  )
  if (work === undefined) return { ok: false, reason: 'unknown-work' }
  work.status = unread ? 'closed_unread' : 'delivered'
  work.updatedAt = now
  if (toBotId !== undefined && work.toBotId === undefined) work.toBotId = toBotId
  const stage = stageOfWork(run, work)
  creditWorkProgress(run, work)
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
  if (!validateContinuousRun(run).ok) return false
  const work = (run.openWorks ?? []).find(item =>
    (exchangeId !== undefined && item.exchangeId === exchangeId)
    || (workRef !== undefined && item.ref === workRef),
  )
  if (work === undefined || work.status === 'delivered') {
    if (work !== undefined) creditWorkProgress(run, work)
    return false
  }
  work.status = 'delivered'
  work.updatedAt = now
  const stage = stageOfWork(run, work)
  creditWorkProgress(run, work)
  run.recoveryAttempts = 0
  run.lastProgressAt = now
  touchContinuous(run, { kind: 'work_delivered', stageId: stage?.id ?? null, ref: work.ref }, now)
  return true
}

export function passContinuousStage(bot, input = {}, now = Date.now()) {
  const run = bot?.continuous
  if (run === undefined) return { error: noRun() }
  if (!validateContinuousRun(run).ok) return { error: invalidRunError(run, 'stage_pass') }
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
  if (!validateContinuousRun(run).ok) return { error: invalidRunError(run, 'gate') }
  if (run.status === 'complete' || run.status === 'stopped') {
    return { error: wrongState(run, 'gate', 'drafting, active, waiting_gate or paused') }
  }
  const kind = String(input.kind ?? 'decision').trim() || 'decision'
  if (kind.length > GATE_MAX) return { error: tooLong('kind', GATE_MAX) }
  const reason = String(input.reason ?? '').trim()
  if (reason.length > REASON_MAX) return { error: tooLong('reason', REASON_MAX) }
  const stage = run.stages[run.current]
  const previousStatus = run.status === 'waiting_gate' ? (run.pendingGate?.previousStatus ?? 'active') : run.status
  run.status = 'waiting_gate'
  delete run.gateApproval
  run.pendingGate = { id: gateId(), kind, reason, stageId: stage?.id ?? null, previousStatus, at: now }
  touchContinuous(run, { kind: 'gate', gate: kind, stageId: stage?.id ?? null, ...(reason ? { text: headOf(reason, EVENT_TEXT_MAX) } : {}) }, now)
  return { run, gate: run.pendingGate }
}

export function approveContinuousGate(bot, input = {}, now = Date.now()) {
  const run = bot?.continuous
  if (run === undefined) return { error: noRun() }
  if (!validateContinuousRun(run).ok) return { error: invalidRunError(run, 'approve_gate') }
  if (run.status !== 'waiting_gate') return { error: wrongState(run, 'approve_gate', 'waiting_gate') }
  const gate = run.pendingGate
  const note = String(input.note ?? '').trim()
  if (note.length > REASON_MAX) return { error: tooLong('note', REASON_MAX) }
  if (input.approved === true && input.gateId !== undefined && input.gateId !== gate?.id) {
    return { error: 'Cannot approve stale gate: pending gate changed.' }
  }
  const authorized = input.approved === true || (gate?.id !== undefined && run.gateApproval?.gateId === gate.id)
  if (!authorized) {
    return {
      error: 'Cannot self-approve gate: an explicit user message or user approval in this chat is required after the gate opened.',
      code: 'user-approval-required',
    }
  }
  delete run.gateApproval
  const restoredStatus = gate?.previousStatus && gate.previousStatus !== 'waiting_gate' ? gate.previousStatus : 'active'
  run.status = restoredStatus
  run.pendingGate = null
  run.recoveryAttempts = 0
  run.lastProgressAt = now
  touchContinuous(run, { kind: 'gate_approved', gate: gate?.kind ?? null, ...(note ? { text: headOf(note, EVENT_TEXT_MAX) } : {}) }, now)
  return { run, gate }
}

export function reworkContinuousStage(bot, input = {}, now = Date.now()) {
  const run = bot?.continuous
  if (run === undefined) return { error: noRun() }
  if (!validateContinuousRun(run).ok) return { error: invalidRunError(run, 'stage_rework') }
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
  if (!validateContinuousRun(run).ok) return { error: invalidRunError(run, 'pause') }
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
  if (!validateContinuousRun(run).ok) return { error: invalidRunError(run, 'resume') }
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
  if (!validateContinuousRun(run).ok) return { error: invalidRunError(run, 'complete') }
  if (run.status !== 'active') return { error: wrongState(run, 'complete', 'active') }
  if (run.stages.length === 0) {
    return { error: 'Cannot complete a continuous run with zero stages.' }
  }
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
  const reason = String(input.reason ?? '').trim()
  if (reason === '') return { error: required('reason', 'stop') }
  if (reason.length > REASON_MAX) return { error: tooLong('reason', REASON_MAX) }
  if (!validateContinuousRun(run).ok) {
    const reset = {
      id: typeof run?.id === 'string' && run.id.trim() !== '' ? run.id : runId(),
      title: typeof run?.title === 'string' && run.title.trim() !== '' ? run.title.slice(0, TITLE_MAX) : 'Recovered continuous run',
      objective: typeof run?.objective === 'string' ? run.objective : '',
      acceptance: typeof run?.acceptance === 'string' ? run.acceptance : '',
      status: 'stopped',
      gates: [...DEFAULT_GATES],
      notify: DEFAULT_NOTIFY,
      stages: [],
      current: -1,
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
      endedAt: now,
      reason,
      events: [],
    }
    touchContinuous(reset, { kind: 'stop', text: headOf(reason, EVENT_TEXT_MAX) }, now)
    bot.continuous = reset
    return { run: reset }
  }
  if (!['drafting', 'active', 'waiting_gate', 'paused'].includes(run.status)) {
    return { error: wrongState(run, 'stop', 'drafting, active, waiting_gate or paused') }
  }
  run.status = 'stopped'
  run.reason = reason
  run.endedAt = now
  delete run.gateApproval
  touchContinuous(run, { kind: 'stop', text: headOf(reason, EVENT_TEXT_MAX) }, now)
  return { run }
}

export function stewardSnapshot(bot) {
  const run = bot?.continuous
  if (run === undefined) return null
  const valid = validateContinuousRun(run)
  if (!valid.ok) {
    return {
      runId: typeof run?.id === 'string' ? run.id : null,
      title: typeof run?.title === 'string' ? run.title : null,
      status: 'corrupt',
      error: valid.reason,
      stageIndex: -1,
      stageCount: 0,
      stageId: null,
      stageTitle: null,
      openWorks: [],
      pendingGate: null,
      gates: [],
      totalTurns: 0,
      maxTotalTurns: DEFAULT_MAX_TOTAL_TURNS,
    }
  }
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
      .filter(work => work.status !== 'delivered' && work.status !== 'cancelled' && work.status !== 'interrupted')
      .map(({ ref, exchangeId, toBotId, status }) => ({ ref, ...(exchangeId ? { exchangeId } : {}), toBotId, status })),
    pendingGate: run.pendingGate ?? null,
    gates: [...(run.gates ?? [])],
    totalTurns: run.totalTurns ?? 0,
    maxTotalTurns: run.maxTotalTurns ?? DEFAULT_MAX_TOTAL_TURNS,
  }
}

export function formatContinuousLedger(run) {
  if (run === undefined) return noRun()
  const valid = validateContinuousRun(run)
  if (!valid.ok) {
    return `Continuous run state is malformed (${valid.reason}). Call continuous_run stop or continuous_run draft to reset.`
  }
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
    `Objective: ${run.objective ?? ''}`,
    `Done when: ${run.acceptance ?? ''}`,
    `Turns: ${run.totalTurns ?? 0}/${run.maxTotalTurns ?? DEFAULT_MAX_TOTAL_TURNS} | Gates: ${(run.gates ?? []).join(', ') || 'none'} | Notify: ${run.notify ?? DEFAULT_NOTIFY}`,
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
      lines.push(`[current] ${n}. ${stage.id} ${stage.title}${stage.acceptance ? ` — done when: ${stage.acceptance}` : ''} (progress: ${stage.progressCount ?? 0}, reworks: ${stage.reworks ?? 0}/${run.maxReworksPerStage ?? DEFAULT_MAX_REWORKS_PER_STAGE})`)
    } else {
      lines.push(`[pending] ${n}. ${stage.id} ${stage.title}`)
    }
  })
  const open = (run.openWorks ?? []).filter(work => work.status !== 'delivered' && work.status !== 'cancelled' && work.status !== 'interrupted')
  if (open.length > 0) {
    lines.push(`Open works: ${open.map(work => `${work.ref} (${work.status})`).join(', ')}`)
  }
  return lines.join('\n')
}

export function install(rt, options = {}) {
  const { ctx } = rt
  const now = options.now ?? (() => Date.now())
  const defaultIntervalMs = options.reconcileIntervalMs ?? DEFAULT_RECONCILE_INTERVAL_MS
  const defaultNotifyUser = (event) => {
    rt.inboxChanged?.()
    rt.publishFeed?.('continuous', event)
    const bot = event?.botId !== undefined ? rt.botOf?.(event.botId) : undefined
    if (bot === undefined) return
    if (event?.type === 'milestone') {
      rt.addNotice?.({
        botId: bot.id,
        name: bot.name,
        kind: 'alert',
        sessionId: rt.chatOf?.(bot.id),
        text: `Stage ${event.stageId} passed${event.nextStageId ? `; ${event.nextStageId} active` : ''}.`,
      })
    } else if (event?.type === 'complete') {
      rt.addNotice?.({
        botId: bot.id,
        name: bot.name,
        kind: 'done',
        sessionId: rt.chatOf?.(bot.id),
        text: event.summary || 'Continuous run completed.',
      })
    }
  }
  const notifyUser = options.notifyUser ?? defaultNotifyUser
  const deliverUnreadHook = options.deliverUnread
  const sendNudgeHook = options.sendNudge

  /** @type {Map<string, ReturnType<typeof setInterval>>} */
  const timers = new Map()
  /** @type {Map<string, Map<string, { at: number, requestId?: string, toBotId?: string }>>} */
  const inFlightReservations = new Map()
  /** @type {Set<string>} */
  const committedReservations = new Set()
  /** @type {Set<string>} */
  const flushingReplies = new Set()
  let disposed = false

  const clearBotReservations = (botId) => {
    inFlightReservations.delete(botId)
  }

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
    if (!validateContinuousRun(run).ok || run.status !== 'active') return false
    const ms = Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : defaultIntervalMs
    const handle = setInterval(() => {
      void reconcileTick(botId).catch(error => rt.warn?.('ds-bot: continuous reconcile for %s failed: %s', botId, error))
    }, ms)
    handle.unref?.()
    timers.set(botId, handle)
    return true
  }

  const reconcilePendingDispatches = (bot) => {
    const run = bot?.continuous
    if (run === undefined || !validateContinuousRun(run).ok || !Array.isArray(run.pendingDispatches) || run.pendingDispatches.length === 0) {
      return false
    }
    const botMap = inFlightReservations.get(bot.id)
    const remaining = []
    let changed = false
    const ts = now()
    run.openWorks ??= []
    for (const pending of run.pendingDispatches) {
      if (botMap?.has(pending.reservationId) === true) {
        remaining.push(pending)
        continue
      }
      changed = true
      const alreadyOpen = run.openWorks.find(item => item.exchangeId === pending.exchangeId)
      if (alreadyOpen !== undefined) continue
      if (pending.toUser === true) {
        if (rt.exchangeById?.(pending.exchangeId) !== undefined) {
          run.totalTurns = (run.totalTurns ?? 0) + 1
          run.lastProgressAt = ts
          run.recoveryAttempts = 0
          touchContinuous(run, {
            kind: 'dispatch',
            stageId: pending.stageId ?? null,
            toBotId: pending.toBotId,
            toUser: true,
            totalTurns: run.totalTurns,
          }, ts)
        }
        continue
      }
      const liveWork = rt.state?.works?.[pending.exchangeId]
      const closedWork = rt.closedWorkOf?.(pending.exchangeId)
      if (liveWork === undefined && closedWork === undefined) continue
      const workRef = pending.ref ?? liveWork?.ref ?? closedWork?.ref ?? pending.exchangeId
      const status = liveWork !== undefined ? 'working' : (closedWork.status === 'cancelled' ? 'cancelled' : 'delivered')
      const stageId = pending.stageId ?? null
      const stage = stageId === null ? undefined : run.stages.find(item => item.id === stageId)
      run.openWorks.push({
        ref: workRef,
        exchangeId: pending.exchangeId,
        ...(pending.toBotId !== undefined || liveWork?.to !== undefined || closedWork?.to !== undefined
          ? { toBotId: pending.toBotId ?? liveWork?.to ?? closedWork?.to }
          : {}),
        stageId,
        ...(pending.requestId !== undefined ? { requestId: pending.requestId } : {}),
        status,
        updatedAt: ts,
      })
      if (stage !== undefined && workRef !== undefined) {
        stage.workRefs ??= []
        if (!stage.workRefs.includes(workRef)) stage.workRefs.push(workRef)
      }
      run.totalTurns = (run.totalTurns ?? 0) + 1
      run.lastProgressAt = ts
      run.recoveryAttempts = 0
      touchContinuous(run, {
        kind: 'dispatch',
        stageId,
        toBotId: pending.toBotId ?? liveWork?.to ?? closedWork?.to,
        ref: workRef,
        totalTurns: run.totalTurns,
      }, ts)
    }
    if (changed) {
      if (remaining.length > 0) run.pendingDispatches = remaining
      else delete run.pendingDispatches
    }
    return changed
  }

  const syncTimers = () => {
    if (disposed || rt.readOnly?.() !== undefined) {
      for (const botId of timers.keys()) stopTimer(botId)
      return
    }
    const activeIds = new Set()
    let reconciledAny = false
    for (const bot of Object.values(rt.state?.bots ?? {})) {
      if (bot?.id === undefined) continue
      if (reconcilePendingDispatches(bot)) reconciledAny = true
      if (bot.continuous?.status === 'active' && validateContinuousRun(bot.continuous).ok) {
        activeIds.add(bot.id)
        if (!timers.has(bot.id)) startTimer(bot.id)
      }
    }
    if (reconciledAny) void rt.save?.().catch(() => {})
    for (const botId of timers.keys()) {
      if (!activeIds.has(botId)) stopTimer(botId)
    }
  }

  let offAdopted
  const disposeTimers = () => {
    disposed = true
    offAdopted?.()
    offAdopted = undefined
    inFlightReservations.clear()
    flushingReplies.clear()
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
    if (run === undefined) return ''
    if (!validateContinuousRun(run).ok) return ''
    if (run.status === 'complete' || run.status === 'stopped') return ''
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

  function continuousTouchProgress(botId, toolName) {
    const bot = rt.botOf?.(botId)
    return touchContinuousProgress(bot, toolName, now())
  }

  function continuousNoteToolProgress(botId, toolName) {
    const bot = rt.botOf?.(botId)
    const res = recordContinuousProgress(bot, toolName, now())
    if (res.counted) void rt.save?.().catch(() => {})
    return res
  }

  function continuousReleaseDispatch(botId, reservationId) {
    if (typeof botId !== 'string' || typeof reservationId !== 'string') return false
    const botMap = inFlightReservations.get(botId)
    const removedInFlight = botMap !== undefined && botMap.delete(reservationId)
    if (botMap !== undefined && botMap.size === 0) inFlightReservations.delete(botId)
    const run = rt.botOf?.(botId)?.continuous
    let removedPersisted = false
    if (Array.isArray(run?.pendingDispatches)) {
      const next = run.pendingDispatches.filter(item => item?.reservationId !== reservationId)
      if (next.length !== run.pendingDispatches.length) {
        removedPersisted = true
        if (next.length > 0) run.pendingDispatches = next
        else delete run.pendingDispatches
        void rt.save?.().catch(() => {})
      }
    }
    return removedInFlight || removedPersisted
  }

  async function continuousBindDispatch(botId, { reservationId, exchangeId, ref, toBotId, requestId, toUser = false } = {}) {
    if (typeof botId !== 'string' || typeof reservationId !== 'string' || reservationId === '' || typeof exchangeId !== 'string' || exchangeId === '') {
      return false
    }
    const bot = rt.botOf?.(botId)
    const run = bot?.continuous
    if (run === undefined || !validateContinuousRun(run).ok || !isActiveLike(run.status)) return false
    const botMap = inFlightReservations.get(botId)
    const inflight = botMap?.get(reservationId)
    if (inflight !== undefined) {
      inflight.exchangeId = exchangeId
      if (ref !== undefined) inflight.ref = ref
    }
    const stageId = inflight?.stageId !== undefined ? inflight.stageId : (run.stages[run.current]?.id ?? null)
    run.pendingDispatches ??= []
    if (!run.pendingDispatches.some(item => item.reservationId === reservationId || item.exchangeId === exchangeId)) {
      run.pendingDispatches.push({
        reservationId,
        exchangeId,
        ...(ref !== undefined ? { ref } : {}),
        stageId,
        ...(toBotId !== undefined ? { toBotId } : {}),
        ...(requestId !== undefined ? { requestId } : {}),
        ...(toUser ? { toUser: true } : {}),
        at: now(),
      })
    }
    await rt.save?.({ required: true }).catch(() => rt.save?.().catch(() => {}))
    return true
  }

  async function continuousBeforeDispatch(botId, { toBotId, workRef, requestId, reservationId, toUser = false } = {}) {
    const bot = rt.botOf?.(botId)
    const run = bot?.continuous
    if (run === undefined || !validateContinuousRun(run).ok || run.status === 'complete' || run.status === 'stopped' || run.status === 'drafting') {
      return { ok: true }
    }
    if (reconcilePendingDispatches(bot)) {
      void rt.save?.().catch(() => {})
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
    const open = run.openWorks ?? []
    const pending = run.pendingDispatches ?? []
    const botMap = inFlightReservations.get(botId)
    if ((!toUser && workRef !== undefined && open.some(item => item.ref === workRef && item.status === 'working'))
      || (requestId !== undefined && ((!toUser && open.some(item => item.requestId === requestId && item.status === 'working'))
        || [...(botMap?.values() ?? [])].some(item => item.requestId === requestId)
        || pending.some(item => item.requestId === requestId)))) {
      return {
        ok: false,
        reason: 'duplicate-open-work',
        message: `Not sent: work ${workRef ?? requestId} is already open and working in continuous run "${run.title}".`,
      }
    }
    const token = reservationId ?? randomUUID()
    const alreadyReserved = botMap?.has(token) === true || pending.some(item => item.reservationId === token)
    const reservedKeys = new Set()
    for (const [resId, info] of botMap?.entries() ?? []) {
      reservedKeys.add(info.exchangeId ?? resId)
    }
    for (const item of pending) {
      if (!open.some(w => w.exchangeId === item.exchangeId)) reservedKeys.add(item.exchangeId)
    }
    if (!alreadyReserved && (run.totalTurns ?? 0) + reservedKeys.size >= (run.maxTotalTurns ?? DEFAULT_MAX_TOTAL_TURNS)) {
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
    const stageId = run.stages[run.current]?.id ?? null
    if (!alreadyReserved) {
      const map = botMap ?? new Map()
      if (botMap === undefined) inFlightReservations.set(botId, map)
      map.set(token, { at: now(), stageId, ...(requestId !== undefined ? { requestId } : {}), ...(toBotId !== undefined ? { toBotId } : {}) })
    }
    return { ok: true, reservationId: token, stageId, taskContext: run.taskContext, toBotId }
  }

  function continuousNoteDispatch(botId, { reservationId, exchangeId, ref, toBotId, requestId, routing, toUser = false, stageId: explicitStageId } = {}) {
    const inflightEntry = typeof reservationId === 'string' ? inFlightReservations.get(botId)?.get(reservationId) : undefined
    const bot = rt.botOf?.(botId)
    const run = bot?.continuous
    const pendingEntry = Array.isArray(run?.pendingDispatches)
      ? run.pendingDispatches.find(item => (typeof reservationId === 'string' && item.reservationId === reservationId) || (exchangeId !== undefined && item.exchangeId === exchangeId))
      : undefined
    const capturedStageId = explicitStageId !== undefined
      ? explicitStageId
      : (inflightEntry?.stageId !== undefined ? inflightEntry.stageId : pendingEntry?.stageId)
    const hadReservation = typeof reservationId === 'string' && continuousReleaseDispatch(botId, reservationId)
    if (Array.isArray(run?.pendingDispatches) && exchangeId !== undefined) {
      const next = run.pendingDispatches.filter(item => item.exchangeId !== exchangeId)
      if (next.length !== run.pendingDispatches.length) {
        if (next.length > 0) run.pendingDispatches = next
        else delete run.pendingDispatches
      }
    }
    if (typeof reservationId === 'string' && committedReservations.has(reservationId)) return false
    if (run === undefined || !validateContinuousRun(run).ok) return false
    if (run.status !== 'active' && !((hadReservation || pendingEntry !== undefined) && isActiveLike(run.status))) return false
    run.openWorks ??= []
    const workRef = ref ?? exchangeId
    if (!toUser && ((exchangeId !== undefined && run.openWorks.some(item => item.exchangeId === exchangeId))
      || (workRef !== undefined && run.openWorks.some(item => item.ref === workRef)))) {
      return false
    }
    if (typeof reservationId === 'string') {
      committedReservations.add(reservationId)
      if (committedReservations.size > 500) committedReservations.delete(committedReservations.values().next().value)
    }
    const ts = now()
    if (!toUser && routing?.task !== undefined && routing.task === run.taskContext?.task) {
      run.taskContext = routing
    }
    run.totalTurns = (run.totalTurns ?? 0) + 1
    run.lastProgressAt = ts
    run.recoveryAttempts = 0
    const stage = capturedStageId !== undefined
      ? (capturedStageId === null ? undefined : run.stages.find(item => item.id === capturedStageId))
      : run.stages[run.current]
    const stageId = stage?.id ?? (capturedStageId !== undefined ? capturedStageId : null)
    if (!toUser) {
      run.openWorks.push({
        ref: workRef,
        ...(exchangeId !== undefined ? { exchangeId } : {}),
        toBotId,
        stageId,
        ...(requestId !== undefined ? { requestId } : {}),
        status: 'working',
        updatedAt: ts,
      })
      if (stage !== undefined && workRef !== undefined) {
        stage.workRefs ??= []
        if (!stage.workRefs.includes(workRef)) stage.workRefs.push(workRef)
      }
    }
    touchContinuous(run, {
      kind: 'dispatch',
      stageId,
      toBotId,
      ...(toUser ? { toUser: true } : { ref: workRef }),
      totalTurns: run.totalTurns,
    }, ts)
    void rt.save?.().catch(() => {})
    return true
  }

  function continuousWorkDropped(botId, { exchangeId, ref } = {}) {
    const bot = rt.botOf?.(botId)
    const run = bot?.continuous
    if (run === undefined || !validateContinuousRun(run).ok) return false
    const work = (run.openWorks ?? []).find(item =>
      item.status === 'working'
      && ((exchangeId !== undefined && item.exchangeId === exchangeId) || (ref !== undefined && item.ref === ref)),
    )
    if (work === undefined) return false
    const ts = now()
    work.status = 'interrupted'
    work.updatedAt = ts
    const stage = stageOfWork(run, work)
    touchContinuous(run, { kind: 'work_interrupted', stageId: stage?.id ?? null, ref: work.ref }, ts)
    void rt.save?.().catch(() => {})
    return true
  }

  function continuousUserMessage(botId, input) {
    const bot = rt.botOf?.(botId)
    const run = bot?.continuous
    if (run === undefined || !validateContinuousRun(run).ok || run.status !== 'waiting_gate') return false
    if (run.pendingGate?.id === undefined) return false
    const { text = '', sourceKind = 'user' } = typeof input === 'string' ? { text: input } : (input ?? {})
    if (!isExplicitGateApprovalText(text, sourceKind)) return false
    run.gateApproval = { gateId: run.pendingGate.id, at: now(), source: 'user' }
    void rt.save?.().catch(() => {})
    return true
  }

  async function approveContinuousGateByUser(botId, { gateId: targetGateId, approved = true, note = '' } = {}) {
    const bot = rt.botOf?.(botId)
    if (bot === undefined) return { error: 'Unknown Bot.' }
    const res = approveContinuousGate(bot, { note, gateId: targetGateId, approved: approved === true }, now())
    if (res.error !== undefined) return res
    if (res.run.status === 'active') startTimer(botId)
    await rt.save?.().catch(() => {})
    rt.inboxChanged?.()
    return res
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
      const res = await deliverUnreadHook({ botId, runId: run.id, ref: work.ref, exchangeId: work.exchangeId, toBotId: work.toBotId })
      return res === undefined ? { flushed: true } : res
    }
    if (typeof rt.flushContinuousUnread === 'function') {
      return await rt.flushContinuousUnread(botId, work.ref, { exchangeId: work.exchangeId, toBotId: work.toBotId })
    }
    return { flushed: false, reason: 'no-flush-handler' }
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

  const findQueuedReplyForWork = (unreadQueue, work) => {
    if (typeof rt.findContinuousQueuedReply === 'function') {
      return rt.findContinuousQueuedReply(unreadQueue, work.ref, work.exchangeId)
    }
    if (!Array.isArray(unreadQueue) || unreadQueue.length === 0) return undefined
    if (work.exchangeId !== undefined) {
      const exact = unreadQueue.find(args => args?.role === 'reply' && (
        args.replyTo === work.exchangeId
        || args.exchangeId === `reply:${work.exchangeId}`
        || args.exchangeId === `late-reply:${work.exchangeId}`
      ))
      if (exact !== undefined) return exact
    }
    if (work.ref !== undefined) {
      const byRef = unreadQueue.filter(args => args?.role === 'reply' && args.workRef === work.ref && (
        work.exchangeId === undefined || (
          (args.replyTo === undefined || args.replyTo === work.exchangeId)
          && (args.exchangeId === undefined
            || (!(args.exchangeId.startsWith('reply:') || args.exchangeId.startsWith('late-reply:')))
            || args.exchangeId === `reply:${work.exchangeId}`
            || args.exchangeId === `late-reply:${work.exchangeId}`)
        )
      ))
      if (byRef.length === 1) return byRef[0]
    }
    return undefined
  }

  async function flushClosedUnread(botId, run) {
    const chatSid = rt.chatOf?.(botId)
    const liveWorks = rt.state?.works ?? {}
    const unreadQueue = chatSid !== undefined ? (rt.unreadOf?.(chatSid) ?? []) : []
    let stateChanged = false

    // Correlate any tracked 'working' work whose live work node already closed:
    // promote queued replies to 'closed_unread', and resolve cancelled, closed,
    // or dropped works so stale entries never freeze stall recovery forever.
    for (const work of run.openWorks ?? []) {
      if (work.status !== 'working' || work.exchangeId === undefined) continue
      if (Object.hasOwn(liveWorks, work.exchangeId)) continue
      if (findQueuedReplyForWork(unreadQueue, work) !== undefined) {
        work.status = 'closed_unread'
        work.updatedAt = now()
        stateChanged = true
        continue
      }
      if (rt.isDispatchingWork?.(work.exchangeId) === true) continue
      const closed = rt.closedWorkOf?.(work.exchangeId)
      if (closed?.status === 'cancelled') {
        work.status = 'cancelled'
        work.updatedAt = now()
        const stage = stageOfWork(run, work)
        touchContinuous(run, { kind: 'work_cancelled', stageId: stage?.id ?? null, ref: work.ref }, work.updatedAt)
        stateChanged = true
      } else if (closed?.status === 'closed') {
        work.status = 'delivered'
        work.updatedAt = now()
        creditWorkProgress(run, work)
        stateChanged = true
      } else {
        work.status = 'interrupted'
        work.updatedAt = now()
        const stage = stageOfWork(run, work)
        touchContinuous(run, { kind: 'work_interrupted', stageId: stage?.id ?? null, ref: work.ref }, work.updatedAt)
        stateChanged = true
      }
    }

    // Direct host-level recovery for wedged closed_unread child returns (0 LLM nudges).
    const wedged = (run.openWorks ?? []).filter(work => work.status === 'closed_unread')
    if (wedged.length > 0) {
      const ts = now()
      const refs = []
      let anyPendingInInbox = false
      try {
        for (const work of wedged) {
          if (run.status !== 'active') break
          const lockKey = work.exchangeId ?? work.ref ?? `${botId}:${work.toBotId ?? ''}`
          if (flushingReplies.has(lockKey)) {
            anyPendingInInbox = true
            continue
          }
          flushingReplies.add(lockKey)
          let res
          try {
            res = await flushUnreadEntry(botId, run, work)
          } finally {
            flushingReplies.delete(lockKey)
          }
          if (res?.flushed === true) {
            work.status = 'delivered'
            work.updatedAt = ts
            creditWorkProgress(run, work)
            refs.push(work.ref)
          } else if (res?.pendingInInbox === true || res?.reason === 'in-flight') {
            anyPendingInInbox = true
          }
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
      if (refs.length > 0) return { action: 'flushed_unread', refs }
      if (anyPendingInInbox) return { action: 'noop', reason: 'reply-queued-busy' }
      return undefined
    }

    if (stateChanged) await rt.save?.().catch(() => {})
    return undefined
  }

  async function reconcileTick(botId) {
    const bot = rt.botOf?.(botId)
    const run = bot?.continuous
    if (!validateContinuousRun(run).ok || run.status !== 'active') {
      stopTimer(botId)
      return { action: 'noop', reason: 'not-active' }
    }
    const expectedRunId = run.id
    if (reconcilePendingDispatches(bot)) {
      await rt.save?.().catch(() => {})
    }

    // 1. Correlate closed child works and flush wedged closed_unread returns directly.
    const flushed = await flushClosedUnread(botId, run)
    if (flushed !== undefined) return flushed
    const afterFlush = rt.botOf?.(botId)?.continuous
    if (!validateContinuousRun(afterFlush).ok || afterFlush.id !== expectedRunId || afterFlush.status !== 'active') {
      stopTimer(botId)
      return { action: 'noop', reason: 'not-active' }
    }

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
    const latest = rt.botOf?.(botId)?.continuous
    if (!validateContinuousRun(latest).ok || latest.id !== expectedRunId || latest.status !== 'active') {
      stopTimer(botId)
      return { action: 'noop', reason: 'not-active' }
    }
    await deliverNudge(botId, latest, latest.recoveryAttempts, stage)
    return { action: 'nudged', attempt: latest.recoveryAttempts }
  }

  async function continuousSettled(botId, { worked = false } = {}) {
    const bot = rt.botOf?.(botId)
    const run = bot?.continuous
    if (!validateContinuousRun(run).ok || run.status !== 'active') return { action: 'noop', reason: 'not-active' }
    if (reconcilePendingDispatches(bot)) {
      await rt.save?.().catch(() => {})
    }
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
      const self = rt.selfOf?.(exec.agent?.id) ?? rt.taskOwners?.get(exec.agent?.id)?.botId
      const bot = rt.botOf?.(self)
      if (bot === undefined) return 'Only Bots on the team can use continuous_run.'
      if (rt.groupOwners?.has(exec.agent?.id) || rt.taskOwners?.has(exec.agent?.id) || rt.pastOwners?.has(exec.agent?.id)) {
        return 'continuous_run is only available in your own chat. For group chat workflows, use group_goal instead.'
      }
      if (exec.agent?.id === undefined || exec.agent.id !== rt.chatOf?.(bot.id)) {
        return 'continuous_run is only available in your active own-chat session.'
      }
      const action = String(args.action ?? '')
      if (action === 'status') return formatContinuousLedger(bot.continuous)

      let result
      let nextText = ''
      let pendingNotice = null
      const ts = now()
      switch (action) {
        case 'draft':
          result = draftContinuousRun(bot, args, ts)
          if (result.error === undefined && result.run?.status === 'drafting') clearBotReservations(bot.id)
          nextText = 'Draft saved. Align any open decisions with the user, then call continuous_run start.'
          break
        case 'start':
          result = startContinuousRun(bot, args, ts)
          if (result.error === undefined) {
            clearBotReservations(bot.id)
            startTimer(bot.id)
          }
          nextText = result.run ? `Started stage 1 (${result.run.stages[0].id} "${result.run.stages[0].title}").` : ''
          break
        case 'stage_pass':
          result = passContinuousStage(bot, args, ts)
          if (result.error === undefined) {
            if (result.run.notify === 'milestones' || result.run.notify === 'verbose') {
              pendingNotice = { type: 'milestone', botId: bot.id, runId: result.run.id, stageId: result.stage.id, nextStageId: result.next?.id ?? null, evidence: result.stage.evidence }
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
            pendingNotice = { type: 'gate', botId: bot.id, runId: result.run.id, gate: result.gate.kind, reason: result.gate.reason, stageId: result.gate.stageId }
            nextText = `Stage ${result.stage.id} exceeded maxReworksPerStage (${result.run.maxReworksPerStage}) and entered waiting_gate (${result.gate.kind}).`
          } else if (result.error === undefined) {
            nextText = `Recorded rework ${result.stage.reworks}/${result.run.maxReworksPerStage} for stage ${result.stage.id}.`
          }
          break
        case 'gate':
          result = gateContinuousRun(bot, args, ts)
          if (result.error === undefined) {
            stopTimer(bot.id)
            pendingNotice = { type: 'gate', botId: bot.id, runId: result.run.id, gate: result.gate.kind, reason: result.gate.reason, stageId: result.gate.stageId }
            nextText = `Waiting on gate (${result.gate.kind}). Ask the user for approval; do not delegate new work until approve_gate.`
          }
          break
        case 'approve_gate':
          result = approveContinuousGate(bot, args, ts)
          if (result.error === undefined) {
            if (result.run.status === 'active') startTimer(bot.id)
            nextText = result.run.status === 'active'
              ? `Gate (${result.gate?.kind ?? 'gate'}) approved. Continuous run is active again.`
              : `Gate (${result.gate?.kind ?? 'gate'}) approved. Returned to ${result.run.status}.`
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
            clearBotReservations(bot.id)
            stopTimer(bot.id)
            pendingNotice = { type: 'complete', botId: bot.id, runId: result.run.id, summary: result.run.summary, evidence: result.run.evidence }
            nextText = 'Complete. Reconciler timer detached.'
          }
          break
        case 'stop':
          result = stopContinuousRun(bot, args, ts)
          if (result.error === undefined) {
            clearBotReservations(bot.id)
            stopTimer(bot.id)
            nextText = 'Stopped. Reconciler timer detached.'
          }
          break
        default:
          return `Unknown action ${action}.`
      }
      if (result.error !== undefined) return result.error
      await rt.save?.()
      if (pendingNotice !== null) notifyUser(pendingNotice)
      else rt.inboxChanged?.()
      const ledger = formatContinuousLedger(bot.continuous)
      return nextText === '' ? ledger : `${ledger}\n${nextText}`
    },
  }))

  Object.assign(rt, {
    continuousBlock,
    continuousBeforeDispatch,
    continuousBindDispatch,
    continuousReleaseDispatch,
    continuousNoteDispatch,
    continuousTouchProgress,
    continuousNoteToolProgress,
    continuousWorkCompleted,
    continuousWorkDelivered,
    continuousWorkDropped,
    continuousUserMessage,
    approveContinuousGate: approveContinuousGateByUser,
    continuousSettled,
    continuousReconcileTick: reconcileTick,
    continuousStewardSnapshot: botId => stewardSnapshot(rt.botOf?.(botId)),
    continuousStartTimer: startTimer,
    continuousStopTimer: stopTimer,
    continuousActiveTimerCount: () => timers.size,
    continuousDispose: disposeTimers,
  })
}
