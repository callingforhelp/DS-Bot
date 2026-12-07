// Resume: Bot work that DeepSeek Harness dropped when it closed or restarted. DSH closes
// a turn it never finished as interrupted when the Session next opens, and a clean
// shutdown also cancels the messages still waiting in a Session's inbox; nothing would
// ever run either again, and whoever waited for them was not told. DS Bot notes each
// running Bot turn and each message it delivers until a turn takes it up, in
// inflight.json; what is still noted at the next start is picked up once.
//
// A turn that ends while DS Bot is not watching it (the plugin reloaded, DSH went on)
// is settled from the Session's durable log: an answer that was produced goes to the Bot
// that waits for it, and an outcome that cannot be read is said to be unknown. The
// request itself is never sent again there.
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { HISTORY_TIMEOUT_MS, isWorkTool, MESSAGE_INLINE_MAX, SOURCE_KIND, STEER_CUT } from './constants.js'
import { eventMatchesReceipt, receiptKeyOf } from './coordination.js'
import { replaceFile } from './files.js'
import { redactDeep } from './secrets.js'
import { stripOwnName } from './groups.js'
import { answerSender, cutOffText, failureLine, turnFailure } from './turns.js'
import { textOf } from './text.js'
import { addressedSession, isActiveTask, isMissingSessionError, ownChatSessions, returnAddress, sameConversation, sessionRoomId, threadCurrentOfPart, threadOfPart } from './threads.js'
import { BotResponseRefusal } from './bot-response-policy.js'

// Long enough for DSH to finish opening its workspaces after a start.
export const RESUME_DELAY_MS = 3000

export const resumeText = record => [
  'DeepSeek Harness restarted while you were working on this, so your last turn stopped before it finished.',
  record.approval ? `You were waiting for the user's approval to run ${record.approval.tool || 'a tool'}${record.approval.reason ? ` (${record.approval.reason})` : ''}; that request is gone, so ask again if you still need it.` : '',
  'Check what is already done (files, commands, messages) before you repeat anything, then finish the task and give your reply.',
].filter(Boolean).join(' ')

// The turns of a Session's durable log, each with the exchanges it took up, what it
// said and how it ended.
export function turnsOf(events) {
  const turns = []
  let current
  for (const event of events) {
    if (event.type === 'turn/start') {
      current = { turn: event.data?.turn, took: [], messages: {}, messageSeqs: {}, texts: [], toolCount: 0, reason: undefined, end: undefined }
      turns.push(current)
      continue
    }
    if (current === undefined) continue
    if (event.type === 'step/start') {
      current.stepFrom = current.texts.length
      continue
    }
    if (event.type === 'tool/call' || event.type === 'tool/ptc-dispatch-start') {
      if (isWorkTool(String(event.data?.name ?? ''))) current.toolCount += 1
      const callId = event.data?.subCallId ?? event.data?.callId
      if (callId) (current.unconfirmedCalls ??= new Set()).add(callId)
      continue
    }
    if (event.type === 'tool/result' || event.type === 'tool/ptc-dispatch') {
      const callId = event.data?.subCallId ?? event.data?.callId ?? event.data?.message?.toolCallId
      if (callId) current.unconfirmedCalls?.delete(callId)
      continue
    }
    if (event.type === 'user/message') {
      const source = event.data?.source
      if (source?.exchangeId !== undefined) {
        current.took.push(source)
        // What the message held, for handing it back when its turn completed and no
        // deferred delivery made it: text, and the attachments it carried.
        current.messages[source.exchangeId] = { content: event.data?.content }
        if (event.seq !== undefined) current.messageSeqs[source.exchangeId] = event.seq
      }
      // A turn resumed across a part switch carries steered requests in source.joined
      // ({ info, text }[]) instead of separate user/message events.
      if (Array.isArray(source?.joined)) {
        for (const item of source.joined) {
          const info = item?.info
          if (info?.exchangeId === undefined) continue
          current.took.push(info)
          if (current.messages[info.exchangeId] === undefined) {
            current.messages[info.exchangeId] = { text: typeof item.text === 'string' ? item.text : '' }
          }
          if (event.seq !== undefined && current.messageSeqs[info.exchangeId] === undefined) {
            current.messageSeqs[info.exchangeId] = event.seq
          }
        }
      }
      continue
    }
    if (event.type === 'assistant/message') {
      const text = textOf(event.data?.message?.content)
      if (text !== '') current.texts.push(text)
      continue
    }
    if (event.type === 'turn/end') {
      current.reason = event.data?.reason
      current.end = event.seq
    }
  }
  return turns
}

const isSteerCutTurn = turn => turn?.reason?.kind === 'aborted'
  && turn.reason.reason?.kind === 'hook'
  && turn.reason.reason?.reason === STEER_CUT

function chainSteerCuts(turns, startAt) {
  let found = turns[startAt]
  let next = startAt + 1
  // A steer cut lands inside a step's model call, so the cut turn's last step left
  // an interrupted draft: texts before the last step/start stay, the rest is a
  // fragment the continuation replaces.
  const finished = turn => turn.texts.slice(0, turn.stepFrom ?? turn.texts.length)
  while (isSteerCutTurn(found) && next < turns.length) {
    const follow = turns[next]
    const kept = finished(found)
    found = {
      ...follow,
      took: [...found.took, ...follow.took],
      messages: { ...found.messages, ...follow.messages },
      messageSeqs: { ...found.messageSeqs, ...follow.messageSeqs },
      texts: [...kept, ...follow.texts],
      toolCount: (found.toolCount ?? 0) + (follow.toolCount ?? 0),
      stepFrom: kept.length + (follow.stepFrom ?? follow.texts.length),
    }
    next += 1
  }
  return isSteerCutTurn(found) ? { ...found, texts: finished(found), reason: undefined } : found
}

// The last turn that took up an exchange: what it said and how it ended. A turn cut
// by a user steer keeps going in the turn that starts right after it, so the reason
// that counts is the continuation's.
export function turnOf(events, exchangeId) {
  const turns = turnsOf(events)
  for (let at = turns.length - 1; at >= 0; at -= 1) {
    if (!turns[at].took.some(source => source.exchangeId === exchangeId)) continue
    return chainSteerCuts(turns, at)
  }
  return undefined
}

function findRecordedTurn(events, record) {
  if (!Array.isArray(events) || events.length === 0) return undefined
  if (record?.trigger?.exchangeId !== undefined) {
    const byExchange = turnOf(events, record.trigger.exchangeId)
    if (byExchange !== undefined) return byExchange
  }
  const turns = turnsOf(events)
  if (typeof record?.turn === 'number') {
    for (let at = turns.length - 1; at >= 0; at -= 1) {
      if (turns[at].turn !== record.turn) continue
      const found = chainSteerCuts(turns, at)
      // An explicit turn number can recover a legacy record without a receipt, but
      // not one whose receipt identifies a different exchange.
      if (record.roomId === undefined && record.trigger?.exchangeId !== undefined && found.took.length > 0
        && !found.took.some(source => source.exchangeId === record.trigger.exchangeId)) return undefined
      return found
    }
    return undefined
  }
  // A legacy trigger is not evidence that the last, unrelated turn was its turn.
  if (record?.roomId === undefined && record?.trigger?.exchangeId !== undefined) return undefined
  return turns.length > 0 ? chainSteerCuts(turns, turns.length - 1) : undefined
}

// Whether a Session already holds the answer to an exchange.
export function answeredIn(events, exchangeId) {
  return events.some(event => event.type === 'user/message' && event.data?.source?.replyTo === exchangeId)
}

// The trigger fields a resumed turn needs to answer the same sender.
const triggerOf = info => ({
  role: info.role,
  ...(info.exchangeId ? { exchangeId: info.exchangeId } : {}),
  ...(info.senderSessionId ? { senderSessionId: info.senderSessionId } : {}),
  ...(info.senderPart ? { senderPart: info.senderPart } : {}),
  ...(info.roomId ? { roomId: info.roomId } : {}),
  ...(info.work ? { work: info.work } : {}),
  ...(info.workRef ? { workRef: info.workRef } : {}),
  ...(info.askWork ? { askWork: info.askWork } : {}),
  ...(info.audience ? { audience: info.audience } : {}),
  ...(info.askedBy ? { askedBy: info.askedBy } : {}),
  ...(info.batchKey ? { batchKey: info.batchKey } : {}),
  ...(info.resumedUpstream ? { resumedUpstream: true } : {}),
  ...(info.resultRef ? { resultRef: info.resultRef } : {}),
  ...(info.replyTo ? { replyTo: info.replyTo } : {}),
  ...(info.senderRoomId ? { senderRoomId: info.senderRoomId } : {}),
})

