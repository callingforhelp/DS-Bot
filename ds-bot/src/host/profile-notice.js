// A profile mutation, not a conversation from a Bot to itself. The message is
// a pointer to a host-owned obligation; no sender, text or flag grants a wake.
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { BOT_HOP_LIMIT, BOT_TURN_LIMIT } from './bot-response-policy.js'
import { SOURCE_KIND } from './constants.js'

export function installProfileNotices(rt) {
  const { state, ctx } = rt
  const inFlight = new Set()
  const eligiblePolicy = x => x === undefined || x.mode === 'all'
  const allowed = (b, e) => {
    const room = rt.roomOf(e.roomId)
    return rt.readOnly() === undefined && b && b.id === e.actor && b.id === e.recipient && !b.kickoff && !b.deleted
      && !rt.onLocalAgent?.(b) && !rt.isLocalAgentSession?.(rt.chatOf(b.id))
      && room?.members.includes(b.id) && eligiblePolicy(room.botResponse) && eligiblePolicy(b.botResponse)
      && (!b.responsibility || b.responsibility.categories.includes(e.parent.category))
      && b.profileNoticeVersion === e.id && b.role === e.role && b.instructions === e.instructions
  }
  // Called synchronously in the authorized profile writer, before its required
  // save. Replacing the profile supersedes its previous not-yet-consumed notice.
  function stage(b, actor, sid, parent, text) {
    const owner = rt.groupOwners.get(sid)
    if (state.profileNotices) delete state.profileNotices[b.id]
    delete b.profileNoticeVersion
    if (actor !== b.id || owner?.botId !== b.id || rt.roomOf(owner.roomId)?.sessions?.[b.id] !== sid
      || parent !== rt.live.get(sid)?.taskContext || typeof parent?.task !== 'string' || !parent.task
      || (parent.trail !== undefined && (!Array.isArray(parent.trail) || parent.trail.includes(actor)))
      || !Number.isSafeInteger(parent.hops) || parent.hops < 0 || parent.hops >= BOT_HOP_LIMIT) return
    const e = { id: randomUUID(), actor, recipient: b.id, roomId: owner.roomId, sourceSession: sid,
      role: b.role, instructions: b.instructions, parent: structuredClone(parent) }
    b.profileNoticeVersion = e.id
    if (!allowed(b, e)) return
    const budget = state.botRouting ??= { events: {}, tasks: {}, findings: {} }
    const count = budget.tasks[parent.task] ?? 0
    if ((!Object.hasOwn(budget.tasks, parent.task) && parent.hops > 0) || !Number.isSafeInteger(count) || count < 0 || count >= BOT_TURN_LIMIT) return
    const context = { task: parent.task, hops: parent.hops + 1, trail: [...(parent.trail ?? []), actor], ...(parent.category ? { category: parent.category } : {}) }
    e.message = createUserMessage({ content: [{ type: 'text', text: `[Your profile was updated — follow the latest version]\n${text}` }],
      source: { kind: SOURCE_KIND, form: 'relay', role: 'profile-change', exchangeId: e.id, senderName: 'DS Bot', senderSessionId: actor, taskContext: context } })
    e.ordinal = count + 1
    delete budget.tasks[parent.task]
    budget.tasks[parent.task] = e.ordinal
    ;(state.profileNotices ??= {})[b.id] = e
    return e
  }
  const charged = e => Number.isSafeInteger(e.ordinal) && e.ordinal > 0
    && state.botRouting?.tasks?.[e.parent.task] >= e.ordinal && state.botRouting.tasks[e.parent.task] <= BOT_TURN_LIMIT
  const current = e => state.profileNotices?.[e.recipient] === e && charged(e) && allowed(rt.botOf(e.recipient), e)
  const send = async e => {
    if (!current(e) || inFlight.has(e.id)) return
    inFlight.add(e.id)
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const sid = rt.chatOf(e.recipient)
        await rt.ensureCapabilities(sid)
        const agent = await rt.resolveAgent(sid)
        if (!current(e)) return
        // Follow one foreground switch before enqueue only. Once handed to any
        // agent, the durable consume gate is the only authority to enter a step.
        if (rt.chatOf(e.recipient) !== sid) continue
        const already = [...(agent.inbox?.nextStep ?? []), ...(agent.inbox?.nextTurn ?? [])].some(m => m.id === e.message.id)
        if (!already) agent.followup(structuredClone(e.message))
        return
      }
    } finally { inFlight.delete(e.id) }
  }
  const isNotice = m => m.source?.role === 'profile-change'
  ctx.on('agent/pre-step', async ({ agent, messages, step }, next) => {
    if (!messages?.some(isNotice)) return next()
    const botId = rt.selfOf(agent.id)
    const accepted = new Map()
    for (const m of messages.filter(isNotice)) {
      const e = state.profileNotices?.[botId]
      if (!e || !current(e) || rt.chatOf(botId) !== agent.id || e.message.id !== m.id
        || !isDeepStrictEqual(e.message.source, m.source) || !isDeepStrictEqual(e.message.content, m.content)) continue
      // Burn before DSH can enter the model. A crash after this write may
      // lose the wake; replaying it could run a paid turn twice.
      delete state.profileNotices[botId]
      await rt.save({ required: true })
      accepted.set(m.id, e)
    }
    const usable = e => e && charged(e) && rt.chatOf(botId) === agent.id && allowed(rt.botOf(botId), e)
    const onlyNotice = step === 1 && messages.every(isNotice)
    if (onlyNotice && ![...accepted.values()].some(usable)) return { kind: 'enter', messages: [] }
    const decision = await next()
    if (decision.kind !== 'enter') return decision
    const kept = []
    let admitted = false
    for (const m of decision.messages) {
      if (!isNotice(m)) { kept.push(m); continue }
      const e = accepted.get(m.id)
      if (!usable(e)) continue
      accepted.delete(m.id)
      kept.push(e.message); admitted = true
    }
    return { ...decision, messages: onlyNotice && !admitted ? [] : kept }
  })
  rt.recoverProfileNotices = async () => {
    await rt.save({ required: true })
    for (const e of Object.values(state.profileNotices ?? {})) {
      try { await send(e) }
      catch {
        // Agent errors can contain the notice; leave it pending without logging the error.
        rt.warn?.('ds-bot: could not recover a pending profile notice')
      }
    }
  }
  return { stage, send }
}
