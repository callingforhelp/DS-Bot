import assert from 'node:assert/strict'
import fs from 'node:fs'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { HANDOFF_ACK, SOURCE_KIND, TASK_FORK_MAX_EVENTS } from '../src/host/constants.js'
import { ownChatSessions, pushThreadPart, threadCurrentOfPart } from '../src/host/threads.js'
import { fakeContext } from './fake-ctx.js'

const waitFor = async (check, timeoutMs = 2000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await new Promise(r => setTimeout(r, 10))
  }
}

const makeTeam = (over = {}) => ({
  version: 1,
  mainBotIds: ['a'],
  workspaceId: 'w1',
  bots: {
    a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'dm-a', createdAt: 1 },
    b: { id: 'b', name: 'Helper', role: 'Dev', sessionId: 'dm-b', createdAt: 2 },
    ...over.bots,
  },
  rooms: over.rooms ?? {},
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  works: over.works ?? {},
  questions: {},
  views: {},
  prefs: {},
  revision: 0,
})

async function startEnv({ team: seededTeam = makeTeam(), existingHome, forkImpl, jobsList = () => [], approvalOutcome = 'allowed-once', services = {}, config = {} } = {}) {
  const home = existingHome ?? mkdtempSync(join(tmpdir(), 'ds-bot-tasks-'))
  const workDir = join(home, 'team')
  mkdirSync(workDir, { recursive: true })
  const statePath = join(home, 'state.json')
  if (existingHome === undefined) writeFileSync(statePath, JSON.stringify(seededTeam))
  const team = existingHome === undefined ? seededTeam : JSON.parse(readFileSync(statePath, 'utf8'))
  const approvalRequests = []
  const presetApplies = []
  const ctx = fakeContext({
    services: {
      jobs: {
        list: jobsList,
        kill: (jobId, owner, reason) => killedJobs.push({ jobId, owner, reason }),
      },
      sandboxPolicy: {
        resolve: () => ({ mode: 'workspace-write' }),
      },
      approval: {
        request: async (req) => {
          approvalRequests.push(req)
          return typeof approvalOutcome === 'function' ? approvalOutcome(req) : approvalOutcome
        },
      },
      permissionPresets: {
        catalog: () => ({ defaultPreset: 'workspace-write', options: [{ value: 'read-only' }, { value: 'workspace-write' }, { value: 'full-access' }] }),
        resolve: (name) => ({ value: name }),
        set: (session, preset) => { presetApplies.push({ sessionId: session.id, preset }) },
      },
      ...services,
    },
  })
  const killedJobs = []
  const agentMap = new Map()
  const deliveries = []
  const createdSessions = []
  const forkedCalls = []
  const archivedSessions = []
  let seqId = 0

  const makeAgent = (id, cwd = workDir) => {
    const events = []
    const followups = []
    const steers = []
    const cancelled = []
    const session = {
      id,
      header: { cwd },
      events,
      requestHeader: () => undefined,
      snapshotEvents: () => [...events],
    }
    const agent = {
      id,
      session,
      status: 'idle',
      ctx: {
        tools: { register: () => () => {}, restrict: () => () => {} },
        on: () => () => {},
        effect: fn => fn?.(),
      },
      inbox: { nextStep: [], nextTurn: [], prepend() {}, append() {}, remove() { return false } },
      followup: (msg) => {
        followups.push(msg)
        events.push({ type: 'user/message', seq: events.length + 1, data: { source: msg.source, message: msg, content: msg.content } })
      },
      steer: (msg) => {
        steers.push(msg)
        events.push({ type: 'user/message', seq: events.length + 1, data: { source: msg.source, message: msg, content: msg.content } })
      },
      inject: (msg) => { followups.push(msg) },
      cancel: (cause) => cancelled.push(cause),
      followups,
      steers,
      cancelled,
    }
    agentMap.set(id, agent)
    return agent
  }

  for (const bot of Object.values(team.bots)) makeAgent(bot.sessionId ?? bot.id)

  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: () => ({ id: 'w1', path: workDir }),
      list: () => [{ id: 'w1', path: workDir }],
      resolveByPath: async () => undefined,
      create: async p => ({ id: 'w1', path: p }),
      archiveSession: async (sid, opts) => { archivedSessions.push({ sid, opts }) },
    },
    sessionController: {
      create: async ({ title, cwd }) => {
        const sessionId = `ses-${++seqId}`
        createdSessions.push({ sessionId, title, cwd })
        makeAgent(sessionId, cwd)
        return { sessionId }
      },
      fork: async (opts) => {
        forkedCalls.push(opts)
        if (forkImpl !== undefined) return forkImpl(opts, () => {
          const sessionId = `fork-${++seqId}`
          makeAgent(sessionId)
          return sessionId
        })
        const sessionId = `fork-${++seqId}`
        makeAgent(sessionId)
        return { sessionId }
      },
      resolveAgent: async (sessionId) => ({ agent: agentMap.get(sessionId) ?? makeAgent(sessionId) }),
      selectModel: async () => {},
      inspect: async (sessionId) => ({ events: agentMap.get(sessionId)?.session.snapshotEvents() ?? [] }),
      page: async (sessionId) => ({ records: agentMap.get(sessionId)?.session.snapshotEvents() ?? [], hasMore: false }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => true },
  })
  const origGet = ctx.get
  let apiRoute
  ctx.connection.fetch.register = (route) => { apiRoute = route; return () => {} }
  Object.assign(ctx, { get: name => (name === 'agents' ? agentMap : origGet(name)) })

  const rt = createRuntime(ctx, { home, ...config })
  await rt.load()
  const origDeliver = rt.deliver
  rt.deliver = async (opts) => {
    deliveries.push(opts)
    return origDeliver(opts)
  }

  const tool = (name) => rt.teamTools.find(t => t.name === name)
  const callApi = async (endpoint, payload) => {
    const res = await apiRoute.fetch({ json: async () => ({ endpoint, payload }) })
    return res.json()
  }
  const emit = async (sessionId, type, data = {}) => {
    const agent = agentMap.get(sessionId) ?? makeAgent(sessionId)
    const event = { type, seq: agent.session.events.length + 1, data }
    agent.session.events.push(event)
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) await listener(agent.session, event)
    }
    await new Promise(r => setTimeout(r, 0))
  }
  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return { home, workDir, ctx, rt, agentMap, deliveries, createdSessions, forkedCalls, archivedSessions, killedJobs, approvalRequests, presetApplies, tool, callApi, emit, stop }
}

const execOf = (agent, callId = 'c1') => ({ agent, callId, name: 'task_start', signal: AbortSignal.timeout(10_000) })

const settledTasks = count => Array.from({ length: count }, (_, n) => ({
  id: `old-task-${n}`, title: `Old task ${n}`, origin: 'user', status: 'completed',
  sessionId: `old-session-${n}`, startedAt: n + 1, updatedAt: n + 2, endedAt: n + 2,
}))

test('pruning after a task stops archives only its oldest retired task’s exclusive parts', async (t) => {
  const team = makeTeam()
  team.bots.a.tasks = settledTasks(50)
  team.bots.a.segments = [{ sessionId: 'foreground-history' }]
  team.bots.a.tasks[0].segments = ['exclusive-history', 'foreground-history', 'inherited', 'agent-session', 'dm-b']
    .map(sessionId => ({ sessionId }))
  team.bots.a.tasks[0].inheritedSegments = [{ sessionId: 'inherited' }]
  team.bots.a.tasks[0].reportFile = 'old-task-0.txt'
  team.agents.plain = { id: 'plain', name: 'DSH', sessions: ['agent-session'] }
  const env = await startEnv({ team })
  t.after(env.stop)
  const report = join(env.home, 'task-reports', 'old-task-0.txt')
  mkdirSync(join(env.home, 'task-reports'))
  writeFileSync(report, 'Archived task report')
  env.rt.state.closedCards['old-session-0'] = { taskCard: 'dismissed' }
  env.rt.state.closedCards['foreground-history'] = { sharedCard: 'answered' }
  const archive = env.ctx.workspaceRegistry.archiveSession
  env.ctx.workspaceRegistry.archiveSession = async (id, options) => {
    const onDisk = JSON.parse(readFileSync(env.rt.statePath, 'utf8'))
    assert.ok(onDisk.retiredTasks.some(entry => entry.sessionIds.includes(id)))
    assert.ok(existsSync(report))
    await archive(id, options)
  }
  await env.tool('task_start').execute({ title: 'Current task', brief: 'Check simulated output' }, execOf(env.agentMap.get('dm-a')))
  const task = env.rt.botOf('a').tasks.at(-1)
  assert.equal((await env.callApi('bot-stop-task', { botId: 'a', taskId: task.id })).ok, true)
  assert.equal(env.rt.botOf('a').tasks.length, 50)
  assert.deepEqual(env.archivedSessions.map(item => item.sid), ['old-session-0', 'exclusive-history'])
  assert.equal(env.rt.state.closedCards['old-session-0'], undefined)
  assert.deepEqual(env.rt.state.closedCards['foreground-history'], { sharedCard: 'answered' })
  assert.equal(existsSync(report), false)
})

test('a stopped running task can be pruned after its cancelled turn ends', async (t) => {
  const team = makeTeam()
  team.bots.a.tasks = settledTasks(50)
  const env = await startEnv({ team })
  t.after(env.stop)
  await env.tool('task_start').execute({ title: 'Running task', brief: 'Wait for cancellation' }, execOf(env.agentMap.get('dm-a')))
  const tasks = env.rt.botOf('a').tasks
  const task = tasks.pop()
  tasks.unshift(task)
  const agent = env.agentMap.get(task.sessionId)
  agent.status = 'running'
  await env.emit(task.sessionId, 'turn/start', { turn: 1 })
  const { source, content } = agent.followups[0]
  await env.emit(task.sessionId, 'user/message', { source, content })
  assert.deepEqual(env.rt.unreadOf(task.sessionId), [])
  assert.equal(env.rt.hasPendingRecovery(task.sessionId), true)

  assert.equal((await env.callApi('bot-stop-task', { botId: 'a', taskId: task.id })).ok, true)
  assert.equal(env.rt.isBotSession(task.sessionId), false)
  assert.equal(agent.cancelled.length, 1)
  assert.equal(env.archivedSessions.length, 0)

  await env.emit(task.sessionId, 'turn/end', { turn: 1, reason: { kind: 'aborted', reason: agent.cancelled[0] } })
  agent.status = 'idle'
  env.ctx.emit('agent/status', { agent, status: 'idle' })
  await waitFor(() => env.archivedSessions.some(({ sid }) => sid === task.sessionId))
  assert.equal(env.rt.hasPendingRecovery(task.sessionId), false)
  assert.equal(env.rt.botOf('a').tasks.length, 50)
  assert.deepEqual(env.archivedSessions.map(({ sid }) => sid), [task.sessionId])
})

test('pruning a task moved from the first Bot chat archives the old Session, not the new chat', async (t) => {
  const team = makeTeam()
  delete team.bots.a.sessionId
  const env = await startEnv({ team })
  t.after(env.stop)
  const bot = env.rt.botOf('a')
  const firstChat = env.rt.chatOf(bot.id)
  assert.equal(firstChat, bot.id)
  const agent = env.agentMap.get(firstChat)
  agent.status = 'running'
  await env.emit(firstChat, 'turn/start', { turn: 1 })
  const newChat = await env.rt.handoffForeground(bot, firstChat)
  const [task] = bot.tasks
  assert.equal(task.sessionId, firstChat)
  assert.notEqual(newChat, firstChat)
  bot.tasks.push(...settledTasks(50))

  assert.equal((await env.callApi('bot-stop-task', { botId: bot.id, taskId: task.id })).ok, true)
  await env.emit(firstChat, 'turn/end', { turn: 1, reason: { kind: 'aborted', reason: agent.cancelled[0] } })
  agent.status = 'idle'
  env.ctx.emit('agent/status', { agent, status: 'idle' })
  await waitFor(() => bot.tasks.length === 50 && (env.rt.state.retiredTasks ?? []).length === 0)
  assert.equal(bot.tasks.length, 50)
  assert.equal(env.rt.chatOf(bot.id), newChat)
  assert.deepEqual(env.archivedSessions.map(({ sid }) => sid), [firstChat])
})

test('unfinished work keeps a task readable and the retirement record retries only unfinished parts', async (t) => {
  const team = makeTeam()
  team.bots.a.tasks = settledTasks(51)
  team.bots.a.tasks[0].segments = [{ sessionId: 'second-part' }]
  team.bots.a.tasks[0].reportFile = 'old-task-0.txt'
  const env = await startEnv({ team })
  t.after(env.stop)
  const report = join(env.home, 'task-reports', 'old-task-0.txt')
  mkdirSync(join(env.home, 'task-reports'))
  writeFileSync(report, 'Keep the report until both parts are archived')
  env.agentMap.set('old-session-0', { status: 'running' })
  await env.rt.reconcileTasksAfterRestart()
  assert.equal(env.rt.botOf('a').tasks.length, 51)
  const archive = env.ctx.workspaceRegistry.archiveSession
  env.ctx.workspaceRegistry.archiveSession = async (id, options) => {
    if (id === 'second-part') throw new Error('Temporary archive failure')
    await archive(id, options)
  }
  env.agentMap.delete('old-session-0')
  await env.rt.reconcileTasksAfterRestart()
  assert.deepEqual(env.archivedSessions.map(item => item.sid), ['old-session-0'])
  const journal = JSON.parse(readFileSync(env.rt.statePath, 'utf8')).retiredTasks
  assert.deepEqual(journal[0].sessionIds, ['second-part'])
  assert.equal(existsSync(report), true)
  env.ctx.workspaceRegistry.archiveSession = archive
  await env.rt.reconcileTasksAfterRestart()
  assert.deepEqual(env.archivedSessions.map(item => item.sid), ['old-session-0', 'second-part'])
  assert.deepEqual(JSON.parse(readFileSync(env.rt.statePath, 'utf8')).retiredTasks, [])
  assert.equal(existsSync(report), false)
})

test('an idle pruned task Session retries a failed archive without new activity', async (t) => {
  const team = makeTeam()
  team.bots.a.tasks = settledTasks(50)
  team.bots.a.tasks[0].reportFile = 'old-task-0.txt'
  const env = await startEnv({ team })
  t.after(env.stop)
  const dir = join(env.home, 'task-reports')
  const report = join(dir, 'old-task-0.txt')
  mkdirSync(dir)
  writeFileSync(report, 'Report for retry')
  const archive = env.ctx.workspaceRegistry.archiveSession
  let attempts = 0
  env.ctx.workspaceRegistry.archiveSession = async (id, options) => {
    assert.equal(id, 'old-session-0')
    if (++attempts === 1) throw new Error('Temporary registry write failure')
    await archive(id, options)
  }

  await env.tool('task_start').execute({ title: 'Another task', brief: 'Trigger pruning' }, execOf(env.agentMap.get('dm-a')))
  const task = env.rt.botOf('a').tasks.at(-1)
  assert.equal((await env.callApi('bot-stop-task', { botId: 'a', taskId: task.id })).ok, true)
  assert.equal(attempts, 1)
  assert.deepEqual(env.archivedSessions, [])
  assert.equal(existsSync(report), true)

  const journal = () => JSON.parse(readFileSync(env.rt.statePath, 'utf8')).retiredTasks
  await waitFor(() => journal().length === 0, 5000)
  assert.deepEqual(journal(), [])
  assert.equal(attempts, 2)
  assert.deepEqual(env.archivedSessions.map(({ sid }) => sid), ['old-session-0'])
  assert.equal(existsSync(report), false)
})

test('a host with an unusable write lock keeps reports and pending archives for a later host', async (t) => {
  const team = makeTeam()
  team.bots.a.tasks = settledTasks(52)
  for (const task of team.bots.a.tasks) task.reportFile = `${task.id}.txt`
  const originalWrite = fs.writeFileSync
  const patch = t.mock.method(fs, 'writeFileSync', (file, ...args) => {
    if (typeof file === 'string' && file.endsWith('state.lock')) throw Object.assign(new Error('Lock unavailable'), { code: 'EACCES' })
    return originalWrite(file, ...args)
  })
  syncBuiltinESMExports()
  let env
  try {
    env = await startEnv({ team })
  } finally {
    patch.mock.restore()
    syncBuiltinESMExports()
  }
  t.after(env.stop)
  const dir = join(env.home, 'task-reports')
  mkdirSync(dir)
  for (const task of team.bots.a.tasks) writeFileSync(join(dir, task.reportFile), 'Task report')
  await env.rt.reconcileTasksAfterRestart()
  const saved = JSON.parse(readFileSync(env.rt.statePath, 'utf8'))
  assert.equal(saved.bots.a.tasks.length, 50)
  assert.deepEqual(saved.retiredTasks, [0, 1].map(n => ({
    botId: 'a', sessionIds: [`old-session-${n}`], reportFile: `old-task-${n}.txt`,
  })))
  assert.deepEqual(env.archivedSessions, [])
  assert.equal(existsSync(join(dir, 'old-task-0.txt')), true)
  assert.equal(existsSync(join(dir, 'old-task-1.txt')), true)

  await env.ctx.dispose()
  const reopened = await startEnv({ existingHome: env.home })
  t.after(reopened.stop)
  await reopened.rt.reconcileTasksAfterRestart()
  assert.deepEqual(reopened.archivedSessions.map(({ sid }) => sid), ['old-session-0', 'old-session-1'])
  assert.deepEqual(JSON.parse(readFileSync(reopened.rt.statePath, 'utf8')).retiredTasks, [])
  assert.equal(existsSync(join(dir, 'old-task-0.txt')), false)
  assert.equal(existsSync(join(dir, 'old-task-1.txt')), false)
  assert.equal(existsSync(join(dir, 'old-task-2.txt')), true)
})

test('active and paused reminders move before the former foreground Session can archive', async (t) => {
  const team = makeTeam()
  team.bots.a.tasks = settledTasks(51)
  team.bots.a.tasks[0].origin = 'fg-handoff'
  const reminders = ['active', 'paused'].map(status => ({ id: status, status, target: { kind: 'session', sessionId: 'old-session-0' } }))
  let failPaused = true
  const schedule = {
    catalog: async () => reminders,
    edit: async ({ id, patch }) => {
      if (id === 'paused' && failPaused) throw new Error('Temporary schedule failure')
      reminders.find(item => item.id === id).target = patch.target
    },
  }
  const env = await startEnv({ team, services: { schedule } })
  t.after(env.stop)
  await env.rt.reconcileTasksAfterRestart()
  assert.equal(reminders[0].target.sessionId, 'dm-a')
  assert.equal(reminders[1].target.sessionId, 'old-session-0')
  assert.deepEqual(env.archivedSessions, [])
  failPaused = false
  await env.rt.reconcileTasksAfterRestart()
  assert.equal(reminders[1].target.sessionId, 'dm-a')
  assert.equal(reminders[1].status, 'paused')
  assert.deepEqual(env.archivedSessions.map(item => item.sid), ['old-session-0'])
})

test('an idle retirement retry deletes the old legacy reminder without copying it again', async (t) => {
  const team = makeTeam()
  team.bots.a.tasks = settledTasks(50)
  const reminder = { id: 'reminder', kind: 'every', title: 'Check in', prompt: 'Check the status', everySeconds: 3600 }
  const copies = []
  let active = true
  let deletions = 0
  const schedule = {
    list: async ({ sessionId }) => sessionId === 'old-session-0' && active ? [reminder] : [],
    create: async (sessionId, request) => {
      copies.push({ sessionId, request })
      return { id: 'copy' }
    },
    delete: async () => {
      if (++deletions === 1) throw new Error('Temporary deletion failure')
      active = false
      return { deleted: true }
    },
  }
  const env = await startEnv({ team, services: { schedule } })
  t.after(env.stop)
  const archive = env.ctx.workspaceRegistry.archiveSession
  env.ctx.workspaceRegistry.archiveSession = async (id, options) => {
    if (id === 'old-session-0' && active) throw new Error('Session has an active reminder')
    await archive(id, options)
  }
  await env.tool('task_start').execute({ title: 'Another task', brief: 'Trigger pruning' }, execOf(env.agentMap.get('dm-a')))
  const task = env.rt.botOf('a').tasks.at(-1)
  assert.equal((await env.callApi('bot-stop-task', { botId: 'a', taskId: task.id })).ok, true)
  assert.equal(deletions, 1)
  assert.equal(copies.length, 1)
  assert.deepEqual(env.archivedSessions, [])

  await waitFor(() => env.archivedSessions.some(({ sid }) => sid === 'old-session-0'), 5000)
  assert.deepEqual(env.archivedSessions.map(({ sid }) => sid), ['old-session-0'])
  assert.equal(deletions, 2)
  assert.deepEqual(copies, [{
    sessionId: 'dm-a',
    request: { title: reminder.title, prompt: reminder.prompt, every_seconds: reminder.everySeconds },
  }])
})

test('pruning a group task keeps its reminder in the group member chat', async (t) => {
  const team = makeTeam({ rooms: { r: { id: 'r', name: 'Room', members: ['a'], sessions: { a: 'room-a' } } } })
  team.bots.a.tasks = settledTasks(51)
  team.bots.a.tasks[0].roomId = 'r'
  const reminder = { id: 'reminder', status: 'active', target: { kind: 'session', sessionId: 'old-session-0' } }
  const schedule = {
    catalog: async () => [reminder],
    edit: async ({ patch }) => { reminder.target = patch.target },
  }
  const env = await startEnv({ team, services: { schedule } })
  t.after(env.stop)
  await env.rt.reconcileTasksAfterRestart()
  assert.equal(reminder.target.sessionId, 'room-a')
  assert.deepEqual(env.archivedSessions, [{ sid: 'old-session-0', opts: undefined }])
})

