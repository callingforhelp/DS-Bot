import { randomUUID } from 'node:crypto'
import { createSupportKnowledge, supportError } from './support-knowledge.js'
import { buildDailySummary, buildWeeklyReview, ensureSupportSchedules } from './support-summaries.js'

export const SUPPORT_HOLDING = '您好，已收到您的需求，我们正在核实相关信息，已安排专人为您跟进，请稍候。'
export const SUPPORT_KEYWORDS = {
  anger_abuse: ['angry', 'furious', 'idiot', 'scam', '垃圾', '骗子', '气死', '愤怒'],
  legal_regulatory: ['lawyer', 'lawsuit', 'regulator', 'legal action', '律师', '起诉', '监管', '消协'],
  safety_compliance: ['unsafe', 'injury', 'dangerous', 'compliance', '受伤', '安全事故', '危险', '合规'],
  lookup_unavailable: ['lookup unavailable', 'lookup failed', '无法查询', '查询不可用'],
  data_mismatch: ['data mismatch', 'does not match', '数据不符', '数据不一致'],
  policy_conflict: ['policy conflict', 'conflicting policies', '政策冲突', '政策不一致'],
}

const currencyPrefix = String.raw`(?:¥|\b(?:cny|rmb)\b|人民币)`
const currencySuffix = String.raw`(?:元|块|人民币|\b(?:cny|rmb)\b)`
const moneyAmount = String.raw`(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)(?:\s*([十百千万亿]))?`
const amountPattern = new RegExp(String.raw`(?:${currencyPrefix}\s*${moneyAmount}(?:\s*${currencySuffix})?|(?<![\w.,+\-零〇一二两三四五六七八九十百千万亿])${moneyAmount}\s*${currencySuffix})(?![\w零〇一二两三四五六七八九十百千万亿角毛分]|[.,]\d|\s*(?:\d|[零〇一二两三四五六七八九])+\s*[角毛分])`, 'g')
const unmatchedCurrency = new RegExp(String.raw`${currencyPrefix}|${currencySuffix}|\d\s*[十百千万亿]|[零〇一二两三四五六七八九]\s*[百千万亿]|(?:退|赔|补|让利)\s*[一二两三四五六七八九十百千万亿]|(?:\d|[零〇一二两三四五六七八九])\s*(?:[角毛]|分(?!钟))`)
const cnyAmounts = text => {
  const amounts = []
  const rest = text.normalize('NFKC').replace(amountPattern, (_, prefixed, prefixScale, suffixed, suffixScale) => {
    amounts.push(Number((prefixed ?? suffixed).replaceAll(',', '')) * ({ 十: 10, 百: 100, 千: 1e3, 万: 1e4, 亿: 1e8 }[prefixScale ?? suffixScale] ?? 1))
    return ''
  })
  return unmatchedCurrency.test(rest) ? [] : amounts
}

export function supportRisk(text, policies, config = {}) {
  const value = String(text ?? '').toLowerCase()
  const triggers = new Set()
  for (const [trigger, defaults] of Object.entries(SUPPORT_KEYWORDS)) {
    const words = config.risk_keywords?.[trigger] ?? defaults
    if (Array.isArray(words) && words.some(word => typeof word === 'string' && word.trim() && value.includes(word.toLowerCase()))) triggers.add(trigger)
  }
  for (const kind of ['refund', 'compensation']) {
    const intent = kind === 'refund' ? /refund|退款|退钱/ : /compensat|concession|赔偿|补偿|让利/
    if (!intent.test(value)) continue
    const applicable = policies.filter(item => item.kind === 'policy')
    const keys = kind === 'compensation' ? ['compensation', 'concession'] : [kind]
    const limits = applicable.map(item => {
      const values = keys.map(key => item.limits?.[key]?.max_auto_cny)
        .filter(limit => typeof limit === 'number' && Number.isFinite(limit))
      return values.length ? Math.min(...values) : undefined
    })
    const amounts = cnyAmounts(value)
    if (!limits.length || limits.some(limit => typeof limit !== 'number' || !Number.isFinite(limit))) triggers.add(`${kind}_limit_unset`)
    else if (!amounts.length || Math.max(...amounts) > Math.min(...limits)) triggers.add(`${kind}_over_limit`)
    if (new Set(limits.filter(limit => limit !== undefined)).size > 1
      || applicable.some(item => new Set(keys.map(key => item.limits?.[key]?.max_auto_cny).filter(Number.isFinite)).size > 1)) triggers.add('policy_conflict')
  }
  for (const policy of policies) for (const trigger of policy.escalate_when ?? []) if (trigger === 'always' || value.includes(trigger.toLowerCase())) triggers.add(trigger)
  return [...triggers]
}

