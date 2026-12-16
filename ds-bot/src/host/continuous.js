// Continuous Mode (Bot-Chat Autonomous Driver): persistent multi-stage autonomous
// runs owned by a single Bot in its own chat, with stage-scoped policy budgets,
// hard stop gates, non-work progress guards, compaction snapshots, and a zero-token
// host stall reconciler.
import { randomUUID } from 'node:crypto'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { isSilentTurnText, isWorkTool, normalizeWorkRef, REPLY_KIND, sameWorkRef } from './constants.js'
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
const SETTLEMENTS_MAX = 200
const SUBAGENT_OWNERS_MAX = 200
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
    return run.stages.find(item => Array.isArray(item.workRefs) && item.workRefs.some(ref => sameWorkRef(ref, work.ref)))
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
function extractQuestionReplyAnswerText(parsed) {
  if (!Array.isArray(parsed?.answers)) return ''
  return parsed.answers
    .flatMap(ans => [...(Array.isArray(ans?.selected) ? ans.selected : []), ...(typeof ans?.custom === 'string' ? [ans.custom] : [])])
    .join(' ')
}

const escapeRegex = value => String(value ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const GATE_KIND_TERMS = Object.assign(Object.create(null), {
  merge: {
    enTargets: ['merge'],
    enActions: ['merge'],
    zhActions: ['合并'],
  },
  push: {
    enTargets: ['push'],
    enActions: ['push'],
    zhActions: ['推送'],
  },
  release: {
    enTargets: ['release'],
    enActions: ['release', 'ship(?:\\s+it)?'],
    zhActions: ['发布'],
  },
  deploy: {
    enTargets: ['deploy', 'deployment'],
    enActions: ['deploy'],
    zhActions: ['部署'],
  },
  deployment: {
    enTargets: ['deploy', 'deployment'],
    enActions: ['deploy'],
    zhActions: ['部署'],
  },
  decision: {
    enTargets: ['decision', 'scope', 'plan'],
    enActions: [],
    zhActions: ['决定', '决策', '范围', '计划', '方案'],
  },
  scope: {
    enTargets: ['scope'],
    enActions: [],
    zhActions: ['范围'],
  },
  plan: {
    enTargets: ['plan'],
    enActions: [],
    zhActions: ['计划', '方案'],
  },
  retry: {
    enTargets: ['retry'],
    enActions: ['retry'],
    zhActions: ['重试'],
  },
  rework_limit: {
    enTargets: ['rework_limit', 'rework\\s+limit', 'rework', 'retry'],
    enActions: ['rework', 'retry'],
    zhActions: ['重试', '返工'],
  },
  stalled: {
    enTargets: ['stalled', 'retry'],
    enActions: ['retry'],
    zhActions: ['重试'],
  },
  budget_exhausted: {
    enTargets: ['budget_exhausted', 'budget\\s+exhausted', 'budget'],
    enActions: [],
    zhActions: ['预算'],
  },
})

function gateKindTerms(gateKind) {
  const rawKind = typeof gateKind === 'string' ? gateKind.trim().toLowerCase() : ''
  if (rawKind === '') return { enTargets: [], enActions: [], zhActions: [], allowShipItLead: false }
  const preset = Object.hasOwn(GATE_KIND_TERMS, rawKind) ? GATE_KIND_TERMS[rawKind] : undefined
  if (preset !== undefined) {
    return { ...preset, allowShipItLead: rawKind === 'release' }
  }
  const escaped = escapeRegex(rawKind)
  const spaced = rawKind.split(/[_-]+/).filter(Boolean).map(escapeRegex).join('\\s+')
  return {
    enTargets: [...new Set([escaped, ...(spaced !== '' && spaced !== escaped ? [spaced] : [])])],
    enActions: /^[a-z][a-z0-9-]*$/i.test(rawKind) ? [escaped] : [],
    zhActions: /\P{ASCII}/u.test(rawKind) ? [escaped] : [],
    allowShipItLead: false,
  }
}

export function isExplicitGateApprovalText(rawText, gateOrId, maybeGateKind) {
  const gateId = typeof gateOrId === 'object' && gateOrId !== null ? gateOrId.id : gateOrId
  const gateKind = typeof gateOrId === 'object' && gateOrId !== null ? gateOrId.kind : maybeGateKind
  const raw = String(rawText ?? '').replace(/\s+/g, ' ').trim()
  if (raw === '') return false
  if (/[?？]/.test(raw)) return false
  if (/\b(?:no|nope|nah|don't|do\s+not|not|never|stop|cancel|reject|deny|denied|hold|wait|abort|decline|refuse|pause|withdraw|retract|revoke)\b/i.test(raw)) return false
  if (/(?:不要|不用|不行|不可|不能|别|勿|拒绝|不同意|不批准|不通过|取消|暂停|停止|等等|先别|先不|撤回|收回)/.test(raw)) return false
  if (/\b(?:why|what|when|where|who|how|maybe|perhaps|later|let\s+me|checking|hold\s+on|not\s+yet)\b/i.test(raw)) return false
  if (/\b(?:if|unless|but|however|except|only|after|once|before|provided|assuming|until|pending|conditional(?:ly)?|depending|whenever|first|then)\b|\b(?:as|so)\s+long\s+as\b/i.test(raw)) return false
  if (/(?:如果|要是|假如|除非|但是|但|不过|只是|只要|前提|先|等|之后|以后|再|条件|仅当|待)/.test(raw)) return false
  const text = raw.replace(/(?:\s*\(recommended\)|\s*[（(]推荐[）)])+$/i, '').trim()
  if (text === '') return false
  const escapedGateId = typeof gateId === 'string' && gateId.trim() !== ''
    ? escapeRegex(gateId.trim())
    : ''
  const kindTerms = gateKindTerms(gateKind)
  const genericTargets = ['it', 'this', 'that', ...(escapedGateId !== '' ? [escapedGateId] : []), '(?:the\\s+)?gate']
  const kindEnTargets = kindTerms.enTargets.map(term => `(?:the\\s+)?${term}(?:\\s+gate)?`)
  const enTarget = `(?:${[...genericTargets, ...kindEnTargets].join('|')})`
  const genericEnActions = ['continue', 'proceed', 'do\\s+it']
  const enAction = `(?:${[...genericEnActions, ...kindTerms.enActions].join('|')})`
  const enActionObj = `${enAction}(?:\\s+${enTarget})?`
  const enApprove = `approve(?:\\s+(?:${enTarget}|${enActionObj}|now))?`
  const shipItLead = kindTerms.allowShipItLead ? '|ship\\s+it' : ''
  const enLead = `(?:yes(?:[\\s,!.:-]+(?:${enApprove}|approved|proceed(?:\\s+(?:now|please|with\\s+${enTarget}|and\\s+${enActionObj}))?|continue(?:\\s+(?:now|please))?|go\\s+ahead(?:\\s+(?:now|please|and\\s+${enActionObj}|with\\s+${enTarget}))?|${enActionObj}|lgtm))?|${enApprove}|(?:${enTarget}\\s+)?approved|proceed(?:\\s+(?:now|please|with\\s+${enTarget}|and\\s+${enActionObj}))?|go\\s+ahead(?:\\s+(?:now|please|and\\s+${enActionObj}|with\\s+${enTarget}))?|continue(?:\\s+(?:now|please))?|lgtm${shipItLead}|confirmed?)`
  const enTail = `(?:[\\s,!.:;]+(?:please|thanks|thank\\s+you|now|approved?|proceed(?:\\s+(?:now|please|with\\s+${enTarget}|and\\s+${enActionObj}))?|go\\s+ahead(?:\\s+(?:now|please|and\\s+${enActionObj}|with\\s+${enTarget}))?|continue|and\\s+${enActionObj}))`
  if (new RegExp(`^${enLead}${enTail}?[.!]*$`, 'i').test(text)) {
    return true
  }
  const zhGateSuffix = escapedGateId !== '' ? `(?:\\s*${escapedGateId})?` : ''
  const zhActions = ['执行', '继续', '推进', ...kindTerms.zhActions]
  const zhActionGroup = zhActions.join('|')
  const zhGateObject = `(?:(?:${zhActionGroup})?(?:闸门|卡点)|${zhActionGroup})`
  return new RegExp(`^(?:好的?[\\s，,！!。.]*)?(?:确认|批准|同意|通过|放行|可以继续|允许继续|批准通过|确认通过)${zhGateSuffix}(?:[\\s，,！!。.]*(?:吧|了|${zhGateObject}|并(?:${zhGateObject})))?[。！!]*$`).test(text)
}

export function validateContinuousRun(run) {
  if (!isPlainObject(run)) return { ok: false, reason: 'run is not an object' }
  if (typeof run.id !== 'string' || run.id.trim() === '') return { ok: false, reason: 'missing run.id' }
  if (run.title !== undefined && typeof run.title !== 'string') return { ok: false, reason: 'invalid title' }
  if (!VALID_STATUSES.has(run.status)) return { ok: false, reason: `invalid status ${String(run.status)}` }
  if (run.gates !== undefined && (!Array.isArray(run.gates) || run.gates.some(gate => typeof gate !== 'string'))) {
    return { ok: false, reason: 'invalid gates array' }
  }
  if (run.notify !== undefined && typeof run.notify !== 'string') return { ok: false, reason: 'invalid notify' }
  if (run.events !== undefined && !Array.isArray(run.events)) return { ok: false, reason: 'invalid events array' }
  if (run.gateApproval !== undefined && run.gateApproval !== null && !isPlainObject(run.gateApproval)) {
    return { ok: false, reason: 'invalid gateApproval' }
  }
  if (run.taskContext !== undefined && run.taskContext !== null && !isPlainObject(run.taskContext)) {
    return { ok: false, reason: 'invalid taskContext' }
  }
  if (!Array.isArray(run.stages)) return { ok: false, reason: 'missing stages array' }
  const seenStageIds = new Set()
  for (const [index, stage] of run.stages.entries()) {
    if (!isPlainObject(stage) || typeof stage.id !== 'string' || stage.id.trim() === '' || typeof stage.title !== 'string') {
      return { ok: false, reason: `invalid stage at index ${index}` }
    }
    if (seenStageIds.has(stage.id)) {
      return { ok: false, reason: `duplicate stage id ${stage.id}` }
    }
    seenStageIds.add(stage.id)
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
  if (run.reconciledReplayDispatches !== undefined) {
    if (!Array.isArray(run.reconciledReplayDispatches)) return { ok: false, reason: 'invalid reconciledReplayDispatches array' }
    for (const [index, entry] of run.reconciledReplayDispatches.entries()) {
      if (!isPlainObject(entry) || typeof entry.reservationId !== 'string' || entry.reservationId === '' || typeof entry.exchangeId !== 'string' || entry.exchangeId === '') {
        return { ok: false, reason: `invalid reconciledReplayDispatch at index ${index}` }
      }
    }
  }
  if (run.userDispatches !== undefined) {
    if (!Array.isArray(run.userDispatches)) return { ok: false, reason: 'invalid userDispatches array' }
    for (const [index, entry] of run.userDispatches.entries()) {
      if (!isPlainObject(entry) || typeof entry.exchangeId !== 'string' || entry.exchangeId === '' || (entry.reservationId !== undefined && typeof entry.reservationId !== 'string')) {
        return { ok: false, reason: `invalid userDispatch at index ${index}` }
      }
    }
  }
  if (run.appliedSettlements !== undefined) {
    if (!Array.isArray(run.appliedSettlements) || run.appliedSettlements.some(id => typeof id !== 'string' || id === '')) {
      return { ok: false, reason: 'invalid appliedSettlements array' }
    }
  }
  if (run.chargedExchanges !== undefined) {
    if (!Array.isArray(run.chargedExchanges) || run.chargedExchanges.some(id => typeof id !== 'string' || id === '')) {
      return { ok: false, reason: 'invalid chargedExchanges array' }
    }
  }
  if (run.heldDispatches !== undefined) {
    if (!Array.isArray(run.heldDispatches) || run.heldDispatches.some(item => !isPlainObject(item) || typeof item.exchangeId !== 'string' || item.exchangeId === '')) {
      return { ok: false, reason: 'invalid heldDispatches array' }
    }
  }
  if (run.startedAt !== undefined && typeof run.startedAt !== 'number') {
    return { ok: false, reason: 'invalid startedAt' }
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
  if ((bot.pastContinuous?.length ?? 0) >= PAST_MAX) bot.pastContinuousTruncated = true
  else if (bot.pastContinuousTruncated === undefined) bot.pastContinuousTruncated = false
  bot.pastContinuous = [...(bot.pastContinuous ?? []), run].slice(-PAST_MAX)
  delete bot.continuous
}

// Once pastContinuous has overflowed (or a legacy full list predates tracking),
// a queued legacy request older than every retained run can no longer be proven
// not to belong to an expired run — hold it.
function isOutsideProvableRunHistory(bot, queuedAt) {
  if (bot === undefined) return false
  const truncated = bot.pastContinuousTruncated === true
    || (bot.pastContinuousTruncated === undefined && (bot.pastContinuous?.length ?? 0) >= PAST_MAX)
  if (!truncated) return false
  const allRuns = [bot.continuous, ...(bot.pastContinuous ?? [])].filter(r => r && validateContinuousRun(r).ok)
  const createdTimes = allRuns.map(r => r.createdAt).filter(t => typeof t === 'number')
  if (createdTimes.length === 0 || typeof queuedAt !== 'number') return true
  return queuedAt < Math.min(...createdTimes)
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
  const reservedIds = new Set()
  const explicitIds = []
  for (const item of list) {
    const raw = item?.id === undefined || item?.id === null ? '' : String(item.id).trim()
    explicitIds.push(raw)
    if (raw !== '') {
      if (reservedIds.has(raw)) {
        return { error: `Duplicate stage id "${raw}" for ${action}. Stage IDs must be unique.` }
      }
      reservedIds.add(raw)
    }
  }
  const stages = []
  const usedIds = new Set()
  for (const [index, item] of list.entries()) {
    const n = index + 1
    const title = String(item?.title ?? '').trim()
    if (title === '') return { error: required(`stage ${n} title`, action) }
    if (title.length > STAGE_TITLE_MAX) return { error: tooLong(`stage ${n} title`, STAGE_TITLE_MAX) }
    const acceptance = String(item?.acceptance ?? '').trim()
    if (acceptance.length > STAGE_ACCEPTANCE_MAX) return { error: tooLong(`stage ${n} acceptance`, STAGE_ACCEPTANCE_MAX) }
    let id = explicitIds[index]
    if (id === '') {
      let suffix = n
      while (usedIds.has(`S${suffix}`) || reservedIds.has(`S${suffix}`)) suffix += 1
      id = `S${suffix}`
    }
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
  if (bot.pastContinuousTruncated === undefined && (bot.pastContinuous?.length ?? 0) < PAST_MAX) {
    bot.pastContinuousTruncated = false
  }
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
    chargedExchanges: [],
    userDispatchesTracked: true,
    exchangeMigrationDone: true,
    startedAt: now,
    updatedAt: now,
  })
  delete run.brief
  delete run.endedAt
  delete run.evidence
  delete run.summary
  delete run.reason
  delete run.gateApproval
  delete run.reconciledReplayDispatches
  delete run.userDispatches
  delete run.legacyUserDispatchRecovered
  delete run.heldDispatches
  delete run.appliedSettlements
  touchContinuous(run, { kind: 'start', title: run.title, stages: run.stages.length }, now)
  if (bot.pastContinuousTruncated === undefined && (bot.pastContinuous?.length ?? 0) < PAST_MAX) {
    bot.pastContinuousTruncated = false
  }
  bot.continuous = run
  return { run }
}

export function captureContinuousToolContext(bot) {
  const run = bot?.continuous
  if (!validateContinuousRun(run).ok || run.status !== 'active') return { runId: null, stageId: null }
  return { runId: run.id, stageId: run.stages[run.current]?.id ?? null }
}

export function touchContinuousProgress(bot, toolName, now = Date.now(), context = undefined) {
  const run = bot?.continuous
  if (!validateContinuousRun(run).ok || run.status !== 'active') return false
  if (toolName === 'continuous_run' || !isWorkTool(toolName)) return false
  if (context !== undefined && context.runId !== undefined && context.runId !== run.id) return false
  const activeStage = run.stages[run.current]
  if (context?.stageId !== undefined && context.stageId !== (activeStage?.id ?? null)) return false
  run.lastProgressAt = now
  return true
}

export function recordContinuousProgress(bot, toolName, now = Date.now(), context = undefined) {
  const run = bot?.continuous
  if (!validateContinuousRun(run).ok || run.status !== 'active') return { counted: false }
  if (toolName === 'continuous_run' || !isWorkTool(toolName)) return { counted: false }
  if (context !== undefined && context.runId !== undefined && context.runId !== run.id) {
    return { counted: false, reason: 'stale-run' }
  }
  const activeStage = run.stages[run.current]
  const targetStage = context?.stageId !== undefined
    ? (context.stageId === null ? undefined : run.stages.find(item => item.id === context.stageId))
    : activeStage
  if (targetStage === undefined) {
    if (activeStage === undefined && (context?.stageId === undefined || context.stageId === null)) {
      run.recoveryAttempts = 0
      run.lastProgressAt = now
      touchContinuous(run, { kind: 'work_progress', stageId: null, tool: toolName }, now)
      return { counted: true, creditedCurrentStage: true, stageId: null, run }
    }
    return { counted: false }
  }
  targetStage.progressCount = (targetStage.progressCount ?? 0) + 1
  const creditedCurrentStage = activeStage !== undefined && targetStage.id === activeStage.id
  if (creditedCurrentStage) {
    run.recoveryAttempts = 0
    run.lastProgressAt = now
  }
  touchContinuous(run, { kind: 'work_progress', stageId: targetStage.id, tool: toolName }, now)
  return { counted: true, creditedCurrentStage, stageId: targetStage.id, run }
}

function findTrackedOpenWork(openWorks, { exchangeId, workRef, refOrExchangeId, toBotId, status } = {}) {
  const candidates = (openWorks ?? []).filter(item =>
    isPlainObject(item) && (status === undefined || item.status === status),
  )
  if (candidates.length === 0) return undefined
  const explicitExchangeId = typeof exchangeId === 'string' && exchangeId !== '' ? exchangeId : undefined
  const inferredExchangeId = explicitExchangeId === undefined
    && typeof refOrExchangeId === 'string' && refOrExchangeId !== ''
    && typeof workRef === 'string' && workRef !== ''
    && !sameWorkRef(refOrExchangeId, workRef)
    ? refOrExchangeId
    : undefined
  const targetExchangeId = explicitExchangeId ?? inferredExchangeId
  // Search every child for an exact exchangeId match before allowing a normalized ref fallback.
  if (targetExchangeId !== undefined) {
    const exact = candidates.find(item => item.exchangeId === targetExchangeId)
    if (exact !== undefined) return exact
  } else if (typeof refOrExchangeId === 'string' && refOrExchangeId !== '') {
    const exact = candidates.find(item => item.exchangeId === refOrExchangeId)
    if (exact !== undefined) return exact
  }
  const refCandidates = [...new Set([workRef, refOrExchangeId].filter(v => typeof v === 'string' && v !== ''))]
  for (const refCandidate of refCandidates) {
    const matches = candidates.filter(item =>
      sameWorkRef(item.ref, refCandidate)
      && (targetExchangeId === undefined || item.exchangeId === undefined || item.exchangeId === targetExchangeId)
      && (toBotId === undefined || item.toBotId === undefined || item.toBotId === toBotId),
    )
    if (matches.length === 1) return matches[0]
    if (matches.length > 1) return undefined
  }
  return undefined
}

export function recordContinuousWorkCompleted(bot, refOrExchangeId, { exchangeId, workRef, toBotId, unread = false, summary = '', replyText = '' } = {}, now = Date.now()) {
  const run = bot?.continuous
  if (!validateContinuousRun(run).ok) return { ok: false, reason: 'no-continuous-run' }
  const work = findTrackedOpenWork(run.openWorks, { exchangeId, workRef, refOrExchangeId, toBotId })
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

export function markContinuousWorkDelivered(bot, { exchangeId, workRef, toBotId } = {}, now = Date.now()) {
  const run = bot?.continuous
  if (!validateContinuousRun(run).ok) return false
  const work = findTrackedOpenWork(run.openWorks, { exchangeId, workRef, toBotId })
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
  if (input.approved === false) {
    if (input.gateId !== undefined && input.gateId !== gate?.id) {
      return { error: 'Cannot reject stale gate: pending gate changed.' }
    }
    if (run.gateApproval !== undefined) delete run.gateApproval
    return { error: 'Gate approval was denied by the user.', code: 'user-approval-denied', rejected: true, run, gate }
  }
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
  if (Array.isArray(run.heldDispatches) && run.heldDispatches.length > 0) {
    lines.push(`Held legacy dispatches: ${run.heldDispatches.map(item => item.exchangeId).join(', ')}`)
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

  /** @type {Map<string, { handle: ReturnType<typeof setInterval>, runId: string, token: string }>} */
  const timers = new Map()
  /** @type {Map<string, Map<string, { at: number, requestId?: string, toBotId?: string }>>} */
  const inFlightReservations = new Map()
  /** @type {Set<string>} */
  const committedReservations = new Set()
  /** @type {Map<string, number>} */
  const chargedAtRevision = new Map()
  /** @type {Set<string>} */
  const flushingReplies = new Set()

  const runAllowsReplay = (bot, run) =>
    bot?.continuous === run
    && validateContinuousRun(run).ok
    && (run.status === 'active' || (run.status === 'waiting_gate' && run.pendingGate?.kind === 'budget_exhausted'))
  let disposed = false

  const clearBotReservations = (botId) => {
    inFlightReservations.delete(botId)
  }

  const getRun = botId => rt.botOf?.(botId)?.continuous

  const stopTimer = (botId, expected) => {
    const entry = timers.get(botId)
    if (entry === undefined) return false
    if (expected !== undefined) {
      if (typeof expected === 'string') {
        if (entry.runId !== expected) return false
      } else {
        if (expected.runId !== undefined && entry.runId !== expected.runId) return false
        if (expected.token !== undefined && entry.token !== expected.token) return false
      }
    }
    clearInterval(entry.handle)
    timers.delete(botId)
    return true
  }

  const startTimer = (botId, intervalMs = defaultIntervalMs) => {
    stopTimer(botId)
    if (disposed || rt.readOnly?.() !== undefined) return false
    const run = getRun(botId)
    if (!validateContinuousRun(run).ok || run.status !== 'active') return false
    const ms = Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : defaultIntervalMs
    const timerRunId = run.id
    const timerToken = randomUUID()
    const handle = setInterval(() => {
      void reconcileTick(botId, { runId: timerRunId, token: timerToken })
        .catch(error => rt.warn?.('ds-bot: continuous reconcile for %s failed: %s', botId, error))
    }, ms)
    handle.unref?.()
    timers.set(botId, { handle, runId: timerRunId, token: timerToken })
    return true
  }

  const isExchangeCharged = (run, exchangeId) => {
    if (run === undefined || typeof exchangeId !== 'string' || exchangeId === '') return false
    if (Array.isArray(run.chargedExchanges) && run.chargedExchanges.includes(exchangeId)) return true
    if (Array.isArray(run.openWorks) && run.openWorks.some(w => w?.exchangeId === exchangeId)) return true
    if (Array.isArray(run.userDispatches) && run.userDispatches.some(u => u?.exchangeId === exchangeId)) return true
    if (Array.isArray(run.reconciledReplayDispatches) && run.reconciledReplayDispatches.some(r => r?.exchangeId === exchangeId)) return true
    return false
  }

  const addChargedExchangeId = (run, exchangeId) => {
    if (run === undefined || typeof exchangeId !== 'string' || exchangeId === '') return false
    run.chargedExchanges ??= []
    if (run.chargedExchanges.includes(exchangeId)) return false
    run.chargedExchanges.push(exchangeId)
    return true
  }

  const persistExchangeRow = (botId, runId, exchangeId, meta = {}) => {
    if (typeof botId !== 'string' || typeof runId !== 'string' || typeof exchangeId !== 'string' || exchangeId === '') return
    rt.coordination?.upsertContinuousExchange?.({
      exchangeId,
      botId,
      runId,
      stageId: meta.stageId ?? null,
      reservationId: meta.reservationId,
      toBotId: meta.toBotId,
      toUser: meta.toUser === true,
      workRef: meta.ref ?? meta.workRef,
      requestId: meta.requestId,
      state: meta.state ?? 'enqueued',
      charged: meta.charged === true,
      stateSaved: meta.stateSaved === true,
      legacyIncluded: meta.legacyIncluded === true,
    })
  }

  const recordChargedExchange = (bot, run, exchangeId, meta = {}) => {
    if (bot === undefined || run === undefined || typeof exchangeId !== 'string' || exchangeId === '') return
    addChargedExchangeId(run, exchangeId)
    if (meta.stateSaved !== true) {
      chargedAtRevision.set(`${run.id}\0${exchangeId}`, rt.state?.revision ?? 0)
    }
    persistExchangeRow(bot.id, run.id, exchangeId, { ...meta, charged: true })
  }

  const hasConfirmedWake = (botId, pending) => {
    const exchangeId = pending?.exchangeId
    if (typeof exchangeId !== 'string' || exchangeId === '') return false
    if (pending.enqueued === true) return true
    const ce = rt.coordination?.getContinuousExchange?.(exchangeId)
    if (ce !== undefined && (ce.charged === true || ce.state === 'enqueued' || ce.state === 'consumed')) return true
    const dStatus = rt.coordination?.deliveryStatus?.(exchangeId)
    if (dStatus === 'enqueued' || dStatus === 'consumed') return true
    if (rt.hasConfirmedExchangeRecord?.(exchangeId, botId, pending.toBotId) === true) return true
    if (rt.exchangeById?.(exchangeId) !== undefined) return true
    const closedWork = rt.closedWorkOf?.(exchangeId)
    if (closedWork !== undefined && closedWork.status !== 'cancelled') return true
    const liveWork = rt.state?.works?.[exchangeId]
    if (liveWork !== undefined && (liveWork.toTaskId !== undefined || liveWork.child !== undefined)
      && rt.coordination?.hasDelivery?.(exchangeId) !== true
      && rt.isExchangeCancelled?.(exchangeId, botId, pending.toBotId) !== true) {
      return true
    }
    return false
  }

  const recordUserDispatch = (run, { reservationId, exchangeId }) => {
    if (run === undefined || typeof exchangeId !== 'string' || exchangeId === '') return
    const existing = Array.isArray(run.userDispatches) ? run.userDispatches : []
    if (existing.some(item => item.exchangeId === exchangeId && (reservationId === undefined || item.reservationId === reservationId))) return
    const entry = { ...(typeof reservationId === 'string' && reservationId !== '' ? { reservationId } : {}), exchangeId }
    run.userDispatches = [...existing, entry]
  }

  const classifyLegacyUserDelivery = (run, delivery, queuedAt) => {
    if (run === undefined || !validateContinuousRun(run).ok || (run.totalTurns ?? 0) <= 0) {
      return { match: false, ambiguous: false }
    }
    const endBound = (run.status === 'stopped' || run.status === 'complete')
      ? (run.endedAt ?? run.updatedAt)
      : undefined
    if (typeof queuedAt === 'number' && typeof endBound === 'number' && queuedAt > endBound) {
      return { match: false, ambiguous: false }
    }
    if (typeof queuedAt === 'number' && typeof run.createdAt === 'number' && queuedAt < run.createdAt) {
      return { match: false, ambiguous: false }
    }
    const events = Array.isArray(run.events) ? run.events : []
    const startEv = events.find(ev => ev?.kind === 'start' && typeof ev.at === 'number')
    let knownStartAt
    if (typeof run.startedAt === 'number') {
      knownStartAt = run.startedAt
    } else if (startEv !== undefined) {
      knownStartAt = startEv.at
    } else if (events.length < EVENTS_MAX && !events.some(ev => ev?.kind === 'draft')) {
      knownStartAt = run.createdAt
    }
    if (knownStartAt !== undefined) {
      if (typeof queuedAt === 'number') {
        if (queuedAt < knownStartAt) return { match: false, ambiguous: false }
        return { match: true, ambiguous: false }
      }
      const toId = delivery?.args?.toId
      const hasEventMatch = events.some(ev =>
        ev?.kind === 'dispatch'
        && ev.toUser === true
        && (toId === undefined || ev.toBotId === undefined || ev.toBotId === toId),
      )
      return hasEventMatch ? { match: true, ambiguous: false } : { match: false, ambiguous: true }
    }
    // Rotated 50-event window without a recorded start timestamp: any delivery at or after
    // the oldest retained event is provably in the active phase; anything between createdAt
    // and the oldest retained event could have been draft-phase normal chat.
    const oldestRetainedAt = typeof events[0]?.at === 'number' ? events[0].at : undefined
    if (typeof queuedAt === 'number' && oldestRetainedAt !== undefined && queuedAt >= oldestRetainedAt) {
      return { match: true, ambiguous: false }
    }
    return { match: false, ambiguous: true }
  }

  const recordHeldLegacyDispatch = (run, { exchangeId, toBotId, at, reason }) => {
    if (run === undefined || typeof exchangeId !== 'string' || exchangeId === '') return false
    run.heldDispatches ??= []
    if (run.heldDispatches.some(item => item?.exchangeId === exchangeId)) return false
    run.heldDispatches.push({
      exchangeId,
      ...(toBotId !== undefined ? { toBotId } : {}),
      ...(typeof at === 'number' ? { at } : {}),
      reason: reason ?? 'legacy-ownership-unverified',
    })
    return true
  }

  const ensureContinuousExchangeMigration = (bot, { markDone = false } = {}) => {
    if (bot === undefined || rt.readOnly?.() !== undefined) return false
    const allRuns = [bot.continuous, ...(bot.pastContinuous ?? [])].filter(r => r && validateContinuousRun(r).ok)
    if (allRuns.length === 0) return false
    let changed = false
    const unmigrated = allRuns.filter(r => r.exchangeMigrationDone !== true)
    if (unmigrated.length > 0) {
      for (const r of unmigrated) {
        for (const w of r.openWorks ?? []) {
          if (typeof w?.exchangeId !== 'string' || w.exchangeId === '') continue
          if (addChargedExchangeId(r, w.exchangeId)) {
            chargedAtRevision.set(`${r.id}\0${w.exchangeId}`, rt.state?.revision ?? 0)
          }
          if (rt.coordination?.getContinuousExchange?.(w.exchangeId) === undefined) {
            persistExchangeRow(bot.id, r.id, w.exchangeId, {
              stageId: w.stageId ?? null,
              reservationId: w.reservationId,
              toBotId: w.toBotId,
              toUser: false,
              workRef: w.ref,
              requestId: w.requestId,
              state: w.status === 'delivered' ? 'consumed' : 'enqueued',
              charged: true,
              stateSaved: false,
              legacyIncluded: true,
            })
          }
        }
        for (const u of r.userDispatches ?? []) {
          if (typeof u?.exchangeId !== 'string' || u.exchangeId === '') continue
          if (addChargedExchangeId(r, u.exchangeId)) {
            chargedAtRevision.set(`${r.id}\0${u.exchangeId}`, rt.state?.revision ?? 0)
          }
          if (rt.coordination?.getContinuousExchange?.(u.exchangeId) === undefined) {
            persistExchangeRow(bot.id, r.id, u.exchangeId, {
              reservationId: u.reservationId,
              toUser: true,
              state: 'enqueued',
              charged: true,
              stateSaved: false,
              legacyIncluded: true,
            })
          }
        }
        for (const item of r.reconciledReplayDispatches ?? []) {
          if (typeof item?.exchangeId !== 'string' || item.exchangeId === '') continue
          if (addChargedExchangeId(r, item.exchangeId)) {
            chargedAtRevision.set(`${r.id}\0${item.exchangeId}`, rt.state?.revision ?? 0)
          }
          if (rt.coordination?.getContinuousExchange?.(item.exchangeId) === undefined) {
            persistExchangeRow(bot.id, r.id, item.exchangeId, {
              reservationId: item.reservationId,
              toUser: false,
              state: 'enqueued',
              charged: true,
              stateSaved: false,
              legacyIncluded: true,
            })
          }
        }
        for (const p of r.pendingDispatches ?? []) {
          if (typeof p?.exchangeId !== 'string' || p.exchangeId === '') continue
          if (rt.coordination?.getContinuousExchange?.(p.exchangeId) === undefined) {
            persistExchangeRow(bot.id, r.id, p.exchangeId, {
              stageId: p.stageId ?? null,
              reservationId: p.reservationId,
              toBotId: p.toBotId,
              toUser: p.toUser === true,
              workRef: p.ref,
              requestId: p.requestId,
              state: p.enqueued === true ? 'enqueued' : 'reserved',
              charged: false,
              stateSaved: false,
            })
          }
        }
      }
    }
    const deliveries = rt.coordination?.listAllDeliveries?.({ statuses: ['queued', 'enqueued', 'consumed'] }) ?? []
    for (const d of deliveries) {
      const args = d?.args
      if (!args || args.fromId !== bot.id) continue
      if (args.audience !== 'user' && args.role !== 'request') continue
      if (rt.coordination?.getContinuousExchange?.(d.exchangeId) !== undefined) continue
      const explicitRunId = typeof args.continuousRunId === 'string' && args.continuousRunId !== '' ? args.continuousRunId : undefined
      if (explicitRunId !== undefined) {
        const targetRun = allRuns.find(r => r.id === explicitRunId)
        if (targetRun === undefined) {
          persistExchangeRow(bot.id, explicitRunId, d.exchangeId, {
            reservationId: args.continuousReservationId,
            toBotId: args.toId,
            toUser: args.audience === 'user',
            workRef: args.workRef,
            state: d.status === 'consumed' ? 'consumed' : 'enqueued',
            charged: true,
            stateSaved: true,
            legacyIncluded: true,
          })
          continue
        }
        const inPending = Array.isArray(targetRun.pendingDispatches) && targetRun.pendingDispatches.some(p => p?.exchangeId === d.exchangeId)
        const alreadyAccounted = isExchangeCharged(targetRun, d.exchangeId) || (!inPending && (targetRun.totalTurns ?? 0) > 0)
        if (alreadyAccounted) {
          if (addChargedExchangeId(targetRun, d.exchangeId)) {
            chargedAtRevision.set(`${targetRun.id}\0${d.exchangeId}`, rt.state?.revision ?? 0)
          }
          if (args.audience === 'user' && d.status !== 'consumed' && runAllowsReplay(bot, targetRun)) {
            recordUserDispatch(targetRun, { reservationId: args.continuousReservationId, exchangeId: d.exchangeId })
          }
          persistExchangeRow(bot.id, targetRun.id, d.exchangeId, {
            reservationId: args.continuousReservationId,
            toBotId: args.toId,
            toUser: args.audience === 'user',
            workRef: args.workRef,
            state: d.status === 'consumed' ? 'consumed' : 'enqueued',
            charged: true,
            stateSaved: false,
            legacyIncluded: true,
          })
          changed = true
        } else {
          const enqueuedOrConsumed = d.status === 'enqueued' || d.status === 'consumed'
          persistExchangeRow(bot.id, targetRun.id, d.exchangeId, {
            reservationId: args.continuousReservationId,
            toBotId: args.toId,
            toUser: args.audience === 'user',
            workRef: args.workRef,
            state: d.status === 'consumed' ? 'consumed' : (enqueuedOrConsumed ? 'enqueued' : 'reserved'),
            charged: enqueuedOrConsumed,
            stateSaved: false,
          })
        }
        continue
      }
      const queuedAt = d.createdAt ?? args.queuedAt
      let matchedRun
      let ambiguousRun
      if (args.audience === 'user' && unmigrated.length > 0) {
        for (const r of unmigrated) {
          const res = classifyLegacyUserDelivery(r, d, queuedAt)
          if (res.match) { matchedRun = r; break }
          if (res.ambiguous && ambiguousRun === undefined) ambiguousRun = r
        }
      }
      if (matchedRun !== undefined) {
        if (addChargedExchangeId(matchedRun, d.exchangeId)) {
          chargedAtRevision.set(`${matchedRun.id}\0${d.exchangeId}`, rt.state?.revision ?? 0)
        }
        if (d.status !== 'consumed' && runAllowsReplay(bot, matchedRun)) {
          recordUserDispatch(matchedRun, { exchangeId: d.exchangeId })
        }
        persistExchangeRow(bot.id, matchedRun.id, d.exchangeId, {
          toBotId: args.toId,
          toUser: true,
          state: d.status === 'consumed' ? 'consumed' : 'enqueued',
          charged: true,
          stateSaved: false,
          legacyIncluded: true,
        })
        changed = true
      } else if (ambiguousRun !== undefined && d.status !== 'consumed') {
        rt.coordination?.markDeliveryHeld?.(d.exchangeId, 'legacy-ownership-unverified')
        if (recordHeldLegacyDispatch(ambiguousRun, { exchangeId: d.exchangeId, toBotId: args.toId, at: queuedAt, reason: 'legacy-ownership-unverified' })) {
          changed = true
        }
        rt.noteFailure?.({
          level: 'warn',
          source: 'delivery',
          code: 'LEGACY_OWNERSHIP_UNVERIFIED',
          text: 'Could not prove whether a legacy queued request predates or belongs to a continuous run. The delivery is held, not repeated.',
          sessionId: rt.chatOf?.(args.toId),
        })
      } else if (d.status !== 'consumed' && rt.coordination?.deliveryStatus?.(d.exchangeId) !== 'held'
        && isOutsideProvableRunHistory(bot, queuedAt)) {
        rt.coordination?.markDeliveryHeld?.(d.exchangeId, 'legacy-ownership-unverified')
        rt.noteFailure?.({
          level: 'warn',
          source: 'delivery',
          code: 'LEGACY_OWNERSHIP_UNVERIFIED',
          text: 'Could not verify whether this untagged legacy request belongs to an expired continuous run. The delivery is held, not repeated.',
          sessionId: rt.chatOf?.(args.toId),
        })
        changed = true
      }
    }
    if (markDone || changed) {
      for (const r of unmigrated) {
        r.exchangeMigrationDone = true
        changed = true
      }
    }
    return changed
  }

  const reconcileDurableContinuousExchanges = (bot) => {
    if (bot === undefined) return false
    const rows = rt.coordination?.listContinuousExchanges?.(bot.id) ?? []
    if (rows.length === 0) return false
    const allRuns = [bot.continuous, ...(bot.pastContinuous ?? [])].filter(r => r && validateContinuousRun(r).ok)
    if (allRuns.length === 0) return false
    let changed = false
    const ts = now()
    const alreadySavedPairs = []
    for (const row of rows) {
      if (row.state === 'cancelled') continue
      if (!row.charged && row.state !== 'enqueued' && row.state !== 'consumed') continue
      const run = allRuns.find(r => r.id === row.runId)
      if (run === undefined) continue
      if (Array.isArray(run.pendingDispatches)) {
        const nextPending = run.pendingDispatches.filter(item => item?.exchangeId !== row.exchangeId)
        if (nextPending.length !== run.pendingDispatches.length) {
          if (nextPending.length > 0) run.pendingDispatches = nextPending
          else delete run.pendingDispatches
          changed = true
        }
      }
      const dStatus = rt.coordination?.deliveryStatus?.(row.exchangeId)
      const isConsumed = row.state === 'consumed' || dStatus === 'consumed'
      if (!isExchangeCharged(run, row.exchangeId)) {
        const alreadyCountedInTotal = row.legacyIncluded === true || row.stateSaved === true
        if (!alreadyCountedInTotal) {
          run.totalTurns = (run.totalTurns ?? 0) + 1
        }
        recordChargedExchange(bot, run, row.exchangeId, { ...row, state: isConsumed ? 'consumed' : 'enqueued', stateSaved: false })
        if (isActiveLike(run.status)) {
          run.lastProgressAt = ts
          run.recoveryAttempts = 0
        }
        if (row.toUser) {
          if (!isConsumed && runAllowsReplay(bot, run) && rt.coordination?.hasDelivery?.(row.exchangeId) === true) {
            recordUserDispatch(run, { reservationId: row.reservationId, exchangeId: row.exchangeId })
          }
        } else {
          run.openWorks ??= []
          const liveWork = rt.state?.works?.[row.exchangeId]
          const closedWork = rt.closedWorkOf?.(row.exchangeId)
          const workRef = row.workRef ?? liveWork?.ref ?? closedWork?.ref ?? row.exchangeId
          const status = liveWork !== undefined
            ? 'working'
            : closedWork?.status === 'cancelled'
              ? 'cancelled'
              : (closedWork !== undefined || isConsumed)
                ? 'delivered'
                : (rt.coordination?.hasDelivery?.(row.exchangeId) === true ? 'working' : 'delivered')
          const stageId = row.stageId ?? null
          const stage = stageId === null ? undefined : run.stages.find(item => item.id === stageId)
          run.openWorks.push({
            ref: workRef,
            exchangeId: row.exchangeId,
            ...(row.reservationId ? { reservationId: row.reservationId } : {}),
            ...(row.toBotId !== undefined || liveWork?.to !== undefined || closedWork?.to !== undefined
              ? { toBotId: row.toBotId ?? liveWork?.to ?? closedWork?.to }
              : {}),
            stageId,
            ...(row.requestId !== undefined ? { requestId: row.requestId } : {}),
            status,
            updatedAt: ts,
          })
          if (stage !== undefined && workRef !== undefined) {
            stage.workRefs ??= []
            if (!stage.workRefs.includes(workRef)) stage.workRefs.push(workRef)
          }
        }
        if (!alreadyCountedInTotal) {
          touchContinuous(run, {
            kind: 'dispatch',
            stageId: row.stageId ?? null,
            toBotId: row.toBotId,
            ...(row.toUser ? { toUser: true } : { ref: row.workRef ?? row.exchangeId }),
            totalTurns: run.totalTurns,
          }, ts)
        }
        changed = true
      } else {
        if (isConsumed && Array.isArray(run.userDispatches)) {
          const nextUser = run.userDispatches.filter(u => u?.exchangeId !== row.exchangeId)
          if (nextUser.length !== run.userDispatches.length) {
            if (nextUser.length > 0) run.userDispatches = nextUser
            else delete run.userDispatches
            changed = true
          }
        }
        if (!row.stateSaved) {
          const key = `${run.id}\0${row.exchangeId}`
          if (Array.isArray(run.chargedExchanges) && run.chargedExchanges.includes(row.exchangeId)) {
            if (!chargedAtRevision.has(key)) {
              alreadySavedPairs.push({ exchangeId: row.exchangeId, runId: run.id })
            }
          } else {
            addChargedExchangeId(run, row.exchangeId)
            chargedAtRevision.set(key, rt.state?.revision ?? 0)
            changed = true
          }
        }
      }
    }
    if (alreadySavedPairs.length > 0) {
      rt.coordination?.markContinuousExchangesSaved?.(alreadySavedPairs)
    }
    return changed
  }

  const reconcileRunPendingDispatches = (bot, run) => {
    if (run === undefined || !validateContinuousRun(run).ok || !Array.isArray(run.pendingDispatches) || run.pendingDispatches.length === 0) {
      return false
    }
    const botMap = inFlightReservations.get(bot.id)
    const remaining = []
    let changed = false
    const ts = now()
    run.openWorks ??= []
    const allowsReplay = runAllowsReplay(bot, run)
    for (const pending of run.pendingDispatches) {
      if (pending.runId !== undefined && pending.runId !== run.id) {
        changed = true
        continue
      }
      const inflight = botMap?.get(pending.reservationId)
      if (inflight !== undefined && inflight.runId === run.id) {
        remaining.push(pending)
        continue
      }
      const alreadyOpen = run.openWorks.find(item => item.exchangeId === pending.exchangeId)
      if (alreadyOpen !== undefined) {
        changed = true
        continue
      }
      const liveWork = rt.state?.works?.[pending.exchangeId]
      const closedWork = rt.closedWorkOf?.(pending.exchangeId)
      const queuedForReplay = rt.coordination?.hasDelivery?.(pending.exchangeId) === true
      const cancelled = closedWork?.status === 'cancelled'
        || rt.isExchangeCancelled?.(pending.exchangeId, bot.id, pending.toBotId) === true
      const confirmedWake = hasConfirmedWake(bot.id, pending)
      if (!confirmedWake) {
        if (queuedForReplay && !cancelled) {
          remaining.push(pending)
          continue
        }
        changed = true
        if (!pending.toUser && liveWork !== undefined && liveWork.from === bot.id && liveWork.toTaskId === undefined && liveWork.child === undefined) {
          rt.dropWork?.(pending.exchangeId)
        }
        rt.coordination?.markContinuousExchangeCancelled?.(pending.exchangeId)
        continue
      }
      changed = true
      if (isExchangeCharged(run, pending.exchangeId)) {
        continue
      }
      const dStatus = rt.coordination?.deliveryStatus?.(pending.exchangeId)
      const consumed = dStatus === 'consumed'
      recordChargedExchange(bot, run, pending.exchangeId, {
        stageId: pending.stageId ?? null,
        reservationId: pending.reservationId,
        toBotId: pending.toBotId,
        toUser: pending.toUser === true,
        workRef: pending.ref,
        requestId: pending.requestId,
        state: consumed ? 'consumed' : 'enqueued',
        stateSaved: false,
      })
      if (pending.toUser === true) {
        run.totalTurns = (run.totalTurns ?? 0) + 1
        if (isActiveLike(run.status)) {
          run.lastProgressAt = ts
          run.recoveryAttempts = 0
        }
        if (allowsReplay && queuedForReplay && !consumed) {
          recordUserDispatch(run, { reservationId: pending.reservationId, exchangeId: pending.exchangeId })
        }
        touchContinuous(run, {
          kind: 'dispatch',
          stageId: pending.stageId ?? null,
          toBotId: pending.toBotId,
          toUser: true,
          totalTurns: run.totalTurns,
        }, ts)
        continue
      }
      const workRef = pending.ref ?? liveWork?.ref ?? closedWork?.ref ?? pending.exchangeId
      const status = liveWork !== undefined
        ? 'working'
        : closedWork?.status === 'cancelled'
          ? 'cancelled'
          : closedWork !== undefined
            ? 'delivered'
            : (queuedForReplay ? 'working' : 'delivered')
      const stageId = pending.stageId ?? null
      const stage = stageId === null ? undefined : run.stages.find(item => item.id === stageId)
      run.openWorks.push({
        ref: workRef,
        exchangeId: pending.exchangeId,
        ...(typeof pending.reservationId === 'string' && pending.reservationId !== '' ? { reservationId: pending.reservationId } : {}),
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
      if (isActiveLike(run.status)) {
        run.lastProgressAt = ts
        run.recoveryAttempts = 0
      }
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

  const reconcilePendingDispatches = (bot) => {
    if (bot === undefined) return false
    let changed = false
    if (ensureContinuousExchangeMigration(bot)) changed = true
    if (reconcileDurableContinuousExchanges(bot)) changed = true
    for (const run of [bot.continuous, ...(bot.pastContinuous ?? [])]) {
      if (reconcileRunPendingDispatches(bot, run)) changed = true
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
      if (bot.continuous !== undefined && validateContinuousRun(bot.continuous).ok) {
        if (reconcileTrackedWorks(bot.id, bot.continuous)) reconciledAny = true
      }
      if (bot.continuous?.status === 'active' && validateContinuousRun(bot.continuous).ok) {
        activeIds.add(bot.id)
        const currentTimer = timers.get(bot.id)
        if (currentTimer === undefined || currentTimer.runId !== bot.continuous.id) startTimer(bot.id)
      }
    }
    if (reconciledAny) void rt.save?.().catch(() => {})
    for (const botId of timers.keys()) {
      if (!activeIds.has(botId)) stopTimer(botId)
    }
  }

  let offAdopted
  let offSaved
  const disposeTimers = () => {
    disposed = true
    offAdopted?.()
    offAdopted = undefined
    offSaved?.()
    offSaved = undefined
    inFlightReservations.clear()
    chargedAtRevision.clear()
    flushingReplies.clear()
    for (const botId of timers.keys()) stopTimer(botId)
  }

  offAdopted = rt.onAdopted?.(() => syncTimers())
  offSaved = rt.onSaved?.((savedRevision, info) => {
    if (disposed || rt.readOnly?.() !== undefined || chargedAtRevision.size === 0) return
    if (info?.full === false) return
    const pairs = []
    for (const [key, rev] of chargedAtRevision.entries()) {
      if (typeof savedRevision === 'number' && rev >= savedRevision) continue
      const sep = key.indexOf('\0')
      if (sep === -1) continue
      const runId = key.slice(0, sep)
      const exchangeId = key.slice(sep + 1)
      const persisted = Object.values(rt.state?.bots ?? {}).some(bot =>
        [bot?.continuous, ...(bot?.pastContinuous ?? [])].some(r =>
          r?.id === runId && Array.isArray(r.chargedExchanges) && r.chargedExchanges.includes(exchangeId),
        ),
      )
      if (!persisted) continue
      pairs.push({ runId, exchangeId })
      chargedAtRevision.delete(key)
    }
    if (pairs.length > 0) rt.coordination?.markContinuousExchangesSaved?.(pairs)
  })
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

  function continuousCaptureToolContext(botId) {
    const bot = rt.botOf?.(botId)
    return captureContinuousToolContext(bot)
  }

  function continuousTouchProgress(botId, toolName, context) {
    const bot = rt.botOf?.(botId)
    return touchContinuousProgress(bot, toolName, now(), context)
  }

  function continuousNoteToolProgress(botId, toolName, context) {
    const bot = rt.botOf?.(botId)
    const res = recordContinuousProgress(bot, toolName, now(), context)
    if (res.counted) void rt.save?.().catch(() => {})
    return res
  }

  function removeDispatchReservation(botId, reservationId, runId, exchangeId) {
    const hasRes = typeof reservationId === 'string' && reservationId !== ''
    const hasEx = typeof exchangeId === 'string' && exchangeId !== ''
    if (typeof botId !== 'string' || (!hasRes && !hasEx)) {
      return { removedInFlight: false, removedPersisted: false }
    }
    const botMap = inFlightReservations.get(botId)
    let removedInFlight = false
    if (hasRes) {
      const inflight = botMap?.get(reservationId)
      removedInFlight = inflight !== undefined && (runId === undefined || inflight.runId === runId) && botMap.delete(reservationId)
    } else if (hasEx && botMap !== undefined) {
      for (const [resId, info] of botMap.entries()) {
        if ((runId === undefined || info.runId === runId) && info.exchangeId === exchangeId) {
          botMap.delete(resId)
          removedInFlight = true
        }
      }
    }
    if (botMap !== undefined && botMap.size === 0) inFlightReservations.delete(botId)
    const bot = rt.botOf?.(botId)
    let removedPersisted = false
    const runs = [bot?.continuous, ...(bot?.pastContinuous ?? [])]
    for (const run of runs) {
      if (Array.isArray(run?.pendingDispatches) && (runId === undefined || run.id === runId)) {
        const next = run.pendingDispatches.filter(item => !((hasRes && item?.reservationId === reservationId) || (hasEx && item?.exchangeId === exchangeId)))
        if (next.length !== run.pendingDispatches.length) {
          removedPersisted = true
          if (next.length > 0) run.pendingDispatches = next
          else delete run.pendingDispatches
        }
      }
    }
    return { removedInFlight, removedPersisted }
  }

  function removeRunReplayList(botId, field, reservationId, runId, exchangeId) {
    const hasRes = typeof reservationId === 'string' && reservationId !== ''
    const hasEx = typeof exchangeId === 'string' && exchangeId !== ''
    if (!hasRes && !hasEx) return false
    const bots = typeof botId === 'string' && botId !== ''
      ? [rt.botOf?.(botId)].filter(Boolean)
      : Object.values(rt.state?.bots ?? {}).filter(Boolean)
    let removed = false
    for (const bot of bots) {
      for (const run of [bot?.continuous, ...(bot?.pastContinuous ?? [])]) {
        if (!Array.isArray(run?.[field])) continue
        if (runId !== undefined && run.id !== runId) continue
        const next = run[field].filter(item =>
          !((hasRes && item?.reservationId === reservationId) || (hasEx && item?.exchangeId === exchangeId)),
        )
        if (next.length !== run[field].length) {
          removed = true
          if (next.length > 0) run[field] = next
          else delete run[field]
        }
      }
    }
    return removed
  }

  function removeReconciledReplay(botId, reservationId, runId, exchangeId) {
    return removeRunReplayList(botId, 'reconciledReplayDispatches', reservationId, runId, exchangeId)
  }

  function removeUserDispatch(botId, reservationId, runId, exchangeId) {
    return removeRunReplayList(botId, 'userDispatches', reservationId, runId, exchangeId)
  }

  function continuousMarkDispatchEnqueued(botId, { reservationId, runId, exchangeId } = {}) {
    const hasRes = typeof reservationId === 'string' && reservationId !== ''
    const hasEx = typeof exchangeId === 'string' && exchangeId !== ''
    if (!hasRes && !hasEx) return false
    const bots = typeof botId === 'string' && botId !== ''
      ? [rt.botOf?.(botId)].filter(Boolean)
      : Object.values(rt.state?.bots ?? {}).filter(Boolean)
    let marked = false
    for (const bot of bots) {
      const botMap = inFlightReservations.get(bot.id)
      if (botMap !== undefined) {
        for (const [resId, info] of botMap.entries()) {
          if ((runId === undefined || info.runId === runId)
            && ((hasRes && resId === reservationId) || (hasEx && info.exchangeId === exchangeId))) {
            info.enqueued = true
            marked = true
          }
        }
      }
      for (const run of [bot?.continuous, ...(bot?.pastContinuous ?? [])]) {
        if (!Array.isArray(run?.pendingDispatches)) continue
        if (runId !== undefined && run.id !== runId) continue
        for (const item of run.pendingDispatches) {
          if (!isPlainObject(item)) continue
          if ((hasRes && item.reservationId === reservationId) || (hasEx && item.exchangeId === exchangeId)) {
            if (item.enqueued !== true) {
              item.enqueued = true
              marked = true
            }
          }
        }
      }
    }
    return marked
  }

  async function continuousRetireReplay(botId, reservationId, runId, exchangeId) {
    const removedUser = removeUserDispatch(botId, reservationId, runId, exchangeId)
    const removedReplay = removeReconciledReplay(botId, reservationId, runId, exchangeId)
    if (removedUser || removedReplay) await rt.save?.().catch(() => {})
    return removedUser || removedReplay
  }

  async function continuousReleaseDispatch(botId, reservationId, runId, exchangeId) {
    const { removedInFlight, removedPersisted } = removeDispatchReservation(botId, reservationId, runId, exchangeId)
    const removedUser = removeUserDispatch(botId, reservationId, runId, exchangeId)
    const removedReplay = removeReconciledReplay(botId, reservationId, runId, exchangeId)
    if (typeof exchangeId === 'string' && exchangeId !== '') {
      rt.coordination?.markContinuousExchangeCancelled?.(exchangeId)
    }
    if (removedPersisted || removedUser || removedReplay) await rt.save?.().catch(() => {})
    return removedInFlight || removedPersisted || removedUser || removedReplay
  }

  function continuousVerifyDispatch(botId, { reservationId, runId, allowUnreserved = false } = {}) {
    const bot = rt.botOf?.(botId)
    const run = bot?.continuous
    if (typeof reservationId !== 'string' || reservationId === '') {
      if (runId !== undefined) {
        return {
          ok: false,
          reason: 'stale-run-reservation',
          message: `Not sent: originating continuous run (${runId}) reservation is missing.`,
        }
      }
      if (!allowUnreserved && run !== undefined && validateContinuousRun(run).ok && isActiveLike(run.status)) {
        return {
          ok: false,
          reason: 'run-started',
          message: `Not sent: continuous run "${run.title}" (${run.id}) became ${run.status} before this delegation could be delivered.`,
        }
      }
      return { ok: true }
    }
    if (committedReservations.has(reservationId)) {
      return {
        ok: false,
        reason: 'duplicate-reservation',
        message: `Not sent: continuous dispatch reservation (${reservationId}) was already committed.`,
      }
    }
    const botMap = inFlightReservations.get(botId)
    const inflight = botMap?.get(reservationId)
    const expectedRunId = runId ?? inflight?.runId
    const statusAllowsReserved = run?.status === 'active'
      || (run?.status === 'waiting_gate' && run.pendingGate?.kind === 'budget_exhausted')
    if (run === undefined || !validateContinuousRun(run).ok || !statusAllowsReserved) {
      return {
        ok: false,
        reason: 'stale-run-reservation',
        message: `Not sent: originating continuous run (${expectedRunId ?? 'unknown'}) is no longer active.`,
      }
    }
    if (expectedRunId === undefined || run.id !== expectedRunId || inflight === undefined || inflight.runId !== expectedRunId) {
      return {
        ok: false,
        reason: 'stale-run-reservation',
        message: `Not sent: reservation belongs to superseded continuous run (${expectedRunId ?? 'unknown'}), not active run (${run.id}).`,
      }
    }
    const open = run.openWorks ?? []
    const pending = run.pendingDispatches ?? []
    const otherReserved = new Set()
    for (const [resId, info] of botMap?.entries() ?? []) {
      if (resId === reservationId || info.runId !== run.id) continue
      if (info.exchangeId !== undefined && isExchangeCharged(run, info.exchangeId)) continue
      otherReserved.add(info.exchangeId ?? resId)
    }
    for (const item of pending) {
      if (item.reservationId === reservationId) continue
      if (item.exchangeId !== undefined && isExchangeCharged(run, item.exchangeId)) continue
      if ((item.runId === undefined || item.runId === run.id) && !open.some(w => w.exchangeId === item.exchangeId)) {
        otherReserved.add(item.exchangeId ?? item.reservationId)
      }
    }
    if ((run.totalTurns ?? 0) + otherReserved.size >= (run.maxTotalTurns ?? DEFAULT_MAX_TOTAL_TURNS)) {
      return {
        ok: false,
        reason: 'continuous-total-turn-limit',
        message: `Not sent: continuous run "${run.title}" reached maxTotalTurns (${run.maxTotalTurns}).`,
      }
    }
    return { ok: true, runId: run.id }
  }

  const findMatchedRunForExchange = (bot, args) => {
    const exchangeId = typeof args === 'string' ? args : args?.exchangeId
    if (bot === undefined || typeof exchangeId !== 'string' || exchangeId === '') return undefined
    const allRuns = [bot.continuous, ...(bot.pastContinuous ?? [])].filter(Boolean)
    const ce = rt.coordination?.getContinuousExchange?.(exchangeId)
    if (ce !== undefined && ce.state !== 'cancelled') {
      const matchedRun = allRuns.find(candidate => candidate.id === ce.runId && validateContinuousRun(candidate).ok)
      if (matchedRun !== undefined) {
        const openMatch = Array.isArray(matchedRun.openWorks)
          ? matchedRun.openWorks.find(item => item?.exchangeId === exchangeId)
          : undefined
        return {
          run: matchedRun,
          kind: ce.charged ? 'charged' : 'pending',
          item: openMatch ?? ce,
          ce,
        }
      }
      return { run: { id: ce.runId, title: ce.runId, status: 'stopped' }, kind: 'archived', item: ce, ce }
    }
    for (const candidate of allRuns) {
      if (!validateContinuousRun(candidate).ok) continue
      const pendingMatch = Array.isArray(candidate.pendingDispatches)
        ? candidate.pendingDispatches.find(item => item?.exchangeId === exchangeId)
        : undefined
      if (pendingMatch !== undefined) return { run: candidate, kind: 'pending', item: pendingMatch }
      const openMatch = Array.isArray(candidate.openWorks)
        ? candidate.openWorks.find(item => item?.exchangeId === exchangeId)
        : undefined
      if (openMatch !== undefined) return { run: candidate, kind: 'open', item: openMatch }
      const replayMatch = Array.isArray(candidate.reconciledReplayDispatches)
        ? candidate.reconciledReplayDispatches.find(item => item?.exchangeId === exchangeId)
        : undefined
      if (replayMatch !== undefined) return { run: candidate, kind: 'replay', item: replayMatch }
      const userMatch = Array.isArray(candidate.userDispatches)
        ? candidate.userDispatches.find(item => item?.exchangeId === exchangeId)
        : undefined
      if (userMatch !== undefined) return { run: candidate, kind: 'user', item: userMatch }
      if (Array.isArray(candidate.chargedExchanges) && candidate.chargedExchanges.includes(exchangeId)) {
        return { run: candidate, kind: 'charged', item: { exchangeId } }
      }
    }
    return undefined
  }

  function continuousVerifyReplay(args) {
    const runId = args?.continuousRunId
    const reservationId = args?.continuousReservationId
    const botId = args?.fromId
    const bot = typeof botId === 'string' ? rt.botOf?.(botId) : undefined
    let migratedOrReconciled = false
    if (bot !== undefined) {
      if (ensureContinuousExchangeMigration(bot)) migratedOrReconciled = true
      if (reconcileDurableContinuousExchanges(bot)) migratedOrReconciled = true
      if (migratedOrReconciled) void rt.save?.().catch(() => {})
    }
    const exchangeId = args?.exchangeId
    if (typeof exchangeId === 'string' && exchangeId !== '' && rt.coordination?.deliveryStatus?.(exchangeId) === 'held') {
      return {
        ok: false,
        hold: true,
        reason: 'legacy-ownership-unverified',
        message: 'Could not verify whether this legacy request predates or belongs to a continuous run. The delivery is held, not repeated.',
      }
    }
    const run = bot?.continuous
    if (runId === undefined && reservationId === undefined) {
      const matched = findMatchedRunForExchange(bot, args)
      if (matched === undefined) {
        const queuedAt = typeof args?.queuedAt === 'number' ? args.queuedAt
          : rt.coordination?.deliveryCreatedAt?.(exchangeId)
        if ((args?.audience === 'user' || args?.role === 'request') && isOutsideProvableRunHistory(bot, queuedAt)) {
          return {
            ok: false,
            hold: true,
            reason: 'legacy-ownership-unverified',
            message: 'Could not verify whether this untagged legacy request belongs to an expired continuous run. The delivery is held, not repeated.',
          }
        }
        return { ok: true }
      }
      if (!runAllowsReplay(bot, matched.run)) {
        return {
          ok: false,
          reason: 'stale-run-reservation',
          message: `Not sent: originating continuous run (${matched.run.id}) is no longer active.`,
        }
      }
      if (matched.kind === 'open' && matched.item?.status !== 'working') {
        return {
          ok: false,
          reason: 'stale-run-reservation',
          message: `Not sent: work (${exchangeId}) for continuous run (${matched.run.id}) is no longer active.`,
        }
      }
      if (matched.kind === 'charged' && !matched.ce?.toUser && matched.item?.status !== undefined && matched.item.status !== 'working') {
        return {
          ok: false,
          reason: 'stale-run-reservation',
          message: `Not sent: work (${exchangeId}) for continuous run (${matched.run.id}) is no longer active.`,
        }
      }
      const alreadyCharged = matched.kind === 'open' || matched.kind === 'replay' || matched.kind === 'user' || matched.kind === 'charged' || isExchangeCharged(matched.run, exchangeId)
      if (!alreadyCharged && (matched.run.totalTurns ?? 0) >= (matched.run.maxTotalTurns ?? DEFAULT_MAX_TOTAL_TURNS)) {
        return {
          ok: false,
          reason: 'continuous-total-turn-limit',
          message: `Not sent: continuous run "${matched.run.title}" reached maxTotalTurns (${matched.run.maxTotalTurns}).`,
        }
      }
      return {
        ok: true,
        runId: matched.run.id,
        matchedRunId: matched.run.id,
        ...(matched.item?.reservationId ? { reservationId: matched.item.reservationId } : {}),
        ...(matched.item?.stageId !== undefined ? { stageId: matched.item.stageId } : {}),
      }
    }
    if (!runAllowsReplay(bot, run)) {
      return {
        ok: false,
        reason: 'stale-run-reservation',
        message: `Not sent: originating continuous run (${runId ?? 'unknown'}) is no longer active.`,
      }
    }
    if (typeof runId !== 'string' || runId === '' || run.id !== runId) {
      return {
        ok: false,
        reason: 'stale-run-reservation',
        message: `Not sent: queued delivery belongs to superseded continuous run (${runId ?? 'unknown'}), not active run (${run.id}).`,
      }
    }
    if (typeof reservationId !== 'string' || reservationId === '') {
      return {
        ok: false,
        reason: 'stale-run-reservation',
        message: `Not sent: originating continuous run (${runId}) reservation is missing.`,
      }
    }
    const ce = typeof exchangeId === 'string' && exchangeId !== '' ? rt.coordination?.getContinuousExchange?.(exchangeId) : undefined
    const hasDurableExchange = ce !== undefined && ce.runId === run.id && ce.state !== 'cancelled'
      && (ce.reservationId === undefined || ce.reservationId === reservationId)
    const inflight = inFlightReservations.get(botId)?.get(reservationId)
    const hasInFlight = inflight !== undefined && inflight.runId === run.id
    const hasPending = Array.isArray(run.pendingDispatches) && run.pendingDispatches.some(item =>
      item?.reservationId === reservationId && (item.runId === undefined || item.runId === run.id),
    )
    const hasWorkingOpenWork = Array.isArray(run.openWorks) && run.openWorks.some(item =>
      item?.status === 'working'
      && ((item.reservationId !== undefined && item.reservationId === reservationId)
        || (exchangeId !== undefined && item.exchangeId === exchangeId && (item.reservationId === undefined || item.reservationId === reservationId))),
    )
    const hasPersistedReplay = Array.isArray(run.reconciledReplayDispatches) && run.reconciledReplayDispatches.some(item =>
      item?.reservationId === reservationId
      && (exchangeId === undefined || item.exchangeId === exchangeId),
    )
    const hasRetainedUserDispatch = Array.isArray(run.userDispatches) && run.userDispatches.some(item =>
      (item?.reservationId !== undefined && item.reservationId === reservationId && (exchangeId === undefined || item.exchangeId === exchangeId))
      || (exchangeId !== undefined && item?.exchangeId === exchangeId),
    )
    if (!hasDurableExchange && !hasInFlight && !hasPending && !hasWorkingOpenWork && !hasPersistedReplay && !hasRetainedUserDispatch) {
      return {
        ok: false,
        reason: 'stale-run-reservation',
        message: `Not sent: reservation (${reservationId}) for continuous run (${run.id}) is no longer valid.`,
      }
    }
    const alreadyCharged = ce?.charged === true || hasWorkingOpenWork || hasPersistedReplay || hasRetainedUserDispatch || isExchangeCharged(run, exchangeId)
    if (!alreadyCharged && (run.totalTurns ?? 0) >= (run.maxTotalTurns ?? DEFAULT_MAX_TOTAL_TURNS)) {
      return {
        ok: false,
        reason: 'continuous-total-turn-limit',
        message: `Not sent: continuous run "${run.title}" reached maxTotalTurns (${run.maxTotalTurns}).`,
      }
    }
    return { ok: true, runId: run.id, matchedRunId: run.id }
  }

  async function continuousBindDispatch(botId, { reservationId, runId, exchangeId, ref, toBotId, requestId, toUser = false, allowUnreserved = false } = {}) {
    const preCheck = continuousVerifyDispatch(botId, { reservationId, runId, allowUnreserved })
    if (!preCheck.ok) return preCheck
    if (typeof reservationId !== 'string' || reservationId === '') {
      return { ok: true, skipped: true }
    }
    if (typeof botId !== 'string' || typeof exchangeId !== 'string' || exchangeId === '') {
      return { ok: false, reason: 'invalid-dispatch-binding', message: 'Not sent: invalid continuous dispatch binding.' }
    }
    const bot = rt.botOf?.(botId)
    const run = bot.continuous
    const expectedRunId = preCheck.runId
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
        runId: expectedRunId,
        exchangeId,
        ...(ref !== undefined ? { ref } : {}),
        stageId,
        ...(toBotId !== undefined ? { toBotId } : {}),
        ...(requestId !== undefined ? { requestId } : {}),
        ...(toUser ? { toUser: true } : {}),
        at: now(),
      })
    }
    persistExchangeRow(botId, expectedRunId, exchangeId, {
      stageId,
      reservationId,
      toBotId,
      toUser: toUser === true,
      workRef: ref,
      requestId,
      state: 'reserved',
      charged: false,
      stateSaved: false,
    })
    await rt.save?.({ required: true }).catch(() => rt.save?.().catch(() => {}))
    const postCheck = continuousVerifyDispatch(botId, { reservationId, runId: expectedRunId })
    if (!postCheck.ok) {
      rt.coordination?.markContinuousExchangeCancelled?.(exchangeId)
      if (Array.isArray(run.pendingDispatches)) {
        const cleaned = run.pendingDispatches.filter(item => item?.reservationId !== reservationId)
        if (cleaned.length > 0) run.pendingDispatches = cleaned
        else delete run.pendingDispatches
        await rt.save?.().catch(() => {})
      }
      return postCheck
    }
    return { ok: true, runId: expectedRunId }
  }

  async function continuousBeforeDispatch(botId, { toBotId, workRef, requestId, reservationId, toUser = false } = {}) {
    const bot = rt.botOf?.(botId)
    if (bot !== undefined) {
      let preMigrated = false
      if (ensureContinuousExchangeMigration(bot, { markDone: true })) preMigrated = true
      if (reconcileDurableContinuousExchanges(bot)) preMigrated = true
      if (preMigrated) void rt.save?.().catch(() => {})
    }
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
    const activeInflight = [...(botMap?.entries() ?? [])].filter(([, info]) => info.runId === run.id)
    if ((!toUser && workRef !== undefined && open.some(item => item.ref === workRef && item.status === 'working'))
      || (requestId !== undefined && ((!toUser && open.some(item => item.requestId === requestId && item.status === 'working'))
        || activeInflight.some(([, item]) => item.requestId === requestId)
        || pending.some(item => item.requestId === requestId)))) {
      return {
        ok: false,
        reason: 'duplicate-open-work',
        message: `Not sent: work ${workRef ?? requestId} is already open and working in continuous run "${run.title}".`,
      }
    }
    const token = reservationId ?? randomUUID()
    const alreadyReserved = (botMap?.get(token)?.runId === run.id) || pending.some(item => item.reservationId === token && (item.runId === undefined || item.runId === run.id))
    const reservedKeys = new Set()
    for (const [resId, info] of activeInflight) {
      if (info.exchangeId !== undefined && isExchangeCharged(run, info.exchangeId)) continue
      reservedKeys.add(info.exchangeId ?? resId)
    }
    for (const item of pending) {
      if (item.exchangeId !== undefined && isExchangeCharged(run, item.exchangeId)) continue
      if ((item.runId === undefined || item.runId === run.id) && !open.some(w => w.exchangeId === item.exchangeId)) reservedKeys.add(item.exchangeId)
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
      map.set(token, { at: now(), runId: run.id, stageId, ...(requestId !== undefined ? { requestId } : {}), ...(toBotId !== undefined ? { toBotId } : {}) })
    }
    return { ok: true, reservationId: token, runId: run.id, stageId, taskContext: run.taskContext, toBotId }
  }

  function continuousNoteDispatch(botId, { reservationId, runId, exchangeId, ref, toBotId, requestId, routing, toUser = false, stageId: explicitStageId } = {}) {
    const inflightEntry = typeof reservationId === 'string' ? inFlightReservations.get(botId)?.get(reservationId) : undefined
    const bot = rt.botOf?.(botId)
    const allRuns = [bot?.continuous, ...(bot?.pastContinuous ?? [])].filter(Boolean)
    const findPending = (run) => {
      if (!Array.isArray(run?.pendingDispatches)) return undefined
      if (typeof reservationId === 'string' && reservationId !== '') {
        const byRes = run.pendingDispatches.find(item => item.reservationId === reservationId)
        if (byRes !== undefined) return byRes
      }
      if (exchangeId !== undefined) {
        return run.pendingDispatches.find(item =>
          item.exchangeId === exchangeId
          && (typeof reservationId !== 'string' || reservationId === '' || item.reservationId === undefined || item.reservationId === reservationId),
        )
      }
      return undefined
    }
    const expectedIdHint = runId ?? inflightEntry?.runId
    const hintRun = expectedIdHint !== undefined ? allRuns.find(item => item?.id === expectedIdHint) : bot?.continuous
    const pendingEntry = findPending(hintRun) ?? allRuns.map(findPending).find(Boolean)
    const expectedRunId = expectedIdHint ?? pendingEntry?.runId
    const targetRun = expectedRunId !== undefined
      ? allRuns.find(item => item?.id === expectedRunId)
      : bot?.continuous
    const capturedStageId = explicitStageId !== undefined
      ? explicitStageId
      : (inflightEntry?.stageId !== undefined ? inflightEntry.stageId : pendingEntry?.stageId)
    const { removedInFlight: hadInFlight, removedPersisted: hadPersisted } = (typeof reservationId === 'string' || (pendingEntry !== undefined && typeof exchangeId === 'string'))
      ? removeDispatchReservation(botId, reservationId, expectedRunId, exchangeId)
      : { removedInFlight: false, removedPersisted: false }
    const hadReservation = hadInFlight || hadPersisted
    if (Array.isArray(targetRun?.pendingDispatches) && exchangeId !== undefined) {
      const next = targetRun.pendingDispatches.filter(item => !(item.exchangeId === exchangeId && (typeof reservationId !== 'string' || reservationId === '' || item.reservationId === undefined || item.reservationId === reservationId)))
      if (next.length !== targetRun.pendingDispatches.length) {
        if (next.length > 0) targetRun.pendingDispatches = next
        else delete targetRun.pendingDispatches
      }
    }
    if (typeof reservationId === 'string' && committedReservations.has(reservationId)) return false
    if (targetRun === undefined || !validateContinuousRun(targetRun).ok) return false
    if (expectedRunId !== undefined && targetRun.id !== expectedRunId) return false
    if (isExchangeCharged(targetRun, exchangeId)) {
      if (addChargedExchangeId(targetRun, exchangeId)) {
        chargedAtRevision.set(`${targetRun.id}\0${exchangeId}`, rt.state?.revision ?? 0)
      }
      removeReconciledReplay(botId, reservationId, expectedRunId, exchangeId)
      if (toUser && isActiveLike(targetRun.status) && typeof exchangeId === 'string' && exchangeId !== '' && rt.coordination?.deliveryStatus?.(exchangeId) !== 'consumed') {
        recordUserDispatch(targetRun, { reservationId, exchangeId })
      }
      void rt.save?.().catch(() => {})
      return false
    }
    if (typeof reservationId === 'string' && !hadReservation && pendingEntry === undefined) {
      if (removeReconciledReplay(botId, reservationId, expectedRunId, exchangeId)) {
        void rt.save?.().catch(() => {})
      }
      return false
    }
    removeReconciledReplay(botId, reservationId, expectedRunId, exchangeId)
    const originatingReserved = hadReservation || pendingEntry !== undefined
    if (targetRun.status !== 'active' && !(originatingReserved && (isActiveLike(targetRun.status) || targetRun.status === 'stopped' || targetRun.status === 'complete'))) {
      return false
    }
    targetRun.openWorks ??= []
    const workRef = ref ?? exchangeId
    if (toUser && Array.isArray(targetRun.userDispatches) && targetRun.userDispatches.some(item =>
      (exchangeId !== undefined && item.exchangeId === exchangeId)
      || (typeof reservationId === 'string' && reservationId !== '' && item.reservationId === reservationId),
    )) {
      return false
    }
    if (!toUser && ((exchangeId !== undefined && targetRun.openWorks.some(item => item.exchangeId === exchangeId))
      || (workRef !== undefined && targetRun.openWorks.some(item => item.exchangeId === undefined && sameWorkRef(item.ref, workRef))))) {
      return false
    }
    if (typeof reservationId === 'string') {
      committedReservations.add(reservationId)
      if (committedReservations.size > 500) committedReservations.delete(committedReservations.values().next().value)
    }
    const ts = now()
    if (!toUser && routing?.task !== undefined && routing.task === targetRun.taskContext?.task) {
      targetRun.taskContext = routing
    }
    targetRun.totalTurns = (targetRun.totalTurns ?? 0) + 1
    if (isActiveLike(targetRun.status)) {
      targetRun.lastProgressAt = ts
      targetRun.recoveryAttempts = 0
    }
    const stage = capturedStageId !== undefined
      ? (capturedStageId === null ? undefined : targetRun.stages.find(item => item.id === capturedStageId))
      : targetRun.stages[targetRun.current]
    const stageId = stage?.id ?? (capturedStageId !== undefined ? capturedStageId : null)
    const dStatus = typeof exchangeId === 'string' && exchangeId !== '' ? rt.coordination?.deliveryStatus?.(exchangeId) : undefined
    recordChargedExchange(bot, targetRun, exchangeId, {
      stageId,
      reservationId,
      toBotId,
      toUser: toUser === true,
      workRef,
      requestId,
      state: dStatus === 'consumed' ? 'consumed' : 'enqueued',
      stateSaved: false,
    })
    if (toUser) {
      targetRun.userDispatchesTracked = true
      targetRun.exchangeMigrationDone = true
      if (isActiveLike(targetRun.status) && typeof exchangeId === 'string' && exchangeId !== '' && dStatus !== 'consumed') {
        recordUserDispatch(targetRun, { reservationId, exchangeId })
      }
    } else {
      targetRun.openWorks.push({
        ref: workRef,
        ...(exchangeId !== undefined ? { exchangeId } : {}),
        ...(typeof reservationId === 'string' && reservationId !== '' ? { reservationId } : {}),
        toBotId,
        stageId,
        ...(requestId !== undefined ? { requestId } : {}),
        status: 'working',
        updatedAt: ts,
      })
      if (stage !== undefined && workRef !== undefined) {
        stage.workRefs ??= []
        if (!stage.workRefs.some(existing => sameWorkRef(existing, workRef))) stage.workRefs.push(workRef)
      }
    }
    touchContinuous(targetRun, {
      kind: 'dispatch',
      stageId,
      toBotId,
      ...(toUser ? { toUser: true } : { ref: workRef }),
      totalTurns: targetRun.totalTurns,
    }, ts)
    void rt.save?.().catch(() => {})
    return true
  }

  function continuousWorkDropped(botId, { exchangeId, ref, toBotId } = {}) {
    const bot = rt.botOf?.(botId)
    const run = bot?.continuous
    if (run === undefined || !validateContinuousRun(run).ok) return false
    const work = findTrackedOpenWork(run.openWorks, { exchangeId, workRef: ref, toBotId, status: 'working' })
    if (work === undefined) return false
    const ts = now()
    work.status = 'interrupted'
    work.updatedAt = ts
    const stage = stageOfWork(run, work)
    touchContinuous(run, { kind: 'work_interrupted', stageId: stage?.id ?? null, ref: work.ref }, ts)
    void rt.save?.().catch(() => {})
    return true
  }

  function bindContinuousGateQuestion(botId, { gateId: targetGateId, callId, questionId } = {}) {
    const bot = rt.botOf?.(botId)
    const run = bot?.continuous
    if (run === undefined || !validateContinuousRun(run).ok || run.status !== 'waiting_gate') return false
    if (run.pendingGate?.id === undefined || run.pendingGate.id !== targetGateId) return false
    if (typeof callId === 'string' && callId !== '') run.pendingGate.questionCallId = callId
    if (typeof questionId === 'string' && questionId !== '') run.pendingGate.questionId = questionId
    void rt.save?.().catch(() => {})
    return true
  }

  function continuousUserMessage(botId, input) {
    const bot = rt.botOf?.(botId)
    const run = bot?.continuous
    if (run === undefined || !validateContinuousRun(run).ok || run.status !== 'waiting_gate') return false
    const gate = run.pendingGate
    if (gate?.id === undefined) return false
    const { text = '', sourceKind = 'user', callId, continuousGateId } = typeof input === 'string' ? { text: input } : (input ?? {})
    const clearApproval = () => {
      if (run.gateApproval !== undefined) {
        delete run.gateApproval
        void rt.save?.().catch(() => {})
      }
    }
    if (sourceKind === REPLY_KIND) {
      let parsed
      try { parsed = JSON.parse(String(text ?? '')) } catch { return false }
      if (parsed?.kind !== 'answer_to_pending_question') return false
      const replyGateId = continuousGateId ?? parsed.continuousGateId ?? parsed.questions?.[0]?.continuousGateId
      const replyCallId = callId ?? parsed.callId
      const replyQuestionId = parsed.questions?.[0]?.id ?? parsed.answers?.[0]?.id
      const boundByGateId = typeof replyGateId === 'string' && replyGateId === gate.id
      const boundByCallId = (typeof gate.questionCallId === 'string' && gate.questionCallId !== '' && replyCallId === gate.questionCallId)
        || (typeof gate.questionId === 'string' && gate.questionId !== '' && (replyQuestionId === gate.questionId || replyCallId === gate.questionId))
      const supersededCard = (typeof gate.questionId === 'string' && gate.questionId !== '' && typeof replyQuestionId === 'string' && replyQuestionId !== '' && replyQuestionId !== gate.questionId)
        || (typeof gate.questionCallId === 'string' && gate.questionCallId !== '' && typeof replyCallId === 'string' && replyCallId !== '' && replyCallId !== gate.questionCallId && replyCallId !== gate.questionId)
      if ((!boundByGateId && !boundByCallId) || supersededCard) return false
      const answerText = extractQuestionReplyAnswerText(parsed)
      if (!isExplicitGateApprovalText(answerText, gate)) {
        clearApproval()
        return false
      }
      run.gateApproval = {
        gateId: gate.id,
        at: now(),
        source: REPLY_KIND,
        ...(typeof replyCallId === 'string' && replyCallId !== '' ? { callId: replyCallId } : {}),
      }
      void rt.save?.().catch(() => {})
      return true
    }
    const chatSid = rt.chatOf?.(botId)
    const openQuestion = chatSid !== undefined ? rt.state?.questions?.[chatSid] : undefined
    if (openQuestion !== undefined && openQuestion.continuousGateId !== gate.id) {
      const normalized = String(text ?? '')
      const kindTerms = gateKindTerms(gate.kind)
      const namesGate = normalized.includes(gate.id)
        || kindTerms.enTargets.some(term => new RegExp(`\\b${term}\\b`, 'i').test(normalized))
        || kindTerms.zhActions.some(term => normalized.includes(term))
        || /\bgate\b/i.test(normalized)
        || /(?:闸门|卡点)/.test(normalized)
      if (!namesGate) {
        clearApproval()
        return false
      }
    }
    if (!isExplicitGateApprovalText(text, gate)) {
      clearApproval()
      return false
    }
    run.gateApproval = { gateId: gate.id, at: now(), source: 'user' }
    void rt.save?.().catch(() => {})
    return true
  }

  async function approveContinuousGateByUser(botId, { gateId: targetGateId, approved = true, note = '' } = {}) {
    const bot = rt.botOf?.(botId)
    if (bot === undefined) return { error: 'Unknown Bot.' }
    const res = approveContinuousGate(bot, { note, gateId: targetGateId, approved: approved === true }, now())
    if (res.rejected === true) {
      await rt.save?.().catch(() => {})
      rt.inboxChanged?.()
      return res
    }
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
      const byRef = unreadQueue.filter(args => args?.role === 'reply' && sameWorkRef(args.workRef, work.ref) && (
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

  const findLiveWorkForTracked = (botId, liveWorks, work) => {
    if (work.exchangeId !== undefined && Object.hasOwn(liveWorks, work.exchangeId)) {
      return { id: work.exchangeId, work: liveWorks[work.exchangeId] }
    }
    if (work.exchangeId === undefined && work.ref !== undefined) {
      const resolved = rt.resolveWork?.(work.ref)
      if (resolved?.id !== undefined && resolved.work !== undefined
        && (resolved.work.from === undefined || resolved.work.from === botId)
        && (work.toBotId === undefined || resolved.work.to === undefined || resolved.work.to === work.toBotId)) {
        return resolved
      }
      const targetRef = normalizeWorkRef(work.ref)
      if (targetRef !== undefined) {
        for (const [id, liveWork] of Object.entries(liveWorks)) {
          if (liveWork?.from !== undefined && liveWork.from !== botId) continue
          if (work.toBotId !== undefined && liveWork?.to !== undefined && liveWork.to !== work.toBotId) continue
          if (id === work.ref || normalizeWorkRef(liveWork?.ref) === targetRef) {
            return { id, work: liveWork }
          }
        }
      }
    }
    return undefined
  }

  const reconcileTrackedWorks = (botId, run) => {
    const chatSid = rt.chatOf?.(botId)
    const liveWorks = rt.state?.works ?? {}
    const unreadQueue = chatSid !== undefined ? (rt.unreadOf?.(chatSid) ?? []) : []
    let stateChanged = false

    // Correlate every tracked 'working' work (with or without exchangeId) against live
    // works, unread replies, and closed works so stale or ref-only entries never freeze
    // stall recovery forever.
    for (const work of run.openWorks ?? []) {
      if (work.status !== 'working') continue
      const liveMatch = findLiveWorkForTracked(botId, liveWorks, work)
      if (liveMatch !== undefined) {
        if (work.exchangeId === undefined && typeof liveMatch.id === 'string' && liveMatch.id !== '') {
          work.exchangeId = liveMatch.id
          stateChanged = true
        }
        continue
      }
      if (findQueuedReplyForWork(unreadQueue, work) !== undefined) {
        work.status = 'closed_unread'
        work.updatedAt = now()
        stateChanged = true
        continue
      }
      if (work.exchangeId !== undefined && (rt.isDispatchingWork?.(work.exchangeId) === true || rt.coordination?.hasDelivery?.(work.exchangeId) === true)) continue
      const lookupKey = work.exchangeId ?? work.ref
      const rawClosed = (lookupKey !== undefined ? rt.closedWorkOf?.(lookupKey) : undefined)
        ?? (work.exchangeId === undefined && work.ref !== undefined ? rt.closedWorkOf?.(normalizeWorkRef(work.ref)) : undefined)
      const closed = rawClosed !== undefined
        && (rawClosed.from === undefined || rawClosed.from === botId)
        && (work.toBotId === undefined || rawClosed.to === undefined || rawClosed.to === work.toBotId)
        ? rawClosed
        : undefined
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
    return stateChanged
  }

  async function flushClosedUnread(botId, run) {
    const stateChanged = reconcileTrackedWorks(botId, run)

    // Direct host-level recovery for wedged closed_unread child returns (0 LLM nudges).
    const wedged = (run.openWorks ?? []).filter(work => work.status === 'closed_unread')
    if (wedged.length > 0) {
      const ts = now()
      const refs = []
      let anyPendingInInbox = false
      try {
        for (const work of wedged) {
          if (rt.botOf?.(botId)?.continuous !== run || run.status !== 'active') break
          const lockKey = work.exchangeId ?? normalizeWorkRef(work.ref) ?? work.ref ?? `${botId}:${work.toBotId ?? ''}`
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

  async function reconcileTick(botId, timerIdentity) {
    const bot = rt.botOf?.(botId)
    const run = bot?.continuous
    const activeTimer = timers.get(botId)
    if (!validateContinuousRun(run).ok || run.status !== 'active') {
      if (timerIdentity !== undefined) stopTimer(botId, timerIdentity)
      else stopTimer(botId)
      return { action: 'noop', reason: 'not-active' }
    }
    if (timerIdentity?.runId !== undefined && run.id !== timerIdentity.runId) {
      stopTimer(botId, timerIdentity)
      return { action: 'noop', reason: 'not-active' }
    }
    const expectedRunId = run.id
    const expectedToken = timerIdentity?.token ?? (activeTimer?.runId === expectedRunId ? activeTimer.token : undefined)
    const retireOwnTimer = () => stopTimer(botId, expectedToken !== undefined ? { runId: expectedRunId, token: expectedToken } : expectedRunId)
    if (reconcilePendingDispatches(bot)) {
      await rt.save?.().catch(() => {})
      const afterPending = rt.botOf?.(botId)?.continuous
      if (!validateContinuousRun(afterPending).ok || afterPending.id !== expectedRunId || afterPending.status !== 'active') {
        retireOwnTimer()
        return { action: 'noop', reason: 'not-active' }
      }
    }

    // 1. Correlate closed child works and flush wedged closed_unread returns directly.
    const flushed = await flushClosedUnread(botId, run)
    if (flushed !== undefined) return flushed
    const afterFlush = rt.botOf?.(botId)?.continuous
    if (!validateContinuousRun(afterFlush).ok || afterFlush.id !== expectedRunId || afterFlush.status !== 'active') {
      retireOwnTimer()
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
      retireOwnTimer()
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
      retireOwnTimer()
      return { action: 'noop', reason: 'not-active' }
    }
    await deliverNudge(botId, latest, latest.recoveryAttempts, stage)
    return { action: 'nudged', attempt: latest.recoveryAttempts }
  }

  function continuousLookupSubagent(botId, { childId, subagentRunId } = {}) {
    const bot = rt.botOf?.(botId)
    const list = Array.isArray(bot?.continuousSubagents) ? bot.continuousSubagents : []
    if (list.length === 0) return undefined
    const hasRunId = typeof subagentRunId === 'string' && subagentRunId !== ''
    const hasChildId = typeof childId === 'string' && childId !== ''
    if (hasRunId) {
      const byRun = list.findLast(item =>
        isPlainObject(item)
        && item.subagentRunId === subagentRunId
        && (!hasChildId || item.childId === childId),
      )
      if (byRun !== undefined) return byRun
      if (hasChildId) {
        const unbound = list.findLast(item =>
          isPlainObject(item)
          && item.childId === childId
          && item.subagentRunId === undefined,
        )
        if (unbound !== undefined) return unbound
      }
      return undefined
    }
    if (hasChildId) {
      return list.findLast(item => isPlainObject(item) && item.childId === childId)
    }
    return undefined
  }

  function continuousIsSubagentReused(botId, childId) {
    if (typeof childId !== 'string' || childId === '') return false
    const bot = rt.botOf?.(botId)
    const list = Array.isArray(bot?.continuousSubagents) ? bot.continuousSubagents : []
    let count = 0
    for (const item of list) {
      if (isPlainObject(item) && item.childId === childId) {
        count += 1
        if (count > 1) return true
      }
    }
    return false
  }

  function continuousRegisterSubagent(botId, { childId, subagentRunId, adopted = false } = {}) {
    const bot = rt.botOf?.(botId)
    if (bot === undefined || typeof childId !== 'string' || childId === '') return undefined
    const list = Array.isArray(bot.continuousSubagents) ? bot.continuousSubagents : (bot.continuousSubagents = [])
    const runKey = typeof subagentRunId === 'string' && subagentRunId !== '' ? subagentRunId : undefined
    if (adopted) {
      const existing = continuousLookupSubagent(botId, { childId, subagentRunId: runKey })
      if (existing !== undefined && (runKey !== undefined || existing.ended !== true)) {
        if (runKey !== undefined && existing.subagentRunId === undefined) {
          existing.subagentRunId = runKey
          void rt.save?.().catch(() => {})
        }
        return existing
      }
      // Fail closed on adopted subagents whose originating start was never persisted:
      // never attribute them to whichever continuous run happens to be active after reload.
      const record = {
        childId,
        ...(runKey !== undefined ? { subagentRunId: runKey } : {}),
        runId: null,
        stageId: null,
        settlementId: runKey !== undefined ? `subagent-adopted:${childId}:${runKey}` : `subagent-adopted:${childId}:${randomUUID()}`,
        failed: false,
        at: now(),
      }
      bot.continuousSubagents = [...list, record].slice(-SUBAGENT_OWNERS_MAX)
      void rt.save?.().catch(() => {})
      return record
    }
    if (runKey !== undefined) {
      const sameRun = list.findLast(item => isPlainObject(item) && item.childId === childId && item.subagentRunId === runKey)
      if (sameRun !== undefined) return sameRun
    }
    const captured = captureContinuousToolContext(bot)
    const record = {
      childId,
      ...(runKey !== undefined ? { subagentRunId: runKey } : {}),
      runId: captured.runId ?? null,
      stageId: captured.stageId ?? null,
      settlementId: runKey !== undefined ? `subagent:${childId}:${runKey}` : `subagent:${childId}:${randomUUID()}`,
      failed: false,
      at: now(),
    }
    bot.continuousSubagents = [...list, record].slice(-SUBAGENT_OWNERS_MAX)
    void rt.save?.().catch(() => {})
    return record
  }

  function continuousMarkSubagentEnded(botId, { childId, subagentRunId } = {}) {
    const record = continuousLookupSubagent(botId, { childId, subagentRunId })
    if (record === undefined) return false
    if (record.ended !== true) {
      record.ended = true
      void rt.save?.().catch(() => {})
    }
    return true
  }

  // With a `settlementId` (a retried notice carries the owner it was deferred with) only
  // that owner's record is marked: a replacement on the same child id is never matched by
  // its bare child id (W118-01).
  // `durable`: the returned promise settles true only once the state save holds the mark (a
  // retried notice is recorded only after that, W127-03).
  function continuousMarkSubagentFailed(botId, { childId, subagentRunId, runId, settlementId, durable = false } = {}) {
    let record
    if (typeof settlementId === 'string' && settlementId !== '') {
      const list = rt.botOf?.(botId)?.continuousSubagents
      record = Array.isArray(list)
        ? list.findLast(item => isPlainObject(item) && item.settlementId === settlementId && (runId === undefined || item.runId === runId))
        : undefined
    } else {
      record = continuousLookupSubagent(botId, { childId, subagentRunId })
    }
    if (record === undefined) return false
    if (durable) {
      record.failed = true
      return Promise.resolve(rt.save?.({ required: true })).then(() => true, () => false)
    }
    if (record.failed !== true) {
      record.failed = true
      void rt.save?.().catch(() => {})
    }
    return true
  }

  async function continuousSettled(botId, { worked = false, subagent = false, runId, stageId, settlementId } = {}) {
    const bot = rt.botOf?.(botId)
    const run = bot?.continuous
    if (!validateContinuousRun(run).ok || run.status !== 'active') return { action: 'noop', reason: 'not-active' }
    if (reconcilePendingDispatches(bot)) {
      await rt.save?.().catch(() => {})
    }
    const activeRun = rt.botOf?.(botId)?.continuous
    if (activeRun !== run || !validateContinuousRun(activeRun).ok || activeRun.status !== 'active') {
      return { action: 'noop', reason: 'not-active' }
    }
    const hasSettlementId = typeof settlementId === 'string' && settlementId !== ''
    const alreadyApplied = hasSettlementId && Array.isArray(activeRun.appliedSettlements) && activeRun.appliedSettlements.includes(settlementId)
    const activeStageId = activeRun.stages[activeRun.current]?.id ?? null
    const runMatches = runId !== undefined ? runId === activeRun.id : !subagent
    const stageMatches = stageId !== undefined ? stageId === activeStageId : !subagent
    if (!alreadyApplied && runMatches && stageMatches && (worked === true || subagent === true)) {
      if (hasSettlementId) {
        activeRun.appliedSettlements = [...(activeRun.appliedSettlements ?? []), settlementId].slice(-SETTLEMENTS_MAX)
      }
      if (worked === true) {
        activeRun.lastProgressAt = now()
        activeRun.recoveryAttempts = 0
      }
      await rt.save?.().catch(() => {})
    }
    const flushed = await flushClosedUnread(botId, activeRun)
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
            nextText = `Waiting on gate (${result.gate.kind}) [${result.gate.id}]. Ask the user for approval (pass gate_id: "${result.gate.id}" if using ask_user); do not delegate new work until approve_gate.`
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
    continuousVerifyDispatch,
    continuousVerifyReplay,
    continuousBindDispatch,
    continuousMarkDispatchEnqueued,
    continuousRetireReplay,
    continuousReleaseDispatch,
    continuousNoteDispatch,
    continuousCaptureToolContext,
    continuousTouchProgress,
    continuousNoteToolProgress,
    continuousWorkCompleted,
    continuousWorkDelivered,
    continuousWorkDropped,
    bindContinuousGateQuestion,
    continuousUserMessage,
    approveContinuousGate: approveContinuousGateByUser,
    continuousIsSubagentReused,
    continuousRegisterSubagent,
    continuousLookupSubagent,
    continuousMarkSubagentEnded,
    continuousMarkSubagentFailed,
    continuousSettled,
    continuousReconcileTick: reconcileTick,
    continuousStewardSnapshot: botId => stewardSnapshot(rt.botOf?.(botId)),
    continuousStartTimer: startTimer,
    continuousStopTimer: stopTimer,
    continuousActiveTimerCount: () => timers.size,
    continuousDispose: disposeTimers,
  })
}