test('a task archive whose completion cannot be saved keeps its report and is retryable', async (t) => {
  const team = makeTeam()
  team.bots.a.tasks = settledTasks(51)
  team.bots.a.tasks[0].reportFile = 'old-task-0.txt'
  const env = await startEnv({ team })
  t.after(env.stop)
  const report = join(env.home, 'task-reports', 'old-task-0.txt')
  mkdirSync(join(env.home, 'task-reports'))
  writeFileSync(report, 'Keep this when a write fails')
  const save = env.rt.save
  env.rt.save = async (opts) => {
    if (opts?.required && env.rt.state.retiredTasks?.some(entry => entry.sessionIds.length === 0)) throw new Error('Disk write failed')
    await save(opts)
  }
  await env.rt.reconcileTasksAfterRestart()
  assert.equal(existsSync(report), true)
  const disk = JSON.parse(readFileSync(env.rt.statePath, 'utf8'))
  assert.deepEqual(disk.retiredTasks[0].sessionIds, ['old-session-0'])
  const reopened = await startEnv({ team: disk })
  t.after(reopened.stop)
  await reopened.rt.reconcileTasksAfterRestart()
  assert.deepEqual(reopened.archivedSessions.map(item => item.sid), ['old-session-0'])
  assert.deepEqual(JSON.parse(readFileSync(reopened.rt.statePath, 'utf8')).retiredTasks, [])
})

test('the earliest task can finish last and keep its complete report and IM origin until the report is read', async (t) => {
  const team = makeTeam()
  team.bots.a.tasks = settledTasks(51)
  const oldest = team.bots.a.tasks[0]
  oldest.status = 'running'
  oldest.imOrigin = { connId: 'fake-connection', chatKey: 'fake-chat', senderId: 'fake-sender' }
  const env = await startEnv({ team })
  t.after(env.stop)
  const fullText = 'Complete result '.repeat(300)
  const agent = await env.rt.resolveAgent(oldest.sessionId)
  agent.status = 'running'
  await env.emit(oldest.sessionId, 'turn/start', { turn: 1 })
  await env.emit(oldest.sessionId, 'assistant/message', { message: { content: [{ type: 'text', text: fullText }] } })
  await env.emit(oldest.sessionId, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  agent.status = 'idle'
  await waitFor(() => env.rt.hasPendingTaskReport(oldest.id))
  const stored = env.rt.taskById(oldest.id)?.task
  assert.equal(stored.status, 'completed')
  assert.deepEqual(stored.imOrigin, oldest.imOrigin)
  assert.equal(readFileSync(join(env.home, 'task-reports', stored.reportFile), 'utf8'), fullText.trim())
  assert.equal(env.archivedSessions.length, 0)
  const report = env.agentMap.get('dm-a').followups.find(message => message.source?.taskId === oldest.id)
  await env.emit('dm-a', 'turn/start', { turn: 1 })
  await env.emit('dm-a', 'user/message', { source: report.source, message: report })
  await env.rt.reconcileTasksAfterRestart()
  assert.ok(env.rt.taskById(oldest.id), 'the report is still being processed')
  assert.equal(stored.resultUnread, true)
  assert.equal((await env.callApi('bot-task-opened', { botId: 'a', taskId: oldest.id, resultNotice: stored.resultNotice })).ok, true)
  assert.ok(env.rt.taskById(oldest.id), 'opening the result does not retire a report still being processed')
  await env.emit('dm-a', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  env.ctx.emit('agent/status', { agent: env.agentMap.get('dm-a'), status: 'idle' })
  await waitFor(() => env.archivedSessions.length > 0)
  assert.equal(env.rt.taskById(oldest.id), undefined)
  assert.deepEqual(env.archivedSessions.map(item => item.sid), [oldest.sessionId])
})

test('task_start forks foreground chat, delivers via rt.deliver, and settles completed task out of chatOwners', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  const events = []
  env.rt.onTaskEvent(ev => events.push(ev))

  const dmA = env.agentMap.get('dm-a')
  const out = await env.tool('task_start').execute({ title: 'Audit logs', brief: 'Inspect recent logs and summarize' }, execOf(dmA))
  assert.match(out, /Started background task "Audit logs" \(k_[0-9a-f]+\) with full chat context/)
  assert.equal(env.forkedCalls.length, 1)
  assert.equal(env.forkedCalls[0].sessionId, 'dm-a')

  const bot = env.rt.botOf('a')
  assert.equal(bot.tasks.length, 1)
  const task = bot.tasks[0]
  assert.equal(task.status, 'running')
  assert.equal(env.rt.taskOwners.get(task.sessionId)?.taskId, task.id)
  assert.equal(env.rt.chatOwners.get(task.sessionId), 'a')
  assert.equal(env.deliveries.length, 1)
  assert.equal(env.deliveries[0].role, 'task')
  assert.equal(env.deliveries[0].sessionId, task.sessionId)

  // Task runs and finishes normally.
  await env.emit(task.sessionId, 'turn/start', { turn: 1 })
  await env.emit(task.sessionId, 'assistant/message', { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'All logs clean.' }] } })
  await env.emit(task.sessionId, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await waitFor(() => env.deliveries.some(d => d.role === 'task-report'))

  assert.equal(task.status, 'completed')
  assert.equal(env.rt.taskOwners.has(task.sessionId), false, 'settled task must leave taskOwners')
  assert.equal(env.rt.chatOwners.has(task.sessionId), false, 'settled task must leave chatOwners')
  assert.equal(env.rt.pastOwners.get(task.sessionId)?.botId, 'a')
  assert.equal(ownChatSessions(bot).includes(task.sessionId), false, 'settled task must leave ownChatSessions')

  const report = env.deliveries.find(d => d.role === 'task-report')
  assert.ok(report !== undefined)
  assert.equal(report.sessionId, 'dm-a')
  assert.match(report.text, /All logs clean\./)
  assert.deepEqual(events.map(e => e.type), ['task.started', 'task.completed'])
})

test('API group tasks do not inherit an IM dispatch approval route', async t => {
  const env = await startEnv({ team: makeTeam({ rooms: {
    r1: { id: 'r1', name: 'Team', members: ['a', 'b'], sessionId: 'room-1', sessions: { a: 'room-a', b: 'room-b' }, createdAt: 1 },
  } }) })
  t.after(env.stop)
  let captured = 0
  env.rt.captureImOrigin = () => undefined
  env.rt.roomReportImOrigin = () => { captured += 1; return { connId: 'im-connection', chatKey: 'im-chat' } }
  env.rt.desiredModel = async () => 'deepseek/model'
  const task = await env.rt.startTask('room-a', { title: 'API group work', brief: 'Separate output' }, undefined, { api: true })
  assert.equal(task.origin, 'api')
  assert.equal(task.imOrigin, undefined)
  assert.equal(task.dispatchApprovalOrigin, undefined)
  assert.equal(captured, 0)
})

test('API tasks do not inherit an IM claim or report into its foreground turn', async t => {
  const env = await startEnv()
  t.after(env.stop)
  let captured = 0
  const origin = { connId: 'im-connection', chatKey: 'im-chat' }
  env.rt.captureImOrigin = () => { captured += 1; return origin }
  const task = await env.rt.startTask('dm-a', { title: 'API work', brief: 'Separate output' }, undefined, { api: true })
  assert.equal(task.origin, 'api')
  assert.equal(task.imOrigin, undefined)
  assert.equal(captured, 0)
  await env.emit(task.sessionId, 'turn/start', { turn: 1 })
  await env.emit(task.sessionId, 'assistant/message', { turn: 1, message: { content: [{ type: 'text', text: 'API-only result' }] } })
  await env.emit(task.sessionId, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await waitFor(() => task.status === 'completed')
  assert.equal(env.deliveries.some(entry => entry.role === 'task-report'), false)
  assert.deepEqual(env.rt.captureImOrigin('dm-a'), origin)
})

test('first-turn fork-unavailable falls back to fresh session with recent chat context', async (t) => {
  const env = await startEnv({
    forkImpl: async () => { throw Object.assign(new Error('session has no completed turn to fork from'), { code: 'session/fork-unavailable' }) },
  })
  t.after(env.stop)
  const dmA = env.agentMap.get('dm-a')
  dmA.session.events.push({ type: 'user/message', seq: 1, data: { content: [{ type: 'text', text: 'Please check repo status' }] } })

  const out = await env.tool('task_start').execute({ title: 'Check repo', brief: 'Run git status' }, execOf(dmA))
  assert.match(out, /in a fresh session with recent summary/)
  assert.equal(env.createdSessions.length, 1)
  assert.match(env.deliveries[0].text, /Please check repo status/)
})

test('turn/end state machine ignores disposed, switched/blocked, HANDOFF_ACK, running jobs, and open outgoing works', async (t) => {
  let activeJobs = []
  const env = await startEnv({ jobsList: (sid) => activeJobs.filter(j => j.owner === sid) })
  t.after(env.stop)
  const dmA = env.agentMap.get('dm-a')
  await env.tool('task_start').execute({ title: 'Long job', brief: 'Do multi-step work' }, execOf(dmA))
  const bot = env.rt.botOf('a')
  const task = bot.tasks[0]
  const sid = task.sessionId

  // 1. Host shutdown (`disposed`) keeps task active for restart reconciliation.
  await env.emit(sid, 'turn/start', { turn: 1 })
  await env.emit(sid, 'turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'disposed' } } })
  await new Promise(r => setTimeout(r, 10))
  assert.equal(task.status, 'running')
  assert.equal(env.deliveries.filter(d => d.role === 'task-report').length, 0)

  // 2. Context rollover (`blocked` / `switched`) must not mark task completed.
  await env.emit(sid, 'turn/start', { turn: 2 })
  env.rt.live.get(sid).switched = true
  await env.emit(sid, 'turn/end', { turn: 2, reason: { kind: 'blocked' } })
  await new Promise(r => setTimeout(r, 10))
  assert.equal(task.status, 'running')
  assert.equal(env.deliveries.filter(d => d.role === 'task-report').length, 0)

  // 3. Part switch handoff ack must not trigger a fake report.
  const newSid = 'task-part-2'
  pushThreadPart(bot, sid, newSid, { sessionId: sid, endedAt: Date.now() })
  await env.rt.save()
  await env.emit(newSid, 'turn/start', { turn: 1 })
  await env.emit(newSid, 'assistant/message', { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: HANDOFF_ACK }] } })
  await env.emit(newSid, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await new Promise(r => setTimeout(r, 10))
  assert.equal(task.status, 'running')
  assert.equal(env.deliveries.filter(d => d.role === 'task-report').length, 0)

  // 4. Running background shell job keeps task running.
  activeJobs = [{ id: 'j1', owner: newSid, status: 'running' }]
  await env.emit(newSid, 'turn/start', { turn: 2 })
  await env.emit(newSid, 'assistant/message', { turn: 2, message: { role: 'assistant', content: [{ type: 'text', text: 'Waiting on build...' }] } })
  await env.emit(newSid, 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await new Promise(r => setTimeout(r, 10))
  assert.equal(task.status, 'running')
  assert.equal(env.deliveries.filter(d => d.role === 'task-report').length, 0)
  activeJobs = []

  // 5. Open outgoing work from this task sets waiting_work and holds completion.
  env.rt.openWork('w-out-1', { from: 'a', to: 'b', fromPart: newSid })
  await env.emit(newSid, 'turn/start', { turn: 3 })
  await env.emit(newSid, 'assistant/message', { turn: 3, message: { role: 'assistant', content: [{ type: 'text', text: 'Asked Helper.' }] } })
  await env.emit(newSid, 'turn/end', { turn: 3, reason: { kind: 'completed' } })
  await waitFor(() => task.status === 'waiting_work')
  assert.equal(task.status, 'waiting_work')
  assert.equal(env.deliveries.filter(d => d.role === 'task-report').length, 0)

  // 6. Once outgoing work closes, the final turn completes and reports once.
  env.rt.closeWork('w-out-1', 'Helper', 'looks good')
  await env.emit(newSid, 'turn/start', { turn: 4 })
  await env.emit(newSid, 'assistant/message', { turn: 4, message: { role: 'assistant', content: [{ type: 'text', text: 'Final verified answer.' }] } })
  await env.emit(newSid, 'turn/end', { turn: 4, reason: { kind: 'completed' } })
  await waitFor(() => task.status === 'completed' && env.deliveries.some(d => d.role === 'task-report'))
  assert.equal(env.deliveries.filter(d => d.role === 'task-report').length, 1)
  assert.match(env.deliveries.find(d => d.role === 'task-report').text, /Final verified answer\./)
})

test('customer tasks stay private and retained, and ordinary task APIs cannot access them or unrelated tasks', async (t) => {
  const settled = Array.from({ length: 60 }, (_, index) => ({
    id: `old-${index}`,
    title: `Settled ${index}`,
    status: 'completed',
    sessionId: `old-session-${index}`,
    startedAt: index + 1,
  }))
  const customerTasks = ['customer-a', 'customer-b'].map((sessionId, index) => ({
    id: `customer_${sessionId}`,
    title: 'Customer conversation',
    origin: 'customer',
    customer: { connId: 'wecom', chatKey: sessionId },
    status: 'running',
    sessionId,
    startedAt: index + 100,
  }))
  const team = makeTeam({ bots: { a: { ...makeTeam().bots.a, tasks: [...settled, ...customerTasks] } } })
  const env = await startEnv({ team })
  t.after(env.stop)
  const dmA = env.agentMap.get('dm-a')
  await env.tool('task_start').execute({ title: 'Unrelated private work', brief: 'Do not expose this' }, execOf(dmA))
  const ordinaryTask = env.rt.botOf('a').tasks.find(task => task.title === 'Unrelated private work')
  const storedCustomerTasks = customerTasks.map(task => env.rt.botOf('a').tasks.find(item => item.id === task.id))

  for (const [index, task] of storedCustomerTasks.entries()) {
    const sessionId = task.sessionId
    await env.emit(sessionId, 'turn/start', { turn: index + 1 })
    if (index === 0) await env.emit(sessionId, 'assistant/message', { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'private customer reply' }] } })
    await env.emit(sessionId, 'turn/end', { turn: index + 1, reason: index === 0 ? { kind: 'completed' } : { kind: 'error', error: { message: 'private customer failure' } } })
    await waitFor(() => task.status === 'waiting_customer')
  }

  const bot = env.rt.botOf('a')
  await waitFor(() => bot.tasks.filter(task => task.status === 'completed' && task.title.startsWith('Settled ')).length === 50)
  assert.ok(ownChatSessions(bot).includes('customer-a'))
  assert.ok(ownChatSessions(bot).includes('customer-b'))
  const customerAgent = env.agentMap.get('customer-a')
  let removedCustomerInput = false
  customerAgent.inbox.remove = () => { removedCustomerInput = true; return true }
  const deliveriesBeforeCustomerInput = env.deliveries.length
  for (const listener of env.ctx.listeners.get('agent/inbox/inserted') ?? []) {
    await listener({ agent: customerAgent, message: { id: 'customer-input', source: { kind: 'user' }, content: [{ type: 'text', text: 'customer-only input' }] } })
  }
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(removedCustomerInput, false)
  assert.equal(env.deliveries.length, deliveriesBeforeCustomerInput)
  assert.equal(env.deliveries.filter(delivery => delivery.role === 'task-report').length, 0)
  assert.equal(bot.tasks.filter(task => task.origin === 'customer').length, 2)
  assert.equal(bot.tasks.filter(task => task.status === 'completed' && task.title.startsWith('Settled ')).length, 50)
  await assert.rejects(env.rt.stopTask('a', storedCustomerTasks[0].id), { code: 'bot/not-found' })
  assert.equal(storedCustomerTasks[0].status, 'waiting_customer')
  await assert.rejects(env.rt.deliverToTask(storedCustomerTasks[0].id, { text: 'steer customer task' }), /Unknown task|cannot receive messages/)
  await assert.rejects(env.rt.taskPage('a', storedCustomerTasks[0].id), { code: 'bot/not-found' })

  const blockedStart = await env.tool('task_start').execute({ title: 'Nested', brief: 'Should not start' }, execOf(customerAgent))
  assert.match(blockedStart, /Customer conversations cannot start or control background tasks/)
  for (const name of ['task_send', 'task_stop', 'task_list', 'task_read']) {
    const result = await env.tool(name).execute({ task: ordinaryTask.id, text: 'Should not be accessible' }, execOf(customerAgent))
    assert.doesNotMatch(result, /Unrelated private work|Do not expose this/)
  }
  for (const name of ['list_bots', 'read', 'shell', 'create_bot', 'late_registered_tool']) {
    const denials = env.ctx.guards.map(guard => guard({ agent: customerAgent, name, arguments: {} })).filter(Boolean)
    assert.ok(denials.some(message => /not available in customer conversations/.test(message)), `${name} must be denied by the host guard`)
  }
  assert.equal(env.ctx.guards.map(guard => guard({ agent: customerAgent, name: 'ask_user', arguments: {} })).filter(Boolean).length, 0)
  assert.equal(ordinaryTask.status, 'running')
  assert.equal(env.deliveries.filter(delivery => delivery.role === 'task-report').length, 0)
})

test('Main Bot emergency stop cancels customer work without settling or reporting it', async (t) => {
  const customerTask = {
    id: 'customer_kf01', title: 'Customer conversation', origin: 'customer',
    customer: { connId: 'wecom', chatKey: 'customer-a' }, status: 'running', sessionId: 'customer-a', startedAt: 1,
  }
  const team = makeTeam({ bots: { a: { ...makeTeam().bots.a, tasks: [customerTask] } } })
  const env = await startEnv({ team })
  t.after(env.stop)
  const task = env.rt.botOf('a').tasks[0]
  const agent = await env.rt.resolveAgent(task.sessionId)
  agent.inbox.nextTurn.push({ id: 'queued-turn' })
  agent.inbox.nextStep.push({ id: 'queued-step' })
  let cleared = 0
  agent.inbox.clear = () => { cleared++; agent.inbox.nextStep.splice(0); agent.inbox.nextTurn.splice(0) }
  await env.rt.stopAllTasksOfBot(env.rt.botOf('a'), 'emergency stop')
  assert.equal(task.status, 'waiting_customer')
  assert.deepEqual(task.customer, { connId: 'wecom', chatKey: 'customer-a' })
  assert.equal(cleared, 1)
  assert.deepEqual(agent.inbox.nextTurn, [])
  assert.deepEqual(agent.inbox.nextStep, [])
  assert.ok(agent.cancelled.length > 0)
  assert.equal(env.deliveries.some(delivery => delivery.role === 'task-report' && delivery.taskId === task.id), false)
})

test('emergency stop cancels customer resources before batched persistence and keeps idle customer state', async (t) => {
  const idleCustomers = Array.from({ length: 24 }, (_, index) => ({
    id: `customer_idle_${index}`, title: `Customer ${index}`, origin: 'customer',
    customer: { connId: 'wecom', chatKey: `customer-${index}` }, status: 'waiting_customer',
    sessionId: `customer-idle-${index}`, startedAt: index + 1, updatedAt: index + 100,
    segments: [{ sessionId: `customer-idle-old-${index}`, endedAt: index + 1 }],
  }))
  const activeCustomer = {
    id: 'customer_active', title: 'Active customer', origin: 'customer',
    customer: { connId: 'wecom', chatKey: 'customer-active' }, status: 'waiting_approval',
    sessionId: 'customer-active', startedAt: 100, updatedAt: 200,
    segments: [{ sessionId: 'customer-active-old', endedAt: 100 }],
  }
  const team = makeTeam({ bots: { a: { ...makeTeam().bots.a, tasks: [...idleCustomers, activeCustomer] } } })
  const env = await startEnv({ team })
  t.after(env.stop)
  const bot = env.rt.botOf('a')
  const customers = bot.tasks.filter(task => task.origin === 'customer')
  const idleTasks = customers.slice(0, idleCustomers.length)
  const activeTask = customers.at(-1)
  const idleSnapshot = idleTasks.map(task => ({
    status: task.status,
    updatedAt: task.updatedAt,
    customer: { ...task.customer },
    segments: task.segments.map(segment => ({ ...segment })),
  }))

  await env.tool('task_start').execute({ title: 'Ordinary active task', brief: 'Stop this too' }, execOf(env.agentMap.get('dm-a')))
  const ordinaryTask = bot.tasks.find(task => task.title === 'Ordinary active task')
  activeTask.status = 'waiting_approval'
  activeTask.updatedAt = 200
  ordinaryTask.status = 'running'
  const approvalsCancelled = []
  const inboxesCleared = []
  const agentsCancelled = []
  const sessions = [...customers, ordinaryTask]
  const agents = new Map()
  env.rt.cancelApprovals = sessionId => approvalsCancelled.push(sessionId)
  env.rt.runningJobs = sessionId => [{ id: `job-${sessionId}` }]
  for (const task of sessions) {
    const agent = await env.rt.resolveAgent(task.sessionId)
    agents.set(task.sessionId, agent)
    agent.inbox.nextTurn.push({ id: `turn-${task.sessionId}` })
    agent.inbox.nextStep.push({ id: `step-${task.sessionId}` })
    agent.inbox.clear = () => {
      inboxesCleared.push(task.sessionId)
      agent.inbox.nextTurn.splice(0)
      agent.inbox.nextStep.splice(0)
    }
    const cancel = agent.cancel.bind(agent)
    agent.cancel = cause => {
      agentsCancelled.push(task.sessionId)
      cancel(cause)
    }
  }

  const customerResourcesCancelled = () => customers.every(task => approvalsCancelled.includes(task.sessionId)
    && env.killedJobs.some(job => job.owner === task.sessionId)
    && inboxesCleared.includes(task.sessionId)
    && agentsCancelled.includes(task.sessionId))
  let saveCalls = 0
  let firstSaveSnapshot
  const firstSaveStarted = Promise.withResolvers()
  const firstSaveGate = Promise.withResolvers()
  env.rt.save = async () => {
    saveCalls++
    if (saveCalls === 1) {
      firstSaveSnapshot = {
        customerResourcesCancelled: customerResourcesCancelled(),
        activeCustomerStatus: activeTask.status,
        idle: idleTasks.map(task => ({ status: task.status, updatedAt: task.updatedAt })),
      }
      firstSaveStarted.resolve()
      await firstSaveGate.promise
      throw new Error('disk failure')
    }
  }

  const stopping = env.rt.stopAllTasksOfBot(bot, 'emergency stop').then(
    () => ({}),
    error => ({ error }),
  )
  await firstSaveStarted.promise
  firstSaveGate.resolve()
  const result = await stopping

  assert.equal(result.error?.message, 'disk failure')
  assert.equal(saveCalls, 2)
  assert.equal(firstSaveSnapshot.customerResourcesCancelled, true)
  assert.equal(firstSaveSnapshot.activeCustomerStatus, 'waiting_customer')
  assert.deepEqual(firstSaveSnapshot.idle, idleSnapshot.map(({ status, updatedAt }) => ({ status, updatedAt })))
  assert.deepEqual(idleTasks.map(task => ({ status: task.status, updatedAt: task.updatedAt, customer: task.customer, segments: task.segments })), idleSnapshot)
  assert.equal(activeTask.status, 'waiting_customer')
  assert.deepEqual(activeTask.customer, { connId: 'wecom', chatKey: 'customer-active' })
  assert.deepEqual(activeTask.segments, [{ sessionId: 'customer-active-old', endedAt: 100 }])
  assert.equal(bot.tasks.filter(task => task.origin === 'customer').length, idleCustomers.length + 1)
  assert.equal(ordinaryTask.status, 'stopped')
  assert.ok(agents.get(ordinaryTask.sessionId).cancelled.length > 0)
  for (const task of customers) {
    assert.deepEqual(agents.get(task.sessionId).inbox.nextTurn, [])
    assert.deepEqual(agents.get(task.sessionId).inbox.nextStep, [])
  }
  assert.equal(env.deliveries.some(delivery => delivery.role === 'task-report' && customers.some(task => task.id === delivery.taskId)), false)
})

