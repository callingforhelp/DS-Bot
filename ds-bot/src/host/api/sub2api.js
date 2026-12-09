// Sub2API: an opt-in OpenAI Responses adapter that runs each request as one local
// Codex app-server turn. The child inherits Codex's own sign-in, never OPENAI_API_KEY.
// workspace-write confines writes; it is not a read-confidentiality boundary outside the workspace.
import { randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { httpError, readJsonBody, sendJson } from './routes.js'
import { ENGINES } from '../local-agents/engines.js'
import { cleanEnv, findEngineExecutable, refreshSearchDirs, spawnAgent, terminateChild } from '../local-agents/discover.js'
import { JsonRpcPeer, wireProcess } from '../local-agents/jsonrpc.js'

export const SUB2API_MODEL = 'sub2api/codex'
const PREFIX = '/compat/sub2api/v1/'
const STATE_FILE = 'api-sub2api-responses.json'
const MAX_ACTIVE = 4
const MAX_STORED = 500
const TURN_TIMEOUT_MS = 10 * 60_000
const OUTPUT_LIMIT = 4 * 1024 * 1024
const STDERR_LIMIT = 4096
const REQUEST_FIELDS = new Set(['model', 'input', 'stream', 'store', 'previous_response_id', 'instructions'])

// Sub2API prompts come from API clients, so the child gets a small runtime
// allowlist instead of the host process's incidental cloud keys and tokens.
// Proxy and certificate variables stay because many signed-in Codex installs
// need them to reach the network; this is minimization, not a security boundary.
const CHILD_ENV_KEEP = new Set([
  'HOME', 'PATH', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'TERM', 'COLORTERM',
  'TMPDIR', 'TMP', 'TEMP',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR',
  'CODEX_HOME', 'SSH_AUTH_SOCK', 'DBUS_SESSION_BUS_ADDRESS',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS', 'CURL_CA_BUNDLE', 'REQUESTS_CA_BUNDLE', 'GIT_SSL_CAINFO', 'NIX_SSL_CERT_FILE',
  'SYSTEMROOT', 'SYSTEMDRIVE', 'COMSPEC', 'PATHEXT', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
  'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'HOMEDRIVE', 'HOMEPATH', 'USERNAME', 'OS',
])

function keepChildEnvKey(key) {
  const upper = key.toUpperCase()
  return CHILD_ENV_KEEP.has(upper) || upper.startsWith('LC_')
}

function sub2ApiEnv() {
  return Object.fromEntries(Object.entries(cleanEnv()).filter(([key]) => keepChildEnvKey(key)))
}

function writeJsonAtomic(path, data) {
  mkdirSync(join(path, '..'), { recursive: true })
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  try { chmodSync(temp, 0o600) } catch { /* windows */ }
  renameSync(temp, path)
}

function readStore(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    return Array.isArray(parsed?.entries) ? parsed.entries.filter(entry => typeof entry?.id === 'string') : []
  } catch {
    return []
  }
}

function parseInput(body) {
  let text = body.input
  if (Array.isArray(text)) {
    text = text.map(message => {
      if (message?.role !== 'user' || (message.type !== undefined && message.type !== 'message')) {
        throw httpError(400, 'api/invalid', 'Sub2API accepts user text messages only')
      }
      if (typeof message.content === 'string') return message.content
      if (!Array.isArray(message.content)) throw httpError(400, 'api/invalid', 'Sub2API accepts text content only')
      return message.content.map(part => {
        if (part?.type !== 'input_text' || typeof part.text !== 'string') {
          throw httpError(400, 'api/invalid', 'Sub2API accepts input_text content only')
        }
        return part.text
      }).join('')
    }).join('\n')
  }
  if (typeof text !== 'string' || text.trim() === '') throw httpError(400, 'api/invalid', 'input must contain non-empty text')
  return text
}

