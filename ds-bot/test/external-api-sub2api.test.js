import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createApiAuth } from '../src/host/api/auth.js'
import { sendError } from '../src/host/api/routes.js'
import { createSub2ApiHandler, SUB2API_MODEL } from '../src/host/api/sub2api.js'

function fakeCodexScript() {
  return `
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const log = process.env.FAKE_CODEX_LOG
const write = value => process.stdout.write(JSON.stringify(value) + '\\n')
let threadId = 'thread-1'
createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line)
  if (message.id === undefined) return
  if (message.method === 'initialize') {
    write({ jsonrpc: '2.0', id: message.id, result: {} })
    return
  }
  if (message.method === 'thread/start' || message.method === 'thread/fork') {
    appendFileSync(log, JSON.stringify({ method: message.method, params: message.params, openaiKey: process.env.OPENAI_API_KEY ?? null, githubToken: process.env.GITHUB_TOKEN ?? null, awsSecret: process.env.AWS_SECRET_ACCESS_KEY ?? null, sshAuthSock: process.env.SSH_AUTH_SOCK ?? null }) + '\\n')
    threadId = message.method === 'thread/fork' ? 'fork-1' : 'thread-1'
    write({ jsonrpc: '2.0', id: message.id, result: { thread: { id: threadId } } })
    return
  }
  if (message.method === 'turn/start') {
    appendFileSync(log, JSON.stringify({ method: message.method, params: message.params }) + '\\n')
    write({ jsonrpc: '2.0', id: message.id, result: { turn: { id: 'turn-1' } } })
    setTimeout(() => {
      write({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId, itemId: 'a1', delta: 'hello ' } })
      write({ jsonrpc: '2.0', method: 'item/completed', params: { threadId, item: { id: 'a1', type: 'agentMessage', text: 'hello world' } } })
      write({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId, turn: { id: 'turn-1', status: 'completed' } } })
      setTimeout(() => process.exit(0), 10)
    }, 5)
    return
  }
  write({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'unexpected ' + message.method } })
})
`
}