test('nested task_* tools and interactive cards (ask_user/show_view/request_secret) are blocked for tasks, and tasks stay read-only', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  const dmA = env.agentMap.get('dm-a')
  await env.tool('task_start').execute({ title: 'Worker', brief: 'Do work' }, execOf(dmA))
  const task = env.rt.botOf('a').tasks[0]
  const taskAgent = env.agentMap.get(task.sessionId)

  for (const name of ['task_start', 'task_send', 'task_stop', 'task_list', 'task_read', 'task_accept', 'task_dismiss']) {
    const args = name === 'task_accept'
      ? { task: task.id, resultNotice: 'a'.repeat(24), evidence: 'Checked the result.' }
      : name === 'task_dismiss'
        ? { task: task.id, resultNotice: 'a'.repeat(24), reason: 'No result to accept.' }
        : { title: 'Sub', brief: 'Nested', task: task.id, text: 'hi' }
    const res = await env.tool(name).execute(args, execOf(taskAgent))
    assert.match(res, /cannot manage other background tasks/i, `${name} must be refused inside a background task`)
  }
  const askRes = await env.tool('ask_user').execute({ question: 'Pick?', options: [{ label: 'A' }, { label: 'B' }] }, execOf(taskAgent))
  assert.match(askRes, /Background tasks cannot show question cards/)
  const viewRes = await env.tool('show_view').execute({ title: 'V', view: { type: 'text', text: 'hi' } }, execOf(taskAgent))
  assert.match(viewRes, /Background tasks cannot show view cards/)
  const secRes = await env.tool('request_secret').execute({ name: 'MY_API_KEY', purpose: 'call api' }, execOf(taskAgent))
  assert.match(secRes, /Background tasks cannot show secret cards/)

  // Session switching is removed, so tasks can never swap bot.sessionId.
  assert.equal(env.rt.switchPart, undefined)
  const openRes = await env.callApi('bot-open-part', { botId: 'a', sessionId: task.sessionId })
  assert.equal(openRes.ok, false)
  assert.equal(env.rt.botOf('a').sessionId, 'dm-a', 'bot.sessionId must remain unchanged')
  assert.equal(env.rt.botOf('a').tasks[0].id, task.id, 'task metadata must remain intact')

  // Read-only task paging endpoint works without swapping foreground.
  const pageRes = await env.callApi('bot-task-read', { botId: 'a', taskId: task.id })
  assert.equal(pageRes.ok, true)
  assert.equal(pageRes.value.sessionId, task.sessionId)
})

test('long task output persists to report file, is readable via task_read, and cleans up on deleteBot', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  const dmB = env.agentMap.get('dm-b')
  await env.tool('task_start').execute({ title: 'Big report', brief: 'Generate long analysis' }, execOf(dmB))
  const task = env.rt.botOf('b').tasks[0]
  const big = 'LINE-'.repeat(1200) // 6000 chars > REPORT_MAX

  await env.emit(task.sessionId, 'turn/start', { turn: 1 })
  await env.emit(task.sessionId, 'assistant/message', { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: big }] } })
  await env.emit(task.sessionId, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await waitFor(() => env.deliveries.some(d => d.role === 'task-report'))

  const reportDelivery = env.deliveries.find(d => d.role === 'task-report')
  assert.match(reportDelivery.text, /Call task_read\(task: "k_/)
  assert.ok(task.reportFile)
  const reportPath = join(env.home, 'task-reports', task.reportFile)
  assert.equal(existsSync(reportPath), true)

  const readBack = await env.tool('task_read').execute({ task: task.id }, execOf(dmB))
  assert.ok(readBack.includes(big), 'task_read must return the complete untruncated report')

  await env.rt.deleteBot('b')
  assert.equal(existsSync(reportPath), false, 'deleteBot must clean up task report files')
})

test('handoff tree holds parent work until background task settles and wakes foreground with parent work', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  // Helper (b) receives a request W1 from Chief (a).
  env.rt.openWork('w-parent', { from: 'a', to: 'b' })
  env.rt.live.set('dm-b', {
    turn: 1,
    info: { role: 'request', exchangeId: 'w-parent', senderSessionId: 'a' },
  })
  const dmB = env.agentMap.get('dm-b')
  await env.tool('task_start').execute({ title: 'Deep review', brief: 'Review PR thoroughly' }, execOf(dmB))

  // While task runs, parent work waits for it (turns.js will not prematurely answer Chief).
  assert.equal(env.rt.waitsWork('w-parent'), true)

  const task = env.rt.botOf('b').tasks[0]
  await env.emit(task.sessionId, 'turn/start', { turn: 1 })
  await env.emit(task.sessionId, 'assistant/message', { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'PR is solid.' }] } })
  await env.emit(task.sessionId, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await waitFor(() => env.deliveries.some(d => d.role === 'task-report'))

  const report = env.deliveries.find(d => d.role === 'task-report')
  assert.equal(report.note, `"Deep review" (${task.id}) finished`)
  assert.equal(report.text, 'PR is solid.')
  assert.equal(report.work, 'w-parent', 'task report must carry parentWork to wake the Bot on the original handoff')
  assert.equal(report.replyTo, task.workId, 'task report must carry replyTo=task.workId so turns.js calls takenWork')
  assert.equal(env.rt.state.works['w-parent'].results.length, 1)
  assert.match(env.rt.state.works['w-parent'].results[0].text, /PR is solid\./)

  // When the foreground turn reads the task-report message, takenWork clears the wait on w-parent.
  await env.emit('dm-b', 'user/message', {
    content: [{ type: 'text', text: report.text }],
    source: { kind: SOURCE_KIND, role: 'task-report', work: report.work, replyTo: report.replyTo, taskId: task.id },
  })
  assert.equal(env.rt.waitsWork('w-parent'), false, 'reading task-report must unblock parent handoff work')
})

test('a max-tokens task remains readable and wakes its parent with one incomplete report', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  env.rt.openWork('w-cutoff', { from: 'a', to: 'b' })
  env.rt.live.set('dm-b', { turn: 1, info: { role: 'request', exchangeId: 'w-cutoff', senderSessionId: 'a' } })
  const dmB = env.agentMap.get('dm-b')
  await env.tool('task_start').execute({ title: 'Return a draft', brief: 'Write the full draft' }, execOf(dmB))
  const task = env.rt.botOf('b').tasks[0]
  await env.emit(task.sessionId, 'turn/start', { turn: 1 })
  await env.emit(task.sessionId, 'assistant/message', { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'Unfinished opening' }] } })
  await env.emit(task.sessionId, 'turn/end', { turn: 1, reason: { kind: 'max-tokens' } })
  const reports = () => env.deliveries.filter(d => d.role === 'task-report' && d.taskId === task.id)
  await waitFor(() => reports().length > 0)

  assert.equal(task.status, 'completed')
  assert.equal(reports().length, 1)
  const [report] = reports()
  assert.equal(report.note, `"Return a draft" (${task.id}) — Run ended — result unverified`)
  assert.equal(report.sessionId, 'dm-b')
  assert.equal(report.work, 'w-cutoff')
  assert.equal(report.replyTo, task.workId)
  assert.match(report.text, /cut off at the model's output limit; the answer is not complete/)
  assert.ok(report.text.includes(`Call task_read(task: "${task.id}") to review the recorded output.`))
  assert.ok(!`${report.note}\n${report.text}`.includes(task.brief))
  assert.equal(env.rt.approvalsView().length, 0)
  const result = await env.tool('task_read').execute({ task: task.id }, execOf(dmB))
  assert.match(JSON.stringify(result), /Unfinished opening/)

  await env.emit('dm-b', 'user/message', {
    content: [{ type: 'text', text: report.text }],
    source: { kind: SOURCE_KIND, role: 'task-report', work: report.work, replyTo: report.replyTo, taskId: task.id },
  })
  assert.equal(env.rt.waitsWork('w-cutoff'), false)
  assert.match(report.text, /use task_accept with the result notice/)
  await env.emit(task.sessionId, 'turn/end', { turn: 1, reason: { kind: 'max-tokens' } })
  assert.equal(reports().length, 1)
  assert.equal(task.needsFollowUp, true)
})

const followUpRoom = { id: 'r1', name: 'DevGroup', named: true, members: ['a', 'b'], admin: 'a', sessionId: 'room-1', sessions: { a: 'g-a', b: 'g-b' }, log: [], seen: {}, seq: 0, createdAt: 1 }

const savedTeam = env => JSON.parse(readFileSync(join(env.home, 'state.json'), 'utf8'))

async function endDraft(env, task, text, kind) {
  await env.emit(task.sessionId, 'turn/start', { turn: 1 })
  await env.emit(task.sessionId, 'assistant/message', { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text }] } })
  await env.emit(task.sessionId, 'turn/end', { turn: 1, reason: { kind } })
  await waitFor(() => env.deliveries.some(d => d.role === 'task-report' && d.taskId === task.id))
}

test('only the current owner chat can accept the exact cutoff result; receipt survives restart', async (t) => {
  const env = await startEnv({ team: makeTeam({ rooms: { r1: followUpRoom } }) })
  t.after(env.stop)
  const title = 'Return a draft'
  const brief = 'PRIVATE-BRIEF: Write a notice with date, venue, and contact.'
  const complete = '# Library reopening\n\nThe library reopens Tuesday, 8 December, at 12 Oak Street. Questions: the front desk.'
  await env.tool('task_start').execute({ title, brief }, execOf(env.agentMap.get('dm-b')))
  const task = env.rt.botOf('b').tasks[0]
  await endDraft(env, task, `${complete}\n\nOptional alternate headline:`, 'max-tokens')
  assert.ok(env.deliveries.find(d => d.role === 'task-report' && d.taskId === task.id).text.includes(complete))
  assert.equal(task.status, 'completed')
  assert.equal(task.needsFollowUp, true)
  assert.match(await env.tool('task_list').execute({}, execOf(env.agentMap.get('dm-b'))), /completed · Needs follow-up/)

  const reload = await startEnv({ team: savedTeam(env) })
  t.after(reload.stop)
  const bot = reload.rt.botOf('b')
  const [pending] = bot.tasks
  assert.equal(pending.needsFollowUp, true)
  assert.equal(pending.endedAt, task.endedAt)
  assert.equal(reload.rt.taskViewOf(bot)[0].needsFollowUp, true)
  assert.equal(reload.rt.taskViewOf(bot)[0].brief, undefined)
  const owner = execOf(reload.agentMap.get('dm-b'))
  await reload.tool('task_start').execute({ title: 'Suggest alternate headline', brief: 'Give one optional alternate headline for the notice.' }, owner)
  const continuation = bot.tasks.at(-1)
  await endDraft(reload, continuation, 'The library is reopening', 'completed')
  assert.equal(pending.needsFollowUp, true, 'a newer run does not implicitly accept this result')
  const tool = reload.tool('task_accept')
  const args = { task: pending.id, resultNotice: pending.resultNotice, evidence: 'Checked the original recorded notice against the brief: it includes Tuesday, 8 December, 12 Oak Street, and the front desk contact. Only the optional alternate headline was cut off.' }
  const before = savedTeam(reload)
  assert.equal(before.bots.b.tasks[0].ownerAcceptance, undefined)
  for (const id of ['dm-a', 'g-b', 'unknown-session', pending.sessionId]) {
    assert.match(await tool.execute(args, execOf({ id })), /No matching reviewable result/)
  }
  assert.match(await tool.execute({ ...args, resultNotice: continuation.resultNotice }, owner), /No matching reviewable result/)
  assert.match(await tool.execute({ ...args, task: pending.title }, owner), /No matching reviewable result/)
  assert.match(await tool.execute({ ...args, evidence: '  ' }, owner), /Provide verification evidence/)
  assert.deepEqual(savedTeam(reload), before)
  assert.match(await tool.execute(args, owner), /Accepted the exact result/)
  const after = savedTeam(reload)
  const receipt = after.bots.b.tasks[0].ownerAcceptance
  assert.deepEqual(receipt, { resultNotice: pending.resultNotice, evidence: args.evidence, acceptedAt: receipt.acceptedAt })
  assert.equal(after.bots.b.tasks[0].needsFollowUp, undefined)
  assert.equal(after.bots.b.tasks[0].resultUnread, before.bots.b.tasks[0].resultUnread)
  assert.equal(after.bots.b.tasks[0].status, 'completed')
  assert.equal(after.bots.b.tasks[0].endedAt, before.bots.b.tasks[0].endedAt)
  assert.equal(reload.approvalRequests.length, 0)
  assert.deepEqual(after.works, before.works)
  assert.deepEqual(after.questions, before.questions)
  assert.equal(reload.rt.taskViewOf(bot)[0].needsFollowUp, undefined)

  const restart = await startEnv({ team: after })
  t.after(restart.stop)
  assert.match(await restart.tool('task_accept').execute({ ...args, evidence: 'A later retry cannot overwrite the first receipt.' },
    execOf(restart.agentMap.get('dm-b'))), /Accepted the exact result/)
  assert.deepEqual(savedTeam(restart).bots.b.tasks[0].ownerAcceptance, receipt)
})

test('a normal turn with only a progress reply does not have a reviewable follow-up', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  const owner = execOf(env.agentMap.get('dm-b'))
  await env.tool('task_start').execute({ title: 'Write a notice', brief: 'Return the finished notice with date, venue, and contact.' }, owner)
  const task = env.rt.botOf('b').tasks[0]
  await endDraft(env, task, 'I started drafting the notice and will finish it later.', 'completed')
  const report = env.deliveries.find(d => d.role === 'task-report' && d.taskId === task.id)
  assert.match(report.note, /finished$/)
  assert.equal(task.status, 'completed')
  assert.equal(task.needsFollowUp, undefined)
  assert.match(await env.tool('task_accept').execute({ task: task.id, resultNotice: task.resultNotice, evidence: 'Read the progress reply.' }, owner), /No matching reviewable result/)
  assert.equal(savedTeam(env).bots.b.tasks[0].ownerAcceptance, undefined)
})

test('an opted-in normal run reports progress once and stays open for owner review', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  env.rt.openWork('w-review', { from: 'a', to: 'b' })
  env.rt.live.set('dm-b', { turn: 1, info: { role: 'request', exchangeId: 'w-review', senderSessionId: 'a' } })
  const owner = execOf(env.agentMap.get('dm-b'))
  await env.tool('task_start').execute({ title: 'Return a draft', brief: 'Return the full draft.', review_result: true }, owner)
  const [task] = env.rt.botOf('b').tasks
  const progress = 'I started the draft and will finish it later.'
  await endDraft(env, task, progress, 'completed')
  assert.equal(task.status, 'completed')
  assert.equal(task.needsFollowUp, true, 'ending the run must not close the requested review')
  const reports = () => env.deliveries.filter(d => d.role === 'task-report' && d.taskId === task.id)
  const [report] = reports()
  assert.match(report.note, /Run ended — result unverified$/)
  assert.ok(report.text.includes(progress))
  assert.match(report.text, /Owner review was requested at launch\./)
  assert.match(report.text, /checking this exact result against the requested deliverable/)
  assert.equal(report.work, 'w-review')
  assert.equal(report.replyTo, task.workId)
  await env.emit('dm-b', 'user/message', {
    content: [{ type: 'text', text: report.text }],
    source: { kind: SOURCE_KIND, role: 'task-report', work: report.work, replyTo: report.replyTo, taskId: task.id },
  })
  assert.equal(env.rt.waitsWork('w-review'), false)
  await env.emit(task.sessionId, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal(reports().length, 1)
  assert.match(await env.tool('task_list').execute({}, owner), /completed · Needs follow-up/)
  assert.equal(savedTeam(env).bots.b.tasks[0].needsFollowUp, true)
  assert.equal(task.ownerAcceptance, undefined)
  assert.equal(env.approvalRequests.length, 0)
})

test('an opted-in draft requires its own exact owner receipt after reload', async (t) => {
  const env = await startEnv({ team: makeTeam({ rooms: { r1: followUpRoom } }) })
  t.after(env.stop)
  const owner = execOf(env.agentMap.get('dm-b'))
  const title = 'Return a draft'
  const brief = 'Write a library reopening notice with date, venue, and contact.'
  const complete = '# Library reopening\n\nThe library reopens Tuesday, 8 December, at 12 Oak Street. Questions: the front desk.'
  await env.tool('task_start').execute({ title, brief, review_result: true }, owner)
  const [progress] = env.rt.botOf('b').tasks
  await endDraft(env, progress, 'I have only started the draft.', 'completed')
  await env.tool('task_start').execute({ title, brief, review_result: true }, owner)
  const draft = env.rt.botOf('b').tasks.at(-1)
  assert.equal(savedTeam(env).bots.b.tasks[1].reviewResult, true)
  await endDraft(env, draft, complete, 'completed')
  env.ctx.sessionController.page = async ({ address }) => ({
    records: (env.agentMap.get(address.sessionId)?.session.snapshotEvents() ?? []).map(event => ({ event })), hasMore: false,
  })
  const page = await env.callApi('bot-task-read', { botId: 'b', taskId: draft.id })
  assert.equal(page.value.resultNotice, draft.resultNotice)
  assert.equal(page.value.items[page.value.resultIndex]?.text, complete)
  assert.equal((await env.callApi('bot-task-opened', { botId: 'b', taskId: draft.id, roomId: null, resultNotice: draft.resultNotice })).ok, true)
  assert.equal(draft.resultUnread, false)
  assert.equal(draft.needsFollowUp, true)
  assert.equal(draft.ownerAcceptance, undefined)

  const reload = await startEnv({ team: savedTeam(env) })
  t.after(reload.stop)
  const [pendingProgress, pendingDraft] = reload.rt.botOf('b').tasks
  assert.equal(pendingDraft.needsFollowUp, true)
  assert.equal(pendingDraft.endedAt, draft.endedAt)
  assert.equal(pendingDraft.resultUnread, false)
  const args = {
    task: pendingDraft.id, resultNotice: page.value.resultNotice,
    evidence: 'Checked the complete notice: it specifies Tuesday, 8 December, 12 Oak Street, and the front desk contact.',
  }
  const accept = reload.tool('task_accept')
  const currentOwner = execOf(reload.agentMap.get('dm-b'))
  for (const id of ['dm-a', 'g-b', draft.sessionId, 'unknown-session']) {
    assert.match(await accept.execute(args, execOf({ id })), /No matching reviewable result/)
  }
  assert.match(await accept.execute({ ...args, resultNotice: pendingProgress.resultNotice }, currentOwner), /No matching reviewable result/)
  assert.match(await accept.execute({ ...args, task: pendingProgress.id }, currentOwner), /No matching reviewable result/)
  assert.equal(savedTeam(reload).bots.b.tasks[1].ownerAcceptance, undefined)
  assert.match(await accept.execute(args, currentOwner), /Accepted the exact result/)
  const [retained, accepted] = savedTeam(reload).bots.b.tasks
  assert.equal(accepted.needsFollowUp, undefined)
  assert.equal(accepted.resultUnread, false)
  assert.ok(Number.isInteger(accepted.ownerAcceptance.acceptedAt))
  assert.deepEqual(accepted.ownerAcceptance, { resultNotice: draft.resultNotice, evidence: args.evidence, acceptedAt: accepted.ownerAcceptance.acceptedAt })
  assert.equal(retained.needsFollowUp, true, 'the later draft does not close the first run')
  assert.equal(retained.ownerAcceptance, undefined)
  const restart = await startEnv({ team: savedTeam(reload) })
  t.after(restart.stop)
  assert.deepEqual(restart.rt.botOf('b').tasks[1].ownerAcceptance, accepted.ownerAcceptance)
})

test('an opted-in normal run without a reply cannot be accepted', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  const owner = execOf(env.agentMap.get('dm-b'))
  await env.tool('task_start').execute({ title: 'Return a draft', brief: 'Return the full draft.', review_result: true }, owner)
  const [task] = env.rt.botOf('b').tasks
  await endDraft(env, task, '   ', 'completed')
  const report = env.deliveries.find(d => d.role === 'task-report' && d.taskId === task.id)
  assert.match(report.text, /No result was recorded to accept/)
  assert.match(report.text, /task_dismiss/)
  assert.doesNotMatch(report.text, /use task_accept/)
  assert.equal(task.needsFollowUp, true)
  assert.equal(task.resultNoReply, true)
  const listed = await env.tool('task_list').execute({}, owner)
  assert.match(listed, /close with task_dismiss/)
  assert.match(listed, new RegExp(`result notice ${task.resultNotice}`))
  assert.match(await env.tool('task_accept').execute({ task: task.id, resultNotice: task.resultNotice, evidence: 'Checked the run.' }, owner), /No matching reviewable result/)
  assert.equal(savedTeam(env).bots.b.tasks[0].needsFollowUp, true)
})

