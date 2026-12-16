import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { JsonRpcPeer } from '../src/host/local-agents/jsonrpc.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'

// In-memory JSON-RPC peer: no provider process, network, profile or credentials.
function fixture(t, { healthy = true, stdioOnly = false, declaredStdio = false } = {}) {
  let reject = !healthy
  let n = 0
  let held
  let recoverError
  let replacedId
  let failMode = false
  let omitLoadId = false
  const config = { mode: 'accept-edits', model: 'fixture-default' }
  const configReply = () => ({configOptions: Object.entries(config).map(([category,currentValue])=>({id:category,category,currentValue}))})
  const requests = []
  const reports = []
  const warnings = []
  const records = {}
  const mcp = { url: 'http://127.0.0.1:1/mcp', token: 'synthetic-fixture-value', close() {}, failAll() {} }
  const engine = new AcpEngine('local-acp-fake', { name: 'Fake' })
  engine.caps = declaredStdio ? { mcpMode: 'stdio', mcpHttp: false } : {}
  const notice = (id, text) => engine.onNotice('session/update', { sessionId: id, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } })
  const answer = (id, result) => peer.handleLine(JSON.stringify({ jsonrpc: '2.0', id, result }))
  const peer = new JsonRpcPeer(({ id, method, params }) => {
    if (method === 'session/new' || method === 'session/load') {
      const server = params.mcpServers[0]
      const mode = server === undefined ? 'none' : server.type === 'http' ? 'http' : 'stdio'
      // Keep only non-secret evidence, never the request itself.
      requests.push({ method, mode, sessionId: params.sessionId })
      if (method === 'session/load' && mode !== 'none' && recoverError !== undefined) {
        peer.handleLine(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603, message: recoverError } }))
      } else if (mode !== 'none' && (reject || (stdioOnly && mode === 'http'))) {
        peer.handleLine(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid params: MCP attachment rejected' } }))
      } else {
        if (method === 'session/load') notice(params.sessionId, 'old history replay')
        answer(id, method === 'session/load' && omitLoadId ? {} : { sessionId: method === 'session/load' && replacedId !== undefined ? replacedId : params.sessionId ?? `cli-${++n}`, ...(method === 'session/load' && failMode ? {} : configReply()) })
      }
    } else if (method === 'session/prompt') {
      const text = params.prompt.map(block => block.text).join('\n')
      requests.push({ method, sessionId: params.sessionId, text })
      if (text.includes('WAIT_FOR_CARD')) {
        const live = adapter.live.get('s1')
        const callId = 'question-1'
        live.pending.set(callId, { name: 'ask_user', resolve: result => {
          held = result
          notice(params.sessionId, 'answer accepted')
          answer(id, { stopReason: 'end_turn' })
        } })
        live.push({ type: 'call', name: 'ask_user', args: {}, dshCallId: callId })
      } else {
        notice(params.sessionId, 'ok: ' + text)
        answer(id, { stopReason: 'end_turn' })
      }
    } else if (failMode && (method === 'session/set_config_option' || method === 'session/set_mode')) {
      peer.handleLine(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: 'mode rejected' } }))
    } else if (method === 'session/set_config_option') {
      config[params.configId] = params.value
      answer(id, configReply())
    } else if (id !== undefined) answer(id, {})
  })
  engine.peer = peer
  engine.ensure = async () => peer
  const adapter = new LocalAgentAdapter({
    rt: { warn: (...args) => warnings.push(args.join(' ')), noteLocalAgentEvent: (_, event) => reports.push(event) },
    customAgents: () => [{ id: 'fake', name: 'Fake', command: 'unused', args: [] }],
    spawnEngine: () => engine, record: id => records[id], saveRecord: (id, value) => { records[id] = value },
    presetFor: () => 'workspace-write', cwdFor: async () => '/mock', toolsFor: () => [], idleCloseMs: 0,
  })
  // The production adapter owns the real MCP server; only stub its transport here.
  adapter.ensureMcp = async live => (live.mcp ??= mcp)
  t.after(() => adapter.dispose())
  const run = async (messages, sessionId = 's1') => {
    let text = ''
    const calls = []
    let finish
    for await (const chunk of adapter.stream({ sessionId, provider: 'local-acp-fake', model: 'default', messages, signal: AbortSignal.timeout(1500) })) {
      if (chunk.type === 'text-delta') text += chunk.text
      if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') calls.push(chunk.block)
      if (chunk.type === 'finish') finish = chunk.reason.kind
    }
    return { text, calls, finish }
  }
  return { engine, adapter, mcp, records, requests, reports, warnings, run, heal: () => { reject = false }, held: () => held, rejectLoad: text => { recoverError = text }, replaceLoadId: id => { replacedId = id }, omitLoadId: () => { omitLoadId = true }, failMode: () => { failMode = true } }
}
const user = (id, text, source = { kind: 'user' }) => ({ id, role: 'user', content: [{ type: 'text', text }], source })
const modes = requests => requests.filter(r => r.mode !== undefined).map(r => r.mode)
const prompts = requests => requests.filter(r => r.method === 'session/prompt')

