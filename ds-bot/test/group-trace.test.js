import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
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
      { seq: 4, at: 290, fromName: 'Reviewer', toName: 'Coder', kind: 'review', text: 'LGTM sk-test-ant-api03-1234567890abcdef1234567890abcdef' },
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
      workDir: '/home/user/ds-bot-dev/src',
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
  const folderRelay = scenario === 'folder-relay'
  const combined = folderRelay || scenario === 'combined-relay'
  const resultNotice = 'a'.repeat(24)
  const noteMarker = 'cinnabar relay provenance fixture'
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-parts-trace-'))
  const workDirs = folderRelay ? Array.from({ length: 3 }, () => mkdtempSync(join(tmpdir(), 'room-work-'))) : []
  t.after(() => { for (const dir of workDirs) rmSync(dir, { recursive: true, force: true }) })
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
        ...(folderRelay ? { workDir: workDirs[0] } : {}),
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
  if (combined) team.bots.b_code.tasks = [
    { id: 'own-task', sessionId: 'own-worker', title: 'Identical task', status: 'running', startedAt: 1 },
    { id: 'group-task', sessionId: 'group-worker', title: 'Identical task', roomId: 'room_1p1', status: 'running', startedAt: 2 },
    { id: 'result-task', sessionId: 'result-worker', title: 'Exact result', roomId: 'room_1p1', status: 'completed', startedAt: 3, endedAt: 20,
      summary: 'The exact final result', resultNotice, resultTurn: 1, resultSeq: 3, resultUnread: true, needsFollowUp: true },
  ]
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  const dshEvents = [
    { type: 'user/message', seq: 1, time: 120, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Planner, ask Coder to fix the bug.' }] } },
    { type: 'assistant/message', seq: 2, time: 130, data: { message: { content: [{ type: 'text', text: 'Done: fixed bug and 32/32 tests pass.' }] } } },
    { type: 'turn/end', seq: 3, time: 140 },
  ]
  const makeSession = (id, cwd, events) => ({
    id,
    seq: events.length,
    header: { cwd },
    snapshotEvents: () => events,
    eventAt: i => events[i],
    estimateTokens: () => 5000,
    deriveMessages: () => [
      { role: 'user', content: [{ type: 'text', text: 'Fix bug' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Fixed bug, 32/32 pass.' }] },
      ...(folderRelay && id === 'room_1p1' ? [{ role: 'tool', content: [{ type: 'text', text: 'Fixture tool work' }] }] : []),
    ],
    requestHeader: () => ({ config: { provider: 'mock', model: 'mock-model' } }),
    toolHistory: () => [],
  })
  const makeAgent = (id, cwd = home) => {
    const events = folderRelay ? (id === 'room_1p1' ? [...dshEvents] : []) : dshEvents
    const agent = {
      id,
      status: 'idle',
      session: makeSession(id, cwd, events),
      inbox: { nextStep: [], nextTurn: [] },
      whenIdle: async () => {},
      runMaintenance: async fn => fn(new AbortController().signal),
      followups: [],
    }
    // A real session records an admitted prompt in its event log before any flush,
    // so a part-switch retry can still see input a turn already claimed.
    const admit = message => events.push({ type: 'user/message', data: { id: message.id, source: message.source, message } })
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
    ['room_1p1', makeAgent('room_1p1', workDirs[0])],
  ])
  const sessionsSvc = {
    get: id => agentsMap.get(id)?.session,
    flush: async () => {},
    query: async ({ sessionId } = {}) => ({ records: (folderRelay ? agentsMap.get(sessionId)?.session.snapshotEvents() ?? [] : dshEvents).map(event => ({ event })), hasMore: false }),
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
  let route
  if (combined) {
    const register = ctx.connection.fetch.register
    ctx.connection.fetch.register = options => { route = options; return register(options) }
    const page = ctx.sessionController.page
    const resultEvents = [
      { type: 'turn/start', seq: 1, time: 10, data: { turn: 1 } },
      ...['Not the final result', 'The exact final result'].map((text, i) => ({
        type: 'assistant/message', seq: i + 2, time: 11 + i,
        data: { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text }] } },
      })),
      { type: 'turn/end', seq: 4, time: 14, data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    ctx.sessionController.page = async args => args.address?.sessionId === 'result-worker'
      ? { records: resultEvents.map(event => ({ event })), hasMore: false }
      : page(args)
  }
  const call = async (endpoint, payload) => (await route.fetch(new Request('http://localhost/api/bot', {
    method: 'POST', body: JSON.stringify({ endpoint, payload }),
  }))).json()
  const liveSessions = ['b_plan', 'b_code', 'room_1p1', 's_plan_room', 's_code_room']
  const registry = await dshRegistry(t, join(home, 'dsh'), liveSessions, ctx)
  const createCalls = []
  if (folderRelay) {
    ctx.sessionController.create = async ({ cwd }) => {
      createCalls.push(cwd)
      const sessionId = `folder-relay-${createCalls.length}`
      agentsMap.set(sessionId, makeAgent(sessionId, cwd))
      liveSessions.push(sessionId)
      return { sessionId }
    }
    ctx.sessionTitle = { rename: async () => {} }
  }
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
  if (!folderRelay) rt.createSession = async () => `s_fresh_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`
  rt.selectSessionModel = async () => {}
  rt.ensureCapabilities = async () => {}
  rt.applyPermission = async () => {}
  if (!folderRelay) {
    rt.isFolder = async () => true
    rt.workDirOf = () => '/tmp/team'
    rt.teamFolder = () => '/tmp/team'
  }
  rt.selectRoomSession = async () => {}
  rt.moveSchedules = rt.moveSchedules ?? (async () => {})
  const fullNote = [
    '## Goals\nFix bug in group room',
    '## Constraints and preferences\nNone',
    '## Progress\nDone: Coder fixed the bug; In progress: None; Blocked: None',
    '## Decisions\nDone',
    `## Facts to keep\n32/32 tests passed${combined ? `\n${noteMarker}` : ''}`,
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
  if (scenario === 'trace' || combined) {
    rt.groupRows = realGroupRows
    rt.groupLinesAfter = realGroupLinesAfter
  }
  rt.botShot = async (keeper, system, text) => {
    asked.push({ keeper: keeper.name, text })
    if (scenario === 'note-busy') rt.roomProgress.set('new-round', { roomId: 'room_1p1', slots: [] })
    if (scenario === 'late' && !transcript.some(line => line.seq === 101)) transcript.push({ who: 'User', text: 'late concurrent line', seq: 101, time: 999 })
    if (scenario === 'fenced') return fullNote.replace('## Decisions\nDone', '```text\n## Decisions\nDone\n```')
    return ['failed', 'late'].includes(scenario) ? '' : fullNote
  }
  rt.kevSteward = async () => ({
    action: 'switch',
    pSwitch: 0.88,
    confident: true,
    factors: { pAction: 0.92, pSkip: 0.02, pWait: 0.01, pNext: 0.01 },
  })

  // Enter the soft band in the steward trace; other scenarios exercise the hard path.
  rt.config.roomMoveTokens = scenario === 'baseline' ? 20 : 1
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
  const gate = () => {
    const entered = Promise.withResolvers()
    const released = Promise.withResolvers()
    t.after(released.resolve)
    return { wait: entered.promise, release: released.resolve, pause: async () => { entered.resolve(); await released.promise } }
  }
  const [beforeCommit, forwarding, afterCommit] = scenario === 'combined-relay' ? [gate(), gate(), gate()] : []
  let ownApproval, groupApproval, ownCard, groupCard, approvalSignal
  const result = () => rt.botOf('b_code').tasks.find(task => task.id === 'result-task')
  const disk = () => JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  const put = id => oldAgent.inbox.nextTurn.push(message(id, 'user'))
  if (combined) {
    approvalSignal = new AbortController()
    t.after(() => approvalSignal.abort())
    const ask = ctx.listeners.get('approval/request')[0]
    const approval = agent => ask({ agent, toolName: 'synthetic-no-operation', reason: 'Fixture only', signal: approvalSignal.signal }, () => assert.fail('expected native approval'))
    ownApproval = approval(await rt.resolveAgent('own-worker'))
    groupApproval = approval(await rt.resolveAgent('group-worker'))
    ownCard = rt.approvalsView().find(card => card.taskId === 'own-task')
    groupCard = rt.approvalsView().find(card => card.taskId === 'group-task')
    assert.ok(ownCard && groupCard && ownCard.id !== groupCard.id)
    assert.equal(ownCard.roomId, undefined)
    assert.equal(groupCard.roomId, room.id)
    assert.equal(ownCard.taskTitle, groupCard.taskTitle)
  }
  if (scenario === 'combined-relay') {
    const commit = rt.commitRoomPart
    rt.commitRoomPart = async (...args) => {
      if (args[1] === oldAgent.id) await beforeCommit.pause()
      return commit(...args)
    }
    const flush = sessionsSvc.flush
    let forwardingPaused = false
    sessionsSvc.flush = async session => {
      if (!forwardingPaused && session.id === room.sessionId && session.id !== oldAgent.id &&
          agentsMap.get(session.id)?.inbox.nextTurn.some(item => item.source?.exchangeId === 'before-sweep')) {
        forwardingPaused = true
        await forwarding.pause()
      }
      return flush(session)
    }
    const moveSchedules = rt.moveSchedules
    rt.moveSchedules = async (id, ...args) => {
      if (id === oldAgent.id) await afterCommit.pause()
      return moveSchedules(id, ...args)
    }
    put('before-sweep')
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

  if (!combined) {
    const busySweep = await rt.sweepIdleParts({ minMessages: 1, minTokens: 0, idleMs: 0, now: 10_000 })
    assert.deepEqual(busySweep, [])
  }

  rt.roomProgress.clear()
  if (folderRelay) {
    rt.config.roomMoveTokens = 1_000_000
    let stewardCalls = 0
    rt.kevSteward = async () => { stewardCalls++; throw Error('folder rotation must not use the size steward') }
    const resultBefore = structuredClone(result())
    const cardScope = () => rt.approvalsView().map(({ id, taskId, taskTitle, roomId }) => ({ id, taskId, taskTitle, roomId }))
    const cardsBefore = cardScope()
    const savedRoom = () => disk().rooms[room.id]
    const queued = agent => agent.inbox.nextTurn.filter(item => item.source?.exchangeId?.startsWith('folder-input-'))
    const commit = rt.commitRoomPart
    const flush = sessionsSvc.flush
    const moveSchedules = rt.moveSchedules
    let current = oldAgent
    const previous = []
    const wanted = []
    for (const [index, dir] of workDirs.slice(1).entries()) {
      const from = current
      const startingPartCount = index
      const [commitGate, forwardingGate, archiveGate] = [gate(), gate(), gate()]
      const input = stage => message(`folder-input-${index}-${stage}`, 'user')
      const enqueue = (stage) => {
        const item = input(stage)
        wanted.push(item.source.exchangeId)
        from.inbox.nextTurn.push(item)
      }
      if (index === 1) {
        assert.equal(savedRoom().parts.at(-1).sizeGroupSeq, 2)
        assert.deepEqual(await rt.groupLinesAfter(room.id, 2), [], 'there is no new size input for the second rotation')
      }
      rt.commitRoomPart = async (...args) => {
        if (args[1] === from.id) await commitGate.pause()
        return commit(...args)
      }
      let forwardPaused = false
      sessionsSvc.flush = async session => {
        if (!forwardPaused && room.sessionId === session.id && session.id !== from.id && queued(agentsMap.get(session.id)).length) {
          forwardPaused = true
          await forwardingGate.pause()
        }
        return flush(session)
      }
      rt.moveSchedules = async (id, ...args) => {
        if (id === from.id) await archiveGate.pause()
        return moveSchedules(id, ...args)
      }
      enqueue('already-queued')
      // Enter at the production settings API. No sweep or pre-step has run.
      const update = await call('update-room', { id: room.id, workDir: dir })
      assert.equal(update.ok, true, JSON.stringify(update))
      await commitGate.wait
      assert.equal([...rt.switchJobs()].find(job => job.roomId === room.id)?.folder, true)
      assert.equal(room.sessionId, from.id)
      assert.equal(savedRoom().sessionId, from.id)
      assert.equal(savedRoom().parts?.length ?? 0, startingPartCount)
      assert.equal(realpathSync(savedRoom().workDir), realpathSync(dir))
      assert.deepEqual(result(), resultBefore)
      assert.deepEqual(cardScope(), cardsBefore)
      enqueue('before-commit')
      commitGate.release()
      await forwardingGate.wait
      assert.notEqual(room.sessionId, from.id)
      assert.equal(savedRoom().sessionId, room.sessionId)
      assert.deepEqual(result(), resultBefore)
      enqueue('during-forwarding')
      forwardingGate.release()
      await archiveGate.wait
      enqueue('before-archive')
      archiveGate.release()
      for (let i = 0; i < 200 && (rt.isSwitchingPart(from.id) || disk().switching?.[from.id]); i++) await new Promise(resolve => setTimeout(resolve, 5))
      assert.equal(rt.isSwitchingPart(from.id), false, warnings.join('\n'))
      current = await rt.resolveAgent(room.sessionId)
      previous.push(from)
      assert.equal(realpathSync(current.session.header.cwd), realpathSync(dir))
      assert.equal(rt.sessionOfRoom(room), current.id)
      assert.equal(savedRoom().sessionId, current.id)
      assert.deepEqual(savedRoom().parts.map(part => part.sessionId), previous.map(agent => agent.id))
      assert.deepEqual(queued(current).map(item => item.source.exchangeId), wanted, 'all input is ordered and present once on the successor')
      assert.deepEqual(queued(current).map(item => item.content[0].text), wanted)
      for (const old of previous) {
        assert.deepEqual(old.inbox.nextTurn, [])
        assert.deepEqual(old.inbox.nextStep, [])
        assert.equal(disk().switching?.[old.id], undefined)
      }
      assert.deepEqual(result(), resultBefore, 'rotation did not retarget or mark the result read')
      assert.deepEqual(disk().bots.b_code.tasks.find(task => task.id === resultBefore.id), resultBefore)
      assert.deepEqual(cardScope(), cardsBefore)
      assert.deepEqual(savedRoom().sessions, team.rooms[room.id].sessions)
      assert.equal(disk().bots.b_code.sessionId, 'b_code')
    }
    assert.deepEqual(createCalls.map(dir => realpathSync(dir)), workDirs.slice(1).map(dir => realpathSync(dir)))
    assert.equal((await call('update-room', { id: room.id, workDir: workDirs.at(-1) })).ok, true)
    const preStep = ctx.listeners.get('agent/pre-step').at(-1)
    assert.equal(await preStep({ agent: current, messages: [], step: 1, signal: AbortSignal.timeout(5000) }, async () => 'next'), 'next')
    assert.equal(stewardCalls, 0)
    assert.equal([...rt.switchJobs()].length, 0)
    // macOS /var is a symlink to /private/var: the settings API saves the canonical path,
    // so compare both sides canonicalized rather than byte-equal.
    assert.deepEqual(createCalls.map(dir => realpathSync(dir)), workDirs.slice(1).map(dir => realpathSync(dir)), 'same-folder update and next step did not loop')
    const traceDir = join(home, 'memory', 'groups', room.id, 'traces')
    const traces = readdirSync(traceDir).filter(name => name.endsWith('.json')).map(name => JSON.parse(readFileSync(join(traceDir, name), 'utf8')))
    assert.deepEqual(previous.map(agent => traces.find(trace => trace.sessionId === agent.id)?.reason), ['folder', 'folder'])
    assert.deepEqual((await rt.groupLinesAfter(room.id, 0)).map(row => row.text), ['first', 'second'])

    const key = { botId: 'b_code', taskId: 'result-task', roomId: room.id, resultNotice }
    const checkResult = async () => {
      const response = await call('bot-task-read', key)
      assert.equal(response.ok, true)
      assert.equal(response.value.resultNotice, resultNotice)
      assert.equal(response.value.items[response.value.resultIndex]?.text, 'The exact final result')
    }
    await checkResult()
    for (const change of [{ roomId: null }, { taskId: 'own-task' }, { resultNotice: 'stale' }]) {
      assert.equal((await call('bot-task-opened', { ...key, ...change })).ok, false)
      assert.deepEqual(result(), resultBefore)
    }
    assert.equal((await call('bot-task-opened', key)).ok, true)
    const { resultUnread, ...unchanged } = result()
    const { resultUnread: wasUnread, ...before } = resultBefore
    assert.equal(wasUnread, true)
    assert.equal(resultUnread, false)
    assert.deepEqual(unchanged, before, 'exact open changes unread only')
    assert.deepEqual(disk().bots.b_code.tasks.find(task => task.id === resultBefore.id), { ...resultBefore, resultUnread: false })
    await checkResult()
    assert.deepEqual(cardScope(), cardsBefore)
    assert.equal((await call('approval-answer', { id: ownCard.id, taskId: groupCard.taskId, choice: 'allow' })).ok, true)
    assert.equal(await ownApproval, 'allowed-once')
    assert.deepEqual(cardScope(), cardsBefore.filter(card => card.id === groupCard.id))
    approvalSignal.abort()
    assert.equal(await groupApproval, 'cancelled')

    const tool = (name, args, id) => rt.teamTools.find(item => item.name === name).execute(args, { agent: { id }, name, callId: 'fixture' })
    for (const part of [1, 2]) {
      assert.match(await tool('read_group_chat', { group: room.name, part }, room.sessions.b_code), /cinnabar relay provenance fixture/)
      const outside = await tool('read_group_chat', { group: room.name, part }, 'b_out')
      assert.match(outside, /No group chat/)
      assert.ok(!outside.includes(noteMarker))
    }
    for (const id of ['b_code', 'b_out']) {
      for (const name of ['read_own_chat', 'bot_recall']) {
        const answer = await tool(name, { query: noteMarker }, id)
        // A search can echo its query. Never mistake that for a matching note body.
        assert.ok(!answer.includes('32/32 tests passed') && !answer.includes(fullNote), `${name} exposed note content`)
      }
      assert.deepEqual(JSON.parse(await tool('bot_artifact', { action: 'search', query: noteMarker }, id)), [])
    }
    assert.deepEqual(disk().artifacts ?? {}, {})
    return
  }
  if (scenario.startsWith('trigger-')) {
    const trigger = scenario.slice(8)
    // The room ledger crosses the line, not the relay's two short DSH messages.
    rt.config.stewardModel = 'openai-metered/gpt-6.2-sol'
    rt.config.roomMoveTokens = 2000
    rt.groupLinesAfter = realGroupLinesAfter
    const book = 'group-room_1p1'
    const add = (seq, text, time = 200) => rt.ledger.append(book, { seq, time, who: 'Coder', text })
    await add(3, '字'.repeat(trigger === 'hard' ? 3100 : 2100))
    const idle = agent => { for (const notify of ctx.listeners.get('agent/status')) notify({ agent, status: 'idle' }) }
    const sweep = (options = {}) => rt.sweepIdleParts({ now: 10_000_000, ...options })
    const turn = () => new Promise(resolve => setImmediate(resolve))
    let decisions = 0, commits = 0
    const originalAsk = rt.assembleLlm, commit = rt.commitRoomPart
    const held = Promise.withResolvers(), entered = Promise.withResolvers()
    rt.assembleLlm = async options => {
      assert.equal(options.provider, 'openai-metered')
      decisions++
      if (['overlap', 'became-busy'].includes(trigger)) { entered.resolve(); await held.promise }
      return originalAsk(options)
    }
    rt.commitRoomPart = (...args) => { commits++; return commit(...args) }
    if (trigger === 'scope') {
      for (const id of ['s_code_room', 'b_plan']) idle(await rt.resolveAgent(id))
      await turn(); await turn()
      assert.equal(decisions, 0); assert.equal(commits, 0)
      assert.equal(room.sessionId, oldAgent.id)
      return
    }
    if (trigger === 'busy') {
      rt.runningJobs = id => id === oldAgent.id ? ['pending'] : []
      idle(oldAgent); assert.deepEqual(await sweep(), []); await turn()
      assert.equal(decisions, 0); assert.equal(asked.length, 0)
      rt.runningJobs = () => []; rt.roomProgress.set('busy', { roomId: room.id, slots: [] })
      idle(oldAgent); assert.deepEqual(await sweep(), []); await turn()
      assert.equal(decisions, 0); assert.equal(commits, 0)
      return
    }
    if (trigger === 'job-during-note') {
      const note = rt.botShot
      rt.botShot = async (...args) => {
        const text = await note(...args)
        rt.runningJobs = id => id === oldAgent.id ? ['job-started-during-note'] : []
        return text
      }
      assert.equal((await sweep())[0]?.id, oldAgent.id)
      for (let i = 0; i < 300 && [...rt.switchJobs()].length; i++) await new Promise(resolve => setTimeout(resolve, 5))
      assert.equal(asked.length, 1); assert.equal(room.sessionId, oldAgent.id)
      assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).rooms[room.id].sessionId, oldAgent.id)
      return
    }
    if (trigger === 'recent') {
      await add(4, 'still talking', 9_999_990)
      assert.deepEqual(await sweep(), []); assert.equal(decisions, 0); assert.equal(commits, 0)
      return
    }
    if (trigger === 'became-busy') {
      const checking = sweep(); await turn(); assert.equal(decisions, 1)
      await entered.promise; rt.runningJobs = () => ['new-job']; held.resolve()
      assert.deepEqual(await checking, []); assert.equal(commits, 0); assert.equal(asked.length, 0)
      return
    }
    if (trigger === 'hard' || trigger === 'preview') {
      const preview = await sweep({ dryRun: true })
      assert.deepEqual(preview.map(({ id, action, dryRun }) => ({ id, action, dryRun })), [{ id: oldAgent.id, action: 'switch', dryRun: true }])
      assert.equal(commits, 0); assert.equal(asked.length, 0); assert.equal(room.sessionId, oldAgent.id)
      const live = await sweep(); assert.equal(live[0]?.id, oldAgent.id)
    } else if (trigger === 'overlap') {
      const sweeping = sweep()
      await turn(); assert.equal(decisions, 1, 'idle sweep reached the soft steward')
      await entered.promise; idle(oldAgent)
      oldAgent.session.header.cwd = rt.teamFolder()
      const pre = ctx.listeners.get('agent/pre-step').at(-1)
      assert.equal(await pre({ agent: oldAgent, messages: [], step: 1, signal: AbortSignal.timeout(5000) }, async () => 'next'), 'next')
      held.resolve(); assert.equal((await sweeping)[0]?.id, oldAgent.id)
    } else {
      idle(oldAgent); await turn(); assert.equal(decisions, 1, 'post-turn checked without another message or sweep')
    }
    for (let i = 0; i < 300 && (room.sessionId === oldAgent.id || [...rt.switchJobs()].length); i++) await new Promise(resolve => setTimeout(resolve, 5))
    assert.equal(decisions, trigger === 'hard' ? 0 : 1)
    assert.equal(asked.length, 1); assert.equal(commits, 1); assert.equal(room.parts.length, 1)
    assert.notEqual(room.sessionId, oldAgent.id)
    assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).rooms[room.id].sessionId, room.sessionId)
    return
  }
  assert.equal(rt.isRoomBusy(room), false)
  if (!combined) {
    const idleSweep = await rt.sweepIdleParts({ minMessages: 2, minTokens: 0, idleMs: 1_000, now: 100_000 })
    assert.ok(idleSweep.length >= 1, 'idle room rotated')
  }
  if (combined) {
    rt.config.roomMoveTokens = 1
    oldAgent.session.header.cwd = rt.teamFolder()
    const preStep = ctx.listeners.get('agent/pre-step').at(-1)
    const step = await preStep({ agent: oldAgent, messages: [], step: 1, signal: AbortSignal.timeout(5000) }, async () => 'next')
    assert.deepEqual(step, { kind: 'enter', messages: [] }, 'the shared ledger size triggered the relay switch')
    await beforeCommit.wait
    assert.equal(room.sessionId, oldAgent.id)
    assert.equal(disk().rooms[room.id].sessionId, oldAgent.id)
    assert.equal(result().resultUnread, true)
    put('before-commit')
    await rt.ledger.append('group-room_1p1', { seq: 3, time: 130, who: 'User', text: 'same-time line after note snapshot' })
    beforeCommit.release()
    await forwarding.wait
    assert.notEqual(room.sessionId, oldAgent.id)
    assert.equal(disk().rooms[room.id].sessionId, room.sessionId)
    assert.equal(result().resultUnread, true)
    put('during-forwarding')
    const key = { botId: 'b_code', taskId: 'result-task', roomId: room.id, resultNotice }
    const { value: final, ok } = await call('bot-task-read', key)
    assert.equal(ok, true)
    assert.equal(final.resultNotice, resultNotice)
    assert.equal(final.items[final.resultIndex]?.text, 'The exact final result')
    for (const change of [{ roomId: null }, { taskId: 'own-task' }, { resultNotice: 'stale' }]) {
      assert.equal((await call('bot-task-opened', { ...key, ...change })).ok, false)
      assert.equal(result().resultUnread, true)
    }
    assert.equal((await call('approval-answer', { id: ownCard.id, taskId: groupCard.taskId, choice: 'allow' })).ok, true)
    assert.equal(await ownApproval, 'allowed-once')
    assert.deepEqual(rt.approvalsView().map(card => card.id), [groupCard.id])
    forwarding.release()
    await afterCommit.wait
    put('after-commit-before-archive')
    assert.equal(result().resultUnread, true)
    assert.equal((await call('bot-task-opened', key)).ok, true)
    assert.equal(result().resultUnread, false)
    assert.equal(result().needsFollowUp, true)
    assert.equal(result().ownerAcceptance, undefined)
    afterCommit.release()
  }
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
  if (combined) {
    const fresh = await rt.resolveAgent(room.sessionId)
    const expected = ['before-sweep', 'before-commit', 'during-forwarding', 'after-commit-before-archive']
    assert.deepEqual(fresh.followups.map(item => item.source?.exchangeId).filter(id => expected.includes(id)), expected)
    assert.deepEqual(oldAgent.inbox.nextTurn, [])
    assert.equal(disk().switching?.[oldAgent.id], undefined)
    assert.equal(disk().bots.b_code.sessionId, 'b_code')
    assert.equal(disk().bots.b_code.tasks.find(task => task.id === 'result-task').resultUnread, false)
    assert.deepEqual(rt.approvalsView().map(card => card.id), [groupCard.id])
    approvalSignal.abort()
    assert.equal(await groupApproval, 'cancelled')

    const segment = disk().rooms[room.id].parts.at(-1)
    assert.equal(segment.groupSeq, 2)
    assert.equal(segment.sizeGroupSeq, 2)
    assert.deepEqual((await rt.groupLinesAfter(room.id, segment.sizeGroupSeq)).map(row => row.text), ['same-time line after note snapshot'])
    const traceDir = join(home, 'memory', 'groups', room.id, 'traces')
    const traces = readdirSync(traceDir).filter(name => name.endsWith('.json')).map(name => JSON.parse(readFileSync(join(traceDir, name), 'utf8')))
    assert.equal(traces.find(trace => trace.sessionId === oldAgent.id)?.reason, 'room-size')
    assert.ok(asked.some(({ keeper, text }) => keeper === 'Planner' && text.includes('first') && text.includes('second')))
    assert.equal(rt.readSegmentNote(segment), fullNote)
    const tool = (name, args, id) => rt.teamTools.find(item => item.name === name).execute(args, { agent: { id }, name, callId: 'fixture' })
    assert.match(await tool('read_group_chat', { group: room.name, part: 1 }, room.sessions.b_code), /cinnabar relay provenance fixture/)
    const outside = await tool('read_group_chat', { group: room.name, part: 1 }, 'b_out')
    assert.match(outside, /No group chat/)
    assert.ok(!outside.includes(noteMarker))
    for (const id of ['b_code', 'b_out']) {
      for (const name of ['read_own_chat', 'bot_recall']) {
        const answer = await tool(name, { query: noteMarker }, id)
        assert.ok(!answer.includes(fullNote) && !answer.includes('32/32 tests passed'), `${name} exposed note content`)
      }
      assert.deepEqual(JSON.parse(await tool('bot_artifact', { action: 'search', query: noteMarker }, id)), [])
    }
    assert.deepEqual(disk().artifacts ?? {}, {})
    return
  }
  if (scenario === 'fenced') {
    assert.equal(room.parts.at(-1).groupSeq, 0, 'text in a code fence is not a handoff section')
    assert.equal(room.parts.at(-1).fallback, 'failed')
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
  assert.ok(!emptySweep.some(result => result.id === firstFreshId), 'relay history alone must not rotate an empty room')
  assert.equal(room.sessionId, firstFreshId)
  // A hard-sized ledger can still become unavailable before the note is written.
  let sized = false
  rt.groupRows = () => {
    if (sized) return []
    sized = true
    return [{ seq: 3, time: 200, who: 'User', text: '字'.repeat(40) }]
  }
  assert.ok((await rt.sweepIdleParts({ now: 200_000, idleMs: 1000 })).some(result => result.id === firstFreshId))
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
  rt.groupRows = () => [{ seq: 4, time: 210, who: 'User', text: '字'.repeat(22) }]
  const fallbackSweep = await rt.sweepIdleParts({ minMessages: 2, minTokens: 0, idleMs: 1_000, now: 300_000, dryRun: true })
  assert.ok(fallbackSweep.length >= 1, 'the sweep still rotates with kev off')
  assert.ok(stewardCalls.some(options => options.purpose === 'compaction' && options.provider === 'mock' && options.model === 'steward'), 'the sweep asked the configured steward model')
}

test('createRuntime isRoomBusy blocks rotation while busy and sweepIdleParts writes durable group trace on switch', roomTraceScenario)
for (const trigger of ['post', 'hard', 'preview', 'overlap', 'busy', 'became-busy', 'job-during-note', 'recent', 'scope']) {
  test(`room trigger: ${trigger}`, { timeout: 5000 }, t => roomTraceScenario(t, `trigger-${trigger}`))
}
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

test('real room relay rotation keeps ordered input, exact result, approvals and generated note in scope', { timeout: 10000 }, t => roomTraceScenario(t, 'combined-relay'))

test('headings in a code sample do not advance the shared room note watermark', t => roomTraceScenario(t, 'fenced'))

test('followFolder replaces the idle relay twice without losing input, results, approval scope or note privacy', { timeout: 10000 }, t => roomTraceScenario(t, 'folder-relay'))