function parseRequest(body) {
  for (const field of Object.keys(body)) {
    if (!REQUEST_FIELDS.has(field)) throw httpError(400, 'api/invalid-field', `Unsupported Sub2API field: ${field}`)
  }
  if (typeof body.model !== 'string' || body.model.trim() === '') throw httpError(400, 'api/invalid', 'model is required')
  for (const field of ['stream', 'store']) {
    if (body[field] !== undefined && typeof body[field] !== 'boolean') throw httpError(400, 'api/invalid', `${field} must be a boolean`)
  }
  if (body.previous_response_id !== undefined && typeof body.previous_response_id !== 'string') throw httpError(400, 'api/invalid', 'previous_response_id must be a string')
  if (body.instructions !== undefined && typeof body.instructions !== 'string') throw httpError(400, 'api/invalid', 'instructions must be a string')
  return {
    model: body.model.trim(),
    text: parseInput(body),
    stream: body.stream === true,
    store: body.store !== false,
    previousResponseId: body.previous_response_id,
    instructions: body.instructions ?? '',
  }
}

function exposedModel(model) {
  if (model === SUB2API_MODEL) return undefined
  if (model.startsWith(`${SUB2API_MODEL}/`)) return model.slice(SUB2API_MODEL.length + 1)
  return model
}

function appendText(parts, itemId, delta, onText) {
  if (typeof delta !== 'string' || delta === '') return
  const size = parts.get(itemId) ?? 0
  onText((size === 0 && parts.size > 0 ? '\n' : '') + delta)
  parts.set(itemId, size + delta.length)
}

async function runCodexTurn({ rt, request, previous, signal, onText, overrides = {} }) {
  const spec = overrides.engine ?? ENGINES['local-codex-cli']
  const find = overrides.findExecutable ?? (name => findEngineExecutable(spec, name))
  await (overrides.refreshSearchDirs ?? refreshSearchDirs)()
  const executable = overrides.executable ?? find()
  if (executable === undefined) {
    throw httpError(503, 'api/sub2api-unavailable', 'Codex CLI is not installed. Install it and sign in with `codex login` first.')
  }
  const workspace = resolve(overrides.workspace ?? rt.teamFolder?.() ?? rt.defaultTeamFolder?.() ?? join(rt.home, 'workspace'))
  mkdirSync(workspace, { recursive: true, mode: 0o700 })

  const env = (overrides.cleanEnv ?? sub2ApiEnv)()
  const args = ['-c', 'shell_environment_policy.inherit="none"', ...(spec.args ?? [])]
  const child = (overrides.spawnAgent ?? spawnAgent)(executable, args, {
    cwd: workspace,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
    windowsHide: true,
  })
  const peer = new JsonRpcPeer(line => child.stdin.write(`${JSON.stringify(line)}\n`))
  wireProcess(child, peer)
  let stderr = ''
  child.stderr?.setEncoding('utf8')
  child.stderr?.on('data', chunk => {
    if (stderr.length < STDERR_LIMIT) stderr = `${stderr}${chunk}`.slice(0, STDERR_LIMIT)
  })

  let threadId
  let failure
  let turnFinished = false
  const lengths = new Map()
  const finished = Promise.withResolvers()
  finished.promise.catch(() => {})
  const fail = (error) => {
    if (failure !== undefined) return
    failure = error
    finished.reject(error)
  }
  peer.notificationHandler = (method, params) => {
    if (threadId === undefined || params?.threadId !== threadId) return
    if (method === 'item/agentMessage/delta') appendText(lengths, params.itemId ?? 'agent', params.delta, onText)
    if (method === 'item/completed' && (params.item?.type === 'agentMessage' || params.item?.type === 'agent_message')) {
      const id = params.item.id ?? 'agent'
      appendText(lengths, id, String(params.item.text ?? '').slice(lengths.get(id) ?? 0), onText)
    }
    if (method === 'turn/completed') {
      if (params.turn?.status === 'completed') {
        turnFinished = true
        finished.resolve(params.turn.id)
      } else fail(new Error(params.turn?.error?.message || `Codex turn ${params.turn?.status ?? 'failed'}`))
    }
  }
  peer.requestHandler = () => Promise.reject({ code: -32601, message: 'Interactive Codex approvals are unavailable through Sub2API' })
  child.once('error', error => fail(error))
  child.once('close', code => {
    if (!turnFinished) fail(new Error(`Codex exited (${code ?? 'unknown'})${stderr.trim() ? `: ${stderr.trim().split('\n').at(-1)}` : ''}`))
  })
  const abort = () => fail(signal.reason ?? new Error('Sub2API request cancelled'))
  signal.addEventListener('abort', abort, { once: true })

  try {
    await peer.request('initialize', { clientInfo: { name: 'ds-bot-sub2api', title: null, version: '1' } }, { timeout: 30_000, signal })
    peer.notify('initialized', {})
    const model = exposedModel(request.model)
    const options = {
      cwd: workspace,
      ...(model ? { model } : {}),
      ...(request.instructions ? { developerInstructions: request.instructions } : {}),
      approvalPolicy: 'never',
      sandbox: 'workspace-write',
      ephemeral: !request.store,
    }
    const opened = previous === undefined
      ? await peer.request('thread/start', options, { timeout: 60_000, signal })
      : await peer.request('thread/fork', { ...options, threadId: previous.threadId, lastTurnId: previous.turnId }, { timeout: 60_000, signal })
    threadId = opened?.thread?.id ?? opened?.threadId
    if (typeof threadId !== 'string' || threadId === '') throw new Error('Codex did not return a thread id')
    const started = await peer.request('turn/start', {
      threadId,
      input: [{ type: 'text', text: request.text, text_elements: [] }],
    }, { timeout: 0, signal })
    const turnId = started?.turn?.id ?? started?.id
    const done = await finished.promise
    if (done !== turnId) throw new Error('Codex completed an unexpected turn')
    return { threadId, turnId }
  } finally {
    signal.removeEventListener('abort', abort)
    peer.close(new Error('Sub2API turn closed'))
    try { child.stdin.destroy() } catch {}
    terminateChild(child, { processGroup: process.platform !== 'win32', forceKillAfterMs: 1_000 })
  }
}

