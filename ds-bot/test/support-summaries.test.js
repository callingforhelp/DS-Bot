import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { DAILY_SCHEDULE_TITLE, WEEKLY_SCHEDULE_TITLE } from '../src/host/support-summaries.js'

test('support daily summary, weekly review and schedule provisioning keep private lessons unpublished', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-support-sum-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1, mainBotIds: ['b1'], bots: { b1: { id: 'b1', name: 'Support', sessionId: 's1' } },
  }))
  const ctx = fakeContext()
  ctx.workspaceRegistry = { get: () => undefined, list: () => [] }
  ctx.sessions = { flush: async () => {}, rename: async () => {} }
  const rt = createRuntime(ctx, { home })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load()

  // Seed cases via supportSave (1 website escalated draft + 1 IM misroute with unpublished private lesson)
  const now = Date.now()
  const bank = rt.teamTools.find(tool => tool.name === 'triage_cases')
  assert.ok(bank)
  const logged = JSON.parse(await bank.execute({ action: 'log', customer: 'cust-1', summary: 'STEP tolerance inquiry', routed_to: 'quote', reason: 'matched quote' }, { agent: { id: 's1' } }))
  const caseId = logged.id
  assert.ok(caseId)
  await bank.execute({
    action: 'outcome',
    id: caseId,
    result: 'misrouted',
    correct_route: 'drawing_review',
    lesson: 'Tolerance checks on STEP models go to drawing_review',
  }, { agent: { id: 's1' } })

  // Mock scheduleEndpoint to verify idempotent schedule creation
  const createdSchedules = []
  rt.scheduleEndpoint = async (endpoint, body) => {
    if (endpoint === 'schedules') {
      return { available: true, tasks: createdSchedules.map((s, idx) => ({ id: `sch-${idx}`, botId: s.target, title: s.title, status: 'active' })) }
    }
    if (endpoint === 'schedule-create') {
      createdSchedules.push(body)
      return { available: true, tasks: [] }
    }
    throw new Error(`Unexpected endpoint ${endpoint}`)
  }

  const view = await rt.apiEndpoint('api-set', { enabled: true, port: 0 })
  const tokenFor = async scopes => (await rt.apiEndpoint('api-token-create', { name: 'sum test', scopes, targetScope: 'all_public', confirmHighRisk: true })).token
  const adminToken = await tokenFor(['support:admin'])
  const customerToken = await tokenFor(['support:customer'])
  const call = async (path, method = 'GET', body, token = adminToken) => {
    const res = await fetch(`${view.baseUrl}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    return { status: res.status, body: await res.json() }
  }

  // Scope isolation
  assert.equal((await call('/v1/support/admin/summaries/daily', 'GET', undefined, customerToken)).status, 403)
  assert.equal((await call('/v1/support/admin/summaries/weekly', 'GET', undefined, customerToken)).status, 403)
  assert.equal((await call('/v1/support/admin/schedules/ensure', 'POST', {}, customerToken)).status, 403)

  // Daily summary
  const daily = await call('/v1/support/admin/summaries/daily?hours=24')
  assert.equal(daily.status, 200)
  assert.equal(daily.body.total_cases, 1)
  assert.equal(daily.body.unpublished_lessons, 1)
  assert.ok(daily.body.markdown.includes('Support Daily Summary'))
  assert.ok(daily.body.from && daily.body.to && now > 0)

  // Weekly review surfaces unpublished private lessons without publishing them
  const weekly = await call('/v1/support/admin/summaries/weekly?days=7')
  assert.equal(weekly.status, 200)
  assert.equal(weekly.body.total_cases, 1)
  assert.equal(weekly.body.misroutes_count, 1)
  assert.equal(weekly.body.unpublished_lessons.length, 1)
  assert.equal(weekly.body.unpublished_lessons[0].status, 'private_pending_staff_review')
  assert.equal(weekly.body.unpublished_lessons[0].corrected_to, 'drawing_review')
  assert.ok(weekly.body.markdown.includes('never auto-published'))

  // Idempotent schedule provisioning
  const firstEnsure = await call('/v1/support/admin/schedules/ensure', 'POST', { bot_id: 'b1', time_zone: 'Asia/Shanghai' })
  assert.equal(firstEnsure.status, 200)
  assert.equal(firstEnsure.body.available, true)
  assert.deepEqual(firstEnsure.body.created.map(c => c.title), [DAILY_SCHEDULE_TITLE, WEEKLY_SCHEDULE_TITLE])
  assert.deepEqual(createdSchedules[1].when.weekdays, [1])
  assert.equal(firstEnsure.body.existing.length, 0)

  const secondEnsure = await call('/v1/support/admin/schedules/ensure', 'POST', { bot_id: 'b1', time_zone: 'Asia/Shanghai' })
  assert.equal(secondEnsure.status, 200)
  assert.equal(secondEnsure.body.created.length, 0)
  assert.equal(secondEnsure.body.existing.length, 2)
})