export function install(rt) {
  const { ctx, home } = rt
  const file = join(home, 'inflight.json')
  const coord = rt.coordination
  let startupExternal = coord?.listExternalReceipts?.() ?? []
  rt.externalReceiptConversation = receipt => {
    const dest = addressedSession(rt, receipt.botId, receipt.address)
    return dest !== undefined && sameConversation(rt.state, receipt.botId, receipt.payload.sessionId, dest) ? dest : undefined
  }
  rt.externalReceiptReader = (receipt, reader, row) => {
    if (typeof reader !== 'string' || reader === '') return false
    const registered = receipt.payload.sessionId
    const belongs = sid => sameConversation(rt.state, receipt.botId, registered, sid)
    if (row && !belongs(row.sessionId)) return false
    const current = rt.externalReceiptConversation(receipt)
    return reader === registered || reader === current
      || (row !== undefined && belongs(reader) && receiptParts(row.args, row.sessionId, current).includes(reader))
  }
  rt.externalReceiptTarget = (receipt, actualRoute) => {
    const dest = rt.externalReceiptConversation(receipt)
    if (dest === undefined) return undefined
    if ((actualRoute ?? rt.acpRouteOfSession?.(dest, rt.botOf(receipt.botId))) !== receipt.payload.route) return undefined
    if (rt.closedWorkOf?.(receipt.ownerId)?.status === 'cancelled') return undefined
    const parent = receipt.payload.message?.source?.work
    if (parent && (rt.closedWorkOf?.(parent) !== undefined || ['paused', 'need_input'].includes(rt.workStateOf?.(parent)))) return undefined
    return dest
  }
  rt.holdExternalReceipt = (receipt, reason, options) => {
    if (!coord?.holdExternalReceipt?.(receipt.deliveryId, reason, options)) return
    rt.noteFailure?.({ level: 'warn', source: 'delivery', code: 'EXTERNAL_PEER_RECEIPT_HELD',
      text: `Peer result ${receipt.deliveryId} has no verified CLI prompt receipt (${reason}). It was not repeated.`,
      sessionId: receipt.payload.sessionId })
  }
  rt.observeExternalReceiptRoute = (sessionId, provider) => {
    const botId = rt.selfOf?.(sessionId)
    if (botId === undefined || typeof provider !== 'string') return
    for (const receipt of coord?.listExternalReceipts?.(botId) ?? []) {
      if (['pending', 'sent'].includes(receipt.status) && receipt.payload.route !== provider
        && rt.externalReceiptConversation(receipt) === sessionId) {
        rt.holdExternalReceipt(receipt, 'effective-prompt-route-changed')
      }
    }
  }
  const externalMatchesArgs = (receipt, args) => receipt !== undefined && receipt.deliveryId === args?.exchangeId
    && receipt.botId === args?.toId && receipt.ownerId === args?.replyTo && args?.role === 'reply'
    && (receipt.payload.transferId ?? receipt.payload.message?.source?.transferId ?? receipt.payload.marker) === args.transferId
    && (receipt.payload.message === undefined || (receipt.payload.message.source?.senderSessionId === args.fromId
      && receiptKeyOf(receipt.payload.message.source) === receiptKeyOf(args)))
  const lookupExternal = exchangeId => coord === undefined ? { ok: true } : coord.lookupExternalReceipt(exchangeId)
  const lookupExternalForArgs = args => args?.role === 'reply' ? lookupExternal(args.exchangeId) : { ok: true }
  const externalForArgs = (args, lookup) => lookup.ok && externalMatchesArgs(lookup.row, args) ? lookup.row : undefined
  const peerIdentityOf = args => ({ fromId: args.fromId, toId: args.toId, replyTo: args.replyTo })
  const externalIdentity = (args, lookup) => externalForArgs(args, lookup) ? { transferId: args.transferId, peer: peerIdentityOf(args) } : {}
  const samePeer = (args, peer) => peer === undefined || (args.fromId === peer.fromId && args.toId === peer.toId && args.replyTo === peer.replyTo)
  const readPeer = peer => peer && ['fromId', 'toId', 'replyTo'].every(key => typeof peer[key] === 'string')
    ? { fromId: peer.fromId, toId: peer.toId, replyTo: peer.replyTo } : undefined
  const externalSuppressesReplay = receipt => receipt !== undefined && receipt.status !== 'awaiting_host'

  // What the last run left; loaded from coordination.sqlite (importing legacy inflight.json if needed).
  let interrupted = coord?.loadInitialState?.() ?? { turns: {}, queued: {}, silent: {}, obligations: [] }
  let recoveringTurns = interrupted.turns

  /** @type {Record<string, {botId:string, roomId?:string, turn?:number, since:number, trigger?:any, approval?:{tool:string, reason:string}, resumed?:boolean, unverified?:boolean}>} */
  let turns = {}
  // A new delivery can persist before recovery runs; it must keep the old queue.
  /** @type {Record<string, {at:number, args:any}[]>} deliveries no turn has taken up, by Session */
  let queued = interrupted.queued
  /** @type {Record<string, {message:any, ledger?:any}[]>} buffered silent notices awaiting idle flush */
  let silent = interrupted.silent
  let writing = Promise.resolve()
  let activeWrite = null
  let stopped = false
  let latest
  let due = false
  rt.flushInflight = () => activeWrite
  const persist = () => {
    // Only the host that saves the team runs its work again.
    if (stopped || rt.readOnly() !== undefined) return
    const gen = coord?.currentGen?.() ?? 0
    const mergedTurns = { ...recoveringTurns, ...turns }
    latest = JSON.stringify({
      ...(gen > 0 ? { _coordGen: gen } : {}),
      turns: mergedTurns,
      queued,
      ...(Object.keys(silent).length > 0 ? { silent } : {}),
    })
    // One write waits at a time and takes the latest notes, so a busy round does not
    // write the file once per change.
    if (due) return
    due = true
    // Atomic temp + replaceFile (with Windows retry) so the compatibility mirror
    // never leaves a torn inflight.json on disk.
    const nextWrite = writing.then(async () => {
      due = false
      const snapshot = latest
      const temp = `${file}.${process.pid}.tmp`
      await mkdir(home, { recursive: true })
      try {
        await writeFile(temp, snapshot, 'utf8')
        await replaceFile(temp, file)
        coord?.noteMirrorWritten?.(snapshot)
      } catch (error) {
        await unlink(temp).catch(() => {})
        throw error
      }
    }).catch(error => rt.warn('ds-bot: noting running turns failed: %s', error))
    writing = nextWrite
    activeWrite = nextWrite
    nextWrite.finally(() => {
      if (activeWrite === nextWrite) activeWrite = null
    })
  }
  const noteSilent = (sessionId, entries) => {
    if (stopped || rt.readOnly() !== undefined) return
    if (typeof sessionId !== 'string' || sessionId === '') return
    const next = { ...silent }
    if (!Array.isArray(entries) || entries.length === 0) {
      if (!(sessionId in next)) return
      delete next[sessionId]
    } else {
      next[sessionId] = entries.map(entry => ({ message: entry.message, ...(entry.ledger ? { ledger: entry.ledger } : {}) }))
    }
    silent = next
    coord?.replaceSessionSilent?.(sessionId, next[sessionId])
    persist()
  }
  rt.noteSilent = noteSilent
  const update = (id, change) => {
    if (stopped || rt.readOnly() !== undefined) return
    const next = change(turns[id])
    if (next === turns[id]) return
    turns = { ...turns }
    if (next === undefined) delete turns[id]
    else turns[id] = next
    coord?.upsertTurn?.(id, next)
    persist()
  }
  // `expected` ({ receiptKey, sessionId }) limits a consumed settlement to the delivery that
  // was actually read, in memory and in the durable row: a reply or another recipient's
  // request reusing the exchange id is left alone (W122-01).
  const forgetQueued = (exchangeId, routingKey, { consumed = false, expected } = {}) => {
    if (!stopped && rt.readOnly() === undefined) {
      if (consumed === true) coord?.markDeliveryConsumed?.(exchangeId, expected)
      else if (coord && !coord.removeDelivery?.(exchangeId, expected) && expected !== undefined) return false
    } else if (!consumed && expected !== undefined) return false
    for (const [sessionId, list] of Object.entries(queued)) {
      const at = list.findIndex(item => item.args.exchangeId === exchangeId && (routingKey === undefined || item.args.routing?.key === routingKey)
        && (expected === undefined || (receiptKeyOf(item.args) === expected.receiptKey && (expected.sessionId === undefined || sessionId === expected.sessionId)
          && (expected.transferId === undefined || (item.args.transferId ?? null) === expected.transferId) && samePeer(item.args, expected.peer))))
      if (at === -1) continue
      const rest = list.toSpliced(at, 1)
      queued = { ...queued }
      if (rest.length === 0) delete queued[sessionId]
      else queued[sessionId] = rest
      persist()
      return true
    }
    return true
  }
  const forgetTaskStartDeliveries = (taskId) => {
    if (typeof taskId !== 'string' || taskId === '') return
    if (!stopped && rt.readOnly() === undefined) coord?.removeTaskStartDeliveries?.(taskId)
    let changed = false
    const next = { ...queued }
    for (const [sessionId, list] of Object.entries(next)) {
      const kept = list.filter(item => !(item.args?.taskId === taskId && item.args?.role === 'task'))
      if (kept.length === list.length) continue
      changed = true
      if (kept.length === 0) delete next[sessionId]
      else next[sessionId] = kept
    }
    if (changed) {
      queued = next
      persist()
    }
  }
  const forgetWorkDeliveries = (workId) => {
    if (typeof workId !== 'string' || workId === '') return
    if (!stopped && rt.readOnly() === undefined) coord?.removeWorkDeliveries?.(workId)
    let changed = false
    const next = { ...queued }
    for (const [sessionId, list] of Object.entries(next)) {
      const kept = list.filter(item => item.args?.exchangeId !== workId && item.args?.work !== workId && item.args?.askWork !== workId)
      if (kept.length === list.length) continue
      changed = true
      if (kept.length === 0) delete next[sessionId]
      else next[sessionId] = kept
    }
    if (changed) {
      queued = next
      persist()
    }
  }

  const inferAddress = (args) => {
    if (args.address && typeof args.address === 'object') return args.address
    if ((args.role === 'task' || args.role === 'task-followup') && typeof args.taskId === 'string' && args.taskId !== '') {
      return { taskId: args.taskId }
    }
    if (args.role === 'room' && args.deferred !== true && typeof args.roomId === 'string' && args.roomId !== '' && rt.roomOf(args.roomId) !== undefined) {
      return { roomId: args.roomId }
    }
    return undefined
  }

  const deliver = rt.deliver
  // Deliveries on their way right now, by Session and exchangeId. A deferred delivery is
  // one request handed back for a turn of its own; the normal path and a restart
  // recovery can both reach it, and the later caller waits for the one already going.
  // A failed delivery leaves the note (the next start sends it again) but not this
  // entry, so a retry in this run really sends it.
  const sending = new Map()
  // A repeat delivery that failed after its admission keeps the routing it was admitted
  // with, so retrying it does not count the same work against the policy twice.
  const failed = new Map()
  const unavailable = () => Object.assign(new Error('External result receipt lookup unavailable; held without another wake'), { code: 'bot/unresolved-return', delivered: false, receiptUnavailable: true })
  const sameReplyRow = (row, sessionId, args) => row?.sessionId === sessionId
    && receiptKeyOf(row.args) === receiptKeyOf(args) && row.args?.transferId === args.transferId && samePeer(row.args, peerIdentityOf(args))
    && row.args.work === args.work && row.args.text === args.text
    && (args.address === undefined || JSON.stringify(row.args.address) === JSON.stringify(args.address))
  // An identityless legacy reply is still owned by its original unread row. Only
  // a matching completed work in its known conversation may acquire an identity.
  const legacyReplyMatches = (row, sessionId, args) => {
    const original = row?.args
    if (!original || row.status !== 'queued' || row.sessionId !== sessionId || original.role !== 'reply'
      || original.transferId !== undefined || original.routing !== undefined || original.passive || original.wake === false
      || original.deferred || original.resumed || original.retried || original.exchangeId !== `reply:${original.replyTo}`
      || !original.replyTo || !original.fromId || !original.toId || !original.workRef) return false
    const owner = rt.closedWorkOf?.(original.replyTo)
    if (owner?.id !== original.replyTo || owner.status !== 'closed' || owner.from !== original.toId
      || owner.to !== original.fromId || owner.ref !== original.workRef) return false
    const bot = rt.botOf(original.toId)
    const scope = bot && replayPartAddress(bot, sessionId, sessionRoomId(rt.state, original.toId, sessionId))
    if (!scope || addressedSession(rt, original.toId, scope) !== sessionId || rt.selfOf(sessionId) !== original.toId
      || !isDeepStrictEqual(args.address, scope) || (original.address !== undefined && !isDeepStrictEqual(original.address, scope))
      || (original.sessionId !== undefined && original.sessionId !== sessionId)
      || receiptParts(original, sessionId, sessionId).some(sid => sid !== sessionId)) return false
    const payload = value => JSON.parse(JSON.stringify({ ...value, transferId: undefined, address: undefined, beforeEnqueue: undefined }))
    return isDeepStrictEqual(payload(original), payload(args))
  }
  const legacyUnverified = (sessionId) => {
    rt.noteFailure?.({ level: 'warn', source: 'delivery', code: 'LEGACY_REPLY_UNVERIFIED',
      text: 'The original unread reply remains saved; its legacy delivery identity could not be verified.', sessionId })
    return unavailable()
  }
  const verifyLegacyReply = async (row, sessionId, args) => {
    if (!legacyReplyMatches(row, sessionId, args)) throw legacyUnverified(sessionId)
    const receipt = lookupExternalForArgs(args)
    if (!receipt.ok || receipt.row !== undefined) throw legacyUnverified(sessionId)
    const agent = await rt.resolveAgent(sessionId)
    const history = await rt.readSessionEvidence(sessionId, AbortSignal.timeout(HISTORY_TIMEOUT_MS))
    const mentions = source => receiptSourcesOf(source).some(info => info.exchangeId === args.exchangeId)
    if (history.status !== 'ok' || history.events.some(event => event.type === 'user/message' && mentions(event.data?.source))
      || [...(agent?.inbox?.nextStep ?? []), ...(agent?.inbox?.nextTurn ?? [])].some(message => mentions(message.source))
      || (rt.claimedOf?.(sessionId) ?? []).some(mentions) || isTaken(row.args, sessionId, sessionId) || hasPendingObligationFor(row.args)
      || rt.deliveredReplyOf?.(args.fromId, args.toId, args.replyTo)?.id === args.exchangeId
      || !legacyReplyMatches(row, sessionId, args)) throw legacyUnverified(sessionId)
  }
  // A queue write must precede any admission. For replies, never certify a write
  // that failed or update a different transfer's row after an await.
  const saveDeliveryNote = (sessionId, args, at, { update = false, legacyReply } = {}) => {
    const { beforeEnqueue: _beforeEnqueue, ...saved } = args
    if (args.role === 'reply') {
      if (stopped || rt.readOnly() !== undefined) throw unavailable()
      const found = lookupRow(args.exchangeId)
      if (legacyReply !== undefined) {
        const receipt = lookupExternalForArgs(args)
        if (!coord || !found.ok || !isDeepStrictEqual(found.row, legacyReply) || !legacyReplyMatches(found.row, sessionId, args)
          || !receipt.ok || receipt.row !== undefined) throw legacyUnverified(sessionId)
      } else if (!found.ok || (update && !sameReplyRow(found.row, sessionId, args))
        || (!update && found.row && !args.deferred && !args.resumed && !args.retried && !sameReplyRow(found.row, sessionId, args))) throw unavailable()
      if (coord) {
        try { if (!coord.upsertDelivery(sessionId, saved, at, legacyReply)) throw unavailable() }
        catch (cause) { throw Object.assign(legacyReply === undefined ? unavailable() : legacyUnverified(sessionId), { cause }) }
      }
    } else coord?.upsertDelivery?.(sessionId, saved, at)
    const waiting = queued[sessionId] ?? []
    const idx = waiting.findIndex(item => item.args?.exchangeId === args.exchangeId)
    const note = { at, args: saved }
    queued = { ...queued, [sessionId]: idx === -1 ? [...waiting, note] : waiting.with(idx, note) }
    persist()
  }
  const checkReplyAuthority = (sessionId, args, { replay = false } = {}) => {
    const lookup = lookupExternalForArgs(args)
    if (!lookup.ok || externalSuppressesReplay(lookup.row)
      || (lookup.row && !externalMatchesArgs(lookup.row, args))) throw unavailable()
    if (args.role === 'reply') {
      const found = lookupRow(args.exchangeId)
      if (stopped || rt.readOnly() !== undefined || !found.ok || !sameReplyRow(found.row, sessionId, args)
        || found.row.status === 'held' || (!replay && found.row.status === 'consumed' && !args.deferred && !args.resumed && !args.retried)) throw unavailable()
    }
  }
  const releaseUnstartedReply = async (reservation, sessionId, args, at) => {
    if (!reservation || stopped || rt.readOnly() !== undefined) return
    try {
      // Do not leave a saved queue pointing to a reservation we have released.
      // If the write is unavailable, retain the exact bound admission instead.
      const found = lookupRow(args.exchangeId)
      if (!found.ok) throw unavailable()
      if (sameReplyRow(found.row, sessionId, args) && found.row.args.routing?.key === reservation.routing.key) {
        const { routing: _routing, ...original } = found.row.args
        saveDeliveryNote(sessionId, original, at, { update: true })
      }
      return await rt.botResponse.release(reservation.routing, { queueBinding: reservation.binding, required: true })
    } catch (error) {
      rt.warn('ds-bot: retaining a peer reply admission for recovery: %s', error)
    }
  }
  rt.deliver = async (args) => {
    const address = inferAddress(args)
    const noted = { ...args, exchangeId: args.exchangeId ?? randomUUID(), transferId: args.transferId ?? randomUUID(), ...(address !== undefined ? { address } : {}) }
    const externalLookup = lookupExternalForArgs(noted)
    if (externalLookup.ok && externalSuppressesReplay(externalLookup.row)) {
      const receipt = externalLookup.row
      const found = lookupRow(noted.exchangeId)
      if (!found.ok || (found.row && !externalMatchesArgs(receipt, found.row.args))
        || (args.transferId !== undefined && args.transferId !== (receipt.payload.transferId ?? receipt.payload.message?.source?.transferId ?? receipt.payload.marker))
        || receipt.botId !== noted.toId || receipt.ownerId !== noted.replyTo) {
        throw Object.assign(new Error('External result receipt identity does not match'), { code: 'bot/unresolved-return', delivered: false })
      }
      if (receipt.payload.hostSessionId === undefined || (found.row && !rt.externalReceiptReader(receipt, receipt.payload.hostSessionId, found.row))) {
        throw Object.assign(new Error('External result host receipt is unverified; held without another wake'), { code: 'bot/unresolved-return', delivered: false })
      }
      return noted.exchangeId
    }
    // Non-waking silent notices (note_bot, cancel_work, stop_bot) do not open turns, so
    // they must never enter inflight `queued` (would inflate unread counts and resend as work).
    if (noted.wake === false) {
      if (!externalLookup.ok) throw unavailable()
      return deliver(noted)
    }
    let sessionId = address !== undefined
      ? addressedSession(rt, noted.toId, address)
      : (noted.sessionId ?? rt.chatOf(noted.toId))
    if (address !== undefined && sessionId === undefined && canFallbackReturnToForeground(noted.role)) {
      const fg = rt.chatOf(noted.toId)
      if (fg !== undefined) {
        if (address.roomId !== undefined) noted.imOrigin = undefined
        noted.address = { foreground: true }
        sessionId = fg
      }
    }
    if (address !== undefined && sessionId === undefined) {
      rt.noteFailure?.({
        level: 'warn',
        source: 'delivery',
        code: 'RETURN_UNRESOLVED',
        text: 'The delivery was not sent: its target task or group is no longer active.',
        bot: rt.botOf(noted.toId)?.name,
      })
      throw Object.assign(new Error('The delivery has no active recipient'), { code: 'bot/unresolved-return', delivered: false })
    }
    if (address !== undefined) noted.sessionId = sessionId
    if (noted.role === 'reply' && rt.botOf(noted.toId) && noted.address === undefined && !noted.deferred && !noted.resumed && !noted.retried) {
      const scope = replayPartAddress(rt.botOf(noted.toId), sessionId, sessionRoomId(rt.state, noted.toId, sessionId))
      if (scope !== undefined) noted.address = scope
    }
    const repeat = noted.deferred === true && noted.resent !== true
    if (repeat && noted.role === 'reply' && args.transferId === undefined) {
      const previous = queued[sessionId]?.find(item => item.args.exchangeId === noted.exchangeId && item.args.role === noted.role
        && samePeer(item.args, peerIdentityOf(noted)) && item.args.work === noted.work && item.args.text === noted.text)
      if (previous?.args.transferId) noted.transferId = previous.args.transferId
    }
    const sendKey = `${sessionId}\u0000${noted.exchangeId}`
    const key = repeat && noted.role === 'reply' ? `${sendKey}\u0000deferred-reply` : sendKey
    if (repeat && noted.role === 'reply') {
      const original = sending.get(sendKey)
      if (original !== undefined) {
        if (original.args.role !== 'reply' || !samePeer(original.args, peerIdentityOf(noted)) || original.args.work !== noted.work) throw unavailable()
        // A recipient may defer a result before the originating send's flush returns.
        // Wait for that send to finish, but admit the handback as its own continuation.
        await original.run.catch(() => {})
        return rt.deliver(args)
      }
    }
    const freshResult = (noted.role === 'reply' || noted.role === 'report' || noted.resultFrom !== undefined || noted.routing?.result === true)
      && !noted.deferred && !noted.resumed && !noted.retried
    if (repeat || freshResult) {
      const running = sending.get(key)
      if (running !== undefined) {
        if (noted.role === 'reply' && (running.args.role !== 'reply' || !samePeer(running.args, peerIdentityOf(noted))
          || running.args.work !== noted.work || running.args.text !== noted.text
          || (args.transferId !== undefined && running.args.transferId !== args.transferId))) throw unavailable()
        if (running.legacyReply && (args.transferId !== undefined || !legacyReplyMatches(running.legacyReply, sessionId, noted))) throw legacyUnverified(sessionId)
        return running.run
      }
    }
    const existing = freshResult && noted.role === 'reply' ? lookupRow(noted.exchangeId) : undefined
    if (existing && !existing.ok) throw unavailable()
    const legacyReply = existing?.ok && existing.row?.args?.role === 'reply' && existing.row.args.transferId === undefined ? existing.row : undefined
    if (legacyReply && args.transferId !== undefined) throw legacyUnverified(sessionId)
    if (freshResult && externalLookup.ok && legacyReply === undefined) {
      const alreadyQueued = queued[sessionId]?.find(item => item.args?.exchangeId === noted.exchangeId
        && item.args.fromId === noted.fromId && item.args.toId === noted.toId && item.args.role === noted.role
        && item.args.replyTo === noted.replyTo && item.args.work === noted.work
        && (noted.address === undefined || JSON.stringify(item.args.address) === JSON.stringify(noted.address))
        && (args.transferId === undefined || (item.args.transferId === args.transferId && item.args.text === noted.text))
        && (item.args.routing !== undefined || item.args.passive === true))
      if (alreadyQueued) {
        if (noted.role === 'reply') {
          const found = lookupRow(noted.exchangeId)
          if (!found.ok || !sameReplyRow(found.row, sessionId, alreadyQueued.args)) throw unavailable()
        }
        return noted.exchangeId
      }
      if (noted.role === 'reply' && noted.replyTo !== undefined) {
        const delivered = rt.deliveredReplyOf?.(noted.fromId, noted.toId, noted.replyTo)
        if (delivered?.id === noted.exchangeId) {
          if (args.transferId !== undefined && delivered.transferId !== args.transferId) throw unavailable()
          return noted.exchangeId
        }
      }
    }
    const run = (async () => {
      // The response-policy gate every automatic delivery passes through. A refusal is
      // not queued at all; a refused result goes as a passive record that closes its work
      // without a turn. A repeat of one that failed after it was admitted reuses that
      // admission instead of burning a second event for the same delivery.
      // Committed synchronously to coordination.sqlite before the admission wait, so the
      // obligation is visible to unreadOf (batch liveness, room reports) while the policy
      // gate runs, and a turn taking it up or a crash mid-send never loses track of it.
      const at = Date.now()
      if (legacyReply !== undefined) await verifyLegacyReply(legacyReply, sessionId, noted)
      saveDeliveryNote(sessionId, noted, at, { legacyReply })
      const reply = noted.role === 'reply'
      const guard = () => {
        checkReplyAuthority(sessionId, noted)
        noted.beforeEnqueue?.()
      }
      if (!externalLookup.ok || (reply && externalLookup.row && !externalMatchesArgs(externalLookup.row, noted))) throw unavailable()
      if (reply) checkReplyAuthority(sessionId, noted)
      const retryRouting = repeat ? failed.get(key) : undefined
      let authorized, reservation
      try {
        authorized = await rt.authorizeDelivery(
          retryRouting !== undefined ? { ...noted, routing: retryRouting } : noted,
          { reuseRouting: retryRouting !== undefined, onNewReservation: (routing, binding) => { reservation = { routing, binding } } },
        )
      } catch (error) {
        if (reply) {
          await releaseUnstartedReply(reservation, sessionId, noted, at)
          throw Object.assign(unavailable(), { cause: error })
        }
        forgetQueued(noted.exchangeId, (retryRouting ?? noted.routing)?.key)
        if (retryRouting !== undefined && error instanceof BotResponseRefusal) failed.delete(key)
        throw error
      }
      if (authorized === undefined) throw new BotResponseRefusal('duplicate-event', rt.botOf(noted.toId), rt.botOf(noted.fromId ?? noted.askedBy), rt.roomOf(noted.roomId ?? noted.fromRoomId))
      try {
        if (reply) checkReplyAuthority(sessionId, noted)
        if (authorized.routing !== undefined || authorized.passive === true) {
          if (reply) saveDeliveryNote(sessionId, authorized, at, { update: true })
          else if (authorized.passive === true) rt.restoreDelivery(sessionId, authorized)
          else if ((queued[sessionId] ?? []).some(item => item.args?.exchangeId === noted.exchangeId)) saveDeliveryNote(sessionId, { ...noted, routing: authorized.routing }, at)
          if (authorized.routing !== undefined) noted.routing = authorized.routing
        }
        const outgoing = authorized.passive === true ? authorized : noted
        const result = await deliver(reply ? { ...outgoing, beforeEnqueue: guard } : outgoing)
        if (authorized.passive === true) {
          if (reply) {
            checkReplyAuthority(sessionId, noted)
            if (!forgetQueued(noted.exchangeId, noted.routing?.key, { expected: { sessionId, receiptKey: receiptKeyOf(noted), transferId: noted.transferId, peer: peerIdentityOf(noted) } })) throw unavailable()
          } else forgetQueued(noted.exchangeId, noted.routing?.key)
          if (repeat) failed.delete(key)
        }
        return result
      } catch (error) {
        if (reply && (error?.receiptUnavailable === true || error?.unstarted === true) && error.delivered !== true) {
          if (await releaseUnstartedReply(reservation, sessionId, noted, at)) {
            if (repeat) failed.delete(key)
            if (noted.routing?.key === reservation.routing.key) delete noted.routing
          }
          if (error?.receiptUnavailable === true) throw error
        }
        if (authorized.passive === true) {
          // Recovery owns this result now; a failure notice must not wake a new turn.
          throw Object.assign(new Error('Could not save the stopped result', { cause: error }), { delivered: true })
        }
        // Drop deliveries whose Bot is gone or whose target task/group closed permanently.
        if (rt.botOf(noted.toId) === undefined || (error?.code === 'bot/unresolved-return' && error.receiptUnavailable !== true)) {
          if (repeat) failed.delete(key)
          forgetQueued(noted.exchangeId, noted.routing?.key)
        } else if (repeat && noted.routing !== undefined) {
          failed.set(key, noted.routing)
        }
        throw error
      }
    })()
    // The reservation is made before the first admission await can yield. A duplicate
    // repeat therefore shares authorization, delivery and failure instead of starting
    // a second admission for the same exchange.
    if (repeat || freshResult) {
      const sendingEntry = { run, args: noted, legacyReply }
      sending.set(key, sendingEntry)
      const done = () => { if (sending.get(key) === sendingEntry) sending.delete(key) }
      run.then(done, done)
    }
    return run
  }

  // What a Session was sent and no turn has read yet.
  rt.unreadOf = sessionId => (queued[sessionId] ?? []).map(item => item.args)
  // A result originally queued on a native route can reach ACP before intake.
  // Require the exact existing unread delivery and its transfer identity; do
  // not turn historical native messages or a new work request into receipts.
  rt.prepareMovedExternalReceipt = (sessionId, message, agent) => {
    const source = message?.source
    if (!message?.id || source?.kind !== SOURCE_KIND || source.role !== 'reply' || source.silent
      || source.deferred || source.resumed || source.retried || !source.replyTo || !source.transferId || source.externalPeerReceipt) return message
    const botId = rt.selfOf(sessionId)
    const bot = rt.botOf(botId)
    const route = rt.acpRouteOfSession?.(sessionId, bot, agent)
    if (!route) return message
    const match = Object.entries(queued).flatMap(([sid, items]) => items.map(item => ({ sid, args: item.args })))
      .find(({ args }) => args?.toId === botId && args.exchangeId === source.exchangeId && args.replyTo === source.replyTo
        && args.fromId === source.senderSessionId && args.transferId === source.transferId && args.role === 'reply' && args.wake !== false
        && !args.deferred && !args.resumed && !args.retried)
    if (!match || !sameConversation(rt.state, botId, match.sid, sessionId)) return message
    const address = match.args.address ?? returnAddress(bot, match.sid, sessionRoomId(rt.state, botId, match.sid))
    if (addressedSession(rt, botId, address) !== sessionId) return message
    const lookup = lookupExternal(source.exchangeId)
    if (!lookup.ok) throw new Error('Could not verify the transferred external peer result')
    const previous = lookup.row
    const marked = { ...message, role: 'user', source: { ...source, externalPeerReceipt: source.transferId } }
    if (previous && previous.payload.marker === source.transferId && previous.payload.messageId === message.id) return marked
    if (!coord.registerExternalReceipt({ deliveryId: source.exchangeId, ownerId: source.replyTo, botId, address, sessionId, route,
      message: { ...marked, content: redactDeep(marked.content, text => rt.redactSecrets?.(text) ?? text) },
      replay: previous?.status === 'awaiting_host' && previous.payload.marker === source.transferId })) {
      throw new Error('Could not durably register the transferred external peer result')
    }
    return marked
  }
  // Called while the model-selection owner still holds every part's maintenance
  // lock. Register its unread native peer messages before the new route can
  // claim them. The existing inbox and delivery row remain their only queue.
  rt.prepareQueuedExternalReceipts = async bot => {
    for (const sid of new Set([...ownChatSessions(bot), ...rt.groupSessionsOf(bot.id)])) {
      let agent
      try { agent = await rt.resolveAgent(sid) } catch (error) {
        if (isMissingSessionError(error)) continue
        throw error
      }
      if (!rt.acpRouteOfSession?.(sid, bot, agent)) continue
      for (const message of [...(agent.inbox?.nextStep ?? []), ...(agent.inbox?.nextTurn ?? [])]) {
        rt.prepareMovedExternalReceipt(sid, message, agent)
      }
    }
  }
  rt.markDeliveryEnqueued = (exchangeId, continuousCtx) => {
    if (typeof exchangeId !== 'string' || exchangeId === '') return
    if (!stopped && rt.readOnly() === undefined) coord?.markDeliveryEnqueued?.(exchangeId)
    for (const [sessionId, list] of Object.entries(queued)) {
      const at = list.findIndex(item => item.args?.exchangeId === exchangeId)
      if (at === -1) continue
      if (list[at].status !== 'enqueued') {
        queued = { ...queued, [sessionId]: list.with(at, { ...list[at], status: 'enqueued' }) }
      }
      break
    }
    rt.continuousMarkDispatchEnqueued?.(continuousCtx?.fromId, {
      ...(continuousCtx?.reservationId ? { reservationId: continuousCtx.reservationId } : {}),
      ...(continuousCtx?.runId ? { runId: continuousCtx.runId } : {}),
      exchangeId,
    })
  }
  rt.forgetDelivery = forgetQueued
  rt.forgetTaskStartDeliveries = forgetTaskStartDeliveries
  rt.restoreDelivery = (sessionId, args) => {
    if (sessionId === undefined || args?.exchangeId === undefined) return
    const at = Date.now()
    const waiting = queued[sessionId] ?? []
    const idx = waiting.findIndex(item => item.args?.exchangeId === args.exchangeId)
    const note = { at, args }
    queued = { ...queued, [sessionId]: idx === -1 ? [...waiting, note] : waiting.with(idx, note) }
    coord?.upsertDelivery?.(sessionId, args, at)
    persist()
  }
  rt.forgetWorkDeliveries = forgetWorkDeliveries
  rt.hasPendingRecovery = sessionId => Object.hasOwn(recoveringTurns, sessionId) || Object.hasOwn(turns, sessionId)
    || (queued[sessionId]?.length ?? 0) > 0
  // A model change may carry unread queued inputs into its next part. An
  // unresolved interrupted turn or a running recovery pass still owns its route.
  rt.hasPendingTurnRecovery = sessionId => activeKeptWorks !== undefined
    || Object.hasOwn(recoveringTurns, sessionId) || Object.hasOwn(turns, sessionId)
  rt.hasPendingTaskReport = taskId => Object.values(queued).some(list => Array.isArray(list)
    && list.some(item => item?.args?.role === 'task-report' && item.args.taskId === taskId))
    || (!rt.isTaskSettling?.(taskId) && coord?.hasPendingObligation?.(`task-report:${taskId}`) === true)

  // Messages currently being withdrawn by the host (hold, closed-request, or
  // post-receipt cleanup) must not trigger the discard listener to erase their
  // durable delivery rows.
  const withdrawingInboxMessages = new Set()
  // Withdrawal obligations. A message withdrawn from a Session's inbox is only gone once a
  // flush that STARTED after its removal succeeds. Each obligation names the exchange (not
  // just the Session) and carries a generation, so
  //  - after a restart, which restores the last persisted inbox, the stale copy is removed
  //    again before that Session is flushed (CM-9DCF-02);
  //  - an older flush finishing never acknowledges a newer withdrawal (W99-01);
  //  - a Session that cannot be resolved, or whose flush fails, stays owed (W99-02).
  // They are journaled to a small file before the first flush is awaited; a journal that
  // cannot be written is reported to the caller, which then must not settle the delivery
  // row (W99-03).
  const pendingFlushFile = join(home, 'withdrawal-flushes.json')
  /** @type {Map<string, {session?: any, items: Map<string, {exchangeId?: string, receiptKey?: string, legacy?: boolean, gen: number}>}>} */
  const withdrawalObligations = new Map()
  // A receipt observed during a store outage has no verified destination yet.
  // Keep it separate from inbox withdrawals until its reading part is verified.
  const uncheckedReceipts = new Map()
  const receiptEvidenceKey = info => JSON.stringify([receiptKeyOf(info), info.transferId, info.externalPeerReceipt, info.senderSessionId, info.replyTo])
  const rememberUnchecked = (receipt) => {
    uncheckedReceipts.set(JSON.stringify([receipt.reader, receipt.receiptKey, receipt.externalSource && receiptEvidenceKey(receipt.externalSource)]), receipt)
  }
  const hasWithdrawals = () => withdrawalObligations.size > 0 || uncheckedReceipts.size > 0
  let obligationGen = 0
  const obligationKey = item => `${item.exchangeId ?? ''}\u0000${item.receiptKey ?? ''}${item.legacy ? '\u0000legacy' : ''}`
  const addObligation = (sid, session, item) => {
    const entry = withdrawalObligations.get(sid) ?? { items: new Map() }
    if (session !== undefined) entry.session = session
    obligationGen += 1
    const key = obligationKey(item)
    const settle = item.settle ?? entry.items.get(key)?.settle
    entry.items.set(key, { ...item, ...(settle !== undefined ? { settle } : {}), gen: obligationGen })
    withdrawalObligations.set(sid, entry)
  }
  // A read receipt whose row could not be settled yet (its cleanup was not recorded) leaves
  // the settlement with the obligation: the journal carries it, and the row becomes
  // `consumed` as soon as the last owed Session of the exchange has flushed (W99-03). The
  // settlement names the receipt it belongs to (key and recipient): a row that has since
  // moved on to another reply or recipient is never consumed by it (W122-01).
  const sameReceipt = (item, key) => (item.receiptKey ?? '') === (key ?? '')
  const attachSettle = (exchangeId, settle) => {
    const parts = []
    for (const [sid, entry] of withdrawalObligations) {
      const item = entry.items.get(obligationKey({ exchangeId, receiptKey: settle.receiptKey }))
      if (item !== undefined) {
        item.settle = settle
        parts.push(sid)
      }
    }
    return parts
  }
  const detachSettle = (exchangeId, receiptKey) => {
    for (const [sid, entry] of withdrawalObligations) {
      for (const [key, item] of entry.items) {
        if (item.exchangeId !== exchangeId || item.settle === undefined || !sameReceipt(item, receiptKey)) continue
        if (item.flushed === true) entry.items.delete(key)
        else delete item.settle
      }
      if (entry.items.size === 0) withdrawalObligations.delete(sid)
    }
  }
  // The delivery row as the durable table has it now (the in-memory list only without one):
  // `{ ok: false }` means it could not be read, which is not the same as no row (W127-01).
  const lookupRow = (exchangeId) => {
    if (typeof coord?.lookupDelivery === 'function') return coord.lookupDelivery(exchangeId)
    if (typeof coord?.listAllDeliveries === 'function') {
      const row = coord.listAllDeliveries().find(entry => entry.exchangeId === exchangeId)
      return { ok: true, row: row === undefined ? undefined : { sessionId: row.sessionId, args: row.args, status: row.status } }
    }
    for (const [sid, list] of Object.entries(queued)) {
      const item = Array.isArray(list) ? list.find(entry => entry?.args?.exchangeId === exchangeId) : undefined
      if (item !== undefined) return { ok: true, row: { sessionId: sid, args: item.args, status: item.status ?? 'queued' } }
    }
    return { ok: true, row: undefined }
  }
  // True once the exchange needs nothing more: the row was consumed, was never this
  // receipt's, or is gone. False while the matching row is still pending after the write,
  // or cannot be read, so the settlement stays on record and is tried again.
  const settleExchange = (exchangeId, senderSessionId, { receiptKey, sessionId, transferId, peer } = {}) => {
    const found = lookupRow(exchangeId)
    if (!found.ok) return false
    const row = found.row
    if (row === undefined) return true
    if (!receiptKey) return false
    if (receiptKeyOf(row.args) !== receiptKey || (transferId !== undefined && row.args.transferId !== transferId) || !samePeer(row.args, peer)) return true
    if (!sessionId) return false
    if (row.sessionId !== sessionId) return true
    const externalLookup = lookupExternalForArgs(row.args)
    if (!externalLookup.ok) return false
    const external = externalForArgs(row.args, externalLookup)
    if (external && (external.payload.hostSessionId === undefined || !rt.externalReceiptReader(external, external.payload.hostSessionId, row))) return false
    // Continuous accounting follows the sender, when one is known; the settlement does not.
    forgetQueued(exchangeId, undefined, { consumed: true, expected: { receiptKey, sessionId, transferId, peer } })
    const reservation = coord?.getContinuousExchange?.(exchangeId)
    if (senderSessionId && row.args.fromId === senderSessionId && (!reservation || (
      reservation.state === 'consumed' && reservation.botId === senderSessionId && reservation.toBotId === row.args.toId
    ))) {
      const runId = reservation?.runId ?? row.args.continuousRunId
      const reservationId = reservation?.reservationId ?? row.args.continuousReservationId
      rt.continuousMarkDispatchEnqueued?.(senderSessionId, { exchangeId, runId, reservationId })
      rt.continuousRetireReplay?.(senderSessionId, reservationId, runId, exchangeId)
    }
    if (coord === undefined || rt.readOnly() !== undefined) return true
    const after = lookupRow(exchangeId)
    if (!after.ok) return false
    return after.row?.status !== 'queued' && after.row?.status !== 'enqueued'
  }
  // The one settlement operation: confirm the matching row durably, or journal the settlement
  // (receipt key + recipient, already flushed) under `holdSid` and retry it. Live receipts,
  // cold-history receipts and replayed obligations all end here (W99-03).
  const settleOrHold = (holdSid, exchangeId, { receiptKey, sessionId, senderSessionId, transferId, peer } = {}) => {
    if (settleExchange(exchangeId, senderSessionId, { receiptKey, sessionId, transferId, peer })) return true
    addObligation(holdSid, undefined, {
      exchangeId,
      receiptKey,
      flushed: true,
      ...(transferId !== undefined ? { transferId } : {}),
      ...(peer !== undefined ? { peer } : {}),
      settle: { ...(senderSessionId !== undefined ? { senderSessionId } : {}), receiptKey, sessionId, ...(transferId !== undefined ? { transferId } : {}), ...(peer !== undefined ? { peer } : {}) },
    })
    persistObligations().catch(error => rt.warn?.('ds-bot: noting the unfinished settlement failed: %s', error))
    scheduleWithdrawalFlushRetry()
    return false
  }
  // Settles every receipt whose owed Sessions have all flushed, before the journal drops it;
  // false while one of them could not be durably settled.
  const completeSettles = () => {
    const groups = new Map()
    for (const [sid, entry] of withdrawalObligations) {
      for (const item of entry.items.values()) {
        if (item.exchangeId === undefined) continue
        const key = `${item.exchangeId}\u0000${item.receiptKey ?? ''}`
        const group = groups.get(key) ?? { exchangeId: item.exchangeId, receiptKey: item.receiptKey, settle: undefined, done: true, sids: new Set() }
        group.sids.add(sid)
        if (item.settle !== undefined) group.settle = item.settle
        if (item.flushed !== true) group.done = false
        groups.set(key, group)
      }
    }
    let allSettled = true
    for (const group of groups.values()) {
      if (group.settle === undefined || !group.done) continue
      const receiptKey = group.settle.receiptKey ?? group.receiptKey
      if (!receiptKey) {
        allSettled = false
        continue
      }
      const found = lookupRow(group.exchangeId)
      if (!found.ok) {
        allSettled = false
        continue
      }
      let sessionId = group.settle.sessionId
      const row = found.row
      if (row && receiptKeyOf(row.args) === receiptKey
        && (group.settle.transferId === undefined || row.args.transferId === group.settle.transferId) && samePeer(row.args, group.settle.peer)) {
        const dest = resolveReplayTarget(row.sessionId, row.args)?.sessionId
        if (sessionId === undefined) {
          const parts = receiptParts(row.args, row.sessionId, dest)
          if (![...group.sids].every(sid => parts.includes(sid))) {
            allSettled = false
            continue
          }
          sessionId = row.sessionId
        }
        // A previously empty receipt part can acquire a copy during a sibling's
        // flush. Recheck every part synchronously with the final settlement.
        if (row.sessionId === sessionId) {
          const externalLookup = lookupExternalForArgs(row.args)
          const external = externalForArgs(row.args, externalLookup)
          if (!externalLookup.ok || (external && !rt.externalReceiptReader(external, external.payload.hostSessionId, row))) {
            allSettled = false
            continue
          }
          const before = obligationGen
          removeLiveCopies(row.args, sessionId, dest, undefined, externalLookup)
          if (before !== obligationGen) {
            attachSettle(group.exchangeId, { ...group.settle, receiptKey, sessionId })
            allSettled = false
            continue
          }
        }
      }
      if (settleExchange(group.exchangeId, group.settle.senderSessionId, { receiptKey, sessionId, transferId: group.settle.transferId, peer: group.settle.peer })) detachSettle(group.exchangeId, group.receiptKey)
      else allSettled = false
    }
    return allSettled
  }
  try {
    const saved = JSON.parse(readFileSync(pendingFlushFile, 'utf8'))
    if (Array.isArray(saved)) {
      // An older file listed only Session ids: flush them, with nothing known to remove.
      for (const sid of saved) if (typeof sid === 'string' && sid !== '') addObligation(sid, undefined, { legacy: true })
    } else if (saved && typeof saved === 'object' && saved.sessions && typeof saved.sessions === 'object') {
      for (const receipt of Array.isArray(saved.uncheckedReceipts) ? saved.uncheckedReceipts : []) {
        if (typeof receipt?.reader === 'string' && typeof receipt.exchangeId === 'string' && typeof receipt.receiptKey === 'string') rememberUnchecked(receipt)
      }
      for (const [sid, items] of Object.entries(saved.sessions)) {
        if (typeof sid !== 'string' || sid === '' || !Array.isArray(items)) continue
        if (items.length === 0) addObligation(sid, undefined, { legacy: true })
        for (const item of items) {
          if (typeof item?.exchangeId === 'string' && item.exchangeId !== '') {
            addObligation(sid, undefined, {
              exchangeId: item.exchangeId,
              receiptKey: typeof item.receiptKey === 'string' ? item.receiptKey : (typeof item.settle?.receiptKey === 'string' ? item.settle.receiptKey : undefined),
              ...(typeof item.transferId === 'string' ? { transferId: item.transferId } : {}),
              ...(readPeer(item.peer) !== undefined ? { peer: readPeer(item.peer) } : {}),
              // The sender only matters to Continuous accounting; the settlement itself is the
              // receipt (key and recipient), kept whether or not a sender was recorded (W130-02).
              ...(item.settle !== null && typeof item.settle === 'object'
                ? { settle: {
                    ...(typeof item.settle.senderSessionId === 'string' ? { senderSessionId: item.settle.senderSessionId } : {}),
                    receiptKey: typeof item.settle.receiptKey === 'string' ? item.settle.receiptKey : undefined,
                    sessionId: typeof item.settle.sessionId === 'string' ? item.settle.sessionId : undefined,
                    ...(typeof item.settle.transferId === 'string' ? { transferId: item.settle.transferId } : {}),
                    ...(readPeer(item.settle.peer) !== undefined ? { peer: readPeer(item.settle.peer) } : {}),
                  } }
                : {}),
            })
          }
          else addObligation(sid, undefined, { legacy: true })
        }
      }
    }
  } catch {
    // No file, or an unreadable one: there is nothing to retry.
  }
  let journalWrite = Promise.resolve()
  // Resolves once the journal matches what is owed now; rejects when it cannot be written,
  // and a later write still goes ahead.
  const persistObligations = () => {
    if (stopped || rt.readOnly() !== undefined) return Promise.resolve()
    const sessions = {}
    for (const [sid, entry] of withdrawalObligations) {
      sessions[sid] = [...entry.items.values()].map(item => (item.legacy ? { legacy: true } : { exchangeId: item.exchangeId, receiptKey: item.receiptKey, ...(item.transferId !== undefined ? { transferId: item.transferId } : {}), ...(item.peer !== undefined ? { peer: item.peer } : {}), ...(item.settle !== undefined ? { settle: item.settle } : {}) }))
    }
    const unchecked = [...uncheckedReceipts.values()]
    const empty = !hasWithdrawals()
    const run = journalWrite.then(async () => {
      if (empty) {
        await unlink(pendingFlushFile).catch((error) => { if (error?.code !== 'ENOENT') throw error })
        return
      }
      const temp = `${pendingFlushFile}.${process.pid}.tmp`
      await mkdir(home, { recursive: true })
      try {
        await writeFile(temp, JSON.stringify({ version: 2, sessions, ...(unchecked.length ? { uncheckedReceipts: unchecked } : {}) }), 'utf8')
        await replaceFile(temp, pendingFlushFile)
      } catch (error) {
        await unlink(temp).catch(() => {})
        throw error
      }
    })
    journalWrite = run.catch(() => {})
    return run
  }
  let withdrawalFlushTimer
  let withdrawalRetryAttempts = 0
  const liveAgentOf = (sid) => {
    const registry = ctx.get?.('agents') ?? ctx.agents
    return registry?.get?.(sid)
  }
  const copyMatches = (message, item) => {
    const source = message?.source
    if (source?.exchangeId !== item.exchangeId || (item.settle && !item.receiptKey)) return false
    if (item.transferId !== undefined && source.transferId !== item.transferId) return false
    if (item.peer !== undefined && (source.senderSessionId !== item.peer.fromId || source.replyTo !== item.peer.replyTo)) return false
    return source.role === undefined || item.receiptKey === undefined || receiptKeyOf(source) === item.receiptKey
  }
  // What a legacy (bare Session id) obligation owes is not recorded: rebuild it from the
  // durable delivery rows. A copy whose row says consumed or held is withdrawn; a copy whose row is
  // still pending stays; a copy whose row cannot be read at all makes the answer unknown.
  const legacyCopies = (agent) => {
    const owed = []
    let unknown = false
    const messages = [...(agent?.inbox?.nextStep ?? []), ...(agent?.inbox?.nextTurn ?? [])]
      .filter(message => message?.source?.kind === SOURCE_KIND && message.source.exchangeId)
    if (messages.length === 0) return { owed, unknown }
    if (coord === undefined || coord.hadInitialReadFailure?.() === true || typeof coord.listAllDeliveries !== 'function') return { owed, unknown: true }
    const rows = new Map(coord.listAllDeliveries().map(row => [row.exchangeId, row]))
    for (const message of messages) {
      const row = rows.get(message.source.exchangeId)
      if (row === undefined) {
        unknown = true
        continue
      }
      const identity = { exchangeId: row.exchangeId, receiptKey: receiptKeyOf(row.args) }
      if (!copyMatches(message, identity)) continue
      // Every status the delivery table knows: a consumed, held or cancelled row owes the
      // withdrawal, a queued or enqueued one is still wanted, anything else is not understood.
      if (row.status === 'consumed' || row.status === 'held' || row.status === 'cancelled') owed.push(message)
      else if (row.status !== 'queued' && row.status !== 'enqueued') unknown = true
    }
    return { owed, unknown }
  }
  const copiesOwed = (agent, items) => {
    const legacy = items.some(item => item.legacy) ? legacyCopies(agent) : { owed: [], unknown: false }
    const doomed = new Set(legacy.owed)
    for (const message of [...(agent?.inbox?.nextStep ?? []), ...(agent?.inbox?.nextTurn ?? [])]) {
      if (items.some(item => !item.legacy && copyMatches(message, item))) doomed.add(message)
    }
    return { doomed, unknown: legacy.unknown }
  }
  const removeInboxCopies = (agent, items) => {
    let changed = false
    const { doomed, unknown } = copiesOwed(agent, items)
    for (const message of doomed) {
      for (const item of items) {
        if (item.flushed && (item.legacy || copyMatches(message, item))) item.flushed = false
      }
      if (message?.id !== undefined) withdrawingInboxMessages.add(message.id)
      try {
        if (agent.inbox?.remove?.(message.id)) changed = true
      } finally {
        if (message?.id !== undefined) withdrawingInboxMessages.delete(message.id)
      }
    }
    // A copy that is still queued after its removal is still runnable: nothing may flush
    // the Session as if it were gone (CM-9DCF-01).
    // By receipt identity, not object identity: a replacement message is still a copy.
    const after = copiesOwed(agent, items)
    return { changed, unknown: unknown || after.unknown, remaining: after.doomed.size > 0 }
  }
  // One flush at a time per Session; the generation it covers is read at the moment it starts.
  const flushChains = new Map()
  const resolveOwedAgent = async (sid) => {
    try {
      return { agent: liveAgentOf(sid) ?? await rt.resolveAgent(sid) }
    } catch (error) {
      rt.warn?.('ds-bot: resolving %s to flush its withdrawn messages failed: %s', sid, error)
      return { failed: true }
    }
  }
  const flushOnce = async (sid) => {
    const entry = withdrawalObligations.get(sid)
    if (entry === undefined) return true
    // Only settlements are left (every copy was flushed away already): nothing to flush.
    if ([...entry.items.values()].every(item => item.flushed === true)) return completeSettles()
    if (typeof ctx.sessions?.flush !== 'function') {
      rt.warn?.('ds-bot: no session flush is available for %s yet', sid)
      return false
    }
    const resolved = await resolveOwedAgent(sid)
    if (resolved.failed) return false
    const agent = resolved.agent
    entry.agent = agent
    const session = agent?.session ?? entry.session
    if (session === undefined) {
      rt.warn?.('ds-bot: %s is not available to flush its withdrawn messages yet', sid)
      return false
    }
    // A restored inbox holds what was already read or withdrawn: take it out again first.
    const stripped = removeInboxCopies(agent, [...entry.items.values()])
    if (stripped.unknown || stripped.remaining) {
      rt.warn?.('ds-bot: cannot tell which messages %s still owes, or one could not be removed; keeping its flush on record', sid)
      return false
    }
    const coveredThrough = obligationGen
    try {
      await ctx.sessions.flush(session)
    } catch (error) {
      rt.warn?.('ds-bot: flushing withdrawn messages for %s failed: %s', sid, error)
      return false
    }
    // A flush can yield to an inbox insertion, including one on a previously
    // flushed sibling. Such a part owes a new removal and a subsequent flush.
    let clean = true
    for (const [part, owed] of withdrawalObligations) {
      const live = liveAgentOf(part) ?? owed.agent ?? (part === sid ? agent : undefined)
      for (const item of owed.items.values()) {
        const left = copiesOwed(live, [item])
        if (left.unknown || left.doomed.size) {
          item.flushed = false
          clean = false
        }
      }
    }
    if (!clean) return false
    const current = withdrawalObligations.get(sid)
    if (current !== undefined) {
      for (const [key, item] of current.items) {
        if (item.gen > coveredThrough) continue
        if (item.settle !== undefined) item.flushed = true
        else current.items.delete(key)
      }
      if (current.items.size === 0) withdrawalObligations.delete(sid)
    }
    return completeSettles()
  }
  const flushSession = (sid) => {
    const run = (flushChains.get(sid) ?? Promise.resolve()).then(() => flushOnce(sid))
    flushChains.set(sid, run.catch(() => {}))
    return run
  }
  const flushPendingWithdrawals = async () => {
    if (stopped || rt.readOnly() !== undefined || !hasWithdrawals()) return true
    for (const [key, receipt] of [...uncheckedReceipts]) {
      const found = lookupRow(receipt.exchangeId)
      if (!found.ok) continue
      const row = found.row
      if (receipt.externalSource !== undefined) {
        uncheckedReceipts.delete(key)
        noteReceipt(receipt.reader, receipt.externalSource, { liveRead: false })
        continue
      }
      if (row && receiptKeyOf(row.args) === receipt.receiptKey) {
        const lookup = lookupExternalForArgs(row.args)
        if (!lookup.ok) continue
        const dest = resolveReplayTarget(row.sessionId, row.args)?.sessionId
        // Older journal entries lack the transfer/peer/marker evidence needed by
        // an external receipt. They can only certify an ordinary host read.
        if (!externalForArgs(row.args, lookup) && receiptParts(row.args, row.sessionId, dest).includes(receipt.reader)) {
          prepareRecoveredRead(row.args, row.sessionId, dest, undefined, receipt.senderSessionId, row.sessionId, undefined, lookup)
        }
      }
      uncheckedReceipts.delete(key)
    }
    // Every owed Session is resolved and stripped before the first flush is awaited, so one
    // Session cannot take a stale copy while another is being flushed (CM-9DCF-01).
    const owed = Array.from(withdrawalObligations.keys())
    for (const sid of owed) {
      const live = liveAgentOf(sid)
      if (live !== undefined) removeInboxCopies(live, [...withdrawalObligations.get(sid).items.values()])
    }
    // No flush starts unless every owed Session resolved and was stripped cleanly: a flush
    // that runs while another owed Session still holds a stale copy could persist it.
    const prepared = await Promise.all(owed.map(async (sid) => {
      const entry = withdrawalObligations.get(sid)
      if (entry === undefined || [...entry.items.values()].every(item => item.flushed === true)) return true
      const resolved = await resolveOwedAgent(sid)
      if (resolved.failed || (resolved.agent?.session ?? entry.session) === undefined) return false
      entry.agent = resolved.agent
      const stripped = removeInboxCopies(resolved.agent, [...entry.items.values()])
      return !stripped.unknown && !stripped.remaining
    }))
    let allOk = prepared.every(Boolean)
    if (allOk) {
      for (const sid of owed) {
        if (!await flushSession(sid)) allOk = false
      }
    }
    await persistObligations().catch(error => rt.warn?.('ds-bot: noting pending withdrawal flushes failed: %s', error))
    if (allOk && !hasWithdrawals()) withdrawalRetryAttempts = 0
    else scheduleWithdrawalFlushRetry()
    return allOk && !hasWithdrawals()
  }
  function scheduleWithdrawalFlushRetry() {
    if (stopped || rt.readOnly() !== undefined || !hasWithdrawals() || withdrawalFlushTimer !== undefined) return
    const delay = Math.min(100 * 2 ** withdrawalRetryAttempts, 5000)
    withdrawalRetryAttempts += 1
    withdrawalFlushTimer = setTimeout(() => {
      withdrawalFlushTimer = undefined
      void flushPendingWithdrawals()
    }, delay)
    withdrawalFlushTimer?.unref?.()
  }
  // Removes every live copy of one exchange from its receipt parts, all before any await
  // (CM-9DCF-01), and records what each Session is now owed. Synchronous.
  const removeLiveCopies = (args, sessionId, dest, resolvedAgent, lookup = lookupExternalForArgs(args)) => {
    const candidates = []
    if (!lookup.ok) {
      candidates.remaining = true
      return candidates
    }
    const item = { exchangeId: args.exchangeId, receiptKey: receiptKeyOf(args), ...externalIdentity(args, lookup) }
    // `remaining`: a matching copy is still queued after its removal, so it is still runnable.
    candidates.remaining = false
    for (const sid of receiptParts(args, sessionId, dest)) {
      const live = (sid === dest ? resolvedAgent : undefined) ?? liveAgentOf(sid) ?? withdrawalObligations.get(sid)?.agent
      const found = []
      for (const message of [...(live?.inbox?.nextStep ?? []), ...(live?.inbox?.nextTurn ?? [])]) {
        if (!copyMatches(message, item)) continue
        found.push(message)
      }
      // Owed from the moment a copy is found, whether or not remove() succeeds (CM-9DCF-01).
      if (found.length > 0) addObligation(sid, live?.session, item)
      for (const message of found) {
        if (message?.id !== undefined) withdrawingInboxMessages.add(message.id)
        try {
          live.inbox?.remove?.(message.id)
        } finally {
          if (message?.id !== undefined) withdrawingInboxMessages.delete(message.id)
        }
      }
      const left = [...(live?.inbox?.nextStep ?? []), ...(live?.inbox?.nextTurn ?? [])]
      if (left.some(message => copyMatches(message, item))) candidates.remaining = true
      if (found.length > 0 || withdrawalObligations.has(sid)) candidates.push(sid)
    }
    return candidates
  }
  // Journals the obligations, then flushes each owed Session. `unrecorded` means a flush
  // failed AND the journal could not be written: nothing durable says cleanup is owed.
  // A copy that is still queued (`remaining`) counts as unrecorded too: the row must not be
  // settled while a Session could still run it.
  const settleWithdrawals = async (sids) => {
    const remaining = sids.remaining === true
    if (sids.length === 0) return { ok: true, failed: [], unrecorded: remaining }
    if (remaining) {
      // A matching copy is still runnable somewhere: no Session is flushed (a flush now could
      // persist it). The obligations are journaled and tried again (CM-9DCF-01).
      await persistObligations().catch(error => rt.warn?.('ds-bot: noting pending withdrawal flushes failed: %s', error))
      scheduleWithdrawalFlushRetry()
      return { ok: false, failed: [...new Set(sids)].map(sid => ({ sid })), unrecorded: true }
    }
    let journaled = true
    await persistObligations().catch((error) => {
      journaled = false
      rt.warn?.('ds-bot: noting pending withdrawal flushes failed: %s', error)
    })
    // The journal write was asynchronous: every owed queue is checked again, by receipt
    // identity, before the first Session is flushed (CM-9DCF-01).
    let blocked = false
    for (const sid of new Set(sids)) {
      const entry = withdrawalObligations.get(sid)
      if (entry === undefined) continue
      const live = liveAgentOf(sid)
      const resolved = live ? { agent: live } : await resolveOwedAgent(sid)
      if (resolved.failed || !resolved.agent) {
        blocked = true
        continue
      }
      entry.agent = resolved.agent
      const stripped = removeInboxCopies(resolved.agent, [...entry.items.values()])
      if (stripped.remaining || stripped.unknown) blocked = true
    }
    if (blocked) {
      scheduleWithdrawalFlushRetry()
      return { ok: false, failed: [...new Set(sids)].map(sid => ({ sid })), unrecorded: true }
    }
    const failed = []
    for (const sid of new Set(sids)) {
      if (!await flushSession(sid)) failed.push({ sid })
    }
    await persistObligations().catch(() => { journaled = journaled && failed.length === 0 })
    if (failed.length > 0) scheduleWithdrawalFlushRetry()
    return { ok: failed.length === 0, failed, unrecorded: remaining || (failed.length > 0 && !journaled) }
  }
  rt.flushPendingWithdrawals = flushPendingWithdrawals

  // A message is done with once a turn takes it up, or once it leaves the inbox untaken
  // while DS Bot runs: the user stopped the Bot, or DS Bot moved or withdrew it.
  ctx.on('agent/inbox/discarded', ({ agent, message } = {}) => {
    if (rt.isMovingInboxMessage?.(message?.id) === true || withdrawingInboxMessages.has(message?.id)) return
    const source = message?.source
    // Room posts and goal nudges use the room report's own queue/part owner,
    // not the peer-delivery table.
    if (source?.kind === SOURCE_KIND && (source.role === 'post' || source.role === 'goal') && typeof source.roomId === 'string') {
      rt.roomRelayDiscarded?.(source, agent?.id ?? agent?.session?.id)
      return
    }
    if (source?.kind === SOURCE_KIND && source.exchangeId) {
      const found = lookupRow(source.exchangeId)
      const row = found.row
      if (!found.ok || row?.status === 'held') return
      if (row) {
        const args = row.args
        const reader = agent?.session?.id ?? agent?.id
        const dest = resolveReplayTarget(row.sessionId, args)?.sessionId
        const receipt = args.role === 'reply' ? lookupExternal(source.exchangeId) : { ok: true }
        if (!receipt.ok) return
        const external = externalMatchesArgs(receipt.row, args) ? receipt.row : undefined
        // A discard is not a read. Only this exact, still-waiting physical
        // delivery may retire its replay or cancel its external admission.
        if (!['queued', 'enqueued'].includes(row.status) || !receiptMatches(source, args, receipt)
          || receiptKeyOf(source) !== receiptKeyOf(args) || source.transferId !== args.transferId
          || source.senderSessionId !== args.fromId || source.replyTo !== args.replyTo
          || !receiptParts(args, row.sessionId, dest).includes(reader)
          || (external && !rt.externalReceiptReader(external, reader, row))) return
        const expected = { receiptKey: receiptKeyOf(args), sessionId: row.sessionId, transferId: args.transferId ?? null,
          peer: { fromId: args.fromId, toId: args.toId, replyTo: args.replyTo }, discardArgs: args }
        if (!forgetQueued(source.exchangeId, undefined, { expected })) return
        if (external?.status === 'awaiting_host' && external.payload.marker === (source.externalPeerReceipt ?? source.transferId)) {
          rt.holdExternalReceipt(external, 'host-inbox-discarded', { cancel: true })
        }
        rt.continuousRetireReplay?.(args.fromId, args.continuousReservationId, args.continuousRunId, source.exchangeId)
      }
    }
  })
  // Exchanges a turn took up since this start, until the resends are done, so a resend
  // never repeats one.
  // Receipts by exchange id, each kept as the source it arrived in: a message that merely
  // shares an exchange id with a pending delivery (a reply joined to a request) is not that
  // delivery's receipt (CM-9DCF-04).
  let taken = (Object.keys(interrupted.queued).length > 0 || coord?.hadInitialReadFailure?.() === true) ? new Map() : undefined
  const receiptCandidateMatches = (info, args) => info?.exchangeId === args?.exchangeId
    && (info.role === undefined || args.role === undefined || receiptKeyOf(info) === receiptKeyOf(args))
    && (args.role !== 'reply' || info.transferId === undefined || args.transferId === undefined || info.transferId === args.transferId)
  const receiptMatches = (info, args, lookup) => {
    if (!lookup.ok || !receiptCandidateMatches(info, args)) return false
    if (args.role !== 'reply') return info.externalPeerReceipt === undefined
    const external = externalForArgs(args, lookup)
    // An exact physical host event remains read evidence even if an old confirmed
    // external marker has been pruned. It is never evidence of CLI confirmation.
    if (external !== undefined || info.externalPeerReceipt !== undefined) {
      if (info.role !== 'reply' || !args.transferId || info.transferId !== args.transferId
        || info.replyTo !== args.replyTo || info.senderSessionId !== args.fromId) return false
      if (external !== undefined && (info.externalPeerReceipt ?? info.transferId) !== external.payload.marker) return false
    }
    return true
  }
  // Only a receipt in one of the delivery's own receipt parts counts (W112-01).
  const isTaken = (args, savedId, dest) => {
    const entries = args?.exchangeId === undefined ? undefined : taken?.get(args.exchangeId)
    if (entries === undefined) return false
    const parts = new Set(receiptParts(args, savedId, dest))
    const lookup = lookupExternalForArgs(args)
    if (!lookup.ok) return false
    const external = externalForArgs(args, lookup)
    return entries.some(entry => parts.has(entry.sessionId) && receiptMatches(entry.info, args, lookup)
      && (!external || (external.payload.hostSessionId !== undefined && rt.externalReceiptReader(external, entry.sessionId, { args, sessionId: savedId })))
      && (entry.info.externalPeerReceipt === undefined || sameConversation(rt.state, args.toId, savedId, entry.sessionId)))
  }
  const noteTaken = (info, sessionId) => {
    if (taken === undefined) return
    taken.set(info.exchangeId, [...(taken.get(info.exchangeId) ?? []), { info, sessionId }])
  }
  // Cleanup for this exchange is still owed by some Session (W99-03).
  const hasPendingObligationFor = (args) => {
    const key = receiptKeyOf(args)
    if ([...uncheckedReceipts.values()].some(receipt => receipt.receiptKey === key)) return true
    for (const entry of withdrawalObligations.values()) {
      for (const item of entry.items.values()) {
        if (item.exchangeId === args.exchangeId && (item.receiptKey === undefined || item.receiptKey === key)) return true
      }
    }
    return false
  }
  // The first turn event of each Session since this start, until the noted turns are
  // picked up. A turn that ends, or still runs, before one starts here outlived the
  // last run: only DS Bot restarted (the plugin reloaded) and DSH went on.
  let firstTurn = (Object.keys(interrupted.turns).length > 0 || coord?.hadInitialReadFailure?.() === true) ? new Map() : undefined
  const receiptSourcesOf = (source) => {
    const out = []
    if (source?.kind === SOURCE_KIND && source.exchangeId) out.push(source)
    if (Array.isArray(source?.joined)) {
      for (const item of source.joined) {
        const info = item?.info
        if (info?.exchangeId && !out.some(seen => receiptEvidenceKey(seen) === receiptEvidenceKey(info))) out.push(info)
      }
    }
    return out
  }
  const rememberUnverifiedReceipt = (reader, info) => {
    const { exchangeId, senderSessionId, role, replyTo, transferId, externalPeerReceipt, deferred, resumed, retried } = info
    rememberUnchecked({ reader, exchangeId, receiptKey: receiptKeyOf(info), senderSessionId,
      ...(role === 'reply' ? { externalSource: { kind: SOURCE_KIND, exchangeId, role, replyTo, senderSessionId, transferId, externalPeerReceipt, deferred, resumed, retried } } : {}) })
    persistObligations().catch(error => rt.warn?.('ds-bot: saving an unchecked receipt failed: %s', error))
    scheduleWithdrawalFlushRetry()
  }
  // A Session read this exchange. Every copy of it still waiting in any receipt part, the
  // reading Session's own other queue included, is withdrawn through the durable pipeline
  // first, and the row is settled only when that cleanup is recorded (CM-9DCF-03, W99-03).
  // A message that only shares the exchange id with the pending delivery settles nothing
  // (CM-9DCF-04).
  const noteReceipt = (consumerId, info, { liveRead = true } = {}) => {
    const exchangeId = info.exchangeId
    const looked = lookupRow(exchangeId)
    if (!looked.ok) {
      // Keep the exact evidence until its recipient can be established (W127-01).
      rememberUnverifiedReceipt(consumerId, info)
      return
    }
    const row = looked.row
    const externalLookup = info.role === 'reply' || row?.args.role === 'reply' ? lookupExternal(exchangeId) : { ok: true }
    if (!externalLookup.ok) {
      rememberUnverifiedReceipt(consumerId, info)
      return
    }
    const external = externalLookup.row
    const exactExternal = external && (info.externalPeerReceipt ?? info.transferId) === external.payload.marker
    const dest = row && resolveReplayTarget(row.sessionId, row.args)?.sessionId
    if (row && (!receiptMatches(info, row.args, externalLookup) || !receiptParts(row.args, row.sessionId, dest).includes(consumerId)
      || (info.externalPeerReceipt !== undefined && !sameConversation(rt.state, row.args.toId, row.sessionId, consumerId))
      || (exactExternal && !externalMatchesArgs(external, row.args)))) return
    if (exactExternal) {
      const source = external.payload.message?.source
      if (info.role !== 'reply' || info.replyTo !== external.ownerId
        || info.transferId !== (external.payload.transferId ?? source?.transferId)
        || (source && (receiptKeyOf(source) !== receiptKeyOf(info) || source.senderSessionId !== info.senderSessionId))
        || !rt.externalReceiptReader(external, consumerId, row)) return
      if (external.payload.hostSessionId === undefined) {
        if (!['awaiting_host', 'held'].includes(external.status)) return
        let recorded = false
        try { recorded = coord.takeExternalHostReceipt(consumerId, { ...info, kind: SOURCE_KIND }) } catch (error) {
          rt.warn?.('ds-bot: recording external host receipt failed: %s', error)
        }
        if (!recorded) {
          // Do not consume the host delivery before its independent external
          // host-read evidence has been stored. Retry through the existing journal.
          rememberUnverifiedReceipt(consumerId, info)
          return
        }
      }
    } else if (row && externalForArgs(row.args, externalLookup)) return
    if (!row || row.status === 'consumed') return
    const owed = prepareRecoveredRead(row.args, row.sessionId, dest, undefined, info.senderSessionId, row.sessionId, liveRead ? consumerId : undefined, externalLookup)
    if (owed.length) settleWithdrawals(owed).catch(error => rt.warn?.('ds-bot: withdrawing other copies failed: %s', error))
  }
  // Attach the read before the first retryable removal/flush returns to its caller.
  const prepareReadWithdrawal = (args, sessionId, dest, agent, senderSessionId, rowSession, lookup) => {
    const identity = { receiptKey: receiptKeyOf(args), sessionId: rowSession, senderSessionId, ...externalIdentity(args, lookup) }
    const removed = removeLiveCopies(args, sessionId, dest, agent, lookup)
    const owed = attachSettle(args.exchangeId, identity)
    owed.remaining = removed.remaining
    if (owed.length === 0) settleOrHold(sessionId, args.exchangeId, identity)
    return owed
  }
  // An unloaded receipt part can own a runnable copy. Journal it so a failed
  // resolve can retry across restarts. A live receipt already identifies its active
  // reader; removeLiveCopies still checks any registered inbox for that Session.
  const prepareRecoveredRead = (args, sessionId, dest, agent, senderSessionId, rowSession = sessionId, activeReader, lookup = lookupExternalForArgs(args)) => {
    if (!lookup.ok) return Object.assign([], { remaining: true })
    for (const sid of receiptParts(args, sessionId, dest)) {
      if (sid === activeReader || (sid === dest && agent) || liveAgentOf(sid)) continue
      addObligation(sid, undefined, { exchangeId: args.exchangeId, receiptKey: receiptKeyOf(args), ...externalIdentity(args, lookup) })
    }
    return prepareReadWithdrawal(args, sessionId, dest, agent, senderSessionId, rowSession, lookup)
  }
  ctx.on('session/event', (session, event) => {
    const id = session?.id
    if (id === undefined) return
    if ((event.type === 'turn/start' || event.type === 'turn/end') && firstTurn?.has(id) === false) {
      firstTurn.set(id, { type: event.type, turn: event.data?.turn, reason: event.data?.reason })
    }
    if (event.type === 'user/message') {
      const source = event.data?.source
      if (source?.kind === SOURCE_KIND && source.role === 'reply') {
        const found = lookupRow(source.exchangeId)
        const row = found.row
        const dest = row && resolveReplayTarget(row.sessionId, row.args)?.sessionId
        const lookup = lookupExternal(source.exchangeId)
        if (found.ok && row && receiptMatches(source, row.args, lookup) && row.args.transferId === source.transferId
          && row.args.replyTo === source.replyTo && row.args.fromId === source.senderSessionId
          && receiptParts(row.args, row.sessionId, dest).includes(id)) {
          try { rt.prepareMovedExternalReceipt(id, event.data) } catch {
            coord?.markDeliveryHeld?.(source.exchangeId, 'external-receipt-admission-unverified')
            rt.noteFailure?.({ level: 'warn', source: 'delivery', code: 'EXTERNAL_PEER_RECEIPT_HELD',
              text: 'Peer result admission on the changed route could not be verified. It was not repeated.', sessionId: id })
            return
          }
        }
      }
      // What the history reader counts as a receipt: the message's own exchange and every
      // exchange that joined it (CM-9DCF-04). All are taken before anything awaits.
      for (const info of receiptSourcesOf(source)) {
        if (info === source) rt.workNoteTaken?.(session, source)
        noteTaken(info, id)
        noteReceipt(id, info)
      }
    }
    if (event.type === 'turn/end') {
      // A stopped task has already left the active index. Only a turn cut by
      // DSH shutdown is kept to pick up at the next start.
      const reason = event.data?.reason
      if (reason?.kind !== 'aborted' || reason.reason?.kind !== 'disposed') update(id, () => undefined)
      return
    }
    if (!rt.isBotSession(id)) return
    switch (event.type) {
      case 'turn/start': {
        const owner = rt.groupOwners.get(id)
        const botId = owner?.botId ?? rt.chatOwners.get(id)
        // turns.js runs first and has already claimed or restored the trigger.
        const info = rt.live.get(id)?.info
        update(id, () => ({
          botId,
          ...(owner ? { roomId: owner.roomId } : {}),
          ...(typeof event.data?.turn === 'number' ? { turn: event.data.turn } : {}),
          since: event.time ?? Date.now(),
          ...(info !== undefined ? { trigger: triggerOf(info) } : {}),
        }))
        break
      }
      case 'user/message': {
        if (event.data?.source?.kind !== SOURCE_KIND || event.data?.source?.silent === true) break
        // turns.js, installed earlier, has already claimed the turn's trigger.
        const info = rt.live.get(id)?.info
        update(id, record => (record === undefined || record.trigger !== undefined || info === undefined ? record
          : { ...record, trigger: triggerOf(info), ...(info.resumed ? { resumed: true } : {}) }))
        break
      }
    }
  })

  // An approval the restart drops is named when the turn is picked up.
  rt.noteApproval = (sessionId, approval) => update(sessionId, record => (record === undefined ? record
    : approval === undefined ? (({ approval: _, ...rest }) => rest)(record) : { ...record, approval }))

  async function resumeTurn(sessionId, record) {
    const bot = rt.botOf(record.botId)
    if (bot === undefined) return false
    const text = resumeText(record)
    if (record.roomId !== undefined) {
      const room = rt.roomOf(record.roomId)
      if (room === undefined || !room.members.includes(bot.id)) return false
      await rt.postToRoom(room, bot, '', { resumed: true, quiet: true, ...(record.resumed ? { again: true } : {}) })
      // A turn already picked up once and cut off again stays stopped: a restart loop
      // must not run it forever. Reset any goal/group task state so it does not stay stuck.
      if (record.resumed) {
        rt.goalTaskReset?.(room.id, bot.id, 'Interrupted by restart twice')
        rt.blockTasks?.(room.id, bot.id, { cause: 'restarted' })
        return false
      }
      await rt.deliver({
        toId: bot.id,
        sessionId: room.sessions?.[bot.id] ?? sessionId,
        role: 'room',
        roomId: room.id,
        note: 'picking up after a restart',
        resumed: true,
        text,
        ...(record.trigger?.askedBy ? { askedBy: record.trigger.askedBy } : {}),
        ...(record.trigger?.batchKey ? { batchKey: record.trigger.batchKey } : {}),
        ...(record.trigger?.resumedUpstream ? { resumedUpstream: true } : {}),
        ...(record.trigger?.resultRef ? { resultRef: record.trigger.resultRef } : {}),
      })
      return true
    }
    if (record.resumed || record.trigger?.role === 'profile-change') return false
    // Resolve by logical address: a closed/retired background task never falls back to
    // the Bot's private foreground chat.
    const address = replayPartAddress(bot, sessionId)
    const dest = addressedSession(rt, bot.id, address)
    if (dest === undefined) return false
    const ownPart = { sessionId: dest, address }
    const trigger = record.trigger
    const activeWorkId = trigger === undefined ? undefined : rt.workOf?.(trigger)
    if (activeWorkId !== undefined) {
      const activeState = rt.workStateOf?.(activeWorkId)
      const closed = rt.closedWorkOf?.(activeWorkId)
      if (closed?.status === 'cancelled' || (trigger.role === 'request' && closed !== undefined) || activeState === 'need_input' || activeState === 'paused') return false
    }
    if ((trigger?.role === 'request' || trigger?.role === 'stopped') && trigger.senderSessionId && trigger.audience !== 'user' && rt.botOf(trigger.senderSessionId)) {
      // The sender still waits for this turn's answer, so it goes on under the same exchange.
      await rt.deliver({ fromId: trigger.senderSessionId, toId: bot.id, ...ownPart, ...(trigger.senderPart ? { fromPart: trigger.senderPart } : {}), role: trigger.role, ...(trigger.exchangeId ? { exchangeId: trigger.exchangeId } : {}), ...(trigger.workRef ? { workRef: trigger.workRef } : {}), ...(trigger.senderRoomId ? { fromRoomId: trigger.senderRoomId } : {}), resumed: true, text })
      return true
    }
    // A turn that went on with work another Bot asked for still owes that Bot its answer.
    await rt.deliver({ toId: bot.id, ...ownPart, role: trigger?.role === 'reply' && !trigger.work ? 'reply' : 'resume', resumed: true, text, ...(trigger?.replyTo ? { replyTo: trigger.replyTo } : {}), ...(trigger?.work ? { work: trigger.work } : {}), ...(trigger?.workRef ? { workRef: trigger.workRef } : {}) })
    return true
  }

  // Resolve the current DSH Session and effective logical address for a queued delivery or
  // obligation. A closed background task or removed group NEVER receives a redirected
  // task-start, task-followup, or room call. Completed peer replies and group reports whose
  // originating task/group closed fall back to `{ foreground: true }` so completed answers
  // are never stranded by delivery admission.
  const canFallbackReturnToForeground = role => role === 'reply' || role === 'report'
  const replayPartAddress = (bot, sessionId, roomId) => {
    const address = returnAddress(bot, sessionId, roomId)
    return address.foreground && threadOfPart(bot, sessionId) === undefined ? undefined : address
  }
  const resolveReplayTarget = (sessionId, args) => {
    const bot = rt.botOf(args.toId)
    if (bot === undefined) return undefined
    let addr
    if (args.address && typeof args.address === 'object') {
      addr = args.address
    } else if (args.taskId && (args.role === 'task' || args.role === 'task-followup')) {
      addr = { taskId: args.taskId }
    } else if (args.role === 'report') {
      // Legacy group reports carry the SOURCE group in `args.roomId`; infer the recipient
      // conversation solely from the saved session id (current or past group part, task, or DM).
      const destRoomId = sessionRoomId(rt.state, args.toId, sessionId)
      addr = replayPartAddress(bot, sessionId, destRoomId)
    } else {
      const destRoomId = sessionRoomId(rt.state, args.toId, sessionId) ?? (args.role === 'room' ? args.roomId : undefined)
      addr = replayPartAddress(bot, sessionId, destRoomId)
    }
    if (addr === undefined || !(addr.foreground === true || addr.roomId || addr.taskId || addr.retired === true)) return { unknown: true }
    const resolved = addressedSession(rt, args.toId, addr)
    if (resolved !== undefined) return { sessionId: resolved, address: addr }
    // An explicit address (or one derived from a known part) proves the recipient.
    // If an active task/group simply lacks its current Session, wait rather than
    // treating that temporary absence as a permanently closed destination.
    if (addr.roomId && rt.roomOf(addr.roomId)?.members.includes(args.toId)) return { unknown: true }
    if (addr.taskId && isActiveTask(bot.tasks?.find(task => task.id === addr.taskId))) return { unknown: true }
    if (canFallbackReturnToForeground(args.role)) {
      const fg = rt.chatOf(args.toId)
      if (fg !== undefined) return { sessionId: fg, address: { foreground: true }, originalAddress: addr, fellBackFromRoom: Boolean(addr.roomId) }
    }
    return undefined
  }

  const noteUnknownTarget = sessionId => rt.noteFailure?.({
    level: 'warn', source: 'delivery', code: 'RECIPIENT_UNVERIFIED',
    text: 'The original recipient conversation could not be identified. The delivery is held, not redirected.', sessionId,
  })

  const isClosedRequest = args => args.role === 'request' && args.audience !== 'user'
    && rt.closedWorkOf?.(args.exchangeId) !== undefined

  const receiptParts = (args, savedId, dest) => {
    const previous = Array.isArray(args.receiptSessions) ? args.receiptSessions : []
    // An old-format row may still have its original Session in the payload even
    // after reindexing. Only trust that hint within the same known conversation.
    const hint = sameConversation(rt.state, args.toId, savedId, args.sessionId) ? args.sessionId : undefined
    return [...new Set([dest, savedId, hint, ...previous].filter(id => typeof id === 'string' && id !== ''))]
  }
  // Do not resume a historical Session just to remove an inbox message. A live
  // agent may already own it; withdraw precisely that request, not its result.
  async function withdrawClosedRequest(args, sessionId, dest, resolvedAgent) {
    const candidates = []
    const item = { exchangeId: args.exchangeId, receiptKey: receiptKeyOf(args) }
    for (const sid of receiptParts(args, sessionId, dest)) {
      const agent = (sid === dest ? resolvedAgent : undefined) ?? liveAgentOf(sid)
      let changed = false
      for (const message of [...(agent?.inbox?.nextStep ?? []), ...(agent?.inbox?.nextTurn ?? [])]) {
        const source = message?.source
        if (source?.kind !== SOURCE_KIND || source.exchangeId !== args.exchangeId || (source.role !== undefined && source.role !== 'request')) continue
        if (message?.id !== undefined) withdrawingInboxMessages.add(message.id)
        try {
          if (agent.inbox?.remove?.(message.id)) changed = true
        } finally {
          if (message?.id !== undefined) withdrawingInboxMessages.delete(message.id)
        }
      }
      if (changed) addObligation(sid, agent?.session, item)
      if (changed || withdrawalObligations.has(sid)) candidates.push(sid)
    }
    const settled = await settleWithdrawals(candidates)
    if (settled.unrecorded) return
    // Closing the replay must not erase evidence for a run's still-unaccounted wake.
    // The Continuous Mode reconciler decides whether to charge its pending reservation.
    const status = coord?.deliveryStatus?.(args.exchangeId)
    if (status === 'enqueued' && rt.continuousMarkDispatchEnqueued?.(args.fromId, { exchangeId: args.exchangeId })) {
      await rt.save({ required: true })
    }
    forgetQueued(args.exchangeId, undefined, { consumed: coord?.deliveryStatus?.(args.exchangeId) === 'consumed' })
    void rt.continuousRetireReplay?.(args.fromId, args.continuousReservationId, args.continuousRunId, args.exchangeId)
  }

  // A held, dropped, or already-consumed replay must also leave every live inbox
  // copy, or the Session would still run a message the durable row says is done/held.
  async function withdrawLiveDeliveryCopies(args, sessionId, dest, resolvedAgent) {
    return settleWithdrawals(removeLiveCopies(args, sessionId, dest, resolvedAgent))
  }

  // A hard stop keeps the inbox, which the Session runs once it wakes; only what DSH
  // cancelled is sent again. Before replaying any queued delivery, verify both the live
  // inbox and durable DSH session history so already-consumed messages are never sent twice,
  // and fail closed when cold history cannot be read.
  async function resendQueued(sessionId, list) {
    const active = new Set()
    const fresh = []
    for (const item of list) {
      const args = item?.args
      if (args === undefined) continue
      const currentPart = resolveReplayTarget(sessionId, args)?.sessionId
      if (!lookupExternalForArgs(args).ok) {
        fresh.push(item)
        continue
      }
      if (isTaken(args, sessionId, currentPart)) {
        await settleWithdrawals(prepareRecoveredRead(args, sessionId, currentPart, undefined, args.fromId, currentPart ?? sessionId))
        continue
      }
      if (rt.botOf(args.toId) === undefined) {
        if (args.exchangeId && !(await withdrawLiveDeliveryCopies(args, sessionId, currentPart)).unrecorded) forgetQueued(args.exchangeId)
        continue
      }
      const target = resolveReplayTarget(sessionId, args)
      if (isClosedRequest(args)) {
        await withdrawClosedRequest(args, sessionId, target?.sessionId)
        continue
      }
      if (target?.unknown) {
        noteUnknownTarget(sessionId)
        continue
      }
      if (target === undefined) {
        if ((await withdrawLiveDeliveryCopies(args, sessionId, undefined)).unrecorded) continue
        forgetQueued(args.exchangeId)
        rt.noteFailure?.({
          level: 'warn',
          source: 'delivery',
          code: 'RECIPIENT_CLOSED',
          text: 'The delivery was not redirected: its original task or group has closed.',
          sessionId,
        })
        continue
      }
      const isSilent = args.wake === false || ['note', 'cancelled', 'stopped'].includes(args.role)
      const refWork = args.role === 'request' ? args.exchangeId : args.askWork ?? args.work
      const cancelled = refWork !== undefined && rt.closedWorkOf?.(refWork)?.status === 'cancelled'
      const workState = refWork === undefined ? undefined : rt.workStateOf?.(refWork)
      const staleWorkState = refWork !== undefined && (
        (args.role === 'request' && workState === 'paused')
        || (args.role === 'ask_back' && workState !== 'need_input')
        || (args.role === 'answer' && workState !== 'open')
      )
      if (isSilent || cancelled || staleWorkState) {
        if ((await withdrawLiveDeliveryCopies(args, sessionId, target.sessionId)).unrecorded) continue
        forgetQueued(args.exchangeId, args.routing?.key)
        continue
      }
      fresh.push(item)
    }
    if (fresh.length === 0) return active
    const agents = new Map()
    const evidenceCache = new Map()
    const readEvidence = async (sid) => {
      if (!evidenceCache.has(sid)) {
        const res = await rt.readSessionEvidence(sid, AbortSignal.timeout(HISTORY_TIMEOUT_MS))
        evidenceCache.set(sid, res)
      }
      return evidenceCache.get(sid)
    }
    for (const item of fresh) {
      const { at } = item
      let args = item.args
      let replayArgs = at !== undefined && args.queuedAt === undefined ? { ...args, queuedAt: at } : args
      const target = resolveReplayTarget(sessionId, args)
      if (target?.unknown) {
        noteUnknownTarget(sessionId)
        continue
      }
      if (target === undefined) {
        if ((await withdrawLiveDeliveryCopies(args, sessionId, undefined)).unrecorded) continue
        forgetQueued(args.exchangeId)
        continue
      }
      const dest = target.sessionId
      const externalLookup = lookupExternalForArgs(args)
      const external = externalForArgs(args, externalLookup)
      if (external && external.status !== 'awaiting_host') {
        // A CLI hold is not evidence that the host consumed this delivery.
        const found = lookupRow(args.exchangeId)
        const row = found.row
        if (!found.ok || !row || !externalMatchesArgs(external, row.args)) continue
        const reader = external.payload.hostSessionId
        if (reader && rt.externalReceiptReader(external, reader, row) && receiptParts(row.args, row.sessionId, dest).includes(reader)) {
          await settleWithdrawals(prepareRecoveredRead(row.args, row.sessionId, dest, undefined, row.args.fromId, row.sessionId, undefined, externalLookup))
        } else {
          coord?.markDeliveryHeld?.(args.exchangeId, 'external-host-receipt-unverified')
          for (const sid of receiptParts(row.args, row.sessionId, dest)) {
            if (!liveAgentOf(sid)) addObligation(sid, undefined, { exchangeId: args.exchangeId, receiptKey: receiptKeyOf(row.args), transferId: row.args.transferId, peer: peerIdentityOf(row.args) })
          }
          await settleWithdrawals(removeLiveCopies(row.args, row.sessionId, dest, undefined, externalLookup))
        }
        active.add(dest)
        continue
      }
      if (!agents.has(dest)) agents.set(dest, await rt.resolveAgent(dest))
      const agent = agents.get(dest)
      const dropQueuedOnly = () => {
        for (const [sid, list] of Object.entries(queued)) {
          const atIdx = list.findIndex(entry => entry.args.exchangeId === args.exchangeId)
          if (atIdx === -1) continue
          const rest = list.toSpliced(atIdx, 1)
          queued = { ...queued }
          if (rest.length === 0) delete queued[sid]
          else queued[sid] = rest
          persist()
          break
        }
      }
      const holdUnverifiedContinuous = async (check) => {
        if (!stopped && rt.readOnly() === undefined) {
          coord?.markDeliveryHeld?.(args.exchangeId, check?.reason ?? 'legacy-ownership-unverified')
        }
        const withdrawn = await withdrawLiveDeliveryCopies(args, sessionId, dest, agent)
        if (!withdrawn.unrecorded) dropQueuedOnly()
        active.add(dest)
        rt.noteFailure?.({
          level: 'warn',
          source: 'delivery',
          code: 'LEGACY_OWNERSHIP_UNVERIFIED',
          text: check?.message ?? 'Could not verify whether this legacy request predates or belongs to a continuous run. The delivery is held, not repeated.',
          sessionId: dest,
        })
      }
      const dropStaleContinuous = async (check) => {
        if (check?.hold === true) {
          await holdUnverifiedContinuous(check)
          return
        }
        if ((await withdrawLiveDeliveryCopies(args, sessionId, dest, agent)).unrecorded) return
        forgetQueued(args.exchangeId, args.routing?.key)
        void rt.continuousReleaseDispatch?.(args.fromId, args.continuousReservationId, args.continuousRunId, args.exchangeId)
        if (args.role !== 'reply' && args.role !== 'report') rt.dropWork?.(args.exchangeId)
      }
      if (coord?.deliveryStatus?.(args.exchangeId) === 'held') {
        await holdUnverifiedContinuous({ reason: 'legacy-ownership-unverified' })
        continue
      }
      // A receipt can land at any await below (the history read, authorization): the
      // durable row and the taken set are the cheap checks, repeated at enqueue time.
      const consumedNow = () => isTaken(args, sessionId, dest) || coord?.deliveryStatus?.(args.exchangeId) === 'consumed'
      // A receipt journal is also read evidence across a restart with no retained
      // history. Keep the queued row while its sibling flush or store write is owed.
      const key = receiptKeyOf(args)
      const parts = receiptParts(args, sessionId, dest)
      if ([...uncheckedReceipts.values()].some(receipt => receipt.receiptKey === key && parts.includes(receipt.reader))) {
        active.add(dest)
        continue
      }
      if (parts.some(sid => {
        const item = withdrawalObligations.get(sid)?.items.get(obligationKey({ exchangeId: args.exchangeId, receiptKey: key }))
        return item?.settle && (item.settle.sessionId === undefined || parts.includes(item.settle.sessionId))
      })) continue
      const settleConsumed = () => settleWithdrawals(prepareRecoveredRead(args, sessionId, dest, agent, args.fromId, dest))
      if (isTaken(args, sessionId, dest)) {
        await settleConsumed()
        continue
      }
      if (isClosedRequest(args)) {
        await withdrawClosedRequest(args, sessionId, dest, agent)
        continue
      }
      // Keep every physical receipt location across reindexing and later restarts.
      // A positive receipt in any of them settles the row and withdraws stale live
      // inbox copies; a failed read is not a miss.
      const receiptSessions = receiptParts(args, sessionId, dest)
      const evidence = await Promise.all(receiptSessions.map(readEvidence))
      // Re-read after the history await: absence before the await is not authority
      // to consume or dispatch after the store becomes unavailable or a row appears.
      const lookup = lookupExternalForArgs(args)
      const reads = evidence.flatMap((history, index) => history.status === 'ok'
        ? history.events.filter(ev => eventMatchesReceipt(ev, args)).flatMap(ev => receiptSourcesOf(ev.data?.source)
          .filter(info => lookup.ok ? receiptMatches(info, args, lookup) : receiptCandidateMatches(info, args))
          .map(info => ({ reader: receiptSessions[index], info }))) : [])
      if (!lookup.ok) {
        for (const { reader, info } of reads) rememberUnverifiedReceipt(reader, info)
        active.add(dest)
        continue
      }
      const currentExternal = externalForArgs(args, lookup)
      if (args.role === 'reply' && reads.length) {
        // A historical result read must persist its independent external evidence
        // through the same guarded owner, not the generic consumed shortcut.
        for (const { reader, info } of reads) noteReceipt(reader, info, { liveRead: false })
        active.add(dest)
        continue
      }
      if (currentExternal && currentExternal.status !== 'awaiting_host') {
        active.add(dest)
        continue
      }
      if (consumedNow() || reads.length) {
        await settleConsumed()
        continue
      }
      // A previous physical part may still own the unread message. Inspect only
      // loaded agents at known receipt locations; do not reopen an old Session.
      const registry = ctx.get?.('agents') ?? ctx.agents
      const inInbox = receiptSessions.some(sid => {
        const live = sid === dest ? agent : registry?.get?.(sid)
        return [...(live?.inbox?.nextStep ?? []), ...(live?.inbox?.nextTurn ?? [])].some(m =>
          m?.source?.exchangeId === args.exchangeId
          && (m.source.role === undefined || receiptKeyOf(m.source) === receiptKeyOf(args)),
        )
      })
      if (inInbox) {
        const inboxCheck = rt.continuousVerifyReplay?.(replayArgs)
        if (inboxCheck?.ok === false) {
          if (inboxCheck.hold === true) await holdUnverifiedContinuous(inboxCheck)
          else await dropStaleContinuous(inboxCheck)
        } else {
          active.add(dest)
        }
        continue
      }
      const replayCheck = rt.continuousVerifyReplay?.(replayArgs)
      if (replayCheck?.ok === false) {
        await dropStaleContinuous(replayCheck)
        continue
      }
      // A known group delivery keeps its established recovery policy (some group
      // session adapters have no cold-history service). Ordinary chat must hold
      // whenever its original receipt location cannot be checked.
      if (evidence.some(history => history.status === 'error' || (!target.address.roomId && history.status !== 'ok' && history.status !== 'not_found'))) {
        active.add(dest)
        rt.noteFailure?.({
          level: 'warn',
          source: 'delivery',
          code: 'CONSUMPTION_UNVERIFIED',
          text: 'Could not verify whether the recipient read this message. The delivery is held, not repeated.',
          sessionId: dest,
        })
        continue
      }
      // An unadmitted legacy work reply must bind the same saved owner before
      // entering the new admission lifecycle, including after a legacy import.
      if (args.role === 'reply' && args.transferId === undefined && args.replyTo && args.exchangeId === `reply:${args.replyTo}`
        && !args.deferred && !args.resumed && !args.retried && args.routing === undefined && !args.passive) {
        try {
          const found = lookupRow(args.exchangeId)
          const bound = { ...args, address: target.originalAddress ?? target.address, transferId: randomUUID() }
          if (!found.ok || !found.row) throw legacyUnverified(dest)
          await verifyLegacyReply(found.row, dest, bound)
          saveDeliveryNote(dest, bound, at, { legacyReply: found.row })
          args = bound
          replayArgs = at !== undefined && args.queuedAt === undefined ? { ...args, queuedAt: at } : args
        } catch (error) {
          rt.warn('ds-bot: retaining a legacy peer reply for recovery: %s', error)
          active.add(dest)
          continue
        }
      }
      // A request that waited through a restart reaches its target late: the work
      // it is for is marked, so the answer that comes back says so.
      if (args.role === 'request' || args.role === 'stopped') rt.lateWork?.(args.exchangeId)
      const effectiveArgs = {
        ...args,
        sessionId: dest,
        address: target.address,
        ...(target.fellBackFromRoom ? { imOrigin: undefined } : {}),
        steer: false,
        resent: true,
      }
      // A resend reuses the admission its first send was given; a policy change while
      // it waited can still refuse it here, and a result that may not start a turn is
      // recorded passively instead of waking anyone.
      const replayAllowed = () => {
        const lookup = lookupExternalForArgs(args)
        return lookup.ok && !externalSuppressesReplay(lookup.row) && (!lookup.row || externalMatchesArgs(lookup.row, args))
      }
      if (!replayAllowed()) { active.add(dest); continue }
      const ownedReply = args.role === 'reply' ? { ...args, address: target.originalAddress ?? target.address } : args
      let authorizedResend, reservation
      try {
        authorizedResend = await rt.authorizeDelivery(effectiveArgs, { queuedReplay: replayArgs,
          onNewReservation: (routing, binding) => { reservation = { routing, binding } } })
      } catch (error) {
        await releaseUnstartedReply(reservation, dest, args, at)
        if (error instanceof BotResponseRefusal) {
          if (error.continuousCheck?.hold === true) {
            await holdUnverifiedContinuous(error.continuousCheck)
            continue
          }
          if ((await withdrawLiveDeliveryCopies(args, sessionId, dest, agent)).unrecorded) continue
          forgetQueued(args.exchangeId, args.routing?.key)
          void rt.continuousReleaseDispatch?.(args.fromId, args.continuousReservationId, args.continuousRunId, args.exchangeId)
          if (args.role !== 'reply' && args.role !== 'report') rt.dropWork?.(args.exchangeId)
        } else {
          rt.warn('ds-bot: sending again what %s was sent failed: %s', sessionId, error)
        }
        continue
      }
      if (!replayAllowed()) {
        await releaseUnstartedReply(reservation, dest, ownedReply, at)
        active.add(dest)
        continue
      }
      if (consumedNow()) {
        await releaseUnstartedReply(reservation, dest, args, at)
        await settleConsumed()
        continue
      }
      if (authorizedResend === undefined) {
        await dropStaleContinuous()
        continue
      }
      if (authorizedResend.passive === true) {
        if ((await withdrawLiveDeliveryCopies(args, sessionId, dest, agent)).unrecorded) continue
      }
      if (args.role === 'reply') {
        try {
          checkReplyAuthority(dest, ownedReply, { replay: true })
          const saved = { ...lookupRow(args.exchangeId).row.args, ...(authorizedResend.routing ? { routing: authorizedResend.routing } : {}),
            ...(authorizedResend.passive ? { passive: true, passiveReason: authorizedResend.passiveReason } : {}) }
          saveDeliveryNote(dest, saved, at, { update: true })
        } catch {
          await releaseUnstartedReply(reservation, dest, ownedReply, at)
          active.add(dest)
          continue
        }
      } else if (authorizedResend.passive === true) rt.restoreDelivery(dest, authorizedResend)
      const preDeliverCheck = rt.continuousVerifyReplay?.(replayArgs)
      if (preDeliverCheck?.ok === false) {
        await releaseUnstartedReply(reservation, dest, ownedReply, at)
        await dropStaleContinuous(preDeliverCheck)
        continue
      }
      let matchedContinuous = preDeliverCheck
      const verifyReplay = () => {
        if (args.role === 'reply') checkReplyAuthority(dest, ownedReply, { replay: true })
        else if (!replayAllowed()) throw unavailable()
        if (isClosedRequest(args)) throw Object.assign(new Error('The work closed before replay'), { delivered: false, closedRequest: true })
        if (consumedNow()) throw Object.assign(new Error('The message was read before replay'), { delivered: false, alreadyConsumed: true })
        const check = rt.continuousVerifyReplay?.(replayArgs)
        if (check?.ok === false) {
          throw Object.assign(new Error(check.message ?? 'Stale continuous replay'), { code: check.reason ?? 'stale-run-reservation', delivered: false, continuousRejected: true, continuousCheck: check })
        }
        if (check?.matchedRunId !== undefined) matchedContinuous = check
      }
      const ok = await deliver({ ...authorizedResend, beforeEnqueue: verifyReplay })
        .then(() => true, async (error) => {
          if (error?.closedRequest === true) {
            // Reuse the same withdrawal path and retain any already-consumed marker.
            return withdrawClosedRequest(args, sessionId, dest, agent).then(() => false)
          }
          if (error?.alreadyConsumed === true) {
            await settleConsumed()
            return false
          }
          if (error?.continuousRejected === true) {
            await dropStaleContinuous(error.continuousCheck)
            return false
          }
          if (error?.receiptUnavailable === true || error?.unstarted === true) {
            await releaseUnstartedReply(reservation, dest, { ...ownedReply, routing: authorizedResend.routing }, at)
            active.add(dest)
          }
          rt.warn('ds-bot: sending again what %s was sent failed: %s', sessionId, error)
          return false
        })
      if (ok && authorizedResend.passive === true) {
        if (args.role === 'reply') {
          try { checkReplyAuthority(dest, ownedReply, { replay: true }) } catch { active.add(dest); continue }
          if (!forgetQueued(args.exchangeId, undefined, { expected: { sessionId: dest, receiptKey: receiptKeyOf(args), transferId: args.transferId ?? null, peer: peerIdentityOf(args) } })) { active.add(dest); continue }
        } else forgetQueued(args.exchangeId, args.routing?.key)
      }
      if (ok) {
        if (authorizedResend.passive !== true) active.add(dest)
        const noteRunId = args.continuousRunId ?? matchedContinuous?.runId
        const noteResId = args.continuousReservationId ?? matchedContinuous?.reservationId
        const noteStageId = args.continuousStageId !== undefined ? args.continuousStageId : matchedContinuous?.stageId
        if (noteRunId !== undefined || noteResId !== undefined) {
          rt.continuousNoteDispatch?.(args.fromId, {
            ...(noteResId ? { reservationId: noteResId } : {}),
            ...(noteRunId ? { runId: noteRunId } : {}),
            ...(noteStageId !== undefined ? { stageId: noteStageId } : {}),
            exchangeId: args.exchangeId,
            ...(args.workRef ? { ref: args.workRef } : {}),
            toBotId: args.toId,
            routing: authorizedResend.routing ?? args.routing,
            toUser: args.audience === 'user',
          })
        }
      }
    }
    return active
  }

  // Applies committed SQLite terminal markers (`task`, `room_report`) to `state.json`
  // before obligation replay and orphan-task / room-report sweeps run. Closes the crash
  // window between committing SQLite WAL and persisting `state.json` so completed tasks
  // are never re-marked `interrupted` and settled group report watchers never fire twice.
  async function reconcileTerminalMarkers() {
    if (stopped || rt.readOnly?.() !== undefined || !coord) return
    coord.syncLegacyInflight?.()
    const markers = coord.listTerminalMarkers?.() ?? []
    if (markers.length === 0) return
    const applied = []
    const alreadySynced = []
    let dirty = false
    for (const marker of markers) {
      if (stopped || rt.readOnly?.() !== undefined) return
      const snap = marker.snapshot ?? {}
      if (marker.kind === 'task') {
        const bot = rt.botOf(snap.botId)
        const task = bot?.tasks?.find(item => item?.id === marker.ownerId)
        let changed = false
        if (task !== undefined && isActiveTask(task)) {
          task.status = snap.status ?? 'completed'
          if (typeof snap.updatedAt === 'number') task.updatedAt = snap.updatedAt
          if (typeof snap.endedAt === 'number') task.endedAt = snap.endedAt
          if (snap.error !== undefined) task.error = snap.error
          if (snap.summary !== undefined) task.summary = snap.summary
          if (snap.reportFile !== undefined) task.reportFile = snap.reportFile
          if (task.status === 'completed' && typeof snap.resultNotice === 'string') {
            for (const key of ['resultNotice', 'resultUnread', 'resultTurn', 'resultSeq', 'resultNoReply', 'needsFollowUp']) {
              if (snap[key] !== undefined) task[key] = snap[key]
            }
          }
          if (snap.workId !== undefined) {
            rt.closeWork?.(snap.workId, `task "${snap.workTitle ?? task.title}"`, snap.workResult ?? snap.summary ?? '(completed)')
          }
          changed = true
        }
        if (snap.handoffExchangeId !== undefined) {
          if (snap.handoffImOrigin !== undefined && rt.state.imReplyOrigins?.[snap.handoffExchangeId] === undefined) {
            rt.rememberImReplyOrigin?.(snap.handoffExchangeId, snap.handoffImOrigin)
            changed = true
          }
          const hadHandoff = rt.resolveWork?.(snap.handoffExchangeId) !== undefined
          const closedHandoff = rt.closeWork?.(
            snap.handoffExchangeId,
            snap.handoffBotName ?? bot?.name ?? 'The other Bot',
            snap.handoffResult ?? snap.summary ?? '',
            snap.handoffWorked === true ? { worked: true } : undefined,
          )
          if (hadHandoff || closedHandoff !== undefined) changed = true
        }
        if (changed) {
          dirty = true
          applied.push(marker)
        } else {
          alreadySynced.push(marker)
        }
      } else if (marker.kind === 'room_report') {
        let changed = false
        if (snap.sub !== undefined) {
          const hadSub = rt.resolveWork?.(snap.sub) !== undefined
          const closed = rt.closeWork?.(snap.sub, `Group "${snap.roomName ?? 'group'}"`, snap.workResult ?? '', snap.worked === true ? { worked: true } : undefined)
          if (hadSub || closed !== undefined) changed = true
        }
        if (snap.imReplyOrigin !== undefined && snap.reportKey !== undefined) {
          if (rt.state.imReplyOrigins?.[snap.reportKey] === undefined) {
            rt.rememberImReplyOrigin?.(snap.reportKey, snap.imReplyOrigin)
            changed = true
          }
        }
        if (rt.state.roomReports?.[marker.ownerId] !== undefined) {
          delete rt.state.roomReports[marker.ownerId]
          changed = true
        }
        if (changed) {
          dirty = true
          applied.push(marker)
        } else {
          alreadySynced.push(marker)
        }
      } else {
        alreadySynced.push(marker)
      }
    }
    for (const marker of alreadySynced) {
      coord.clearTerminalMarker?.(marker.kind, marker.ownerId)
    }
    if (dirty) {
      try {
        await rt.save()
        for (const marker of applied) {
          coord.clearTerminalMarker?.(marker.kind, marker.ownerId)
        }
      } catch (error) {
        rt.warn('ds-bot: saving reconciled terminal markers failed: %s', error)
      }
    }
  }

  // External receipts never wake a host Session. The adapter alone may include a
  // proven-unsent result on its next real request, at the current logical target.
  async function recoverExternalReceipts() {
    const keep = new Set()
    if (stopped || rt.readOnly?.() !== undefined) return keep
    for (const saved of startupExternal) {
      const lookup = lookupExternal(saved.deliveryId)
      // An unavailable row may use its startup snapshot only as a search hint.
      // Every resulting read must still pass noteReceipt's definitive lookup.
      const receipt = lookup.ok ? lookup.row : saved
      if (!receipt || receipt.status === 'confirmed') continue
      if (!lookup.ok) {
        const dest = rt.externalReceiptConversation(receipt)
        if (dest !== undefined) keep.add(dest)
      } else if (rt.botOf(receipt.botId) === undefined) {
        coord.closeExternalReceiptsForBot(receipt.botId)
        continue
      }
      if (receipt.status === 'cancelled') continue
      const dest = rt.externalReceiptTarget(receipt)
      if (dest === undefined && lookup.ok) rt.holdExternalReceipt(receipt, 'recipient-no-longer-verifiable')
      else if (dest !== undefined) keep.add(dest)
      if (receipt.status === 'sent') {
        if (lookup.ok && saved.status === 'sent' && saved.payload.attempt?.id === receipt.payload.attempt?.id) {
          rt.holdExternalReceipt(receipt, 'restart-before-prompt-confirmation')
        }
        continue
      }
      // Even a held result can acquire independent positive host evidence. The
      // evidence never clears an uncertain CLI outcome or causes another wake.
      if (receipt.payload.hostSessionId !== undefined || !['awaiting_host', 'held'].includes(receipt.status)) continue
      const found = lookupRow(receipt.deliveryId)
      const row = found.row
      if (!found.ok || (row && !externalMatchesArgs(receipt, row.args))) continue
      const readerParts = row ? receiptParts(row.args, row.sessionId, rt.externalReceiptConversation(receipt)) : []
      for (const sid of new Set([receipt.payload.sessionId, rt.externalReceiptConversation(receipt), ...readerParts])) {
        if (sid === undefined) continue
        const history = await rt.readSessionEvidence(sid, AbortSignal.timeout(HISTORY_TIMEOUT_MS))
        if (history.status !== 'ok') continue
        const evidence = history.events.filter(ev => ev.type === 'user/message').flatMap(ev => receiptSourcesOf(ev.data?.source))
          .filter(source => source.exchangeId === receipt.deliveryId && source.replyTo === receipt.ownerId
            && (source.externalPeerReceipt ?? source.transferId) === receipt.payload.marker)
        // A stale source must not shadow another source in the same history. Route
        // every candidate through the same identity-guarded withdrawal owner.
        for (const source of evidence) {
          noteReceipt(sid, source, { liveRead: false })
          const checked = lookupExternal(receipt.deliveryId)
          if (checked.ok && checked.row?.payload.hostSessionId !== undefined) break
        }
        const checked = lookupExternal(receipt.deliveryId)
        if (checked.ok && checked.row?.payload.hostSessionId !== undefined) break
      }
      const checked = lookupExternal(receipt.deliveryId)
      const current = checked.ok ? checked.row : undefined
      if (current?.status === 'awaiting_host') {
        const delivery = lookupRow(current.deliveryId)
        if (delivery.ok && !['queued', 'enqueued'].includes(delivery.row?.status)) rt.holdExternalReceipt(current, 'host-receipt-not-verifiable')
      }
    }
    return keep
  }

  // Replays durable pending obligations (`task_report`, `room_report`, `peer_result`)
  // committed in `coordination.sqlite` before a crash or restart. Verifies durable
  // session evidence and pair-ledger state first so every owed delivery lands once.
  async function recoverObligations(keepTaskSessions = new Set()) {
    if (stopped || rt.readOnly?.() !== undefined || !coord) return
    coord.syncLegacyInflight?.()
    const pending = coord.listPendingObligations()
    if (pending.length === 0) return
    for (const obl of pending) {
      if (stopped || rt.readOnly?.() !== undefined) return
      const payload = obl.payload
      if (!payload || typeof payload !== 'object' || !payload.toId) {
        coord.markObligation(obl.id, 'cancelled')
        continue
      }
      if (rt.botOf(payload.toId) === undefined) {
        coord.markObligation(obl.id, 'cancelled')
        continue
      }
      let externalLookup = obl.kind === 'peer_result' ? lookupExternal(payload.exchangeId ?? obl.deliveryId ?? obl.id) : { ok: true }
      if (!externalLookup.ok) {
        const dest = resolveReplayTarget(payload.sessionId, { ...payload, address: obl.address })?.sessionId
        if (dest !== undefined) keepTaskSessions.add(dest)
        continue
      }
      if (obl.kind === 'peer_result' && payload.completion) {
        if (externalLookup.row && !externalMatchesArgs(externalLookup.row, payload)) continue
        const work = rt.state.works?.[payload.replyTo]
        if (work) {
          if (work.from !== payload.toId || work.to !== payload.fromId || work.ref !== payload.completion.ref) continue
          const row = lookupRow(payload.exchangeId)
          if (!row.ok || (row.row && (row.row.args.transferId !== payload.transferId || !samePeer(row.row.args, peerIdentityOf(payload))))) continue
          rt.closeWork?.(payload.replyTo, payload.fromName, payload.completion.text, { worked: payload.completion.worked })
          try { await rt.save({ required: true }) } catch { continue }
          externalLookup = lookupExternal(payload.exchangeId)
          if (!externalLookup.ok || (externalLookup.row && !externalMatchesArgs(externalLookup.row, payload))) continue
        }
      }
      if (externalSuppressesReplay(externalLookup.row)) {
        const external = externalLookup.row
        if (payload.transferId !== undefined && !externalMatchesArgs(external, payload)) continue
        const found = lookupRow(external.deliveryId)
        if (found.ok && (!found.row || externalMatchesArgs(external, found.row.args))
          && external.botId === payload.toId && external.ownerId === payload.replyTo && external.payload.hostSessionId !== undefined
          && (!found.row || rt.externalReceiptReader(external, external.payload.hostSessionId, found.row))) {
          coord.markObligation(obl.id, 'settled')
        }
        // Suppressing ambiguous repetition is not proof of host delivery.
        continue
      }
      const target = resolveReplayTarget(payload.sessionId, { ...payload, address: obl.address })
      if (target?.unknown) {
        noteUnknownTarget(payload.sessionId)
        continue
      }
      if (target === undefined) {
        coord.markObligation(obl.id, 'cancelled')
        rt.noteFailure?.({
          level: 'warn',
          source: 'delivery',
          code: 'RECIPIENT_CLOSED',
          text: 'The pending report or result was not redirected: its original task or group has closed.',
          bot: rt.botOf(payload.toId)?.name,
        })
        continue
      }
      const dest = target.sessionId
      const exchangeId = payload.exchangeId ?? obl.deliveryId ?? obl.id
      const deliverArgs = {
        ...payload,
        exchangeId,
        address: target.address,
        sessionId: dest,
        ...(target.fellBackFromRoom ? { imOrigin: undefined } : {}),
      }
      // If already queued in-memory/DB for resend or already in pair ledger, avoid duplicating.
      const alreadyQueued = Object.values(queued).some(items => Array.isArray(items) && items.some(item => item.args?.exchangeId === exchangeId
        && (payload.transferId === undefined || (item.args.transferId === payload.transferId && samePeer(item.args, peerIdentityOf(payload))))))
      if (alreadyQueued) {
        if (payload.transferId !== undefined) {
          const found = lookupRow(exchangeId)
          if (!found.ok || found.row?.args?.transferId !== payload.transferId || !samePeer(found.row.args, peerIdentityOf(payload))
            || found.row.args.work !== payload.work || found.row.args.text !== payload.text
            || (found.row.sessionId !== dest && !sameConversation(rt.state, payload.toId, found.row.sessionId, dest))) continue
        }
        coord.markObligation(obl.id, 'settled')
        continue
      }
      if (obl.kind === 'peer_result' && payload.replyTo) {
        const delivered = rt.deliveredReplyOf?.(payload.fromId, payload.toId, payload.replyTo)
        if (delivered && (payload.transferId === undefined || (delivered.id === exchangeId && delivered.transferId === payload.transferId))) {
          coord.markObligation(obl.id, 'settled')
          continue
        }
      }
      const receiptSessions = receiptParts(payload, payload.sessionId, dest)
      const agent = await rt.resolveAgent(dest).catch(() => undefined)
      const histories = await Promise.all(receiptSessions.map(sid => rt.readSessionEvidence(sid, AbortSignal.timeout(HISTORY_TIMEOUT_MS))))
      // A positive receipt in any part settles the obligation even if another
      // history cannot be read, and withdraws any stale live inbox copies.
      const lookup = lookupExternalForArgs(deliverArgs)
      const reads = histories.flatMap((history, index) => history.status === 'ok'
        ? history.events.filter(ev => eventMatchesReceipt(ev, deliverArgs)).flatMap(ev => receiptSourcesOf(ev.data?.source)
          .filter(info => (payload.transferId === undefined || (info.transferId === payload.transferId && info.replyTo === payload.replyTo && info.senderSessionId === payload.fromId))
            && (lookup.ok ? receiptMatches(info, deliverArgs, lookup) : receiptCandidateMatches(info, deliverArgs)))
          .map(info => ({ reader: receiptSessions[index], info }))) : [])
      if (!lookup.ok) {
        for (const { reader, info } of reads) rememberUnverifiedReceipt(reader, info)
        keepTaskSessions.add(dest)
        continue
      }
      if (lookup.row !== undefined || reads.some(({ info }) => info.externalPeerReceipt !== undefined)) {
        for (const { reader, info } of reads) noteReceipt(reader, info, { liveRead: false })
        keepTaskSessions.add(dest)
        continue
      }
      if (reads.length) {
        if ((await withdrawLiveDeliveryCopies(deliverArgs, payload.sessionId, dest, agent)).unrecorded) continue
        coord.markObligation(obl.id, 'settled')
        continue
      }
      // Check both the current and prior loaded live inboxes without reopening retired parts.
      const registry = ctx.get?.('agents') ?? ctx.agents
      const liveInboxLocations = receiptSessions.filter(sid => {
        const live = sid === dest ? agent : registry?.get?.(sid)
        return [...(live?.inbox?.nextStep ?? []), ...(live?.inbox?.nextTurn ?? [])].some(m =>
          m?.source?.exchangeId === exchangeId
          && (payload.transferId === undefined || (m.source.transferId === payload.transferId && m.source.replyTo === payload.replyTo && m.source.senderSessionId === payload.fromId))
          && (m.source.role === undefined || receiptKeyOf(m.source) === receiptKeyOf(deliverArgs)),
        )
      })
      if (liveInboxLocations.length > 0) {
        keepTaskSessions.add(dest)
        for (const sid of liveInboxLocations) keepTaskSessions.add(sid)
        coord.markObligation(obl.id, 'settled')
        continue
      }
      if (histories.some(history => history.status === 'error'
        || (obl.kind === 'peer_result' && history.status !== 'ok' && history.status !== 'not_found'))) {
        keepTaskSessions.add(dest)
        rt.noteFailure?.({
          level: 'warn',
          source: 'delivery',
          code: 'CONSUMPTION_UNVERIFIED',
          text: 'Could not verify whether a pending report was already read. It is held, not repeated.',
          sessionId: dest,
        })
        continue
      }
      const ok = await rt.deliver(deliverArgs).then(() => true, (error) => {
        rt.warn('ds-bot: replaying pending obligation %s failed: %s', obl.id, error)
        return false
      })
      if (ok) {
        keepTaskSessions.add(dest)
        coord.markObligation(obl.id, 'settled')
      }
    }
  }

  // A Session's durable log, as DSH keeps it: what happened there, and what it said.
  // Uses the shared cold-session evidence reader (`sessionQuery` / `sessionController`).
  async function logOf(sessionId) {
    const history = await rt.readSessionEvidence(sessionId, AbortSignal.timeout(HISTORY_TIMEOUT_MS))
    return history.status === 'ok' ? history.events : undefined
  }

  const isTerminalReason = reason => reason !== undefined && reason.kind !== 'interrupted'
    && !(reason.kind === 'aborted' && reason.reason?.kind === 'disposed')

  const whereFor = (asker) => {
    const sender = asker?.senderSessionId
    if (sender === undefined) return { sender: undefined, back: undefined, where: undefined }
    const back = rt.roomOf(asker.senderRoomId)?.sessions?.[sender]
    // The answer would have gone to the part of the asking Bot's chat the request came
    // from, which is not its foreground chat when that part is a background one.
    const senderPart = asker.senderPart
    const where = back ?? (senderPart === undefined ? undefined : threadCurrentOfPart(rt.botOf(sender), senderPart))
      ?? (rt.isCustomerPart?.(senderPart ?? sender) === true ? undefined : rt.chatOf(sender))
    return { sender, back, where }
  }

  async function deliveredAnswer(botId, sender, workId) {
    const delivered = rt.deliveredReplyOf?.(botId, sender, workId)
    if (delivered === undefined) {
      return { answered: rt.deliveredReplyOf === undefined && sender !== undefined && rt.wasReplyDelivered?.(botId, sender, workId) === true }
    }
    const file = delivered.files?.[0]
    const stored = file === undefined ? undefined : await rt.fileText(file, delivered.length)
    if (stored?.whole !== true) return { answered: true, text: delivered.text }
    // Delivery warnings are prepended to the preview and included in its declared length.
    const prefixLength = (delivered.length ?? stored.text.length) - stored.text.length
    const prefix = prefixLength > 0 ? delivered.text.slice(0, prefixLength) : ''
    return { answered: true, text: prefix + stored.text }
  }

  async function alreadyAnswered(botId, sender, where, back, roomId, workId) {
    const delivered = await deliveredAnswer(botId, sender, workId)
    if (delivered.answered) return delivered
    if (where === undefined) return { answered: false }
    const sent = await logOf(where)
    if (sent !== undefined && answeredIn(sent, workId)) return { answered: true }
    const segments = back === undefined
      ? (threadOfPart(rt.botOf(sender), where)?.segments ?? [])
      : (rt.roomOf(roomId)?.segments?.[sender] ?? [])
    for (const segment of [...segments].reverse()) {
      if (segment?.sessionId === undefined || segment.sessionId === where) continue
      const earlier = await logOf(segment.sessionId)
      if (earlier !== undefined && answeredIn(earlier, workId)) return { answered: true }
    }
    return { answered: false }
  }

  // A turn that ended while DS Bot was not watching it: its answer may exist and never
  // have gone to the Bot that waits for it. The Session's durable log says what it did;
  // the work it was for is settled once, the way a finished turn settles it.
  async function reconcileEnded(sessionId, record, ended, prefetchedEvents) {
    // DSH stopped that turn as it shut down: it is picked up at the next start.
    if (ended.reason?.kind === 'aborted' && ended.reason.reason?.kind === 'disposed') {
      update(sessionId, () => record)
      return
    }
    const trigger = record.trigger
    const workId = trigger === undefined ? undefined : rt.workOf(trigger)
    const ownsPrimary = workId !== undefined && rt.ownsWork(record.botId, workId)
    const primaryAsker = ownsPrimary ? rt.workAsker(workId) : undefined
    const primarySender = primaryAsker?.senderSessionId
    const canSettlePrimary = ownsPrimary && primarySender !== undefined && rt.botOf(primarySender) !== undefined
    const name = rt.botOf(rt.selfOf(sessionId))?.name ?? rt.botOf(record.botId)?.name ?? 'The other Bot'
    const events = prefetchedEvents ?? await logOf(sessionId)
    if (events === undefined) {
      if (!canSettlePrimary) return
      const delivered = await deliveredAnswer(record.botId, primarySender, workId)
      if (delivered.answered) {
        rt.closeWork?.(workId, name, delivered.text || rt.answerText(workId, '', name))
        return
      }
      // The record of that work cannot be read: whether it answered cannot be
      // established. The sender is told that, and the work is not run again.
      const why = 'the record of that work could not be read'
      const text = `${name} could not answer your message: ${why}, so what it did is unknown (its session is ${sessionId}). It may have done part of the work. Tell the user if it matters; do not run the work again without asking.`
      const room = rt.roomOf(rt.groupOwners.get(sessionId)?.roomId)
      rt.noteFailure?.({
        level: 'warn',
        source: 'turn',
        text: `the result of the work ${name} was given is unknown`,
        bot: name,
        where: room === undefined ? 'own chat' : `group "${room.name}"`,
        sessionId,
      })
      answerSender(rt, sessionId, primaryAsker, text)
      return
    }
    const turn = findRecordedTurn(events, record)
    // The turn was never taken up: it is still waiting, and the delivery that is
    // waiting for it keeps what it had.
    if (turn === undefined) {
      if (workId !== undefined) activeKeptWorks?.add(workId)
      return
    }
    const said = turn.texts.join('\n\n')
    let primarySettled = !canSettlePrimary
    if (canSettlePrimary) {
      // The answer went up in another run (even before a part switch): the work closes
      // with what it said, and nothing is sent twice.
      const { sender, back, where } = whereFor(primaryAsker)
      const answered = await alreadyAnswered(record.botId, sender, where, back, primaryAsker.senderRoomId, workId)
      if (answered.answered) {
        rt.closeWork?.(workId, name, answered.text || rt.answerText(workId, said, name))
        primarySettled = true
      }
    }
    const reason = turn.reason
    // A turn that went on to a fresh part goes on there; it is not settled here.
    if (reason?.kind === 'blocked') {
      if (workId !== undefined) activeKeptWorks?.add(workId)
      return
    }
    // The turn was cut off before it finished: the work is picked up again, as after
    // a restart that cut it off.
    if (reason === undefined || reason.kind === 'interrupted') {
      if (!primarySettled) await resumeTurn(sessionId, record)
      await recoverTurnDeferred(sessionId, record, turn, events, name)
      return
    }
    const failure = reason.kind === 'error' ? turnFailure(reason.error) : undefined
    const dedupKey = failure !== undefined
      ? `reconcile:${sessionId}:${turn.turn ?? ''}:error:${failure.requestId ?? failure.code}`
      : reason.kind === 'aborted'
        ? `reconcile:${sessionId}:${turn.turn ?? ''}:aborted`
        : undefined
    const settleFailureOrAbort = (asker) => {
      if (failure !== undefined) {
        answerSender(rt, sessionId, asker, `${name} could not answer your message: its model call failed (${failureLine(failure)}). Tell the user if it matters; do not retry right away.`, undefined, { failure, dedupKey })
      } else {
        // The turn was stopped before it could answer: the sender is told, as it is told
        // when DS Bot watches the turn end.
        answerSender(rt, sessionId, asker, `${name} was stopped before it could answer your message.`, undefined, { dedupKey, aborted: true })
      }
    }
    if (reason.kind === 'error' || reason.kind === 'aborted') {
      if (!primarySettled) settleFailureOrAbort(primaryAsker)
      // Steered requests that joined the same failed or aborted turn also owe their own
      // callers settlement, so distinct parent works cannot stall across a restart.
      const seen = new Set([workId, trigger?.exchangeId])
      for (const took of turn.took) {
        if (took?.kind !== SOURCE_KIND || (took.role !== 'request' && took.role !== 'stopped') || took.silent === true || took.audience === 'user') continue
        const joinedId = took.exchangeId
        if (typeof joinedId !== 'string' || joinedId === '' || seen.has(joinedId)) continue
        seen.add(joinedId)
        if (!rt.ownsWork(record.botId, joinedId)) continue
        const joinedAsker = rt.workAsker(joinedId)
        const { sender, back, where } = whereFor(joinedAsker)
        if (sender === undefined || rt.botOf(sender) === undefined) continue
        if (ended.receiptsOnly && took.senderSessionId !== sender) continue
        const answered = await alreadyAnswered(record.botId, sender, where, back, joinedAsker.senderRoomId, joinedId)
        if (answered.answered) {
          rt.closeWork?.(joinedId, name, answered.text || rt.answerText(joinedId, '', name))
          continue
        }
        settleFailureOrAbort(joinedAsker)
      }
      // Non-request deferred items (ask_back, reply, answer, report, task-report) for other
      // works must still be recovered even when an unrelated turn failed or aborted.
      if (!ended.receiptsOnly) await recoverTurnDeferred(sessionId, record, turn, events, name, { includeRequests: false })
      return
    }
    const currentWorkState = workId === undefined ? undefined : rt.workStateOf?.(workId)
    if (workId !== undefined && (rt.closedWorkOf?.(workId)?.status === 'cancelled' || currentWorkState === 'need_input' || currentWorkState === 'paused')) {
      primarySettled = true
    }
    if (!primarySettled) {
      // A turn cut off at the output limit is not a finish: the answer says so, and the
      // diagnostics record it, with the route the Session's log holds for it.
      const cutOff = reason?.kind === 'max-tokens'
      const withoutText = cutOff && turn.texts.length === 0
      if (cutOff) {
        rt.noteCutOffTurn?.(sessionId, { withoutText })
        const context = events.findLast(event => event?.type === 'request/context')?.data
        const ref = context?.provider && context?.model ? `${context.provider}/${context.model}` : undefined
        const room = rt.roomOf(rt.groupOwners.get(sessionId)?.roomId)
        rt.noteFailure?.({
          level: 'warn',
          source: 'turn',
          code: 'MAX_TOKENS',
          text: `${withoutText
            ? 'the turn was cut off at the output limit before it wrote anything'
            : 'the turn was cut off at the output limit, so its answer is not complete'}${ref ? ` (${ref})` : ''}`,
          bot: name,
          where: room === undefined ? 'own chat' : `group "${room.name}"`,
          sessionId,
        })
      }
      const answer = cutOff ? cutOffText(said) : said
      // The turn ended with what it said: the answer goes up the way a finished turn's
      // does, with the results that came back for it and the text it held. A work that
      // still waits for what it handed on keeps its part until that comes back.
      if (rt.waitsWork(workId)) rt.holdWork(workId, answer)
      else {
        const text = rt.answerText(workId, answer, name)
        const long = text.length > MESSAGE_INLINE_MAX ? await rt.attachLong(text, `Answer from ${name}.txt`) : undefined
        answerSender(rt, sessionId, primaryAsker, text, long)
      }
    }
    // Deferred requests, replies, ask_backs, answers, and reports steered into this turn
    // are handed back in turns of their own; a crash before that delivery left them open.
    await recoverTurnDeferred(sessionId, record, turn, events, name)
  }

  // Reconciles a group member turn that finished or failed while DS Bot was offline,
  // posting its unseen reply/failure once via `lateRoomReply`/`lateRoomFailure` and
  // recovering any deferred messages steered into that turn.
  async function reconcileEndedGroupTurn(sessionId, record, ended, prefetchedEvents) {
    if (ended.reason?.kind === 'aborted' && ended.reason.reason?.kind === 'disposed') {
      update(sessionId, () => record)
      return
    }
    const room = rt.roomOf(record.roomId)
    const bot = rt.botOf(record.botId)
    if (room === undefined || bot === undefined || !room.members.includes(bot.id)) return
    const events = prefetchedEvents ?? await logOf(sessionId)
    if (events === undefined) return
    const turn = findRecordedTurn(events, record)
    if (turn === undefined) return
    const reason = turn.reason ?? ended.reason
    if (reason?.kind === 'blocked') return
    if (reason === undefined || reason.kind === 'interrupted') {
      await resumeTurn(sessionId, record)
      await recoverTurnDeferred(sessionId, record, turn, events, bot.name)
      return
    }
    const since = record.since ?? 0
    const roomLines = [
      ...(rt.ledger?.records?.(`group-${room.id}`) ?? []),
      ...(Array.isArray(room.log) ? room.log : []),
    ]
    const roomSessionId = rt.sessionOfRoom?.(room) ?? room.sessionId ?? room.id
    const roomAgent = await rt.resolveAgent(roomSessionId).catch(() => undefined)
    const queuedPosts = [...(roomAgent?.inbox?.nextStep ?? []), ...(roomAgent?.inbox?.nextTurn ?? [])]
      .filter(msg => msg?.source?.kind === SOURCE_KIND && msg.source.role === 'post' && msg.source.senderSessionId === bot.id)
    const info = record.trigger ?? { role: 'room', roomId: room.id }
    const isMemberFailureLine = (line, botId) => (line?.about === botId || line?.botId === botId)
      && ((line?.kind === 'notice' && line?.reason === 'failed') || line?.kind === 'failed' || line?.failed !== undefined)
    if (reason.kind === 'error') {
      const alreadyPostedFailure = roomLines.some(line => isMemberFailureLine(line, bot.id) && (line.time ?? 0) >= since)
        || queuedPosts.some(msg => msg.source?.failed !== undefined)
      if (!alreadyPostedFailure) {
        await rt.lateRoomFailure?.(sessionId, info, turnFailure(reason.error))
      }
      await recoverTurnDeferred(sessionId, record, turn, events, bot.name, { includeRequests: false })
      return
    }
    if (reason.kind !== 'aborted') {
      const said = turn.texts.join('\n\n').trim()
      const reply = reason.kind === 'max-tokens' ? cutOffText(said) : said
      const trimmed = stripOwnName(bot.name, reply).trim()
      const alreadyPosted = trimmed !== '' && (
        roomLines.some(line => line?.botId === bot.id && !line.progress && line.kind !== 'resumed'
          && (line.time ?? 0) >= since && typeof line.text === 'string' && stripOwnName(bot.name, line.text).trim() === trimmed)
        || queuedPosts.some(msg => stripOwnName(bot.name, textOf(msg.content).replace(/^\[Group post from (?:[^\r\n]*\]\r?\n|[^\]\r\n]*\])/, '')).trim() === trimmed)
      )
      if (!alreadyPosted) {
        await rt.lateRoomReply?.(sessionId, info, reply, { toolCount: turn.toolCount ?? 0, ...(turn.turn !== undefined ? { turn: turn.turn } : {}) })
      }
    }
    await recoverTurnDeferred(sessionId, record, turn, events, bot.name)
  }

  // Matches both delegated Bot works (`work.to === botId`) and task/subagent child work
  // nodes (`work.child !== undefined && work.from === botId`, cf. handoffs.js ownerBotOfWork).
  const ownsWorkOrTask = (botId, workId) => {
    if (workId === undefined) return false
    if (rt.ownsWork(botId, workId)) return true
    const works = rt.state?.works
    const work = works != null && Object.hasOwn(works, workId) ? works[workId] : undefined
    return work?.child !== undefined && work.from === botId
  }

  // Unified deferred-message recovery for turns reconciled or resumed after a restart.
  // Recovers steered requests, group calls, replies for other works, ask_backs, answers,
  // and group/task reports from the durable turn log — preserving attachments and enforcing
  // work-state guards — unless already handed back, taken up, or answered.
  const deferredReceiptHolds = new Map()
  const holdDeferredReceipt = (sessionId, record, source) => {
    deferredReceiptHolds.set(sessionId, record)
    if (source.work !== undefined) activeKeptWorks?.add(source.work)
    rt.noteFailure?.({ level: 'warn', source: 'delivery', code: 'CONSUMPTION_UNVERIFIED', text: 'Deferred reply receipt lookup unavailable; not repeated.', sessionId })
  }
  const DEFERRED_ROLES = new Set(['request', 'stopped', 'room', 'reply', 'ask_back', 'answer', 'report', 'task-report'])
  async function recoverTurnDeferred(sessionId, record, turn, events, name, { includeRequests = true } = {}) {
    const bot = rt.botOf(record.botId)
    if (bot === undefined || turn === undefined || !Array.isArray(turn.took) || turn.took.length === 0) return
    const primaryWork = rt.workOf?.(record.trigger)
    const seen = new Set([record.trigger?.exchangeId])
    for (const source of turn.took) {
      if (source?.kind !== SOURCE_KIND || source.silent === true) continue
      if (!DEFERRED_ROLES.has(source.role)) continue
      if (source.audience === 'user') continue
      const exchangeId = source.exchangeId
      if (typeof exchangeId !== 'string' || exchangeId === '' || seen.has(exchangeId)) continue
      if (source.role === 'reply') {
        const lookup = lookupExternal(exchangeId)
        if (source.externalPeerReceipt || externalSuppressesReplay(lookup.row)) continue
        if (!lookup.ok) {
          holdDeferredReceipt(sessionId, record, source)
          continue
        }
      }
      if (source.role === 'request' && primaryWork !== undefined && exchangeId === primaryWork) continue
      seen.add(exchangeId)

      if (source.role === 'request' || source.role === 'stopped' || source.role === 'room') {
        if (!includeRequests) continue
      }
      if (source.role === 'room') {
        if (!rt.groupOwners.has(sessionId)) continue
        const targetRoom = rt.roomOf(source.roomId ?? record.roomId)
        if (targetRoom === undefined || !targetRoom.members.includes(record.botId)) continue
      } else if (source.role === 'request') {
        if (!rt.ownsWork(record.botId, exchangeId)) continue
        if (rt.closedWorkOf?.(exchangeId)?.status === 'cancelled') continue
      } else if (source.role === 'ask_back') {
        const refWork = source.askWork ?? source.work
        if (refWork !== undefined && rt.workStateOf?.(refWork) !== 'need_input') continue
      } else if (source.role === 'answer') {
        if (source.work !== undefined && (source.work === primaryWork || rt.workStateOf?.(source.work) !== 'open')) continue
      } else if (source.role === 'reply' || source.role === 'report' || source.role === 'task-report') {
        if (source.work === undefined || source.work === primaryWork) continue
        if (!ownsWorkOrTask(record.botId, source.work)) continue
        if (rt.closedWorkOf?.(source.work)?.status === 'cancelled') continue
      }

      const rawSender = source.senderSessionId
      const validBotSender = rawSender !== undefined && rt.botOf(rawSender) !== undefined ? rawSender : undefined
      if ((source.role === 'request' || source.role === 'stopped' || source.role === 'ask_back' || source.role === 'answer') && validBotSender === undefined) {
        continue
      }
      // Handed back after this turn ended (or after the steered message seq on a cut turn):
      // already in the Session's log, so an earlier or later turn took it up.
      const afterSeq = turn.end ?? turn.messageSeqs?.[exchangeId]
      if (afterSeq !== undefined && events.some(event => event.seq !== undefined && event.seq > afterSeq
        && event.type === 'user/message'
        && (event.data?.source?.exchangeId === exchangeId
          || event.data?.source?.joined?.some(item => item?.info?.exchangeId === exchangeId)))) {
        activeKeptWorks?.add(exchangeId)
        if (source.work !== undefined) activeKeptWorks?.add(source.work)
        continue
      }
      if (rt.unreadOf?.(sessionId)?.some(args => args.exchangeId === exchangeId)) continue
      // For a request, check whether the reply already went out in another run.
      if (source.role === 'request') {
        const asker = rt.workAsker(exchangeId)
        if (asker !== undefined) {
          const { back, where } = whereFor(asker)
          const answered = await alreadyAnswered(record.botId, validBotSender, where, back, asker.senderRoomId, exchangeId)
          if (answered.answered) {
            rt.closeWork?.(exchangeId, name, answered.text || rt.answerText(exchangeId, '', name))
            continue
          }
        }
      }
      const agent = await rt.resolveAgent(sessionId).catch(() => undefined)
      const saved = turn.messages?.[exchangeId]
      const content = Array.isArray(saved?.content) ? saved.content : []
      const text = typeof saved?.text === 'string'
        ? saved.text
        : textOf(content).replace(/^\[(?:[^\r\n]*\]\r?\n|[^\]\r\n]*\])/, '')
      const images = content.filter(block => block?.type === 'image' && block.attachment !== undefined && !block.offloaded).map(block => block.attachment)
      const files = content.filter(block => block?.type === 'file' && block.attachment !== undefined).map(block => block.attachment)
      // Re-check synchronously after awaits so we never duplicate a live/queued/inbox delivery.
      const liveEntry = rt.live?.get(sessionId)
      const liveHeld = [
        liveEntry?.info,
        liveEntry?.pending,
        liveEntry?.carry?.info,
        ...(liveEntry?.joined ?? []).map(joined => joined?.info),
        ...(liveEntry?.later ?? []).map(later => later?.info),
        ...(liveEntry?.pending?.joined ?? []).map(joined => joined?.info),
        ...(liveEntry?.carry?.joined ?? []).map(joined => joined?.info),
        ...(liveEntry?.carry?.later ?? []).map(later => later?.info),
      ]
      const alreadyHandedBack = rt.unreadOf?.(sessionId)?.some(args => args.exchangeId === exchangeId) === true
        || [...(agent?.inbox?.nextStep ?? []), ...(agent?.inbox?.nextTurn ?? [])]
          .some(message => message?.source?.exchangeId === exchangeId
            || message?.source?.joined?.some(item => item?.info?.exchangeId === exchangeId))
        || liveHeld.some(item => item?.exchangeId === exchangeId)
      const workStillValid = source.role === 'request'
        ? (rt.ownsWork(record.botId, exchangeId) && rt.workAsker(exchangeId) !== undefined && rt.closedWorkOf?.(exchangeId)?.status !== 'cancelled')
        : source.role === 'ask_back'
          ? ((source.askWork ?? source.work) === undefined || rt.workStateOf?.(source.askWork ?? source.work) === 'need_input')
          : source.role === 'answer'
            ? (source.work === undefined || rt.workStateOf?.(source.work) === 'open')
            : (source.role === 'reply' || source.role === 'report' || source.role === 'task-report')
              ? (ownsWorkOrTask(record.botId, source.work) && rt.closedWorkOf?.(source.work)?.status !== 'cancelled')
              : true
      if (alreadyHandedBack || !workStillValid) continue
      if (source.role === 'reply') {
        const lookup = lookupExternal(exchangeId)
        if (!lookup.ok) { holdDeferredReceipt(sessionId, record, source); continue }
        if (externalSuppressesReplay(lookup.row)) continue
      }
      try {
        await rt.deliver({
          ...(validBotSender !== undefined ? { fromId: validBotSender } : {}),
          ...(source.senderName ? { fromName: source.senderName } : {}),
          toId: record.botId,
          sessionId,
          text,
          role: source.role,
          exchangeId,
          deferred: true,
          ...(source.replyTo ? { replyTo: source.replyTo } : {}),
          ...(source.work ? { work: source.work } : {}),
          ...(source.askWork ? { askWork: source.askWork } : {}),
          ...(source.workRef ? { workRef: source.workRef } : {}),
          ...(source.taskId ? { taskId: source.taskId } : {}),
          ...(source.imOrigin ? { imOrigin: source.imOrigin } : {}),
          ...(source.senderPart ? { fromPart: source.senderPart } : {}),
          ...(source.senderRoomId ? { fromRoomId: source.senderRoomId } : {}),
          ...(source.roomId ? { roomId: source.roomId } : {}),
          ...(source.askedBy ? { askedBy: source.askedBy } : {}),
          ...(source.batchKey ? { batchKey: source.batchKey } : {}),
          ...(source.resumedUpstream ? { resumedUpstream: true } : {}),
          ...(source.resultRef ? { resultRef: source.resultRef } : {}),
          ...(source.role === 'room' ? { note: 'you read this call during your last task; answer it now' } : {}),
          ...(images.length > 0 ? { images } : {}),
          ...(files.length > 0 ? { files } : {}),
        })
      } catch (error) {
        if (source.role === 'reply' && error?.receiptUnavailable === true) holdDeferredReceipt(sessionId, record, source)
        rt.warn('ds-bot: handing a deferred %s back to %s failed: %s', source.role, name, error)
      }
    }
  }

  // Checks whether the work or reply-expecting trigger a stale inflight turn names has
  // already been answered in the pair ledger or the asker's session log. For a
  // continuation turn (`role: 'reply' | 'report' | 'resume'`), the owed answer is the
  // upstream work and its asker, never the child reply that triggered the turn.
  async function settleDeliveredTrigger(record, trigger) {
    const workId = rt.workOf(trigger)
    if (workId !== undefined) {
      const owns = rt.ownsWork(record.botId, workId)
      const asker = owns ? rt.workAsker(workId) : undefined
      const sender = asker?.senderSessionId
        ?? (trigger.role === 'request' && trigger.audience !== 'user' ? trigger.senderSessionId : undefined)
      const name = rt.botOf(record.botId)?.name ?? 'The other Bot'
      if (owns && asker !== undefined && sender !== undefined && rt.botOf(sender) !== undefined) {
        const { back, where } = whereFor(asker)
        const answered = await alreadyAnswered(record.botId, sender, where, back, asker.senderRoomId, workId)
        if (answered.answered) {
          rt.closeWork?.(workId, name, answered.text || rt.answerText(workId, '', name))
          return true
        }
        return false
      }
      const delivered = await deliveredAnswer(record.botId, sender, workId)
      if (delivered.answered) {
        if (owns) rt.closeWork?.(workId, name, delivered.text || rt.answerText(workId, '', name))
        return true
      }
      return false
    }
    if (trigger.role === 'stopped' && trigger.exchangeId !== undefined && trigger.senderSessionId !== undefined) {
      return rt.wasReplyDelivered?.(record.botId, trigger.senderSessionId, trigger.exchangeId) === true
    }
    return false
  }

  async function settleEnded(sessionId, record, ended, events) {
    if (record.roomId !== undefined) {
      await reconcileEndedGroupTurn(sessionId, record, ended, events).catch(error => rt.warn('ds-bot: settling the group turn of %s failed: %s', sessionId, error))
      return
    }
    const task = rt.taskOwners?.has(sessionId)
    if (!task || isTerminalReason(ended.reason)) {
      await reconcileEnded(sessionId, record, ended, events).catch(error => rt.warn('ds-bot: settling the work of %s failed: %s', sessionId, error))
    }
    if (task) {
      await rt.reconcileEndedTask?.(sessionId, ended).catch(error => rt.warn('ds-bot: settling task %s failed: %s', sessionId, error))
    }
  }

  let activeKeptWorks

  const NON_WAKING_INBOX_KINDS = new Set([
    'working-directory', 'runtime-context', 'time-context', 'ds-bot-time-context',
    'bot-memory', 'skill-catalog', 'compact-checkpoint',
  ])
  const isWakingNextStepMsg = (msg) => {
    const source = msg?.source
    if (source === undefined || source === null) return true
    if (source.silent === true || source.form === 'snapshot') return false
    if (source.kind === SOURCE_KIND && ['note', 'cancelled', 'stopped', 'task-handoff'].includes(source.role)) return false
    return !NON_WAKING_INBOX_KINDS.has(source.kind)
  }
  const sourceMatchesWork = (source, workId) => source !== null && source !== undefined && (
    source.exchangeId === workId
    || source.work === workId
    || source.askWork === workId
    || source.replyTo === workId
    || (Array.isArray(source.joined) && source.joined.some(item => item?.info?.exchangeId === workId || item?.info?.work === workId || item?.info?.replyTo === workId))
  )
  const liveHeldMatchesWork = (entry, workId) => {
    if (entry === undefined) return false
    const held = [
      entry.info,
      entry.pending,
      entry.carry?.info,
      ...(entry.joined ?? []).map(item => item?.info),
      ...(entry.later ?? []).map(item => item?.info),
      ...(entry.pending?.joined ?? []).map(item => item?.info),
      ...(entry.carry?.joined ?? []).map(item => item?.info),
      ...(entry.carry?.later ?? []).map(item => item?.info),
    ]
    return held.some(info => sourceMatchesWork(info, workId))
  }

  // Startup reconciliation for genuinely abandoned open leaf works left behind when a
  // host crashed or restarted with empty or stale inflight.json. Strictly skips paused,
  // need_input, non-leaf, synthetic child/room, active-task, in-flight, switching, card,
  // or inbox-queued works. Recovers already-delivered replies from the pair ledger first,
  // otherwise settles visibly back to the caller/parent so upstream trees unblock.
  const MAX_ORPHAN_PASSES = 16
  async function reconcileOrphanWorks(keptWorks = new Set()) {
    if (stopped || rt.readOnly?.() !== undefined) return 0
    const wokenWorks = new Set()
    let totalSettled = 0

    const resolveTargetSession = (targetBot, work) => {
      if (work.toSession !== undefined) {
        return threadCurrentOfPart(targetBot, work.toSession)
          ?? (rt.isBotSession?.(work.toSession) ? work.toSession : rt.chatOf(targetBot.id))
      }
      return rt.chatOf(targetBot.id)
    }

    const collectProtectedSets = () => {
      const activeTaskWorks = new Set()
      const activeTaskIds = new Set()
      for (const bot of Object.values(rt.state?.bots ?? {})) {
        for (const task of bot?.tasks ?? []) {
          if (!isActiveTask(task)) continue
          activeTaskIds.add(task.id)
          if (task.exchangeId) activeTaskWorks.add(task.exchangeId)
          if (task.workId) activeTaskWorks.add(task.workId)
        }
      }
      const roomTrackedWorks = new Set()
      for (const report of Object.values(rt.state?.roomReports ?? {})) {
        if (report?.id) roomTrackedWorks.add(report.id)
        if (report?.sub) roomTrackedWorks.add(report.sub)
        if (report?.parentWork) roomTrackedWorks.add(report.parentWork)
      }
      for (const batch of Object.values(rt.state?.roomBatches ?? {})) {
        if (batch?.workId) roomTrackedWorks.add(batch.workId)
        if (batch?.exchangeId) roomTrackedWorks.add(batch.exchangeId)
      }
      const inflightWorks = new Set()
      for (const record of Object.values({ ...recoveringTurns, ...turns })) {
        const trigger = record?.trigger
        const tracked = trigger === undefined ? undefined : rt.workOf?.(trigger)
        if (tracked) inflightWorks.add(tracked)
        if (trigger?.exchangeId) inflightWorks.add(trigger.exchangeId)
        if (trigger?.work) inflightWorks.add(trigger.work)
        if (trigger?.askWork) inflightWorks.add(trigger.askWork)
      }
      for (const obligation of coord?.listPendingObligations?.() ?? []) {
        if (obligation.kind === 'peer_result' && obligation.payload?.completion) inflightWorks.add(obligation.payload.replyTo)
      }
      for (const list of Object.values(queued)) {
        if (!Array.isArray(list)) continue
        for (const item of list) {
          const args = item?.args
          if (args?.exchangeId) inflightWorks.add(args.exchangeId)
          if (args?.work) inflightWorks.add(args.work)
          if (args?.askWork) inflightWorks.add(args.askWork)
        }
      }
      return { activeTaskWorks, activeTaskIds, roomTrackedWorks, inflightWorks }
    }

    const checkSyncActivity = (targetBot, work, workId) => {
      const primarySid = resolveTargetSession(targetBot, work)
      // `parts.js` keys `state.switching[oldSid] = { botId }` and `switchJobs()` by the
      // earlier segment moved into `segments` after `pushThreadPart`, so check Bot-level
      // non-room switches as well as all known session ids (including `work.toSession`).
      if (Object.values(rt.state?.switching ?? {}).some(entry => entry?.botId === targetBot.id && entry.roomId === undefined)) return { active: true }
      if ([...(rt.switchJobs?.() ?? [])].some(job => job?.botId === targetBot.id && job.roomId === undefined)) return { active: true }
      const allSids = [...new Set([primarySid, work.toSession, rt.chatOf(targetBot.id), ...ownChatSessions(targetBot)].filter(Boolean))]
      for (const sid of allSids) {
        if (rt.state?.switching?.[sid] !== undefined || rt.isSwitchingPart?.(sid) === true) return { active: true }
        if ((rt.unreadOf?.(sid) ?? []).some(args => args?.exchangeId === workId || args?.work === workId || args?.askWork === workId)) return { active: true }
        const liveEntry = rt.live?.get(sid)
        if (liveEntry?.turn !== undefined) {
          if (liveHeldMatchesWork(liveEntry, workId)) return { active: true }
          if (sid === primarySid && liveEntry.info === undefined) return { active: true }
        }
      }
      const inspectSids = [...new Set([primarySid, rt.chatOf(targetBot.id)].filter(Boolean))]
      for (const sid of inspectSids) {
        if (rt.waitsForApproval?.(sid) === true) return { active: true }
        if (rt.state?.questions?.[sid] !== undefined || rt.state?.views?.[sid] !== undefined) return { active: true }
        if ((rt.runningJobs?.(sid)?.length ?? 0) > 0) return { active: true }
        if (rt.hasSubagents?.(sid) === true) return { active: true }
      }
      return { active: false, primarySid, inspectSids }
    }

    for (let pass = 0; pass < MAX_ORPHAN_PASSES; pass += 1) {
      if (stopped || rt.readOnly?.() !== undefined) break
      const works = rt.state?.works
      if (works === null || typeof works !== 'object') break
      const entries = Object.entries(works)
      if (entries.length === 0) break
      let settledInPass = 0

      for (const [workId, work] of entries) {
        if (stopped || rt.readOnly?.() !== undefined) return totalSettled
        if (!work || !Object.hasOwn(works, workId)) continue
        if (keptWorks.has(workId) || wokenWorks.has(workId)) continue
        if (rt.isDispatchingWork?.(workId) === true) continue
        if ((work.state ?? 'open') !== 'open') continue
        if ((work.open?.length ?? 0) !== 0) continue
        if (work.child !== undefined || work.room !== undefined) continue
        if (typeof work.to !== 'string' || work.to === '') continue
        const targetBot = rt.botOf(work.to)
        if (targetBot === undefined) continue

        const initial = collectProtectedSets()
        if (initial.activeTaskWorks.has(workId) || (work.toTaskId !== undefined && initial.activeTaskIds.has(work.toTaskId))) continue
        if (initial.roomTrackedWorks.has(workId) || initial.inflightWorks.has(workId)) continue
        if (work.heldCompletedReply === true) {
          // This is the exact completed answer, not another turn of the child work.
          const asker = rt.workAsker(workId)
          const sid = resolveTargetSession(targetBot, work)
          if (asker && sid && rt.selfOf(sid) === work.to) {
            const text = work.held
            const long = text.length > MESSAGE_INLINE_MAX
              ? await rt.attachLong?.(text, `Answer from ${targetBot.name}.txt`).catch(() => undefined) : undefined
            if (rt.state.works?.[workId] === work && work.heldCompletedReply === true) answerSender(rt, sid, asker, text, long, { worked: work.worked })
          }
          continue
        }

        const syncCheck = checkSyncActivity(targetBot, work, workId)
        if (syncCheck.active) continue

        let blockedByAgent = false
        for (const sid of syncCheck.inspectSids) {
          let agent
          try {
            agent = await rt.resolveAgent(sid)
          } catch (error) {
            if (error?.code === 'plugin/disposed') return totalSettled
            blockedByAgent = true
            break
          }
          if (agent === undefined) {
            blockedByAgent = true
            break
          }
          if (agent.status === 'running') {
            const liveEntry = rt.live?.get(sid)
            if (liveEntry?.turn === undefined || liveEntry.info === undefined || liveHeldMatchesWork(liveEntry, workId)) {
              blockedByAgent = true
              break
            }
          }
          const hasMatchingInbox = (agent.inbox?.nextTurn ?? []).some(msg => sourceMatchesWork(msg?.source, workId))
            || (agent.inbox?.nextStep ?? []).some(msg => isWakingNextStepMsg(msg) && sourceMatchesWork(msg?.source, workId))
          if (hasMatchingInbox) {
            blockedByAgent = true
            break
          }
        }
        if (blockedByAgent) continue

        const delivered = await deliveredAnswer(work.to, work.from, workId)

        // Re-verify synchronously after awaits in case a live turn, delivery, or closure arrived.
        if (stopped || rt.readOnly?.() !== undefined) return totalSettled
        const current = Object.hasOwn(works, workId) ? works[workId] : undefined
        if (current === undefined || current.heldCompletedReply === true || (current.state ?? 'open') !== 'open' || (current.open?.length ?? 0) !== 0) continue
        if (keptWorks.has(workId) || wokenWorks.has(workId)) continue
        if (rt.isDispatchingWork?.(workId) === true) continue
        const recheck = collectProtectedSets()
        if (recheck.activeTaskWorks.has(workId) || (current.toTaskId !== undefined && recheck.activeTaskIds.has(current.toTaskId))) continue
        if (recheck.roomTrackedWorks.has(workId) || recheck.inflightWorks.has(workId)) continue
        if (checkSyncActivity(targetBot, current, workId).active) continue

        if (delivered.answered) {
          const targetName = targetBot.name ?? current.name ?? 'The other Bot'
          const replyText = delivered.text || rt.answerText(workId, '', targetName)
          const parentId = current.parent
          const parent = parentId !== undefined && Object.hasOwn(works, parentId) ? works[parentId] : undefined
          rt.closeWork?.(workId, targetName, replyText)
          settledInPass += 1
          totalSettled += 1
          if (parent !== undefined && parent.open.includes(workId)) {
            const parentBotId = parent.to ?? (parent.child !== undefined ? parent.from : undefined)
            const parentBot = parentBotId === undefined ? undefined : rt.botOf(parentBotId)
            const parentAlreadyAnswered = parentBot !== undefined && parent.to !== undefined
              && (await deliveredAnswer(parent.to, parent.from, parentId)).answered === true
            if (parentAlreadyAnswered || parentBot === undefined) {
              rt.takenWork?.(parentId, workId)
            } else {
              const backRoom = rt.roomOf(current.fromRoom)?.sessions?.[parentBotId]
              const parentSid = backRoom
                ?? (current.fromPart === undefined ? undefined : threadCurrentOfPart(parentBot, current.fromPart))
                ?? (parent.toSession === undefined ? undefined : threadCurrentOfPart(parentBot, parent.toSession))
                ?? rt.chatOf(parentBotId)
              const parentAgent = parentSid === undefined ? undefined : await rt.resolveAgent(parentSid).catch(() => undefined)
              const replyAlreadyQueued = (rt.unreadOf?.(parentSid) ?? []).some(args => args?.replyTo === workId)
                || (parentAgent?.inbox?.nextTurn ?? []).some(msg => msg?.source?.replyTo === workId)
                || (parentAgent?.inbox?.nextStep ?? []).some(msg => isWakingNextStepMsg(msg) && msg?.source?.replyTo === workId)
                || liveHeldMatchesWork(rt.live?.get(parentSid), workId)
              wokenWorks.add(parentId)
              if (!replyAlreadyQueued) {
                const long = replyText.length > MESSAGE_INLINE_MAX
                  ? await rt.attachLong?.(replyText, `Answer from ${targetName}.txt`).catch(() => undefined)
                  : undefined
                await rt.deliver({
                  fromId: current.to,
                  fromName: targetName,
                  toId: parentBotId,
                  ...(parentSid ? { sessionId: parentSid } : {}),
                  text: long?.text ?? replyText,
                  ...(long?.length === undefined ? {} : { files: long.files, length: long.length }),
                  role: 'reply',
                  replyTo: workId,
                  work: parentId,
                  ...(current.ref ? { workRef: current.ref } : {}),
                  recordExchange: false,
                  exchangeId: randomUUID(),
                }).catch((error) => {
                  rt.takenWork?.(parentId, workId)
                  rt.answerMissed?.(workId)
                  rt.warn('ds-bot: waking parent work %s with recovered reply failed: %s', parentId, error)
                })
              }
            }
          } else if (parentId === undefined && current.fromPart !== undefined) {
            // Top-level work initiated by an active waiting_work background task:
            // deliver the recovered reply to the task session so it wakes instead of hanging.
            const callerBot = current.from === undefined ? undefined : rt.botOf(current.from)
            const taskThread = callerBot === undefined ? undefined : threadOfPart(callerBot, current.fromPart)
            const task = taskThread?.thread === 'task' ? callerBot.tasks?.[taskThread.index] : undefined
            if (task !== undefined && isActiveTask(task)) {
              const taskSid = threadCurrentOfPart(callerBot, current.fromPart) ?? task.sessionId
              const taskAgent = taskSid === undefined ? undefined : await rt.resolveAgent(taskSid).catch(() => undefined)
              const replyAlreadyQueued = (rt.unreadOf?.(taskSid) ?? []).some(args => args?.replyTo === workId)
                || (taskAgent?.inbox?.nextTurn ?? []).some(msg => msg?.source?.replyTo === workId)
                || (taskAgent?.inbox?.nextStep ?? []).some(msg => isWakingNextStepMsg(msg) && msg?.source?.replyTo === workId)
                || liveHeldMatchesWork(rt.live?.get(taskSid), workId)
              if (!replyAlreadyQueued) {
                const long = replyText.length > MESSAGE_INLINE_MAX
                  ? await rt.attachLong?.(replyText, `Answer from ${targetName}.txt`).catch(() => undefined)
                  : undefined
                await rt.deliver({
                  fromId: current.to,
                  fromName: targetName,
                  toId: callerBot.id,
                  ...(taskSid ? { sessionId: taskSid } : {}),
                  text: long?.text ?? replyText,
                  ...(long?.length === undefined ? {} : { files: long.files, length: long.length }),
                  role: 'reply',
                  replyTo: workId,
                  ...(current.ref ? { workRef: current.ref } : {}),
                  recordExchange: false,
                  exchangeId: randomUUID(),
                }).catch(error => rt.warn('ds-bot: waking background task %s with recovered reply failed: %s', task.id, error))
              }
            }
          }
          continue
        }

        const parentId = current.parent
        const abandoned = rt.abandonWork?.(workId, 'restart') === true
        if (abandoned) {
          settledInPass += 1
          totalSettled += 1
          if (parentId !== undefined) {
            const parent = Object.hasOwn(works, parentId) ? works[parentId] : undefined
            const parentBotId = parent?.to ?? (parent?.child !== undefined ? parent.from : undefined)
            if (parentBotId !== undefined && rt.botOf(parentBotId) !== undefined) wokenWorks.add(parentId)
          }
        } else if (Object.hasOwn(works, workId)) {
          rt.dropWork?.(workId)
          settledInPass += 1
          totalSettled += 1
        }
      }
      if (settledInPass === 0) break
    }
    return totalSettled
  }
  rt.reconcileOrphanWorks = reconcileOrphanWorks

  const mergeRecoveredSnapshot = (reloaded) => {
    if (reloaded === undefined) return false
    // Post-lock SQLite (after hot-journal rollback + syncLegacyInflight) is the single
    // pre-restart baseline. Exclude turns started in this runtime so live work is never
    // misclassified as interrupted, and merge recovered queued/silent entries with any
    // deliveries buffered during the startup window rather than overwriting either side.
    const preRestartTurns = {}
    for (const [sid, rec] of Object.entries(reloaded.turns ?? {})) {
      if (!(sid in turns)) preRestartTurns[sid] = rec
    }
    const recoveredQueued = reloaded.queued ?? {}
    const recoveredSilent = reloaded.silent ?? {}
    interrupted = {
      turns: preRestartTurns,
      queued: recoveredQueued,
      silent: recoveredSilent,
      obligations: reloaded.obligations ?? [],
      terminalMarkers: reloaded.terminalMarkers ?? [],
    }
    const mergedQueued = { ...queued }
    const existingQueuedIds = new Set(Object.values(mergedQueued).flat().map(item => item?.args?.exchangeId).filter(Boolean))
    for (const [sid, list] of Object.entries(recoveredQueued)) {
      if (!Array.isArray(list)) continue
      const additions = list.filter(item => item?.args?.exchangeId && !existingQueuedIds.has(item.args.exchangeId))
      if (additions.length === 0) continue
      for (const item of additions) existingQueuedIds.add(item.args.exchangeId)
      mergedQueued[sid] = [...additions, ...(mergedQueued[sid] ?? [])]
    }
    queued = mergedQueued
    const mergedSilent = { ...silent }
    for (const [sid, list] of Object.entries(recoveredSilent)) {
      if (!Array.isArray(list) || list.length === 0) continue
      const current = mergedSilent[sid] ?? []
      const currentIds = new Set(current.map(entry => entry?.message?.source?.exchangeId).filter(Boolean))
      const additions = list.filter((entry) => {
        const exId = entry?.message?.source?.exchangeId
        return !exId || !currentIds.has(exId)
      })
      if (additions.length > 0) mergedSilent[sid] = [...additions, ...current]
    }
    silent = mergedSilent
    recoveringTurns = preRestartTurns
    return Object.keys(preRestartTurns).length > 0
      || Object.keys(recoveredQueued).length > 0
      || Object.keys(recoveredSilent).length > 0
  }

  let recoveredSnapshotPending = false
  const ensureRecoveredBeforeReplay = () => {
    if (stopped || rt.readOnly?.() !== undefined || !rt.hasLoaded?.()) return
    if (coord?.recoverAfterLock?.() === true) {
      startupExternal = coord.listExternalReceipts()
      coord?.syncLegacyInflight?.()
      if (mergeRecoveredSnapshot(coord.loadInitialState?.())) recoveredSnapshotPending = true
    } else {
      coord?.syncLegacyInflight?.()
    }
  }
  const peekStartupSilent = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return []
    ensureRecoveredBeforeReplay()
    const list = interrupted.silent?.[sessionId]
    return Array.isArray(list) ? list : []
  }
  const clearStartupSilent = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return
    if (interrupted.silent !== undefined && Object.hasOwn(interrupted.silent, sessionId)) {
      const next = { ...interrupted.silent }
      delete next[sessionId]
      interrupted = { ...interrupted, silent: next }
    }
  }
  rt.peekStartupSilent = peekStartupSilent
  rt.clearStartupSilent = clearStartupSilent

  async function resumeAll() {
    await rt.load()
    if (rt.readOnly() !== undefined) return
    ensureRecoveredBeforeReplay()
    const externalKeep = await recoverExternalReceipts()
    if (Object.keys(rt.state.profileNotices ?? {}).length) {
      await rt.recoverProfileNotices().catch(error => rt.warn('ds-bot: recovering profile notices failed: %s', error))
    }
    recoveredSnapshotPending = false
    const legacyRelays = rt.recoverLegacyGroupRelays?.()
    if (legacyRelays !== undefined) await legacyRelays
    if ((coord?.listTerminalMarkers?.().length ?? 0) > 0) {
      await reconcileTerminalMarkers().catch(error => rt.warn('ds-bot: reconciling terminal markers failed: %s', error))
    }
    const keptWorks = new Set()
    activeKeptWorks = keptWorks
    try {
      const { turns: noted, queued: dropped, silent: droppedSilent } = interrupted
      interrupted = { turns: {}, queued: {}, silent: {} }
      // What the last run still had on the way is noted again first, under the
      // Session it would go to now: nothing is cleared before it is handed over.
      // A Bot that is gone takes its notes with it; what a turn already read here
      // is done with.
      const pending = queued
      queued = {}
      for (const [oldId, list] of Object.entries(pending)) {
        if (!Array.isArray(list)) continue
        for (const item of list) {
          if (item?.args?.exchangeId === undefined || (isTaken(item.args, oldId, resolveReplayTarget(oldId, item.args)?.sessionId) && !hasPendingObligationFor(item.args)) || rt.botOf(item.args.toId) === undefined) {
            continue
          }
          const target = resolveReplayTarget(oldId, item.args)
          if (target === undefined && !isClosedRequest(item.args)) {
            rt.noteFailure?.({
              level: 'warn',
              source: 'delivery',
              code: 'RECIPIENT_CLOSED',
              text: 'The delivery was not redirected: its original task or group has closed.',
              sessionId: oldId,
            })
            continue
          }
          const dest = target?.sessionId ?? oldId
          const receiptSessions = dest === oldId ? item.args.receiptSessions : receiptParts(item.args, oldId)
          // Preserve the original logical address even when a completed return uses
          // its supported foreground fallback. A held legacy row retains its old key.
          const updatedArgs = { ...item.args, ...(receiptSessions ? { receiptSessions } : {}), ...(target?.address ? { address: target.originalAddress ?? target.address } : {}) }
          queued = { ...queued, [dest]: [...(queued[dest] ?? []), { ...item, args: updatedArgs }] }
        }
      }
      coord?.replaceAllDeliveries?.(queued)
      persist()
      // Restore persisted silent notices before waking Sessions via resendQueued/resumeTurn,
      // preserving causal order without waking idle recipients (or wiping notes buffered
      // during the startup window before resumeAll ran).
      await rt.restoreSilentNotes?.(droppedSilent).catch(error => rt.warn('ds-bot: restoring silent notes failed: %s', error))
      persist()
      // Agents and inboxes are read before anything wakes their Sessions.
      const cut = []
      const keepTaskSessions = new Set(externalKeep)
      const unverified = {}
      const holdTurn = (sessionId, record) => {
        unverified[sessionId] = { ...record, unverified: true }
        keepTaskSessions.add(sessionId)
        const workId = rt.workOf?.(record.trigger)
        if (workId !== undefined) keptWorks.add(workId)
      }
      const holdUnmatchedTurn = async (sessionId, record, events, match) => {
        if (record.roomId !== undefined || record.trigger?.exchangeId === undefined || !events) return false
        if (match !== undefined || rt.closedWorkOf?.(rt.workOf?.(record.trigger)) !== undefined) return false
        const last = turnsOf(events).at(-1)
        if (!last) return false
        holdTurn(sessionId, record)
        rt.noteFailure?.({
          level: 'warn', source: 'turn', code: 'TURN_UNVERIFIED',
          text: 'The saved trigger does not match the recorded turn. Its work is held; the unrelated outcome was not assigned to it.', sessionId,
        })
        // A different failed turn may still owe its own explicitly logged requests a
        // result. Reconcile those receipts without using the unproven primary trigger.
        if (last.reason?.kind === 'error' || (last.reason?.kind === 'aborted' && isTerminalReason(last.reason))) {
          await reconcileEnded(sessionId, { botId: record.botId, turn: last.turn }, { reason: last.reason, receiptsOnly: true }, events)
        }
        return true
      }
      for (const [sessionId, record] of Object.entries(noted)) {
        const bot = rt.botOf(record.botId)
        if (!bot) continue
        if (!record.roomId && replayPartAddress(bot, sessionId) === undefined) {
          holdTurn(sessionId, record)
          noteUnknownTarget(sessionId)
          continue
        }
        const first = firstTurn?.get(sessionId)
        if (first?.type === 'turn/end') {
          // The turn ended while DS Bot was not watching it: what it did is settled from
          // the Session's durable log.
          const events = await logOf(sessionId)
          if (!await holdUnmatchedTurn(sessionId, record, events, findRecordedTurn(events, record))) await settleEnded(sessionId, record, first, events)
          continue
        }
        // Still running: noted again, as if it had started here.
        if (first === undefined && (await rt.resolveAgent(sessionId).catch(() => undefined))?.status === 'running') {
          update(sessionId, () => record)
          keepTaskSessions.add(sessionId)
          const activeWork = record.trigger === undefined ? undefined : rt.workOf?.(record.trigger)
          if (activeWork !== undefined) keptWorks.add(activeWork)
          continue
        }
        // Check durable session evidence before deciding whether to settle, hold, or resume.
        let inspectedEvents
        let inspectedTurn
        if (first === undefined) {
          const history = await rt.readSessionEvidence(sessionId, AbortSignal.timeout(HISTORY_TIMEOUT_MS))
          inspectedEvents = history.status === 'ok' ? history.events : undefined
          inspectedTurn = inspectedEvents === undefined ? undefined : findRecordedTurn(inspectedEvents, record)
          const unknownTool = !isTerminalReason(inspectedTurn?.reason)
            && record.approval === undefined
            && (inspectedTurn?.unconfirmedCalls?.size ?? 0) > 0
          if (history.status === 'error' || unknownTool) {
            holdTurn(sessionId, record)
            rt.noteFailure?.({
              level: 'warn',
              source: 'delivery',
              code: 'TURN_UNVERIFIED',
              text: unknownTool
                ? 'A tool started before restart but has no saved result. Verify its effect before continuing; it was not run again.'
                : 'Could not verify whether this turn finished. Its commands were not restarted.',
              sessionId,
            })
            continue
          }
          if (await holdUnmatchedTurn(sessionId, record, inspectedEvents, inspectedTurn)) continue
          if (isTerminalReason(inspectedTurn?.reason)) {
            await settleEnded(sessionId, record, { reason: inspectedTurn.reason }, inspectedEvents)
            continue
          }
          if (record.roomId === undefined && record.trigger !== undefined && await settleDeliveredTrigger(record, record.trigger)) {
            if (inspectedTurn !== undefined) {
              const name = rt.botOf(record.botId)?.name ?? 'The other Bot'
              await recoverTurnDeferred(sessionId, record, inspectedTurn, inspectedEvents, name)
            }
            continue
          }
        }
        cut.push([sessionId, record, inspectedEvents, inspectedTurn])
      }
      firstTurn = undefined
      // A delivery marked held before this replay (earlier restart, pre-resume
      // migration) still has live inbox copies that must not stay executable.
      await sweepHeldDeliveries()
      for (const [sessionId, list] of Object.entries(dropped)) {
        if (!Array.isArray(list)) continue
        const active = await resendQueued(sessionId, list).catch((error) => {
          rt.warn('ds-bot: sending again what %s was sent failed: %s', sessionId, error)
          return new Set()
        })
        for (const dest of active ?? []) keepTaskSessions.add(dest)
      }
      taken = undefined
      for (const [sessionId, record, events, turn] of cut) {
        const lookup = lookupExternalForArgs(record.trigger)
        const external = lookup.row
        if (!lookup.ok || (external && external.status !== 'awaiting_host' && external.status !== 'confirmed')) {
          holdTurn(sessionId, record)
          continue
        }
        // A cut turn containing an unverified deferred result must not be woken
        // before the result's receipt authority can be checked.
        const unverifiedDeferred = turn?.took?.find(source => source.role === 'reply' && !source.externalPeerReceipt && !lookupExternal(source.exchangeId).ok)
        if (unverifiedDeferred) {
          holdDeferredReceipt(sessionId, record, unverifiedDeferred)
          holdTurn(sessionId, record)
          continue
        }
        const resumed = await resumeTurn(sessionId, record).catch((error) => {
          rt.warn('ds-bot: picking up the turn of %s failed: %s', sessionId, error)
          return false
        })
        if (resumed === true) {
          keepTaskSessions.add(sessionId)
          const activeWork = record.trigger === undefined ? undefined : rt.workOf?.(record.trigger)
          if (activeWork !== undefined) keptWorks.add(activeWork)
        }
        // Recover any other steered messages (requests, replies, ask_backs, answers, reports)
        // that arrived during the interrupted turn so they are not dropped when only `trigger` resumes.
        if (turn !== undefined && turn.took.length > 0) {
          const name = rt.botOf(record.botId)?.name ?? 'The other Bot'
          await recoverTurnDeferred(sessionId, record, turn, events, name)
        }
      }
      // Reconcile orphaned background tasks before settling room batches so a zombie
      // group task does not keep `hasRoomTasks` true and mask a stuck batch.
      for (const [sessionId, record] of deferredReceiptHolds) holdTurn(sessionId, record)
      deferredReceiptHolds.clear()
      recoveringTurns = unverified
      coord?.replaceAllTurns?.({ ...recoveringTurns, ...turns })
      persist()
      await recoverObligations(keepTaskSessions).catch(error => rt.warn('ds-bot: replaying pending obligations failed: %s', error))
      await rt.reconcileTasksAfterRestart?.(keepTaskSessions).catch(error => rt.warn('ds-bot: reconciling background tasks failed: %s', error))
      // What a group's members were asked for and will not pick up is settled now.
      await rt.settleRoomBatches?.()
      await rt.settleRoomReports?.(undefined, { startup: true })
      await reconcileOrphanWorks(keptWorks).catch(error => rt.warn('ds-bot: reconciling orphan works failed: %s', error))
    } finally {
      activeKeptWorks = undefined
    }
  }

  const sweepHeldDeliveries = async () => {
    await flushPendingWithdrawals()
    for (const held of coord?.listHeldDeliveries?.() ?? []) {
      if (stopped || rt.readOnly?.() !== undefined) return
      const heldArgs = held?.args
      if (heldArgs?.exchangeId === undefined) continue
      const heldTarget = resolveReplayTarget(held.sessionId, heldArgs)
      const heldDest = heldTarget?.sessionId
      const heldAgent = heldDest !== undefined ? await rt.resolveAgent(heldDest).catch(() => undefined) : undefined
      await withdrawLiveDeliveryCopies(heldArgs, held.sessionId, heldDest, heldAgent)
    }
  }

  ctx.effect(() => {
    const pending = Object.keys(interrupted.turns).length > 0
      || Object.keys(interrupted.queued).length > 0
      || Object.keys(interrupted.silent).length > 0
      || (interrupted.obligations?.length ?? 0) > 0
      || (interrupted.terminalMarkers?.length ?? 0) > 0
    // With nothing to pick up, orphaned tasks and group batches a restart left are settled at once.
    let fastStartup = Promise.resolve()
    const continueFastStartup = async (externalKeep = new Set()) => {
      firstTurn = undefined
      taken = undefined
      if (rt.readOnly() === undefined && ((coord?.listHeldDeliveries?.().length ?? 0) > 0 || hasWithdrawals())) {
        await sweepHeldDeliveries()
      }
      const hasWork = (coord?.listTerminalMarkers?.().length ?? 0) > 0
        || (coord?.listPendingObligations?.().length ?? 0) > 0
      return hasWork
        ? reconcileTerminalMarkers().then(() => recoverObligations()).then(() => rt.reconcileTasksAfterRestart?.(externalKeep))
        : rt.reconcileTasksAfterRestart?.(externalKeep)
    }
    const timer = pending
      ? setTimeout(() => void resumeAll().catch(error => rt.warn('ds-bot: picking up interrupted work failed: %s', error)), RESUME_DELAY_MS)
      : setTimeout(() => {
        fastStartup = rt.load()
          .then(async () => {
            let externalKeep = new Set()
            if (rt.readOnly() === undefined) {
              ensureRecoveredBeforeReplay()
              if (recoveredSnapshotPending || Object.keys(rt.state.profileNotices ?? {}).length) {
                recoveredSnapshotPending = false
                return resumeAll()
              }
              externalKeep = await recoverExternalReceipts()
              const legacyRelays = rt.recoverLegacyGroupRelays?.()
              if (legacyRelays !== undefined) return legacyRelays.then(() => continueFastStartup(externalKeep))
            }
            return continueFastStartup(externalKeep)
          })
          .then(() => rt.settleRoomBatches?.())
          .then(() => rt.settleRoomReports?.(undefined, { startup: true }))
          .catch(error => rt.warn('ds-bot: settling group batches failed: %s', error))
      }, 0)
    timer?.unref?.()
    // Even with empty inflight.json, open leaf works can be stranded after a crash or
    // restart; wait RESUME_DELAY_MS so workspaces, live turns, and part hand-offs settle first.
    const orphanTimer = pending
      ? undefined
      : setTimeout(() => void rt.load()
        .then(() => fastStartup)
        .then(() => reconcileOrphanWorks())
        .catch(error => rt.warn('ds-bot: reconciling orphan works failed: %s', error)), RESUME_DELAY_MS)
    orphanTimer?.unref?.()
    // What the turns stopped by this shutdown left stays as last noted.
    return () => {
      stopped = true
      clearTimeout(timer)
      clearTimeout(orphanTimer)
      clearTimeout(withdrawalFlushTimer)
      withdrawalFlushTimer = undefined
      return writing.then(() => journalWrite)
    }
  }, 'ds-bot: resume interrupted turns')
}
