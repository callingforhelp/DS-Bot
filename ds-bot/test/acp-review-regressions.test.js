import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { JsonRpcPeer } from '../src/host/local-agents/jsonrpc.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { LoopbackMcp } from '../src/host/local-agents/mcp.js'

// In-memory JSON-RPC peer: no provider process, network, profile or credentials.
function fixture(t, { healthy = true, stdioOnly = false, declaredStdio = false } = {}) {
  let reject = !healthy
  let n = 0
  let held
  let recoverError
  let replacedId
  let failMode = false
  let omitLoadId = false
  let recoveryConfig = 'valid'
  const config = { mode: 'accept-edits', model: 'fixture-default', thought_level: 'medium' }
  const configReply = () => ({configOptions: Object.entries(config).map(([category,currentValue])=>({id:category,category,currentValue}))})
  const answers = []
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
        answer(id, { ...(method === 'session/load' && omitLoadId ? {} : {sessionId: method === 'session/load' && replacedId !== undefined ? replacedId : params.sessionId ?? `cli-${++n}`}), ...(method === 'session/load' && recoveryConfig !== 'valid' ? {} : configReply()) })
      }
    } else if (method === 'session/prompt') {
      const text = params.prompt.map(block => block.text).join('\n')
      requests.push({ method, sessionId: params.sessionId, text })
      if (text.includes('WAIT_FOR_BOTH')) {
        const live = adapter.live.get('s1')
        let remaining = 2
        for (const callId of ['question-a', 'question-b']) {
          live.pending.set(callId, { name: 'ask_user', resolve: result => {
            answers.push([callId,result.text]); if (--remaining === 0) {
              notice(params.sessionId, 'both answered')
              answer(id, { stopReason: 'end_turn' })
            }
          } })
          live.push({ type: 'call', name: 'ask_user', args: {}, dshCallId: callId })
        }
      } else if (text.includes('WAIT_FOR_CARD')) {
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
      if (recoveryConfig === 'bare') answer(id, {})
      else if (recoveryConfig === 'wrong') answer(id, {configOptions:[{id:params.configId,category:params.configId,currentValue:'wrong-value'}]})
      else { config[params.configId] = params.value; answer(id, configReply()) }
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
  return { engine, adapter, mcp, records, requests, reports, warnings, run, heal: () => { reject = false }, held: () => held, rejectLoad: text => { recoverError = text }, replaceLoadId: id => { replacedId = id }, omitLoadId: () => { omitLoadId = true }, failMode: () => { failMode = true }, config, answers, recoveryConfig: value => { recoveryConfig = value } }
}
const user = (id, text, source = { kind: 'user' }) => ({ id, role: 'user', content: [{ type: 'text', text }], source })
const modes = requests => requests.filter(r => r.mode !== undefined).map(r => r.mode)
const prompts = requests => requests.filter(r => r.method === 'session/prompt')


// No transport or subprocess is used. All RPCs are in-process synthetic replies.
test('IR-01 positive control: ordinary transport rejection uses capped exponential retry', async t => {
  const f = fixture(t, { healthy: false })
  const session = await f.engine.open('direct', { cwd: '/mock', mcp: f.mcp })
  let now = 1_000_000
  t.mock.method(Date, 'now', () => now)
  const delays = []
  for (const expected of [30_000, 60_000, 120_000, 240_000, 480_000, 600_000, 600_000]) {
    assert.equal(await f.engine.retryMcp(session, f.mcp, {cwd:'/mock'}), 'degraded')
    delays.push(session.mcpRetryAt - now)
    assert.equal(session.mcpRetryAt - now, expected)
    const count = f.requests.length
    now += expected - 1
    assert.equal(await f.engine.retryMcp(session, f.mcp, {cwd:'/mock'}), undefined)
    assert.equal(f.requests.length, count)
    now += 1
  }
  console.log('ordinary retry delays:', delays.join(','))
})

test('IR-02 late benign history replay must not become next-turn output', async t => {
  const f = fixture(t, { healthy: false })
  const first = user('m1', 'first')
  await f.run([first])
  f.heal()
  const retry = f.engine.retryMcp.bind(f.engine)
  f.engine.retryMcp = async (...args) => {
    const result = await retry(...args)
    // A harmless history notification arrives after load/config response, before prompt.
    f.engine.onNotice('session/update', { sessionId: args[0].acpSessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: {type:'text', text:'[history tail]'} } })
    return result
  }
  const result = await f.run([first,user('m2','next')])
  console.log('late replay output:', JSON.stringify(result.text))
  assert.equal(result.text, 'ok: next')
})