test('dismiss closes an empty follow-up without accepting it, and a real result cannot be dismissed', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  const owner = execOf(env.agentMap.get('dm-b'))
  const other = execOf(env.agentMap.get('dm-a'))
  await env.tool('task_start').execute({ title: 'Return a draft', brief: 'Return the full draft.', review_result: true }, owner)
  const [empty] = env.rt.botOf('b').tasks
  await endDraft(env, empty, '   ', 'completed')
  const reason = 'The run ended before it wrote the draft, so there is nothing to accept.'
  assert.match(await env.tool('task_dismiss').execute({ task: empty.id, resultNotice: empty.resultNotice, reason: '   ' }, owner), /1–300 characters/)
  assert.match(await env.tool('task_dismiss').execute({ task: empty.id, resultNotice: empty.resultNotice, reason }, other), /No matching empty follow-up/)
  assert.equal(savedTeam(env).bots.b.tasks[0].needsFollowUp, true)
  assert.match(await env.tool('task_dismiss').execute({ task: empty.id, resultNotice: empty.resultNotice, reason }, owner), /was not accepted/)
  const closed = savedTeam(env).bots.b.tasks[0]
  assert.equal(closed.needsFollowUp, undefined)
  assert.equal(closed.ownerAcceptance, undefined)
  assert.equal(closed.resultUnread, false)
  assert.equal(closed.resultNoReply, true)
  assert.equal(closed.followUpDisposition.kind, 'dismissed')
  assert.equal(closed.followUpDisposition.reason, reason)
  assert.equal(closed.followUpDisposition.resultNotice, empty.resultNotice)
  assert.ok(Number.isInteger(closed.followUpDisposition.dismissedAt))
  assert.match(await env.tool('task_accept').execute({ task: empty.id, resultNotice: empty.resultNotice, evidence: 'Checked the run.' }, owner), /No matching reviewable result/)
  assert.match(await env.tool('task_dismiss').execute({ task: empty.id, resultNotice: empty.resultNotice, reason: 'A later reason must not replace the first.' }, owner), /was not accepted/)
  assert.equal(savedTeam(env).bots.b.tasks[0].followUpDisposition.reason, reason)
  const reloaded = await startEnv({ team: savedTeam(env) })
  t.after(reloaded.stop)
  assert.deepEqual(reloaded.rt.botOf('b').tasks[0].followUpDisposition, closed.followUpDisposition)
  assert.equal(reloaded.rt.taskViewOf(reloaded.rt.botOf('b'))[0].needsFollowUp, undefined)
  assert.equal(reloaded.rt.taskViewOf(reloaded.rt.botOf('b'))[0].resultNoReply, true)

  await env.tool('task_start').execute({ title: 'Keep the draft', brief: 'Return the full draft.', review_result: true }, owner)
  const written = env.rt.botOf('b').tasks.at(-1)
  await endDraft(env, written, 'The library reopens on Tuesday.', 'completed')
  assert.equal(written.needsFollowUp, true)
  assert.match(await env.tool('task_dismiss').execute({ task: written.id, resultNotice: written.resultNotice, reason }, owner), /No matching empty follow-up/)
  assert.equal(savedTeam(env).bots.b.tasks.find(task => task.id === written.id).needsFollowUp, true)
  assert.equal(savedTeam(env).bots.b.tasks.find(task => task.id === written.id).ownerAcceptance, undefined)
  assert.equal(savedTeam(env).bots.b.tasks.find(task => task.id === written.id).followUpDisposition, undefined)
})

test('the task list can dismiss an empty follow-up, and that item can then be pruned', async (t) => {
  const notice = 'ab'.repeat(12)
  const settled = n => ({ id: `legacy-${n}`, sessionId: `old-${n}`, title: 'Old draft', status: 'completed', startedAt: n, endedAt: n })
  const stuck = {
    id: 'k_stuck', sessionId: 'old-stuck', title: 'Empty draft', status: 'completed', startedAt: 0, endedAt: 0,
    needsFollowUp: true, resultNoReply: true, resultNotice: notice, resultUnread: true,
  }
  const team = makeTeam()
  team.bots.b.tasks = [stuck, ...Array.from({ length: 50 }, (_, i) => settled(i + 1))]
  const env = await startEnv({ team })
  t.after(env.stop)
  const opened = await env.callApi('bot-task-opened', { botId: 'b', taskId: stuck.id, resultNotice: notice })
  assert.equal(opened.ok, true)
  assert.equal(env.rt.botOf('b').tasks[0].needsFollowUp, true)
  const missing = await env.callApi('bot-task-dismiss', { botId: 'b', taskId: stuck.id, resultNotice: notice, reason: '   ' })
  assert.equal(missing.ok, false)
  const dismissed = await env.callApi('bot-task-dismiss', {
    botId: 'b', taskId: stuck.id, resultNotice: notice, reason: 'Closed from the task list with no result to accept.',
  })
  assert.equal(dismissed.ok, true)
  const saved = savedTeam(env).bots.b.tasks
  assert.equal(saved.some(task => task.id === stuck.id), false)
  assert.equal(saved.some(task => task.ownerAcceptance !== undefined), false)
  assert.equal(saved.some(task => task.needsFollowUp === true), false)
  const refused = await env.callApi('bot-task-dismiss', {
    botId: 'b', taskId: 'legacy-1', resultNotice: notice, reason: 'This one has no empty follow-up.',
  })
  assert.equal(refused.ok, false)
})

test('a group task ignores the owner review opt-in and reports normally', async (t) => {
  const env = await startEnv({ team: makeTeam({ rooms: { r1: followUpRoom } }) })
  t.after(env.stop)
  const member = execOf(await env.rt.resolveAgent('g-b'))
  await env.tool('task_start').execute({ title: 'Group draft', brief: 'Write the group draft.', review_result: true }, member)
  const [task] = env.rt.botOf('b').tasks
  await endDraft(env, task, 'I have only started the group draft.', 'completed')
  const report = env.deliveries.find(d => d.role === 'task-report' && d.taskId === task.id)
  assert.equal(report.sessionId, 'g-b')
  assert.equal(report.note, `"Group draft" (${task.id}) finished`)
  assert.equal(report.text, 'I have only started the group draft.')
  const [saved] = savedTeam(env).bots.b.tasks
  assert.equal(saved.reviewResult, undefined)
  assert.equal(saved.needsFollowUp, undefined)
  assert.match(await env.tool('task_accept').execute({ task: task.id, resultNotice: task.resultNotice, evidence: 'Checked the group reply.' }, member), /No matching reviewable result/)
})

test('settled retention keeps pending follow-ups and accepted receipts', async (t) => {
  const settled = n => ({ id: `legacy-${n}`, sessionId: `old-${n}`, title: 'Old draft', status: 'completed', startedAt: n, endedAt: n })
  const pending = { ...settled(1), needsFollowUp: true, resultNotice: 'a'.repeat(24) }
  const team = makeTeam()
  team.bots.b.tasks = [pending, ...Array.from({ length: 50 }, (_, i) => settled(i + 2))]
  const env = await startEnv({ team })
  t.after(env.stop)
  const owner = execOf(env.agentMap.get('dm-b'))
  const bot = env.rt.botOf('b')
  const settleAnother = async () => {
    await env.tool('task_start').execute({ title: 'New draft', brief: 'Return a draft' }, owner)
    await endDraft(env, bot.tasks.at(-1), '# Library reopening\n\nThe library reopens on Tuesday.', 'completed')
  }
  await settleAnother()
  assert.equal(bot.tasks.length, 52)
  assert.equal(bot.tasks[0].id, pending.id)
  assert.equal(bot.tasks[1].id, 'legacy-2')
  assert.equal(savedTeam(env).bots.b.tasks[0].needsFollowUp, true)
  const args = { task: pending.id, resultNotice: pending.resultNotice, evidence: 'Checked the exact draft.' }
  assert.match(await env.tool('task_accept').execute(args, owner), /Accepted the exact result/)
  await settleAnother()
  assert.equal(bot.tasks.length, 53)
  assert.equal(bot.tasks.filter(task => task.resultUnread === true).length, 2)
  const retained = savedTeam(env).bots.b.tasks.find(task => task.id === pending.id)
  assert.equal(retained.needsFollowUp, undefined)
  assert.equal(retained.ownerAcceptance.resultNotice, pending.resultNotice)
  assert.match(await env.tool('task_accept').execute(args, owner), /Accepted the exact result/)
})

test('a group task cutoff keeps the existing group report', async (t) => {
  const team = makeTeam({ rooms: {
    r1: { id: 'r1', name: 'DevGroup', named: true, members: ['a', 'b'], admin: 'a', sessionId: 'room-1', sessions: { a: 'g-a', b: 'g-b' }, log: [], seen: {}, seq: 0, createdAt: 1 },
  } })
  const env = await startEnv({ team })
  t.after(env.stop)
  const member = await env.rt.resolveAgent('g-b')
  await env.tool('task_start').execute({ title: 'Group draft', brief: 'Write the group draft' }, execOf(member))
  const task = env.rt.botOf('b').tasks[0]
  await env.emit(task.sessionId, 'turn/start', { turn: 1 })
  await env.emit(task.sessionId, 'assistant/message', { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'Unfinished group draft' }] } })
  await env.emit(task.sessionId, 'turn/end', { turn: 1, reason: { kind: 'max-tokens' } })
  await waitFor(() => env.deliveries.some(d => d.role === 'task-report' && d.taskId === task.id))

  const report = env.deliveries.find(d => d.role === 'task-report' && d.taskId === task.id)
  assert.equal(report.note, `"Group draft" (${task.id}) finished`)
  assert.equal(report.roomId, 'r1')
  assert.equal(report.sessionId, 'g-b')
  assert.match(report.text, /cut off at the model's output limit; the answer is not complete/)
  assert.doesNotMatch(report.text, /Call task_read/)
  assert.equal(task.needsFollowUp, undefined)
  const args = { task: task.id, resultNotice: task.resultNotice, evidence: 'Checked the group draft.' }
  for (const id of ['g-b', 'dm-b']) {
    assert.match(await env.tool('task_accept').execute(args, execOf({ id })), /No matching reviewable result/)
  }
})

test('stopping a parent-linked task wakes foreground with replyTo so parent handoff never deadlocks', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  env.rt.openWork('w-stop-parent', { from: 'a', to: 'b' })
  env.rt.live.set('dm-b', {
    turn: 1,
    texts: [],
    info: { role: 'request', exchangeId: 'w-stop-parent', senderSessionId: 'a' },
  })
  const dmB = env.agentMap.get('dm-b')
  await env.tool('task_start').execute({ title: 'Will be stopped', brief: 'Long work' }, execOf(dmB))
  const task = env.rt.botOf('b').tasks[0]
  assert.equal(env.rt.waitsWork('w-stop-parent'), true)

  const res = await env.callApi('bot-stop-task', { botId: 'b', taskId: task.id })
  assert.equal(res.ok, true)
  assert.equal(task.status, 'stopped')
  const report = env.deliveries.find(d => d.role === 'task-report' && d.taskId === task.id)
  assert.ok(report !== undefined, 'stopping a parent-linked task must still wake foreground')
  assert.equal(report.work, 'w-stop-parent')
  assert.equal(report.replyTo, task.workId)
})

test('background task approval bubbles directly as answerable with taskId/taskTitle and updates task status', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  const dmA = env.agentMap.get('dm-a')
  await env.tool('task_start').execute({ title: 'Deploy check', brief: 'Check deploy script' }, execOf(dmA))
  const task = env.rt.botOf('a').tasks[0]
  const taskAgent = env.agentMap.get(task.sessionId)

  let nextCalled = false
  const listeners = env.ctx.listeners.get('approval/request') ?? []
  const pendingApproval = listeners[0]({
    agent: taskAgent,
    toolName: 'bash',
    reason: 'Needs full access',
    callId: 'call-appr',
    signal: AbortSignal.timeout(5000),
  }, () => { nextCalled = true; return 'rejected' })

  assert.equal(nextCalled, false, 'background task approval must be owned by DS Bot, not raced against unseen DSH card')
  const view = env.rt.approvalsView()
  assert.equal(view.length, 1)
  assert.equal(view[0].taskId, task.id)
  assert.equal(view[0].taskTitle, 'Deploy check')
  assert.equal(view[0].answerable, true)
  assert.equal(task.status, 'waiting_approval')
  assert.equal(env.rt.activityView().a, undefined, 'background task approval must not overwrite idle foreground mascot')

  // A foreground DM turn keeps its own activity while the background task approval waits.
  await env.emit('dm-a', 'turn/start', { turn: 1 })
  await env.emit('dm-a', 'tool/call', { callId: 'dm-1', name: 'bash', arguments: '{}' })
  assert.equal(env.rt.activityView().a, 'working', 'background task approval must not clobber running foreground DM activity')
  await env.emit('dm-a', 'tool/result', { callId: 'dm-1' })
  await env.emit('dm-a', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  env.rt.answerApproval(view[0].id, 'allow')
  assert.equal(await pendingApproval, 'allowed-once')
  assert.equal(task.status, 'running')
  assert.equal(env.rt.approvalsView().length, 0)
})

test('background task preserves IM origin in state and delivers taskId without one-shot token', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  env.rt.captureImOrigin = (sid) => (sid === 'dm-a' ? { connId: 'feishu-1', chatKey: 'chat-9', senderId: 'u1', binding: 'bot:a' } : undefined)

  const dmA = env.agentMap.get('dm-a')
  await env.tool('task_start').execute({ title: 'IM report', brief: 'Fetch metrics' }, execOf(dmA))
  const task = env.rt.botOf('a').tasks[0]
  assert.deepEqual(task.imOrigin, { connId: 'feishu-1', chatKey: 'chat-9', senderId: 'u1', binding: 'bot:a' })

  // Foreground finishes its initial reply ("Started background task..."), clearing live origins.
  await env.emit('dm-a', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  // Task completes later and delivers task-report with taskId so im/index.js resolves persisted task.imOrigin even across deferred redelivery or restart.
  await env.emit(task.sessionId, 'turn/start', { turn: 1 })
  await env.emit(task.sessionId, 'assistant/message', { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'Metrics: 99.9%.' }] } })
  await env.emit(task.sessionId, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await waitFor(() => env.deliveries.some(d => d.role === 'task-report'))

  const report = env.deliveries.find(d => d.role === 'task-report')
  assert.equal(report.taskId, task.id)
  assert.equal(report.imOrigin, undefined)
  assert.deepEqual(env.rt.taskById(task.id).task.imOrigin, { connId: 'feishu-1', chatKey: 'chat-9', senderId: 'u1', binding: 'bot:a' })
})

test('reconcileTasksAfterRestart marks orphaned idle tasks interrupted while preserving inflight, inbox-queued, switching, and waiting_work tasks', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  const dmA = env.agentMap.get('dm-a')
  await env.tool('task_start').execute({ title: 'Orphaned shell wait', brief: 'Wait for shell' }, execOf(dmA))
  await env.tool('task_start').execute({ title: 'Inflight turn', brief: 'Still running' }, execOf(dmA))
  await env.tool('task_start').execute({ title: 'Queued inbox', brief: 'Waiting in inbox' }, execOf(dmA))
  await env.tool('task_start').execute({ title: 'Switching part', brief: 'Mid rollover' }, execOf(dmA))
  await env.tool('task_start').execute({ title: 'Waiting peer', brief: 'Asked Helper' }, execOf(dmA))
  const [tOrphan, tInflight, tQueued, tSwitching, tWaiting] = env.rt.botOf('a').tasks
  // Simulate that tOrphan and tWaiting already consumed their initial queued delivery
  // (e.g. finished turn 1 waiting on a shell job / peer work before restart).
  for (const t of [tOrphan, tWaiting]) {
    const firstMsg = env.agentMap.get(t.sessionId).followups[0]
    await env.emit(t.sessionId, 'user/message', { source: firstMsg.source, content: firstMsg.content })
  }
  env.agentMap.get(tQueued.sessionId).inbox.nextTurn.push({ id: 'm1', source: { kind: SOURCE_KIND } })
  env.rt.state.switching[tSwitching.sessionId] = { botId: 'a' }
  env.rt.openWork('w-peer', { from: 'a', to: 'b', fromPart: tWaiting.sessionId })

  await env.rt.reconcileTasksAfterRestart(new Set([tInflight.sessionId]))
  assert.equal(tOrphan.status, 'interrupted')
  assert.equal(tInflight.status, 'running')
  assert.equal(tQueued.status, 'running')
  assert.equal(tSwitching.status, 'running')
  assert.equal(tWaiting.status, 'waiting_work')
  const interruptReport = env.deliveries.find(d => d.role === 'task-report' && d.taskId === tOrphan.id)
  assert.ok(interruptReport !== undefined)
  assert.match(interruptReport.text, /restarted/)

  // reconcileEndedTask settles a task whose turn ended during plugin reload using durable log.
  const inflightAgent = env.agentMap.get(tInflight.sessionId)
  const firstMsg = inflightAgent.followups[0]
  await env.emit(tInflight.sessionId, 'user/message', { source: firstMsg.source, content: firstMsg.content })
  inflightAgent.session.events.push(
    { type: 'turn/start', seq: 10, data: { turn: 1 } },
    { type: 'assistant/message', seq: 11, data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Reload finished work.' }] } } },
  )
  const settled = await env.rt.reconcileEndedTask(tInflight.sessionId, { type: 'turn/end', reason: { kind: 'completed' } })
  assert.equal(settled, true)
  assert.equal(tInflight.status, 'completed')
  assert.ok(env.deliveries.some(d => d.role === 'task-report' && d.taskId === tInflight.id && d.text.includes('Reload finished work.')))
})

test('deliverToTask follows stable taskId across context part switches and stopTask kills jobs cleanly', async (t) => {
  let activeJobs = []
  const env = await startEnv({ jobsList: (sid) => activeJobs.filter(j => j.owner === sid) })
  t.after(env.stop)
  const dmA = env.agentMap.get('dm-a')
  await env.tool('task_start').execute({ title: 'Follow me', brief: 'Watch PR' }, execOf(dmA))
  const bot = env.rt.botOf('a')
  const task = bot.tasks[0]
  const oldSid = task.sessionId

  // Task rolls over to a fresh part; taskId stays the same while sessionId changes.
  pushThreadPart(bot, oldSid, 'rolled-2', { sessionId: oldSid, endedAt: Date.now() })
  await env.rt.save()

  const routed = await env.rt.deliverToTask(task.id, { text: 'CI failed on lint', role: 'task-followup', steer: true })
  assert.equal(routed.sessionId, 'rolled-2', 'deliverToTask must route to the latest sessionId of stable taskId')
  assert.equal(env.deliveries.at(-1).sessionId, 'rolled-2')

  // Stopping via API kills running shell jobs and prevents subsequent turn/end from reporting done.
  activeJobs = [{ id: 'j-stop', owner: 'rolled-2', status: 'running' }]
  const stopRes = await env.callApi('bot-stop-task', { botId: 'a', taskId: task.id })
  assert.equal(stopRes.ok, true)
  assert.equal(task.status, 'stopped')
  assert.equal(env.killedJobs.length, 1)
  assert.equal(env.killedJobs[0].jobId, 'j-stop')

  await env.emit('rolled-2', 'turn/end', { turn: 1, reason: { kind: 'aborted' } })
  await new Promise(r => setTimeout(r, 10))
  assert.equal(env.deliveries.filter(d => d.role === 'task-report').length, 0)
})

test('background tasks do not pollute activityView/workView or send intermediate mobile notifications', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  const notices = []
  env.rt.publishFeed = (kind, data) => { if (kind === 'notice') notices.push(data) }
  const dmA = env.agentMap.get('dm-a')
  await env.tool('task_start').execute({ title: 'Silent worker', brief: 'Work quietly' }, execOf(dmA))
  const task = env.rt.botOf('a').tasks[0]

  await env.emit(task.sessionId, 'turn/start', { turn: 1 })
  await env.emit(task.sessionId, 'assistant/message', { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'Intermediate thought' }] } })

  assert.equal(env.rt.workView().a, undefined, 'background task turn must not overwrite foreground workView')
  assert.equal(env.rt.activityView().a, undefined, 'background task activity must not overwrite foreground mascot')
  assert.equal(notices.filter(n => n.kind === 'message').length, 0, 'intermediate task messages must not spam mobile notifications')
})

