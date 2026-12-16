// "Responding to Bots": whether a message from one Bot may start another Bot's model turn.
//
// Every Bot and every group has a response policy for Bot-originated messages:
//   off       bot messages never start new work here
//   selected  only the Bots in `allow` (stable Bot IDs, never names) may
//   all       any Bot may, still under the loop safeguards below
// Group delivery is separate and optional:
//   mention   allowed (an @ only from an allowed Bot) or anyone (an @ from any member)
//   unnamed   ignore, selected (a listed Bot with no @), or allowed (any allowed Bot with no @)
// Missing fields mean mention=allowed and unnamed=ignore, which is the previous rule.
// No policy at all is the legacy behavior, which allows everything the existing
// guards allow, so a team saved before this setting behaves as it did until the user
// picks one. A group-triggered response needs both the recipient's policy and the
// group's policy to allow the sender. Where the two cards disagree, the stricter
// mention or unnamed rule wins. Off is never overruled by an @.
//
// Returning a result and starting a model turn to process it are separate operations.
// User messages always pass. An automatic continuation counts against the task budget.
//
// Nothing here reads message text to guess at authority. A trigger is allowed because of
// who sent it, whom it names and, for review fixes, the structured finding it carries.

import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

export const RESPONSE_MODES = ['off', 'selected', 'all']
// Group delivery, independent of who is allowed. Missing fields keep today's behavior:
// an @ is required, and it only works from a Bot the who-rule already allows.
export const MENTION_VALUES = ['allowed', 'anyone']
export const UNNAMED_VALUES = ['ignore', 'selected', 'allowed']
// Automatic fix attempts per structured finding (PR, commit SHA, finding ID).
export const FINDING_ATTEMPT_LIMIT = 2

const LOG_MAX = 200
const LOGGED_MAX = 2000
export const BOT_HOP_LIMIT = 6
export const BOT_TURN_LIMIT = 15
export const BOT_HOP_LIMIT_MAX = 16
const HOPS_PER_NEW_FINDING = 2
const MAX_FINDINGS = 1 + (BOT_HOP_LIMIT_MAX - BOT_HOP_LIMIT) / HOPS_PER_NEW_FINDING
// The first finding identifies the problem, not progress away from it. Keep the
// existing structured hop headroom; the task-wide turn ceiling stays fixed.
const headroomFor = findings => HOPS_PER_NEW_FINDING * Math.max(0, Math.min(MAX_FINDINGS, findings.length) - 1)
const WARN_EVERY_MS = 60_000

// Bounded retention for the saved admission tables. Pending admissions (true or
// 'dispatched') are never dropped: a restart must still be able to finish work that was
// already authorized. A 'taken' event has served its purpose inside one turn, and a
// routing whose event is gone is refused by permitted(), so dropping the oldest terminal
// events cannot admit the same work again. Task budgets are kept across a wider window
// than events, and a task is touched on every admission, so a task whose event survives
// survives with its count. Findings are old commits and problem IDs; the newest window
// keeps the attempts that could still plausibly be retried.
export const BOT_ROUTING_KEEP = { events: 1000, tasks: 4000, findings: 2000 }

