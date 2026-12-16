import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { validateHeaderValue } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRunCoordinator } from '../src/host/api/runs.js'
import { createApiRoutes } from '../src/host/api/routes.js'

function harness(t) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-api-boundary-'))
  const listeners = new Map()
  const bot = { id: 'b', name: 'Bot' }
  const principal = { keyId: 'fixture', name: 'Review', hasScope: () => true, canAccessBot: () => true, assertBotAccess: () => ({ ok: true }) }
  let requestId
  let released = 0
  let tasks = 0
  const rt = {
    home, ctx: { on: (name, fn) => { listeners.set(name, fn); return () => listeners.delete(name) } },
    state: { questions: {}, views: {}, secretRequests: {} }, own: (o, k) => o?.[k],
    botOf: () => bot, roomOf: () => undefined, groupOwners: new Map(), live: new Map(),
    chatOf: () => 's', sendUser: async input => { requestId = input.requestId },
    startTask: async () => { tasks++; return { id: 'task', sessionId: 'task-s' } },
    mobileEndpoint: async () => ({ bytes: Buffer.from('report').toString('base64'), name: '报告.pdf' }),
  }
  const auth = { acquireRunSlot: () => ({ ok: true, release: () => released++ }) }
  let runs = createRunCoordinator(rt, auth)
  runs.attachListeners()
  t.after(() => { runs.dispose(); rmSync(home, { recursive: true, force: true }) })
  let seq = 0
  const emit = (type, data) => listeners.get('session/event')({ id: 's' }, { type, data, seq: ++seq })
  return {
    rt, principal, bot, auth, emit,
    get runs() { return runs },
    get released() { return released },
    get tasks() { return tasks },
    start: options => runs.startBotRun({ principal, bot, text: 'request', ...options }),
    admit: () => emit('user/message', { source: { kind: 'user', rpcId: requestId }, content: [{ type: 'text', text: 'request' }] }),
    stream: text => listeners.get('agent/assistant-stream')({ agent: { id: 's' }, frame: { type: 'chunk', chunk: { type: 'text-delta', text } } }),
    restart: () => { runs.dispose(); runs = createRunCoordinator(rt, auth); runs.attachListeners() },
  }
}

test('a queued API run ignores previous turn output and completes only after its own admission', async t => {
  const h = harness(t)
  const { run } = await h.start()
  const events = []
  h.runs.subscribeRun(run.runId, entry => events.push(entry))
  h.emit('turn/start', { turn: 7 })
  h.stream('previous turn')
  h.emit('assistant/message', { message: { content: [{ type: 'text', text: 'previous turn' }] } })
  h.emit('deliverables/presented', { files: [{ path: 'old.pdf' }] })
  h.emit('turn/end', { turn: 7, reason: { kind: 'completed' } })
  const queued = h.runs.getRunForPrincipal(run.runId, h.principal).run
  assert.equal(queued.status, 'queued')
  assert.equal(queued.output.text, '')
  assert.deepEqual(queued.output.deliverables, [])
  assert.equal(events.length, 0)
  assert.equal(h.released, 0)
  // DSH starts a turn before it admits that turn's user message.
  h.emit('turn/start', { turn: 8 })
  h.admit()
  h.emit('turn/end', { turn: 7, reason: { kind: 'completed' } })
  assert.equal(h.released, 0)
  h.stream('own reply')
  h.emit('assistant/message', { message: { content: [{ type: 'text', text: 'own reply' }] } })
  h.emit('turn/end', { turn: 8, reason: { kind: 'completed' } })
  const done = await h.runs.waitForRun(run.runId, 0)
  assert.equal(done.status, 'completed')
  assert.equal(done.output.text, 'own reply')
  assert.equal(h.released, 1)
  assert.equal(events.filter(entry => entry.event === 'run.started').length, 1)
  assert.deepEqual(events.filter(entry => entry.event === 'delta').map(entry => entry.data.text), ['own reply'])
})

test('task attachments are refused before starting work, including attachments-only input', async t => {
  const h = harness(t)
  for (const text of ['analyze image', '']) {
    await assert.rejects(h.start({ text, mode: 'task', attachments: [{ id: 'upload', block: { type: 'image' } }] }), { status: 400, code: 'api/task-attachments-unsupported' })
  }
  assert.equal(h.tasks, 0)
  assert.deepEqual(h.runs.listRunsForPrincipal(h.principal), [])
})

test('retained deliverables remain downloadable with Unicode filenames after a restart', async t => {
  const h = harness(t)
  const { run } = await h.start()
  h.emit('turn/start', { turn: 1 })
  h.admit()
  h.emit('deliverables/presented', { files: [{ path: 'report.pdf', name: '报告.pdf' }] })
  h.emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const fileRef = (await h.runs.waitForRun(run.runId, 0)).output.deliverables[0].fileRef
  h.restart()
  assert.equal(h.runs.getFileDescriptor(fileRef).botId, 'b')
  const routes = createApiRoutes(h.rt, { auth: h.auth, runs: h.runs, sseClients: new Set() })
  t.after(() => routes.dispose())
  const response = {
    writeHead(status, headers) {
      for (const [name, value] of Object.entries(headers)) validateHeaderValue(name, value)
      this.status = status
      this.headers = headers
    },
    end(data) { this.data = data },
  }
  const url = new URL(`http://localhost/v1/files/${fileRef}`)
  await routes.handleV1({ method: 'GET', headers: {} }, response, url, h.principal, {})
  assert.equal(response.status, 200)
  assert.equal(response.data.toString(), 'report')
  assert.match(response.headers['content-disposition'], /filename="__\.pdf"/)
  assert.ok(response.headers['content-disposition'].includes(`filename*=UTF-8''${encodeURIComponent('报告.pdf')}`))
  await assert.rejects(routes.handleV1({ method: 'GET', headers: {} }, response, url,
    { ...h.principal, assertBotAccess: () => ({ ok: false, status: 403, code: 'forbidden', message: 'Not allowed' }) }, {}), { status: 403 })
})