test('IR-03 partial parallel card answer must not abort the outstanding other card', async t => {
  const f = fixture(t)
  const first = user('m1','WAIT_FOR_BOTH')
  const step = await f.run([first])
  assert.deepEqual(step.calls.map(c=>c.id).sort(), ['question-a','question-b'])
  const reply = user('m2','A chosen',{kind:'user-question-reply',callId:'question-a'})
  const ordinary = user('m3','peer report',{kind:'bot',role:'report',exchangeId:'synthetic-report'})
  let outcome
  try { outcome = await f.run([first,reply,ordinary]) } catch(e) { outcome = {code:e.code} }
  const live = f.adapter.live.get('s1')
  console.log('partial answer outcome:', JSON.stringify({outcome, pending:[...live.pending.keys()], state:live.state, handed:f.records.s1.handedId, queue:live.queue.length}))
  assert.ok(live.pending.has('question-b'), 'the unanswered card remains open')
  assert.equal(live.state,'suspended')
  assert.equal(f.records.s1.handedId,'m1')
  assert.equal(live.queue.length,0)
  await assert.rejects(f.run([first,reply,ordinary]), e=>e.code==='LOCAL_AGENT_BUSY')
  assert.deepEqual(f.answers,[['question-a','A chosen']])
  assert.ok(live.pending.has('question-b'))
  let denied
  live.push({type:'permission',id:'perm-late',options:[{kind:'reject_once',optionId:'reject'}],reply:value=>{denied=value}})
  await assert.rejects(f.run([first,reply,ordinary]), e=>e.code==='LOCAL_AGENT_BUSY')
  assert.equal(denied,'reject')
  assert.ok(live.pending.has('question-b'))
  const answerB = user('m4','B chosen',{kind:'user-question-reply',callId:'question-b'})
  const final = await f.run([first,reply,ordinary,answerB])
  assert.deepEqual(f.answers,[['question-a','A chosen'],['question-b','B chosen']])
  assert.match(final.text,/peer report/)
  assert.doesNotMatch(prompts(f.requests).at(-1).text,/A chosen|B chosen/)
  assert.equal(prompts(f.requests).length,2)
  assert.equal(f.records.s1.handedId,'m4')
})

test('IR-04 recovery reserves same-session maintenance; another session remains independent', async t => {
  const f = fixture(t,{healthy:false})
  const first = user('m1','first')
  await f.run([first])
  f.heal()
  const peer = f.engine.peer
  const write = peer.write
  let release, seen
  const waiting = new Promise(r=>{seen=r})
  peer.write = request => {
    if(request.method === 'session/load' && request.params.sessionId === f.records.s1.cliSessionId && release === undefined) {
      release = () => write(request)
      seen()
    } else write(request)
  }
  const recovery = f.run([first,user('m2','next')])
  await waiting
  try {
    const other = await f.run([user('o1','other chat')],'s2')
    assert.match(other.text,/User: other chat$/)
    const before = prompts(f.requests).length
    let maintenance
    try { maintenance = await f.adapter.note('s1','maintenance note',AbortSignal.timeout(500)) }
    catch(e) { maintenance = {code:e.code, message:e.message, reachedCli:e.reachedCli} }
    console.log('maintenance during retry:', JSON.stringify({...maintenance, newPromptCount:prompts(f.requests).length-before}))
    assert.equal(maintenance.code,'LOCAL_AGENT_BUSY')
    assert.equal(maintenance.reachedCli,false)
    await assert.rejects(f.run([first,user('m3','overlap')]), e=>e.code==='LOCAL_AGENT_BUSY')
    assert.equal(f.records.s1.handedId,'m1')
  } finally {
    release()
    console.log('original recovery:', JSON.stringify(await recovery))
  }
})