export function compactRouting(state, keep = BOT_ROUTING_KEEP) {
  const routing = state?.botRouting
  if (routing === null || typeof routing !== 'object' || Array.isArray(routing)) return 0
  const table = name => {
    const value = routing[name]
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value
    routing[name] = {}
    return routing[name]
  }
  const events = table('events')
  const tasks = table('tasks')
  const findings = table('findings')
  let removed = 0
  const taken = Object.keys(events).filter(key => events[key] === 'taken')
  for (const key of taken.slice(0, Math.max(0, taken.length - keep.events))) {
    delete events[key]
    removed += 1
  }
  const taskKeys = Object.keys(tasks)
  for (const key of taskKeys.slice(0, Math.max(0, taskKeys.length - keep.tasks))) {
    delete tasks[key]
    removed += 1
  }
  const findingKeys = Object.keys(findings)
  for (const key of findingKeys.slice(0, Math.max(0, findingKeys.length - keep.findings))) {
    delete findings[key]
    removed += 1
  }
  return removed
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

// A policy as the user saved it, or undefined for the legacy default. `live` is the set
// of Bot IDs that exist; `selfId` is left out of a Bot's own list. Strict is for what the
// user sends (a bad value is an error); the loader is lenient and drops what it cannot
// read, so one corrupt entry never blocks the team.
export function cleanResponsePolicy(value, live, { selfId, strict = false } = {}) {
  if (value === undefined || value === null || value === '') return undefined
  const fail = (message) => {
    if (strict) throw new Error(message)
    return undefined
  }
  if (!isObject(value)) return fail('A response policy is an object with a mode')
  if (!RESPONSE_MODES.includes(value.mode)) return fail(`Response mode must be one of ${RESPONSE_MODES.join(', ')}`)
  if (value.allow !== undefined && !Array.isArray(value.allow)) return fail('The allowed Bots are a list of Bot IDs')
  const mention = optionalEnum(value.mention, 'mention', MENTION_VALUES, fail)
  const unnamed = optionalEnum(value.unnamed, 'unnamed', UNNAMED_VALUES, fail)
  const ids = []
  for (const id of value.allow ?? []) {
    if (typeof id !== 'string') { fail('The allowed Bots are a list of Bot IDs'); continue }
    if (id === selfId || ids.includes(id)) continue
    if (live !== undefined && !live.has(id)) { fail(`Unknown Bot ${id} in the allowed list`); continue }
    ids.push(id)
  }
  const extra = {
    ...(mention === undefined ? {} : { mention }),
    ...(unnamed === undefined ? {} : { unnamed }),
  }
  return value.mode === 'selected' ? { mode: 'selected', allow: ids, ...extra } : { mode: value.mode, ...(ids.length > 0 ? { allow: ids } : {}), ...extra }
}

const optionalEnum = (value, field, options, fail) => {
  if (value === undefined) return undefined
  if (!options.includes(value)) {
    fail(`${field} must be one of ${options.join(', ')}`)
    return undefined
  }
  return value
}

export const mentionOf = policy => (policy == null ? undefined : policy.mention === 'anyone' ? 'anyone' : 'allowed')
export const unnamedOf = policy => {
  if (policy == null) return undefined
  return policy.unnamed === 'selected' || policy.unnamed === 'allowed' ? policy.unnamed : 'ignore'
}

// The stricter saved rule wins. A card that was never set does not vote, so a legacy
// Bot keeps today's behavior until the user picks one.
export function effectiveMention(recipient, room) {
  const values = [mentionOf(recipient?.botResponse), mentionOf(room?.botResponse)].filter(Boolean)
  if (values.length === 0) return 'allowed'
  return values.includes('allowed') ? 'allowed' : 'anyone'
}

export function effectiveUnnamed(recipient, room) {
  const values = [unnamedOf(recipient?.botResponse), unnamedOf(room?.botResponse)].filter(Boolean)
  if (values.length === 0) return 'ignore'
  if (values.includes('ignore')) return 'ignore'
  if (values.includes('selected')) return 'selected'
  return 'allowed'
}

// Whether a group message that does not @ this Bot should still start its turn.
export function hearsWithoutMention(recipient, senderId, room) {
  if (recipient == null || senderId == null || recipient.id === senderId) return false
  const unnamed = effectiveUnnamed(recipient, room)
  if (unnamed === 'ignore') return false
  if (unnamed === 'selected' && !(recipient.botResponse?.allow ?? []).includes(senderId)) return false
  return decideBotResponse({ sender: senderId, recipient, room }).allow
}

// Brings every saved policy up to date: unreadable ones go (back to legacy) and deleted
// Bots leave the allowed lists. Returns whether anything changed.
export function normalizeResponsePolicies(state) {
  const live = new Set(Object.keys(state.bots ?? {}))
  let changed = false
  const fix = (owner, selfId) => {
    if (owner.botResponse === undefined) return
    const next = cleanResponsePolicy(owner.botResponse, live, { selfId })
    if (next === undefined) delete owner.botResponse
    else if (JSON.stringify(next) === JSON.stringify(owner.botResponse)) return
    else owner.botResponse = next
    changed = true
  }
  for (const [id, bot] of Object.entries(state.bots ?? {})) if (isObject(bot)) fix(bot, id)
  for (const room of Object.values(state.rooms ?? {})) if (isObject(room)) fix(room)
  return changed
}

// The new policy value for a patch: undefined leaves it, null clears it back to the
// legacy default.
export const policyPatch = (patch, live, selfId) => (patch === undefined ? undefined : patch === null ? null : cleanResponsePolicy(patch, live, { selfId, strict: true }))

// One policy's answer for a sender.
function ruleOf(policy, senderId) {
  if (policy === undefined) return { allow: true, rule: 'legacy' }
  if (policy.mode === 'all') return { allow: true, rule: 'all' }
  if (policy.mode === 'off') return { allow: false, rule: 'off' }
  return (policy.allow ?? []).includes(senderId) ? { allow: true, rule: 'selected' } : { allow: false, rule: 'not-selected' }
}

// The decision, from the policies alone.
//   sender     the Bot ID that wrote the message; undefined is the user
//   recipient  the Bot that would start a turn
//   room       the group, when the message is a group call
export function decideBotResponse({ sender, recipient, room }) {
  if (sender === undefined || sender === null) return { allow: true, reason: 'human', explicit: false }
  if (recipient === undefined) return { allow: false, reason: 'unknown-recipient', explicit: false }
  if (sender === recipient.id) return { allow: false, reason: 'self-reply', explicit: false }
  const mine = ruleOf(recipient.botResponse, sender)
  const group = room === undefined ? { allow: true, rule: 'legacy' } : ruleOf(room.botResponse, sender)
  const explicit = recipient.botResponse !== undefined || (room !== undefined && room.botResponse !== undefined)
  if (!mine.allow) return { allow: false, reason: `recipient-${mine.rule}`, explicit, by: 'recipient' }
  if (!group.allow) return { allow: false, reason: `group-${group.rule}`, explicit, by: 'group' }
  return { allow: true, reason: explicit ? `allowed-${mine.rule === 'legacy' ? group.rule : mine.rule}` : 'legacy', explicit }
}

const digest = text => createHash('sha256').update(String(text ?? '')).digest('hex')
const findingKey = finding => (finding?.pr && finding.commit && finding.id ? digest(JSON.stringify([finding.pr, finding.commit, finding.id])) : undefined)

function progressKey(finding) {
  if (findingKey(finding) === undefined) return undefined
  const match = /^(?:https:\/\/github\.com\/)?([\w.-]+\/[\w.-]+)(?:#|\/pull\/)(\d+)\/?$/i.exec(finding.pr)
  if (!match || !/[1-9]/.test(match[2])) return undefined
  // Canonicalize common spellings without changing the original exact-commit guard.
  return digest(JSON.stringify([match[1].toLowerCase(), match[2].replace(/^0+/, ''), finding.id]))
}

const PROGRESS_KEY = /^[0-9a-f]{64}$/
function progressFor(parent, finding) {
  // Only the host's admitted route carries this field; the tool supplies the finding,
  // never the accumulated budget. Anything unreadable or over-long is dropped, so a
  // saved or forwarded route can never carry more headroom than the hard maximum.
  const saved = Array.isArray(parent?.reviewProgress) ? parent.reviewProgress : []
  const prior = [...new Set(saved.filter(key => typeof key === 'string' && PROGRESS_KEY.test(key)))].slice(-MAX_FINDINGS)
  const key = progressKey(finding)
  return key !== undefined && prior.length < MAX_FINDINGS && !prior.includes(key) ? [...prior, key] : prior
}

export const findingOf = ({ pr, commit, id } = {}) => {
  const clean = value => (typeof value === 'string' && value.trim() !== '' && value.trim().length <= 120 ? value.trim() : undefined)
  const sha = clean(commit)
  if (!/^[0-9a-f]{7,64}$/i.test(sha ?? '')) return undefined
  const finding = { pr: clean(pr)?.toLowerCase(), commit: sha.toLowerCase(), id: clean(id) }
  return findingKey(finding) === undefined ? undefined : finding
}

export class BotResponseRefusal extends Error {
  constructor(reason, recipient, sender, room, { reviewFix = false } = {}) {
    const accepts = recipient?.responsibility?.categories
    const category = reason === 'task-category-required' || reason === 'task-category-not-permitted'
    const accepted = Array.isArray(accepts) && accepts.length > 0 ? accepts.join(', ') : ''
    // A category refusal is only useful if the sender learns what would pass. A review
    // fix is sent as coding whatever the sender writes, so pointing it at task_category
    // would send it round the same refusal again.
    const hint = !category
      ? ''
      : reviewFix
        ? ` A review fix is sent as coding${accepted ? `; ${recipient.name} accepts: ${accepted}` : ''}.`
        : accepted ? ` ${recipient.name} accepts: ${accepted}. Set task_category to one of them.` : ''
    super(`Not sent: ${recipient?.name ?? 'The recipient'}${room ? ` in "${room.name}"` : ''} does not take automatic messages from ${sender?.name ?? 'another Bot'} (${reason}). No turn was started.${hint}`)
    this.reason = reason
  }
}

const reviewerOf = bot => bot?.responsibility?.preset === 'reviewer' || /^(?:code )?review(?:er)?$/i.test(bot?.role ?? '')
const codingOf = bot => bot?.responsibility?.categories.includes('coding') === true || /^(?:coder|coding agent|code)$/i.test(bot?.role ?? '')
const taskKinds = new Set(['message_bot', 'request', 'room', 'group-turn', 'call', 'post'])

export function reviewFixOf(text, action, finding) {
  return action === 'review_fix' || finding !== undefined
    || /\b(?:fix|address|resolve|remediate|apply)\b[^.!?\n]{0,80}\b(?:findings?|review (?:comments?|feedback)|reviewers?(?:'s)? comments?)\b/i.test(text ?? '')
}

export const newTaskContext = () => ({ task: randomUUID(), hops: 0 })

export function install(rt) {
  const state = rt.state ?? {}
  const safety = () => (state.botRouting ??= { events: {}, findings: {}, tasks: {} })
  const log = []
  const logged = new Set()
  const warned = new Map()
  let writing = Promise.resolve()
  const eventKey = (sender, recipient, room, event) => digest(JSON.stringify([sender, recipient.id, room?.id ?? '', event]))

  const nameOf = id => rt.botOf?.(id)?.name
  const decideAuthors = (sender, recipient, room, others) => {
    const baseline = decideBotResponse({ sender, recipient, room })
    if (!baseline.allow || !Array.isArray(others)) return baseline
    for (const author of others) {
      const decision = decideBotResponse({ sender: author, recipient, room })
      if (!decision.allow) return decision
    }
    return baseline
  }

  const record = (entry, key) => {
    if (key !== undefined) {
      const mark = `${key}|${entry.allow}|${entry.reason}`
      if (logged.has(mark)) return
      logged.add(mark)
      if (logged.size > LOGGED_MAX) logged.delete(logged.values().next().value)
    }
    log.push({ at: Date.now(), ...entry })
    if (log.length > LOG_MAX) log.shift()
    if (!entry.allow) {
      const id = `${entry.from}|${entry.to}|${entry.reason}`
      const last = warned.get(id) ?? 0
      if (Date.now() - last > WARN_EVERY_MS) {
        warned.set(id, Date.now())
        if (warned.size > 200) warned.delete(warned.keys().next().value)
        rt.warn?.('ds-bot: bot message from %s to %s did not start work (%s)%s', nameOf(entry.from) ?? entry.from, nameOf(entry.to) ?? entry.to, entry.reason, entry.room ? ` in ${entry.room}` : '')
      }
    }
  }

  function check({ sender, recipient, room, result = false, resultSenders, named = true, idle = false, chain = [], event, finding, reviewFix = false, category, text, kind = 'message', parent, continuation = false }, admittedFinding = false) {
    const decision = decideAuthors(sender, recipient, room, result ? resultSenders : undefined)
    let { allow, reason } = decision
    // A group @ can reach a Bot who did not list the sender, when both cards say
    // mentions from anyone count. Off still refuses, and so does the stricter card.
    let baseline = reason
    if (!allow && room && named && !result && (reason === 'recipient-not-selected' || reason === 'group-not-selected') && effectiveMention(recipient, room) === 'anyone') {
      const mine = ruleOf(recipient.botResponse, sender)
      const group = ruleOf(room.botResponse, sender)
      if (mine.rule !== 'off' && group.rule !== 'off') {
        allow = true
        reason = 'allowed-named'
        baseline = reason
      }
    }
    if (allow && sender != null) {
      const key = findingKey(finding)
      const { events, findings, tasks } = safety()
      const prior = findings[key]
      const headroom = headroomFor(progressFor(parent, continuation ? undefined : finding))
      if (!result && decision.explicit && !named && !hearsWithoutMention(recipient, sender, room)) reason = 'no-designated-recipient'
      else if (!result && decision.explicit && idle) reason = 'acknowledgment-or-status'
      else if (!result && decision.explicit && chain.includes(recipient.id)) reason = 'circular-chain'
      else if (event !== undefined && events[eventKey(sender, recipient, room, event)]) reason = 'duplicate-event'
      else if (!continuation && key === undefined
        && (reviewFix || (!result && taskKinds.has(kind) && reviewerOf(rt.botOf?.(sender)) && (category === 'coding' || codingOf(recipient))))) reason = 'finding-identity-required'
      // A responsibility preset names the work its Bot takes. The sender states the
      // category; an omitted one is refused with the accepted list, so it is never
      // silently read as a category the recipient rejects.
      else if (!result && !continuation && recipient.responsibility && category === undefined) reason = 'task-category-required'
      else if (!result && !continuation && recipient.responsibility && !recipient.responsibility.categories.includes(category)) reason = 'task-category-not-permitted'
      else if (!admittedFinding && key !== undefined && (prior?.count ?? 0) >= FINDING_ATTEMPT_LIMIT) reason = 'finding-attempt-limit'
      else if (!admittedFinding && key !== undefined && prior?.digest === digest(text)) reason = 'unchanged-finding'
      else if ((parent?.hops ?? 0) + (continuation ? 0 : 1) > BOT_HOP_LIMIT + headroom) reason = 'chain-hop-limit'
      else if ((tasks[parent?.task] ?? 0) >= BOT_TURN_LIMIT) reason = 'task-turn-limit'
      allow = reason === baseline
    }
    if (sender != null) {
      record({ allow, reason, kind, from: sender, to: recipient?.id, ...(room ? { room: room.name } : {}), ...(finding ? { finding: findingKey(finding) } : {}) },
        JSON.stringify([sender, recipient?.id, room?.id, event ?? [kind, digest(text)]]))
    }
    return { allow, reason, explicit: decision.explicit }
  }

  function serialize(operation) {
    const run = writing.then(operation)
    writing = run.catch(() => {})
    return run
  }

  // Serialize check and write together. A crash after the write burns the reservation,
  // so an outcome that might already have reached an inbox cannot start work twice.
  function reserve(options) {
    return serialize(async () => {
      const { sender, recipient, room, finding, text, parent, continuation } = options
      const event = options.event ?? randomUUID()
      const key = sender == null ? undefined : eventKey(sender, recipient, room, event)
      const saved = key === undefined ? undefined : safety().events[key]
      if (options.recoverQueued && options.queueBinding !== undefined && saved?.binding === options.queueBinding) {
        const routing = saved.routing
        return { ...permitted(routing, recipient), routing, alreadyDispatched: saved.status === 'dispatched' }
      }
      const decision = check({ ...options, event })
      if (!decision.allow || key === undefined) return decision
      const { events, findings, tasks } = safety()
      const task = parent?.task ?? randomUUID()
      const priorTrail = parent?.trail ?? []
      const trail = continuation ? priorTrail : options.result ? priorTrail.slice(0, -1) : [...priorTrail, sender]
      const reviewProgress = progressFor(parent, continuation ? undefined : finding)
      const routing = {
        task, key, sender, recipient: recipient.id, trail, reviewProgress,
        hops: (parent?.hops ?? 0) + (continuation ? 0 : 1),
        ...(options.category === undefined ? {} : { category: options.category }), result: options.result === true,
        ...(room ? { roomId: room.id } : {}),
        ...(options.roomMember ? { roomMember: true } : {}),
        ...(options.result && Array.isArray(options.resultSenders) ? { resultSenders: options.resultSenders } : {}),
        ...(continuation ? { continuation: true } : {}),
      }
      const attempt = findingKey(finding)
      // A queued reply can lose its routing before either the reserve or claim
      // returns to delivery. Keep the exact queue binding and route in this same write.
      if (options.relayText !== undefined) {
        events[key] = { relayBinding: relayBinding(options.relayText, finding), routing, status: true }
      } else events[key] = options.queueBinding === undefined ? true : { binding: options.queueBinding, routing, status: true }
      // Re-insert so insertion order stays last-use order for compaction.
      const turns = (tasks[task] ?? 0) + 1
      delete tasks[task]
      tasks[task] = turns
      if (attempt !== undefined) {
        const prior = findings[attempt]
        const nextDigest = digest(text)
        const history = Array.isArray(prior?.history)
          ? [...prior.history]
          : (prior !== undefined && (prior.count ?? 0) > 0
              ? Array.from({ length: prior.count }, () => ({ digest: prior.digest }))
              : [])
        history.push({ key, digest: nextDigest })
        delete findings[attempt]
        findings[attempt] = { count: (prior?.count ?? 0) + 1, digest: nextDigest, history }
      }
      compactRouting(state)
      if (options.queueBinding !== undefined) options.onNewReservation?.(routing, options.queueBinding)
      await rt.save?.({ required: true })
      return { ...decision, routing }
    })
  }

  const LEGACY_REFUSAL = 'refusing-legacy-relay'
  const permitted = (routing, recipient) => {
    const room = rt.roomOf?.(routing.roomId)
    const entry = safety().events[routing.key]
    if (routing.recipient !== recipient?.id || !entry || entry?.status === LEGACY_REFUSAL) return { allow: false, reason: 'unrecorded-admission' }
    if (routing.roomId !== undefined && (!room || (routing.roomMember && !room.members.includes(recipient.id)))) return { allow: false, reason: 'left-group' }
    const decision = decideAuthors(routing.sender, recipient, room, routing.result ? routing.resultSenders : undefined)
    // A continuation stays inside the task it already belongs to, so the recipient's
    // categories are not a second gate; the reserve that admitted it checked them for
    // new work, and a goal check or a resumed delivery must still reach its Bot.
    if (decision.allow && !routing.result && routing.continuation !== true && recipient.responsibility) {
      if (routing.category === undefined) return { allow: false, reason: 'task-category-required' }
      if (!recipient.responsibility.categories.includes(routing.category)) return { allow: false, reason: 'task-category-not-permitted' }
    }
    return decision
  }

  function advance(routing, previous, next) {
    return serialize(async () => {
      const events = safety().events
      const entry = events[routing.key]
      if ((entry?.status ?? entry) !== previous) return false
      events[routing.key] = entry?.binding !== undefined && next === 'dispatched' ? { ...entry, status: next } : next
      await rt.save?.({ required: true })
      return true
    })
  }

  const relayBinding = (text, finding) => digest(JSON.stringify([text, findingKey(finding)]))
  const matchesGroupRoute = ({ sender, recipient, room }, routing) => typeof routing?.key === 'string'
    && routing.sender === sender && routing.recipient === recipient.id && routing.roomId === room.id
  const legacyReservation = routing => routing.roomMember === true && PROGRESS_KEY.test(routing.key)
    && safety().events[routing.key] === true

  const legacyGroupRefusals = () => {
    const events = Object.entries(state.botRouting?.events ?? {})
    return {
      mayHavePending: events.some(([, entry]) => entry === true),
      staged: events.flatMap(([key, entry]) => entry?.status === LEGACY_REFUSAL ? [{ key, ...entry.queue }] : []),
    }
  }

  function stageLegacyGroupRefusal(options, routing, queue, writeRefusal) {
    return serialize(async () => {
      if (!matchesGroupRoute(options, routing) || !legacyReservation(routing)) return false
      if (!await writeRefusal()) return false
      // The receipt is durable. Seal this one reservation before touching DSH's
      // inbox; keep its exact queue identity until the cancellation is durable too.
      safety().events[routing.key] = { status: LEGACY_REFUSAL, queue }
      await rt.save?.({ required: true })
      return true
    })
  }

  function checkGroupRelay(options, routing, { legacyQueued = false, onRefused } = {}) {
    return serialize(async () => {
      const { text, finding } = options
      const unrecorded = { allow: false, reason: 'unrecorded-admission' }
      if (!matchesGroupRoute(options, routing)) return unrecorded
      const saved = safety().events[routing.key]
      const refuseReservation = async (decision) => {
        // A restart after publishing, but before retiring the reservation, can only
        // republish the same receipt. A replay of a retired reservation cannot run.
        await onRefused?.(decision.reason)
        safety().events[routing.key] = 'taken'
        await rt.save?.({ required: true })
        return onRefused === undefined ? decision : { ...decision, reported: true }
      }
      if (legacyQueued && onRefused !== undefined && legacyReservation(routing)) {
        // The old on-disk value has no request binding. Only the host's queued relay
        // can name that exact reservation for retirement. It is never proof to run it.
        return refuseReservation(unrecorded)
      }
      if (saved?.status !== true || saved.relayBinding !== relayBinding(text, finding)
        || !isDeepStrictEqual(saved.routing, routing)) return unrecorded
      // This exact finding was counted by delegate_work. The other guards, including
      // the current policies, still apply; delivery claims the reservation once.
      const decision = check(options, true)
      return decision.allow ? decision : refuseReservation(decision)
    })
  }

  function release(routing, options = {}) {
    if (routing?.key === undefined) return Promise.resolve(false)
    const run = writing.then(async () => {
      const { events, findings, tasks } = safety()
      const entry = events[routing.key]
      const status = entry?.status ?? entry
      if (options.queueBinding !== undefined && entry?.binding !== options.queueBinding) return false
      if (status !== true && status !== 'dispatched') return false
      delete events[routing.key]
      if (routing.task !== undefined && tasks[routing.task] !== undefined) {
        if (tasks[routing.task] <= 1) delete tasks[routing.task]
        else tasks[routing.task] -= 1
      }
      const attempt = findingKey(options.finding)
      if (attempt !== undefined && findings[attempt] !== undefined) {
        const current = findings[attempt]
        const nextCount = (current.count ?? 0) - 1
        if (nextCount <= 0) {
          delete findings[attempt]
        } else {
          let nextHistory = Array.isArray(current.history) ? [...current.history] : undefined
          if (nextHistory !== undefined) {
            const idx = nextHistory.findLastIndex(item => item?.key === routing.key)
            if (idx !== -1) nextHistory.splice(idx, 1)
            else nextHistory.pop()
          }
          const last = nextHistory?.at(-1)
          findings[attempt] = {
            count: nextCount,
            digest: last !== undefined ? last.digest : current.digest,
            ...(nextHistory !== undefined ? { history: nextHistory } : {}),
          }
        }
      }
      if (options.required === true) await rt.save?.({ required: true })
      else await rt.save?.().catch(() => {})
      return true
    })
    writing = run.catch(() => {})
    return run
  }

  rt.botResponse = {
    check: options => check(options), checkGroupRelay, reserve, release, permitted, decide: decideBotResponse, log: () => [...log],
    legacyGroupRefusals, stageLegacyGroupRefusal,
    finishLegacyGroupRefusal: key => advance({ key }, LEGACY_REFUSAL, 'taken'),
    claim: routing => advance(routing, true, 'dispatched'),
    matchesQueueBinding: (routing, binding) => {
      const entry = safety().events[routing.key]
      return entry?.binding === undefined || entry.binding === binding
    },
    waiting: routing => {
      const entry = safety().events[routing.key]
      return (entry?.status ?? entry) === 'dispatched'
    },
    take: routing => advance(routing, 'dispatched', 'taken'),
    attemptsOf: finding => safety().findings[findingKey(finding)]?.count ?? 0,
  }
}