async function setup(t) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-sub2api-'))
  const workspace = join(home, 'workspace')
  const script = join(home, 'fake-codex.mjs')
  const log = join(home, 'fake-codex-log.jsonl')
  writeFileSync(script, fakeCodexScript())
  const oldEnv = {
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    GITHUB_TOKEN: process.env.GITHUB_TOKEN,
    AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY,
    SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK,
  }
  process.env.OPENAI_API_KEY = 'sk-sub2api-test-should-not-leak'
  process.env.GITHUB_TOKEN = 'ghp-sub2api-test-should-not-leak'
  process.env.AWS_SECRET_ACCESS_KEY = 'aws-sub2api-test-should-not-leak'
  process.env.SSH_AUTH_SOCK = '/tmp/sub2api-ssh-agent.sock'
  t.after(() => {
    for (const [key, value] of Object.entries(oldEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  const launches = []
  const overrides = {
    workspace,
    executable: process.execPath,
    refreshSearchDirs: async () => {},
    findExecutable: () => process.execPath,
    spawnAgent: (executable, args, options = {}) => {
      launches.push([...args])
      return spawn(process.execPath, [script], {
        ...options,
        env: { ...options.env, FAKE_CODEX_LOG: log },
      })
    },
  }
  const handler = createSub2ApiHandler({ home, teamFolder: () => workspace }, overrides)
  const scopes = new Set(['read', 'message', 'sub2api'])
  const principal = { keyId: 'key-1', hasScope: scope => scopes.has(scope) }
  const server = createServer((req, res) => {
    void handler.handleSub2Api(req, res, new URL(req.url, 'http://127.0.0.1'), principal, {})
      .then(handled => { if (!handled) sendError(res, Object.assign(new Error('not found'), { status: 404, code: 'api/not-found' })) })
      .catch(error => sendError(res, error))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}/compat/sub2api/v1`
  t.after(async () => {
    handler.dispose()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const post = (path, body) => fetch(`${base}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  return { home, workspace, log, handler, principal, scopes, base, post, launches }
}

test('sub2api runs a stored Codex turn and forks it for previous_response_id', async t => {
  const h = await setup(t)
  const first = await (await h.post('/responses', { model: SUB2API_MODEL, input: 'Say hello' })).json()
  assert.equal(first.status, 'completed')
  assert.equal(first.output[0].content[0].text, 'hello world')
  assert.equal(first.usage, null)

  const secondResponse = await h.post('/responses', {
    model: `${SUB2API_MODEL}/gpt-test`,
    input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Continue' }] }],
    instructions: 'Answer tersely.',
    previous_response_id: first.id,
  })
  assert.equal(secondResponse.status, 200)
  const second = await secondResponse.json()
  assert.equal(second.previous_response_id, first.id)

  const lines = readFileSync(h.log, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(lines.map(line => line.method), ['thread/start', 'turn/start', 'thread/fork', 'turn/start'])
  assert.ok(h.launches[0].includes('shell_environment_policy.inherit="none"'))
  assert.equal(lines[0].params.sandbox, 'workspace-write')
  assert.equal(lines[0].params.approvalPolicy, 'never')
  assert.equal(lines[0].params.ephemeral, false)
  assert.equal(lines[0].params.cwd, h.workspace)
  assert.equal(lines[0].openaiKey, null)
  assert.equal(lines[0].githubToken, null)
  assert.equal(lines[0].awsSecret, null)
  assert.equal(lines[0].sshAuthSock, '/tmp/sub2api-ssh-agent.sock')
  assert.equal(lines[2].params.model, 'gpt-test')
  assert.equal(lines[2].params.developerInstructions, 'Answer tersely.')
  assert.equal(lines[2].params.threadId, 'thread-1')
  assert.equal(lines[2].params.lastTurnId, 'turn-1')
})

test('sub2api streams Responses events and rejects unsupported fields', async t => {
  const h = await setup(t)
  const response = await h.post('/responses', { model: SUB2API_MODEL, input: 'stream', stream: true })
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type'), /text\/event-stream/)
  const text = await response.text()
  assert.match(text, /event: response\.created/)
  assert.match(text, /"delta":"hello "/)
  assert.match(text, /event: response\.completed/)
  assert.match(text, /data: \[DONE\]/)
  const lines = readFileSync(h.log, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.equal(lines[0].params.ephemeral, false)

  const ephemeral = await h.post('/responses', { model: SUB2API_MODEL, input: 'ephemeral', store: false })
  assert.equal(ephemeral.status, 200)
  const afterEphemeral = readFileSync(h.log, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.equal(afterEphemeral.at(-2).params.ephemeral, true)

  const bad = await h.post('/responses', { model: SUB2API_MODEL, input: 'x', tools: [] })
  assert.equal(bad.status, 400)
  assert.match((await bad.json()).error.message, /Unsupported Sub2API field/)
})

test('sub2api requires its explicit high-risk scope', async t => {
  const h = await setup(t)
  h.scopes.delete('sub2api')
  const listed = await fetch(`${h.base}/models`)
  assert.equal(listed.status, 403)
  assert.match((await listed.json()).error.message, /sub2api/)
})

test('sub2api token scope is explicit and high-risk', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-sub2api-auth-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const auth = createApiAuth({ home, readOnly: () => undefined, botOf: () => undefined })
  assert.throws(
    () => auth.createToken({ name: 'codex', scopes: ['sub2api'], targetScope: 'selected' }),
    /approval, team:manage, support:admin, sub2api/,
  )
  const created = auth.createToken({ name: 'codex', scopes: ['sub2api'], targetScope: 'selected', confirmHighRisk: true })
  assert.deepEqual(created.meta.scopes, ['sub2api'])
  assert.match(created.token, /^dsb_live_/)
})
