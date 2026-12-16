import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

test('support admin API isolates scopes, rejects Origin and supports publish/draft/rollback', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-support-api-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1, mainBotIds: ['b1'], bots: { b1: { id: 'b1', name: 'Support', sessionId: 's1' } },
  }))
  const ctx = fakeContext()
  ctx.workspaceRegistry = { get: () => undefined, list: () => [] }
  ctx.sessions = { flush: async () => {}, rename: async () => {} }
  const rt = createRuntime(ctx, { home })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load()
  const view = await rt.apiEndpoint('api-set', { enabled: true, port: 0 })
  const tokenFor = async scopes => (await rt.apiEndpoint('api-token-create', { name: 'support test', scopes, targetScope: 'all_public', confirmHighRisk: true })).token
  const admin = await tokenFor(['support:admin'])
  const customer = await tokenFor(['support:customer'])
  const reader = await tokenFor(['read', 'message'])
  const call = async (path, method = 'GET', body, token = admin, extra = {}) => {
    const response = await fetch(`${view.baseUrl}${path}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...extra }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    return { status: response.status, body: await response.json() }
  }
  for (const token of [customer, reader]) assert.equal((await call('/v1/support/admin/items', 'GET', undefined, token)).status, 403)
  assert.equal((await call('/v1/support/admin/items', 'GET', undefined, admin, { Origin: 'https://example.invalid' })).status, 403)
  for (const path of ['/v1/bots', '/v1/groups', '/v1/team/memory', '/v1/support/customer/conversations']) assert.equal((await call(path)).status, 403, path)
  const bot = rt.state.bots.b1
  const sessionId = rt.chatOf(bot.id)
  rt.state.questions[sessionId] = { id: 'support:test:1', question: 'Staff-only draft', supportDraft: { id: 'test', expected_version: 1 } }
  const botDetails = await call(`/v1/bots/${encodeURIComponent(bot.id)}`, 'GET', undefined, reader)
  assert.equal(botDetails.status, 200)
  assert.doesNotMatch(JSON.stringify(botDetails.body), /Staff-only draft|support:test:1/)
  delete rt.state.questions[sessionId]
  assert.equal((await call('/v1/events', 'POST', { type: 'note', text: 'must not ingest' })).status, 403)
  assert.equal((await call('/v1/runs')).status, 403)
  assert.equal((await call('/v1/bots/b1/messages', 'POST', { text: 'must not send' })).status, 403)
  const path = '/v1/support/admin/items/policy/example'
  let result = await call(path, 'POST', { text: '# Shipping policy\nunique-policy-fixture-token shipping terms' })
  assert.equal(result.status, 201)
  assert.equal(result.body.item.status, 'draft')
  assert.equal(rt.support.knowledge.search('unique-policy-fixture-token').length, 0)
  assert.equal((await call(`${path}/submit`, 'POST', {})).status, 200)
  result = await call(`${path}/publish`, 'POST', {})
  assert.equal(result.status, 200)
  const publishedVersion = result.body.item.version
  assert.equal(rt.support.knowledge.search('unique-policy-fixture-token')[0].id, 'example')
  assert.equal((await call(path, 'PATCH', { text: 'A new draft, not visible' })).status, 200)
  assert.equal(rt.support.knowledge.search('unique-policy-fixture-token')[0]?.version, publishedVersion)
  result = await call(`${path}/rollback`, 'POST', { version: publishedVersion })
  assert.equal(result.status, 200)
  assert.equal(result.body.item.status, 'published')
  assert.ok(result.body.history.length >= 5)
  assert.equal(rt.support.knowledge.search('unique-policy-fixture-token')[0].id, 'example')
  assert.equal((await call(path)).body.item.id, 'example')
  assert.equal((await call('/v1/support/admin/escalations')).status, 200)
  assert.equal((await call('/v1/support/admin/escalations/missing/approve', 'POST', { expected_version: 1 }, customer)).status, 403)
  assert.equal((await call('/v1/support/admin/reindex', 'POST', {})).status, 200)
  assert.equal((await call(path, 'DELETE', {})).body.item.status, 'retired')
  assert.equal((await call('/v1/support/admin/items/policy/invalid', 'POST', { text: '' })).status, 400)
})
