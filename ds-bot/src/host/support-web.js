import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { REPLY_KIND, SOURCE_KIND, isSilentTurnText } from './constants.js'
import { viewCardText } from './parts.js'
import { summarizeStep } from './im/step.js'
import { stripSupportCitations } from './support.js'
import { supportError } from './support-knowledge.js'
import { createSupportChannels } from './support-channels.js'

const TENANT_RE = /^[a-zA-Z0-9._-]{1,64}$/
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const MAX_TEXT = 32_000
const MAX_ATTACHMENTS = 4
const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024
const MAX_OUTBOX = 200
const MAX_WAIT_MS = 30_000

const sanitizeTenant = raw => {
  const value = raw === undefined || raw === null || raw === '' ? 'default' : String(raw).trim()
  if (!TENANT_RE.test(value)) throw supportError('Invalid tenant identifier')
  return value
}

const sanitizeCustomerId = raw => {
  const value = typeof raw === 'string' ? raw.trim() : ''
  if (!value || value.length > 128 || /[\x00-\x1f\x7f]/.test(value)) throw supportError('customer_id is required (1-128 printable characters)')
  return value
}

const customerKey = (botId, connId, chatKey) => JSON.stringify([botId, connId, chatKey])
const outboxFile = (dir, botId, connId, chatKey) => join(dir, `${createHash('sha256').update(`${botId}\0${connId}\0${chatKey}`).digest('hex')}.jsonl`)

const formatQuestionText = question => {
  const options = (question.options ?? []).map((opt, idx) => `${idx + 1}. ${opt.label}`).join('\n')
  return [question.question, question.detail, options].filter(Boolean).join('\n\n')
}

const publicQuestion = question => ({
  id: question.id,
  question: question.question,
  detail: question.detail ?? '',
  options: (question.options ?? []).map(opt => ({ label: opt.label, ...(opt.description ? { description: opt.description } : {}) })),
  multi_select: Boolean(question.multiSelect),
  allow_custom: question.allowCustom !== false,
  asked_at: question.askedAt ?? 0,
})

export function isWebsiteCustomer(rt, sessionId) {
  return rt.isCustomerPart?.(sessionId) === true
    && rt.customerIdentityOf?.(sessionId)?.connId?.startsWith('website:') === true
}