test('temporary MCP rejection cannot poison another session or a plain probe', async t => {
  const f = fixture(t, { healthy: false })
  await f.engine.open('first', { cwd: '/mock', mcp: f.mcp })
  await f.engine.newSession(f.engine.peer, { cwd: '/mock', mcp: undefined })
  f.heal()
  const next = await f.engine.open('next', { cwd: '/mock', mcp: f.mcp })
  assert.deepEqual(modes(f.requests), ['http', 'stdio', 'none', 'none', 'http'])
  assert.equal(next.mcpMode, 'http')
})

test('idle next turn retries attachment to the SAME CLI session, without replay output', async t => {
  const f = fixture(t, { healthy: false })
  const first = user('m1', 'first')
  await f.run([first])
  const id = f.records.s1.cliSessionId
  assert.deepEqual(modes(f.requests), ['http', 'stdio', 'none'])
  assert.ok(f.warnings.some(line => /team tools unavailable/i.test(line)))
  f.heal()
  const next = await f.run([first, user('m2', 'second')])
  assert.deepEqual(modes(f.requests), ['http', 'stdio', 'none', 'http'])
  assert.deepEqual(f.requests.filter(r => r.method === 'session/load').map(r => r.sessionId), [id])
  assert.equal(f.records.s1.cliSessionId, id)
  assert.equal(f.records.s1.handedId, 'm2')
  assert.equal(next.text, 'ok: second')
  assert.equal(f.adapter.live.get('s1').engineSession.mcpMode, 'http')
  await f.run([first, user('m2', 'second'), user('m3', 'third')])
  assert.equal(f.requests.filter(r => r.method === 'session/load').length, 1)
})

test('permanent MCP rejection stays visible, bounded, and preserves plain-session history', async t => {
  const f = fixture(t, { healthy: false })
  const messages = [user('m1', 'first')]
  assert.equal((await f.run(messages)).finish, 'stop')
  const id = f.records.s1.cliSessionId
  messages.push(user('m2', 'second'))
  assert.equal((await f.run(messages)).text, 'ok: second')
  messages.push(user('m3', 'third'))
  assert.equal((await f.run(messages)).text, 'ok: third')
  assert.deepEqual(modes(f.requests), ['http', 'stdio', 'none', 'http', 'stdio'])
  assert.equal(f.records.s1.cliSessionId, id)
  assert.equal(f.adapter.live.get('s1').engineSession.mcpMode, 'none')
  assert.ok(f.warnings.some(line => /team tools unavailable/i.test(line)))
  assert.ok(f.warnings.every(line => !line.includes('synthetic-fixture-value')))
})

test('HTTP, stdio and intentional no-MCP sessions retain their compatibility paths', async t => {
  for (const config of [{ mode: 'http' }, { stdioOnly: true, mode: 'stdio' }, { declaredStdio: true, mode: 'stdio' }]) {
    const f = fixture(t, config)
    const session = await f.engine.open('plain', { cwd: '/mock' })
    assert.equal(session.mcpMode, undefined)
    const first = user('m1', 'first')
    await f.run([first])
    await f.run([first, user('m2', 'second')])
    assert.equal(f.adapter.live.get('s1').engineSession.mcpMode, config.mode)
    assert.equal(f.requests.filter(r => r.method === 'session/load').length, 0)
    assert.equal(f.warnings.length, 0)
  }
})

