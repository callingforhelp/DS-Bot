import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const read = 'schedule:read'
const manage = 'schedule:manage'
const create = { bot: 'b1', title: 'Review', prompt: 'Check the reading list', when: { kind: 'every', minutes: 15 } }

async function setup(t, disabled = false) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-schedule-gateway-'))
  const bots = Object.fromEntries(['b1', 'b2', 'b3'].map((id, i) => [id, {
    id, name: `Bot ${i}`, role: '', instructions: '', sessionId: `chat-${id}`, private: i === 2, createdAt: i + 1,
  }]))
  writeFileSync(join(home, 'state.json'), JSON.stringify({ version: 1, mainBotIds: ['b1'], revision: 1, bots,
    rooms: { g: { id: 'g', name: 'Group', members: ['b1', 'b2'], admin: 'b1', createdAt: 1 } }, exchanges: [], exchangeTurns: {} }))
  const entries = new Map()
  const edits = []
  let seq = 0
  const schedule = {
    async catalog() {
      await schedule.beforeRead?.()
      return [...entries.values()].map(task => ({ ...task, involvedSessionIds: ['unrelated'], lastDelivery: { text: 'sensitive' } }))
    },
    async create({ title, prompt, timing, target }) {
      const id = `task-${++seq}`
      entries.set(id, { id, title, prompt, target, kind: timing.kind, timing, scheduledAt: '2099-01-01T00:00:00Z', updatedAt: String(seq), status: 'active' })
      return { id }
    },
    async edit(request) {
      edits.push(request)
      const { id, patch, action, expectedUpdatedAt } = request
      const entry = entries.get(id)
      if (!entry || expectedUpdatedAt !== entry.updatedAt || schedule.conflict) return { code: 'schedule_conflict' }
      if (action === 'delete') return { id, deleted: entries.delete(id) }
      if (patch.active !== undefined) entry.status = patch.active ? 'active' : 'paused'
      Object.assign(entry, patch, { updatedAt: String(++seq) })
      return entry
    },
  }
  const ctx = fakeContext({ services: disabled ? {} : { schedule } })
  const rt = createRuntime(ctx, { home })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  const { mcpUrl } = await rt.apiEndpoint('api-set', { enabled: true, port: 0 })
  const grant = async (scopes, extra = {}) => {
    const { token, meta } = await rt.apiEndpoint('api-token-create', { name: 'Offline fixture', scopes, botIds: ['b1'], confirmHighRisk: true, ...extra })
    const rpc = async (method, params) => {
      const response = await fetch(mcpUrl, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', method, params, id: 1 }) })
      const { result } = await response.json()
      assert.ok(result, `MCP HTTP ${response.status}`)
      return result
    }
    return {
      names: async () => (await rpc('tools/list')).tools.filter(tool => tool.name.includes('_schedule')).map(tool => tool.name),
      call: async (action, args) => {
        const result = await rpc('tools/call', { name: `dsbot_${action}_schedule${action === 'list' ? 's' : ''}`, arguments: args })
        return result.isError ? JSON.parse(result.content[0].text) : result.structuredContent
      },
      revoke: () => rt.apiEndpoint('api-token-revoke', { keyId: meta.keyId }),
    }
  }
  return { rt, grant, schedule, entries, edits }
}

test('gateway grants are opt-in, separate and never inherited from old wildcard or message scopes', async t => {
  const { grant } = await setup(t)
  await assert.rejects(grant([manage], { confirmHighRisk: false }), /confirmation/)
  for (const scopes of [undefined, ['*'], ['read', 'message', 'team:manage']]) {
    const client = await grant(scopes)
    assert.deepEqual(await client.names(), [])
    assert.equal((await client.call('create', create)).error.code, 'api/scope-required')
  }
  const reader = await grant([read])
  assert.deepEqual(await reader.names(), ['dsbot_list_schedules'])
  assert.equal((await reader.call('delete', { bot: 'b1', id: 'x' })).error.code, 'api/scope-required')
  const writer = await grant([manage])
  assert.equal((await writer.names()).length, 5)
  assert.equal((await writer.call('list', { bot: 'b1' })).error.code, 'api/scope-required')
})

