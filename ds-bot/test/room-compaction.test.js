import assert from 'node:assert/strict'
import { test } from 'node:test'
import { install as partsInstall } from '../src/host/parts.js'
import { fakeContext } from './fake-ctx.js'

const textTokens = count => '字'.repeat(count)
const row = (text, time = 10, who = 'Coder') => ({ who, name: who, text, time })

function harness({ rows = [], decision = '{"action":"compact","reason":"still working"}', config = {}, room: roomFields = {}, readonly = false } = {}) {
  const ctx = fakeContext({ services: { tokenMeter: { measure: () => ({ totalTokens: 0 }) } } })
  const warnings = []
  const stewardCalls = []
  const rowCalls = []
  const room = {
    id: 'r1',
    name: '1+1 Routing',
    members: ['b1'],
    admin: 'b1',
    sessionId: 'r1',
    sessions: { b1: 's_member' },
    createdAt: 1,
    parts: [],
    tasks: {},
    ...roomFields,
  }
  const never = new Promise(() => {})
  const agent = {
    id: 'r1',
    session: {
      id: 'r1',
      header: { cwd: '/tmp/team' },
      requestHeader: () => ({ config: { provider: 'mock', model: 'room-model' } }),
      deriveMessages: () => [],
      toolHistory: () => [],
    },
    inbox: { nextStep: [], nextTurn: [] },
    whenIdle: () => never,
    runMaintenance: async fn => fn(new AbortController().signal),
    followup: () => {},
  }
  ctx.llm = { resolveModelInfo: async () => ({}) }
  ctx.sessions = { flush: async () => {} }
  ctx.workspaceRegistry = { archiveSession: async () => {} }
  const rt = {
    ctx,
    home: '/unused',
    config: { kevUrl: 'off', stewardModel: 'openai-metered/gpt-6.2-sol', ...config },
    state: {
      bots: { b1: { id: 'b1', sessionId: 'b1', name: 'Coder', role: '', instructions: '', createdAt: 1 } },
      rooms: { r1: room },
      questions: {},
      views: {},
      switching: {},
    },
    warn: (...args) => warnings.push(args.map(String).join(' ')),
    async save() {},
    async load() {},
    readOnly: () => (readonly ? {} : undefined),
    botOf: id => (id === 'b1' ? rt.state.bots.b1 : undefined),
    roomOf: id => (id === 'r1' ? room : undefined),
    selfOf: () => undefined,
    isBotSession: () => false,
    isLocalAgentRoute: () => false,
    chatOwners: new Map(),
    groupOwners: new Map(),
    pastOwners: new Map(),
    roomOwners: new Map([['r1', 'r1']]),
    teamTools: [],
    live: new Map(),
    roomProgress: new Map(),
    waitingView: () => ({}),
    groupLinesAfter: async (roomId, from) => {
      rowCalls.push({ roomId, from })
      return rows.filter(row => row.seq === undefined || row.seq > from)
    },
    groupSessionsOf: () => [],
    unreadOf: () => [],
    sessionOfRoom: () => room.sessionId,
    workDirOf: () => '/tmp/team',
    teamFolder: () => '/tmp/team',
    isFolder: async () => true,
    resolveAgent: async () => agent,
    tagUsage: messages => messages,
    assembleLlm: async (options) => {
      stewardCalls.push(options)
      return {
        finish: { kind: 'stop' },
        blocks: () => [{ type: 'text', text: decision }],
      }
    },
  }
  rt.liveOf = (id) => {
    if (!rt.live.has(id)) rt.live.set(id, {})
    return rt.live.get(id)
  }
  partsInstall(rt)
  const preStep = ctx.listeners.get('agent/pre-step').at(-1)
  const step = () => preStep({ agent, messages: [], step: 1, signal: AbortSignal.timeout(5_000) }, async () => 'next')
  return { rt, room, step, stewardCalls, rowCalls, warnings }
}