test('IR-05 recovery cancellation stops promptly while a reply is pending', async t => {
  const f = fixture(t,{healthy:false})
  const session = await f.engine.open('direct',{cwd:'/mock',mcp:f.mcp})
  f.heal()
  const peer=f.engine.peer, write=peer.write
  let release
  peer.write=request=>{
    if(request.method==='session/load') release=()=>write(request)
    else write(request)
  }
  const controller=new AbortController()
  let settled=false
  const run=f.engine.retryMcp(session,f.mcp,{cwd:'/mock',signal:controller.signal}).then(()=>{settled=true},()=>{settled=true})
  controller.abort(new Error('test request cancelled'))
  try {
    await new Promise(resolve=>setTimeout(resolve,80))
    console.log('cancelled before RPC response:',settled)
    assert.equal(settled,true)
  } finally {release();await run}
  assert.equal(session.mcpRepairRequired,true)
  const count = f.requests.length
  await assert.rejects(f.engine.prompt(session,[{type:'text',text:'must not send'}]), /not safe/)
  await f.engine.retryMcp(session,f.mcp,{cwd:'/mock'}).catch(()=>{})
  assert.equal(f.requests.length,count)
})

test('IR-06 unavailable recovery is throttled even after an ordinary transient timeout', async t => {
  const f=fixture(t,{healthy:false})
  const session=await f.engine.open('direct',{cwd:'/mock',mcp:f.mcp})
  f.heal()
  f.rejectLoad('session load timed out')
  let now=100_000; t.mock.method(Date,'now',()=>now)
  await assert.rejects(f.engine.retryMcp(session,f.mcp,{cwd:'/mock'}), /could not safely be reattached/)
  const count = f.requests.length
  assert.equal(session.mcpRetryAt-now,30_000)
  await f.engine.retryMcp(session,f.mcp,{cwd:'/mock'}).catch(()=>{})
  now+=600_001
  await f.engine.retryMcp(session,f.mcp,{cwd:'/mock'}).catch(()=>{})
  console.log('immediate retry RPC count after timeout:', f.requests.length-count)
  assert.equal(f.requests.length,count)
})

test('IR-07 positive control: production bridge captures active and explicit ask_back metadata without a listener', async t => {
  const f=fixture(t)
  const first=user('m1','first')
  await f.run([first])
  const live=f.adapter.live.get('s1')
  const rt=f.adapter.deps.rt
  Object.assign(rt, {
    live:new Map([['s1',{info:{work:'active'}}]]),
    workOf:info=>info?.work,
    selfOf:()=> 'worker-1',
    resolveWork:ref=>({id: ref==='W1'?'active':ref,work:{from:'caller-1',to:'worker-1'}}),
  })
  // Construct the real bridge but do not bind or connect any socket.
  t.mock.method(LoopbackMcp.prototype,'listen',async function(){this.url='unused';return this.url})
  live.mcp=undefined
  const mcp=await LocalAgentAdapter.prototype.ensureMcp.call(f.adapter,live,()=>[])
  for (const [callId,args] of [['implicit',{}],['explicit',{work_id:' W1 '}]]) {
    const answer=mcp.onCall({name:'ask_back',arguments:args,callId})
    const pending=live.pending.get('dsbot-'+callId)
    assert.equal(pending.workId,'active')
    assert.equal(pending.callerId,'caller-1')
    pending.resolve({text:'synthetic test answer'})
    await answer
    live.pending.delete('dsbot-'+callId)
  }
})

// A generic internal-error response is not an explicit pre-dispatch rejection.
test('IR-08 generic numeric error must fail closed, even with harmless-looking text', async t => {
  const f=fixture(t,{healthy:false}); const first=user('m1','first')
  await f.run([first]); f.heal(); f.rejectLoad('internal error')
  await assert.rejects(f.run([first,user('m2','next')]), /could not safely be reattached/)
  assert.equal(prompts(f.requests).length,1)
  assert.equal(f.records.s1.handedId,'m1')
  assert.equal(f.adapter.live.get('s1').engineSession.mcpRepairRequired,true)
})