test('peer reply and report are queued as input, not consumed as a card answer', async t => {
  const f = fixture(t)
  const first = user('m1', 'WAIT_FOR_CARD')
  const ask = await f.run([first])
  assert.equal(ask.calls[0].id, 'question-1')
  const reply = user('m2', 'Reviewer reply', { kind: 'bot', role: 'reply', exchangeId: 'exchange-A' })
  const report = user('m3', 'Reviewer report', { kind: 'bot', role: 'report', exchangeId: 'exchange-B' })
  const answer = user('m4', 'Actual choice B', { kind: 'user-question-reply', callId: 'question-1', outcome: 'answered' })
  const done = await f.run([first, reply, report, answer])
  assert.deepEqual(f.held(), { text: 'Actual choice B' })
  assert.match(done.text, /Reviewer reply/)
  assert.match(done.text, /Reviewer report/)
  assert.doesNotMatch(prompts(f.requests)[1].text, /Actual choice B/)
  assert.equal(prompts(f.requests).length, 2)
  assert.equal(f.records.s1.handedId, 'm4')
  assert.equal(f.adapter.live.get('s1').queue.length, 0)
})

test('mismatched card answer cannot consume a different call; plain legacy answer remains supported', async t => {
  const f = fixture(t)
  const first = user('m1', 'WAIT_FOR_CARD')
  await f.run([first])
  const wrong = user('m2', 'Other card', { kind: 'user-question-reply', callId: 'other-question', outcome: 'answered' })
  const answer = user('m3', 'Plain legacy answer')
  const done = await f.run([first, wrong, answer])
  assert.deepEqual(f.held(), { text: 'Plain legacy answer' })
  assert.match(done.text, /Other card/)
})

test('ordinary bridged tool calls only resolve from matching tool results', async t => {
  const f = fixture(t)
  const first = user('m1', 'WAIT_FOR_CARD')
  await f.run([first])
  f.adapter.live.get('s1').pending.get('question-1').name = 'delegate_work'
  const unrelated = user('m2', 'Human input')
  const result = { id: 'm3', role: 'tool', toolCallId: 'question-1', content: [{ type: 'text', text: 'actual result' }] }
  const done = await f.run([first, unrelated, result])
  assert.deepEqual(f.held(), { text: 'actual result', isError: false })
  assert.match(done.text, /Human input/)
})

test('a live ACP prompt is not reloaded while it is suspended; no-id notices keep their turn', async t => {
  const f = fixture(t, { healthy: false })
  const first = user('m1', 'WAIT_FOR_CARD')
  await f.run([first])
  f.heal()
  const done = await f.run([first, user('m2', 'choice', { kind: 'user-question-reply', callId: 'question-1', outcome: 'answered' })])
  assert.equal(done.text, 'answer accepted')
  assert.deepEqual(modes(f.requests), ['http', 'stdio', 'none'])
  await f.run([first, user('m2', 'choice', { kind: 'user-question-reply', callId: 'question-1', outcome: 'answered' }), user('m3', 'next turn')])
  assert.deepEqual(modes(f.requests), ['http', 'stdio', 'none', 'http'])
})


test('a peer-only step leaves the open card and unread cursor intact until the exact answer arrives', async t => {
  const f = fixture(t)
  const first = user('m1', 'WAIT_FOR_CARD')
  await f.run([first])
  const relay = user('m2', 'independent peer result', { kind: 'bot', role: 'reply', exchangeId: 'ex-1' })
  await assert.rejects(f.run([first, relay]), error => error.code === 'LOCAL_AGENT_BUSY')
  assert.equal(f.held(), undefined)
  const live = f.adapter.live.get('s1')
  assert.ok(live.pending.has('question-1'))
  assert.equal(live.queue.length, 0)
  assert.equal(f.records.s1.handedId, 'm1')
  const answer = user('m3', 'correct answer', { kind: 'user-question-reply', callId: 'question-1' })
  const done = await f.run([first, relay, answer])
  assert.deepEqual(f.held(), { text: 'correct answer' })
  assert.match(done.text, /independent peer result/)
  assert.equal(prompts(f.requests).length, 2)
  assert.equal(f.records.s1.handedId, 'm3')
})