export function createSupportWeb(rt) {
  const dir = join(rt.home, 'support-web')
  const locks = new Map()
  const waiters = new Map()
  const deliveredQuestions = new Set()

  const locked = (key, fn) => {
    const prev = locks.get(key) ?? Promise.resolve()
    const next = prev.then(fn, fn)
    locks.set(key, next)
    void next.finally(() => { if (locks.get(key) === next) locks.delete(key) })
    return next
  }

  const readOutbox = (botId, connId, chatKey) => {
    const file = outboxFile(dir, botId, connId, chatKey)
    if (!existsSync(file)) return []
    const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean)
    const items = []
    for (const line of lines) {
      try { items.push(JSON.parse(line)) } catch {}
    }
    return items
  }

  const writeOutbox = (botId, connId, chatKey, items) => {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const file = outboxFile(dir, botId, connId, chatKey)
    const trimmed = items.slice(-MAX_OUTBOX)
    const temp = `${file}.${process.pid}.tmp`
    writeFileSync(temp, trimmed.map(item => JSON.stringify(item)).join('\n') + (trimmed.length ? '\n' : ''), { mode: 0o600 })
    renameSync(temp, file)
    return trimmed
  }

  const notify = (botId, connId, chatKey, event) => {
    const key = customerKey(botId, connId, chatKey)
    const set = waiters.get(key)
    if (!set) return
    for (const fn of [...set]) fn(event)
  }

  const appendOutbox = (botId, connId, chatKey, payload) => locked(customerKey(botId, connId, chatKey), () => {
    const items = readOutbox(botId, connId, chatKey)
    const seq = (items[items.length - 1]?.seq ?? 0) + 1
    const entry = { seq, at: Date.now(), role: 'assistant', ...payload }
    writeOutbox(botId, connId, chatKey, [...items, entry])
    notify(botId, connId, chatKey, { type: 'message', entry })
    return entry
  })

  const openQuestionsFor = (botId, connId, chatKey) => {
    const result = []
    for (const [sessionId, question] of Object.entries(rt.state?.questions ?? {})) {
      if (!question || !rt.isCustomerPart?.(sessionId)) continue
      if (rt.chatOwners?.get(sessionId) !== botId) continue
      const id = rt.customerIdentityOf?.(sessionId)
      if (id?.connId !== connId || id?.chatKey !== chatKey) continue
      if (!deliveredQuestions.has(question.id)) continue
      result.push(publicQuestion(question))
    }
    return result
  }

  const sendWebSupportReply = async (entry, text, question) => {
    const botId = entry?.support?.bot_id ?? (entry?.support?.session_id ? rt.chatOwners?.get(entry.support.session_id) : undefined)
    if (!botId) throw supportError('Originating customer Bot is unavailable', 409)
    const saved = entry?.support?.origin
    const identity = rt.customerIdentityOf?.(entry?.support?.session_id)
    if (!saved || saved.channel !== 'website' || !identity
      || identity.connId !== saved.connId || identity.chatKey !== saved.chatKey) {
      throw supportError('Originating website customer session is unavailable or has changed', 409)
    }
    let questionPayload
    if (question) {
      const card = rt.state?.questions?.[question.sessionId]
      if (card?.id === question.id && rt.isCustomerPart?.(question.sessionId)) {
        const cardId = rt.customerIdentityOf?.(question.sessionId)
        if (cardId?.connId === saved.connId && cardId?.chatKey === saved.chatKey) {
          deliveredQuestions.add(card.id)
          questionPayload = publicQuestion(card)
        }
      }
    }
    const clean = stripSupportCitations(String(text ?? ''))
    if (!clean && !questionPayload) return
    await appendOutbox(botId, saved.connId, saved.chatKey, {
      text: clean,
      ...(questionPayload ? { question: questionPayload } : {}),
    })
  }

  rt.supportChannels ??= createSupportChannels()
  rt.supportChannels.register('website', {
    matches: entry => entry?.support?.origin?.channel === 'website',
    sendReply: sendWebSupportReply,
  })

  const syncWebsiteQuestions = async () => {
    for (const [sessionId, question] of Object.entries(rt.state?.questions ?? {})) {
      if (!question || deliveredQuestions.has(question.id)) continue
      if (!isWebsiteCustomer(rt, sessionId)) continue
      const identity = rt.customerIdentityOf(sessionId)
      const formatted = formatQuestionText(question)
      const held = rt.support ? await rt.support.holdCard(sessionId, `q:${question.id}`, formatted) : false
      if (held) continue
      deliveredQuestions.add(question.id)
      const botId = rt.chatOwners?.get(sessionId)
      if (!botId) continue
      await appendOutbox(botId, identity.connId, identity.chatKey, {
        text: stripSupportCitations(formatted),
        question: publicQuestion(question),
      })
    }
  }

  const handleSessionEvent = (session, event) => {
    if (!session?.id || !isWebsiteCustomer(rt, session.id)) return false
    const identity = rt.customerIdentityOf(session.id)
    const botId = rt.chatOwners?.get(session.id)
    if (!identity || !botId) return true
    const source = event.data?.source
    if (event.type === 'user/message'
      && (source?.rpcId?.startsWith('web:') || source?.kind === REPLY_KIND
        || (source?.kind === SOURCE_KIND && ['message', 'reply', 'report', 'request'].includes(source.role)))) {
      const content = event.data?.content
      const text = typeof content === 'string'
        ? content
        : Array.isArray(content) ? content.filter(part => part.type === 'text').map(part => part.text).join('\n') : ''
      if (rt.support) {
        void rt.support.begin(session.id, text, {
          channel: 'website',
          connId: identity.connId,
          chatKey: identity.chatKey,
          binding: `bot:${botId}`,
        }, botId).catch(error => rt.warn?.('ds-bot: website support begin failed: %s', error.message))
      }
    }
    for (const item of rt.displayItems?.(session.id, [event]) ?? []) {
      if (item.kind !== 'bot' && (item.kind !== 'view' || item.pending === true)) continue
      const body = item.kind === 'bot' ? item.text : viewCardText({ title: item.title, view: item.view }) || (item.title ?? '')
      if (item.kind === 'bot' && rt.live?.get(session.id)?.info?.kind === SOURCE_KIND && isSilentTurnText(body)) continue
      if (rt.support) rt.support.capture(session.id, body)
    }
    if (event.type === 'turn/end') {
      const done = rt.support
        ? rt.support.finish(session.id).catch(error => rt.warn?.('ds-bot: website support finish failed: %s', error.message))
        : Promise.resolve()
      void done.finally(() => notify(botId, identity.connId, identity.chatKey, { type: 'turn_end' }))
    }
    return true
  }

  const resolveBot = (principal, requestedBotId) => {
    const bots = Array.isArray(rt.state?.bots) ? rt.state.bots : Object.values(rt.state?.bots ?? {})
    if (requestedBotId !== undefined && requestedBotId !== null && requestedBotId !== '') {
      const bot = rt.botOf?.(String(requestedBotId)) ?? bots.find(b => b.id === String(requestedBotId))
      if (!bot || (principal?.canAccessBot && !principal.canAccessBot(bot.id))) {
        throw supportError('Bot not found', 404)
      }
      return bot
    }
    const accessible = bots.find(bot => !principal?.canAccessBot || principal.canAccessBot(bot.id))
    if (!accessible) throw supportError('No accessible support bot configured', 404)
    return accessible
  }

  const buildAttachments = async (sessionId, attachments) => {
    if (attachments === undefined || attachments === null) return []
    if (!Array.isArray(attachments)) throw supportError('attachments must be an array')
    if (attachments.length > MAX_ATTACHMENTS) throw supportError(`At most ${MAX_ATTACHMENTS} attachments per message`)
    const parts = []
    for (const raw of attachments) {
      if (!raw || typeof raw !== 'object') throw supportError('Invalid attachment')
      const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 200) : 'attachment'
      const base64 = typeof raw.data_base64 === 'string' ? raw.data_base64 : ''
      if (!base64) throw supportError(`Attachment "${name}" is missing data_base64`)
      const data = Buffer.from(base64, 'base64')
      if (!data.length || data.length > MAX_ATTACHMENT_BYTES) {
        throw supportError(`Attachment "${name}" must be 1 byte to ${MAX_ATTACHMENT_BYTES} bytes`)
      }
      const mediaType = typeof raw.media_type === 'string' ? raw.media_type.trim().toLowerCase() : 'application/octet-stream'
      if (IMAGE_TYPES.has(mediaType)) {
        parts.push({ type: 'image', mediaType, data: data.toString('base64') })
        continue
      }
      const step = summarizeStep(name, data)
      if (step) parts.push({ type: 'text', text: step })
      if (typeof rt.uploadCustomerFile === 'function') {
        const receiptId = await rt.uploadCustomerFile(sessionId, { name, mediaType, data })
        if (receiptId) { parts.push({ type: 'file', receiptId }); continue }
      }
      if (!step) parts.push({ type: 'text', text: `[Attachment: ${name} (${mediaType}, ${data.length} bytes)]` })
    }
    return parts
  }

  const waitForReply = (botId, connId, chatKey, afterSeq, waitMs) => new Promise(resolve => {
    const key = customerKey(botId, connId, chatKey)
    let timer
    const finish = () => {
      if (timer) clearTimeout(timer)
      const set = waiters.get(key)
      if (set) { set.delete(onEvent); if (!set.size) waiters.delete(key) }
      resolve()
    }
    const onEvent = event => {
      if (event.type === 'turn_end' || (event.type === 'message' && event.entry.seq > afterSeq)) finish()
    }
    let set = waiters.get(key)
    if (!set) { set = new Set(); waiters.set(key, set) }
    set.add(onEvent)
    timer = setTimeout(finish, waitMs)
  })

  const sendMessage = async (principal, body = {}) => {
    const tenant = sanitizeTenant(body.tenant)
    const customerId = sanitizeCustomerId(body.customer_id)
    const text = body.text === undefined || body.text === null ? '' : String(body.text)
    if (text.length > MAX_TEXT) throw supportError(`Message text exceeds ${MAX_TEXT} characters`)
    const bot = resolveBot(principal, body.bot_id)
    const connId = `website:${tenant}`
    const sessionId = await rt.customerPart(bot.id, connId, customerId)
    const content = []
    if (text.trim()) content.push({ type: 'text', text })
    content.push(...await buildAttachments(sessionId, body.attachments))
    if (!content.length) throw supportError('Message text or attachment is required')
    const before = readOutbox(bot.id, connId, customerId)
    const afterSeq = before[before.length - 1]?.seq ?? 0
    const waitMs = Math.max(0, Math.min(MAX_WAIT_MS, Number(body.wait_ms) || 0))
    const waiting = waitMs > 0 ? waitForReply(bot.id, connId, customerId, afterSeq, waitMs) : null
    const requestId = `web:${randomUUID()}`
    await rt.sendUser({ sessionId, content, requestId })
    if (waiting) await waiting
    const messages = readOutbox(bot.id, connId, customerId).filter(item => item.seq > afterSeq)
    return {
      ok: true,
      tenant,
      customer_id: customerId,
      bot_id: bot.id,
      session_id: sessionId,
      messages,
      open_questions: openQuestionsFor(bot.id, connId, customerId),
    }
  }

  const listMessages = (principal, query = {}) => {
    const tenant = sanitizeTenant(query.tenant)
    const customerId = sanitizeCustomerId(query.customer_id)
    const bot = resolveBot(principal, query.bot_id)
    const connId = `website:${tenant}`
    const after = Math.max(0, Number(query.after) || 0)
    const messages = readOutbox(bot.id, connId, customerId).filter(item => item.seq > after)
    return {
      tenant,
      customer_id: customerId,
      bot_id: bot.id,
      messages,
      open_questions: openQuestionsFor(bot.id, connId, customerId),
    }
  }

  const answerQuestion = async (principal, questionId, body = {}) => {
    const tenant = sanitizeTenant(body.tenant)
    const customerId = sanitizeCustomerId(body.customer_id)
    if (!questionId || typeof questionId !== 'string') throw supportError('Question ID is required')
    const connId = `website:${tenant}`
    let match
    for (const [sessionId, question] of Object.entries(rt.state?.questions ?? {})) {
      if (question?.id !== questionId || !rt.isCustomerPart?.(sessionId)) continue
      const identity = rt.customerIdentityOf?.(sessionId)
      if (identity?.connId === connId && identity?.chatKey === customerId) {
        const botId = rt.chatOwners?.get(sessionId)
        if (!botId || (principal?.canAccessBot && !principal.canAccessBot(botId))) throw supportError('Question not found', 404)
        match = { sessionId, question }
        break
      }
    }
    if (!match) throw supportError('Question not found', 404)
    const selected = Array.isArray(body.selected) ? body.selected.map(String) : undefined
    const customText = typeof body.text === 'string' && body.text.trim() ? body.text.trim() : undefined
    if (!selected?.length && !customText) throw supportError('selected or text is required')
    const payload = selected?.length ? { selected } : { text: customText }
    await rt.answerQuestion(match.sessionId, match.question.id, payload, `web:${randomUUID()}`)
    deliveredQuestions.delete(match.question.id)
    return { ok: true, id: match.question.id }
  }

  return {
    sendMessage,
    listMessages,
    answerQuestion,
    syncWebsiteQuestions,
    handleSessionEvent,
  }
}