test('task_start workdir validates existence, data folder, private clashes, and runs real approveFolder', async (t) => {
  const extBase = mkdtempSync(join(tmpdir(), 'ds-bot-ext-'))
  const extDir = join(extBase, 'wt-feature')
  const privDir = join(extBase, 'secret-vault')
  mkdirSync(extDir, { recursive: true })
  mkdirSync(privDir, { recursive: true })
  t.after(() => rmSync(extBase, { recursive: true, force: true, maxRetries: 5 }))

  let outcome = 'allowed-once'
  const team = makeTeam({
    bots: {
      p: { id: 'p', name: 'Vault', role: 'Private', sessionId: 'dm-p', workDir: realpathSync(privDir), private: true, createdAt: 3 },
    },
  })
  const env = await startEnv({ team, approvalOutcome: () => outcome })
  t.after(env.stop)
  const dmA = env.agentMap.get('dm-a')
  const dmP = env.agentMap.get('dm-p')

  // 1. Non-existent directory fails cleanly.
  const bad = await env.tool('task_start').execute({ title: 'Bad dir', brief: 'Check', workdir: join(extBase, 'missing') }, execOf(dmA))
  assert.match(bad, /There is no folder/)

  // 2. DSH data folder is rejected.
  const inDataRes = await env.tool('task_start').execute({ title: 'Data dir', brief: 'Check', workdir: env.home }, execOf(dmA))
  assert.match(inDataRes, /DeepSeek Harness data|data folder/i)

  // 3. Private Bot's folder is rejected for another Bot.
  const clashRes = await env.tool('task_start').execute({ title: 'Clash', brief: 'Check', workdir: privDir }, execOf(dmA))
  assert.match(clashRes, /private Bot/i)

  // 4. Private Bot cannot escape its own folder via workdir.
  const escapeRes = await env.tool('task_start').execute({ title: 'Escape', brief: 'Check', workdir: extDir }, execOf(dmP))
  assert.match(escapeRes, /private Bot.*stay inside/i)

  // 5. External directory triggers real approveFolder with proper { path, sessions, who }; rejected blocks creation.
  outcome = 'rejected'
  const denied = await env.tool('task_start').execute({ title: 'Denied', brief: 'Check', workdir: extDir }, execOf(dmA))
  assert.match(denied, /not allowed/i)
  assert.equal(env.approvalRequests.length, 1)
  assert.match(env.approvalRequests[0].reason, /Chief's background task/)
  assert.equal(env.rt.botOf('a').tasks?.length ?? 0, 0)

  // 6. When approved, task starts in a fresh session bound to realpath(extDir).
  outcome = 'allowed-once'
  const okRes = await env.tool('task_start').execute({ title: 'Approved wt', brief: 'Check worktree', workdir: extDir }, execOf(dmA))
  assert.match(okRes, /Started background task "Approved wt"/)
  const expectedDir = realpathSync.native(extDir)
  assert.equal(env.rt.botOf('a').tasks[0].workDir, expectedDir)
  assert.equal(env.createdSessions.at(-1).cwd, expectedDir)

  // 7. Relative links in task replies resolve against task.workDir, not the foreground folder.
  const wtTask = env.rt.botOf('a').tasks[0]
  await env.emit(wtTask.sessionId, 'turn/start', { turn: 1 })
  await env.emit(wtTask.sessionId, 'assistant/message', { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'See [Report](report.md).' }] } })
  await env.emit(wtTask.sessionId, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await waitFor(() => env.deliveries.some(d => d.role === 'task-report' && d.taskId === wtTask.id))
  const wtReport = env.deliveries.find(d => d.role === 'task-report' && d.taskId === wtTask.id)
  assert.ok(wtReport.text.includes(join(expectedDir, 'report.md').replaceAll('\\', '/')), `expected absolute link in ${expectedDir}, got: ${wtReport.text}`)
})

test('partsOfThread, settled task pastOwners routing, post_to_group(report_back), card guards, and setPermission work end-to-end', async (t) => {
  const team = makeTeam({
    rooms: {
      r1: { id: 'r1', name: 'DevGroup', named: true, members: ['a', 'b'], admin: 'a', sessionId: 'room-1', sessions: { a: 'g-a', b: 'g-b' }, log: [], seen: {}, seq: 0, createdAt: 1 },
    },
  })
  const env = await startEnv({ team })
  t.after(env.stop)
  const dmA = env.agentMap.get('dm-a')

  await env.tool('task_start').execute({ title: 'Full checks', brief: 'Verify integration' }, execOf(dmA))
  const botA = env.rt.botOf('a')
  const task = botA.tasks[0]
  const taskAgent = env.agentMap.get(task.sessionId)

  // 1. partsOfThread isolates a task thread cleanly from foreground segments.
  assert.deepEqual(env.rt.partsOfThread('a', task.sessionId).map(p => p.sessionId), [task.sessionId])

  // 2. setPermission propagates to active background task sessions too.
  await env.rt.setPermission(botA, 'read-only')
  assert.ok(env.presetApplies.some(entry => entry.sessionId === task.sessionId && entry.preset === 'read-only'))

  // 3. post_to_group(report_back: true) from a task opens state.works and holds completion until group replies.
  const postRes = await env.tool('post_to_group').execute({ group: 'DevGroup', message: '@Helper please verify', report_back: true }, execOf(taskAgent))
  assert.match(postRes, /Posted in "DevGroup"/)
  await env.emit(task.sessionId, 'turn/start', { turn: 1 })
  await env.emit(task.sessionId, 'assistant/message', { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'Waiting on group.' }] } })
  await env.emit(task.sessionId, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await waitFor(() => task.status === 'waiting_work')
  assert.equal(task.status, 'waiting_work', 'post_to_group(report_back) must keep task waiting_work instead of completing early')

  // 4. Cards and handoffs are refused in background tasks.
  const connRes = await env.tool('request_connector')?.execute({ id: 'mail', purpose: 'check' }, execOf(taskAgent))
  if (connRes !== undefined) assert.match(connRes, /Background tasks cannot show connector cards|already connected|No connector/i)
  const guardResults = env.ctx.guards.map(fn => fn({ agent: taskAgent, name: 'browser_handoff', arguments: {} })).filter(Boolean)
  assert.ok(guardResults.some(msg => /Background tasks cannot hand the browser/.test(msg)))
  const schedResults = env.ctx.guards.map(fn => fn({ agent: taskAgent, name: 'schedule_create', arguments: { target: 'this_session' } })).filter(Boolean)
  assert.ok(schedResults.some(msg => /Background tasks cannot create or change schedules/.test(msg)))

  // 5. Settling task clears threadCurrentOfPart so late messages forward to foreground dm-a, never self-looping into task.sessionId.
  await env.rt.stopTask('a', task.id)
  assert.equal(threadCurrentOfPart(botA, task.sessionId), undefined, 'settled task must not be a live delivery target')
  const preStepListeners = env.ctx.listeners.get('agent/pre-step') ?? []
  const lateMsg = { id: 'late-1', role: 'user', content: [{ type: 'text', text: 'Late reply' }], source: { kind: SOURCE_KIND, exchangeId: 'late-ex-1' } }
  const payload = { agent: taskAgent, step: 1, messages: [lateMsg], signal: AbortSignal.timeout(5000) }
  let idx = 0
  const runNext = async () => {
    const fn = preStepListeners[idx++]
    return fn === undefined ? { kind: 'continue', messages: payload.messages } : fn(payload, runNext)
  }
  await runNext()
  assert.equal(dmA.followups.some(m => m.source?.exchangeId === 'late-ex-1'), true, 'late input to settled task must forward to foreground dm-a')
  assert.equal(taskAgent.followups.some(m => m.source?.exchangeId === 'late-ex-1'), false, 'settled task must never self-forward into itself')
})

test('stopTask cancels approvals, kills jobs, and cancels agent even when rt.save throws', async (t) => {
  let activeJobs = []
  const env = await startEnv({ jobsList: (sid) => activeJobs.filter(j => j.owner === sid) })
  t.after(env.stop)
  const dmA = env.agentMap.get('dm-a')
  await env.tool('task_start').execute({ title: 'Disk full stop', brief: 'Long command' }, execOf(dmA))
  const task = env.rt.botOf('a').tasks[0]
  const taskAgent = env.agentMap.get(task.sessionId)
  activeJobs = [{ id: 'j-disk-full', owner: task.sessionId, status: 'running' }]

  env.rt.save = async () => { throw new Error('ENOSPC: no space left on device') }
  await assert.rejects(env.rt.stopTask('a', task.id), /ENOSPC/)
  assert.equal(env.killedJobs.some(j => j.jobId === 'j-disk-full'), true, 'jobs must still be killed when save fails')
  assert.equal(taskAgent.cancelled.length > 0, true, 'agent must still be cancelled when save fails')
})

test('task_read resolves unloaded cold task sessions and bot-task-read works on read-only hosts', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  const dmA = env.agentMap.get('dm-a')
  await env.tool('task_start').execute({ title: 'Medium report', brief: 'Produce medium output' }, execOf(dmA))
  const task = env.rt.botOf('a').tasks[0]
  const mediumText = 'PARAGRAPH-A\n\n'.repeat(40) // >300 chars, <4000 chars (no reportFile)
  await env.emit(task.sessionId, 'turn/start', { turn: 1 })
  await env.emit(task.sessionId, 'assistant/message', { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: mediumText }] } })
  await env.emit(task.sessionId, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await waitFor(() => task.status === 'completed')

  // Simulate post-restart cold session: removed from in-memory agents map, still resolvable via resolveAgent.
  const coldAgent = env.agentMap.get(task.sessionId)
  env.agentMap.delete(task.sessionId)
  env.ctx.sessionController.resolveAgent = async (sid) => ({ agent: sid === task.sessionId ? coldAgent : env.agentMap.get(sid) })
  const readBack = await env.tool('task_read').execute({ task: task.id }, execOf(dmA))
  assert.ok(readBack.includes(mediumText.trim()), 'cold task_read must recover full output beyond 300-char summary')

  // Read-only host must allow bot-task-read.
  env.rt.readOnly = () => 'Another host holds the team.'
  const roRes = await env.callApi('bot-task-read', { botId: 'a', taskId: task.id })
  assert.equal(roRes.ok, true, 'bot-task-read must be allowed in READS for read-only hosts')
})

test('bot-task-read excludes inherited foreground chat history, renders task-brief/followups/steps, and bot-task-send delivers follow-ups', async (t) => {
  const env = await startEnv({
    forkImpl: async ({ sessionId }, makeForked) => {
      const forkedId = makeForked()
      const src = env.agentMap.get(sessionId)
      const dst = env.agentMap.get(forkedId)
      const copied = src.session.events.map(ev => ({ ...ev }))
      dst.session.events.push(...copied)
      dst.session.inheritedEventCount = copied.length
      dst.session.seq = copied.length
      return { sessionId: forkedId }
    },
  })
  t.after(env.stop)
  // Wire real DSH sessionController.page contract ({ address: { kind: 'session', sessionId } } -> { records: [{ event }], hasMore }).
  env.ctx.sessionController.page = async ({ address, throughSeq, beforeSeq }) => {
    const events = env.agentMap.get(address.sessionId)?.session.snapshotEvents() ?? []
    const filtered = events.filter(ev => (throughSeq === undefined || ev.seq <= throughSeq) && (beforeSeq === undefined || ev.seq < beforeSeq))
    return { records: filtered.map(event => ({ event })), hasMore: false }
  }

  const dmA = env.agentMap.get('dm-a')
  // Seed unrelated prior foreground chat turns on dm-a.
  await env.emit('dm-a', 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'Prior unrelated foreground chat' }] })
  await env.emit('dm-a', 'turn/start', { turn: 1 })
  await env.emit('dm-a', 'assistant/message', { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'Foreground greeting reply' }] } })
  await env.emit('dm-a', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  dmA.session.seq = dmA.session.events.length

  // 1) Forked task_start: taskPage must NOT include prior foreground chat.
  await env.tool('task_start').execute({ title: 'Audit boundaries', brief: 'Inspect isolation boundary' }, execOf(dmA))
  const forkedTask = env.rt.botOf('a').tasks[0]
  assert.ok(forkedTask.startSeq > 0, 'forked task must persist startSeq boundary')
  const forkedAgent = env.agentMap.get(forkedTask.sessionId)
  forkedAgent.session.seq = forkedAgent.session.events.length + 10
  await env.emit(forkedTask.sessionId, 'turn/start', { turn: 2 })
  await env.emit(forkedTask.sessionId, 'tool/call', { callId: 'tc-1', name: 'read_file', arguments: {} })
  await env.emit(forkedTask.sessionId, 'tool/result', { message: { toolCallId: 'tc-1', ok: true, content: [] } })
  await env.emit(forkedTask.sessionId, 'assistant/message', { turn: 2, message: { role: 'assistant', content: [{ type: 'text', text: 'Boundary audit clean.' }] } })

  // Send a follow-up via bot-task-send API.
  const sendRes = await env.callApi('bot-task-send', { botId: 'a', taskId: forkedTask.id, text: 'Also check mobile.' })
  assert.equal(sendRes.ok, true)
  forkedAgent.session.seq = forkedAgent.session.events.length + 10

  const pageRes = await env.callApi('bot-task-read', { botId: 'a', taskId: forkedTask.id, steps: true })
  assert.equal(pageRes.ok, true)
  const items = pageRes.value.items
  assert.equal(items.some(it => String(it.text ?? '').includes('Prior unrelated foreground chat')), false, 'must exclude inherited foreground user turns')
  assert.equal(items.some(it => String(it.text ?? '').includes('Foreground greeting reply')), false, 'must exclude inherited foreground bot turns')
  assert.equal(items.some(it => it.kind === 'task-brief' && it.text.includes('Inspect isolation boundary')), true, 'must include cleaned task brief')
  assert.equal(items.some(it => it.kind === 'user' && it.text === 'Also check mobile.'), true, 'must include user follow-up')
  assert.equal(items.some(it => it.kind === 'bot' && it.text === 'Boundary audit clean.'), true, 'must include task reply')
  assert.equal(items.some(it => it.kind === 'steps' && it.tools?.some(tool => tool.name === 'read_file' && tool.ok === true)), true, 'must include steps when requested')

  // 2) fg-handoff: moving a busy foreground turn to background must record startSeq after the prior turn/end
  //    so bot-task-read excludes earlier foreground chat, and pending approvals dynamically resolve taskId/taskTitle.
  await env.emit('dm-a', 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'Run full release check' }] })
  await env.emit('dm-a', 'turn/start', { turn: 2 })
  dmA.session.seq = dmA.session.events.length + 5
  env.rt.live.set('dm-a', { turn: 2, since: Date.now() - 10_000, toolCount: 1, calls: new Set() })
  await env.rt.handoffForeground(env.rt.botOf('a'), 'dm-a', [])
  const movedTask = env.rt.botOf('a').tasks.find(item => item.origin === 'fg-handoff')
  assert.ok(movedTask, 'fg-handoff must create a background task')
  assert.ok(movedTask.startSeq > 0, 'fg-handoff must persist startSeq boundary')
  const movedRes = await env.callApi('bot-task-read', { botId: 'a', taskId: movedTask.id })
  assert.equal(movedRes.ok, true)
  const movedItems = movedRes.value.items
  assert.equal(movedItems.some(it => String(it.text ?? '').includes('Prior unrelated foreground chat')), false, 'fg-handoff taskPage must exclude prior foreground turns')
  assert.equal(movedItems.some(it => it.kind === 'user' && it.text === 'Run full release check'), true, 'fg-handoff taskPage must include the moved turn prompt')

  // 3) First-turn fg-handoff (startSeq === 0) + follow-up turn 2 must preserve turn 1 in bot-task-read.
  const dmB = env.agentMap.get('dm-b')
  await env.emit('dm-b', 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'First turn prompt' }] })
  await env.emit('dm-b', 'turn/start', { turn: 1 })
  dmB.session.seq = dmB.session.events.length + 10
  Object.assign(env.rt.live.get('dm-b'), { since: Date.now() - 10_000, toolCount: 1 })
  await env.rt.handoffForeground(env.rt.botOf('b'), 'dm-b', [])
  const firstTurnTask = env.rt.botOf('b').tasks[0]
  assert.equal(firstTurnTask.startSeq, 0, 'first-turn fg-handoff must persist startSeq === 0')
  await env.emit('dm-b', 'assistant/message', { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'Turn 1 interim reply' }] } })
  // User sends a follow-up starting turn 2 before the task settles (simulated via live turn/end + turn/start).
  await env.callApi('bot-task-send', { botId: 'b', taskId: firstTurnTask.id, text: 'Follow-up for turn 2' })
  await env.emit('dm-b', 'turn/start', { turn: 2 })
  await env.emit('dm-b', 'assistant/message', { turn: 2, message: { role: 'assistant', content: [{ type: 'text', text: 'Turn 2 reply' }] } })
  dmB.session.seq = dmB.session.events.length + 10
  const bothTurnsRes = await env.callApi('bot-task-read', { botId: 'b', taskId: firstTurnTask.id })
  assert.equal(bothTurnsRes.ok, true)
  assert.equal(bothTurnsRes.value.items.some(it => it.text === 'First turn prompt'), true, 'turn 1 prompt must be preserved when startSeq === 0')
  assert.equal(bothTurnsRes.value.items.some(it => it.text === 'Turn 1 interim reply'), true, 'turn 1 reply must be preserved')
  assert.equal(bothTurnsRes.value.items.some(it => it.text === 'Follow-up for turn 2'), true, 'turn 2 follow-up must be included')
  assert.equal(bothTurnsRes.value.items.some(it => it.text === 'Turn 2 reply'), true, 'turn 2 reply must be included')

  // 4) bot-task-send rejects cross-Bot taskId and read-only hosts.
  const crossRes = await env.callApi('bot-task-send', { botId: 'a', taskId: firstTurnTask.id, text: 'Wrong bot' })
  assert.equal(crossRes.ok, false)
  env.rt.readOnly = () => 'Another host holds the team.'
  const roSend = await env.callApi('bot-task-send', { botId: 'b', taskId: firstTurnTask.id, text: 'Read-only send' })
  assert.equal(roSend.ok, false)
  assert.equal(roSend.error?.code, 'bot/read-only')
  env.rt.readOnly = () => undefined
})

test('spawnBotHandoffTask never forks busy foreground session, passes delegation prompt cleanly, and isolates foreground chat', async (t) => {
  const team = makeTeam({
    bots: {
      b: {
        id: 'b',
        name: 'Helper',
        role: 'Dev',
        sessionId: 'dm-b',
        createdAt: 2,
        segments: [{ sessionId: 'dm-b-p1', endedAt: 50, note: 'Earlier helper note' }],
      },
    },
  })
  const env = await startEnv({ team })
  t.after(env.stop)

  const dmA = env.agentMap.get('dm-a')
  const dmB = env.agentMap.get('dm-b')
  dmB.status = 'running'
  // Simulate a huge busy foreground user session on Helper.
  dmB.session.seq = 25_000
  await env.emit('dm-b', 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'Private foreground user chat' }] })
  await env.emit('dm-b', 'turn/start', { turn: 1 })
  await env.emit('dm-b', 'tool/call', { callId: 'tc-busy', name: 'bash', arguments: '{}' })

  const res = await env.tool('delegate_work').execute({ to: 'Helper', goal: 'Run isolated contract check' }, execOf(dmA))
  assert.match(res, /background task while its foreground chat is busy/)
  assert.equal(env.forkedCalls.length, 0, 'spawnBotHandoffTask must NEVER fork the target Bot foreground session')
  assert.equal(env.createdSessions.length, 1, 'spawnBotHandoffTask must open a fresh lightweight Session')

  const task = env.rt.botOf('b').tasks[0]
  assert.equal(task.origin, 'bot-handoff')
  assert.equal(task.startSeq, 0)
  assert.deepEqual(task.inheritedSegments, [{ sessionId: 'dm-b-p1', endedAt: 50 }], 'bot-handoff must not leak live foreground user chat into inheritedSegments')

  const delivered = env.deliveries.find(d => d.sessionId === task.sessionId && d.role === 'request')
  assert.ok(delivered !== undefined)
  assert.match(delivered.text, /Run isolated contract check/)
  assert.doesNotMatch(delivered.text, /Private foreground user chat/)

  // Verify the lightweight bot-handoff task settles and returns its answer to Chief cleanly.
  await env.emit(task.sessionId, 'turn/start', { turn: 1 })
  await env.emit(task.sessionId, 'user/message', {
    content: [{ type: 'text', text: delivered.text }],
    source: { kind: SOURCE_KIND, role: 'request', exchangeId: task.exchangeId, senderSessionId: 'a', senderName: 'Chief' },
  })
  await env.emit(task.sessionId, 'assistant/message', { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'Contract check passed.' }] } })
  await env.emit(task.sessionId, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await waitFor(() => task.status === 'completed' && env.deliveries.some(d => d.toId === 'a' && d.role === 'reply'))

  const reply = env.deliveries.find(d => d.toId === 'a' && d.role === 'reply' && d.replyTo === task.exchangeId)
  assert.ok(reply !== undefined)
  assert.match(reply.text, /Contract check passed\./)
})