export function createSub2ApiHandler(rt, overrides = {}) {
  const statePath = join(rt.home, STATE_FILE)
  const active = new Set()
  const entries = readStore(statePath)
  let dirty = false

  const save = () => {
    if (!dirty) return
    writeJsonAtomic(statePath, { version: 1, entries: entries.slice(-MAX_STORED) })
    dirty = false
  }
  const remember = (entry) => {
    entries.push(entry)
    while (entries.length > MAX_STORED) entries.shift()
    dirty = true
    save()
  }
  const lookup = (id, owner) => entries.find(entry => entry.id === id && entry.owner === owner)

  async function handleSub2Api(req, res, url, principal, audit) {
    if (!url.pathname.startsWith(PREFIX)) return false
    if (!principal.hasScope('sub2api')) {
      throw httpError(403, 'api/scope-required', 'This endpoint requires the "sub2api" scope')
    }
    const sub = url.pathname.slice(PREFIX.length)
    if (req.method === 'GET' && sub === 'models') {
      sendJson(res, 200, {
        object: 'list',
        data: [{ id: SUB2API_MODEL, object: 'model', created: 0, owned_by: 'ds-bot-sub2api' }],
      })
      return true
    }
    if (req.method !== 'POST' || sub !== 'responses') {
      throw httpError(404, 'api/not-found', `Unknown Sub2API route: ${req.method} ${url.pathname}`)
    }

    const body = await readJsonBody(req)
    const request = parseRequest(body)
    const previous = request.previousResponseId === undefined ? undefined : lookup(request.previousResponseId, principal.keyId)
    if (request.previousResponseId !== undefined && previous === undefined) {
      throw httpError(404, 'api/not-found', 'Unknown previous response')
    }
    if (active.size >= (overrides.maxActive ?? MAX_ACTIVE)) {
      throw httpError(429, 'api/sub2api-busy', 'All Sub2API workers are busy', { retryAfterMs: 5_000 })
    }

    const controller = new AbortController()
    active.add(controller)
    audit.targetKind = 'sub2api'
    audit.targetId = 'codex'
    const id = `resp_${randomUUID()}`
    const message = { type: 'message', id: `msg_${randomUUID()}`, status: 'in_progress', role: 'assistant', content: [] }
    const response = {
      object: 'response', id, model: request.model, status: 'in_progress', created_at: Math.floor(Date.now() / 1000),
      previous_response_id: request.previousResponseId ?? null, error: null, output: [], usage: null,
    }
    const part = { type: 'output_text', text: '', annotations: [] }
    let outputTruncated = false
    let sequence = 0
    let settled = false
    const emit = (type, data) => {
      if (!request.stream || res.destroyed || res.writableEnded) return
      res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence++, ...data })}\n\n`)
    }
    const closeAbort = () => { if (!settled) controller.abort(httpError(499, 'api/client-disconnected', 'Client disconnected')) }
    res.on('close', closeAbort)
    const timer = setTimeout(() => controller.abort(httpError(504, 'api/sub2api-timeout', 'Codex turn timed out')), overrides.turnTimeoutMs ?? TURN_TIMEOUT_MS)
    timer.unref?.()

    try {
      if (request.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' })
        emit('response.created', { response })
        emit('response.in_progress', { response })
        emit('response.output_item.added', { output_index: 0, item: message })
        emit('response.content_part.added', { output_index: 0, item_id: message.id, content_index: 0, part })
      }
      const result = await runCodexTurn({
        rt, request, previous, signal: controller.signal, overrides,
        onText: delta => {
          const room = Math.max(0, OUTPUT_LIMIT - part.text.length)
          const accepted = delta.slice(0, room)
          if (accepted.length < delta.length) outputTruncated = true
          if (accepted === '') return
          part.text += accepted
          emit('response.output_text.delta', { output_index: 0, item_id: message.id, content_index: 0, delta: accepted })
        },
      })
      message.content = [part]
      message.status = outputTruncated ? 'incomplete' : 'completed'
      response.output = [message]
      response.status = outputTruncated ? 'incomplete' : 'completed'
      if (outputTruncated) response.incomplete_details = { reason: 'max_output_tokens' }
      if (request.store) remember({ id, owner: principal.keyId, threadId: result.threadId, turnId: result.turnId, createdAt: Date.now() })
      settled = true
      if (!request.stream) {
        sendJson(res, 200, response)
      } else {
        const pos = { output_index: 0, item_id: message.id, content_index: 0 }
        emit('response.output_text.done', { ...pos, text: part.text })
        emit('response.content_part.done', { ...pos, part })
        emit('response.output_item.done', { output_index: 0, item: message })
        emit('response.completed', { response })
        res.end('data: [DONE]\n\n')
      }
    } catch (error) {
      settled = true
      if (res.destroyed || res.writableEnded) return true
      const failure = error?.status ? error : httpError(502, 'api/sub2api-failed', error?.message ?? 'Codex upstream or protocol failure')
      if (!res.headersSent) throw failure
      emit('response.failed', { response: { ...response, status: 'failed', error: { code: failure.code, message: failure.message } } })
      res.end('data: [DONE]\n\n')
    } finally {
      clearTimeout(timer)
      res.off('close', closeAbort)
      active.delete(controller)
    }
    return true
  }

  return {
    handleSub2Api,
    dispose() {
      for (const controller of active) controller.abort(httpError(503, 'api/sub2api-stopping', 'Sub2API is stopping'))
      save()
    },
    statePath: () => statePath,
    workspace: () => resolve(overrides.workspace ?? rt.teamFolder?.() ?? rt.defaultTeamFolder?.() ?? join(rt.home, 'workspace')),
    entries: () => entries.map(entry => ({ ...entry })),
  }
}
