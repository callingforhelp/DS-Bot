import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

for (const [name, sweepOptions] of [
  ['daily', {}],
  ['manual', { ownOnly: true, compact: true, reportSkipped: true, reason: 'manual-maintenance' }],
]) {
  test(`${name} idle sweep never reads a customer transcript and still reviews the staff chat`, async (t) => {
    const home = mkdtempSync(join(tmpdir(), 'dsb-customer-idle-sweep-'))
    const customerId = 'customer-session'
    const staffId = 'b_support'
    const transcripts = new Map([[customerId, 'synthetic customer transcript'], [staffId, 'synthetic staff transcript']])
    const agents = new Map([...transcripts.keys()].map(id => [id, {
      id,
      status: 'idle',
      inbox: { nextStep: [], nextTurn: [] },
      session: {
        id,
        header: { cwd: home },
        seq: 1,
        snapshotEvents: () => [],
        estimateTokens: () => 20_000,
        deriveMessages: () => [],
        requestHeader: () => ({ config: { provider: 'mock', model: 'test' } }),
      },
    }]))
    writeFileSync(join(home, 'state.json'), JSON.stringify({
      version: 1,
      mainBotIds: [staffId],
      revision: 1,
      rooms: {},
      exchanges: [],
      questions: {},
      bots: {
        [staffId]: {
          id: staffId, sessionId: staffId, name: 'Support', role: '', instructions: '', createdAt: 1,
          tasks: [{
            id: 'customer-task', origin: 'customer', status: 'waiting_customer', sessionId: customerId,
            customer: { connId: 'mock-wecom', chatKey: 'mock-customer' }, title: 'Test request', startedAt: 1,
          }],
        },
      },
    }))
    const ctx = fakeContext({ services: { agents, sessions: { get: id => agents.get(id)?.session }, llm: {} } })
    t.after(async () => {
      await ctx.dispose()
      rmSync(home, { recursive: true, force: true })
    })
    const rt = createRuntime(ctx, { home })
    await rt.load()
    assert.equal(rt.isCustomerPart(customerId), true)
    assert.equal(rt.isCustomerPart(staffId), false)
    assert.equal(rt.chatOwners.get(customerId), staffId)

    const reads = []
    rt.eventsBackwards = async function* (id) {
      reads.push(id)
      yield {
        type: 'user/message', seq: 1, time: 1,
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: transcripts.get(id) }] },
      }
    }
    const reviewed = []
    rt.kevSteward = async ({ lines }) => {
      reviewed.push(lines.map(line => line.text))
      return { action: 'switch' }
    }
    const results = await rt.sweepIdleParts({ minMessages: 1, minTokens: 0, idleMs: 0, now: 100_000, dryRun: true, ...sweepOptions })

    assert.deepEqual(reviewed, [[transcripts.get(staffId)]], 'only the staff transcript may reach the mock steward')
    assert.deepEqual(reads, [staffId], 'customer content must not be read by the idle sweep')
    assert.deepEqual(results.map(({ id, action }) => ({ id, action })), [{ id: staffId, action: 'switch' }])
  })
}
