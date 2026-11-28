import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import * as Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import { createRuntime } from '../index.js'
import { buildGroupTrace, collectPairRecords, pairBookName, saveGroupTrace, summarizeRouting } from '../src/host/group-trace.js'
import { fakeContext } from './fake-ctx.js'

const SessionPersistence = typeof Jsonl.apply === 'function' ? Jsonl : Jsonl.default

async function dshRegistry(t, root, live, plugin) {
  const host = new Context()
  t.after(() => host.fiber.dispose())
  await host.plugin(Storage)
  await host.plugin(StorageJson, { root: join(root, 'storage') })
  await host.plugin(StorageDomain, { backend: 'json' })
  await host.plugin(SessionPersistence, { root: join(root, 'sessions') })
  await host.plugin({ name: 'live-sessions', apply: inner => inner.provide('sessions', { list: () => [], get: id => (live.includes(id) ? {} : undefined) }) })
  await host.plugin({
    name: 'plugin-hooks',
    apply: (inner) => {
      const hooks = name => plugin.listeners.get(name) ?? []
      inner.on('workspace/session-stop', payload => Promise.all(hooks('workspace/session-stop').map(listener => listener(payload))))
      inner.on('workspace/session-activity', (payload, next) => hooks('workspace/session-activity').reduceRight((rest, listener) => () => listener(payload, rest), next)())
    },
  })
  await host.plugin(WorkspaceRegistry)
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('the Workspace registry did not start')), 5000)
    host.inject(['workspaceRegistry'], (inner) => {
      clearTimeout(timer)
      resolve(inner.workspaceRegistry)
    })
  })
}

test('collectPairRecords gathers inter-bot exchanges and summarizeRouting counts loops', () => {
  const books = {
    [pairBookName('bot_coder', 'bot_planner')]: [
      { seq: 1, at: 100, fromName: 'Planner', toName: 'Coder', kind: 'request', text: 'Implement /decisions' },
      { seq: 2, at: 300, fromName: 'Coder', toName: 'Planner', kind: 'reply', text: 'Done: 12/12 pass' },
    ],
    [pairBookName('bot_coder', 'bot_reviewer')]: [
      { seq: 1, at: 200, fromName: 'Coder', toName: 'Reviewer', kind: 'review', text: 'Check diff' },
      { seq: 2, at: 250, fromName: 'Reviewer', toName: 'Coder', kind: 'review', text: 'Fix edge case' },
      { seq: 3, at: 280, fromName: 'Coder', toName: 'Reviewer', kind: 'review', text: 'Fixed, recheck' },
      { seq: 4, at: 290, fromName: 'Reviewer', toName: 'Coder', kind: 'review', text: 'LGTM sk-ant-api03-1234567890abcdef1234567890abcdef' },
    ],
  }
  const records = collectPairRecords({
    members: ['bot_planner', 'bot_coder', 'bot_reviewer'],
    readBook: name => books[name] ?? [],
    sinceAt: 50,
    untilAt: 500,
  })
  assert.equal(records.length, 6)
  assert.equal(records[0].from, 'Planner')
  assert.equal(records[4].text, '[redacted-secret]')

  const routing = summarizeRouting(
    [
      { seq: 1, at: 50, from: 'user', text: 'Ship feature' },
      { seq: 2, at: 350, from: 'Planner', text: 'All checks pass' },
    ],
    records,
  )
  assert.equal(routing.interBotCount, 6)
  assert.equal(routing.loopCount, 2)
  assert.deepEqual(routing.uniqueBots, ['Coder', 'Planner', 'Reviewer'])
  assert.deepEqual(routing.handoffSequence, ['user', 'Planner', 'Coder', 'Reviewer', 'Coder', 'Reviewer', 'Coder', 'Planner'])
})

