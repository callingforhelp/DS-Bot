import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { SUPPORT_HOLDING } from '../src/host/support.js'

test('customer support API isolates website customers, supports attachments, escalation approval and question answers', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-support-web-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1, mainBotIds: ['b1'], bots: { b1: { id: 'b1', name: 'Support', sessionId: 's1' } },
  }))
  const ctx = fakeContext()
  const sessionEventListeners = []
  const origOn = ctx.on
  ctx.on = (name, fn, opts) => {
    if (name === 'session/event') sessionEventListeners.push(fn)
    return origOn(name, fn, opts)
  }
  const emitSession = (session, event) => { for (const fn of sessionEventListeners) fn(session, event) }
  ctx.workspaceRegistry = { get: () => undefined, list: () => [] }
  ctx.sessions = { flush: async () => {}, rename: async () => {} }
  const rt = createRuntime(ctx, { home })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load()

  // Stub isolated customerPart, sendUser, and answerQuestion on this test runtime
  const parts = new Map()
  const identities = new Map()
  const sentToModel = []
  const answered = []
  rt.customerPart = async (botId, connId, chatKey) => {
    const key = `${botId}:${connId}:${chatKey}`
    let sid = parts.get(key)
    if (!sid) {
      sid = `cust-${parts.size + 1}`
      parts.set(key, sid)
      identities.set(sid, { connId, chatKey })
      rt.chatOwners.set(sid, botId)
      rt.state.bots[botId].tasks ??= []
      rt.state.bots[botId].tasks.push({ id: sid, kind: 'customer', sessionId: sid, customer: { connId, chatKey } })
    }
    return sid
  }
  rt.isCustomerPart = sid => identities.has(sid)
  rt.customerIdentityOf = sid => identities.get(sid)
  rt.displayItems = (_sid, events) => events
    .filter(ev => ev.type === 'assistant/message')
    .map(ev => ({ kind: 'bot', text: ev.data.text }))
  rt.sendUser = async ({ sessionId, content, requestId }) => {
    sentToModel.push({ sessionId, content, requestId })
    const text = content.filter(p => p.type === 'text').map(p => p.text).join('\n')
    emitSession({ id: sessionId }, { type: 'user/message', data: { content, source: { rpcId: requestId } } })
    if (text.includes('scam')) {
      emitSession({ id: sessionId }, { type: 'assistant/message', data: { text: 'Staff-reviewed refund offer.' } })
    } else {
      emitSession({ id: sessionId }, { type: 'assistant/message', data: { text: `Echo: ${text.slice(0, 80)}` } })
    }
    emitSession({ id: sessionId }, { type: 'turn/end', data: {} })
    return { sessionId, durable: true }
  }
  rt.answerQuestion = async (sessionId, questionId, payload) => {
    answered.push({ sessionId, questionId, payload })
    delete rt.state.questions[sessionId]
  }

  const view = await rt.apiEndpoint('api-set', { enabled: true, port: 0 })
  const tokenFor = async scopes => (await rt.apiEndpoint('api-token-create', { name: 'web test', scopes, targetScope: 'all_public', confirmHighRisk: true })).token
  const customerToken = await tokenFor(['support:customer'])
  const adminToken = await tokenFor(['support:admin'])

  const call = async (path, method = 'GET', body, token = customerToken, extra = {}) => {
    const response = await fetch(`${view.baseUrl}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...extra },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    return { status: response.status, body: await response.json() }
  }

  // Scope isolation & Origin rejection
  assert.equal((await call('/v1/support/messages', 'POST', { customer_id: 'a', text: 'hi' }, adminToken)).status, 403)
  assert.equal((await call('/v1/support/admin/queue', 'GET', undefined, customerToken)).status, 403)
  assert.equal((await call('/v1/support/messages', 'POST', { customer_id: 'a', text: 'hi' }, customerToken, { Origin: 'https://evil.example' })).status, 403)

  // Safe reply + STEP attachment for Customer A
  const stepData = Buffer.from('ISO-10303-21;\nHEADER;\nFILE_NAME(\'bracket.step\',\'2026-01-01\',(\'a\'),(\'b\'),\'c\',\'d\',\'e\');\nFILE_SCHEMA((\'AP214\'));\nENDSEC;\nDATA;\n#1=CARTESIAN_POINT(\'\',(0.,0.,0.));\nENDSEC;\nEND-ISO-10303-21;').toString('base64')
  const resA = await call('/v1/support/messages', 'POST', {
    tenant: 'shop',
    customer_id: 'cust-A',
    text: 'Please quote this part',
    attachments: [{ name: 'bracket.step', media_type: 'application/step', data_base64: stepData }],
    wait_ms: 2000,
  })
  assert.equal(resA.status, 200)
  assert.equal(resA.body.ok, true)
  assert.equal(resA.body.messages.length, 1)
  assert.ok(resA.body.messages[0].text.includes('Please quote this part'))
  assert.ok(sentToModel[0].content.some(part => part.type === 'text' && part.text.includes('bracket.step')))

  // Customer B cannot see Customer A's messages
  const pollB = await call('/v1/support/messages?tenant=shop&customer_id=cust-B')
  assert.equal(pollB.status, 200)
  assert.equal(pollB.body.messages.length, 0)

  // Risky message from Customer B gets holding reply, then staff approves via admin API and delivers to B only
  const resB = await call('/v1/support/messages', 'POST', {
    tenant: 'shop',
    customer_id: 'cust-B',
    text: 'This is a scam, refund 200 CNY',
    wait_ms: 2000,
  })
  assert.equal(resB.status, 200)
  await rt.support.idle()
  const pollBHold = await call('/v1/support/messages?tenant=shop&customer_id=cust-B')
  assert.equal(pollBHold.body.messages.length, 1)
  assert.equal(pollBHold.body.messages[0].text, SUPPORT_HOLDING)

  const queue = await call('/v1/support/admin/queue', 'GET', undefined, adminToken)
  assert.equal(queue.status, 200)
  assert.equal(queue.body.items.length, 1)
  const draftItem = queue.body.items[0]
  assert.equal(draftItem.kind, 'support_draft')

  const approve = await call(`/v1/support/admin/escalations/${draftItem.id}/approve`, 'POST', {
    expected_version: draftItem.case.support.draft_version,
  }, adminToken)
  assert.equal(approve.status, 200)

  const pollBAfter = await call(`/v1/support/messages?tenant=shop&customer_id=cust-B&after=${pollBHold.body.messages[0].seq}`)
  assert.equal(pollBAfter.body.messages.length, 1)
  assert.equal(pollBAfter.body.messages[0].text, 'Staff-reviewed refund offer.')
  // Customer A still only has its own 1 message
  const pollAAfter = await call('/v1/support/messages?tenant=shop&customer_id=cust-A')
  assert.equal(pollAAfter.body.messages.length, 1)

  // Open question card on Customer A: delivered to A, B gets 404 trying to answer it, A succeeds
  rt.state.questions[resA.body.session_id] = {
    id: 'wq-1',
    question: 'Choose material',
    options: [{ label: 'Aluminum 6061' }, { label: 'Stainless 304' }],
    multiSelect: false,
    allowCustom: true,
    askedAt: Date.now(),
  }
  await rt.supportWeb.syncWebsiteQuestions()
  const pollAQ = await call('/v1/support/messages?tenant=shop&customer_id=cust-A')
  assert.equal(pollAQ.body.open_questions.length, 1)
  assert.equal(pollAQ.body.open_questions[0].id, 'wq-1')

  const crossAnswer = await call('/v1/support/questions/wq-1/answer', 'POST', {
    tenant: 'shop',
    customer_id: 'cust-B',
    selected: ['Aluminum 6061'],
  })
  assert.equal(crossAnswer.status, 404)

  const ownAnswer = await call('/v1/support/questions/wq-1/answer', 'POST', {
    tenant: 'shop',
    customer_id: 'cust-A',
    selected: ['Aluminum 6061'],
  })
  assert.equal(ownAnswer.status, 200)
  assert.deepEqual(answered[0], { sessionId: resA.body.session_id, questionId: 'wq-1', payload: { selected: ['Aluminum 6061'] } })
})