for (const variant of ['bare','wrong']) {
  test(`IR-08 ${variant} config acknowledgement cannot prove restored mode/model/effort`, async t => {
    const f=fixture(t,{healthy:false}); const first=user('m1','first')
    await f.run([first]); f.heal(); f.recoveryConfig(variant)
    await assert.rejects(f.run([first,user('m2','next')]), /could not safely be reattached/)
    assert.equal(prompts(f.requests).length,1)
    assert.equal(f.records.s1.handedId,'m1')
  })
}

test('IR-02 stale no-ID notice after dispatch followed by RPC rejection does not confirm input', async t => {
  const f=fixture(t,{healthy:false}); const first=user('m1','first')
  await f.run([first]); f.heal()
  const peer=f.engine.peer, write=peer.write
  peer.write=request=>{
    if(request.method==='session/prompt') {
      f.engine.onNotice('session/update',{sessionId:request.params.sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'ambiguous tail'}}})
      peer.handleLine(JSON.stringify({jsonrpc:'2.0',id:request.id,error:{code:-32602,message:'rejected'}}))
    } else write(request)
  }
  await assert.rejects(f.run([first,user('m2','next')]), /rejected/)
  assert.equal(f.records.s1.handedId,'m1')
  assert.equal(f.adapter.live.get('s1').turnConfirmed,false)
})

test('IR-05 cancel during config restoration cannot admit a new prompt or late setter', async t => {
  const f=fixture(t,{healthy:false}); const session=await f.engine.open('direct',{cwd:'/mock',mcp:f.mcp,preset:'workspace-write'})
  f.heal(); f.config.mode='wrong-mode'
  const peer=f.engine.peer, write=peer.write
  let release, started; const waiting=new Promise(resolve=>{started=resolve})
  peer.write=request=>{if(request.method==='session/set_config_option'){release=()=>write(request);started()}else write(request)}
  const controller=new AbortController()
  const run=f.engine.retryMcp(session,f.mcp,{cwd:'/mock',signal:controller.signal}).catch(()=>{})
  await waiting; controller.abort(); await Promise.race([run,new Promise((_,reject)=>setTimeout(()=>reject(new Error('cancel did not settle')),100))]).finally(()=>release())
  await assert.rejects(f.engine.prompt(session,[{type:'text',text:'unsafe'}]), /not safe/)
  assert.equal(prompts(f.requests).length,0)
})

for (const [preset,mode] of [['read-only','ask'],['workspace-write','accept-edits'],['danger-full-access','bypass']]) {
  test(`IR-08 positive: restore reported ${preset} mode, explicit model and current effort`, async t => {
    const f=fixture(t,{healthy:false})
    const session=await f.engine.open('direct',{cwd:'/mock',mcp:f.mcp,preset,model:'selected-model'})
    f.heal(); f.config.mode='changed-mode'; f.config.model='changed-model'; f.config.thought_level='low'
    session.effort='high'
    assert.equal(await f.engine.retryMcp(session,f.mcp,{cwd:'/mock',model:'selected-model'}),'attached')
    assert.deepEqual(f.config,{mode,model:'selected-model',thought_level:'high'})
    assert.deepEqual(session.verifiedRecoveryConfig,f.config)
  })
}

test('IR-08 opaque default model preflight does not mutate the existing plain session', async t => {
  const f=fixture(t,{healthy:false}); delete f.config.model
  const session=await f.engine.open('direct',{cwd:'/mock',mcp:f.mcp,preset:'workspace-write',model:'default'})
  f.heal(); const count=f.requests.length
  assert.equal(await f.engine.retryMcp(session,f.mcp,{cwd:'/mock',model:'default'}),'unverified-config')
  assert.equal(f.requests.length,count)
  assert.equal(session.mcpMode,'none')
  assert.notEqual(session.mcpRepairRequired,true)
})