test('task_start forks compact parents, skips fork above TASK_FORK_MAX_EVENTS with fallback summary + parent read_own_chat recall, while fg-handoff keeps forking', async (t) => {
  const team = makeTeam({
    bots: {
      a: {
        id: 'a',
        name: 'Chief',
        role: 'Boss',
        sessionId: 'dm-a',
        createdAt: 1,
        segments: [{ sessionId: 'dm-a-p1', endedAt: 100, note: 'Part 1 summary note.' }],
      },
    },
    rooms: {
      r1: { id: 'r1', name: 'OpsGroup', named: true, members: ['a', 'b'], admin: 'a', sessionId: 'room-1', sessions: { a: 'grp-a', b: 'grp-b' }, log: [], seen: {}, seq: 0, createdAt: 1 },
    },
  })
  const env = await startEnv({ team })
  t.after(env.stop)

  // Wire real DSH sessionController.page contract (0-based contiguous seqs) for SQLite FTS5 chat index.
  const pageStore = new Map([
    ['dm-a-p1', [
      { type: 'user/message', seq: 0, time: 10, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Archived codename FALCON-42 in part 1.' }] } },
      { type: 'assistant/message', seq: 1, time: 11, data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Stored FALCON-42.' }] } } },
    ]],
  ])
  env.ctx.sessionController.page = async ({ address, throughSeq, beforeSeq }) => {
    const raw = pageStore.get(address.sessionId) ?? env.agentMap.get(address.sessionId)?.session.snapshotEvents() ?? []
    const filtered = raw.filter(ev => (throughSeq === undefined || ev.seq <= throughSeq) && (beforeSeq === undefined || ev.seq < beforeSeq))
    return { records: filtered.map(event => ({ event })), hasMore: false }
  }

  const dmA = env.agentMap.get('dm-a')
  // Seed contiguous 0-based events in dm-a including a structured handoff note and a unique fact.
  dmA.session.events.push(
    {
      type: 'user/message',
      seq: 0,
      time: 200,
      data: {
        source: { kind: SOURCE_KIND, role: 'handoff', handoff: true },
        content: [{ type: 'text', text: '[Handoff · part 2]\n\n## Handoff note\n## Decisions\n- Keep lightweight background tasks.' }],
      },
    },
    {
      type: 'user/message',
      seq: 1,
      time: 201,
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Parent foreground fact: deploy token bucket is COBALT-77.' }] },
    },
    {
      type: 'assistant/message',
      seq: 2,
      time: 202,
      data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Noted COBALT-77.' }] } },
    },
  )

  // 1) Compact parent (seq === 5 <= options.taskForkMaxEvents 5): MUST fork and NOT duplicate dm-a in inheritedSegments.
  dmA.session.seq = 5
  const compact = await env.rt.startTask('dm-a', { title: 'Compact fork', brief: 'Small session job' }, execOf(dmA), { taskForkMaxEvents: 5 })
  assert.equal(compact.forked, true, 'sourceEventCount === threshold must still fork')
  assert.equal(env.forkedCalls.length, 1)
  assert.deepEqual(compact.inheritedSegments, [{ sessionId: 'dm-a-p1', endedAt: 100 }], 'forked task must not duplicate parent dm-a in inheritedSegments')

  // 2) Above configurable threshold (seq === 6 > 5): MUST skip fork, seed structured fallbackContextSummary,
  // append branch-bounded parent ref { sessionId: 'dm-a', throughSeq: 5 }, and allow read_own_chat to search both part 1 AND live dm-a!
  dmA.session.seq = 6
  const overOpt = await env.rt.startTask('dm-a', { title: 'Threshold fresh', brief: 'Large session job' }, execOf(dmA), { taskForkMaxEvents: 5 })
  assert.equal(overOpt.forked, false, 'sourceEventCount > options.taskForkMaxEvents must skip fork')
  assert.equal(env.forkedCalls.length, 1, 'no new sessionController.fork call when above threshold')
  assert.deepEqual(overOpt.inheritedSegments, [{ sessionId: 'dm-a-p1', endedAt: 100 }, { sessionId: 'dm-a', throughSeq: 5 }])
  const overDelivery = env.deliveries.find(d => d.sessionId === overOpt.sessionId && d.role === 'task')
  assert.match(overDelivery.text, /## Decisions\n- Keep lightweight background tasks\./)
  assert.match(overDelivery.text, /COBALT-77/)

  // Use real read_own_chat (backed by SQLite FTS5 index) from inside the non-forked task!
  const taskAgent = env.agentMap.get(overOpt.sessionId)
  // Reset dmA.session.seq to match its 3 real events (0..2) so FTS5 contiguous check indexes dm-a cleanly.
  dmA.session.seq = dmA.session.events.length
  const foundParent = await env.tool('read_own_chat').execute({ query: 'COBALT-77' }, execOf(taskAgent))
  assert.match(foundParent, /COBALT-77/, 'non-forked task_start must search live parent foreground session via read_own_chat')
  const foundArchived = await env.tool('read_own_chat').execute({ query: 'FALCON-42' }, execOf(taskAgent))
  assert.match(foundArchived, /FALCON-42/, 'non-forked task_start must search archived bot.segments via read_own_chat')
  const part1Note = await env.tool('read_own_chat').execute({ part: 1 }, execOf(taskAgent))
  assert.match(part1Note, /Part 1 summary note\./)
  const parentPartStatus = await env.tool('read_own_chat').execute({ part: 2 }, execOf(taskAgent))
  assert.match(parentPartStatus, /still open and has no closing handoff note yet/)

  // 3) Default TASK_FORK_MAX_EVENTS (600): seq = 601 skips fork cleanly via task_start tool.
  dmA.session.seq = TASK_FORK_MAX_EVENTS + 1
  const outDefault = await env.tool('task_start').execute({ title: 'Huge parent task', brief: 'Run audit' }, execOf(dmA))
  assert.match(outDefault, /in a fresh session with recent summary/)
  assert.equal(env.forkedCalls.length, 1, 'default TASK_FORK_MAX_EVENTS threshold must prevent forking')

  // 4) Group task_start above threshold skips fork, includes group recent summary, and does NOT put group session in inheritedSegments.
  const grpA = (await env.ctx.sessionController.resolveAgent('grp-a')).agent
  grpA.session.events.push({ type: 'user/message', seq: 0, time: 300, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Group context: release v0.4' }] } })
  grpA.session.seq = TASK_FORK_MAX_EVENTS + 10
  const grpRes = await env.tool('task_start').execute({ title: 'Group heavy job', brief: 'Check release' }, execOf(grpA))
  assert.match(grpRes, /in a fresh session with recent summary/)
  assert.equal(env.forkedCalls.length, 1)
  const grpTask = env.rt.botOf('a').tasks.at(-1)
  assert.equal(grpTask.roomId, 'r1')
  assert.equal(grpTask.inheritedSegments, undefined, 'group task_start must not put group session into inheritedSegments')
  const grpDelivery = env.deliveries.find(d => d.sessionId === grpTask.sessionId && d.role === 'task')
  assert.match(grpDelivery.text, /\[Recent context from group "OpsGroup"\]/)
  assert.match(grpDelivery.text, /release v0\.4/)

  // 5) Foreground handoff (`handoffForeground`) STILL calls fork even when parent session has > TASK_FORK_MAX_EVENTS events!
  dmA.status = 'running'
  dmA.session.seq = TASK_FORK_MAX_EVENTS + 500
  await env.emit('dm-a', 'turn/start', { turn: 9 })
  await env.emit('dm-a', 'tool/call', { callId: 'tc-fg-huge', name: 'bash', arguments: '{}' })
  const newFgSid = await env.rt.handoffForeground(env.rt.botOf('a'), 'dm-a', [])
  assert.match(newFgSid, /^fork-/, 'fg-handoff must keep forking foreground chats to retain KV cache')
  assert.equal(env.forkedCalls.length, 2)
})

test('thread-boundary isolation: non-forked inherited foreground ref + legacy unsealed ref stay bounded across fg-handoff, SQLite search, partLines, earlierPage, and pruneSettledTasks cold read', async (t) => {
  const team = makeTeam({
    bots: {
      a: {
        id: 'a',
        name: 'Chief',
        role: 'Boss',
        sessionId: 'dm-a',
        createdAt: 1,
        segments: [{ sessionId: 'dm-a-p1', endedAt: 100, note: 'Part 1 archived summary.' }],
      },
    },
  })
  const env = await startEnv({ team })
  t.after(env.stop)

  // Cold event log backing sessionController.page (persists even after dm-a is archived and evicted from agentMap).
  const coldStore = new Map([
    ['dm-a-p1', [
      { type: 'user/message', seq: 0, time: 10, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Archived part 1 note ARCHIVE-1.' }] } },
      { type: 'assistant/message', seq: 1, time: 11, data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Kept ARCHIVE-1.' }] } } },
    ]],
  ])
  const appendEvent = (sid, event) => {
    const agent = env.agentMap.get(sid)
    const list = coldStore.get(sid) ?? []
    if (!coldStore.has(sid)) coldStore.set(sid, list)
    list.push(event)
    if (agent !== undefined) {
      agent.session.events.push(event)
      agent.session.seq = list.length
    }
  }
  env.ctx.sessionController.page = async ({ address, throughSeq, beforeSeq }) => {
    const raw = coldStore.get(address.sessionId) ?? env.agentMap.get(address.sessionId)?.session.snapshotEvents() ?? []
    const filtered = raw.filter(ev => (throughSeq === undefined || ev.seq <= throughSeq) && (beforeSeq === undefined || ev.seq < beforeSeq))
    return { records: filtered.map(event => ({ event })), hasMore: false }
  }
  env.ctx.workspaceRegistry.archiveSession = async (sid, opts) => {
    env.archivedSessions.push({ sid, opts })
    env.agentMap.delete(sid)
  }

  // Turn 1 on foreground dm-a (> taskForkMaxEvents=2): contains pre-branch secret + shared token.
  const dmA = env.agentMap.get('dm-a')
  appendEvent('dm-a', { type: 'turn/start', seq: 0, time: 200, data: { turn: 1 } })
  appendEvent('dm-a', { type: 'user/message', seq: 1, time: 201, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Remember secret-before-branch and shared-token-omega.' }] } })
  appendEvent('dm-a', { type: 'assistant/message', seq: 2, time: 202, data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Stored secret-before-branch.' }] } } })
  appendEvent('dm-a', { type: 'turn/end', seq: 3, time: 203, data: { turn: 1, reason: { kind: 'completed' } } })
  env.rt.state.exchangeTurns['dm-a'] = [99]

  // 1) Non-forked task_start creates T1 (seq=4 > taskForkMaxEvents=2), capturing throughSeq: 3.
  const t1 = await env.rt.startTask('dm-a', { title: 'Task T1', brief: 'Work on T1' }, execOf(dmA), { taskForkMaxEvents: 2 })
  assert.equal(t1.forked, false)
  assert.deepEqual(t1.inheritedSegments, [
    { sessionId: 'dm-a-p1', endedAt: 100 },
    { sessionId: 'dm-a', throughSeq: 3 },
  ])

  // 2) Seed a legacy persisted task (pre-fix) with an unsealed { sessionId: 'dm-a' } (no throughSeq, no endedAt).
  const legacySessionId = 'ses-legacy-t1'
  await env.ctx.sessionController.resolveAgent(legacySessionId)
  const legacyTask = {
    id: 'k_legacy',
    title: 'Legacy Task',
    brief: 'Old task from before throughSeq',
    from: 'dm-a',
    sessionId: legacySessionId,
    segments: [],
    inheritedSegments: [{ sessionId: 'dm-a-p1', endedAt: 100 }, { sessionId: 'dm-a' }],
    status: 'running',
    startedAt: 250,
    updatedAt: 250,
  }
  env.rt.botOf('a').tasks.push(legacyTask)
  env.rt.chatOwners.set(legacySessionId, 'a')
  env.rt.taskOwners.set(legacySessionId, { botId: 'a', taskId: legacyTask.id })
  await env.rt.save()

  // 3) Start Turn 2 on dm-a and move dm-a into T2 via handoffForeground (fg-handoff).
  dmA.status = 'running'
  const turn2Start = { type: 'turn/start', seq: 4, time: 300, data: { turn: 2 } }
  appendEvent('dm-a', turn2Start)
  for (const listener of env.ctx.listeners.get('session/event') ?? []) {
    if (listener.length >= 2) await listener(dmA.session, turn2Start)
  }
  appendEvent('dm-a', { type: 'user/message', seq: 5, time: 301, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Run private-t2-prompt with zz and shared-token-omega.' }] } })
  const newFgSid = await env.rt.handoffForeground(env.rt.botOf('a'), 'dm-a', [])
  assert.notEqual(newFgSid, 'dm-a')

  const bot = env.rt.botOf('a')
  const t1Stored = bot.tasks.find(item => item.id === t1.id)
  const legacyStored = bot.tasks.find(item => item.id === legacyTask.id)
  const t2Stored = bot.tasks.find(item => item.sessionId === 'dm-a')
  assert.ok(t2Stored !== undefined && t2Stored.origin === 'fg-handoff')

  // Both T1 and legacy task must be sealed with endedAt and throughSeq === 3 (excluding Turn 2!).
  const t1Ref = t1Stored.inheritedSegments.find(seg => seg.sessionId === 'dm-a')
  const legacyRef = legacyStored.inheritedSegments.find(seg => seg.sessionId === 'dm-a')
  assert.equal(t1Ref.throughSeq, 3)
  assert.equal(typeof t1Ref.endedAt, 'number')
  assert.equal(legacyRef.throughSeq, 3)
  assert.equal(typeof legacyRef.endedAt, 'number')

  // T2 continues writing private messages (and multiple shared-token rows to test SQL LIMIT crowding) into dm-a.
  appendEvent('dm-a', { type: 'assistant/message', seq: 6, time: 302, data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Doing private-t2-work with zz and shared-token-omega #1.' }] } } })
  appendEvent('dm-a', { type: 'assistant/message', seq: 7, time: 303, data: { message: { role: 'assistant', content: [{ type: 'text', text: 'More private-t2-work shared-token-omega #2.' }] } } })
  appendEvent('dm-a', { type: 'assistant/message', seq: 8, time: 304, data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Final private-t2-work shared-token-omega #3.' }] } } })

  // Backdate T1's sealed endedAt past SEAL_AFTER_MS (60s) to prove T1's read never prematurely seals active dm-a in chat-index.sqlite.
  t1Ref.endedAt = Date.now() - 120_000

  const t1Agent = env.agentMap.get(t1.sessionId)
  const legacyAgent = env.agentMap.get(legacySessionId)
  const readOwn = env.tool('read_own_chat')

  // 4) Real SQLite chat-index.sqlite isolation checks for BOTH T1 and legacy task!
  for (const [label, agent] of [['T1', t1Agent], ['legacy', legacyAgent]]) {
    const hitBefore = await readOwn.execute({ query: 'secret-before-branch' }, execOf(agent))
    assert.match(hitBefore, /secret-before-branch/, `${label} must still recall pre-branch messages`)
    assert.doesNotMatch(hitBefore, /private-t2-work|private-t2-prompt/, `${label} must never leak T2`)

    const missT2Work = await readOwn.execute({ query: 'private-t2-work' }, execOf(agent))
    assert.match(missT2Work, /^Nothing in your own chat mentions "private-t2-work"\./, `${label} FTS5 search must not see private-t2-work`)

    const missT2Prompt = await readOwn.execute({ query: 'private-t2-prompt' }, execOf(agent))
    assert.match(missT2Prompt, /^Nothing in your own chat mentions "private-t2-prompt"\./, `${label} FTS5 search must not see moved Turn 2 prompt`)

    // Short (<3 char) LIKE query path must also enforce throughSeq!
    const missShort = await readOwn.execute({ query: 'zz' }, execOf(agent))
    assert.match(missShort, /^Nothing in your own chat mentions "zz"\./, `${label} short LIKE search must not leak T2`)

    // Latest messages (omitting query) must return pre-branch messages and NEVER T2!
    const latest = await readOwn.execute({}, execOf(agent))
    assert.match(latest, /secret-before-branch/, `${label} latest read must include pre-branch messages`)
    assert.doesNotMatch(latest, /private-t2-work|private-t2-prompt/, `${label} latest read must never leak T2`)

    // Anchor reads around both pre-branch (#1) and post-branch (#6) must stay bounded!
    const aroundBefore = await readOwn.execute({ around: 'part 2 #1' }, execOf(agent))
    assert.match(aroundBefore, /secret-before-branch/)
    assert.doesNotMatch(aroundBefore, /private-t2-work|private-t2-prompt/)
    const aroundAfter = await readOwn.execute({ around: 'part 2 #6' }, execOf(agent))
    assert.doesNotMatch(aroundAfter, /private-t2-work|private-t2-prompt/)

    // Part summary read must not misreport a sealed inherited ref as context overflow or leak T2.
    const part2 = await readOwn.execute({ part: 2 }, execOf(agent))
    assert.match(part2, /has no closing handoff note/)
    assert.doesNotMatch(part2, /context overflow|private-t2-work/)
  }

  // 5) SQL LIMIT must filter throughSeq BEFORE LIMIT so T2's many hits cannot crowd out T1's pre-branch hit.
  const limited = await env.rt.searchOwnChat('a', 'shared-token-omega', { askingId: t1.sessionId, limit: 1 })
  assert.equal(limited.lines.length, 1, 'T1 limit=1 search must not be crowded out by T2 rows')
  assert.match(limited.lines[0], /secret-before-branch/)
  assert.doesNotMatch(limited.lines[0], /private-t2/)

  // 6) Direct partLines and earlierPage must enforce part.throughSeq.
  const t1Parts = env.rt.partsOfThread('a', t1.sessionId)
  const dmAPart = t1Parts.find(p => p.sessionId === 'dm-a')
  assert.equal(dmAPart.throughSeq, 3)
  const directLines = []
  for await (const line of env.rt.partLines(dmAPart.sessionId, AbortSignal.timeout(5000), { throughSeq: dmAPart.throughSeq })) {
    directLines.push(line.text)
  }
  assert.ok(directLines.some(text => text.includes('secret-before-branch')), 'partLines must include pre-branch lines')
  assert.equal(directLines.some(text => text.includes('private-t2-work') || text.includes('private-t2-prompt')), false, 'partLines must never yield seq > throughSeq')

  const earlier = await env.rt.earlierPage(t1.sessionId)
  const earlierTexts = earlier.items.map(item => item.text ?? '').join('\n')
  assert.match(earlierTexts, /secret-before-branch/)
  assert.doesNotMatch(earlierTexts, /private-t2-work|private-t2-prompt/)

  // 7) T2 itself STILL sees its own messages AND new messages appended after T1's read (dm-a was NOT prematurely sealed!).
  appendEvent('dm-a', { type: 'assistant/message', seq: 9, time: 305, data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Post-seal-window private-t2-late.' }] } } })
  const t2Hit = await readOwn.execute({ query: 'private-t2-late' }, execOf(dmA))
  assert.match(t2Hit, /private-t2-late/, 'T2 must still index and find its own messages after T1 read dm-a')
  const t1MissLate = await readOwn.execute({ query: 'private-t2-late' }, execOf(t1Agent))
  assert.match(t1MissLate, /Nothing in your own chat mentions/)

  // 8) Finish T2's turn cleanly and overflow MAX_SETTLED_TASKS so PR #2203's two-phase
  //    pruneSettledTasks + retireTasks prunes T2 from bot.tasks while deferring archive/cleanup
  //    of dm-a via isInherited() as long as T1/legacyTask still inherit dm-a; AND verify cold
  //    archived sessionController.page reads stay bounded.
  const turn2End = { type: 'turn/end', seq: 10, time: 306, data: { turn: 2, reason: { kind: 'completed' } } }
  appendEvent('dm-a', turn2End)
  dmA.status = 'idle'
  for (const listener of env.ctx.listeners.get('session/event') ?? []) {
    if (listener.length >= 2) await listener(dmA.session, turn2End)
  }
  env.ctx.emit('agent/status', { agent: dmA, status: 'idle' })
  await waitFor(() => t2Stored.status === 'completed' && env.deliveries.some(d => d.role === 'task-report' && d.taskId === t2Stored.id))
  // Consume T2's task-report turn on the new foreground so reportPending(t2Stored.id) clears.
  const fgAgent = env.agentMap.get(newFgSid)
  const reportMsg = fgAgent.followups.find(m => m.source?.role === 'task-report' && m.source?.taskId === t2Stored.id)
  assert.ok(reportMsg !== undefined, 'T2 delivered task-report to new foreground')
  await env.emit(newFgSid, 'turn/start', { turn: 1 })
  await env.emit(newFgSid, 'user/message', { source: reportMsg.source, content: reportMsg.content })
  await env.emit(newFgSid, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal(t2Stored.resultUnread, true)
  assert.equal((await env.callApi('bot-task-opened', { botId: 'a', taskId: t2Stored.id, resultNotice: t2Stored.resultNotice })).ok, true)
  // Put T2 first among settled tasks, followed by 50 more settled tasks so pruning drops T2.
  const fillerTasks = Array.from({ length: 50 }, (_, idx) => ({
    id: `k_fill_${idx}`,
    title: `Filler ${idx}`,
    brief: 'Done',
    from: newFgSid,
    sessionId: `ses-fill-${idx}`,
    segments: [],
    status: 'completed',
    startedAt: 400 + idx,
    updatedAt: 400 + idx,
    endedAt: 400 + idx,
  }))
  bot.tasks = [t2Stored, ...fillerTasks, t1Stored, legacyStored]
  // Trigger pruneSettledTasks + retireTasks by settling one more task.
  const triggerTask = {
    id: 'k_trigger_prune',
    title: 'Trigger',
    brief: 'Trigger prune',
    from: newFgSid,
    sessionId: 'ses-trigger',
    segments: [],
    status: 'running',
    startedAt: 500,
    updatedAt: 500,
  }
  bot.tasks.push(triggerTask)
  env.rt.chatOwners.set('ses-trigger', 'a')
  env.rt.taskOwners.set('ses-trigger', { botId: 'a', taskId: triggerTask.id })
  const stopTrigger = await env.callApi('bot-stop-task', { botId: 'a', taskId: triggerTask.id })
  assert.equal(stopTrigger.ok, true)
  await waitFor(() => !bot.tasks.some(item => item.id === t2Stored.id))

  assert.equal(bot.tasks.some(item => item.id === t2Stored.id), false, 'T2 was pruned past MAX_SETTLED_TASKS')
  assert.equal(
    (env.rt.state.retiredTasks ?? []).some(entry => entry.sessionIds.includes('dm-a')),
    true,
    'PR #2203 isInherited must keep dm-a deferred in state.retiredTasks while T1/legacyTask still inherit it',
  )
  assert.equal(
    env.archivedSessions.some(item => item.sid === 'dm-a'),
    false,
    'dm-a must not be archived while active tasks still reference it in inheritedSegments',
  )
  assert.deepEqual(env.rt.state.exchangeTurns['dm-a'], [99], 'isInherited deferral preserves exchangeTurns for dm-a')

  // Simulate dm-a archived/evicted from live agentMap: T1's cold reads via sessionController.page
  // must still work cleanly and strictly enforce throughSeq!
  await env.ctx.workspaceRegistry.archiveSession('dm-a', { stopActivity: true })
  assert.equal(env.agentMap.has('dm-a'), false, 'dm-a unloaded from live agents to exercise cold path')
  const coldQuery = await readOwn.execute({ query: 'secret-before-branch' }, execOf(t1Agent))
  assert.match(coldQuery, /secret-before-branch/)
  const coldMiss = await readOwn.execute({ query: 'private-t2-work' }, execOf(t1Agent))
  assert.match(coldMiss, /^Nothing in your own chat mentions "private-t2-work"\./)
  const coldEarlier = await env.rt.earlierPage(t1.sessionId)
  const coldEarlierTexts = coldEarlier.items.map(item => item.text ?? '').join('\n')
  assert.match(coldEarlierTexts, /secret-before-branch/)
  assert.doesNotMatch(coldEarlierTexts, /private-t2-work|private-t2-prompt/)
  const coldLines = []
  for await (const line of env.rt.partLines('dm-a', AbortSignal.timeout(5000), { throughSeq: 3 })) {
    coldLines.push(line.text)
  }
  assert.ok(coldLines.some(text => text.includes('secret-before-branch')))
  assert.equal(coldLines.some(text => text.includes('private-t2-work')), false)

  // 9) Externalized handoff notes in store.js noteCache/disk (e.g. written when dm-a later rolls over
  //    in T2 or foreground) AND inline bot.segments notes must NEVER leak into bounded inherited refs.
  //    Also verify partsOfThread keeps task.startedAt monotonic when trailing bounded ref gains endedAt.
  const wroteExternal = await env.rt.writeSegmentNote('dm-a', 'Externalized post-branch T2 closing note with private-t2-note-secret.')
  assert.equal(wroteExternal, true, 'writeSegmentNote populated store noteCache and segment-notes file')
  assert.match(env.rt.readSegmentNote('dm-a'), /private-t2-note-secret/)

  const sealedParts = env.rt.partsOfThread('a', t1.sessionId)
  const sealedDmA = sealedParts.find(p => p.sessionId === 'dm-a')
  const sealedTail = sealedParts.at(-1)
  assert.equal(sealedDmA.throughSeq, 3)
  assert.equal(env.rt.readSegmentNote(sealedDmA), undefined, 'readSegmentNote must block noteCache/disk reads for bounded throughSeq refs')
  assert.equal(env.rt.noteText(sealedDmA), undefined, 'noteText must return undefined for bounded throughSeq refs')
  assert.equal(sealedTail.startedAt, t1Stored.startedAt, 'task tail startedAt must stay monotonic when trailing bounded ref has endedAt')
  const part2External = await readOwn.execute({ part: 2 }, execOf(t1Agent))
  assert.match(part2External, /has no closing handoff note/)
  assert.doesNotMatch(part2External, /private-t2-note-secret/)

  bot.segments.push({ sessionId: 'dm-a', endedAt: 999, note: 'Post-branch foreground note leaking future work', hasNote: true })
  const hydratedParts = env.rt.partsOfThread('a', t1.sessionId)
  const hydratedDmA = hydratedParts.find(p => p.sessionId === 'dm-a')
  assert.equal(hydratedDmA.throughSeq, 3)
  assert.equal(hydratedDmA.note, undefined)
  assert.equal(env.rt.readSegmentNote(hydratedDmA), undefined)
  assert.equal(env.rt.noteText(hydratedDmA), undefined)
  const part2AfterRollover = await readOwn.execute({ part: 2 }, execOf(t1Agent))
  assert.doesNotMatch(part2AfterRollover, /Post-branch foreground note|private-t2-note-secret/)
})

test('handoffForeground handoffCutSeq edge cases: Turn 1 without turn/end cuts at -1, and empty snapshotEvents prefers forked boundary over session.seq', async (t) => {
  // Case A: Turn 1 where initiating user/message precedes turn/start (no prior turn/end).
  // Legacy unsealed ref must seal to throughSeq: -1 (excluding Turn 1's user/message).
  const envA = await startEnv()
  t.after(envA.stop)
  const botA = envA.rt.botOf('a')
  const dmA = envA.agentMap.get('dm-a')
  dmA.session.events.push(
    { type: 'user/message', seq: 0, time: 100, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Turn-1-private-prompt' }] } },
    { type: 'turn/start', seq: 1, time: 101, data: { turn: 1 } },
    { type: 'tool/call', seq: 2, time: 102, data: { callId: 'tc-1', name: 'bash', arguments: '{}' } },
  )
  dmA.session.seq = 3
  dmA.status = 'running'
  envA.rt.live.set('dm-a', { turn: 1, since: 101, toolCount: 1, calls: new Set() })
  botA.tasks = [{
    id: 'k_leg_t1',
    title: 'Legacy T1',
    brief: 'Old task',
    from: 'dm-a',
    sessionId: 'ses-leg-t1',
    segments: [],
    inheritedSegments: [{ sessionId: 'dm-a' }],
    status: 'running',
    startedAt: 50,
    updatedAt: 50,
  }]
  await envA.rt.handoffForeground(botA, 'dm-a', [])
  assert.equal(botA.tasks[0].inheritedSegments[0].throughSeq, -1, 'Turn 1 without turn/end must seal legacy ref to -1 (excluding seq 0 user/message)')

  // Case B: oldEvents.length === 0 while session.seq === 10 and fork succeeds with forkedEvents ending at seq 5.
  // effectiveCutSeq must use lastForkedSeq (5), NOT lastSeqOf(oldSession) (9).
  const envB = await startEnv({
    forkImpl: async (_opts, makeForked) => {
      const forkedId = makeForked()
      const dst = envB.agentMap.get(forkedId)
      dst.session.events.push(
        { type: 'user/message', seq: 0, time: 10, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'old' }] } },
        { type: 'turn/end', seq: 5, time: 15, data: { turn: 1, reason: { kind: 'completed' } } },
      )
      dst.session.seq = 6
      return { sessionId: forkedId }
    },
  })
  t.after(envB.stop)
  const botB = envB.rt.botOf('a')
  const dmB = envB.agentMap.get('dm-a')
  dmB.session.seq = 10 // snapshotEvents() is empty, simulating unavailable/unhydrated in-memory events
  dmB.status = 'running'
  envB.rt.live.set('dm-a', { turn: 2, since: 20, toolCount: 1, calls: new Set() })
  botB.tasks = [{
    id: 'k_leg_fork_events',
    title: 'Legacy Fork Events',
    brief: 'Old task',
    from: 'dm-a',
    sessionId: 'ses-leg-fe',
    segments: [],
    inheritedSegments: [{ sessionId: 'dm-a' }],
    status: 'running',
    startedAt: 10,
    updatedAt: 10,
  }]
  await envB.rt.handoffForeground(botB, 'dm-a', [])
  assert.equal(botB.tasks[0].inheritedSegments[0].throughSeq, 5, 'empty oldEvents with forkedEvents must seal at lastForkedSeq (5), not session.seq - 1 (9)')

  // Case C: oldEvents.length === 0 while session.seq === 10 and fork succeeds with inheritedEventCount === 6 (empty forkedEvents).
  const envC = await startEnv({
    forkImpl: async (_opts, makeForked) => {
      const forkedId = makeForked()
      envC.agentMap.get(forkedId).session.inheritedEventCount = 6
      return { sessionId: forkedId }
    },
  })
  t.after(envC.stop)
  const botC = envC.rt.botOf('a')
  const dmC = envC.agentMap.get('dm-a')
  dmC.session.seq = 10
  dmC.status = 'running'
  envC.rt.live.set('dm-a', { turn: 2, since: 20, toolCount: 1, calls: new Set() })
  botC.tasks = [{
    id: 'k_leg_fork_count',
    title: 'Legacy Fork Count',
    brief: 'Old task',
    from: 'dm-a',
    sessionId: 'ses-leg-fc',
    segments: [],
    inheritedSegments: [{ sessionId: 'dm-a' }],
    status: 'running',
    startedAt: 10,
    updatedAt: 10,
  }]
  await envC.rt.handoffForeground(botC, 'dm-a', [])
  assert.equal(botC.tasks[0].inheritedSegments[0].throughSeq, 5, 'empty oldEvents with forked inheritedEventCount must seal at inheritedEventCount - 1 (5)')

  // Case D: oldEvents.length === 0 while session.seq === 10 and fork fails (non-forked fallback) -> falls back to lastSeqOf (9).
  const envD = await startEnv({
    forkImpl: async () => { throw new Error('fork unavailable') },
  })
  t.after(envD.stop)
  const botD = envD.rt.botOf('a')
  const dmD = envD.agentMap.get('dm-a')
  dmD.session.seq = 10
  dmD.status = 'running'
  envD.rt.live.set('dm-a', { turn: 2, since: 20, toolCount: 1, calls: new Set() })
  botD.tasks = [{
    id: 'k_leg_nofork',
    title: 'Legacy NoFork',
    brief: 'Old task',
    from: 'dm-a',
    sessionId: 'ses-leg-nf',
    segments: [],
    inheritedSegments: [{ sessionId: 'dm-a' }],
    status: 'running',
    startedAt: 10,
    updatedAt: 10,
  }]
  await envD.rt.handoffForeground(botD, 'dm-a', [])
  assert.equal(botD.tasks[0].inheritedSegments[0].throughSeq, 9, 'non-forked handoff with empty oldEvents falls back to session.seq - 1 (9)')

  // Case E: null/empty-string session.seq must not coerce to 0 in lastSeqOf / openTaskPart.
  const envE = await startEnv({ forkImpl: async () => { throw new Error('fork unavailable') } })
  t.after(envE.stop)
  const dmE = envE.agentMap.get('dm-a')
  dmE.session.events.push(
    { type: 'user/message', seq: 0, time: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] } },
    { type: 'assistant/message', seq: 1, time: 2, data: { message: { role: 'assistant', content: [{ type: 'text', text: 'world' }] } } },
  )
  dmE.session.seq = null
  const taskNullSeq = await envE.rt.startTask('dm-a', { title: 'Null seq task', brief: 'Check coercion' }, execOf(dmE), { taskForkMaxEvents: 0 })
  assert.deepEqual(taskNullSeq.inheritedSegments, [{ sessionId: 'dm-a', throughSeq: 1 }], 'null session.seq must fall back to snapshotEvents instead of coercing to 0 (-1)')
})

test('completed task notices survive until the matching loaded result is opened', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  env.ctx.sessionController.page = async ({ address }) => ({
    records: (env.agentMap.get(address.sessionId)?.session.snapshotEvents() ?? []).map(event => ({ event })), hasMore: false,
  })
  await env.tool('task_start').execute({ title: 'Draft', brief: 'Write a draft' }, execOf(env.agentMap.get('dm-a')))
  const task = env.rt.botOf('a').tasks[0]
  await env.emit(task.sessionId, 'turn/start', { turn: 1 })
  await env.emit(task.sessionId, 'assistant/message', { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'I will check.' }] } })
  await env.emit(task.sessionId, 'assistant/message', { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'The draft. [file](docs/example.md)' }] } })
  const activePage = await env.callApi('bot-task-read', { botId: 'a', taskId: task.id })
  assert.equal(activePage.value.resultNotice, undefined)
  const realPage = env.ctx.sessionController.page
  let releasePage
  env.ctx.sessionController.page = async (...args) => { await new Promise(resolve => { releasePage = resolve }); return realPage(...args) }
  const staleRead = env.callApi('bot-task-read', { botId: 'a', taskId: task.id })
  await waitFor(() => releasePage !== undefined)
  await env.emit(task.sessionId, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await waitFor(() => env.deliveries.some(d => d.role === 'task-report'))
  releasePage()
  assert.equal((await staleRead).value.resultNotice, undefined)
  env.ctx.sessionController.page = realPage
  assert.equal(task.resultUnread, true)
  const notice = task.resultNotice
  assert.equal(JSON.parse(readFileSync(join(env.home, 'state.json'), 'utf8')).bots.a.tasks[0].resultUnread, true)
  const page = await env.callApi('bot-task-read', { botId: 'a', taskId: task.id })
  assert.equal(page.value.resultNotice, notice)
  assert.equal(page.value.items[page.value.resultIndex]?.text, 'The draft. [file](docs/example.md)')
  assert.equal(savedTeam(env).bots.a.tasks[0].resultSeq, task.resultSeq)
  const resultSeq = task.resultSeq
  delete task.resultSeq
  assert.equal((await env.callApi('bot-task-read', { botId: 'a', taskId: task.id })).value.resultIndex, -1)
  assert.equal(task.resultUnread, true)
  task.resultSeq = resultSeq
  const resultTurn = task.resultTurn
  task.resultTurn = 999
  assert.equal((await env.callApi('bot-task-read', { botId: 'a', taskId: task.id })).value.resultIndex, -1)
  assert.equal(task.resultUnread, true)
  task.resultTurn = resultTurn
  for (const change of [{ botId: 'b' }, { taskId: 'wrong' }, { roomId: 'wrong' }, { resultNotice: 'stale' }]) {
    const result = await env.callApi('bot-task-opened', { botId: 'a', taskId: task.id, roomId: null, resultNotice: notice, ...change })
    assert.equal(result.ok, false)
    assert.equal(task.resultUnread, true)
  }
  env.ctx.sessionController.page = async () => { throw new Error('failed to load') }
  assert.equal((await env.callApi('bot-task-read', { botId: 'a', taskId: task.id })).ok, false)
  assert.equal(task.resultUnread, true)
  const result = await env.callApi('bot-task-opened', { botId: 'a', taskId: task.id, roomId: null, resultNotice: notice })
  assert.equal(result.ok, true)
  assert.equal(task.resultUnread, false)
  assert.equal(JSON.parse(readFileSync(join(env.home, 'state.json'), 'utf8')).bots.a.tasks[0].resultUnread, false)
  assert.equal(task.ownerAcceptance, undefined)
})

test('browser only acknowledges the real final result in the matching group', async (t) => {
  const { chromium } = await import('playwright-core')
  const { build } = await import('esbuild')
  const { fileURLToPath } = await import('node:url')
  let browser
  try { browser = await chromium.launch({ headless: true, ...(process.env.BROWSER_EXECUTABLE_PATH ? { executablePath: process.env.BROWSER_EXECUTABLE_PATH } : { channel: 'chrome' }) }) } catch (error) {
    if (!process.env.CI && /not found|doesn't exist|not installed/i.test(error.message)) { t.skip('Chrome is required'); return }
    throw error
  }
  t.after(() => browser.close())
  const team = makeTeam({ rooms: {
    r1: { id: 'r1', name: 'Group', members: ['a'], admin: 'a', sessionId: 'room-1', sessions: { a: 'g-a' }, log: [], seen: {}, seq: 0, createdAt: 1 },
    r2: { id: 'r2', name: 'Other', members: ['a'], admin: 'a', sessionId: 'room-2', sessions: { a: 'g-a2' }, log: [], seen: {}, seq: 0, createdAt: 1 },
  } })
  const env = await startEnv({ team })
  t.after(env.stop)
  env.ctx.sessionController.page = async ({ address }) => ({ records: (env.agentMap.get(address.sessionId)?.session.snapshotEvents() ?? []).map(event => ({ event })), hasMore: false })
  const member = execOf(await env.rt.resolveAgent('g-a'))
  await env.tool('task_start').execute({ title: 'Target', brief: 'Write' }, member)
  const target = env.rt.botOf('a').tasks[0]
  await env.emit(target.sessionId, 'turn/start', { turn: 1 })
  await env.emit(target.sessionId, 'assistant/message', { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'I will check.\n'.repeat(100) }] } })
  await env.emit(target.sessionId, 'assistant/message', { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'Final result: done.' }] } })
  await env.emit(target.sessionId, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await waitFor(() => target.resultNotice !== undefined)
  await env.tool('task_start').execute({ title: 'Other', brief: 'Write' }, member)
  const other = env.rt.botOf('a').tasks.at(-1)
  await endDraft(env, other, 'Other result', 'completed')
  const { outputFiles } = await build({
    stdin: { resolveDir: fileURLToPath(new URL('..', import.meta.url)), contents: `import React from 'react'; import {createRoot} from 'react-dom/client'; import {TaskReaderView,TASKS_CSS} from './src/client/bot-tasks.js';
      let root; window.renderReader = (task, roomId) => { root?.unmount(); root=createRoot(document.getElementById('root')); root.render(React.createElement(TaskReaderView,{bot:{id:'a'},task,roomId,visible:true,actions:{readTask:(_b,id)=>window.readActual(id),openedTask:(_b,id,room,notice)=>window.openActual(id,room,notice)}})); }; document.head.appendChild(Object.assign(document.createElement('style'),{textContent:TASKS_CSS}));` },
    bundle: true, format: 'iife', platform: 'browser', write: false, logLevel: 'silent',
    plugins: [{ name: 'primitives', setup(b) {
      b.onResolve({ filter: /^@deepseek-ai\/dsh-client-ui-primitives$/ }, () => ({ path: 'mock', namespace: 'mock' }))
      b.onLoad({ filter: /.*/, namespace: 'mock' }, () => ({ contents: `import React from 'react'; export const MarkdownText=({text})=>React.createElement('div',null,text); export const FishLogo=()=>null,writeClipboard=()=>{},IconAgentPresetOutlineMedium=()=>null,IconArchiveOutlineMedium=()=>null,IconPersonalizationOutlineMedium=()=>null,IconSettingsOutlineMedium=()=>null,IconUserOutlineMedium=()=>null,IconDownloadOutlineRegular=()=>null,IconLoadingOutlineRegular=()=>null,RiskConfirmation=()=>null,Button=()=>null,ConnectionIndicator=()=>null,Modal=()=>null,Tooltip=()=>null,FileTypeIcon=()=>null,JsonBlock=()=>null,fileExtension=()=>'',fileSizeText=()=>'',projectUserText=()=>'';`, resolveDir: fileURLToPath(new URL('..', import.meta.url)) }))
    } }],
  })
  const page = await browser.newPage({ viewport: { width: 800, height: 600 } })
  await page.setContent('<div id="root" style="height:220px;width:300px"></div>')
  await page.exposeFunction('readActual', async id => (await env.callApi('bot-task-read', { botId: 'a', taskId: id })).value)
  const attempts = []
  await page.exposeFunction('openActual', async (id, roomId, resultNotice) => {
    attempts.push({ id, roomId })
    const res = await env.callApi('bot-task-opened', { botId: 'a', taskId: id, roomId, resultNotice })
    if (!res.ok) throw new Error('wrong task scope')
    return true
  })
  await page.addScriptTag({ content: outputFiles[0].text })
  const view = task => ({ id: task.id, title: task.title, status: task.status, resultUnread: task.resultUnread, resultNotice: task.resultNotice })
  await page.evaluate(({ task }) => window.renderReader(task, 'r1'), { task: view(other) })
  await page.getByText('Other result').waitFor()
  await waitFor(() => other.resultUnread === false)
  assert.equal(other.resultUnread, false)
  assert.equal(target.resultUnread, true)
  await page.evaluate(({ task }) => window.renderReader(task, 'r2'), { task: view(target) })
  await page.getByText('Final result: done.').waitFor({ state: 'attached' })
  await page.locator('.bt-tread-scroll').evaluate(el => { el.scrollTop = el.scrollHeight })
  await waitFor(() => attempts.some(call => call.id === target.id && call.roomId === 'r2'))
  assert.ok(attempts.some(call => call.id === target.id && call.roomId === 'r2'))
  assert.equal(target.resultUnread, true)
  await page.evaluate(({ task }) => window.renderReader(task, 'r1'), { task: view(target) })
  await page.getByText('Final result: done.').waitFor({ state: 'attached' })
  await page.waitForTimeout(200)
  assert.equal(target.resultUnread, true, 'visible interim message must not clear the light')
  assert.equal(attempts.some(call => call.id === target.id && call.roomId === 'r1'), false)
  await page.locator('.bt-tread-scroll').evaluate(el => { el.scrollTop = el.scrollHeight })
  await waitFor(() => target.resultUnread === false)
  assert.equal(target.resultUnread, false)
})

test('an empty cutoff exposes its actual result notice without marking it accepted', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  env.ctx.sessionController.page = async ({ address }) => ({ records: (env.agentMap.get(address.sessionId)?.session.snapshotEvents() ?? []).map(event => ({ event })), hasMore: false })
  await env.tool('task_start').execute({ title: 'Empty result', brief: 'Write' }, execOf(env.agentMap.get('dm-a')))
  const task = env.rt.botOf('a').tasks[0]
  await env.emit(task.sessionId, 'turn/start', { turn: 1 })
  await env.emit(task.sessionId, 'turn/end', { turn: 1, reason: { kind: 'max-tokens' } })
  await waitFor(() => env.deliveries.some(d => d.role === 'task-report'))
  assert.equal(task.resultNoReply, true)
  const page = await env.callApi('bot-task-read', { botId: 'a', taskId: task.id })
  assert.equal(page.value.resultNoReply, true)
  assert.match(task.summary, /cut off.*before it wrote anything/i)
  assert.equal(task.needsFollowUp, true)
  assert.equal(task.ownerAcceptance, undefined)
  assert.match(await env.tool('task_accept').execute({ task: task.id, resultNotice: task.resultNotice, evidence: 'Checked the run.' },
    execOf(env.agentMap.get('dm-a'))), /No matching reviewable result/)
  assert.equal(savedTeam(env).bots.a.tasks[0].needsFollowUp, true)
})

test('group result acknowledgements require the owning room and member', async (t) => {
  const team = makeTeam({ rooms: {
    r1: { id: 'r1', name: 'Group', members: ['a'], admin: 'a', sessionId: 'room-1', sessions: { a: 'g-a' }, log: [], seen: {}, seq: 0, createdAt: 1 },
    r2: { id: 'r2', name: 'Other', members: ['a'], admin: 'a', sessionId: 'room-2', sessions: { a: 'g-a2' }, log: [], seen: {}, seq: 0, createdAt: 1 },
  } })
  team.bots.a.tasks = [{ id: 'k_group', title: 'Group result', roomId: 'r1', status: 'completed', sessionId: 'task-group', resultNotice: 'group-notice', resultUnread: true }]
  const env = await startEnv({ team })
  t.after(env.stop)
  const task = env.rt.botOf('a').tasks[0]
  const body = { botId: 'a', taskId: task.id, resultNotice: 'group-notice' }
  for (const roomId of [null, 'r2']) {
    assert.equal((await env.callApi('bot-task-opened', { ...body, roomId })).ok, false)
    assert.equal(task.resultUnread, true)
  }
  assert.equal((await env.callApi('bot-task-opened', { ...body, roomId: 'r1' })).ok, true)
  assert.equal(task.resultUnread, false)
})

test('real store queue keeps newer changes when the opened-result save fails', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  const bot = env.rt.botOf('a')
  bot.tasks = [{ id: 'k_race', title: 'Race', status: 'completed', sessionId: 'race', resultNotice: 'notice', resultUnread: true }]
  await env.rt.save({ required: true })
  const promises = (await import('node:fs/promises')).default
  const rename = promises.rename
  let failed = false
  promises.rename = async (from, to) => {
    if (!failed && to === join(env.home, 'state.json')) {
      failed = true
      throw Object.assign(new Error('fixture blocked state rename'), { code: 'EIO' })
    }
    return rename(from, to)
  }
  syncBuiltinESMExports()
  t.after(() => { promises.rename = rename; syncBuiltinESMExports() })
  const save = env.rt.save
  let nextSave
  env.rt.save = options => {
    const first = save(options)
    bot.name = 'Newer name'
    nextSave = save({ required: true })
    return first
  }
  const result = await env.callApi('bot-task-opened', { botId: 'a', taskId: 'k_race', roomId: null, resultNotice: 'notice' })
  await nextSave
  env.rt.save = save
  promises.rename = rename
  syncBuiltinESMExports()
  assert.equal(result.ok, false)
  assert.equal(failed, true)
  const stored = JSON.parse(readFileSync(join(env.home, 'state.json'), 'utf8')).bots.a
  assert.equal(stored.name, 'Newer name')
  assert.equal(stored.tasks[0].resultUnread, false, 'another queued save may truthfully persist an already opened result')
  assert.equal(stored.tasks[0].ownerAcceptance, undefined)
  assert.equal((await env.callApi('bot-task-opened', { botId: 'a', taskId: 'k_race', roomId: null, resultNotice: 'notice' })).ok, true)
})

test('task approval keeps its exact task association in the scoped waiting snapshot', async t => {
  const env = await startEnv()
  t.after(env.stop)
  const parent = env.agentMap.get('dm-a')
  const bot = env.rt.botOf('a')
  const [request] = env.ctx.listeners.get('approval/request')
  const receipts = []
  env.rt.onApproval((kind, entry) => { if (kind === 'settled') receipts.push(entry) })
  const fake = { title: 'Synthetic approval receipt', brief: 'Approval fixture only; no operation exists.' }
  await env.tool('task_start').execute(fake, execOf(parent, 'a'))
  await env.tool('task_start').execute(fake, execOf(parent, 'b'))
  const [origin, sibling] = bot.tasks
  assert.notEqual(origin.id, sibling.id)
  const old = origin.sessionId
  const current = 'synthetic-part-two'
  pushThreadPart(bot, old, current, { sessionId: old, endedAt: Date.now() })
  await env.rt.save()
  assert.equal(env.rt.taskOwners.get(current)?.taskId, origin.id)
  assert.equal(env.rt.taskOwners.has(old), false)

  const guard = new AbortController()
  t.after(() => guard.abort())
  const fallback = () => assert.fail('a background request must use the DS Bot card')
  const ask = async (sid, spoofedTaskId) => {
    const { agent } = await env.ctx.sessionController.resolveAgent(sid)
    return { verdict: request({ agent, taskId: spoofedTaskId, toolName: 'synthetic-receipt-only',
      reason: 'Synthetic approval; no executable operation', signal: guard.signal }, fallback) }
  }
  const a = await ask(current, sibling.id)
  const b = await ask(sibling.sessionId, origin.id)
  let siblingVerdict
  void b.verdict.then(value => { siblingVerdict = value })
  const cards = env.rt.approvalsView()
  const originCard = cards.find(card => card.sessionId === current)
  const siblingCard = cards.find(card => card.sessionId === sibling.sessionId)
  assert.equal(originCard.taskId, origin.id)
  assert.equal(siblingCard.taskId, sibling.id)
  assert.notEqual(originCard.id, siblingCard.id)
  assert.equal(origin.status, 'waiting_approval')
  assert.equal(sibling.status, 'waiting_approval')
  const before = env.deliveries.length
  const { clientTools } = await import('../src/host/mcp-server.js')
  const mcp = clientTools(env.rt, { bots: ['a'], rooms: [] })
  await assert.rejects(mcp('approval-answer', { id: originCard.id, choice: 'allow' }), /Unknown tool/)
  assert.equal(receipts.length, 0)
  const outOfScope = clientTools(env.rt, { bots: ['b'], rooms: [] })
  assert.deepEqual((await outOfScope('list_waiting', { botId: 'a', taskId: origin.id })).waiting, [])
  const open = await mcp('list_waiting', { taskId: sibling.id })
  assert.deepEqual(open.waiting.filter(item => item.kind === 'approval').map(item => item.id).sort(), cards.map(card => card.id).sort())

  assert.equal((await env.callApi('approval-answer', { id: originCard.id, choice: 'allow', taskId: sibling.id })).ok, true)
  assert.equal(await a.verdict, 'allowed-once')
  assert.deepEqual(receipts, [{ id: originCard.id, taskId: origin.id, outcome: 'allowed-once' }])
  assert.equal(origin.status, 'running')
  assert.equal(sibling.status, 'waiting_approval')
  assert.equal(siblingVerdict, undefined)
  assert.deepEqual(env.rt.approvalsView().map(c => c.id), [siblingCard.id])
  assert.equal((await env.callApi('approval-answer', { id: originCard.id, choice: 'allow' })).error.code, 'bot/stale')
  assert.equal(env.deliveries.length, before, 'receipt must not message the Bot, a group or either task')
  assert.equal(open.waiting.find(card => card.id === originCard.id)?.taskId, origin.id)
  assert.equal(open.waiting.find(card => card.id === siblingCard.id)?.taskId, sibling.id)
  const after = await mcp('list_waiting')
  assert.deepEqual(after.waiting.map(card => [card.id, card.taskId]), [[siblingCard.id, sibling.id]])
  assert.equal(Object.hasOwn(after, 'receipts'), false)
  guard.abort()
  assert.equal(await b.verdict, 'cancelled')
})

for (const api of ['openai-responses', 'openai-completions']) test(`real DS Bot task fork through real DSH serializer: ${api} metered affinity and scope`, async (t) => {
  const { Context } = await import('@deepseek-ai/cordis')
  const llm = await import('@deepseek-ai/dsh-llm')
  const pi = await import('@deepseek-ai/dsh-llm-pi-ai')
  const sessions = await import('@deepseek-ai/dsh-session')
  const root = new Context()
  t.after(() => root.fiber.dispose())
  root.plugin(llm.LlmRuntime)
  root.plugin(sessions.default)
  let account = 'fixture-A'
  root.provide('credentials', { resolve: async () => ({ value: account }) })
  const relay = 'http://127.0.0.1:31001/v1'
  const config = (api, cacheRetention, baseURL = 'https://api.openai.com/v1') => ({ api, baseURL, cacheRetention, apiKeyEnv: 'INERT_FIXTURE', models: [{ id: 'fixture-model' }] })
  root.plugin(pi, { providers: {
    'openai-metered': config(api, 'short'),
    'second-meter': config(api, 'short'),
    'unrelated-gateway': config(api, 'short', 'https://gateway.invalid/v1'),
    'override-off': { ...config(api, 'short'), compat: { promptCacheKeyMode: 'disabled' } },
    'openai-chatgpt': config('openai-responses', 'short', relay),
    'metered-disabled': config(api, 'none'),
  } })
  await new Promise(resolve => setImmediate(resolve))
  for (const sid of ['dm-a', 'dm-b']) root.sessions.create(sid)
  const env = await startEnv({ forkImpl: ({ sessionId }, make) => {
    const id = make()
    assert.equal(root.sessions.fork(sessionId, undefined, id).id, id)
    return { sessionId: id }
  } })
  t.after(env.stop)
  const { installRelayAffinity } = await import('../src/host/chatgpt.js')
  const { previewRequest } = await import('../../app/src/chatgpt-relay.mjs')
  const bridge = { ...env.rt, ctx: root }
  installRelayAffinity(bridge, () => relay)
  env.rt.pinMeteredFork = (...args) => bridge.pinMeteredFork?.(...args)
  const meter = env.ctx.listeners.get('llm/stream').find(listener => /tags\.get/.test(String(listener)))
  root.on('llm/stream', meter)
  const local = []
  class NativeStub extends llm.LlmAdapter {
    async resolveModel(p, id) { return { provider: p, id, name: id, inputModalities: ['text'] } }
    async *stream(options) { local.push(options.sessionId); yield { type: 'finish', reason: { kind: 'stop' } } }
  }
  root.llm.registerAdapter(['local-codex-cli'], new NativeStub())
  const requests = []
  const captured = []
  const scopes = []
  const old = globalThis.fetch
  t.after(() => { globalThis.fetch = old })
  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init)
    const body = await req.json()
    captured.push({ body, headers: Object.fromEntries(req.headers) })
    const rootHint = req.headers.get('x-ds-bot-cache-root')
    const toRelay = req.url.startsWith(relay + '/')
    const forwarded = toRelay ? previewRequest(body, { cacheRoot: rootHint }) : body
    requests.push({ adapterKey: body.prompt_cache_key ?? null, forwardedKey: forwarded.prompt_cache_key ?? null, rootHint })
    const data = body.messages ? 'data: [DONE]\n\n' : 'data: ' + JSON.stringify({ type: 'response.completed', response: { id: 'fixture', status: 'completed', output: [], usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } } }) + '\n\n'
    return new Response(data, { headers: { 'content-type': 'text/event-stream' } })
  }
  root.on('llm-pi-ai/request-headers', (request, _headers, next) => { scopes.push(request.sessionId); return next() })
  const send = async (provider, sid) => {
    const n = requests.length
    let last
    for await (const chunk of root.llm.stream({ provider, model: 'fixture-model', sessionId: sid, system: 'Fixed synthetic prefix.', messages: [llm.createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })] })) last = chunk
    assert.equal(requests.length, n + 1, `${provider}: ${JSON.stringify(last?.reason)}`)
    assert.equal(scopes.at(-1), sid, 'public DSH routing and authorization hooks must see the real child')
    return requests.at(-1)
  }
  for (const id of ['dm-a', 'dm-b']) assert.equal((await send('openai-metered', id)).adapterKey, id)
  for (const bot of ['a', 'b']) {
    const parent = 'dm-' + bot
    const result = await env.tool('task_start').execute({ title: 'Fixture task', brief: 'Record a synthetic observation.' }, execOf(env.agentMap.get(parent)))
    assert.match(result, /full chat context/)
    const child = env.rt.botOf(bot).tasks[0].sessionId
    assert.ok(root.sessions.get(child))
    assert.equal(env.rt.forkCacheRoot(child), parent)
  }
  for (const b of ['a', 'b']) {
    const parent = 'dm-' + b
    const child = env.rt.botOf(b).tasks[0].sessionId
    assert.deepEqual(await send('openai-chatgpt', parent), { adapterKey: parent, forwardedKey: parent, rootHint: null })
    assert.deepEqual(await send('openai-chatgpt', child), { adapterKey: child, forwardedKey: parent, rootHint: parent })
    const base = await send('second-meter', child)
    assert.equal(base.adapterKey, child, 'another named provider is not the fork route')
    const baseline = captured.at(-1)
    const metered = await send('openai-metered', child)
    const expected = process.env.FIXTURE_UNPATCHED ? child : parent
    assert.deepEqual(metered, { adapterKey: expected, forwardedKey: expected, rootHint: null })
    const actual = captured.at(-1)
    assert.deepEqual(actual.headers, baseline.headers, 'all serialized headers match the ordinary child')
    assert.deepEqual({ ...actual.body, prompt_cache_key: child }, baseline.body, 'only cache key changed')
    assert.ok(!Object.values(actual.headers).includes(parent))
    const beforeOff = requests.length
    let refused
    for await (const chunk of root.llm.stream({ provider: 'override-off', model: 'fixture-model', sessionId: child, messages: [] })) refused = chunk
    assert.equal(refused.reason.failure.code, 'INVALID_CONFIG', 'pinned DSH does not expose this SDK compat knob')
    assert.equal(requests.length, beforeOff, 'unsupported opt-out must never send')
    assert.notEqual((await send('unrelated-gateway', child)).adapterKey, parent)
    account = 'fixture-B'
    assert.equal((await send('openai-metered', child)).adapterKey, child, 'credential rotation fails closed')
    account = 'fixture-A'
    assert.deepEqual(await send('metered-disabled', child), { adapterKey: null, forwardedKey: null, rootHint: null })
  }
  const bot = env.rt.botOf('a')
  const child = bot.tasks[0].sessionId
  await send('openai-metered', child)
  // The user-facing task tool forbids nested tasks; verify lineage through the production part fork itself.
  const nested = await env.rt.openTaskPart(bot, child, { id: 'nested-fixture', title: 'Nested fixture', status: 'running', startedAt: Date.now(), updatedAt: Date.now() })
  assert.ok(root.sessions.get(nested.sessionId))
  assert.equal(env.rt.forkCacheRoot(nested.sessionId), 'dm-a')
  assert.equal((await send('openai-metered', nested.sessionId)).adapterKey, process.env.FIXTURE_UNPATCHED ? nested.sessionId : 'dm-a')
  const fresh = await env.rt.openTaskPart(bot, child, { id: 'fresh-fixture', title: 'Fresh fixture' }, { fork: false })
  assert.equal(env.rt.forkCacheRoot(fresh.sessionId), undefined)
  assert.equal((await send('openai-metered', fresh.sessionId)).adapterKey, fresh.sessionId)
  const namedRoot = env.rt.botOf('b').sessionId
  assert.equal((await send('second-meter', namedRoot)).adapterKey, namedRoot)
  const named = await env.rt.openTaskPart(env.rt.botOf('b'), namedRoot, { id: 'named-fixture', title: 'Named fixture', status: 'running' })
  assert.equal((await send('second-meter', named.sessionId)).adapterKey, process.env.FIXTURE_UNPATCHED ? named.sessionId : namedRoot)
  assert.equal((await send('openai-metered', named.sessionId)).adapterKey, named.sessionId)
  const count = requests.length
  for await (const chunk of root.llm.stream({ provider: 'local-codex-cli', model: 'fixture-model', sessionId: child, messages: [] })) void chunk
  assert.deepEqual(local, [child])
  assert.equal(requests.length, count)
  const { DatabaseSync } = await import('node:sqlite')
  let owner
  await waitFor(() => {
    if (!existsSync(join(env.home, 'usage.sqlite'))) return false
    const db = new DatabaseSync(join(env.home, 'usage.sqlite'), { readOnly: true })
    try { owner = db.prepare('SELECT owner FROM owners WHERE session = ?').get(child)?.owner } finally { db.close() }
    return owner === 'a'
  })
  assert.equal(owner, 'a', 'usage journal retains the actual child session')
  assert.equal(previewRequest({ input: [] }, { cacheRoot: 'parent' }).prompt_cache_key, undefined)
})