const provenance = items => [...new Map(items.map(item => [`${item.id}:${item.version}:${item.sha}`, { id: item.id, version: item.version, sha: item.sha }])).values()]
const citationToken = /\[([a-zA-Z0-9][a-zA-Z0-9._-]{0,99})@([^\]\r\n]{1,64})\]/g
export const stripSupportCitations = text => text.replace(citationToken, '').trim()
const reviewable = status => ['pending', 'rejected', 'undeliverable', 'delivery_unknown'].includes(status)
const needsReplyReview = state => state.record.support.triggers.some(trigger => trigger !== 'vote_handoff')
const policyQuestion = text => /policy|warranty|refund|compensation|concession|return policy|政策|保修|退货|退款|赔偿|补偿|让利|运费/i.test(text)

export function createSupport(rt, bank, options = {}) {
  const workspace = () => {
    try { return rt.teamFolder?.() ?? rt.defaultTeamFolder?.() ?? rt.config?.workspace ?? `${rt.home}/workspace` }
    catch { return rt.defaultTeamFolder?.() ?? rt.config?.workspace ?? `${rt.home}/workspace` }
  }
  const knowledge = createSupportKnowledge({ home: rt.home, workspace, writable: () => { const reason = rt.readOnly(); if (reason !== undefined) throw supportError(String(reason), 409) }, ...options })
  const turns = new Map()
  const locks = new Map()
  let syncing
  let hasPendingCards = false
  const keyOf = sessionId => { const source = rt.customerIdentityOf?.(sessionId); return source ? JSON.stringify([rt.selfOf(sessionId), source.connId, source.chatKey]) : sessionId }
  const stateOf = sessionId => turns.get(keyOf(sessionId))
  const locked = (key, run) => {
    key = keyOf(key)
    const next = (locks.get(key) ?? Promise.resolve()).catch(() => {}).then(run)
    locks.set(key, next)
    void next.finally(() => { if (locks.get(key) === next) locks.delete(key) }).catch(() => {})
    return next
  }
  const staff = context => {
    if (context?.staff !== true || !context.actor || (context.sessionId && rt.isCustomerPart?.(context.sessionId))) throw supportError('Staff access required', 403)
  }
  const update = async (state, change) => { state.record = await bank.supportSave(state.record.id, entry => change(entry ?? state.record)); return state.record }
  const send = async (entry, text, question) => {
    const explicit = entry?.support?.origin?.channel
    const adapter = rt.supportChannels?.resolve(entry)
    if (adapter) { await adapter.sendReply(entry, text, question); return }
    if ((!explicit || explicit === 'im') && typeof rt.sendSupportReply === 'function') {
      await rt.sendSupportReply(entry, text, question)
      return
    }
    throw supportError('Customer channel unavailable', 409)
  }
  const holding = async state => {
    if (!state.record.support.triggers.length || state.record.support.holding_attempted) return
    await update(state, entry => { entry.support.holding_attempted = true; return entry })
    try { await send(state.record, SUPPORT_HOLDING) }
    catch (error) { await update(state, entry => { entry.support.delivery_error = error.message; return entry }) }
  }
  const addTriggers = async (state, triggers) => {
    await update(state, entry => { entry.support.triggers = [...new Set([...entry.support.triggers, ...triggers])]; return entry })
    await holding(state)
  }
  const begin = (sessionId, text, origin, botId) => {
    const key = keyOf(sessionId)
    return locked(sessionId, async () => {
      if (!rt.isCustomerPart?.(sessionId)) throw supportError('Customer session required', 403)
      const identity = rt.customerIdentityOf(sessionId)
      turns.delete(key)
      if (!identity || identity.connId !== origin?.connId || identity.chatKey !== origin.chatKey) throw supportError('Customer identity mismatch', 403)
      let policies = [], unavailable = false
      try { policies = knowledge.search(text) } catch { unavailable = true }
      const state = { record: {
        id: randomUUID(), created: Date.now(), summary: String(text).slice(0, 4000), customer_source: identity,
        provenance: provenance(policies),
        support: { session_id: sessionId, bot_id: botId, origin, status: 'collecting', draft: '', draft_version: 0, triggers: supportRisk(text, policies, knowledge.config()), decisions: [] },
      }, policies, bodies: [], cards: new Map(), snippets: new Map() }
      const triggers = unavailable ? ['lookup_unavailable'] : []
      if (policyQuestion(text) && !policies.length) triggers.push('no_applicable_policy')
      if (/\b(?:order|refunds?)\b|订单|退款/i.test(text)) {
        try {
          const lookup = options.lookup ?? rt.config?.supportLookup
          const signal = AbortSignal.timeout(5000)
          const result = lookup && await new Promise((resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true })
            Promise.resolve().then(() => lookup({ customer: identity, query: text, signal })).then(resolve, reject)
          })
          if (result?.available !== true) triggers.push('lookup_unavailable')
          if (result?.mismatch === true || (result?.available === true
            && (result.customer?.connId !== identity.connId || result.customer?.chatKey !== identity.chatKey))) triggers.push('data_mismatch')
        } catch { triggers.push('lookup_unavailable') }
      }
      await addTriggers(state, triggers)
      turns.set(key, state)
      return state.record.id
    })
  }
  const search = (sessionId, query) => locked(sessionId, async () => {
    const state = stateOf(sessionId)
    if (!state) throw supportError('No active customer turn')
    let items
    try { items = knowledge.search(query) } catch (error) { await addTriggers(state, ['lookup_unavailable']); throw error }
    state.policies = [...state.policies, ...items]
    for (const item of items) state.snippets.set(`${item.id}@${item.version}`, item)
    await update(state, entry => { entry.provenance = provenance([...entry.provenance, ...items]); return entry })
    await addTriggers(state, [...supportRisk(`${state.record.summary}\n${query}`, state.policies, knowledge.config()), ...(!items.length ? ['no_applicable_policy'] : [])])
    return items.map(({ id, version, title, text }) => ({ id, version, title, text }))
  })
  const flag = (sessionId, triggers, votes) => locked(sessionId, async () => {
    const state = stateOf(sessionId)
    if (!state) return
    if (votes !== undefined) await update(state, entry => { entry.votes = votes; return entry })
    await addTriggers(state, triggers)
  })
  const verifyCitations = async (state, text, isAnswer) => {
    const citations = []
    let invalid = false
    const visible = text.replace(citationToken, (_, id, version) => {
      const item = state.snippets.get(`${id}@${version}`)
      if (item) citations.push(item)
      else invalid = true
      return ''
    }).trim()
    const required = policyQuestion(text) || (isAnswer && (policyQuestion(state.record.summary) || state.snippets.size > 0))
    if (invalid || (required && !citations.length)) await addTriggers(state, [state.snippets.size ? 'missing_policy_citation' : 'no_applicable_policy'])
    return { visible, citations: provenance(citations) }
  }
  const capture = (sessionId, text) => {
    void locked(sessionId, async () => {
      const state = stateOf(sessionId)
      if (!state) throw supportError('Customer turn was not initialized; reply withheld')
      state.bodies.push(String(text))
      if (state.bodies.join('\n\n').length > 64_000) { state.bodies = [state.bodies.join('\n\n').slice(0, 64_000)]; await addTriggers(state, ['draft_too_long']) }
      await addTriggers(state, supportRisk(text, state.policies, knowledge.config()))
      await update(state, entry => {
        if (entry.support.status !== 'pending') entry.support.status = 'collecting'
        entry.support.draft = state.bodies.join('\n\n')
        entry.support.draft_version++
        delete entry.support.question
        return entry
      })
    }).catch(error => rt.warn('ds-bot: support draft not stored: %s', error.message))
    return true
  }
  const canRoute = sessionId => locked(sessionId, async () => {
    const state = stateOf(sessionId)
    return state !== undefined && state.record.support.triggers.length === 0
  })
  const finish = sessionId => locked(sessionId, async () => {
    const state = stateOf(sessionId)
    if (!state || (!state.bodies.length && state.record.support.status !== 'collecting')) return
    const raw = state.bodies.join('\n\n')
    state.bodies = []
    if (!raw && state.record.support.question) return
    const { visible: draft, citations } = await verifyCitations(state, raw, true)
    await update(state, entry => {
      entry.support.citations = citations
      if (entry.support.draft !== draft || entry.support.question) {
        entry.support.draft = draft
        entry.support.draft_version++
        delete entry.support.question
      }
      return entry
    })
    if (needsReplyReview(state)) {
      await update(state, entry => { entry.support.status = 'pending'; return entry })
      await syncCards()
    } else if (!state.record.support.triggers.length && draft.trim()) {
      try {
        await send(state.record, draft)
        await update(state, entry => { entry.support.status = 'sent'; entry.support.final_text = draft; return entry })
      } catch (error) { await update(state, entry => { entry.support.status = 'undeliverable'; entry.support.delivery_error = error.message; return entry }) }
    } else await update(state, entry => { entry.support.status = 'no_reply'; return entry })
  })
  const holdCard = (sessionId, id, text) => locked(sessionId, async () => {
    const state = stateOf(sessionId)
    if (!state) return true
    if (state.cards.get(id) === text) return true
    await addTriggers(state, supportRisk(text, state.policies, knowledge.config()))
    await verifyCitations(state, text, false)
    if (state.bodies.length) await verifyCitations(state, state.bodies.join('\n\n'), false)
    if (!state.record.support.triggers.length) return false
    const raw = [...state.bodies, String(text)].filter(Boolean).join('\n\n')
    const { visible, citations } = await verifyCitations(state, raw, false)
    state.bodies = []
    state.cards.set(id, text)
    const draft = visible.length > 64_000 ? visible.slice(0, 64_000) : visible
    if (visible.length > 64_000) await addTriggers(state, ['draft_too_long'])
    await update(state, entry => {
      entry.support.draft = draft
      entry.support.citations = citations
      entry.support.draft_version++
      entry.support.status = 'pending'
      entry.support.question = { sessionId, id: id.slice(2) }
      return entry
    })
    await syncCards()
    return true
  })
  const list = async context => { staff(context); return (await bank.supportCases()).filter(entry => reviewable(entry.support?.status) && (!context.canAccessBot || context.canAccessBot(entry.support.bot_id))) }
  const decide = (id, action, body, context) => locked(`decision:${id}`, async () => {
    staff(context)
    const current = (await bank.supportCases()).find(entry => entry.id === id)
    if (!current?.support) throw supportError('Escalation not found', 404)
    return locked(current.support.session_id, async () => {
    if (!['approve', 'edit', 'reject', 'replace', 'close'].includes(action)) throw supportError('Invalid draft decision')
    const sends = !['reject', 'close'].includes(action)
    let record = await bank.supportSave(id, entry => {
      if (!entry?.support || (context.canAccessBot && !context.canAccessBot(entry.support.bot_id))) throw supportError('Escalation not found', 404)
      if (!reviewable(entry.support.status)) throw supportError('Draft is not ready for review', 409)
      if (entry.support.status === 'delivery_unknown' && !['reject', 'replace', 'close'].includes(action)) throw supportError('Check delivery before replacing an interrupted reply', 409)
      if (body.expected_version !== entry.support.draft_version) throw supportError('Draft changed; reload before deciding', 409)
      const text = action === 'approve' ? entry.support.draft : body.text
      if (sends && (typeof text !== 'string' || !text.trim() || text.length > 64_000)) throw supportError('Reply text is required (up to 64000 characters)')
      entry.support.status = action === 'close' ? 'closed' : action === 'reject' ? 'rejected' : 'sending'
      entry.support.decision = action
      entry.support.decisions.push({ action, actor: context.actor, at: Date.now(), draft: entry.support.draft, version: entry.support.draft_version, ...(sends ? { text } : {}) })
      if (sends) entry.support.final_text = text
      return entry
    })
    if (sends) {
      try { await send(record, record.support.final_text, action === 'approve' ? record.support.question : undefined); record = await bank.supportSave(id, entry => { entry.support.status = 'sent'; delete entry.support.delivery_error; return entry }) }
      catch (error) { record = await bank.supportSave(id, entry => { entry.support.status = 'undeliverable'; entry.support.delivery_error = error.message; return entry }) }
    }
    for (const state of turns.values()) if (state.record.id === id) state.record = record
    const chat = rt.chatOf?.(record.support.bot_id)
    if (rt.state.questions[chat]?.supportDraft?.id === id) { delete rt.state.questions[chat]; await rt.save({ required: true }) }
    await syncCards()
    return record
    })
  })
  const recover = async () => {
    for (const entry of await bank.supportCases()) {
      if (entry.support?.status !== 'sending') continue
      await locked(`decision:${entry.id}`, () => bank.supportSave(entry.id, current => {
        if (current.support.status === 'sending') {
          current.support.status = 'delivery_unknown'
          current.support.delivery_error = 'The host restarted before delivery was confirmed; verify with the customer before replacing the reply.'
        }
        return current
      }))
    }
    await syncCards()
  }
  const cardText = entry => [
    `Customer ref: ${rt.customerReferenceOf?.(entry.support.session_id) ?? entry.customer_source.chatKey}`,
    `Channel: ${entry.customer_source.connId}`, `Customer chat: ${entry.customer_source.chatKey}`,
    `Summary: ${entry.summary}`, `Status: ${entry.support.status}`, `Triggers: ${entry.support.triggers.join(', ')}`,
    `Policies: ${entry.provenance.map(item => `${item.id}@${item.version}${item.sha ? ` (${item.sha})` : ''}`).join(', ') || '(none)'}`,
    `Votes:\n${(entry.votes ?? []).map(vote => `- ${vote.judge}: ${vote.valid ? `${vote.route} (${Math.round(vote.confidence * 100)}%)` : 'No valid vote'}${vote.reason ? ` — ${vote.reason}` : ''}`).join('\n') || '(none)'}`,
    `Draft:\n${entry.support.draft}`, entry.support.delivery_error ? `Delivery: ${entry.support.delivery_error}` : '',
  ].filter(Boolean).join('\n\n')
  const queue = async context => {
    staff(context)
    const all = await (bank.allCases ? bank.allCases() : bank.supportCases())
    const items = []
    for (const entry of all) {
      if (entry.support && reviewable(entry.support.status) && (!context.canAccessBot || context.canAccessBot(entry.support.bot_id))) {
        items.push({ kind: 'support_draft', id: entry.id, bot_id: entry.support.bot_id, status: entry.support.status, created: entry.created ?? 0, case: entry })
      }
      if (entry.handoff?.status === 'pending' && (!context.canAccessBot || context.canAccessBot(entry.handoff.botId))) {
        items.push({ kind: 'routing_handoff', id: entry.id, bot_id: entry.handoff.botId, status: 'pending', created: entry.created ?? 0, case: entry })
      }
    }
    return items.sort((a, b) => a.created - b.created)
  }
  let resync = false
  const syncQueue = async () => {
    if (syncing) { resync = true; return syncing }
    syncing = (async () => {
      do {
      resync = false
      let changed = false
      const all = bank.reconcileHandoffs ? await bank.reconcileHandoffs() : await (bank.allCases ? bank.allCases() : bank.supportCases())
      const pendingSupport = all.filter(entry => entry.support?.status === 'pending')
      const pendingHandoffs = all.filter(entry => entry.handoff?.status === 'pending')
      hasPendingCards = pendingSupport.length > 0 || pendingHandoffs.length > 0
      const available = new Set(pendingSupport.map(entry => entry.id))
      for (const [sessionId, question] of Object.entries(rt.state.questions)) {
        if (question.supportDraft && !available.has(question.supportDraft.id)) {
          delete rt.state.questions[sessionId]
          changed = true
        }
      }
      const items = [
        ...pendingSupport.map(entry => ({ kind: 'support_draft', created: entry.created ?? 0, entry })),
        ...pendingHandoffs.map(entry => ({ kind: 'routing_handoff', created: entry.created ?? 0, entry })),
      ].sort((a, b) => a.created - b.created)
      for (const item of items) {
        if (item.kind === 'support_draft') {
          const { entry } = item
          const sessionId = rt.chatOf?.(entry.support.bot_id)
          if (!sessionId || rt.isCustomerPart?.(sessionId)) continue
          const existing = rt.state.questions[sessionId]
          if (existing && (existing.supportDraft?.id !== entry.id || existing.supportDraft.expected_version === entry.support.draft_version)) continue
          rt.state.questions[sessionId] = { id: `support:${entry.id}:${entry.support.draft_version}`, sessionId,
            question: 'Customer reply needs staff review', detail: cardText(entry), options: ['Approve', 'Edit', 'Reject', 'Replace'].map(label => ({ label })),
            multiSelect: false, allowCustom: true, supportDraft: { id: entry.id, expected_version: entry.support.draft_version }, askedAt: Date.now() }
          changed = true
        } else if (typeof bank.buildHandoffCard === 'function') {
          const { entry } = item
          const questionId = `triage-${entry.id}`
          if (Object.values(rt.state.questions ?? {}).some(question => question?.id === questionId)) {
            bank.markHandoffShown?.(entry.id)
            continue
          }
          const sessionId = rt.chatOf?.(entry.handoff.botId)
          if (!sessionId || rt.isCustomerPart?.(sessionId) || rt.state.questions[sessionId] !== undefined) continue
          const card = bank.buildHandoffCard(entry)
          rt.state.questions[sessionId] = card
          bank.markHandoffShown?.(entry.id)
          rt.cardShown?.(sessionId, 'question', card.question)
          changed = true
        }
      }
      if (changed) await rt.save({ required: true })
      } while (resync)
    })().finally(() => { syncing = undefined })
    return syncing
  }
  const syncCards = syncQueue
  const answer = async (sessionId, answer) => {
    const question = rt.state.questions[sessionId]
    if (!question?.supportDraft) return undefined
    const context = { staff: true, actor: 'staff-channel', sessionId }
    staff(context)
    const action = question.supportDraft.mode ?? answer.selected?.[0]?.toLowerCase()
    if (['edit', 'replace'].includes(action) && !answer.custom?.trim()) {
      question.question = `Enter the ${action === 'edit' ? 'edited' : 'replacement'} reply text`
      question.options = []
      question.supportDraft.mode = action
      await rt.save({ required: true })
      return true
    }
    await decide(question.supportDraft.id, action, { expected_version: question.supportDraft.expected_version, text: answer.custom }, context)
    return true
  }
  const admin = async (operation, args = {}, context) => {
    staff(context)
    if (operation === 'reindex') return knowledge.reindex()
    if (operation === 'list') {
      const { items, errors } = knowledge.list()
      return { items: items.map(({ file, ...item }) => item), errors }
    }
    if (operation === 'get') return knowledge.get(args.kind, args.id)
    if (operation === 'escalations') return { items: await list(context) }
    if (operation === 'queue') return { items: await queue(context) }
    if (operation === 'daily_summary') return buildDailySummary(bank, { hours: args.hours, canAccessBot: context.canAccessBot, unrestricted: context.unrestricted })
    if (operation === 'weekly_review') return buildWeeklyReview(bank, { days: args.days, canAccessBot: context.canAccessBot, unrestricted: context.unrestricted })
    if (operation === 'ensure_schedules') return ensureSupportSchedules(rt, { ...(args.body ?? {}), canAccessBot: context.canAccessBot })
    if (operation === 'decide') return decide(args.id, args.action, args.body ?? {}, context)
    return knowledge.save(args.kind, args.id, operation, args.body ?? {}, context.actor)
  }
  return { begin, search, flag, canRoute, capture, finish, holdCard, answer, admin, recover, syncCards, syncQueue, knowledge,
    hasPendingCards: () => hasPendingCards,
    idle: () => Promise.allSettled(locks.values()) }
}
