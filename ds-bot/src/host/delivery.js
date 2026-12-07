// Delivery: how one Bot, the user, or DS Bot itself puts a message into a Bot Session.
import { randomUUID } from 'node:crypto'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { HISTORY_TIMEOUT_MS, LONG_HEAD, MESSAGE_INLINE_MAX, normalizeWorkRef, READ_LINE_MAX, sameWorkRef, SOURCE_KIND, TEXT_KEPT, TEXT_SHOW_MAX } from './constants.js'
import { isContextOnlySource } from './context-messages.js'
import { BotResponseRefusal, reviewFixOf } from './bot-response-policy.js'
import { redactDeep } from './secrets.js'
import { headOf, textOf } from './text.js'
import { addressedSession, returnAddress, sameConversation, sessionRoomId, threadCurrentOfPart } from './threads.js'
import { workNotes } from './work-notes.js'
import { currentPassiveResult, passiveResultNotice, passiveResultVersion } from './passive-result-scope.js'

export function install(rt) {
  const { ctx, state } = rt
  const addressedNotes = workNotes(rt)
  rt.enqueueWorkNote = addressedNotes.enqueue
  rt.workNoteTaken = addressedNotes.taken
  rt.unreadWorkNotes = addressedNotes.unreadCount
  rt.clearWorkNotes = addressedNotes.clear

  const resolveAgent = async (sessionId) => {
    if (ctx.fiber?.uid === null || ctx.sessionController === undefined) {
      throw Object.assign(new Error('Plugin context is inactive'), { code: 'plugin/disposed' })
    }
    const resolved = await ctx.sessionController.resolveAgent(sessionId)
    if ('error' in resolved) throw Object.assign(new Error(resolved.error?.message ?? 'Session unavailable'), { code: resolved.error?.code })
    rt.hideBotUnusedTools(resolved.agent)
    return resolved.agent
  }

  const headerFor = (role, fromName, roomName, audience, note, deferred = false, { resumed = false, retried = false, resent = false, abandoned = false, abandonedReason, asker, workRef } = {}) => {
    const label = note ?? 'new message'
    const reportLabel = note ?? 'replies to your post'
    const tag = workRef ? ` #${workRef}` : ''
    // What came back for work another Bot gave this one says where its answer goes.
    const goesOn = asker === undefined ? '' : ` · for the work ${asker} asked you for; your answer goes to ${asker} once everything you handed on is back`
    // Silent one-way notices keep their exact header regardless of deferred/resent flags.
    if (role === 'cancelled') return `[Work${tag} cancelled by ${fromName} · no reply needed]`
    if (role === 'note') return `[Note from ${fromName} · FYI only, no reply needed]`
    if (role === 'stopped') return `[Stopped by ${fromName} · no reply needed]`
    // A wait the user gave up reads as its own thing: the other Bot never answered.
    if (abandoned && abandonedReason === 'restart') return `[Work${tag} · ${fromName} did not complete before restart${goesOn}]`
    if (abandoned) return `[Waiting given up · ${fromName} did not hand back this work; go on with the work it was for${goesOn}]`
    if (deferred && role === 'reply') return `[Work${tag} completed by ${fromName} · closed · you read it during your last task; go on with the work it is for now${goesOn}]`
    if (deferred && role === 'ask_back') return `[Work${tag} · ${fromName} asked during your last task${goesOn} · call answer_work to unblock or cancel_work to stop]`
    if (deferred && role === 'answer') return `[Work${tag} · ${fromName} answered during your last task · continue and reply when done]`
    if (deferred && role === 'report') return `[Group chat "${roomName}" · ${reportLabel} · you read them during your last task; go on with the work they are for now${goesOn}]`
    if (deferred && role === 'task-report') return `[Background task report · you read it during your last task; go on with the work it is for now${goesOn}]`
    if (deferred && role !== 'room') return `[Work${tag} from ${fromName} · you read it during your last task; complete it now]`
    if (retried && role !== 'room') return '[Your last reply wrote a tool call as text, so nothing ran]'
    if (resumed && role === 'resume') return '[DeepSeek Harness restarted while you were working]'
    if (resumed && role === 'reply') return `[Work${tag} closed · continue processing its result after restart]`
    if (resumed && role !== 'room') return `[Work${tag} from ${fromName} · DeepSeek Harness restarted while you were working on it]`
    if (resent && role === 'reply') return `[Work${tag} completed by ${fromName} · DeepSeek Harness restarted before it could reach you]`
    if (resent && role === 'ask_back') return `[Work${tag} · ${fromName} asks before continuing · DeepSeek Harness restarted before it could reach you · call answer_work or cancel_work]`
    if (resent && role === 'answer') return `[Work${tag} · ${fromName} answered your question · DeepSeek Harness restarted before it could reach you · continue and reply when done]`
    if (resent && role !== 'room') return `[Work${tag} from ${fromName} · DeepSeek Harness restarted before it could reach you]`
    if (role === 'reply') return `[Work${tag} completed by ${fromName} · closed${goesOn}; reply [PASS] if nothing needs to be told to the user]`
    if (role === 'ask_back') return `[Work${tag} · ${fromName} asks before continuing${goesOn} · call answer_work to unblock or cancel_work to stop]`
    if (role === 'answer') return `[Work${tag} · ${fromName} answered your question · continue and reply when done]`
    if (role === 'room') return `[Group chat "${roomName}" · ${label}]`
    if (role === 'report') return `[Group chat "${roomName}" · ${reportLabel}${goesOn}]`
    if (role === 'kickoff') return '[Bot team setup]'
    if (role === 'continue') return '[Retry after a failed turn]'
    if (role === 'continuous-check') return '[Continuous check]'
    // The editor can be the user or a Bot (its own tool call, or a Main Bot's):
    // the header stays neutral about who changed the profile.
    if (role === 'update') return '[Your profile was updated — follow the latest version]'
    if (role === 'secret') return '[Secret card]'
    if (role === 'task') return `[Background task · ${label}]`
    if (role === 'task-followup') return `[Follow-up from your own chat · ${label}]`
    if (role === 'task-report') return `[Background task report · ${label}${goesOn}]`
    if (audience === 'user') return `[Work from ${fromName} · the user sees your reply here]`
    return `[Work${tag} from ${fromName} · reply closes work; call ask_back if blocked]`
  }

  // Silent (zero-wake) messages buffered while a target Session is busy.
  // In real DSH (`dsh-agent-loop`), `agent.inject()` puts messages into `inbox.nextStep`,
  // which while `agent.status === 'running'` forces an extra step or starts a spurious
  // turn when checked at `turnEnds`. Buffering until idle (and prepending before step 1
  // via `agent/pre-step` if another turn starts first) guarantees true zero-wake AND
  // deterministic causal ordering ahead of queued delegations. Persisted in `inflight.json`
  // with no silent drop cap so notices survive restarts and bursts intact.
  /** @type {Map<string, {message:any, ledger?:{book:string, id:string, sessionId:string, failureRequestId?:string, work?:string}}[]>} */
  const pendingSilent = new Map()
  const flushingSilent = new Set()
  const isBusyAgent = (agent, sessionId) => agent?.status === 'running' || rt.live?.get(sessionId)?.turn !== undefined
  const syncSilent = (sessionId) => { rt.noteSilent?.(sessionId, pendingSilent.get(sessionId)) }
  const switchingOwnerOf = (sessionId) => (
    sessionId !== undefined && state.switching != null && Object.hasOwn(state.switching, sessionId)
      ? state.switching[sessionId]
      : undefined
  )
  const appendUniqueSilent = (targetList, entries, toSessionId) => {
    const seenIds = new Set(targetList.map(item => item?.message?.source?.exchangeId).filter(Boolean))
    const seenMsgIds = new Set(targetList.map(item => item?.message?.id).filter(Boolean))
    for (const entry of entries ?? []) {
      if (entry?.message === undefined) continue
      const exId = entry.message?.source?.exchangeId
      const msgId = entry.message?.id
      if ((exId !== undefined && seenIds.has(exId)) || (msgId !== undefined && seenMsgIds.has(msgId))) continue
      if (exId !== undefined) seenIds.add(exId)
      if (msgId !== undefined) seenMsgIds.add(msgId)
      targetList.push({
        message: entry.message,
        ...(entry.ledger !== undefined ? { ledger: { ...entry.ledger, sessionId: toSessionId } } : {}),
      })
    }
  }
  const waitIdleBriefly = (agent, timeoutMs = 2000) => {
    if (typeof agent?.whenIdle !== 'function') return Promise.resolve()
    return new Promise((resolve) => {
      let settled = false
      const done = () => { if (!settled) { settled = true; clearTimeout(timer); resolve() } }
      const timer = setTimeout(done, timeoutMs)
      timer?.unref?.()
      Promise.resolve(agent.whenIdle()).then(done, done)
    })
  }
  const markSilentDelivered = (entries, overrideSessionId) => {
    const writes = []
    for (const entry of entries ?? []) {
      const ledger = entry?.ledger
      if (ledger?.book === undefined) continue
      rt.ledger.append(ledger.book, {
        event: 'delivered',
        id: ledger.id,
        sessionId: overrideSessionId ?? ledger.sessionId,
        time: Date.now(),
        ...(typeof ledger.failureRequestId === 'string' && ledger.failureRequestId !== '' ? { failureRequestId: ledger.failureRequestId } : {}),
        ...(typeof ledger.work === 'string' && ledger.work !== '' ? { work: ledger.work } : {}),
      })
      writes.push(rt.ledger.written(ledger.book).catch(() => {}))
    }
    return writes.length > 0 ? Promise.all(writes) : Promise.resolve()
  }
  const bufferSilent = (sessionId, message, agent, ledger) => {
    const list = pendingSilent.get(sessionId) ?? []
    const exchangeId = message?.source?.exchangeId
    if (exchangeId !== undefined && list.some(item => item?.message?.source?.exchangeId === exchangeId)) return
    list.push({ message, ...(ledger !== undefined ? { ledger } : {}) })
    pendingSilent.set(sessionId, list)
    syncSilent(sessionId)
    if (typeof agent?.whenIdle === 'function') {
      void Promise.resolve(agent.whenIdle()).then(() => flushSilentNotes(sessionId)).catch(() => {})
    }
  }
  const putBackSilentNotes = (sessionId, entries) => {
    if (typeof sessionId !== 'string' || sessionId === '' || !Array.isArray(entries) || entries.length === 0) return
    const existing = pendingSilent.get(sessionId) ?? []
    const existingIds = new Set(existing.map(item => item?.message?.source?.exchangeId).filter(Boolean))
    const restored = entries.filter(item => {
      if (item?.message === undefined) return false
      const exId = item.message?.source?.exchangeId
      return exId === undefined || !existingIds.has(exId)
    })
    if (restored.length === 0) return
    pendingSilent.set(sessionId, [...restored, ...existing])
    syncSilent(sessionId)
  }
  const pendingMessageIds = (agent) => new Set([
    ...(agent?.inbox?.nextStep ?? []),
    ...(agent?.inbox?.nextTurn ?? []),
  ].map(item => item?.id).filter(Boolean))
  const injectIfNotPending = (agent, message, pendingIds) => {
    if (message?.id !== undefined && pendingIds.has(message.id)) return false
    agent.inject(message)
    if (message?.id !== undefined) pendingIds.add(message.id)
    return true
  }
  async function flushSilentNotes(sessionId, { rethrow = false } = {}) {
    if (!pendingSilent.has(sessionId) || flushingSilent.has(sessionId)) return
    if (rt.live?.get(sessionId)?.turn !== undefined) return
    flushingSilent.add(sessionId)
    let queued
    try {
      const agent = await resolveAgent(sessionId).catch(() => undefined)
      if (agent === undefined) {
        if (rt.selfOf?.(sessionId) === undefined && switchingOwnerOf(sessionId) === undefined) {
          pendingSilent.delete(sessionId)
          syncSilent(sessionId)
        }
        return
      }
      if (isBusyAgent(agent, sessionId)) {
        if (typeof agent.whenIdle === 'function') {
          void Promise.resolve(agent.whenIdle()).then(() => flushSilentNotes(sessionId)).catch(() => {})
        }
        return
      }
      queued = pendingSilent.get(sessionId)
      if (queued === undefined || queued.length === 0) return
      pendingSilent.delete(sessionId)
      const pendingIds = pendingMessageIds(agent)
      for (const entry of queued) injectIfNotPending(agent, entry.message, pendingIds)
      await ctx.sessions.flush(agent.session)
      syncSilent(sessionId)
      void markSilentDelivered(queued, sessionId)
      queued = undefined
    } catch (error) {
      if (queued !== undefined && queued.length > 0) putBackSilentNotes(sessionId, queued)
      if (rethrow) throw error
      rt.warn('ds-bot: flushing silent notes for %s failed: %s', sessionId, error)
    } finally {
      flushingSilent.delete(sessionId)
    }
  }
  const takeSilentEntries = (sessionId) => {
    const queued = pendingSilent.get(sessionId)
    if (queued === undefined) return []
    pendingSilent.delete(sessionId)
    syncSilent(sessionId)
    return queued
  }
  const takeSilentNotes = (sessionId) => takeSilentEntries(sessionId).map(entry => entry.message)
  const moveSilentNotes = (fromSessionId, toSessionId, { awaitFlush = false, rethrow = false } = {}) => {
    if (fromSessionId === undefined || toSessionId === undefined || fromSessionId === toSessionId) return Promise.resolve()
    const fromStartup = rt.peekStartupSilent?.(fromSessionId) ?? []
    const fromMemory = pendingSilent.get(fromSessionId) ?? []
    const entries = fromStartup.length > 0 ? [...fromStartup, ...fromMemory] : fromMemory
    const toStartup = rt.peekStartupSilent?.(toSessionId) ?? []
    if (entries.length > 0 || toStartup.length > 0) {
      const existingTarget = pendingSilent.get(toSessionId) ?? []
      const targetList = []
      appendUniqueSilent(targetList, toStartup, toSessionId)
      appendUniqueSilent(targetList, existingTarget, toSessionId)
      appendUniqueSilent(targetList, entries, toSessionId)
      // Persist destination before removing source so a crash mid-move never drops notes.
      if (targetList.length > 0) {
        pendingSilent.set(toSessionId, targetList)
        syncSilent(toSessionId)
      }
      if (toStartup.length > 0) rt.clearStartupSilent?.(toSessionId)
      if (pendingSilent.has(fromSessionId) || fromStartup.length > 0) {
        pendingSilent.delete(fromSessionId)
        rt.clearStartupSilent?.(fromSessionId)
        syncSilent(fromSessionId)
      }
    } else if (pendingSilent.has(fromSessionId)) {
      pendingSilent.delete(fromSessionId)
      syncSilent(fromSessionId)
    }
    if (!pendingSilent.has(toSessionId)) return Promise.resolve()
    if (awaitFlush) return flushSilentNotes(toSessionId, { rethrow })
    queueMicrotask(() => void flushSilentNotes(toSessionId))
    return Promise.resolve()
  }
  async function restoreSilentNotes(savedMap) {
    if (savedMap === null || typeof savedMap !== 'object') return
    const touched = new Set()
    for (const [oldSid, list] of Object.entries(savedMap)) {
      if (!Array.isArray(list) || list.length === 0) continue
      const switching = switchingOwnerOf(oldSid)
      const botId = rt.selfOf?.(oldSid) ?? switching?.botId
      const bot = botId === undefined ? undefined : rt.botOf(botId)
      if (bot === undefined) continue
      const groupOwner = rt.groupOwners?.get(oldSid)
      const switchingRoom = switching?.roomId !== undefined ? rt.roomOf(switching.roomId) : undefined
      const destSid = groupOwner !== undefined
        ? (rt.roomOf(groupOwner.roomId)?.sessions?.[botId] ?? oldSid)
        : switchingRoom !== undefined
          ? (switchingRoom.sessions?.[botId] ?? oldSid)
          : (threadCurrentOfPart(bot, oldSid)
            ?? (switching?.next !== undefined && rt.chatOwners?.has(switching.next) ? switching.next : undefined)
            ?? (rt.isBotSession?.(oldSid) ? oldSid : rt.chatOf(botId)))
      if (destSid === undefined) continue
      const destList = pendingSilent.get(destSid) ?? []
      appendUniqueSilent(destList, list, destSid)
      if (destList.length > 0) {
        pendingSilent.set(destSid, destList)
        syncSilent(destSid)
        touched.add(destSid)
      }
      if (destSid !== oldSid) {
        pendingSilent.delete(oldSid)
        rt.clearStartupSilent?.(oldSid)
        syncSilent(oldSid)
      }
    }
    for (const sid of touched) await flushSilentNotes(sid)
  }
  const injectSilent = (sessionId, message, agent, ledger) => {
    if (isBusyAgent(agent, sessionId)) {
      bufferSilent(sessionId, message, agent, ledger)
      return false
    }
    injectIfNotPending(agent, message, pendingMessageIds(agent))
    return true
  }

  const isWakingPreStepMessage = (msg) => {
    const src = msg?.source
    if (src === undefined) return true
    return !isContextOnlySource(src)
  }

  // Deterministically prepend any buffered silent notices before step 1 of a real
  // waking turn so queued work (e.g. `delegate_work` after `note_bot`) never runs
  // ahead of them, while never waking an empty or snapshot-only wake boundary.
  ctx.on('agent/pre-step', async ({ agent, step, messages, signal }, next) => {
    const raw = await next()
    if (raw?.kind === 'reject' || signal?.aborted || !Array.isArray(raw?.messages)) return raw
    let decision = addressedNotes.atStep(agent, step, raw)
    if (step !== 1 || !decision.messages.some(isWakingPreStepMessage) || (Array.isArray(messages) && !messages.some(isWakingPreStepMessage))) return decision
    // Only a turn already admitted by the inner policy gate may see this lookup
    // pointer. It is context-only, never a result delivery or a waking message.
    const notice = passiveResultNotice(rt, agent.id)
    if (notice !== '' && decision.kind === 'enter' && !decision.messages.some(m => m.source?.kind === 'bot-passive-results')) {
      decision = { ...decision, messages: [createUserMessage({ content: [{ type: 'text', text: notice }], source: { kind: 'bot-passive-results', form: 'snapshot' } }), ...decision.messages] }
    }
    if (!pendingSilent.has(agent.id)) return decision
    const entries = takeSilentEntries(agent.id)
    if (entries.length === 0) return decision
    const alreadyIds = new Set(decision.messages.map(m => m?.id).filter(Boolean))
    const alreadyExchanges = new Set(decision.messages.map(m => m?.source?.exchangeId).filter(Boolean))
    const toPrepend = entries
      .map(entry => entry.message)
      .filter(msg => (msg?.id === undefined || !alreadyIds.has(msg.id))
        && (msg?.source?.exchangeId === undefined || !alreadyExchanges.has(msg.source.exchangeId)))
    void markSilentDelivered(entries, agent.id)
    if (toPrepend.length === 0) return decision
    return {
      ...decision,
      messages: [...toPrepend, ...decision.messages],
    }
  })

  const automaticSource = source => source?.kind === SOURCE_KIND && source.abandoned !== true
    && (source.routing !== undefined || (AUTOMATIC_ROLES.has(source.role) && senderOf(source) !== undefined))

  // Claimed inbox entries can predate a policy change or a restart. The last check runs
  // before DSH logs them as input or calls the model: a refused message is discarded
  // (its work dropped or, for a result, taken), a legacy one is admitted now, and an
  // admitted one's event moves from 'dispatched' to 'taken' as the turn reads it.
  ctx.on('agent/pre-step', async ({ agent, messages, step }, next) => {
    if (!messages?.some(message => automaticSource(message.source))) return next()
    await rt.load()
    const recipient = rt.botOf(rt.selfOf(agent.id))
    if (recipient === undefined) return next()
    const refused = new Set()
    const updated = new Map()
    const discard = async ({ id, source, content }, reason) => {
      refused.add(id)
      if (reason === 'duplicate-event') return
      if (source.routing?.result || isResult(source.role, source.resultFrom)) {
        const primary = (content ?? []).find(block => block?.type === 'text')?.text ?? ''
        const fromId = senderOf(source)
        const original = pairRecords(fromId, recipient.id).written.get(source.exchangeId)
        await publishStoppedResult({ fromId, toId: recipient.id, sessionId: agent.id, exchangeId: source.exchangeId,
          fromName: source.role === 'room' ? rt.botOf(fromId)?.name : source.senderName,
          text: source.role === 'room' ? '' : (original?.text ?? primary.slice(primary.indexOf('\n') + 1)),
          workRef: source.workRef, reason, work: source.work, replyTo: source.replyTo,
          files: original?.files, length: original?.length })
        if (source.routing !== undefined) await rt.botResponse.take(source.routing)
      } else if (source.role !== 'room') rt.dropWork?.(source.exchangeId)
      if (source.role === 'room') rt.roomWaiters.get(source.exchangeId)?.resolve({ suppressed: true })
      rt.forgetDelivery?.(source.exchangeId, source.routing?.key)
    }
    for (const message of messages) {
      const { id, source, content } = message
      if (!automaticSource(source)) continue
      const previous = (source.routing?.result || isResult(source.role, source.resultFrom)) && stoppedResult(recipient.id, source.exchangeId)
      if (previous) {
        await discard(message, previous.reason)
        continue
      }
      if (source.routing !== undefined && !rt.botResponse.waiting(source.routing)) {
        refused.add(id)
        rt.forgetDelivery?.(source.exchangeId, source.routing.key)
        continue
      }
      const permit = source.routing === undefined ? undefined : rt.botResponse.permitted(source.routing, recipient)
      if (permit?.allow) continue
      let reason = permit?.reason
      if (source.routing === undefined) {
        // A pending message saved by an older build can still carry its Bot sender.
        const args = await authorizeDelivery({
          fromId: source.senderSessionId, askedBy: source.askedBy, resultFrom: source.resultFrom, toId: recipient.id,
          role: source.role, roomId: source.roomId, fromRoomId: source.senderRoomId, exchangeId: source.exchangeId,
          text: textOf(content), category: source.category,
        }).catch(error => {
          if (error instanceof BotResponseRefusal) return undefined
          throw error
        })
        if (args?.routing !== undefined && args.passive !== true) {
          updated.set(id, { ...source, routing: args.routing })
          continue
        }
        reason = args?.passiveReason
      }
      await discard(message, reason ?? 'not-admitted')
    }
    if (step === 1 && refused.size === messages.length) return { kind: 'enter', messages: [] }
    const decision = await next()
    if (decision.kind !== 'enter') return decision
    const accepted = []
    for (const message of decision.messages) {
      if (refused.has(message.id)) continue
      const source = updated.get(message.id) ?? message.source
      if (automaticSource(source) && source.routing !== undefined) {
        const permit = rt.botResponse.permitted(source.routing, recipient)
        if (!permit.allow) {
          await discard({ ...message, source }, permit.reason)
          continue
        }
        if (!await rt.botResponse.take(source.routing)) continue
      }
      accepted.push(updated.has(message.id) ? { ...message, source } : message)
    }
    return { ...decision, messages: accepted }
  })

  // Roles recorded as team exchanges.
  const EXCHANGE_ROLES = new Set(['request', 'reply', 'stopped', 'ask_back', 'answer', 'cancelled', 'note'])

  // What two Bots say to each other is in the book of the pair (ledger.js), whole, written
  // before the message goes out. A message is shown once a record says it was delivered.
  const pairBook = (a, b) => `pair-${[String(a), String(b)].sort().join('-')}`
  // A pair's book starts from the exchanges a team kept in state.json before the ledger.
  rt.ledger.importer('pair-', book => state.exchanges
    .filter(entry => entry.from !== undefined && entry.to !== undefined && pairBook(entry.from, entry.to) === book)
    .map(entry => ({ ...entry, delivered: true })))
  // Incremental per-pair index cache: advances only over newly appended records and
  // rebuilds in O(1) detection whenever `ledger.js` replaces the array reference
  // (rollback, prepend, drop, or read-only reload).
  const pairCache = new Map()
  function pairRecords(a, b) {
    const book = pairBook(a, b)
    const records = rt.ledger.records(book)
    let cache = pairCache.get(book)
    if (cache === undefined || cache.ref !== records || cache.count > records.length) {
      cache = {
        ref: records,
        peers: [String(a), String(b)],
        count: 0,
        written: new Map(),
        shown: new Map(),
        cancelled: new Set(),
        marks: [],
        passiveResults: new Map(),
        passiveReads: new Map(),
        replies: new Map(),
        failures: new Map(),
      }
      pairCache.set(book, cache)
    }
    const indexShown = (record) => {
      cache.shown.set(record.id, record)
      if (record.role === 'reply' && typeof record.replyTo === 'string' && record.replyTo !== '') {
        cache.replies.set(`${record.from}\u0000${record.to}\u0000${record.replyTo}`, record)
      }
    }
    for (let i = cache.count; i < records.length; i += 1) {
      const record = records[i]
      if (record.event === 'delivered') {
        cache.cancelled.delete(record.id)
        const message = cache.written.get(record.id)
        if (message !== undefined) indexShown(message)
        cache.marks.push(record)
        if (record.passive === true && record.passiveReason === 'task-turn-limit' && message?.role === 'reply'
          && /^W\d+$/i.test(message.workRef ?? '') && typeof message.replyTo === 'string' && message.replyTo !== '') {
          // Keep the first completed passive delivery and its actual receiving part.
          if (!cache.passiveResults.has(record.id)) cache.passiveResults.set(record.id, record)
        }
        if (typeof record.failureRequestId === 'string' && record.failureRequestId !== '') {
          let list = cache.failures.get(record.failureRequestId)
          if (list === undefined) { list = []; cache.failures.set(record.failureRequestId, list) }
          list.push(record)
        }
      } else if (record.event === 'passive-result-read') {
        const mark = cache.passiveResults.get(record.id)
        const message = cache.shown.get(record.id)
        if (mark !== undefined && message !== undefined && record.to === message.to && record.deliverySessionId === mark.sessionId) {
          const version = passiveResultVersion({ book, record: message, mark })
          // Legacy read markers cover the version present when they were indexed.
          if (record.resultVersion === undefined || record.resultVersion === version) cache.passiveReads.set(record.id, version)
        }
      } else if (record.event === 'cancelled') {
        if (!cache.shown.has(record.id)) {
          cache.written.delete(record.id)
          cache.cancelled.add(record.id)
        }
      } else if (record.event === undefined) {
        cache.cancelled.delete(record.id)
        cache.written.set(record.id, record)
        if (record.delivered === true) indexShown(record)
      }
    }
    cache.count = records.length
    return cache
  }
  const pairMessages = (a, b) => [...pairRecords(a, b).shown.values()]

  function passiveResultsOf(sessionId) {
    if (!rt.isBotSession?.(sessionId)) return []
    const to = rt.selfOf(sessionId)
    const bot = rt.botOf(to)
    if (!bot) return []
    const roomId = sessionRoomId(state, to, sessionId)
    const room = roomId === undefined ? undefined : rt.roomOf(roomId)
    const taskRoom = rt.taskOwners?.get(sessionId)?.roomId
    if (roomId !== undefined && !room?.members.includes(to)) return []
    if (taskRoom !== undefined && !rt.roomOf(taskRoom)?.members.includes(to)) return []
    const address = returnAddress(bot, sessionId, roomId)
    if (addressedSession(rt, to, address) !== sessionId) return []
    const items = []
    for (const from of Object.keys(state.bots ?? {})) {
      if (from === to) continue
      const book = pairBook(from, to)
      if (!pairCache.has(book) && typeof rt.ledger.hasBook === 'function' && !rt.ledger.hasBook(book)) continue
      const cache = pairRecords(from, to)
      for (const [id, mark] of cache.passiveResults) {
        const record = cache.shown.get(id)
        if (record?.from !== from || record.to !== to || record.role !== 'reply' || !/^W\d+$/i.test(record.workRef ?? '')
          || !sameConversation(state, to, mark.sessionId, sessionId)) continue
        const item = { record, mark, book }
        items.push({ ...item, read: cache.passiveReads.has(id) && cache.passiveReads.get(id) === passiveResultVersion(item) })
      }
    }
    return items.sort((a, b) => a.mark.time - b.mark.time || a.record.id.localeCompare(b.record.id))
  }

  async function markPassiveResultRead(sessionId, ref, version) {
    const current = currentPassiveResult(rt, sessionId, ref, version)
    if (!current) return false
    if (!current.read) {
      rt.ledger.append(current.book, { event: 'passive-result-read', id: current.record.id, to: current.record.to, deliverySessionId: current.mark.sessionId, resultVersion: version, time: Date.now() })
    }
    try { await rt.ledger.written(current.book); return true } catch { return false }
  }

  function dropBotLedgers(botId) {
    if (typeof botId !== 'string' || botId === '') return
    const booksToDrop = new Set([stoppedBook(botId)])
    for (const otherId of Object.keys(state.bots ?? {})) {
      if (otherId !== botId) booksToDrop.add(pairBook(botId, otherId))
    }
    for (const [book, cache] of pairCache.entries()) {
      if (cache.peers?.includes(botId)) booksToDrop.add(book)
    }
    for (const book of booksToDrop) {
      pairCache.delete(book)
      rt.ledger.drop(book)
    }
    if (Array.isArray(state.exchanges) && state.exchanges.length > 0) {
      state.exchanges = state.exchanges.filter(entry => entry?.from !== botId && entry?.to !== botId)
    }
  }

  // One-time transparent migration for teams saved before the pair ledger (#1316):
  // durably moves legacy `state.exchanges` entries into `bot/ledger/pair-*.jsonl`
  // without losing entries for books that already exist on disk, and keeps any pair's
  // entries fail-closed in `state.exchanges` if its ledger write fails.
  async function migrateLegacyExchanges() {
    if (rt.readOnly?.() !== undefined || !Array.isArray(state.exchanges) || state.exchanges.length === 0) return false
    const snapshot = state.exchanges.slice()
    const byBook = new Map()
    const migratedRefs = new Set()
    for (const entry of snapshot) {
      if (!entry || typeof entry !== 'object') {
        migratedRefs.add(entry)
        continue
      }
      const from = typeof entry.from === 'string' && entry.from !== '' ? entry.from : undefined
      const to = typeof entry.to === 'string' && entry.to !== '' ? entry.to : undefined
      if (from === undefined || to === undefined || rt.botOf(from) === undefined || rt.botOf(to) === undefined) {
        // Legacy records for deleted Bots or non-Bot senders cannot be opened as a pair chat.
        migratedRefs.add(entry)
        continue
      }
      const book = pairBook(from, to)
      let bucket = byBook.get(book)
      if (bucket === undefined) {
        bucket = []
        byBook.set(book, bucket)
      }
      bucket.push(entry)
    }
    for (const [book, entries] of byBook.entries()) {
      const ok = await rt.ledger.mergeRecords(book, entries.map(entry => ({ ...entry, delivered: true })))
      if (ok) {
        for (const entry of entries) migratedRefs.add(entry)
      }
    }
    if (migratedRefs.size === 0) return false
    const before = state.exchanges.length
    state.exchanges = state.exchanges.filter(entry => !migratedRefs.has(entry))
    return state.exchanges.length !== before
  }

  function deliveredReplyOf(fromId, toId, replyTo) {
    if (typeof fromId !== 'string' || fromId === '' || typeof replyTo !== 'string' || replyTo === '') return undefined
    if (typeof toId === 'string' && toId !== '') {
      if (rt.botOf(fromId) !== undefined && rt.botOf(toId) !== undefined) {
        const found = pairRecords(fromId, toId).replies.get(`${fromId}\u0000${toId}\u0000${replyTo}`)
        if (found !== undefined) return found
      }
      return (state.exchanges ?? []).findLast(entry => entry.from === fromId && entry.to === toId && entry.role === 'reply' && entry.replyTo === replyTo)
    }
    if (rt.botOf(fromId) !== undefined) {
      for (const otherId of Object.keys(state.bots ?? {})) {
        if (otherId === fromId) continue
        const found = pairRecords(fromId, otherId).replies.get(`${fromId}\u0000${otherId}\u0000${replyTo}`)
        if (found !== undefined) return found
      }
    }
    return (state.exchanges ?? []).findLast(entry => entry.from === fromId && entry.role === 'reply' && entry.replyTo === replyTo)
  }

  const wasReplyDelivered = (fromId, toId, replyTo) => deliveredReplyOf(fromId, toId, replyTo) !== undefined

  function deliveredFailuresOf(fromId, toId, requestId, targetSessionId, parentWork) {
    if (typeof fromId !== 'string' || typeof toId !== 'string' || typeof requestId !== 'string' || requestId === '') return []
    if (rt.botOf(fromId) === undefined || rt.botOf(toId) === undefined) return []
    const wantedWork = typeof parentWork === 'string' && parentWork !== '' ? parentWork : undefined
    const { written, failures } = pairRecords(fromId, toId)
    const marks = failures.get(requestId)
    if (marks === undefined) return []
    const matches = []
    for (const mark of marks) {
      const markWork = typeof mark.work === 'string' && mark.work !== '' ? mark.work : undefined
      if (markWork !== wantedWork) continue
      const message = written.get(mark.id)
      if (message?.from === fromId && message?.to === toId && sameConversation(state, toId, mark.sessionId, targetSessionId)) {
        matches.push({ id: mark.id, replyTo: message.replyTo, work: markWork, sessionId: mark.sessionId })
      }
    }
    return matches
  }

  const wasFailureRequestDelivered = (fromId, toId, requestId, targetSessionId, parentWork) =>
    deliveredFailuresOf(fromId, toId, requestId, targetSessionId, parentWork).length > 0

  // Roles a Bot's own action starts: each one is admission-checked against the
  // recipient's response policy before it may start a turn (bot-response-policy.js).
  const AUTOMATIC_ROLES = new Set(['request', 'reply', 'report', 'stopped', 'room', 'kickoff', 'update', 'resume', 'ask_back', 'answer', 'note', 'cancelled'])
  const senderOf = source => source.routing?.sender ?? source.senderSessionId ?? source.resultFrom ?? source.askedBy
  const isResult = (role, resultFrom) => role === 'reply' || role === 'report' || resultFrom !== undefined

  const stoppedBook = botId => `stopped-results-${botId}`
  const stoppedResult = (botId, id) => rt.ledger.records(stoppedBook(botId)).find(record => record.id === id)

  // This receipt is chat data, not inbox context. Make it durable before removing
  // the parent wait or the queued delivery that would recover it after a restart.
  async function publishStoppedResult({ fromId, toId, sessionId, exchangeId, fromName, text, workRef, reason, work, replyTo, files, length, failureRequestId, request, transferId, beforeEnqueue, roomId = sessionRoomId(state, toId, sessionId) }) {
    const book = stoppedBook(toId)
    if (stoppedResult(toId, exchangeId) === undefined) {
      rt.ledger.append(book, { id: exchangeId, sessionId, fromName, text, reason, time: Date.now(),
        ...(workRef ? { workRef } : {}), ...(roomId ? { roomId } : {}), ...(request ? { request: true } : {}), ...(transferId ? { transferId } : {}),
        ...(length !== undefined ? { files, length } : {}) })
    }
    await rt.ledger.written(book)
    beforeEnqueue?.()
    if (work !== undefined && replyTo !== undefined) {
      rt.takenWork?.(work, replyTo)
      await rt.save?.({ required: true })
      beforeEnqueue?.()
    }
    if (fromId !== undefined) {
      const { written, marks } = pairRecords(fromId, toId)
      if (written.has(exchangeId)) {
        const pair = pairBook(fromId, toId)
        if (!marks.some(mark => mark.id === exchangeId && mark.passive)) {
          rt.ledger.append(pair, { event: 'delivered', id: exchangeId, sessionId, passive: true, time: Date.now(),
            passiveReason: reason, ...(failureRequestId ? { failureRequestId } : {}), ...(work ? { work } : {}) })
        }
        await rt.ledger.written(pair)
      }
    }
  }

  function stoppedResultsOf(sessionId) {
    // A group's own Session, or one of its members' group Sessions, shows the group's
    // stopped results. Any other Session — a Bot's own chat or a background task — is a
    // Bot conversation and shows only what was stopped for that conversation.
    const room = rt.roomOf(rt.roomOwners?.get(sessionId) ?? sessionId)
      ?? rt.roomOf(sessionRoomId(state, rt.selfOf(sessionId), sessionId))
    const bot = room === undefined ? rt.botOf(rt.selfOf(sessionId)) : undefined
    const records = room !== undefined
      ? room.members.flatMap(id => rt.ledger.records(stoppedBook(id)).filter(record => record.roomId === room.id))
      : bot === undefined ? [] : rt.ledger.records(stoppedBook(bot.id)).filter(record =>
        record.roomId === undefined && sameConversation(state, bot.id, record.sessionId, sessionId))
    return records.sort((a, b) => a.time - b.time)
  }

  // The admission gate every automatic Bot-to-Bot delivery passes through (reserve in
  // bot-response-policy.js). A fresh send reserves its event; a continuation of one
  // already admitted (resumed, retried, deferred) admits inside the same task; a resend
  // reuses the routing it was first admitted with. Results are never refused outright:
  // one the policy rejects is delivered passively — recorded, the work closed, no turn.
  async function authorizeDelivery(args, { reuseRouting = false, queuedReplay, onNewReservation } = {}) {
    const { fromId, toId, role, text, roomId, fromRoomId, askedBy, exchangeId, routing, parent, event: suppliedEvent, resumed, retried, deferred } = args
    const sender = routing?.sender ?? fromId ?? args.resultFrom ?? askedBy
    const resultSenders = routing?.resultSenders ?? args.resultSenders
    const batchResult = role === 'room' && Array.isArray(resultSenders)
    if (args.abandoned === true || args.passive === true) return args
    const recipient = rt.botOf(toId)
    // `address` is queue-supplied and must never widen the policy's room.
    const room = rt.roomOf(routing?.roomId ?? roomId ?? fromRoomId)
    // A finished author can leave the roster before dispatch. Its saved ID is still
    // an author, never a human trigger. The room must still own the recipient.
    if (batchResult && (!room?.members.includes(toId) || !resultSenders.includes(sender))) {
      throw new BotResponseRefusal('left-group', recipient, rt.botOf(sender), room)
    }
    if (sender === undefined || (!batchResult && rt.botOf(sender) === undefined) || recipient === undefined) return args
    // A merged request replaces the unread copy of a delivery already admitted under
    // the same exchange: it is no new admission.
    if (args.merged === true) return args
    if (queuedReplay !== undefined) {
      const continuousCheck = rt.continuousVerifyReplay?.(queuedReplay)
      if (continuousCheck?.ok === false) {
        const err = new BotResponseRefusal(continuousCheck.reason ?? 'stale-run-reservation', recipient, rt.botOf(sender), room)
        err.continuousCheck = continuousCheck
        throw err
      }
    }
    const result = isResult(role, args.resultFrom) || routing?.result === true
    if (result) {
      const previous = stoppedResult(toId, exchangeId)
        ?? pairRecords(sender, toId).marks.find(record => record.id === exchangeId && record.passive)
      if (previous !== undefined) return { ...args, passive: true, passiveReason: previous.transferId !== undefined && previous.transferId !== args.transferId
        ? 'duplicate-event' : previous.reason ?? previous.passiveReason ?? 'not-admitted' }
    }
    const continuation = resumed === true || retried === true || deferred === true
    const reuse = args.resent === true || reuseRouting === true
    const original = queuedReplay ?? args
    const address = original.address ?? returnAddress(recipient, original.sessionId ?? rt.chatOf(toId), sessionRoomId(state, toId, original.sessionId ?? rt.chatOf(toId)))
    const queueBinding = role === 'reply' && args.transferId
      ? (args.failureNotice === true
          ? JSON.stringify([args.transferId, exchangeId, args.replyTo, args.work, original.address])
          : JSON.stringify([args.transferId, exchangeId, args.replyTo, args.work, address, fromId, toId, original.sessionId]))
      : undefined
    let decision = routing !== undefined ? rt.botResponse.permitted(routing, recipient) : undefined
    if (decision?.allow && (!continuation || reuse) && queueBinding !== undefined && !rt.botResponse.matchesQueueBinding(routing, queueBinding)) {
      decision = { allow: false, reason: 'duplicate-event' }
    }
    if (decision?.allow !== false && (routing === undefined || (continuation && !reuse))) {
      const event = suppliedEvent ?? (continuation ? `${resumed === true ? 'resume' : retried === true ? 'retry' : 'deferred'}:${exchangeId}` : `delivery:${exchangeId}`)
      // The transfer id identifies this queue entry, not other sends of the same exchange.
      // Use the saved logical scope even if the destination Session rotated on restart.
      decision = await rt.botResponse.reserve({
        sender, recipient, room, result, continuation, text, event, resultSenders,
        queueBinding, recoverQueued: queuedReplay !== undefined, onNewReservation,
        parent: routing ?? parent ?? args.taskContext,
        category: routing?.category ?? args.category,
        roomMember: routing?.roomMember ?? role === 'room',
        // A batch prompt includes earlier room lines, not just the returned result.
        reviewFix: !batchResult && (role === 'request' || role === 'room' || result) && reviewFixOf(text),
        kind: role,
      })
    }
    const admitted = decision?.routing ?? routing
    if (decision?.allow) {
      const dispatched = reuse && (decision.routing === undefined || decision.alreadyDispatched)
        ? rt.botResponse.waiting(admitted) : await rt.botResponse.claim(admitted)
      if (dispatched) return { ...args, routing: admitted }
      decision = { allow: false, reason: 'duplicate-event' }
    }
    // A result is never refused outright; it is recorded and the work closed. Say why,
    // so a stopped chain is visible instead of looking like a Bot that simply went quiet.
    if (result) return { ...args, passive: true, passiveReason: decision?.reason ?? 'not-admitted' }
  }

  // `sessionId` defaults to the recipient's own chat; group turns name its group Session.
  // `deferred`: a request the Bot already read mid-turn, handed back to answer in a
  // turn of its own; its exchange was recorded when it first arrived. `resumed` and
  // `retried` carry on a turn that a restart cut off or that wrote its tool call as
  // text (resume.js, turns.js); their exchange is recorded already too. `resent` is
  // a message a shutdown cancelled; its first send may not have been recorded.
  // `askedBy` is the member whose @mention called a group turn (groups.js).
  // `fromRoomId`: the group whose Session the sender wrote from; the reply goes back
  // to that Session (turns.js). `images` and `files` go along as image and file blocks,
  // which DSH projects for the recipient's model and tools. `length`: the whole message's
  // length when it went as a file (attachLong). `work`: the work (handoffs.js) a
  // result that came back goes on with. `merged`: a request that takes in an earlier
  // one its recipient had not read, under that one's exchange. `fromPart`: the Session
  // of the sending Bot, which a reply comes back to when that is a background part.
  async function deliver({ fromId, fromName: senderName, pairFrom, toId, sessionId, address, text, role, replyTo, roomId, audience, note, exchangeId = randomUUID(), transferId, steer = false, wake = true, afterCancel = false, deferred = false, resumed = false, retried = false, resent = false, merged = false, abandoned = false, abandonedReason, recordExchange = true, askedBy, resultRef, follows, batchKey, resumedUpstream = false, fromRoomId, fromPart, images = [], files = [], length, work, workRef, askWork, taskId, imOrigin, failureRequestId, routing, passive = false, passiveReason, resultFrom, taskContext, category, continuousRunId, continuousReservationId, beforeEnqueue }) {
    const from = rt.botOf(fromId)
    const to = rt.botOf(toId)
    if (to === undefined) throw Object.assign(new Error(`Unknown Bot ${toId}`), { delivered: false })
    let targetSessionId = sessionId ?? rt.chatOf(toId)
    const customerDelivery = rt.isCustomerPart?.(fromPart) === true || rt.isCustomerPart?.(targetSessionId) === true
    const fromName = customerDelivery ? 'Customer support' : senderName ?? from?.name ?? 'You'
    const room = rt.roomOf(roomId)
    const asker = customerDelivery || work === undefined ? undefined : rt.botOf(state.works?.[work]?.from)?.name
    const resolvedWorkRef = workRef ?? rt.workRefOf?.(role === 'reply' ? replyTo : askWork ?? work ?? exchangeId)
    // Session events reject `undefined` members, so optional fields are omitted instead.
    const source = {
      kind: SOURCE_KIND,
      form: 'relay',
      role,
      exchangeId,
      ...(transferId ? { transferId } : {}),
      senderName: fromName,
      ...(wake === false ? { silent: true } : {}),
      ...(work ? { work } : {}),
      ...(resolvedWorkRef ? { workRef: resolvedWorkRef } : {}),
      ...(askWork ? { askWork } : {}),
      ...(taskId ? { taskId } : {}),
      ...(imOrigin ? { imOrigin } : {}),
      ...(fromId ? { senderSessionId: fromId } : {}),
      ...(fromPart ? { senderPart: fromPart } : {}),
      ...(replyTo ? { replyTo } : {}),
      ...(roomId ? { roomId } : {}),
      ...(audience === 'user' ? { audience } : {}),
      ...(deferred ? { deferred: true } : {}),
      ...(resumed ? { resumed: true } : {}),
      ...(retried ? { retried: true } : {}),
      ...(askedBy ? { askedBy } : {}),
      ...(resultRef ? { resultRef } : {}),
      ...(follows ? { follows } : {}),
      ...(batchKey ? { batchKey } : {}),
      ...(resumedUpstream ? { resumedUpstream: true } : {}),
      ...(fromRoomId ? { senderRoomId: fromRoomId } : {}),
      ...(abandoned ? { abandoned: true } : {}),
      ...(routing ? { routing } : {}),
      ...(taskContext ? { taskContext } : {}),
      ...(resultFrom ? { resultFrom } : {}),
      ...(category !== undefined ? { category } : {}),
    }
    // On disk before it goes out: a message the book could not keep is not sent, so none is
    // delivered with no record of it. A resend keeps the record it has; only a merged request
    // replaces it with its added text.
    const bookPeer = fromId !== undefined && from !== undefined
      ? fromId
      : (pairFrom !== undefined && rt.botOf(pairFrom) !== undefined ? pairFrom : undefined)
    const book = bookPeer !== undefined && recordExchange && EXCHANGE_ROLES.has(role) && !deferred && !resumed && !retried ? pairBook(bookPeer, toId) : undefined
    let enqueued = false
    let wakeAttempted = false
    let externalRegistered = false
    let wroteFreshRecord = false
    let deliveredNow = true
    const ledgerMeta = book !== undefined
      ? {
          book,
          id: exchangeId,
          sessionId: targetSessionId,
          ...(typeof failureRequestId === 'string' && failureRequestId !== '' ? { failureRequestId } : {}),
          ...(typeof work === 'string' && work !== '' ? { work } : {}),
        }
      : undefined
    // A duplicate reservation is not a new policy refusal. The original delivery may
    // already have been consumed or still be waiting to dispatch.
    if (passive && passiveReason === 'duplicate-event') {
      beforeEnqueue?.()
      // A duplicate reservation alone is not a receipt for an unread peer result.
      if (role === 'reply') throw Object.assign(new Error('Peer result admission is unverified'), { code: 'bot/unresolved-return', delivered: false, receiptUnavailable: true })
      if (role === 'room') rt.roomWaiters.get(exchangeId)?.resolve({ suppressed: true })
      return exchangeId
    }
    try {
      beforeEnqueue?.()
      if (book !== undefined) {
        const alreadyWritten = pairRecords(bookPeer, toId).written.has(exchangeId)
        if (merged || !alreadyWritten) {
          rt.ledger.append(book, { id: exchangeId, from: fromId ?? 'user', to: toId, role, text, time: Date.now(), ...(resolvedWorkRef ? { workRef: resolvedWorkRef } : {}), ...(follows ? { follows } : {}), ...(length !== undefined ? { length, files } : {}), ...(replyTo ? { replyTo } : {}), ...(role === 'reply' && transferId ? { transferId } : {}), ...(audience === 'user' ? { audience } : {}), ...(roomId ? { roomId } : {}) })
          if (!merged && !alreadyWritten) wroteFreshRecord = true
          await rt.ledger.written(book)
        }
      }
      if (passive) {
        beforeEnqueue?.()
        // Room model prompts contain internal context, not the answer (which is already in the room transcript).
        const receiptName = role === 'room' ? rt.botOf(routing?.sender ?? resultFrom ?? askedBy)?.name : fromName
        await publishStoppedResult({ fromId: bookPeer, toId, sessionId: targetSessionId, exchangeId, fromName: receiptName,
          text: role === 'room' ? '' : text, workRef: resolvedWorkRef, reason: passiveReason ?? 'not-admitted', work, replyTo,
          ...(role === 'room' ? {} : { files, length }), failureRequestId, ...(role === 'reply' ? { transferId } : {}), beforeEnqueue })
        beforeEnqueue?.()
        if (role === 'room') rt.roomWaiters.get(exchangeId)?.resolve({ suppressed: true })
        rt.markDeliveryEnqueued?.(exchangeId, { fromId: bookPeer ?? fromId, runId: continuousRunId, reservationId: continuousReservationId })
        return exchangeId
      }
      await rt.ensureCapabilities(targetSessionId)
      let agent = await resolveAgent(targetSessionId)
      if (address && addressedSession(rt, toId, address) !== targetSessionId) {
        const currentTarget = addressedSession(rt, toId, address)
        const fallbackTarget = currentTarget ?? ((role === 'reply' || role === 'report') ? rt.chatOf(toId) : undefined)
        if (fallbackTarget === undefined) {
          throw Object.assign(new Error('The delivery recipient changed during admission'), { code: 'bot/unresolved-return', delivered: false })
        }
        targetSessionId = fallbackTarget
        if (ledgerMeta !== undefined) ledgerMeta.sessionId = targetSessionId
        await rt.ensureCapabilities(targetSessionId)
        agent = await resolveAgent(targetSessionId)
      }
      // A non-waking note/cancel injects model-facing context ONLY while the target is idle
      // (buffering until idle if the target is currently running, so DSH never runs an extra
      // model step or starts a spurious turn). A steered message cuts into a running turn at
      // its next step; a follow-up queues.
      const externalRoute = wake !== false && role === 'reply' && replyTo && from !== undefined && !deferred && !resumed && !retried
        ? rt.acpRouteOfSession?.(targetSessionId, to, agent) : undefined
      if (externalRoute !== undefined) source.externalPeerReceipt = randomUUID()
      const message = createUserMessage({
        content: [
          { type: 'text', text: `${customerDelivery && role === 'reply' ? '[Reply from Customer support]' : headerFor(role, fromName, room?.name, audience, note, deferred, { resumed, retried, resent, abandoned, abandonedReason, asker, workRef: resolvedWorkRef })}\n${text}` },
          ...images.map(attachment => ({ type: 'image', attachment })),
          ...files.map(attachment => ({ type: 'file', attachment })),
        ],
        source,
      })
      if (wake === false) {
        if (afterCancel && isBusyAgent(agent, targetSessionId)) await waitIdleBriefly(agent)
        beforeEnqueue?.()
        const injected = injectSilent(targetSessionId, message, agent, ledgerMeta)
        enqueued = true
        if (injected) {
          rt.markDeliveryEnqueued?.(exchangeId, { fromId: bookPeer ?? fromId, runId: continuousRunId, reservationId: continuousReservationId })
          await ctx.sessions.flush(agent.session)
        } else {
          // Buffered until idle / next pre-step: pair-ledger 'delivered' is written once flushed.
          deliveredNow = false
        }
      } else {
        beforeEnqueue?.()
        if (externalRoute !== undefined) {
          const logicalAddress = address ?? returnAddress(to, targetSessionId, sessionRoomId(state, toId, targetSessionId))
          if (addressedSession(rt, toId, logicalAddress) !== targetSessionId
            || !rt.coordination?.registerExternalReceipt({ deliveryId: exchangeId, ownerId: replyTo, botId: toId,
              address: logicalAddress, sessionId: targetSessionId, route: externalRoute,
              message: { ...message, content: redactDeep(message.content, text => rt.redactSecrets?.(text) ?? text) }, replay: resent })) {
            // Do not send a failure-reply fallback or settle an unrecorded wake.
            throw Object.assign(new Error('Could not durably register the external peer result'), { code: 'bot/unresolved-return', delivered: false, receiptUnavailable: true })
          }
          externalRegistered = true
        }
        const takenSilent = !isBusyAgent(agent, targetSessionId) && pendingSilent.has(targetSessionId)
          ? takeSilentEntries(targetSessionId)
          : []
        let woke = false
        try {
          const pendingIds = pendingMessageIds(agent)
          for (const entry of takenSilent) injectIfNotPending(agent, entry.message, pendingIds)
          // A new assignment never cuts into another assignment's actively running turn.
          wakeAttempted = true
          if (steer && !(role === 'request' && isBusyAgent(agent, targetSessionId))) agent.steer(message)
          else agent.followup(message)
          woke = true
          enqueued = true
          rt.markDeliveryEnqueued?.(exchangeId, { fromId: bookPeer ?? fromId, runId: continuousRunId, reservationId: continuousReservationId })
          await ctx.sessions.flush(agent.session)
        } catch (error) {
          // Restore silent notes only if the waking call itself never ran; once steer/followup
          // woke the turn, already-injected notes sit in the agent's inbox for that turn and
          // must not be re-buffered (which would duplicate them or collide on message.id).
          if (!woke && takenSilent.length > 0) {
            putBackSilentNotes(targetSessionId, takenSilent)
          }
          throw error
        }
        if (takenSilent.length > 0) void markSilentDelivered(takenSilent, targetSessionId)
      }
    } catch (error) {
      if (!enqueued && externalRegistered) {
        const lookup = rt.coordination.lookupExternalReceipt(exchangeId)
        if (lookup.ok && lookup.row) rt.holdExternalReceipt?.(lookup.row, 'host-enqueue-outcome-unverified')
        // The call may have entered the inbox before throwing. Do not generate a
        // second failure-notice wake for the same result.
        throw Object.assign(new Error('External result host enqueue could not be verified', { cause: error }), { code: 'bot/unresolved-return', delivered: false })
      }
      if (!enqueued && wroteFreshRecord && book !== undefined) {
        rt.ledger.append(book, { event: 'cancelled', id: exchangeId, sessionId: targetSessionId, time: Date.now() })
        await rt.ledger.written(book).catch(() => {})
      }
      if (error !== null && typeof error === 'object') {
        if (error.delivered === undefined) error.delivered = enqueued
        if (!enqueued && !wakeAttempted) error.unstarted = true
      }
      throw error
    }
    if (deliveredNow && ledgerMeta !== undefined) {
      await markSilentDelivered([{ ledger: ledgerMeta }])
    }
    return exchangeId
  }

  // A message between Bots, whole, from the Session it was delivered to: the message
  // there is its header line, then the text. `whole` is false when only the start could
  // be read (the Session is gone, or the message is past what the dialog shows).
  async function exchangeText(entry) {
    // A message of the ledger is whole there, or in its file when it went as one.
    if (entry.ledger === true && entry.files?.length > 0) return await fileText(entry.files[0]) ?? { text: headOf(entry.text, TEXT_SHOW_MAX), whole: false }
    if (entry.ledger === true) return { text: headOf(entry.text, TEXT_SHOW_MAX), whole: entry.text.length <= TEXT_SHOW_MAX }
    if (entry.length === undefined) return { text: entry.text, whole: true }
    if (entry.files?.length > 0) return await fileText(entry.files[0]) ?? { text: entry.text, whole: false }
    try {
      for await (const event of rt.eventsBackwards(entry.sessionId ?? rt.chatOf(entry.to), AbortSignal.timeout(HISTORY_TIMEOUT_MS))) {
        if (event.type !== 'user/message' || event.data?.source?.exchangeId !== entry.id) continue
        const delivered = textOf(event.data.content)
        const text = delivered.slice(delivered.indexOf('\n') + 1)
        return { text: headOf(text, TEXT_SHOW_MAX), whole: text.length <= TEXT_SHOW_MAX }
      }
    } catch (error) {
      rt.warn('ds-bot: message %s not read back: %s', entry.id, error)
    }
    return { text: entry.text, whole: false }
  }

  // A message a Bot sends past MESSAGE_INLINE_MAX goes as a DSH file: it is stored once,
  // not in every Session it reaches, and the model reads it with its file tools when it
  // needs it. Undefined when this DSH cannot store files.
  async function attachLong(text, name) {
    if (text.length <= MESSAGE_INLINE_MAX) return { text, files: [] }
    try {
      const file = await ctx.get?.('attachments')?.saveFile({ data: new TextEncoder().encode(text), name })
      if (file === undefined) return undefined
      // The file stays verbatim, so a line past what the read tool shows needs another way.
      const wide = text.split('\n').some(line => line.length > READ_LINE_MAX)
      const note = `[A long message: ${text.length} characters. Its start is below; all of it is in the attached file. Read the file before you act on it.${wide ? ` Some lines are longer than the ${READ_LINE_MAX} characters the read tool shows of a line; read those with a shell command.` : ''}]`
      return { text: `${note}\n${headOf(text, LONG_HEAD)}…`, files: [file], length: text.length }
    } catch (error) {
      rt.warn('ds-bot: long message not stored as a file: %s', error)
      return undefined
    }
  }

  // The text of a stored file, limited to what the dialogs show by default.
  async function fileText(file, maxLength = TEXT_SHOW_MAX) {
    const attachments = ctx.get?.('attachments')
    if (attachments === undefined) return undefined
    const decoder = new TextDecoder()
    let text = ''
    try {
      for await (const chunk of attachments.readFileStream(file, AbortSignal.timeout(HISTORY_TIMEOUT_MS))) {
        text += decoder.decode(chunk, { stream: true })
        if (text.length > maxLength) return { text: headOf(text, maxLength), whole: false }
      }
    } catch (error) {
      rt.warn('ds-bot: file %s not read: %s', file?.name, error)
      return undefined
    }
    text += decoder.decode()
    return { text, whole: true }
  }

  const exchangesOf = (a, b) => {
    const cache = pairRecords(a, b)
    const book = pairBook(a, b)
    return pairMessages(a, b).map((record) => {
      const kept = headOf(record.text ?? '', TEXT_KEPT)
      const { delivered: _delivered, ...rest } = record
      const mark = cache.passiveResults.get(record.id)
      const passive = mark === undefined ? {} : {
        passive: true, passiveReason: 'task-turn-limit',
        passiveRead: cache.passiveReads.has(record.id) && cache.passiveReads.get(record.id) === passiveResultVersion({ book, record, mark }),
      }
      return { ...rest, ...passive, text: kept, ...(record.length === undefined && kept.length < (record.text ?? '').length ? { length: record.text.length } : {}) }
    })
  }
  const formatExchangeRecord = (record) => {
    if (record === undefined) return undefined
    // Imported from before the ledger: as whole as it was kept then.
    if (record.sessionId !== undefined || (record.length !== undefined && !(record.files?.length > 0))) return record
    return { ...record, ledger: true }
  }
  const exchangeOf = (id, a, b) => formatExchangeRecord(pairRecords(a, b).shown.get(id))
  const exchangeById = (id) => {
    if (typeof id !== 'string' || id === '') return undefined
    for (const cache of pairCache.values()) {
      if (!Array.isArray(cache.peers) || cache.peers.length < 2) continue
      const hit = pairRecords(cache.peers[0], cache.peers[1]).shown.get(id)
      if (hit !== undefined) return formatExchangeRecord(hit)
    }
    const botIds = Object.keys(state.bots ?? {})
    for (let i = 0; i < botIds.length; i += 1) {
      for (let j = i + 1; j < botIds.length; j += 1) {
        const book = pairBook(botIds[i], botIds[j])
        if (pairCache.has(book)) continue
        if (typeof rt.ledger.hasBook === 'function' && !rt.ledger.hasBook(book)) continue
        const hit = pairRecords(botIds[i], botIds[j]).shown.get(id)
        if (hit !== undefined) return formatExchangeRecord(hit)
      }
    }
    return (state.exchanges ?? []).find(item => item?.id === id)
  }
  const anyPairRecord = (id, a, b, predicate) => {
    if (typeof id !== 'string' || id === '') return false
    if (typeof a === 'string' && a !== '' && typeof b === 'string' && b !== '') {
      const book = pairBook(a, b)
      if (pairCache.has(book) || typeof rt.ledger.hasBook !== 'function' || rt.ledger.hasBook(book)) {
        if (predicate(pairRecords(a, b))) return true
      }
    }
    for (const cache of pairCache.values()) {
      if (!Array.isArray(cache.peers) || cache.peers.length < 2) continue
      if (predicate(pairRecords(cache.peers[0], cache.peers[1]))) return true
    }
    const botIds = Object.keys(state.bots ?? {})
    for (let i = 0; i < botIds.length; i += 1) {
      for (let j = i + 1; j < botIds.length; j += 1) {
        const book = pairBook(botIds[i], botIds[j])
        if (pairCache.has(book)) continue
        if (typeof rt.ledger.hasBook === 'function' && !rt.ledger.hasBook(book)) continue
        if (predicate(pairRecords(botIds[i], botIds[j]))) return true
      }
    }
    return false
  }
  const hasExchangeRecord = (id, a, b) =>
    anyPairRecord(id, a, b, rec => rec.written.has(id) || rec.shown.has(id))
    || (state.exchanges ?? []).some(item => item?.id === id)
  const hasConfirmedExchangeRecord = (id, a, b) =>
    anyPairRecord(id, a, b, rec => rec.shown.has(id))
    || (state.exchanges ?? []).some(item => item?.id === id)
  const isExchangeCancelled = (id, a, b) =>
    anyPairRecord(id, a, b, rec => rec.cancelled.has(id) && !rec.shown.has(id))

  const flushingUnread = new Set()
  const isExactReplyIdentity = (source, exchangeId) =>
    source?.role === 'reply'
    && exchangeId !== undefined
    && (source.replyTo === exchangeId
      || source.exchangeId === `reply:${exchangeId}`
      || source.exchangeId === `late-reply:${exchangeId}`)
  const hasConflictingReplyIdentity = (source, exchangeId) => {
    if (exchangeId === undefined) return false
    if (source?.replyTo !== undefined && source.replyTo !== exchangeId) return true
    if (typeof source?.exchangeId === 'string'
      && (source.exchangeId.startsWith('reply:') || source.exchangeId.startsWith('late-reply:'))
      && source.exchangeId !== `reply:${exchangeId}`
      && source.exchangeId !== `late-reply:${exchangeId}`) {
      return true
    }
    return false
  }
  const findStrictQueuedReply = (list, workRef, exchangeId) => {
    if (!Array.isArray(list) || list.length === 0) return undefined
    if (exchangeId !== undefined) {
      const exact = list.find(item => isExactReplyIdentity(item, exchangeId))
      if (exact !== undefined) return exact
    }
    if (workRef !== undefined) {
      const refMatches = list.filter(item =>
        item?.role === 'reply'
        && sameWorkRef(item.workRef, workRef)
        && !hasConflictingReplyIdentity(item, exchangeId),
      )
      if (refMatches.length === 1) return refMatches[0]
    }
    return undefined
  }
  const isReplyInLiveInbox = (agent, liveEntry, claimedSources, workRef, exchangeId) => {
    const inboxSources = [...(agent?.inbox?.nextStep ?? []), ...(agent?.inbox?.nextTurn ?? [])]
      .map(message => message?.source)
      .filter(source => source?.kind === SOURCE_KIND)
    const liveSources = [
      liveEntry?.info,
      liveEntry?.pending,
      liveEntry?.carry?.info,
      ...(liveEntry?.claimed ?? []),
      ...(claimedSources ?? []),
      ...(liveEntry?.later ?? []).map(item => item?.info),
      ...(liveEntry?.carry?.later ?? []).map(item => item?.info),
    ].filter(source => source?.kind === SOURCE_KIND)
    const allSources = [...inboxSources, ...liveSources]
    if (exchangeId !== undefined && allSources.some(source => isExactReplyIdentity(source, exchangeId))) {
      return true
    }
    if (workRef !== undefined) {
      return allSources.some(source =>
        source?.role === 'reply'
        && sameWorkRef(source.workRef, workRef)
        && !hasConflictingReplyIdentity(source, exchangeId),
      )
    }
    return false
  }

  // Direct host-level flush for a wedged `closed_unread` child work return on a Bot's
  // own chat, waking the parent Bot directly with the reply without any LLM cron wake.
  async function flushContinuousUnread(botId, workRef, { exchangeId, toBotId } = {}) {
    const bot = rt.botOf?.(botId)
    const chatSid = rt.chatOf?.(botId)
    if (bot === undefined || chatSid === undefined) return { flushed: false, reason: 'unknown-bot' }
    if (exchangeId === undefined && workRef === undefined) return { flushed: false, reason: 'ambiguous-or-missing' }
    const externalLookup = id => rt.coordination?.lookupExternalReceipt(id) ?? { ok: true }
    const blocked = id => {
      const lookup = externalLookup(id)
      return !lookup.ok || (lookup.row !== undefined && lookup.row.status !== 'awaiting_host')
    }
    if (exchangeId !== undefined && blocked(`reply:${exchangeId}`)) {
      return { flushed: false, reason: 'external-peer-receipt', exchangeId: `reply:${exchangeId}` }
    }
    const lockKey = `${botId}\u0000${exchangeId ?? normalizeWorkRef(workRef) ?? workRef}`
    if (flushingUnread.has(lockKey)) return { flushed: false, pendingInInbox: true, reason: 'in-flight' }
    flushingUnread.add(lockKey)
    try {
      const agent = await rt.resolveAgent?.(chatSid).catch(() => undefined)
      const liveEntry = rt.live?.get(chatSid)
      const claimedSources = rt.claimedOf?.(chatSid)
      if (isReplyInLiveInbox(agent, liveEntry, claimedSources, workRef, exchangeId)) {
        return { flushed: false, pendingInInbox: true, reason: 'already-in-inbox' }
      }
      const queued = rt.unreadOf?.(chatSid) ?? []
      const match = findStrictQueuedReply(queued, workRef, exchangeId)
      if (match !== undefined) {
        if (blocked(match.exchangeId)) return { flushed: false, reason: 'external-peer-receipt', exchangeId: match.exchangeId }
        // A restored ordinary work reply with a retained owner must acquire its
        // transfer on the original row, not by deleting the ownership evidence.
        if (match.transferId === undefined && match.replyTo && match.exchangeId === `reply:${match.replyTo}`
          && match.routing === undefined && !match.passive && !match.deferred && !match.resumed && !match.retried
          && rt.closedWorkOf?.(match.replyTo) !== undefined) {
          if (match.toId !== botId || (toBotId !== undefined && match.fromId !== toBotId)) return { flushed: false, reason: 'ambiguous-or-missing' }
          await rt.deliver(match)
          return { flushed: true, source: 'unread-queue', exchangeId: match.exchangeId }
        }
        rt.forgetDelivery?.(match.exchangeId, match.routing?.key)
        try {
          await rt.deliver({
            ...match,
            toId: botId,
            sessionId: chatSid,
            resent: true,
            deferred: false,
            recordExchange: false,
          })
        } catch (error) {
          if (error?.delivered === false) rt.restoreDelivery?.(chatSid, match)
          throw error
        }
        return { flushed: true, source: 'unread-queue', exchangeId: match.exchangeId }
      }
      const ledgerReply = exchangeId !== undefined && toBotId !== undefined
        ? deliveredReplyOf(toBotId, botId, exchangeId)
        : undefined
      if (ledgerReply === undefined) {
        return { flushed: false, reason: 'ambiguous-or-missing' }
      }
      if (blocked(`reply:${exchangeId}`)) return { flushed: false, reason: 'external-peer-receipt', exchangeId: `reply:${exchangeId}` }
      const peer = rt.botOf?.(toBotId)
      const deliveredId = await rt.deliver({
        fromId: toBotId,
        ...(peer?.name ? { fromName: peer.name } : { fromName: 'DS Bot' }),
        toId: botId,
        sessionId: chatSid,
        role: 'reply',
        replyTo: exchangeId,
        exchangeId: `reply:${exchangeId}`,
        ...(workRef !== undefined ? { workRef } : {}),
        resent: true,
        recordExchange: false,
        text: ledgerReply.text ?? '',
      })
      return { flushed: true, source: 'pair-ledger', exchangeId: deliveredId }
    } finally {
      flushingUnread.delete(lockKey)
    }
  }

  Object.assign(rt, {
    resolveAgent, authorizeDelivery, deliver, flushSilentNotes, takeSilentNotes, takeSilentEntries, putBackSilentNotes,
    markSilentDelivered, moveSilentNotes, restoreSilentNotes, injectSilent, dropBotLedgers,
    migrateLegacyExchanges, exchangeText, attachLong, fileText, exchangesOf, exchangeOf, exchangeById, stoppedResultsOf, stoppedResult, publishStoppedResult, hasExchangeRecord, hasConfirmedExchangeRecord, isExchangeCancelled,
    deliveredReplyOf, wasReplyDelivered, deliveredFailuresOf, wasFailureRequestDelivered,
    passiveResultsOf, markPassiveResultRead,
    flushContinuousUnread, flushUnreadWork: flushContinuousUnread, findContinuousQueuedReply: findStrictQueuedReply,
  })
}