async function workerEnv(t) {
  const env = await startEnv()
  t.after(env.stop)
  const { ctx, rt } = env
  const bot = rt.botOf('a')
  const model = 'openai-chatgpt/gpt-6.3-astra'
  Object.assign(bot, { model: 'mock/parent', appliedModel: 'mock/parent', effort: 'low', appliedEffort: 'low' })
  Object.assign(ctx.llm, {
    listProviders: () => [{ id: 'mock' }, { id: 'openai-chatgpt' }],
    listModels: async provider => provider === 'mock' ? [{ id: 'parent' }] : [{ id: 'gpt-6.3-astra' }, { id: 'gpt-6.3-astra-dsbot-fast' }],
    resolveModelInfo: async () => ({ reasoning: { efforts: ['low', 'high', 'persistent'].map(id => ({ id })) } }),
  })
  rt.missingKeys = async () => new Set()
  rt.dropCatalog()
  const selections = []
  ctx.sessionController.selectModel = async ({ sessionId, ...selected }) => {
    selections.push({ sessionId, ...selected })
    return { selected }
  }
  const start = args => env.tool('task_start').execute({ title: 'Worker', brief: 'Test only', ...args }, execOf(env.agentMap.get('dm-a')))
  return { ...env, bot, model, selections, start }
}