test('IR-08 generic config failure does not fall back to a second setter', async t => {
  const f=fixture(t,{healthy:false}); const session=await f.engine.open('direct',{cwd:'/mock',mcp:f.mcp,preset:'workspace-write'})
  f.heal(); f.config.mode='changed-mode'
  const peer=f.engine.peer,write=peer.write; let legacy=0
  peer.write=request=>{
    if(request.method==='session/set_config_option') peer.handleLine(JSON.stringify({jsonrpc:'2.0',id:request.id,error:{code:-32603,message:'internal error'}}))
    else {if(request.method==='session/set_mode') legacy++;write(request)}
  }
  await assert.rejects(f.engine.retryMcp(session,f.mcp,{cwd:'/mock'}),/could not safely be reattached/)
  assert.equal(legacy,0)
})

test('IR-05 close while recovery is held reserves the saved session, but not a peer session', async t => {
  const f=fixture(t,{healthy:false}); const first=user('m1','first')
  await f.run([first]); f.heal(); await f.run([user('o1','other')],'s2')
  const peer=f.engine.peer,write=peer.write; let release,started
  const waiting=new Promise(resolve=>{started=resolve})
  peer.write=request=>{if(request.method==='session/load'&&request.params.sessionId===f.records.s1.cliSessionId){release=()=>write(request);started()}else write(request)}
  const recovery=f.run([first,user('m2','next')]).then(()=> 'success',error=>error.code)
  await waiting
  try {
    await f.adapter.closeSession('s1')
    const result=await Promise.race([recovery,new Promise(resolve=>setTimeout(()=>resolve('timeout'),100))])
    assert.notEqual(result,'timeout')
    assert.notEqual(result,'success')
    assert.equal(f.records.s1.mcpRecoveryHold,true)
    assert.equal(f.records.s1.handedId,'m1')
    const count=f.requests.length
    await assert.rejects(f.run([first,user('m2','next')]),/uncertain reattachment outcome/)
    assert.equal(f.requests.length,count)
    assert.match((await f.run([user('o1','other'),user('o2','still works')],'s2')).text,/still works/)
  } finally { release(); await recovery }
})

test('IR-08 stale no-ID tool notice cannot grant a recovered permission request', async t => {
  const f=fixture(t,{healthy:false});const session=await f.engine.open('direct',{cwd:'/mock',mcp:f.mcp,preset:'workspace-write'})
  f.heal();await f.engine.retryMcp(session,f.mcp,{cwd:'/mock'})
  const peer=f.engine.peer,write=peer.write;let release,started
  const waiting=new Promise(resolve=>{started=resolve})
  peer.write=request=>{if(request.method==='session/prompt'){release=()=>write(request);started()}else write(request)}
  const prompt=f.engine.prompt(session,[{type:'text',text:'next'}]);await waiting
  try {
    f.engine.onNotice('session/update',{sessionId:session.acpSessionId,update:{sessionUpdate:'tool_call',toolCallId:'reused',name:'mcp__dsbot__message_bot',kind:'other',status:'pending'}})
    const reply=await f.engine.onRequest('session/request_permission',{sessionId:session.acpSessionId,toolCall:{toolCallId:'reused'},options:[{optionId:'yes',kind:'allow_once'},{optionId:'no',kind:'reject_once'}]})
    assert.deepEqual(reply,{outcome:{outcome:'cancelled'}})
  } finally {release();await prompt}
})

test('IR-04 reachedCli records wire dispatch, not successful recovery or an optimistic start', async t => {
  const f=fixture(t);await f.run([user('m1','first')]);const peer=f.engine.peer,write=peer.write
  peer.write=request=>{if(request.method==='session/prompt')peer.handleLine(JSON.stringify({jsonrpc:'2.0',id:request.id,error:{code:-32602,message:'rejected'}}));else write(request)}
  await assert.rejects(f.adapter.note('s1','note',AbortSignal.timeout(500)), e=>e.reachedCli===true)
})