test('a room past the soft token limit moves on when the steward says switch', async () => {
  const env = harness({ rows: [row(textTokens(60_000))], decision: '{"action":"switch","reason":"at a stopping point"}' })
  const answer = await env.step()
  assert.equal(answer.kind, 'enter')
  assert.equal(env.stewardCalls.length, 1)
  assert.equal(env.stewardCalls[0].provider, 'openai-metered')
  assert.equal(env.stewardCalls[0].model, 'gpt-6.2-sol')
  assert.equal(env.stewardCalls[0].purpose, 'compaction')
})

test('a room past the soft token limit stays when the steward says compact', async () => {
  const env = harness({ rows: [row(textTokens(60_000))] })
  const answer = await env.step()
  assert.equal(answer, 'next')
  assert.equal(env.stewardCalls.length, 1)
  assert.equal([...env.rt.switchJobs()].length, 0)
})

test('a room past the hard token limit moves on without asking the steward', async () => {
  const env = harness({ rows: [row(textTokens(90_000))] })
  const answer = await env.step()
  assert.equal(answer.kind, 'enter')
  assert.equal(env.stewardCalls.length, 0)
})

test('room size reads the shared transcript from the first ledger row', async () => {
  const env = harness({ rows: [row('short')] })
  assert.equal(await env.step(), 'next')
  assert.ok(env.rowCalls.length > 0, 'the transcript was not read')
  assert.ok(env.rowCalls.every(call => call.roomId === 'r1' && call.from === 0), `bad row reads: ${JSON.stringify(env.rowCalls)}`)
})

test('the steward recheck watermark resets when the room part moves', async () => {
  const rows = [row(textTokens(60_000), 10)]
  const env = harness({ rows })
  assert.equal(await env.step(), 'next')
  assert.equal(env.stewardCalls.length, 1)

  env.room.parts.push({ sessionId: 'old', endedAt: 100 })
  rows.length = 0
  rows.push(row(textTokens(60_000), 101))
  assert.equal(await env.step(), 'next')
  assert.equal(env.stewardCalls.length, 2, 'the fresh part was not checked at the soft line')
})

test('new ledger sequence is counted even at the previous end timestamp', async () => {
  const env = harness({
    rows: [{ ...row(textTokens(90_000), 100), seq: 11 }],
    room: { parts: [{ sessionId: 'old', endedAt: 100, groupSeq: 10 }] },
  })
  assert.equal((await env.step()).kind, 'enter')
  assert.ok(env.rowCalls.some(call => call.from === 10))
})

test('a room that becomes busy during the transcript read does not move', async () => {
  const env = harness({ rows: [row(textTokens(90_000))] })
  const read = env.rt.groupLinesAfter
  env.rt.groupLinesAfter = async (...args) => {
    const lines = await read(...args)
    env.rt.roomProgress.set('new-round', { roomId: 'r1', slots: [] })
    return lines
  }
  assert.equal(await env.step(), 'next')
  assert.equal([...env.rt.switchJobs()].length, 0)
})

test('a room that becomes busy while the steward decides does not move', async () => {
  const env = harness({ rows: [row(textTokens(60_000))], decision: '{"action":"switch","reason":"done"}' })
  const ask = env.rt.assembleLlm
  env.rt.assembleLlm = async (...args) => {
    const answer = await ask(...args)
    env.rt.roomProgress.set('new-round', { roomId: 'r1', slots: [] })
    return answer
  }
  assert.equal(await env.step(), 'next')
  assert.equal([...env.rt.switchJobs()].length, 0)
})

test('a short, busy, or already-ended room transcript does not move', async () => {
  const short = harness({ rows: [row(textTokens(59_999))] })
  assert.equal(await short.step(), 'next')
  assert.equal(short.stewardCalls.length, 0)

  const busy = harness({
    rows: [row(textTokens(90_000))],
    room: { tasks: { t1: { id: 't1', botId: 'b1', goal: 'active work', status: 'active', startedAt: 1, updatedAt: 2, progress: '' } } },
  })
  assert.equal(await busy.step(), 'next')
  assert.equal(busy.stewardCalls.length, 0)

  const ended = harness({
    rows: [row(textTokens(90_000), 50), row('new words', 101)],
    room: { parts: [{ sessionId: 'old', endedAt: 100 }] },
  })
  assert.equal(await ended.step(), 'next')
  assert.equal(ended.stewardCalls.length, 0)
})