test('worker override pins only the fork, including reapply, without changing parent or cache root', async t => {
  const { rt, bot, model, selections, start } = await workerEnv(t)
  assert.match(await start({ model, effort: 'high' }), /Started background task/)
  const task = bot.tasks.at(-1)
  const expected = { sessionId: task.sessionId, provider: 'openai-chatgpt', model: 'gpt-6.3-astra', reasoningEffort: 'high' }
  assert.deepEqual(selections, [expected])
  assert.deepEqual(task.workerRoute, { ref: model, effort: 'high' })
  assert.equal(task.cacheAffinity.root, 'dm-a')
  await rt.applyModel(bot, { force: true })
  assert.deepEqual(selections.filter(s => s.sessionId === task.sessionId), [expected])
  await rt.reapplyModel(bot, task.sessionId)
  assert.deepEqual(selections.at(-1), expected)
  assert.deepEqual([bot.model, bot.effort, bot.appliedModel, bot.appliedEffort], ['mock/parent', 'low', 'mock/parent', 'low'])
})

test('worker overrides allow effort alone or Fast alone; omission inherits as before', async t => {
  const { model, selections, start, bot } = await workerEnv(t)
  for (const args of [{ effort: 'high' }, { model: `${model}-dsbot-fast` }, {}]) assert.match(await start(args), /Started background task/)
  assert.deepEqual(selections.map(s => [s.model, s.reasoningEffort]), [['parent', 'high'], ['gpt-6.3-astra-dsbot-fast', undefined], ['parent', 'low']])
  assert.equal(bot.tasks.at(-1).workerRoute, undefined)
})

test('worker and regular Bot reject Persistent even if advertised; no unsupported or CLI fallback', async t => {
  const { rt, bot, model, start, selections, forkedCalls } = await workerEnv(t)
  await assert.rejects(rt.resolveEffort(model, 'persistent'), /native Codex/)
  assert.deepEqual((await rt.reasoningOf(model)).efforts.map(e => e.id), ['low', 'high'])
  assert.match(await start({ model, effort: 'Persistent' }), /native Codex/)
  assert.match(await start({ model, effort: 'max' }), /not available/)
  assert.match(await start({ model: 'mock/missing' }), /not available/)
  assert.match(await start({ model: 'local-codex-cli/default' }), /local CLI/)
  bot.model = 'local-codex-cli/default'
  assert.match(await start({ model }), /local CLI/)
  assert.deepEqual(selections, [])
  assert.deepEqual(forkedCalls, [])
})

test('worker rejects a downgraded selection and archives the unused session', async t => {
  const { ctx, start, model, bot, archivedSessions, deliveries } = await workerEnv(t)
  ctx.sessionController.selectModel = async () => ({ selected: { provider: 'openai-chatgpt', model: 'gpt-6.3-astra' } })
  assert.match(await start({ model, effort: 'high' }), /No fallback/)
  assert.equal(archivedSessions.length, 1)
  assert.equal(bot.tasks?.length ?? 0, 0)
  assert.equal(deliveries.length, 0)
})

test('worker stream refuses drift and Persistent before dispatch and never adopts a quota peer', async t => {
  const { ctx, bot, model, start } = await workerEnv(t)
  assert.match(await start({ model, effort: 'high' }), /Started background task/)
  const sessionId = bot.tasks.at(-1).sessionId
  const calls = []
  const invoke = async patch => {
    const options = { sessionId, provider: 'openai-chatgpt', model: 'gpt-6.3-astra', reasoningEffort: 'high', messages: [], ...patch }
    const chain = ctx.listeners.get('llm/stream') ?? []
    const run = i => i < chain.length ? chain[i](options, () => run(i + 1)) : (async function* () {
      calls.push(options)
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA_EXCEEDED' } } }
    })()
    return (await Array.fromAsync(run(0))).at(-1).reason.failure
  }
  assert.match((await invoke({ reasoningEffort: 'persistent', sessionId: 'dm-a' })).message, /native Codex/)
  assert.match((await invoke({ reasoningEffort: undefined })).message, /No fallback/)
  assert.match((await invoke({ provider: 'mock', model: 'parent' })).message, /No fallback/)
  assert.equal(calls.length, 0)
  assert.equal((await invoke({})).code, 'QUOTA_EXCEEDED')
  assert.equal(calls.length, 1)
  assert.equal(bot.model, 'mock/parent')
})

test('only a native Codex parent can pin an independent Astra Persistent worker', async t => {
  const { rt, ctx, bot, agentMap, start, selections, presetApplies, forkedCalls, tool } = await workerEnv(t)
  const provider = 'local-codex-cli'
  const model = `${provider}/gpt-6.3-astra`
  const request = { model, effort: 'persistent' }
  const parent = agentMap.get('dm-a')
  bot.permission = 'read-only'
  rt.isLocalAgentAvailable = route => route === provider
  rt.localAgentModels = async () => [{ id: 'gpt-6.3-astra' }]
  assert.match(await start(request), /native Codex parent/)
  bot.model = bot.appliedModel = `${provider}/default`
  parent.session.requestHeader = () => ({ config: { provider: 'local-grok-cli' } })
  assert.match(await start(request), /native Codex parent/)
  parent.session.requestHeader = () => ({ config: { provider, model: 'default' } })
  assert.match(await start({ model: 'local-grok-cli/default', effort: 'persistent' }), /local CLI/)
  assert.match(await start({ model, effort: 'high' }), /local CLI/)
  assert.deepEqual(selections, [])
  assert.match(await start(request), /does not advertise/)
  rt.localAgentModels = async route => {
    assert.equal(route, provider)
    return [{ id: 'gpt-6.3-astra', reasoning: { efforts: [{ id: 'persistent' }] } }]
  }
  let forks = 0
  rt.localAgentSupportsFork = () => true
  rt.forkLocalAgentSession = () => { forks++ }
  assert.match(await start(request), /Started background task/)
  const task = bot.tasks.at(-1)
  const expected = { sessionId: task.sessionId, provider, model: 'gpt-6.3-astra', reasoningEffort: 'persistent' }
  assert.deepEqual(task.workerRoute, { ref: model, effort: 'persistent' })
  assert.notEqual(task.sessionId, parent.id)
  assert.equal(forks, 0)
  assert.deepEqual(forkedCalls, [])
  assert.ok(presetApplies.some(p => p.sessionId === task.sessionId && p.preset === 'read-only'))
  await rt.reapplyModel(bot, task.sessionId)
  const stream = async reasoningEffort => {
    const chain = ctx.listeners.get('llm/stream') ?? []
    const opts = { ...expected, reasoningEffort, messages: [] }
    const run = i => i < chain.length ? chain[i](opts, () => run(i + 1)) : (async function* () {
      yield { type: 'finish', reason: { kind: 'stop' } }
    })()
    return (await Array.fromAsync(run(0))).at(-1).reason
  }
  assert.equal((await stream('persistent')).kind, 'stop')
  assert.equal((await stream('high')).failure.code, 'INVALID_REQUEST')
  assert.deepEqual(selections, [expected, expected])
  assert.deepEqual([bot.model, bot.appliedModel, bot.effort], [`${provider}/default`, `${provider}/default`, 'low'])
  await tool('task_stop').execute({ task: task.id }, execOf(parent))
  assert.equal(task.status, 'stopped')
  assert.deepEqual(parent.cancelled, [])
})