test('gateway drives the existing scheduler in place without exposing Session or delivery details', async t => {
  const { grant, entries, edits, schedule } = await setup(t)
  const { call } = await grant([read, manage])
  const { id } = await call('create', create)
  assert.ok(id)
  const target = { bot: 'b1', id }
  const item = entries.get(id)
  assert.deepEqual(item.target, { kind: 'session', sessionId: 'chat-b1' })
  assert.deepEqual(item.timing, { kind: 'every', every_seconds: 900 })
  assert.match(item.prompt, /^\[Scheduled via DS Bot API .*\] Check the reading list$/)
  const list = await call('list', { bot: 'b1' })
  assert.deepEqual(list.tasks.map(task => task.id), [id])
  assert.doesNotMatch(JSON.stringify(list), /sensitive|chat-b1|unrelated|Session/)
  assert.equal((await call('pause', target)).id, id)
  assert.equal(item.status, 'paused')
  assert.equal((await call('update', { ...target, title: 'Weekly', when: { kind: 'weekly', weekdays: [5, 1], timeZone: 'UTC', time: '09:30' } })).id, id)
  assert.equal(item.title, 'Weekly')
  assert.deepEqual(item.timing.weekly, { weekdays: [1, 5], time: '09:30:00', time_zone: 'UTC' })
  assert.equal(item.status, 'paused')
  assert.equal((await call('resume', target)).id, id)
  assert.equal(item.status, 'active')
  schedule.conflict = true
  assert.equal((await call('delete', target)).error.code, 'schedule/refused')
  assert.equal(entries.size, 1)
  schedule.conflict = false
  assert.equal((await call('delete', target)).id, id)
  assert.equal(entries.size, 0)
  assert.ok(edits.every(edit => typeof edit.expectedUpdatedAt === 'string'))
})

test('rejects invalid timing and arbitrary targets; isolates other Bots, private Bots and groups', async t => {
  const { grant, schedule, entries, edits } = await setup(t)
  const { call } = await grant([read, manage], { privateBotIds: ['b3'], confirmPrivate: true, roomIds: ['g'] })
  for (const bot of ['b2', 'b3', 'g', 'chat-b1', 'missing']) {
    assert.equal((await call('create', { ...create, bot })).error.code, 'bot/not-found')
    assert.equal((await call('list', { bot })).error.code, 'bot/not-found')
  }
  for (const when of [{ kind: 'every', minutes: '5' }, { kind: 'every', minutes: 0 }, { kind: 'at', at: '2099-02-30T09:00:00Z' },
    { kind: 'at', at: '2020-01-01T00:00Z' }, { kind: 'daily', time: '24:00', timeZone: 'UTC' },
    { kind: 'weekly', time: '12:00', timeZone: 'UTC', weekdays: [1, 8] }, { kind: 'daily', time: '09:00', timeZone: 'Bogus/Time' }]) {
    assert.ok((await call('create', { ...create, when })).error)
  }
  for (const extra of [{ sessionId: 'chat-b2' }, { prompt: false }, { title: ' ' }, { target: 'g' }]) assert.ok((await call('create', { ...create, ...extra })).error)
  assert.equal(entries.size, 0)
  for (const sessionId of ['chat-b2', 'chat-b3', 'g']) {
    const { id } = await schedule.create({ title: 'Hidden', prompt: 'Hidden', timing: { kind: 'daily' }, target: { kind: 'session', sessionId } })
    for (const action of ['pause', 'resume', 'delete', 'update']) {
      const args = { id, bot: 'b1', ...(action === 'update' ? { title: 'Changed' } : {}) }
      assert.equal((await call(action, args)).error.code, 'schedule/not-found')
    }
  }
  assert.deepEqual((await call('list', { bot: 'b1' })).tasks, [])
  assert.equal(edits.length, 0)
})

test('rechecks grants after the final scheduler lookup and fails closed when disabled', async t => {
  const { schedule, grant, edits } = await setup(t)
  const client = await grant([manage])
  const { id } = await client.call('create', create)
  let n = 0
  schedule.beforeRead = async () => { if (++n === 2) await client.revoke() }
  assert.equal((await client.call('update', { bot: 'b1', id, prompt: 'Changed' })).error.code, 'api/token-changed')
  assert.equal(edits.length, 0)
  const off = await setup(t, true)
  assert.equal((await (await off.grant([manage])).call('create', create)).error.code, 'schedule/unavailable')
})