test('buildGroupTrace + saveGroupTrace persist project context, interactions, inter-bot trace, and index.jsonl', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-group-trace-'))
  try {
    const room = {
      id: 'room-1plus1',
      name: '1+1 Routing',
      goal: 'Ship closed-loop decisions',
      members: ['b1', 'b2'],
      tasks: {
        t1: { id: 't1', botId: 'b1', goal: 'Implement broker API', status: 'done', progress: '', result: '19/19 passed', startedAt: 100, updatedAt: 200 },
        t2: { id: 't2', botId: 'b2', goal: 'Deploy to EC2', status: 'active', progress: 'queued', startedAt: 210, updatedAt: 220 },
      },
    }
    const trace = buildGroupTrace({
      room,
      bot: { id: 'b1', name: 'Coder' },
      agentId: 'sess-b1',
      reason: 'daily-sweep',
      tokens: 18400,
      note: 'Implemented /decisions',
      kevDecision: { action: 'switch', pSwitch: 0.84, confident: true, factors: { pAction: 0.9, pSkip: 0.05, pWait: 0.02, pNext: 0.01 } },
      workDir: '/Users/chief/ds-bot-dev/src',
      groupRows: [{ seq: 1, at: 110, botId: 'b1', from: 'Coder', text: 'Updated broker.py' }],
      pairRecords: [{ pair: 'pair-b1-b2', seq: 1, at: 150, from: 'Coder', to: 'Reviewer', kind: 'request', text: 'Review commit' }],
      startedAt: 90,
      endedAt: 300,
      botNameOf: id => (id === 'b1' ? 'Coder' : 'Reviewer'),
    })
    assert.equal(trace.schema, 'ds-bot/group-trace/v1')
    assert.equal(trace.project.completedTasks.length, 1)
    assert.equal(trace.project.openTasks.length, 1)
    assert.deepEqual(trace.kevDecision.factors, { pAction: 0.9, pSkip: 0.05, pWait: 0.02, pNext: 0.01 })

    const saved = await saveGroupTrace({ home, trace })
    const dir = join(home, 'memory', 'groups', 'room-1plus1', 'traces')
    const files = readdirSync(dir)
    assert.ok(files.some(name => name.endsWith(`${trace.traceId}.json`)))
    const indexRows = readFileSync(saved.indexFile, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    assert.equal(indexRows.length, 1)
    assert.equal(indexRows[0].roomName, '1+1 Routing')
    assert.equal(indexRows[0].interBotCount, 1)
    assert.equal(indexRows[0].completedTaskCount, 1)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

async function roomTraceScenario(t, scenario = 'baseline') {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-parts-trace-'))
  const team = {
    version: 1,
    mainBotIds: ['b_plan'],
    revision: 1,
    bots: {
      b_plan: { id: 'b_plan', sessionId: 'b_plan', name: 'Planner', role: 'Planning', instructions: '', createdAt: 1 },
      b_code: { id: 'b_code', sessionId: 'b_code', name: 'Coder', role: '', instructions: '', createdAt: 1 },
      b_out: { id: 'b_out', sessionId: 'b_out', name: 'Outside', role: '', instructions: '', createdAt: 1 },
    },
    rooms: {
      room_1p1: {
        id: 'room_1p1',
        name: '1+1 Routing',
        named: true,
        members: ['b_plan', 'b_code'],
        admin: 'b_plan',
        mode: 'admin',
        notice: '',
        createdAt: 100,
        sessionId: 'room_1p1',
        sessions: { b_plan: 's_plan_room', b_code: 's_code_room' },
        tasks: {
          t1: { id: 't1', botId: 'b_code', goal: 'Fix bug', status: 'active', startedAt: 110, updatedAt: 120, progress: 'editing' },
        },
      },
    },
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  const dshEvents = [
    { type: 'user/message', seq: 1, time: 120, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Planner, ask Coder to fix the bug.' }] } },
    { type: 'assistant/message', seq: 2, time: 130, data: { message: { content: [{ type: 'text', text: 'Done: fixed bug and 32/32 tests pass.' }] } } },
    { type: 'turn/end', seq: 3, time: 140 },
  ]
  const makeSession = (id) => ({
    id,
    seq: dshEvents.length,
    header: { cwd: home },
    snapshotEvents: () => dshEvents,
    eventAt: i => dshEvents[i],
    estimateTokens: () => 5000,
    deriveMessages: () => [
      { role: 'user', content: [{ type: 'text', text: 'Fix bug' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Fixed bug, 32/32 pass.' }] },
    ],
    requestHeader: () => ({ config: { provider: 'mock', model: 'mock-model' } }),
    toolHistory: () => [],
  })
  const makeAgent = (id) => {
    const agent = {
      id,
      status: 'idle',
      session: makeSession(id),
      inbox: { nextStep: [], nextTurn: [] },
      whenIdle: async () => {},
      runMaintenance: async fn => fn(new AbortController().signal),
      followups: [],
    }
    // A real session records an admitted prompt in its event log before any flush,
    // so a part-switch retry can still see input a turn already claimed.
    const admit = message => dshEvents.push({ type: 'user/message', data: { id: message.id, source: message.source, message } })
    agent.followup = message => { admit(message); agent.followups.push(message); agent.inbox.nextTurn.push(message) }
    agent.inject = message => { admit(message); agent.inbox.nextStep.push(message) }
    agent.inbox.remove = id => {
      for (const list of [agent.inbox.nextStep, agent.inbox.nextTurn]) {
        const index = list.findIndex(message => message.id === id)
        if (index !== -1) { list.splice(index, 1); return true }
      }
      return false
    }
    agent.inbox.prepend = (target, message) => (target === 'next-turn' ? agent.inbox.nextTurn : agent.inbox.nextStep).unshift(message)
    agent.send = (message, target) => (target === 'next-turn' ? agent.inbox.nextTurn : agent.inbox.nextStep).push(message)
    return agent
  }
  const agentsMap = new Map([
    ['s_plan_room', makeAgent('s_plan_room')],
    ['s_code_room', makeAgent('s_code_room')],
    ['room_1p1', makeAgent('room_1p1')],
  ])
  const sessionsSvc = {
    get: id => agentsMap.get(id)?.session,
    flush: async () => {},
    query: async () => ({ records: dshEvents.map(event => ({ event })), hasMore: false }),
  }
  const ctx = fakeContext({
    services: {
      agents: agentsMap,
      sessions: sessionsSvc,
      llm: { resolveModelInfo: async () => undefined },
    },
  })
  ctx.sessions = sessionsSvc
  ctx.llm.resolveModelInfo = async () => undefined
  ctx.sessionController = {
    page: async () => ({ records: dshEvents.map(event => ({ event })), hasMore: false }),
  }
  const registry = await dshRegistry(t, join(home, 'dsh'), ['b_plan', 'b_code', 'room_1p1', 's_plan_room', 's_code_room'], ctx)
  ctx.workspaceRegistry = registry
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()

  rt.resolveAgent = async (id) => {
    if (!agentsMap.has(id)) agentsMap.set(id, makeAgent(id))
    return agentsMap.get(id)
  }
  rt.createSession = async () => `s_fresh_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`
  rt.selectSessionModel = async () => {}
  rt.ensureCapabilities = async () => {}
  rt.applyPermission = async () => {}
  rt.isFolder = async () => true
  rt.workDirOf = () => '/tmp/team'
  rt.teamFolder = () => '/tmp/team'
  rt.selectRoomSession = async () => {}
  rt.moveSchedules = rt.moveSchedules ?? (async () => {})
  const fullNote = [
    '## Goals\nFix bug in group room',
    '## Constraints and preferences\nNone',
    '## Progress\nDone: Coder fixed the bug; In progress: None; Blocked: None',
    '## Decisions\nDone',
    '## Facts to keep\n32/32 tests passed',
    '## Open threads\n(none)',
    '## Next step\n(none)',
    '## Where to look\n(none)',
  ].join('\n\n')
  rt.assembleLlm = async (options) => ({
    finish: { kind: 'stop' },
    blocks: () => [{ type: 'text', text: options?.purpose === 'compaction' ? '{"action":"switch","reason":"sweep says so"}' : fullNote }],
  })
  rt.ledger.append(pairBookName('b_code', 'b_plan'), {
    at: 125,
    fromName: 'Planner',
    toName: 'Coder',
    kind: 'request',
    text: 'Fix bug',
  })
  rt.ledger.append('group-room_1p1', { seq: 1, time: 120, who: 'User', text: 'first', session: true })
  rt.ledger.append('group-room_1p1', { event: 'anchor', id: 'a', from: 2 })
  rt.ledger.append('group-room_1p1', { seq: 2, time: 130, who: 'Coder', botId: 'b_code', text: 'second' })
  assert.deepEqual((await rt.groupLinesAfter('room_1p1', 0)).map(row => row.text), ['first', 'second'], 'the complete ledger includes session lines and rows after anchors')
  const warnings = []
  rt.warn = (...args) => warnings.push(args.join(' '))
  const realGroupRows = rt.groupRows
  const realGroupLinesAfter = rt.groupLinesAfter
  const asked = []
  const groupRowsCalls = []
  const snapshots = []
  const transcript = scenario === 'oversize'
    ? Array.from({ length: 33 }, (_, i) => ({ who: 'User', text: `marker-${i + 1} ${'字'.repeat(8000)}`, seq: i + 1, time: 130 + i }))
    : ['large', 'failed', 'late'].includes(scenario)
      ? Array.from({ length: 100 }, (_, i) => ({ who: 'User', text: `marker-${i + 1} ${'字'.repeat(1000)}`, seq: i + 1, time: 130 + i }))
    : [
        { who: 'User', text: 'Planner, ask Coder to fix the bug.', seq: 1, time: 120 },
        { who: 'Coder', text: 'Done: fixed bug and 32/32 tests pass.', seq: 2, time: 130 },
      ]
  rt.groupRows = (roomId, from) => {
    groupRowsCalls.push({ roomId, from })
    if (scenario === 'persist') snapshots.push({ current: rt.sessionOfRoom(rt.roomOf(roomId)), saved: JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).rooms[roomId].sessionId })
    return transcript.filter(row => row.seq > from)
  }
  rt.groupLinesAfter = async (roomId, from) => rt.groupRows(roomId, from)
  if (scenario === 'trace') {
    rt.groupRows = realGroupRows
    rt.groupLinesAfter = realGroupLinesAfter
  }
  rt.botShot = async (keeper, system, text) => {
    asked.push({ keeper: keeper.name, text })
    if (scenario === 'note-busy') rt.roomProgress.set('new-round', { roomId: 'room_1p1', slots: [] })
    if (scenario === 'late' && !transcript.some(line => line.seq === 101)) transcript.push({ who: 'User', text: 'late concurrent line', seq: 101, time: 999 })
    return ['failed', 'late'].includes(scenario) ? '' : fullNote
  }
  rt.kevSteward = async () => ({
    action: 'switch',
    pSwitch: 0.88,
    confident: true,
    factors: { pAction: 0.92, pSkip: 0.02, pWait: 0.01, pNext: 0.01 },
  })

  const room = rt.roomOf('room_1p1')
  const inboxRace = ['inbox-race', 'inbox-commit-failure', 'inbox-forward-race', 'inbox-schedule-race', 'inbox-archive-race', 'inbox-forward-failure', 'inbox-idless-failure', 'inbox-consumed-failure', 'inbox-final-drain'].includes(scenario)
  let releaseCommit
  let enteredCommit
  const commitEntered = new Promise(resolve => { enteredCommit = resolve })
  const commitGate = new Promise(resolve => { releaseCommit = resolve })
  const oldAgent = agentsMap.get('room_1p1')
  const consumed = []
  const message = (id, kind) => ({ id, role: 'user', content: [{ type: 'text', text: id }], source: { kind, ...(scenario === 'inbox-idless-failure' ? {} : { exchangeId: id }) } })
  if (inboxRace) {
    oldAgent.inbox.nextStep.push(message('early-step', 'system'))
    oldAgent.inbox.nextTurn.push(message('early-turn', 'user'))
    if (['inbox-race', 'inbox-commit-failure'].includes(scenario)) {
      const commit = rt.commitRoomPart
      rt.commitRoomPart = async (...args) => {
        enteredCommit()
        await commitGate
        if (scenario === 'inbox-commit-failure') throw new Error('injected commit failure')
        return commit(...args)
      }
    } else if (scenario === 'inbox-final-drain') {
      const save = rt.save
      rt.save = async (...args) => {
        if (room.sessionId !== oldAgent.id && rt.state.switching[oldAgent.id] === undefined) {
          enteredCommit()
          await commitGate
        }
        return save(...args)
      }
    } else if (scenario === 'inbox-schedule-race') {
      const moveSchedules = rt.moveSchedules
      rt.moveSchedules = async (id, ...args) => {
        if (id === oldAgent.id) { enteredCommit(); await commitGate }
        return moveSchedules(id, ...args)
      }
    } else if (scenario === 'inbox-archive-race') {
      const archive = registry.archiveSession.bind(registry)
      registry.archiveSession = async (id, ...args) => {
        if (id === oldAgent.id) { enteredCommit(); await commitGate }
        return archive(id, ...args)
      }
    } else {
      const flush = sessionsSvc.flush
      let intercepted = false
      sessionsSvc.flush = async session => {
        const target = agentsMap.get(session.id)
        if (!intercepted && target?.inbox.nextTurn.some(item => item.content?.some(block => block.text === 'early-turn'))) {
          intercepted = true
          enteredCommit()
          await commitGate
          if (scenario === 'inbox-consumed-failure') {
            consumed.push(...target.inbox.nextStep.splice(0), ...target.inbox.nextTurn.splice(0).filter(item => item.content?.[0]?.text === 'early-turn'))
          }
          if (['inbox-forward-failure', 'inbox-idless-failure', 'inbox-consumed-failure'].includes(scenario)) throw new Error('injected forward failure')
        }
        return flush(session)
      }
    }
  }
  let concurrentSave
  if (['concurrent', 'commit-failure', 'commit-busy'].includes(scenario)) {
    const commit = rt.commitRoomPart
    let checks = 0
    rt.commitRoomPart = (target, oldId, freshId, segment, valid) => commit(target, oldId, freshId, segment, () => {
      checks += 1
      if (scenario === 'commit-failure') return false
      if (checks === 2 && scenario === 'concurrent') {
        room.notice = 'concurrent room update'
        concurrentSave = rt.save()
      }
      if (checks === 2 && scenario === 'commit-busy') rt.roomProgress.set('new-round', { roomId: room.id, slots: [] })
      return valid()
    })
  }
  if (scenario === 'flush-failure') sessionsSvc.flush = async session => {
    if (session.id.startsWith('s_fresh_')) throw new Error('injected handoff flush failure')
  }
  if (['failed', 'late'].includes(scenario)) room.parts = [{ sessionId: 'earlier', endedAt: 110, groupSeq: 0, note: fullNote }]
  assert.equal(rt.isRoomBusy(room), true, 'active room task marks room busy')

  // Clear open task, set active roomProgress -> still busy
  room.tasks.t1.status = 'done'
  room.tasks.t1.result = 'Fixed and verified'
  rt.roomProgress.set('round-1', { roomId: room.id, slots: [] })
  assert.equal(rt.isRoomBusy(room), true, 'active roomProgress marks room busy')

  // Busy sweep skips room
  const busySweep = await rt.sweepIdleParts({ minMessages: 1, minTokens: 0, idleMs: 0, now: 10_000 })
  assert.deepEqual(busySweep, [])

  // Idle sweep rotates room member parts and writes durable trace + index.jsonl
  rt.roomProgress.clear()
  assert.equal(rt.isRoomBusy(room), false)
  const idleSweep = await rt.sweepIdleParts({ minMessages: 2, minTokens: 0, idleMs: 1_000, now: 100_000 })
  assert.ok(idleSweep.length >= 1, 'idle room rotated')
  if (inboxRace) {
    t.after(() => releaseCommit())
    await Promise.race([commitEntered, new Promise((_, reject) => setTimeout(() => reject(new Error('commit was not reached')), 3000))])
    const lateStep = message('late-step', 'system')
    const lateTurn = message('late-turn', 'user')
    oldAgent.inbox.nextStep.push(lateStep)
    oldAgent.inbox.nextTurn.push(lateTurn)
    if (scenario === 'inbox-final-drain') {
      for (const listener of ctx.listeners.get('agent/inbox/inserted') ?? []) {
        listener({ agent: oldAgent, message: lateStep })
        listener({ agent: oldAgent, message: lateTurn })
      }
    }
    releaseCommit()
  }
  for (let i = 0; i < 60 && [...rt.switchJobs()].length > 0; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  await new Promise(resolve => setTimeout(resolve, 50))

  if (inboxRace) {
    const expected = ['early-step', 'late-step', 'early-turn', 'late-turn']
    const ids = agent => [...agent.inbox.nextStep, ...agent.inbox.nextTurn].map(item => item.content?.[0]?.text).filter(id => expected.includes(id))
    if (scenario === 'inbox-commit-failure') {
      assert.equal(room.sessionId, 'room_1p1')
      assert.deepEqual(ids(oldAgent), expected)
      assert.ok(warnings.some(line => line.includes('injected commit failure')))
    } else {
      assert.notEqual(room.sessionId, 'room_1p1')
      const fresh = await rt.resolveAgent(room.sessionId)
      if (['inbox-forward-failure', 'inbox-idless-failure', 'inbox-consumed-failure'].includes(scenario)) {
        assert.deepEqual(ids(oldAgent), expected)
        assert.ok(rt.state.switching[oldAgent.id], 'failed forwarding retains its recovery marker')
        await rt.heldBack()
        assert.equal(rt.state.switching[oldAgent.id], undefined)
      }
      if (scenario === 'inbox-consumed-failure') {
        assert.deepEqual([...ids(fresh), ...consumed.map(item => item.content?.[0]?.text)].sort(), [...expected].sort())
      } else {
        assert.deepEqual(ids(fresh), expected)
      }
      assert.deepEqual(ids(oldAgent), [])
    }
    return
  }
  if (scenario === 'trace') {
    const dir = join(home, 'memory', 'groups', room.id, 'traces')
    const traces = readdirSync(dir).filter(name => name.endsWith('.json')).map(name => JSON.parse(readFileSync(join(dir, name), 'utf8')))
    const trace = traces.find(item => item.sessionId === 'room_1p1')
    assert.ok(trace, 'room trace was written')
    assert.deepEqual(trace.interactions.map(item => item.text), ['first', 'second'])
    return
  }
  if (scenario === 'large') {
    assert.equal(room.parts.at(-1).groupSeq, 100)
    for (const line of transcript) assert.ok(asked.some(call => call.text.includes(line.text)), `row ${line.seq} was not supplied whole to the note writer`)
    assert.ok(asked.length > 1, 'a large transcript is processed in bounded chunks')
    return
  }
  if (scenario === 'oversize') {
    assert.equal(asked.length, 0, 'an over-limit transcript must not receive a partial note')
    assert.equal(room.parts.at(-1).fallback, 'failed')
    assert.equal(room.parts.at(-1).groupSeq, 0)
    assert.equal(room.parts.at(-1).sizeGroupSeq, 33)
    assert.ok(warnings.some(line => line.includes('bounded note input')))
    return
  }
  if (scenario === 'late') {
    assert.equal(room.parts.at(-1).groupSeq, 0, 'the failed note did not cover the earlier rows')
    assert.equal(room.parts.at(-1).sizeGroupSeq, 100, 'the late row must not be counted as part of the closed snapshot')
    assert.deepEqual((await rt.groupLinesAfter(room.id, 100)).map(line => line.text), ['late concurrent line'])
    return
  }
  if (scenario === 'failed') {
    assert.equal(room.parts.at(-1).fallback, 'failed')
    const fresh = await rt.resolveAgent(room.sessionId)
    fresh.session.header.cwd = rt.workDirOf({ roomId: room.id }) ?? rt.teamFolder()
    assert.equal(room.parts.at(-1).sizeGroupSeq, 100)
    assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).rooms[room.id].parts.at(-1).sizeGroupSeq, 100)
    const preStep = ctx.listeners.get('agent/pre-step').at(-1)
    const answer = await preStep({ agent: fresh, messages: [], step: 1, signal: AbortSignal.timeout(5000) }, async () => 'next')
    assert.equal(answer, 'next', `the same old ledger rows must not force another room move; calls: ${JSON.stringify(groupRowsCalls.slice(-3))}`)
    return
  }
  if (scenario === 'note-busy') {
    assert.equal(room.sessionId, 'room_1p1', 'a new round began before room ownership changed')
    return
  }
  if (['commit-failure', 'commit-busy', 'flush-failure'].includes(scenario)) {
    assert.equal(room.sessionId, 'room_1p1')
    assert.equal(room.parts?.length ?? 0, 0)
    const savedRoom = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).rooms[room.id]
    assert.equal(savedRoom.sessionId, 'room_1p1')
    assert.equal(savedRoom.parts?.length ?? 0, 0)
    assert.ok(warnings.some(line => line.includes('did not move on')))
    return
  }
  if (scenario === 'concurrent') {
    await concurrentSave
    const savedRoom = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).rooms[room.id]
    assert.equal(room.notice, 'concurrent room update')
    assert.equal(savedRoom.notice, room.notice)
    assert.equal(savedRoom.sessionId, room.sessionId)
    assert.ok(savedRoom.parts.at(-1).handoff)
    return
  }
  if (scenario === 'persist') {
    assert.ok(snapshots.length > 0)
    assert.ok(snapshots.every(snapshot => snapshot.current === snapshot.saved), JSON.stringify(snapshots))
    return
  }

  const traceDir = join(home, 'memory', 'groups', room.id, 'traces')
  const traceFiles = readdirSync(traceDir).filter(f => f.endsWith('.json'))
  assert.ok(traceFiles.length >= 1, 'trace JSON written after group moveOn')
  const savedTrace = JSON.parse(readFileSync(join(traceDir, traceFiles[0]), 'utf8'))
  assert.equal(savedTrace.roomName, '1+1 Routing')
  assert.equal(savedTrace.reason, 'daily-sweep')
  assert.equal(savedTrace.interBotTrace.length, 0, 'unscoped pair ledgers must not enter a group trace')
  assert.equal(savedTrace.project.completedTasks.length, 1)
  assert.equal(savedTrace.kevDecision.action, 'switch', 'the trace records the room rotation decision')
  assert.equal(savedTrace.kevDecision.steward, true, 'a room decision comes from the configured steward model, never Kev')
  // A second runtime loads the saved state, rather than relying on the in-memory room.
  assert.ok(room.parts?.length >= 1, 'the room part was recorded')
  assert.equal(room.parts.at(-1).fallback, undefined, 'no fallback when a note was written')
  assert.equal(rt.readSegmentNote(room.parts.at(-1)), fullNote)
  assert.equal(asked[0]?.keeper, 'Planner', 'the room admin wrote the note')
  assert.ok(warnings.some(line => line.includes('not added to a memory index') && line.includes('unavailable')), 'missing index was not warned')
  const reloadCtx = fakeContext({ services: { agents: agentsMap, sessions: sessionsSvc, llm: { resolveModelInfo: async () => undefined } } })
  reloadCtx.workspaceRegistry = registry
  const reloaded = createRuntime(reloadCtx, { home })
  await reloaded.load()
  assert.equal(rt.readSegmentNote(reloaded.roomOf(room.id).parts.at(-1)), fullNote, 'full note must survive a reload')
  await reloadCtx.dispose()

  const freshRoom = await rt.resolveAgent(room.sessionId)
  const handoffText = freshRoom.followups.map(message => message.content.map(block => block.text).join('\n')).join('\n')
  assert.equal(reloaded.roomOf(room.id).parts.at(-1).handoff, handoffText, 'complete delivered handoff must survive a reload')
  const readGroup = rt.teamTools.find(tool => tool.name === 'read_group_chat')
  const memberRead = await readGroup.execute({ group: room.name }, { agent: { id: room.sessions.b_code } })
  assert.ok(!memberRead.includes('Only Bots on the team'), memberRead)
  assert.match(memberRead, /shared group handoff.*part 1/)
  const memberHandoff = await readGroup.execute({ group: room.name, part: 1 }, { agent: { id: room.sessions.b_code } })
  assert.equal(memberHandoff, handoffText)
  assert.ok(memberHandoff.includes(fullNote), 'a group member can retrieve the shared handoff')
  const outsiderRead = await readGroup.execute({ group: room.name, part: 1 }, { agent: { id: 'b_out' } })
  assert.match(outsiderRead, /No group chat/)
  assert.ok(!outsiderRead.includes(fullNote), 'an outsider cannot read the group handoff')
  const survival = [
    ['Who fixed the bug?', 'Coder'],
    ['What was the test result?', '32/32 tests passed'],
    ['What is the next step?', '(none)'],
  ]
  for (const [question, answer] of survival) assert.ok(handoffText.includes(answer), `${question}: missing ${answer}`)
  assert.ok(groupRowsCalls.length > 0, 'the room note and trace did not read the shared transcript')
  assert.ok(groupRowsCalls.every(call => call.from === 0), `shared transcript reads did not start at the first row: ${JSON.stringify(groupRowsCalls)}`)

  const firstFreshId = room.sessionId
  freshRoom.session.deriveMessages = () => [
    { role: 'user', content: [{ type: 'text', text: 'Fix bug' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'Fixed bug, 32/32 pass.' }] },
    { role: 'tool', content: [{ type: 'text', text: 'test output' }] },
  ]
  for (let index = 1; index <= 14; index += 1) {
    dshEvents.push({
      type: 'user/message',
      seq: dshEvents.length + 1,
      time: 140 + index,
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: `fallback line ${index}` }] },
    })
  }
  freshRoom.session.seq = dshEvents.length
  rt.groupRows = () => []
  const notesBefore = asked.length
  const emptySweep = await rt.sweepIdleParts({ minMessages: 2, minTokens: 0, idleMs: 1_000, now: 200_000 })
  assert.ok(emptySweep.length >= 1, 'the empty room rotated')
  for (let i = 0; i < 60 && [...rt.switchJobs()].length > 0; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.notEqual(room.sessionId, firstFreshId)
  assert.equal(room.parts.at(-1).fallback, 'failed', 'an empty room moves on with the honest fallback')
  assert.equal(asked.length, notesBefore, 'the empty room never reaches the note writer')
  assert.equal(rt.readSegmentNote(room.parts.at(-1)), fullNote, 'the earlier full note remains available on fallback')
  assert.ok(warnings.some(line => line.includes('handoff note') && line.includes('failed')), 'note failure was not warned')

  rt.config.kevUrl = 'off'
  rt.config.stewardModel = 'mock/steward'
  rt.kevSteward = undefined
  const stewardCalls = []
  rt.assembleLlm = async (options) => {
    stewardCalls.push(options)
    return {
      finish: { kind: 'stop' },
      blocks: () => [{ type: 'text', text: '{"action":"switch","reason":"done"}' }],
    }
  }
  const fallbackSweep = await rt.sweepIdleParts({ minMessages: 2, minTokens: 0, idleMs: 1_000, now: 300_000, dryRun: true })
  assert.ok(fallbackSweep.length >= 1, 'the sweep still rotates with kev off')
  assert.ok(stewardCalls.some(options => options.purpose === 'compaction' && options.provider === 'mock' && options.model === 'steward'), 'the sweep asked the configured steward model')
}

test('createRuntime isRoomBusy blocks rotation while busy and sweepIdleParts writes durable group trace on switch', roomTraceScenario)
test('a saved room trace includes rows after a relay boundary', t => roomTraceScenario(t, 'trace'))
test('a room note cannot advance past unseen early transcript', t => roomTraceScenario(t, 'large'))
test('an oversized room transcript gets an honest bounded fallback', t => roomTraceScenario(t, 'oversize'))
test('a failed room note does not repeat size rotation over the same rows', t => roomTraceScenario(t, 'failed'))
test('a late group line remains beyond the failed note size boundary', t => roomTraceScenario(t, 'late'))
test('a room that becomes busy while its note is written does not rotate', t => roomTraceScenario(t, 'note-busy'))
test('room ownership does not move before the new owner is persisted', t => roomTraceScenario(t, 'persist'))
test('a concurrent room update survives a room switch', t => roomTraceScenario(t, 'concurrent'))
test('a rejected room commit leaves the previous owner intact', t => roomTraceScenario(t, 'commit-failure'))
test('a room becoming busy during persistence keeps its previous owner', t => roomTraceScenario(t, 'commit-busy'))
test('a failed handoff flush leaves the previous owner intact', t => roomTraceScenario(t, 'flush-failure'))
test('input queued while the room commit waits moves exactly once', t => roomTraceScenario(t, 'inbox-race'))
test('input queued while a room commit fails stays recoverable', t => roomTraceScenario(t, 'inbox-commit-failure'))
test('input queued while forwarding waits moves exactly once', t => roomTraceScenario(t, 'inbox-forward-race'))
test('input queued while schedules move is forwarded before archive', t => roomTraceScenario(t, 'inbox-schedule-race'))
test('input queued while archive waits is forwarded', t => roomTraceScenario(t, 'inbox-archive-race'))
test('a forwarding failure keeps input recoverable without duplication', t => roomTraceScenario(t, 'inbox-forward-failure'))
test('a forwarding failure does not duplicate input without exchange IDs', t => roomTraceScenario(t, 'inbox-idless-failure'))
test('consumed input is not redelivered after flush failure', t => roomTraceScenario(t, 'inbox-consumed-failure'))
test('input queued after final drain is not stranded', t => roomTraceScenario(t, 'inbox-final-drain'))