for (const method of ['session/load','session/prompt']) {
  test(`IR-02/08 malformed ${method} response is not successful reattachment or acceptance`, async t => {
    const f=fixture(t,{healthy:false}); const first=user('m1','first')
    await f.run([first]);f.heal();const peer=f.engine.peer,write=peer.write
    peer.write=request=>{
      if(request.method===method) peer.handleLine(JSON.stringify({jsonrpc:'2.0',id:request.id,result:method==='session/load'?null:{}}))
      else write(request)
    }
    await assert.rejects(f.run([first,user('m2','next')]), method==='session/load'?/could not safely be reattached/:/valid prompt completion/)
    assert.equal(f.records.s1.handedId,'m1')
    if(method==='session/load') assert.equal(f.records.s1.mcpRecoveryHold,true)
    else assert.equal(f.adapter.live.get('s1').turnConfirmed,false)
  })
}

// Both transport choices use the same proof and same-session boundary, without
// binding a socket or launching a CLI.
test('IR-08 typed HTTP and stdio recovery keep the original session and config', async t => {
  for (const declaredStdio of [false,true]) {
    const f=fixture(t,{healthy:false,declaredStdio}); const first=user('m1','first')
    await f.run([first]); const id=f.records.s1.cliSessionId; f.heal()
    assert.equal((await f.run([first,user('m2','next')])).text,'ok: next')
    const mode=declaredStdio?'stdio':'http'
    assert.equal(modes(f.requests).at(-1),mode)
    assert.equal(f.records.s1.cliSessionId,id)
    assert.deepEqual(f.adapter.live.get('s1').engineSession.verifiedRecoveryConfig,f.config)
  }
})

test('IR-05 verified session effort change holds promptly on cancellation before prompt dispatch', async t => {
  const f=fixture(t,{healthy:false}); const session=await f.engine.open('direct',{cwd:'/mock',mcp:f.mcp,preset:'workspace-write'})
  f.heal(); await f.engine.retryMcp(session,f.mcp,{cwd:'/mock'})
  const peer=f.engine.peer,write=peer.write;let release,started
  const waiting=new Promise(resolve=>{started=resolve})
  peer.write=request=>{if(request.method==='session/set_config_option'){release=()=>write(request);started()}else write(request)}
  const held=[];const controller=new AbortController()
  const result=f.engine.prompt(session,[{type:'text',text:'next'}],{effort:'high',signal:controller.signal,onConfigHold:value=>held.push(value)}).then(()=> 'success',()=> 'held')
  await waiting;controller.abort()
  try {
    assert.equal(await Promise.race([result,new Promise(resolve=>setTimeout(()=>resolve('timeout'),100))]),'held')
    assert.deepEqual(held,[true])
    assert.equal(session.mcpRepairRequired,true)
    assert.equal(prompts(f.requests).length,0)
  } finally { release();await result }
})

// Usage estimates are advisory; recovery must not treat them as receipts.
test('definite reattachment rejection preserves ordinary usage inference', async t => {
  const f = fixture(t, { healthy: false })
  const session = await f.engine.open('direct', { cwd: '/mock', mcp: f.mcp, preset: 'workspace-write' })
  const peer = f.engine.peer, write = peer.write
  peer.write = request => {
    if (request.method !== 'session/prompt') return write(request)
    for (const used of [1000, 2000]) f.engine.onNotice('session/update', {
      sessionId: session.acpSessionId, update: { sessionUpdate: 'usage_update', used, size: 200000 },
    })
    peer.handleLine(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20 } } }))
  }
  const calls = async () => {
    await f.engine.prompt(session, [{ type: 'text', text: 'ordinary work' }])
    for (let i = 0; i < 8; i++) {
      const event = await session.next()
      if (event.type === 'done') return event.usage?.calls
    }
  }
  assert.equal(await calls(), 2)
  assert.equal(await f.engine.retryMcp(session, f.mcp, { cwd: '/mock' }), 'degraded')
  assert.equal(await calls(), 2)
  assert.equal(session.recoveryNoticeFence, true, 'notice and permission guards stay in effect')
  f.heal()
  const retryAt = session.mcpRetryAt + 1
  t.mock.method(Date, 'now', () => retryAt)
  assert.equal(await f.engine.retryMcp(session, f.mcp, { cwd: '/mock' }), 'attached')
  assert.equal(await calls(), undefined, 'do not infer call counts from post-load notices')
})