test('exact card answer has priority over untagged human input in the same step', async t => {
  const f = fixture(t)
  const first = user('m1', 'WAIT_FOR_CARD')
  await f.run([first])
  const answer = user('m3', 'exact choice', { kind: 'user-question-reply', callId: 'question-1' })
  const done = await f.run([first, user('m2', 'separate human message'), answer])
  assert.deepEqual(f.held(), { text: 'exact choice' })
  assert.match(done.text, /separate human message/)
})

test('a work answer must name the outstanding work AND its caller, not simply be a peer reply', async t => {
  const f = fixture(t)
  const first = user('m1', 'WAIT_FOR_CARD')
  await f.run([first])
  const pending = f.adapter.live.get('s1').pending.get('question-1')
  Object.assign(pending, { name: 'ask_back', workId: 'work-1', callerId: 'caller-1' })
  const relay = user('m2', 'other work result', { kind: 'bot', role: 'answer', work: 'work-2', senderSessionId: 'caller-1', exchangeId: 'other-work' })
  const wrongCaller = user('m3', 'wrong caller', { kind: 'bot', role: 'answer', work: 'work-1', senderSessionId: 'caller-2', exchangeId: 'wrong-caller' })
  const answer = user('m4', 'called for answer', { kind: 'bot', role: 'answer', work: 'work-1', senderSessionId: 'caller-1', exchangeId: 'right-answer' })
  const result = await f.run([first, relay, wrongCaller, answer])
  assert.deepEqual(f.held(), { text: 'called for answer' })
  assert.match(result.text, /other work result/)
  assert.match(result.text, /wrong caller/)
  assert.doesNotMatch(prompts(f.requests)[1].text, /called for answer/)
})

test('ambiguous or auth-related reload failure cannot start a prompt or replace the saved session', async t => {
  for (const type of ['auth', 'mismatch']) {
    const f = fixture(t, { healthy: false })
    const first = user('m1', 'first')
    await f.run([first])
    const id = f.records.s1.cliSessionId
    f.heal()
    if (type === 'auth') f.rejectLoad('unauthorized: synthetic-fixture-value')
    else f.replaceLoadId('wrong-session')
    await assert.rejects(f.run([first, user('m2', 'next')]), error => /could not safely be reattached/.test(error.message) && !error.message.includes('synthetic-fixture-value'))
    assert.equal(f.records.s1.cliSessionId, id)
    assert.equal(f.records.s1.handedId, 'm1')
    assert.equal(prompts(f.requests).length, 1)
    assert.deepEqual(modes(f.requests), ['http', 'stdio', 'none', 'http'])
  }
})


test('degraded session/load is not sticky; a bare load reply keeps the exact saved id', async t => {
  const f = fixture(t, { healthy: false })
  const loaded = await f.engine.open('first', { cwd: '/mock', mcp: f.mcp, resumeId: 'saved-first', resumeOnly: true })
  assert.equal(loaded.acpSessionId, 'saved-first')
  assert.equal(loaded.mcpMode, 'none')
  f.heal()
  f.omitLoadId()
  const next = await f.engine.open('next', { cwd: '/mock', mcp: f.mcp, resumeId: 'saved-next', resumeOnly: true })
  assert.equal(next.acpSessionId, 'saved-next')
  assert.equal(next.mcpMode, 'http')
  assert.deepEqual(modes(f.requests), ['http', 'stdio', 'none', 'http'])
})

test('a reattach that cannot reassert the previously accepted permission mode fails closed', async t => {
  const f = fixture(t, { healthy: false })
  const first = user('m1', 'first')
  await f.run([first])
  const session = f.adapter.live.get('s1').engineSession
  assert.equal(session.appliedMode, 'accept-edits')
  const id = f.records.s1.cliSessionId
  f.heal()
  f.failMode()
  await assert.rejects(f.run([first, user('m2', 'next')]), /could not safely be reattached/)
  assert.equal(f.records.s1.cliSessionId, id)
  assert.equal(f.records.s1.handedId, 'm1')
  assert.equal(prompts(f.requests).length, 1)
  assert.equal(session.mcpRepairRequired, true)
})
