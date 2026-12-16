import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { RESUME_DELAY_MS } from '../src/host/resume.js'
import { fakeContext } from './fake-ctx.js'

const seedState = () => ({
  version: 1,
  mainBotIds: ['driver'],
  bots: {
    driver: { id: 'driver', name: 'Driver', role: 'Lead', sessionId: 'driver', createdAt: 1 },
    planner: {
      id: 'planner',
      name: 'Planner',
      role: 'Plan',
      sessionId: 'planner',
      createdAt: 2,
      responsibility: { preset: 'coordinator', categories: ['coordination', 'general'] },
    },
    reviewer: {
      id: 'reviewer',
      name: 'Reviewer',
      role: 'Review',
      sessionId: 'reviewer',
      createdAt: 3,
      responsibility: { preset: 'reviewer', categories: ['review'] },
    },
  },
  rooms: {
    r1: {
      id: 'r1',
      name: 'Ops',
      members: ['driver', 'planner'],
      mode: 'admin',
      admin: 'driver',
      named: true,
      sessions: { driver: 'g-driver', planner: 'g-planner' },
      log: [],
      seq: 0,
      seen: {},
    },
  },
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  prefs: {},
  revision: 0,
})

async function startHost(t, { home: existingHome, sessionEvents, captureResume = false, liveAgents, prepareSeed } = {}) {
  const home = existingHome ?? mkdtempSync(join(tmpdir(), 'ds-bot-continuous-'))
  if (existingHome === undefined) {
    const state = seedState()
    prepareSeed?.(state)
    writeFileSync(join(home, 'state.json'), JSON.stringify(state))
  }
  const services = liveAgents
    ? { agents: { list: () => liveAgents, get: id => liveAgents.find(a => a?.id === id || a?.session?.id === id) } }
    : {}
  const ctx = fakeContext({ services })
  const agents = new Map()
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      const calls = []
      const held = []
      const nextStep = []
      const inbox = {
        nextStep,
        nextTurn: held,
        remove(id) {
          for (const list of [nextStep, held]) {
            const at = list.findIndex(message => message.id === id)
            if (at !== -1) { list.splice(at, 1); return true }
          }
          return false
        },
      }
      const keep = list => message => { calls.push(message); list.push(message) }
      agents.set(sessionId, {
        id: sessionId,
        session: { id: sessionId },
        calls,
        inbox,
        followup: keep(held),
        steer: keep(nextStep),
        inject: keep(nextStep),
        status: 'idle',
      })
    }
    return agents.get(sessionId)
  }
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async path => ({ id: 'w1', path }), archiveSession: async () => {} },
    sessionController: {
      create: async () => ({ sessionId: 's1' }),
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
      ...(sessionEvents ? { inspect: async sid => ({ events: sessionEvents(sid) ?? [] }) } : {}),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const resumeFns = []
  const origSetTimeout = globalThis.setTimeout
  if (captureResume) {
    globalThis.setTimeout = (fn, ms, ...rest) => {
      if (ms === RESUME_DELAY_MS || (ms === 0 && String(fn).includes('fastStartup = rt.load()'))) {
        resumeFns.push(fn)
        return { unref() {} }
      }
      return origSetTimeout(fn, ms, ...rest)
    }
  }
  const resumeFn = captureResume ? (async () => { for (const fn of resumeFns) await fn() }) : undefined
  const waitUntil = async (predicate, timeoutMs = 2000) => {
    const deadline = Date.now() + timeoutMs
    while (!predicate() && Date.now() < deadline) {
      await new Promise(resolve => origSetTimeout(resolve, 10))
    }
  }
  let rt
  try {
    rt = createRuntime(ctx, { home })
  } finally {
    if (captureResume) globalThis.setTimeout = origSetTimeout
  }
  await rt.load()
  t.after(async () => {
    await ctx.dispose()
    if (existingHome === undefined) {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
  })
  let seq = 0
  const emit = (id, type, data) => {
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id }, { type, seq: ++seq, data })
    }
  }
  const tool = (name, args, sessionId = 'driver', exec = {}) =>
    (rt.teamTools.find(d => d.name === name) ?? ctx.registeredTools.get(name)).execute(args, { agent: { id: sessionId }, ...exec })
  return { home, ctx, rt, agentOf, emit, tool, resumeFn, waitUntil }
}

// Two narrow intersections, synthetic host reloads only. Product runtime unchanged.
const receipt = (source) => ({ type: 'user/message', data: { source } })
const byExchange = (h, sid, id) => h.agentOf(sid).calls.filter(m => m.source?.exchangeId === id)
async function boot(t, home, sessionEvents = () => [], prepare = () => {}) {
  const h = await startHost(t, { home, captureResume: true, sessionEvents })
  await prepare(h)
  let completed = false
  const original = h.rt.reconcileTasksAfterRestart
  h.rt.reconcileTasksAfterRestart = async (...args) => { try { return await original?.(...args) } finally { completed = true } }
  await h.resumeFn()
  await h.waitUntil(() => completed, 4000)
  assert.ok(completed, 'actual startup reconciliation completed')
  await h.rt.save({ required: true })
  await h.rt.flushInflight()
  return h
}

// Scratch-only fixture: actual pinned host/store/answerSender/adapter; no real MCP,
// engine process, provider, or network. Host inbox & cold event reads are synthetic.
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { JsonRpcPeer } from '../src/host/local-agents/jsonrpc.js'
import { answerSender } from '../src/host/turns.js'
import { SOURCE_KIND } from '../src/host/constants.js'
import { install as installCoordination } from '../src/host/coordination.js'
import { readFileSync } from 'node:fs'

test('baseline coordination authority: legacy import retains obligations and read-only prevents transitions', t => {
  const home=mkdtempSync(join(tmpdir(),'receipt-migration-'))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  let readOnly
  const rt={home,ctx:{effect(){}},hasLoaded:()=>true,readOnly:()=>readOnly}
  installCoordination(rt)
  const c=rt.coordination
  t.after(()=>c.close())
  const id='peer-result:legacy', deliveryId='reply:legacy'
  const payload={toId:'driver',role:'reply',exchangeId:deliveryId,replyTo:'legacy',text:'synthetic legacy result'}
  assert.equal(c.commitObligation({id,kind:'peer_result',botId:'driver',ownerId:'legacy',address:{foreground:true},payload,deliveryId}),true)
  assert.ok(c.upsertDelivery('driver',payload)>0)
  assert.ok(c.markDeliveryConsumed(deliveryId)>0)
  writeFileSync(join(home,'inflight.json'),JSON.stringify({turns:{},queued:{}}))
  c.syncLegacyInflight()
  assert.equal(c.deliveryStatus(deliveryId),undefined,'older host receipts can disappear on legacy snapshot import')
  assert.equal(c.hasPendingObligation(id),true,'obligations survive legacy mirror reset')
  c.close()
  const bytes=readFileSync(join(home,'coordination.sqlite'))
  readOnly='test ownership denied'
  assert.equal(c.markObligation(id,'settled'),false)
  assert.equal(c.commitObligation({id:'new',kind:'peer_result',botId:'driver',payload}),false)
  assert.deepEqual(readFileSync(join(home,'coordination.sqlite')),bytes)
  assert.deepEqual(c.listExternalReceipts(),[],'legacy data cannot fabricate a CLI receipt')
  console.log('LEGACY_AUTHORITY',JSON.stringify({legacyDeliveryCleared:true,legacyObligationSurvived:true,readOnlyMutationRejected:true}))
})

test('typed receipts survive legacy import, reject mismatched attempts, retain outstanding rows and bound confirmations', t => {
  const home=mkdtempSync(join(tmpdir(),'receipt-retention-'))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  let readOnly
  const rt={home,ctx:{effect(){}},hasLoaded:()=>true,readOnly:()=>readOnly,externalReceiptTarget:()=> 'driver'}
  installCoordination(rt)
  const c=rt.coordination
  t.after(()=>c.close())
  const add = id => {
    const source={kind:SOURCE_KIND,role:'reply',exchangeId:id,replyTo:`work:${id}`,externalPeerReceipt:`mark:${id}`}
    const message={id:`msg:${id}`,source,role:'user',content:[{type:'text',text:'result'}]}
    assert.equal(c.registerExternalReceipt({deliveryId:id,ownerId:source.replyTo,botId:'driver',address:{foreground:true},sessionId:'driver',route:'local-acp-fake',message}),true)
    assert.equal(c.takeExternalHostReceipt('wrong-session',source),false)
    assert.equal(c.takeExternalHostReceipt('driver',{...source,externalPeerReceipt:'wrong-marker'}),false)
    assert.equal(c.takeExternalHostReceipt('driver',source),true)
  }
  const attempt={id:'attempt',route:'local-acp-fake',sessionId:'driver',cliSessionId:'cli-one'}
  add('outstanding')
  add('held')
  assert.equal(c.beginExternalPrompt(['held'],attempt),true)
  assert.equal(c.holdExternalReceipt('held','unknown'),true)
  assert.equal(c.finishExternalPrompt(['held'],attempt,'confirmed'),false)
  assert.equal(c.markObligation('external-peer-receipt:outstanding','settled'),false)
  for(let i=0;i<501;i++) {
    const id=`confirmed-${i}`
    add(id)
    assert.equal(c.beginExternalPrompt([id],attempt),true)
    assert.equal(c.finishExternalPrompt([id],{...attempt,cliSessionId:'wrong'},'confirmed'),false)
    assert.equal(c.finishExternalPrompt([id],attempt,'confirmed'),true)
  }
  writeFileSync(join(home,'inflight.json'),JSON.stringify({turns:{},queued:{}}))
  c.syncLegacyInflight()
  assert.equal(c.listExternalReceipts().filter(row=>row.status==='confirmed').length,500)
  assert.equal(c.getExternalReceipt('outstanding').status,'pending')
  assert.equal(c.getExternalReceipt('held').status,'held')
  assert.deepEqual(c.listPendingObligations(),[],'generic replay cannot see the external receipt')
  c.close()
  const bytes=readFileSync(join(home,'coordination.sqlite'))
  readOnly='not owner'
  assert.equal(c.beginExternalPrompt(['outstanding'],attempt),false)
  assert.equal(c.holdExternalReceipt('outstanding','not-authorized'),false)
  assert.deepEqual(readFileSync(join(home,'coordination.sqlite')),bytes)
})

function syntheticAdapter(host, records, behavior, observations) {
  const { home, rt } = host
  const engine = new AcpEngine('local-acp-fake', { name: 'Mock ACP', kind: 'acp', command: 'not-executed' }, { findExecutable: x => x })
  const peer = new JsonRpcPeer(message => {
    if (message.method === 'session/cancel') { observations.cancels++; return }
    if (message.method === 'session/load' && observations.recovery) {
      observations.loads = (observations.loads ?? 0) + 1
      observations.releaseLoad = () => {
        engine.onNotice('session/update', { sessionId: message.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'synthetic old history' } } })
        peer.handleLine(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { sessionId: message.params.sessionId, configOptions: ['mode', 'model'].map(category => ({ id: category, category, currentValue: category === 'mode' ? 'read-only' : 'fixture-default' })) } }))
      }
      if (observations.recovery === 'accept') observations.releaseLoad()
      return
    }
    assert.equal(message.method, 'session/prompt')
    const text = message.params.prompt.map(b => b.text ?? '').join('\n')
    observations.submitted.push(text)
    ;(observations.blocks ??= []).push(message.params.prompt)
    const respond = result => peer.handleLine(JSON.stringify({ jsonrpc: '2.0', id: message.id, ...result }))
    observations.release = () => {
      observations.accepted.push(text)
      engine.onNotice('session/update', { sessionId: message.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ack mock prompt' } } })
      respond({ result: { stopReason: 'end_turn' } })
    }
    if (behavior === 'wait' || (behavior === 'card' && observations.submitted.length === 1)) return
    if (behavior === 'activity') {
      engine.onNotice('session/update', { sessionId: message.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'uncorrelated update' } } })
      return
    }
    if (behavior === 'reject') { respond({ error: { code: -32602, message: 'synthetic pre-accept rejection' } }); return }
    if (behavior === 'ambiguous') { respond({ error: { code: -32603, message: 'synthetic uncertain RPC error' } }); return }
    observations.release()
  })
  engine.peer = peer
  engine.ensure = async () => behavior === 'pre-wire' ? new Promise(() => {}) : peer
  engine.open = async (sid, options) => Object.assign(engine.sessionFor(sid), { acpSessionId: options.resumeId ?? 'cli-fake', resumed: true })
  engine.close = async () => peer.close()
  const adapter = new LocalAgentAdapter({
    rt, home,
    customAgents: () => [{ id: 'fake', name: 'Mock ACP', command: 'not-executed', args: [] }],
    findExecutable: x => x,
    spawnEngine: () => engine,
    record: sid => records[sid], saveRecord: (sid, record) => { records[sid] = structuredClone(record) },
    presetFor: () => 'read-only', cwdFor: async () => home, toolsFor: () => [], idleCloseMs: 0,
  })
  adapter.ensureMcp = async () => undefined // no listener; NOT testing real attachment
  return adapter
}
const user = (id,text) => ({ id, role:'user', content:[{type:'text',text}], source:{kind:'user'} })
const opts = (messages,signal,sessionId='driver') => ({ provider:'local-acp-fake', model:'default', sessionId, messages, tools:[], signal })
async function collect(stream) { let finish; for await(const chunk of stream) if(chunk.type === 'finish') finish=chunk.reason; return finish }

for (const mode of ['wait','pre-wire','activity','reject','ambiguous','accept']) test(`pinned external receipt observation: ${mode}`, async t => {
  const h = await startHost(t, { captureResume: true, sessionEvents: () => [] })
  const x = `synthetic-${mode}`, reply = `reply:${x}`, id = `peer-result:${x}`, token = `RESULT-MARKER-${mode}`
  h.rt.botOf('driver').model='local-acp-fake/default'
  const local = (h.rt.state.localAgents ??= {custom:[],profiles:[],retiredProfiles:[],sessions:{}})
  local.custom = [{ id: 'fake', name: 'Mock ACP', command: 'not-executed', args: [] }]
  assert.equal(h.rt.isLocalAgentSession('driver'),true)
  assert.equal(h.rt.acpRouteOfBot(h.rt.botOf('driver')),'local-acp-fake')
  await h.tool('continuous_run',{action:'start',title:'Receipt accounting',objective:'One dispatch',acceptance:'One result',max_total_turns:1,stages:[{id:'S',title:'Local stage'}]})
  const reservation = await h.rt.continuousBeforeDispatch('driver',{toBotId:'planner'})
  assert.equal(reservation.ok,true)
  const work = h.rt.openWork(x, { from:'driver', to:'planner', goal:'Synthetic peer result' })
  await h.rt.continuousBindDispatch('driver',{reservationId:reservation.reservationId,runId:reservation.runId,exchangeId:x,ref:work.ref,toBotId:'planner'})
  assert.equal(h.rt.continuousNoteDispatch('driver',{reservationId:reservation.reservationId,runId:reservation.runId,exchangeId:x,ref:work.ref,toBotId:'planner'}),true)
  assert.equal(h.rt.botOf('driver').continuous.totalTurns,1)
  const payload = { toId:'driver', fromId:'planner', sessionId:'driver', address:{foreground:true}, role:'reply', exchangeId:reply, replyTo:x, workRef:work.ref, text:token }
  assert.equal(h.rt.coordination.commitObligation({id, kind:'peer_result', ownerId:x, botId:'driver', address:payload.address, deliveryId:reply, payload}),true)
  assert.equal(answerSender(h.rt,'planner',{senderSessionId:'driver',exchangeId:x,workRef:work.ref},token,undefined,{obligationId:id}),true)
  await h.waitUntil(() => h.rt.wasReplyDelivered('planner','driver',x) && !h.rt.coordination.hasPendingObligation(id))
  const valid = byExchange(h,'driver',reply)
  assert.equal(valid.length,1)
  assert.equal(h.rt.wasReplyDelivered('planner','driver',x), true)
  assert.equal(h.rt.coordination.hasPendingObligation(id), false)
  const result = { ...valid[0], role:'user' }
  h.emit('driver','user/message',{ source:result.source, content:result.content })
  assert.equal(result.source.kind,SOURCE_KIND)
  assert.equal(h.rt.coordination.deliveryStatus(reply),'consumed')
  assert.equal(h.rt.coordination.getExternalReceipt(reply).status,'pending')
  assert.equal(h.rt.unreadOf('driver').filter(m => m.exchangeId === reply).length,0)
  assert.equal(h.rt.state.works?.[x],undefined)
  const initial = user('initial-message','previous accepted input')
  const records = (h.rt.state.localAgents ??= {custom:[],profiles:[],retiredProfiles:[],sessions:{}}).sessions
  records.driver={route:'local-acp-fake',cliSessionId:'cli-fake',handedId:initial.id,model:'default',cwd:h.home}
  const before = {submitted:[],accepted:[],cancels:0}
  const adapter = syntheticAdapter(h,records,mode,before)
  const controller = new AbortController()
  const stream = collect(adapter.stream(opts([initial,result],controller.signal)))
  if(['wait','activity','pre-wire'].includes(mode)) {
    await h.waitUntil(() => records.driver.handedId === result.id && (mode === 'pre-wire' || before.submitted.length === 1))
    assert.equal(records.driver.handedId,result.id)
    assert.equal(h.rt.coordination.getExternalReceipt(reply).status,mode === 'pre-wire' ? 'pending' : 'sent')
    if (mode !== 'activity') assert.equal(adapter.live.get('driver').turnConfirmed,false)
    // Explicitly flush the saved cursor at the pre-confirm crash boundary.
    // Then stop normally; no actual process crash or real remote processing claimed.
    await h.rt.save({required:true})
    assert.equal(JSON.parse(readFileSync(join(h.home,'state.json'),'utf8')).localAgents.sessions.driver.handedId,result.id)
    controller.abort(new Error('synthetic user stop'))
    assert.equal((await stream).kind,'aborted')
    assert.equal(before.accepted.length,0)
    assert.equal(records.driver.handedId,result.id)
  } else if(mode === 'reject' || mode === 'ambiguous') {
    await assert.rejects(stream,mode === 'reject' ? /synthetic pre-accept rejection/ : /synthetic uncertain RPC error/)
    assert.equal(records.driver.handedId,initial.id)
  } else {
    assert.equal((await stream).kind,'stop')
    assert.equal(before.accepted.length,1)
    assert.equal(records.driver.handedId,result.id)
  }
  if (mode === 'pre-wire') assert.equal(before.submitted.length,0)
  else assert.ok(before.submitted[0].includes(token))
  await adapter.dispose()
  const handedBeforeResume = records.driver.handedId
  await h.rt.save({required:true}); await h.rt.flushInflight(); await h.ctx.dispose()
  const recovered = await boot(t,h.home,sid => sid === 'driver' ? [receipt(result.source)] : [])
  const saved = recovered.rt.state.localAgents.sessions
  assert.equal(saved.driver.handedId,handedBeforeResume)
  assert.equal(byExchange(recovered,'driver',reply).length,0)
  assert.equal(recovered.rt.coordination.deliveryStatus(reply),'consumed')
  assert.equal(recovered.rt.coordination.hasPendingObligation(id),false)
  const safeRetry = mode === 'reject' || mode === 'pre-wire'
  assert.equal(recovered.rt.coordination.getExternalReceipt(reply).status, safeRetry ? 'pending' : mode === 'accept' ? 'confirmed' : 'held')
  assert.equal(recovered.rt.state.works?.[x],undefined)
  assert.equal((await recovered.rt.flushContinuousUnread('driver',work.ref,{exchangeId:x,toBotId:'planner'})).flushed,false)
  await recovered.rt.deliver({...payload,resent:true})
  assert.equal(byExchange(recovered,'driver',reply).length,0)
  const after = {submitted:[],accepted:[],cancels:0}
  const resumed = syntheticAdapter(recovered,saved,'accept',after)
  assert.equal((await collect(resumed.stream(opts([initial,result,user('new-message','continue with next step')],AbortSignal.timeout(2000))))).kind,'stop')
  await resumed.dispose()
  const hasResult = after.accepted.some(text => text.includes(token))
  assert.equal(hasResult,safeRetry)
  const final = recovered.rt.coordination.getExternalReceipt(reply)
  assert.equal(final.status,safeRetry || mode === 'accept' ? 'confirmed' : 'held')
  assert.equal(after.accepted.filter(text => text.includes(token)).length,safeRetry ? 1 : 0)
  assert.equal(final.payload.attempt?.sessionId,'driver')
  assert.equal(final.payload.attempt?.cliSessionId,'cli-fake')
  if (final.status === 'confirmed') assert.equal(final.payload.message,undefined)
  assert.equal(recovered.rt.botOf('driver').continuous.totalTurns,1)
  assert.equal(recovered.rt.botOf('driver').continuous.events.filter(e=>e.kind==='dispatch').length,1)
  console.log('EXTERNAL_RECEIPT',JSON.stringify({mode,hostDeliveries:1,hostConsumed:true,hostPending:0,restartHostWakes:0,workReopened:false,dispatchCharges:1,acceptedBeforeStop:before.accepted.length,handedBeforeResume,externalResumeContainsResult:hasResult}))
  if (mode === 'wait' && process.env.CHECK_DESIRED_CONTRACT === '1') {
    // Red baseline assertion: after stop + host restart a result without proof of
    // CLI acceptance must still have a durable receipt obligation, not be silently lost.
    const external = recovered.rt.coordination.listExternalReceipts?.() ?? recovered.rt.coordination.listPendingObligations()
    assert.ok(external.some(o=>o.deliveryId===reply && o.status!=='confirmed'), 'unconfirmed external result must remain visible with a durable receipt obligation')
  }
  await recovered.ctx.dispose()
})

const configureAcp = state => {
  state.bots.driver.model = 'local-acp-fake/default'
  state.localAgents = { custom: [{ id: 'fake', name: 'Mock ACP', command: 'not-executed', args: [] }], profiles: [], retiredProfiles: [], sessions: {} }
}
async function peerResult(h, key, sid = 'driver') {
  const work = h.rt.openWork(key, { from: 'driver', to: 'planner', goal: 'Peer assignment' })
  const id = `reply:${key}`
  assert.equal(answerSender(h.rt,'planner',{ senderSessionId:'driver', senderPart:sid, exchangeId:key, workRef:work.ref },`RESULT-${key}`),true)
  await h.waitUntil(() => h.rt.wasReplyDelivered('planner','driver',key))
  const calls = byExchange(h,sid,id)
  assert.equal(calls.length,1)
  const result = { ...calls[0], role:'user' }
  assert.equal(h.rt.coordination.getExternalReceipt(id).status,'awaiting_host')
  h.emit(sid,'user/message',{ source:result.source, content:result.content })
  assert.equal(h.rt.coordination.getExternalReceipt(id).status,'pending')
  assert.equal(h.rt.state.works?.[key],undefined)
  return { id, result }
}

for (const action of ['answer','stop','approval']) test(`suspended ACP card with peer result: ${action}`, async t => {
  const h = await startHost(t,{captureResume:true, prepareSeed:configureAcp})
  const records = h.rt.state.localAgents.sessions
  const initial = user('initial','previous input')
  const question = user('question','ask the user a question')
  records.driver={route:'local-acp-fake',cliSessionId:'cli-fake',handedId:initial.id,model:'default',cwd:h.home}
  const seen = { submitted:[],accepted:[],cancels:0 }
  const adapter = syntheticAdapter(h,records,'card',seen)
  const first = collect(adapter.stream(opts([initial,question],AbortSignal.timeout(3000))))
  await h.waitUntil(() => seen.submitted.length === 1)
  const live = adapter.live.get('driver')
  let given
  live.pending.set('card-call',{name:action === 'approval' ? 'approve_agent_action' : 'ask_user', resolve:value=>{given=value}})
  live.engineSession.push({type:'call',name:'ask_user',args:{question:'Continue?'},dshCallId:'card-call'})
  assert.equal((await first).kind,'tool-calls')
  const {id,result} = await peerResult(h,`card-${action}`)
  await assert.rejects(collect(adapter.stream(opts([initial,question,result],AbortSignal.timeout(2000)))),error=>error.code==='LOCAL_AGENT_BUSY')
  assert.equal(records.driver.handedId,question.id)
  assert.equal(given,undefined)
  assert.equal(h.rt.coordination.getExternalReceipt(id).status,'pending')
  assert.equal(seen.submitted.length,1)
  const answer = action === 'approval'
    ? {id:'decision',role:'tool',toolCallId:'card-call',content:[{type:'text',text:'approved'}]}
    : user('decision','actual card answer')
  const controller = new AbortController()
  const next = collect(adapter.stream(opts([initial,question,result,answer],controller.signal)))
  await h.waitUntil(() => live.queue.length === 1)
  assert.equal(live.queue.length,1)
  assert.equal(given.text,action === 'approval' ? 'approved' : 'actual card answer')
  assert.equal(h.rt.coordination.getExternalReceipt(id).status,'pending')
  assert.equal(seen.submitted.length,1)
  if (action === 'stop') {
    controller.abort(new Error('stop before queued prompt dispatch'))
    assert.equal((await next).kind,'aborted')
    await adapter.dispose()
    await h.rt.save({required:true}); await h.rt.flushInflight(); await h.ctx.dispose()
    const recovered = await boot(t,h.home,sid=>sid==='driver'?[receipt(result.source)]:[])
    assert.equal(byExchange(recovered,'driver',id).length,0)
    const actual = {submitted:[],accepted:[],cancels:0}
    const resumed = syntheticAdapter(recovered,recovered.rt.state.localAgents.sessions,'accept',actual)
    assert.equal((await collect(resumed.stream(opts([question,user('next','continue')],AbortSignal.timeout(2000))))).kind,'stop')
    assert.equal(actual.accepted.filter(text=>text.includes('RESULT-card-stop')).length,1)
    assert.equal(recovered.rt.coordination.getExternalReceipt(id).status,'confirmed')
    await resumed.dispose(); await recovered.ctx.dispose()
  } else {
    seen.release()
    assert.equal((await next).kind,'stop')
    assert.equal(seen.submitted.filter(text=>text.includes(`RESULT-card-${action}`)).length,1)
    assert.equal(h.rt.coordination.getExternalReceipt(id).status,'confirmed')
    await adapter.dispose()
  }
})

test('recovered receipt uses existing last-mile content redaction even without host history', async t => {
  const h=await startHost(t,{captureResume:true,prepareSeed:configureAcp})
  // Harmless synthetic markers exercise the normal redaction callback, not a secret store.
  h.rt.redactSecrets=text=>text.replaceAll('RESULT-redaction','[redacted-one] marker-two')
  const {id}=await peerResult(h,'redaction')
  const payload=JSON.stringify(h.rt.coordination.getExternalReceipt(id).payload)
  assert.ok(!payload.includes('RESULT-redaction'))
  assert.ok(payload.includes('[redacted-one]'))
  h.rt.redactSecrets=text=>text.replaceAll('marker-two','[redacted-two]')
  const seen={submitted:[],accepted:[],cancels:0}
  const adapter=syntheticAdapter(h,h.rt.state.localAgents.sessions,'accept',seen)
  assert.equal((await collect(adapter.stream(opts([user('new','next input')],AbortSignal.timeout(2000))))).kind,'stop')
  assert.ok(seen.accepted[0].includes('[redacted-one] [redacted-two]'))
  assert.ok(!seen.accepted[0].includes('marker-two'))
  assert.equal(h.rt.coordination.getExternalReceipt(id).status,'confirmed')
  await adapter.dispose()
})

test('missing attachment projection is held rather than confirming an incomplete result', async t => {
  const h=await startHost(t,{captureResume:true,prepareSeed:configureAcp})
  const id='reply:attachment', source={kind:SOURCE_KIND,role:'reply',exchangeId:id,replyTo:'attachment',externalPeerReceipt:'attachment-mark'}
  const message={id:'attachment-message',role:'user',source,content:[{type:'text',text:'RESULT-attachment'},{type:'file',attachment:{kind:'test',name:'result.txt'}}]}
  assert.equal(h.rt.coordination.registerExternalReceipt({deliveryId:id,ownerId:'attachment',botId:'driver',address:{foreground:true},sessionId:'driver',route:'local-acp-fake',message}),true)
  assert.equal(h.rt.coordination.takeExternalHostReceipt('driver',source),true)
  const seen={submitted:[],accepted:[],cancels:0}
  const adapter=syntheticAdapter(h,h.rt.state.localAgents.sessions,'accept',seen)
  assert.equal((await collect(adapter.stream(opts([user('new','next input')],AbortSignal.timeout(2000))))).kind,'stop')
  assert.equal(seen.accepted.some(text=>text.includes('RESULT-attachment')),false)
  assert.equal(h.rt.coordination.getExternalReceipt(id).status,'held')
  assert.equal(h.rt.coordination.getExternalReceipt(id).payload.reason,'message-projection-unverified')
  assert.ok((await h.rt.diagnostics.entries()).some(entry=>entry.code==='EXTERNAL_PEER_RECEIPT_HELD' && entry.text.includes(id)))
  await adapter.dispose()
})

test('actual background terminal peer_result persists external receipt before host wake and settlement', async t => {
  const key='background-terminal'
  const h=await startHost(t,{captureResume:true,prepareSeed:state=>{
    configureAcp(state)
    state.bots.planner.tasks=[{id:'child-task',sessionId:'child-sid',status:'running',title:'Child work',origin:'bot-handoff',exchangeId:key,createdAt:1,updatedAt:1}]
  }})
  const work=h.rt.openWork(key,{from:'driver',to:'planner',goal:'Background peer',toSession:'child-sid',toTaskId:'child-task'})
  const id=`reply:${key}`, obligation=`peer-result:${key}`
  const agent=h.agentOf('driver'), original=agent.followup
  let beforeWake=false
  agent.followup=message=>{
    if (message.source?.exchangeId===id) {
      assert.equal(h.rt.coordination.getExternalReceipt(id).status,'awaiting_host')
      assert.equal(h.rt.coordination.hasPendingObligation(obligation),true)
      beforeWake=true
    }
    return original(message)
  }
  assert.equal(await h.rt.stopTask('planner','child-task'),true)
  await h.waitUntil(()=>beforeWake && !h.rt.coordination.hasPendingObligation(obligation))
  assert.equal(beforeWake,true)
  const delivered=byExchange(h,'driver',id)
  assert.equal(delivered.length,1)
  assert.equal(h.rt.state.works?.[key],undefined)
  assert.equal(h.rt.botOf('planner').tasks[0].status,'stopped')
  h.emit('driver','user/message',{source:delivered[0].source,content:delivered[0].content})
  assert.equal(h.rt.coordination.getExternalReceipt(id).status,'pending')
  assert.equal(h.rt.coordination.hasPendingObligation(obligation),false)
  assert.equal(h.rt.coordination.getExternalReceipt(id).payload.message.source.workRef,work.ref)
})

for (const mode of ['rotation','closed-task','crash']) test(`durable external receipt target: ${mode}`, async t => {
  const isTask = mode !== 'crash'
  const h = await startHost(t,{captureResume:true,prepareSeed:state=>{
    configureAcp(state)
    if (isTask) state.bots.driver.tasks=[{id:'task-1',sessionId:'task-old',status:'waiting_work',title:'Task',goal:'Task',createdAt:1,updatedAt:1,segments:[]}]
  }})
  const sid = isTask ? 'task-old' : 'driver'
  const {id,result} = await peerResult(h,mode,sid)
  const entry = h.rt.coordination.getExternalReceipt(id)
  if (mode === 'crash') {
    assert.equal(h.rt.coordination.beginExternalPrompt([id],{id:'crash-attempt',route:'local-acp-fake',sessionId:sid,cliSessionId:'cli-crash'}),true)
    assert.equal(h.rt.coordination.getExternalReceipt(id).status,'sent')
  } else {
    const task = h.rt.botOf('driver').tasks[0]
    if (mode === 'rotation') {task.segments.push({sessionId:sid});task.sessionId='task-new'}
    else task.status='completed'
    assert.deepEqual(entry.address,{taskId:'task-1'})
  }
  await h.rt.save({required:true}); await h.rt.flushInflight(); await h.ctx.dispose()
  const recovered = await boot(t,h.home,target=>target===sid?[receipt(result.source)]:[])
  const dest = mode === 'rotation' ? 'task-new' : 'driver'
  const expected = mode === 'rotation' ? 'pending' : 'held'
  assert.equal(recovered.rt.coordination.getExternalReceipt(id).status,expected)
  assert.equal(byExchange(recovered,'driver',id).length,0)
  assert.equal(byExchange(recovered,'task-old',id).length,0)
  assert.equal(byExchange(recovered,'task-new',id).length,0)
  if (isTask) assert.equal(recovered.rt.botOf('driver').tasks[0].status,mode==='rotation'?'waiting_work':'completed')
  const seen = {submitted:[],accepted:[],cancels:0}
  const resumed = syntheticAdapter(recovered,recovered.rt.state.localAgents.sessions,'accept',seen)
  assert.equal((await collect(resumed.stream(opts([user('next','next input')],AbortSignal.timeout(2000),dest)))).kind,'stop')
  assert.equal(seen.accepted.filter(text=>text.includes(`RESULT-${mode}`)).length,mode==='rotation'?1:0)
  if (mode==='rotation') assert.equal(recovered.rt.coordination.getExternalReceipt(id).payload.attempt.sessionId,'task-new')
  assert.equal(recovered.rt.state.works?.[mode],undefined)
  await resumed.dispose(); await recovered.ctx.dispose()
})

// Independent review-only scenarios. All messages and adapters are synthetic.
async function enqueuePeer(h, key) {
  const work = h.rt.openWork(key, {from:'driver', to:'planner', goal:'Synthetic review fixture'})
  const id = `reply:${key}`
  assert.equal(answerSender(h.rt,'planner',{senderSessionId:'driver', exchangeId:key, workRef:work.ref},`RESULT-${key}`),true)
  await h.waitUntil(()=>h.rt.wasReplyDelivered('planner','driver',key))
  const delivered = byExchange(h,'driver',id)
  assert.equal(delivered.length,1)
  return {id,result:{...delivered[0],role:'user'}}
}

test('independent: exact host event before restart repairs awaiting_host window without another wake', async t=>{
  const h=await startHost(t,{captureResume:true,prepareSeed:configureAcp})
  const {id,result}=await enqueuePeer(h,'crash-before-host-handler')
  assert.equal(h.rt.coordination.getExternalReceipt(id).status,'awaiting_host')
  await h.rt.save({required:true}); await h.rt.flushInflight(); await h.ctx.dispose()
  const r=await boot(t,h.home,sid=>sid==='driver'?[receipt(result.source)]:[])
  assert.equal(byExchange(r,'driver',id).length,0)
  assert.equal(r.rt.coordination.getExternalReceipt(id).status,'pending')
  assert.equal(r.rt.coordination.deliveryStatus(id),'consumed')
  const seen={submitted:[],accepted:[],cancels:0}
  const adapter=syntheticAdapter(r,r.rt.state.localAgents.sessions,'accept',seen)
  try {
    assert.equal((await collect(adapter.stream(opts([user('next','continue')],AbortSignal.timeout(2000))))).kind,'stop')
    assert.equal(seen.accepted.filter(s=>s.includes('RESULT-crash-before-host-handler')).length,1)
    assert.equal(r.rt.coordination.getExternalReceipt(id).status,'confirmed')
  } finally {await adapter.dispose();await r.ctx.dispose()}
})

test('independent: multiple peer results share exact prompt, late stopped completion does not confirm', async t=>{
  const h=await startHost(t,{captureResume:true,prepareSeed:configureAcp})
  const a=await peerResult(h,'multi-first'), b=await peerResult(h,'multi-second')
  const seen={submitted:[],accepted:[],cancels:0}
  const adapter=syntheticAdapter(h,h.rt.state.localAgents.sessions,'wait',seen)
  const ctl=new AbortController()
  try {
    const p=collect(adapter.stream(opts([a.result,b.result],ctl.signal)))
    await h.waitUntil(()=>seen.submitted.length===1)
    assert.equal(seen.submitted.length,1)
    assert.ok(seen.submitted[0].includes('RESULT-multi-first'))
    assert.ok(seen.submitted[0].includes('RESULT-multi-second'))
    const first=h.rt.coordination.getExternalReceipt(a.id), second=h.rt.coordination.getExternalReceipt(b.id)
    assert.equal(first.status,'sent');assert.equal(second.status,'sent')
    assert.deepEqual(first.payload.attempt,second.payload.attempt)
    ctl.abort(new Error('synthetic stop'))
    assert.equal((await p).kind,'aborted')
    seen.release()
    await new Promise(resolve=>setImmediate(resolve))
    assert.equal(h.rt.coordination.getExternalReceipt(a.id).status,'held')
    assert.equal(h.rt.coordination.getExternalReceipt(b.id).status,'held')
  } finally {await adapter.dispose()}
})

test('independent: unavailable image does not certify complete result projection',async t=>{
  const h=await startHost(t,{captureResume:true,prepareSeed:configureAcp})
  const id='reply:missing-image', source={kind:SOURCE_KIND,role:'reply',exchangeId:id,replyTo:'missing-image',externalPeerReceipt:'synthetic-image-mark'}
  const message={id:'synthetic-image-msg',role:'user',source,content:[{type:'text',text:'RESULT-missing-image'},{type:'image',attachment:{attachmentId:'synthetic-not-found',name:'sample.png',mediaType:'image/png'}}]}
  assert.equal(h.rt.coordination.registerExternalReceipt({deliveryId:id,ownerId:source.replyTo,botId:'driver',address:{foreground:true},sessionId:'driver',route:'local-acp-fake',message}),true)
  assert.equal(h.rt.coordination.takeExternalHostReceipt('driver',source),true)
  const seen={submitted:[],accepted:[],cancels:0}
  const adapter=syntheticAdapter(h,h.rt.state.localAgents.sessions,'accept',seen)
  try {
    await collect(adapter.stream(opts([user('next','next input')],AbortSignal.timeout(2000))))
    console.log('IMAGE_PROJECTION',JSON.stringify({status:h.rt.coordination.getExternalReceipt(id).status,textOnly:seen.accepted[0]?.includes('RESULT-missing-image'),reason:h.rt.coordination.getExternalReceipt(id).payload.reason}))
    assert.equal(h.rt.coordination.getExternalReceipt(id).status,'held','missing projected image must not be confirmed as complete')
  } finally {await adapter.dispose()}
})

test('independent: held host enqueue does not report successful retry with zero delivery',async t=>{
  const h=await startHost(t,{captureResume:true,prepareSeed:configureAcp})
  const key='enqueue-fail',id=`reply:${key}`
  const w=h.rt.openWork(key,{from:'driver',to:'planner',goal:'Synthetic enqueue error'})
  const agent=h.agentOf('driver')
  const normal=agent.followup
  const payload={toId:'driver',fromId:'planner',sessionId:'driver',address:{foreground:true},role:'reply',exchangeId:id,replyTo:key,workRef:w.ref,text:'RESULT-enqueue-fail'}
  agent.followup=()=>{throw new Error('synthetic host enqueue failure')}
  await assert.rejects(h.rt.deliver(payload),/host enqueue could not be verified/)
  assert.equal(h.rt.coordination.getExternalReceipt(id).status,'held')
  assert.equal(byExchange(h,'driver',id).length,0)
  agent.followup=normal
  let outcome
  try {outcome=await h.rt.deliver({...payload,resent:true})}catch(error){outcome=error.code}
  console.log('HOST_ENQUEUE_RETRY',JSON.stringify({outcome,hostWakes:byExchange(h,'driver',id).length,receipt:h.rt.coordination.getExternalReceipt(id).status,hostReceipt:h.rt.coordination.getExternalReceipt(id).payload.hostSessionId}))
  assert.notEqual(outcome,id,'held unconsumed delivery is not a successful host enqueue')
  assert.equal(byExchange(h,'driver',id).length,0)
})

test('independent: desired native model must not disable receipt for still-applied ACP session',async t=>{
  const h=await startHost(t,{captureResume:true,prepareSeed:configureAcp})
  const bot=h.rt.botOf('driver')
  bot.appliedModel='local-acp-fake/default'
  bot.model='mock-native/default' // requested route has not been applied yet
  const {id,result}=await enqueuePeer(h,'switch-pending')
  h.emit('driver','user/message',{source:result.source,content:result.content})
  const seen={submitted:[],accepted:[],cancels:0}
  const adapter=syntheticAdapter(h,h.rt.state.localAgents.sessions,'wait',seen)
  const ctl=new AbortController()
  try {
    const p=collect(adapter.stream(opts([result],ctl.signal)))
    await h.waitUntil(()=>seen.submitted.length===1)
    assert.equal(seen.submitted.length,1)
    ctl.abort(new Error('synthetic stop'))
    assert.equal((await p).kind,'aborted')
    const row=h.rt.coordination.getExternalReceipt(id)
    console.log('QUEUED_MODEL_CHANGE',JSON.stringify({requested:bot.model,applied:bot.appliedModel,hostConsumed:h.rt.coordination.deliveryStatus(id),receipt:row?.status,submitted:seen.submitted.length}))
    assert.ok(row,'still-applied ACP route requires receipt even when requested model differs')
  } finally {await adapter.dispose()}
})

test('independent: awaiting host with verified missing event rebinds on existing replay path',async t=>{
  const h=await startHost(t,{captureResume:true,prepareSeed:configureAcp})
  const {id,result}=await enqueuePeer(h,'unconsumed-host-restart')
  assert.equal(h.rt.coordination.getExternalReceipt(id).status,'awaiting_host')
  await h.rt.save({required:true});await h.rt.flushInflight();await h.ctx.dispose()
  const r=await boot(t,h.home,()=>[])
  try {
    const copies=byExchange(r,'driver',id)
    console.log('HOST_UNCONSUMED_REPLAY',JSON.stringify({copies:copies.length,receipt:r.rt.coordination.getExternalReceipt(id)?.status,host:r.rt.coordination.deliveryStatus(id)}))
    assert.equal(copies.length,1)
    assert.notEqual(copies[0].source.externalPeerReceipt,result.source.externalPeerReceipt)
    assert.equal(r.rt.coordination.getExternalReceipt(id).payload.messageId,copies[0].id)
    r.emit('driver','user/message',{source:copies[0].source,content:copies[0].content})
    assert.equal(r.rt.coordination.getExternalReceipt(id).status,'pending')
    assert.equal(r.rt.coordination.deliveryStatus(id),'consumed')
  } finally {await r.ctx.dispose()}
})

test('held host failure preserves upstream obligation across restart until independent evidence', async t => {
  const h = await startHost(t,{captureResume:true,prepareSeed:configureAcp})
  const key='held-upstream', id=`reply:${key}`, obligation=`peer-result:${key}`
  const work=h.rt.openWork(key,{from:'driver',to:'planner',goal:'Synthetic held result'})
  const payload={toId:'driver',fromId:'planner',sessionId:'driver',address:{foreground:true},role:'reply',exchangeId:id,replyTo:key,workRef:work.ref,text:'RESULT-held-upstream'}
  assert.equal(h.rt.coordination.commitObligation({id:obligation,kind:'peer_result',ownerId:key,botId:'driver',address:payload.address,deliveryId:id,payload}),true)
  h.agentOf('driver').followup=()=>{throw new Error('synthetic uncertain enqueue')}
  await assert.rejects(h.rt.deliver(payload),/host enqueue could not be verified/)
  const saved=h.rt.coordination.getExternalReceipt(id)
  assert.equal(saved.status,'held')
  assert.equal(saved.payload.hostSessionId,undefined)
  await h.rt.save({required:true});await h.rt.flushInflight();await h.ctx.dispose()
  const r=await boot(t,h.home,()=>[])
  try {
    assert.equal(r.rt.coordination.hasPendingObligation(obligation),true)
    assert.equal(byExchange(r,'driver',id).length,0)
    await assert.rejects(r.rt.deliver({...payload,resent:true,deferred:true}),error=>error.code==='bot/unresolved-return')
    assert.equal(r.rt.coordination.takeExternalHostReceipt('driver',{...saved.payload.message.source,externalPeerReceipt:'wrong'}),false)
    assert.equal(r.rt.coordination.getExternalReceipt(id).payload.hostSessionId,undefined)
    r.emit('driver','user/message',{source:saved.payload.message.source,content:saved.payload.message.content})
    assert.equal(r.rt.coordination.getExternalReceipt(id).payload.hostSessionId,'driver')
    assert.equal(r.rt.coordination.getExternalReceipt(id).status,'held')
    assert.equal(await r.rt.deliver({...payload,resent:true}),id)
    assert.equal(byExchange(r,'driver',id).length,0)
  } finally {await r.ctx.dispose()}
})

function imageReceipt(h, key, {offloaded=false}={}) {
  const id=`reply:${key}`, source={kind:SOURCE_KIND,role:'reply',exchangeId:id,replyTo:key,externalPeerReceipt:`mark-${key}`}
  const attachment={attachmentId:`synthetic-${key}`,name:'sample.png',mediaType:'image/png',width:1,height:1}
  const message={id:`message-${key}`,role:'user',source,content:[{type:'text',text:`RESULT-${key}`},{type:'image',attachment,...(offloaded?{offloaded:true}:{})}]}
  assert.equal(h.rt.coordination.registerExternalReceipt({deliveryId:id,ownerId:key,botId:'driver',address:{foreground:true},sessionId:'driver',route:'local-acp-fake',message}),true)
  assert.equal(h.rt.coordination.takeExternalHostReceipt('driver',source),true)
  return {id,message}
}

for (const projection of ['valid','unsupported','offloaded','omitted','mixed']) test(`per-result image projection: ${projection}`, async t => {
  const h=await startHost(t,{captureResume:true,prepareSeed:configureAcp})
  const {id,message}=imageReceipt(h,projection,{offloaded:projection==='offloaded'})
  const observed=projection==='omitted'?{...message,content:message.content.slice(0,1)}:message
  const seen={submitted:[],accepted:[],cancels:0}
  const adapter=syntheticAdapter(h,h.rt.state.localAgents.sessions,'accept',seen)
  adapter.deps.attachments={readImage:async ref=>({ref,data:Buffer.from('synthetic-image-bytes')}),imageHostPath:()=>undefined}
  if (projection==='unsupported') adapter.engine('local-acp-fake').supportsImages=()=>false
  const good=projection==='mixed'?await peerResult(h,'mixed-good'):undefined
  if (projection==='mixed') adapter.deps.attachments.readImage=async()=>{throw new Error('synthetic image missing')}
  try {
    const input=[observed,...(good?[good.result]:[]),user('new-input','continue')]
    assert.equal((await collect(adapter.stream(opts(input,AbortSignal.timeout(2000))))).kind,'stop')
    const row=h.rt.coordination.getExternalReceipt(id)
    const valid=projection==='valid'
    assert.equal(row.status,valid?'confirmed':'held')
    assert.equal(seen.accepted.some(text=>text.includes(`RESULT-${projection}`) && !text.includes('RESULT-mixed-good')),valid)
    assert.equal(seen.blocks.flat().some(block=>block.type==='image' && block.data===Buffer.from('synthetic-image-bytes').toString('base64')),valid)
    if (!valid) assert.ok(row.payload.message)
    if (good) {
      assert.ok(seen.accepted.some(text=>text.includes('RESULT-mixed-good')))
      assert.equal(h.rt.coordination.getExternalReceipt(good.id).status,'confirmed')
      assert.ok(!seen.accepted.some(text=>text.includes('RESULT-mixed\n')||text.endsWith('RESULT-mixed')))
    }
  } finally {await adapter.dispose()}
})

for (const region of ['foreground','task','room']) test(`physical route selection outranks Bot-wide model: ${region}`, async t => {
  const h=await startHost(t,{captureResume:true,prepareSeed:state=>{
    configureAcp(state)
    if(region==='task') state.bots.driver.tasks=[{id:'task-1',sessionId:'task-physical',status:'waiting_work',title:'Task',goal:'Task',createdAt:1,updatedAt:1,segments:[]}]
  }})
  const bot=h.rt.botOf('driver')
  const sid=region==='task'?'task-physical':region==='room'?'g-driver':'driver'
  const address=region==='task'?{taskId:'task-1'}:region==='room'?{roomId:'r1'}:{foreground:true}
  // The foreground may still be native while the desired model is ACP. A task
  // or room may already be ACP while another selection failed on the Bot.
  bot.model=region==='foreground'?'local-acp-fake/default':'mock-native/default'
  bot.appliedModel='mock-native/default'
  const chosen=region==='foreground'?'mock-native':'local-acp-fake'
  h.rt.state.sessionModelSelections??={}
  h.rt.state.sessionModelSelections[sid]={requested:{provider:'mock-native',model:'default'},resolved:{provider:chosen,model:'default'}}
  const key=`physical-${region}`, id=`reply:${key}`
  const w=h.rt.openWork(key,{from:'driver',to:'planner',goal:'Synthetic physical route'})
  await h.rt.deliver({toId:'driver',fromId:'planner',sessionId:sid,address,role:'reply',exchangeId:id,replyTo:key,workRef:w.ref,text:`RESULT-${key}`})
  const calls=byExchange(h,sid,id)
  assert.equal(calls.length,1)
  const row=h.rt.coordination.getExternalReceipt(id)
  if (region==='foreground') {assert.equal(row,undefined);return}
  assert.equal(row.payload.route,'local-acp-fake')
  assert.deepEqual(row.address,address)
  h.emit(sid,'user/message',{source:calls[0].source,content:calls[0].content})
  assert.equal(h.rt.coordination.getExternalReceipt(id).status,'pending')
  await h.rt.save({required:true});await h.rt.flushInflight();await h.ctx.dispose()
  const r=await boot(t,h.home,target=>target===sid?[receipt(calls[0].source)]:[])
  try {
    assert.equal(r.rt.coordination.getExternalReceipt(id).status,'pending')
    assert.equal(r.rt.externalReceiptTarget(r.rt.coordination.getExternalReceipt(id)),sid)
    r.rt.observeExternalReceiptRoute(sid,'mock-native')
    assert.equal(r.rt.coordination.getExternalReceipt(id).status,'held')
    assert.equal(byExchange(r,sid,id).length,0)
  } finally {await r.ctx.dispose()}
})

test('new CLI receives confirmed result as bounded history, never repeats held or unknown marker', async t=>{
  const h=await startHost(t,{captureResume:true,prepareSeed:configureAcp})
  const good=await peerResult(h,'historic-good'), held=await peerResult(h,'historic-held')
  h.rt.holdExternalReceipt(h.rt.coordination.getExternalReceipt(held.id),'synthetic uncertain prompt')
  const first={submitted:[],accepted:[],cancels:0}
  const adapter=syntheticAdapter(h,h.rt.state.localAgents.sessions,'accept',first)
  await collect(adapter.stream(opts([good.result,held.result,user('first','first input')],AbortSignal.timeout(2000))))
  assert.equal(h.rt.coordination.getExternalReceipt(good.id).status,'confirmed')
  await adapter.dispose()
  const attempt=h.rt.coordination.getExternalReceipt(good.id).payload.attempt
  // A genuinely new CLI, not an ordinary resume with an absent cursor.
  delete h.rt.state.localAgents.sessions.driver
  const next={submitted:[],accepted:[],cancels:0}
  const fresh=syntheticAdapter(h,h.rt.state.localAgents.sessions,'accept',next)
  const unknown={...good.result,id:'unknown',source:{...good.result.source,exchangeId:'reply:expired',externalPeerReceipt:'unknown-mark'},content:[{type:'text',text:'RESULT-UNKNOWN-EXPIRED'}]}
  try {
    await collect(fresh.stream(opts([good.result,held.result,unknown,user('next','next input')],AbortSignal.timeout(2000))))
    assert.ok(next.accepted[0].includes('Historical completed peer result'))
    assert.ok(next.accepted[0].includes('RESULT-historic-good'))
    assert.ok(!next.accepted[0].includes('RESULT-historic-held'))
    assert.ok(!next.accepted[0].includes('RESULT-UNKNOWN-EXPIRED'))
    assert.deepEqual(h.rt.coordination.getExternalReceipt(good.id).payload.attempt,attempt)
    assert.equal(h.rt.coordination.getExternalReceipt(held.id).status,'held')
  } finally {await fresh.dispose()}
})

test('fresh rotated task CLI recovers confirmed historical text from exact prior part', async t=>{
  const h=await startHost(t,{captureResume:true,prepareSeed:state=>{
    configureAcp(state)
    state.bots.driver.tasks=[{id:'task-hist',sessionId:'task-hist-old',status:'waiting_work',title:'Task',goal:'Task',createdAt:1,updatedAt:1,segments:[]}]
  }})
  const old='task-hist-old', dest='task-hist-new'
  const {id,result}=await peerResult(h,'historical-rotation',old)
  const seen={submitted:[],accepted:[],cancels:0}, adapter=syntheticAdapter(h,h.rt.state.localAgents.sessions,'accept',seen)
  await collect(adapter.stream(opts([result,user('old-input','old input')],AbortSignal.timeout(2000),old)))
  assert.equal(h.rt.coordination.getExternalReceipt(id).status,'confirmed')
  const attempt=h.rt.coordination.getExternalReceipt(id).payload.attempt
  await adapter.dispose()
  const task=h.rt.botOf('driver').tasks[0]; task.segments.push({sessionId:old});task.sessionId=dest
  await h.rt.save({required:true});await h.rt.flushInflight();await h.ctx.dispose()
  const r=await boot(t,h.home,sid=>sid===old?[{type:'user/message',data:{source:result.source,content:result.content}}]:[], host=>{
    // The logical task must still be active for a new CLI to receive its history.
    // A confirmed receipt is not authority to revive an orphaned task.
    host.agentOf(dest).status='running'
  })
  assert.equal(r.rt.botOf('driver').tasks[0].status,'waiting_work')
  const next={submitted:[],accepted:[],cancels:0}, fresh=syntheticAdapter(r,r.rt.state.localAgents.sessions,'accept',next)
  try {
    await collect(fresh.stream(opts([user('new-input','continue task')],AbortSignal.timeout(2000),dest)))
    assert.ok(next.accepted[0].includes('Historical completed peer result'))
    assert.ok(next.accepted[0].includes('RESULT-historical-rotation'))
    assert.deepEqual(r.rt.coordination.getExternalReceipt(id).payload.attempt,attempt)
    assert.equal(byExchange(r,dest,id).length,0)
    assert.equal(r.rt.state.works?.['historical-rotation'],undefined)
  } finally {await fresh.dispose();await r.ctx.dispose()}
})

test('cancelled inbox and deleted recipient minimize bodies without pruning unresolved live Bot', async t=>{
  const h=await startHost(t,{captureResume:true,prepareSeed:configureAcp})
  const {id,result}=await enqueuePeer(h,'cancelled-projection')
  const c=h.rt.coordination
  assert.equal(c.holdExternalReceipt(id,'host-inbox-discarded',{cancel:true}),true)
  assert.equal(c.getExternalReceipt(id).status,'cancelled')
  assert.equal(c.getExternalReceipt(id).payload.message,undefined)
  const active=await peerResult(h,'unresolved-live')
  assert.equal(c.closeExternalReceiptsForBot('driver'),false)
  assert.ok(c.getExternalReceipt(active.id).payload.message)
  const source={kind:SOURCE_KIND,role:'reply',exchangeId:'reply:deleted',replyTo:'deleted',externalPeerReceipt:'deleted-mark'}
  assert.equal(c.registerExternalReceipt({deliveryId:source.exchangeId,ownerId:'deleted',botId:'planner',address:{foreground:true},sessionId:'planner',route:'local-acp-fake',message:{id:'deleted-message',role:'user',source,content:result.content}}),true)
  assert.equal(c.holdExternalReceipt(source.exchangeId,'uncertain'),true)
  assert.equal(c.closeExternalReceiptsForBot('planner'),false)
  // Only the synthetic host's saved deletion proof permits minimization.
  delete h.rt.state.bots.planner
  await h.rt.save({required:true})
  assert.equal(c.closeExternalReceiptsForBot('planner'),true)
  const deleted=c.getExternalReceipt(source.exchangeId)
  assert.equal(deleted.payload.priorStatus,'held')
  assert.equal(deleted.payload.message,undefined)
  assert.equal(deleted.status,'cancelled')
  assert.equal(c.getExternalReceipt(active.id).status,'pending')
  assert.ok(c.getExternalReceipt(active.id).payload.message)
})

// Integration controls exercise real adapter state and correlated in-memory RPCs.
test('combined native queued peer claimed on same physical ACP part registers exactly once', async t => {
  const h = await startHost(t, { captureResume: true, prepareSeed: state => {
    configureAcp(state)
    state.bots.driver.model = 'mock-native/default'
    state.bots.driver.appliedModel = 'mock-native/default'
  } })
  const key = 'same-part-native-queued', id = `reply:${key}`
  await h.tool('continuous_run', { action: 'start', title: 'Cross-route receipt', objective: 'One result', acceptance: 'One charge', max_total_turns: 1, stages: [{ id: 'S', title: 'Receipt' }] })
  const reservation = await h.rt.continuousBeforeDispatch('driver', { toBotId: 'planner' })
  assert.equal(reservation.ok, true)
  const work = h.rt.openWork(key, { from: 'driver', to: 'planner', goal: 'Synthetic queued result' })
  await h.rt.continuousBindDispatch('driver', { reservationId: reservation.reservationId, runId: reservation.runId, exchangeId: key, ref: work.ref, toBotId: 'planner' })
  assert.equal(h.rt.continuousNoteDispatch('driver', { reservationId: reservation.reservationId, runId: reservation.runId, exchangeId: key, ref: work.ref, toBotId: 'planner' }), true)
  assert.equal(answerSender(h.rt, 'planner', { senderSessionId: 'driver', exchangeId: key, workRef: work.ref }, 'RESULT-SAME-PART'), true)
  await h.waitUntil(() => byExchange(h, 'driver', id).length === 1)
  const result = { ...byExchange(h, 'driver', id)[0], role: 'user' }
  assert.equal(h.rt.coordination.getExternalReceipt(id), undefined)
  assert.equal(result.source.externalPeerReceipt, undefined)
  assert.ok(result.source.transferId)
  h.rt.state.sessionModelSelections ??= {}
  h.rt.state.sessionModelSelections.driver = { requested: { provider: 'local-acp-fake', model: 'default' }, resolved: { provider: 'local-acp-fake', model: 'default' } }
  await h.rt.prepareQueuedExternalReceipts(h.rt.botOf('driver'))
  assert.equal(h.rt.coordination.getExternalReceipt(id)?.status, 'awaiting_host')
  h.emit('driver', 'user/message', result)
  h.emit('driver', 'user/message', result)
  const row = h.rt.coordination.getExternalReceipt(id)
  assert.equal(row.status, 'pending')
  assert.equal(row.payload.marker, result.source.transferId)
  assert.equal(row.payload.messageId, result.id)
  assert.equal(h.rt.coordination.listExternalReceipts('driver').filter(entry => entry.deliveryId === id).length, 1)
  assert.equal(h.rt.coordination.deliveryStatus(id), 'consumed')
  const seen = { submitted: [], accepted: [], cancels: 0 }
  const adapter = syntheticAdapter(h, h.rt.state.localAgents.sessions, 'accept', seen)
  try {
    assert.equal((await collect(adapter.stream(opts([result], AbortSignal.timeout(2000))))).kind, 'stop')
    assert.equal(seen.accepted.filter(text => text.includes('RESULT-SAME-PART')).length, 1)
    assert.equal(h.rt.coordination.getExternalReceipt(id).status, 'confirmed')
    assert.equal(byExchange(h, 'driver', id).length, 1)
    assert.equal(h.rt.botOf('driver').continuous.totalTurns, 1)
    assert.equal(h.rt.botOf('driver').continuous.events.filter(e => e.kind === 'dispatch').length, 1)
    assert.equal(h.rt.state.works?.[key], undefined)
  } finally { await adapter.dispose() }
})

for (const action of ['complete', 'stop']) test(`combined partial cards, report and result: ${action}`, async t => {
  const h = await startHost(t, { captureResume: true, prepareSeed: configureAcp })
  const records = h.rt.state.localAgents.sessions
  const seen = { submitted: [], accepted: [], cancels: 0 }
  const adapter = syntheticAdapter(h, records, 'card', seen)
  t.after(() => adapter.dispose())
  const opening = user('opening', 'ask two questions')
  const p = collect(adapter.stream(opts([opening], AbortSignal.timeout(3000))))
  await h.waitUntil(() => seen.submitted.length === 1)
  const live = adapter.live.get('driver')
  const answers = []
  for (const callId of ['a', 'b']) {
    live.pending.set(callId, { name: 'ask_user', resolve: value => answers.push([callId, value.text]) })
    live.engineSession.push({ type: 'call', name: 'ask_user', args: { question: callId }, dshCallId: callId })
  }
  assert.equal((await p).kind, 'tool-calls')
  const { id, result } = await peerResult(h, `combined-${action}`)
  const report = { ...user('report', 'ordinary peer report'), source: { kind: SOURCE_KIND, role: 'report' } }
  const answer = callId => ({ ...user(`answer-${callId}`, `choice-${callId}`), source: { kind: 'user-question-reply', callId } })
  const batch = [opening, result, report, answer('a')]
  await assert.rejects(collect(adapter.stream(opts(batch, AbortSignal.timeout(2000)))), error => error.code === 'LOCAL_AGENT_BUSY')
  assert.deepEqual(answers, [['a', 'choice-a']])
  assert.ok(live.pending.has('b'))
  assert.equal(records.driver.handedId, opening.id)
  assert.equal(h.rt.coordination.getExternalReceipt(id).status, 'pending')
  await assert.rejects(collect(adapter.stream(opts(batch, AbortSignal.timeout(2000)))), error => error.code === 'LOCAL_AGENT_BUSY')
  assert.equal(answers.length, 1)
  const ctl = new AbortController()
  const next = collect(adapter.stream(opts([...batch, answer('b')], ctl.signal)))
  await h.waitUntil(() => live.queue.length === 1)
  assert.equal(live.queue.length, 1)
  assert.deepEqual(live.queue[0].externalReceipts, [id])
  assert.deepEqual(answers, [['a', 'choice-a'], ['b', 'choice-b']])
  assert.equal(h.rt.coordination.getExternalReceipt(id).status, 'pending')
  assert.equal(seen.submitted.length, 1)
  if (action === 'stop') {
    ctl.abort(new Error('synthetic stop before queue dispatch'))
    assert.equal((await next).kind, 'aborted')
    seen.release() // late completion belongs to old prompt only
    assert.equal(h.rt.coordination.getExternalReceipt(id).status, 'pending')
    assert.equal(seen.submitted.length, 1)
    await adapter.dispose()
    const resumedSeen = { submitted: [], accepted: [], cancels: 0 }
    const resumed = syntheticAdapter(h, records, 'accept', resumedSeen)
    try {
      assert.equal((await collect(resumed.stream(opts([...batch, answer('b'), user('next', 'continue')], AbortSignal.timeout(2000))))).kind, 'stop')
      assert.equal(resumedSeen.accepted.filter(text => text.includes('RESULT-combined-stop')).length, 1)
    } finally { await resumed.dispose() }
  } else {
    seen.release()
    assert.equal((await next).kind, 'stop')
    assert.equal(seen.submitted.filter(text => text.includes('RESULT-combined-complete')).length, 1)
    assert.equal(seen.submitted.filter(text => text.includes('ordinary peer report')).length, 1)
  }
  assert.equal(h.rt.coordination.getExternalReceipt(id).status, 'confirmed')
  assert.equal(byExchange(h, 'driver', id).length, 1)
})

for (const mode of ['accept', 'hold']) test(`combined peer-only input during MCP recovery: ${mode}`, async t => {
  const h = await startHost(t, { captureResume: true, prepareSeed: configureAcp })
  const seen = { submitted: [], accepted: [], cancels: 0, recovery: mode }
  const adapter = syntheticAdapter(h, h.rt.state.localAgents.sessions, 'accept', seen)
  t.after(() => adapter.dispose())
  const opening = user('opening', 'initial plain turn')
  assert.equal((await collect(adapter.stream(opts([opening], AbortSignal.timeout(2000))))).kind, 'stop')
  const live = adapter.live.get('driver')
  Object.assign(live.engineSession, { mcpMode: 'none', effectiveConfig: { mode: 'read-only', model: 'fixture-default' }, appliedMode: 'read-only' })
  adapter.ensureMcp = async () => ({ url: 'http://127.0.0.1:1/mcp', token: 'synthetic', close() {}, failAll() {} })
  const { id, result } = await peerResult(h, `reattach-${mode}`)
  const ctl = new AbortController()
  const stream = collect(adapter.stream(opts([opening, result], ctl.signal)))
  // Attach rejection listener before the held load can fail.
  const outcome = stream.then(value => ({ value }), error => ({ error }))
  await h.waitUntil(() => seen.loads === 1)
  assert.equal(seen.loads, 1)
  if (mode === 'hold') {
    assert.equal(h.rt.coordination.getExternalReceipt(id).status, 'pending')
    assert.equal(seen.submitted.length, 1)
    ctl.abort(new Error('cancel synthetic load'))
    assert.ok((await outcome).error)
    seen.releaseLoad()
    assert.equal(h.rt.coordination.getExternalReceipt(id).status, 'pending')
    assert.equal(seen.submitted.length, 1)
    assert.equal(live.mcpRecoveryHold, true)
  } else {
    assert.equal((await outcome).value.kind, 'stop')
    assert.equal(live.engineSession.mcpMode, 'http')
    assert.equal(seen.submitted.filter(text => text.includes('RESULT-reattach-accept')).length, 1)
    assert.equal(h.rt.coordination.getExternalReceipt(id).status, 'confirmed')
  }
  assert.equal(byExchange(h, 'driver', id).length, 1)
})

// Independent, synthetic integration-only controls.
test('review: native queue write-ahead survives host restart before CLI input', async t => {
  const h = await startHost(t, { captureResume: true, prepareSeed: state => {
    configureAcp(state)
    state.bots.driver.model = 'mock-native/default'
    state.bots.driver.appliedModel = 'mock-native/default'
  } })
  const key = 'review-native-queue-restart', id = `reply:${key}`
  const work = h.rt.openWork(key, { from: 'driver', to: 'planner', goal: 'Synthetic queued result' })
  assert.equal(answerSender(h.rt, 'planner', { senderSessionId: 'driver', exchangeId: key, workRef: work.ref }, 'RESULT-REVIEW-NATIVE-RESTART'), true)
  await h.waitUntil(() => byExchange(h, 'driver', id).length === 1 && h.rt.wasReplyDelivered('planner','driver',key))
  const original = { ...byExchange(h, 'driver', id)[0], role: 'user' }
  assert.equal(h.rt.coordination.getExternalReceipt(id), undefined)
  h.rt.state.sessionModelSelections ??= {}
  h.rt.state.sessionModelSelections.driver = { requested: { provider: 'local-acp-fake', model: 'default' }, resolved: { provider: 'local-acp-fake', model: 'default' } }
  h.rt.botOf('driver').model = 'local-acp-fake/default'
  h.rt.botOf('driver').appliedModel = 'local-acp-fake/default'
  await h.rt.prepareQueuedExternalReceipts(h.rt.botOf('driver'))
  assert.equal(h.rt.coordination.getExternalReceipt(id)?.status, 'awaiting_host')
  // Model a crash after the host persisted the input but before the receipt listener.
  await h.rt.save({ required: true }); await h.rt.flushInflight(); await h.ctx.dispose()
  const resumed = await boot(t,h.home,sid=>sid==='driver'?[receipt(original.source)]:[])
  assert.equal(resumed.rt.coordination.getExternalReceipt(id).status,'pending')
  assert.equal(resumed.rt.coordination.deliveryStatus(id),'consumed')
  assert.equal(byExchange(resumed,'driver',id).length,0)
  const seen = { submitted:[], accepted:[], cancels:0 }
  const adapter = syntheticAdapter(resumed,resumed.rt.state.localAgents.sessions,'accept',seen)
  try {
    assert.equal((await collect(adapter.stream(opts([original],AbortSignal.timeout(2000))))).kind,'stop')
    assert.equal(seen.accepted.filter(text=>text.includes('RESULT-REVIEW-NATIVE-RESTART')).length,1)
    assert.equal(resumed.rt.coordination.getExternalReceipt(id).status,'confirmed')
    assert.equal(resumed.rt.state.works?.[key],undefined)
  } finally { await adapter.dispose(); await resumed.ctx.dispose() }
})

test('review: partial card plus incomplete image receipt cannot contaminate a complete receipt', async t => {
  const h = await startHost(t,{captureResume:true,prepareSeed:configureAcp})
  const observations = { submitted:[], accepted:[], cancels:0 }
  const adapter = syntheticAdapter(h,h.rt.state.localAgents.sessions,'card',observations)
  t.after(()=>adapter.dispose())
  const opening=user('review-opening','open two synthetic cards')
  const first=collect(adapter.stream(opts([opening],AbortSignal.timeout(3000))))
  await h.waitUntil(()=>observations.submitted.length===1)
  const live=adapter.live.get('driver'), answered=[]
  for(const cid of ['one','two']) {
    live.pending.set(cid,{name:'ask_user',resolve:r=>answered.push([cid,r.text])})
    live.engineSession.push({type:'call',name:'ask_user',args:{question:cid},dshCallId:cid})
  }
  assert.equal((await first).kind,'tool-calls')
  const good=await peerResult(h,'review-complete')
  const key='review-image', id=`reply:${key}`
  const work=h.rt.openWork(key,{from:'driver',to:'planner',goal:'Synthetic image result'})
  await h.rt.deliver({fromId:'planner',toId:'driver',role:'reply',replyTo:key,exchangeId:id,workRef:work.ref,text:'RESULT-REVIEW-INCOMPLETE',images:[{attachmentId:'dummy-unavailable',mimeType:'image/png'}]})
  const missing={...byExchange(h,'driver',id)[0],role:'user'}
  h.emit('driver','user/message',missing)
  assert.equal(h.rt.coordination.getExternalReceipt(id).status,'pending')
  const answer=cid=>({...user(`answer-review-${cid}`,`choice-${cid}`),source:{kind:'user-question-reply',callId:cid}})
  const batch=[opening,good.result,missing,answer('one')]
  await assert.rejects(collect(adapter.stream(opts(batch,AbortSignal.timeout(2000)))),e=>e.code==='LOCAL_AGENT_BUSY')
  assert.deepEqual(answered,[['one','choice-one']])
  assert.ok(live.pending.has('two'))
  const next=collect(adapter.stream(opts([...batch,answer('two')],AbortSignal.timeout(3000))))
  await h.waitUntil(()=>live.queue.length===1)
  assert.equal(live.queue.length,1)
  assert.deepEqual(live.queue[0].externalReceipts,[good.id])
  assert.equal(h.rt.coordination.getExternalReceipt(id).status,'held')
  observations.release()
  assert.equal((await next).kind,'stop')
  assert.equal(h.rt.coordination.getExternalReceipt(good.id).status,'confirmed')
  assert.equal(h.rt.coordination.getExternalReceipt(id).status,'held')
  assert.equal(observations.submitted.filter(x=>x.includes('RESULT-review-complete')).length,1)
  assert.equal(observations.submitted.some(x=>x.includes('RESULT-REVIEW-INCOMPLETE')),false)
})


// Integration against the newest host settlement owner: a separate CLI receipt
// must not bypass durable withdrawal, claim a different row, or charge a wake.
test('combined receipt reader requires exact owner, source and transfer including joined input', async t => {
  const h = await startHost(t, { captureResume: true, prepareSeed: configureAcp })
  const { id, result } = await enqueuePeer(h, 'exact-joined-host')
  const db = h.rt.coordination
  const budget = structuredClone(h.rt.state.botRouting.tasks)
  for (const [sid, source] of [
    ['reviewer', result.source],
    ['driver', { ...result.source, role: 'request' }],
    ['driver', { ...result.source, senderSessionId: 'reviewer' }],
    ['driver', { ...result.source, transferId: 'wrong-transfer' }],
    ['driver', { ...result.source, externalPeerReceipt: 'wrong-marker' }],
  ]) {
    h.emit(sid, 'user/message', { source, content: result.content })
    assert.equal(db.getExternalReceipt(id).status, 'awaiting_host')
    assert.notEqual(db.deliveryStatus(id), 'consumed')
  }
  h.emit('driver', 'user/message', { source: { kind: 'bot', joined: [{ info: result.source }] }, content: result.content })
  await h.waitUntil(() => db.deliveryStatus(id) === 'consumed')
  assert.equal(db.getExternalReceipt(id).status, 'pending')
  assert.equal(db.deliveryStatus(id), 'consumed')
  h.emit('driver', 'user/message', { source: result.source, content: result.content })
  assert.equal(byExchange(h, 'driver', id).length, 1)
  assert.deepEqual(h.rt.state.botRouting.tasks, budget)
})

test('combined late host proof awaits cold sibling cleanup and does not settle a replaced transfer', async t => {
  const h = await startHost(t, { captureResume: true, prepareSeed: configureAcp })
  const { id, result } = await enqueuePeer(h, 'cold-external')
  const db = h.rt.coordination
  const original = db.lookupDelivery(id).row.args
  const budget = structuredClone(h.rt.state.botRouting.tasks)
  h.rt.restoreDelivery('driver', { ...original, receiptSessions: ['driver-cold'] })
  const cold = h.agentOf('driver-cold')
  cold.inbox.nextTurn.push({ ...result, id: 'old-cold-copy' })
  let attempted = false
  let allowFlush = false
  h.ctx.sessions.flush = async session => {
    if (session.id === 'driver-cold') {
      attempted = true
      if (!allowFlush) throw new Error('synthetic cold flush rejected')
    }
  }
  h.emit('driver', 'user/message', { source: result.source, content: result.content })
  await h.waitUntil(() => attempted)
  assert.equal(attempted, true)
  assert.equal(db.getExternalReceipt(id).status, 'pending')
  assert.notEqual(db.deliveryStatus(id), 'consumed')
  assert.equal(cold.inbox.nextTurn.length, 0)
  assert.ok(readFileSync(join(h.home, 'withdrawal-flushes.json'), 'utf8').includes('driver-cold'))
  // A new transfer sharing the coarse receipt key cannot be acknowledged by the
  // old external proof or removed by its withdrawal journal.
  h.rt.restoreDelivery('driver', { ...original, receiptSessions: ['driver-cold'], transferId: 'replacement-transfer' })
  cold.inbox.nextTurn.push({ ...result, id: 'new-cold-copy', source: { ...result.source, externalPeerReceipt: undefined, transferId: 'replacement-transfer' } })
  allowFlush = true
  await h.waitUntil(() => { try { readFileSync(join(h.home, 'withdrawal-flushes.json')); return false } catch { return true } }, 4000)
  assert.notEqual(db.deliveryStatus(id), 'consumed')
  assert.equal(db.lookupDelivery(id).row.args.transferId, 'replacement-transfer')
  assert.equal(cold.inbox.nextTurn[0]?.id, 'new-cold-copy')
  assert.equal(byExchange(h, 'driver', id).length, 1)
  assert.deepEqual(h.rt.state.botRouting.tasks, budget)
})


test('combined cold host proof after restart retains the row until failed withdrawal can flush', async t => {
  const h = await startHost(t, { captureResume: true, prepareSeed: configureAcp })
  const { id, result } = await enqueuePeer(h, 'restart-cold-external')
  const budget = structuredClone(h.rt.state.botRouting.tasks)
  const row = h.rt.coordination.lookupDelivery(id).row
  h.rt.restoreDelivery('driver', { ...row.args, receiptSessions: ['driver-cold'] })
  await h.rt.save({ required: true })
  await h.rt.flushInflight()
  await h.ctx.dispose()
  let attempted = false
  let allowFlush = false
  const r = await boot(t, h.home, sid => sid === 'driver' ? [receipt(result.source)] : [], async next => {
    next.agentOf('driver-cold').inbox.nextTurn.push({ ...result, id: 'restored-cold-copy' })
    next.ctx.sessions.flush = async session => {
      if (session.id === 'driver-cold') {
        attempted = true
        if (!allowFlush) throw new Error('synthetic cold flush unavailable')
      }
    }
  })
  const db = r.rt.coordination
  await r.waitUntil(() => attempted)
  assert.equal(attempted, true)
  assert.equal(db.getExternalReceipt(id).payload.hostSessionId, 'driver')
  assert.notEqual(db.deliveryStatus(id), 'consumed')
  assert.equal(r.agentOf('driver-cold').inbox.nextTurn.length, 0)
  assert.equal(byExchange(r, 'driver', id).length, 0)
  assert.deepEqual(r.rt.state.botRouting.tasks, budget)
  allowFlush = true
  await r.waitUntil(() => db.deliveryStatus(id) === 'consumed', 4000)
  assert.equal(db.deliveryStatus(id), 'consumed')
  assert.equal(byExchange(r, 'driver', id).length, 0)
})

test('combined missing withdrawal journal and flush cannot consume the external host row', async t => {
  const h = await startHost(t, { captureResume: true, prepareSeed: configureAcp })
  const { id, result } = await enqueuePeer(h, 'unrecorded-external')
  const db = h.rt.coordination
  const row = db.lookupDelivery(id).row
  h.rt.restoreDelivery('driver', { ...row.args, receiptSessions: ['driver-cold'] })
  const journal = join(h.home, 'withdrawal-flushes.json')
  mkdirSync(journal)
  h.agentOf('driver-cold').inbox.nextTurn.push({ ...result, id: 'cold-copy' })
  let attempted = false
  let allowFlush = false
  h.ctx.sessions.flush = async session => {
    if (session.id === 'driver-cold') {
      attempted = true
      if (!allowFlush) throw new Error('synthetic flush refused')
    }
  }
  h.emit('driver', 'user/message', { source: result.source, content: result.content })
  await h.waitUntil(() => attempted)
  assert.equal(attempted, true)
  assert.equal(db.getExternalReceipt(id).status, 'pending')
  assert.notEqual(db.deliveryStatus(id), 'consumed')
  // Only the test-owned synthetic obstruction is removed.
  rmSync(journal, { recursive: true })
  allowFlush = true
  await h.waitUntil(() => db.deliveryStatus(id) === 'consumed', 4000)
  assert.equal(db.deliveryStatus(id), 'consumed')
  assert.equal(byExchange(h, 'driver', id).length, 1)
})

// Independent exact-tree receipt review; synthetic owned inboxes only.
test('INTEGRATION-IR-01: discarding an old transfer cannot retire a same-key replacement', async t => {
  const h = await startHost(t, {captureResume:true, prepareSeed:configureAcp})
  const {id,result}=await enqueuePeer(h,'review-discard-old-transfer')
  const db=h.rt.coordination
  const original=db.lookupDelivery(id).row.args
  h.rt.restoreDelivery('driver',{...original,receiptSessions:['driver-cold'],transferId:'replacement-transfer'})
  assert.equal(db.lookupDelivery(id).row.args.transferId,'replacement-transfer')
  assert.equal(db.getExternalReceipt(id).status,'awaiting_host')
  const old=h.agentOf('driver-cold')
  const oldCopy={...result,id:'old-copy'}
  old.inbox.nextTurn.push(oldCopy)
  assert.equal(old.inbox.remove('old-copy'),true)
  for(const listener of h.ctx.listeners.get('agent/inbox/discarded')??[]) listener({agent:old,message:oldCopy})
  console.log('IR01',JSON.stringify({row:db.lookupDelivery(id).row,receipt:db.getExternalReceipt(id).status,unread:h.rt.unreadOf('driver').map(x=>x.transferId)}))
  assert.equal(db.lookupDelivery(id).row?.args.transferId,'replacement-transfer','old discard must retain new durable row')
  assert.equal(h.rt.unreadOf('driver').some(x=>x.transferId==='replacement-transfer'),true)
})

test('INTEGRATION-IR-02: exact joined receipt is not shadowed by a stale same-key source', async t => {
  const h=await startHost(t,{captureResume:true,prepareSeed:configureAcp})
  const {id,result}=await enqueuePeer(h,'review-joined-transfer')
  const db=h.rt.coordination
  h.emit('driver','user/message',{source:{...result.source,transferId:'stale-other-transfer',externalPeerReceipt:'stale-other-transfer',joined:[{info:result.source}]},content:result.content})
  await h.rt.flushInflight()
  console.log('IR02',JSON.stringify({host:db.deliveryStatus(id),external:db.getExternalReceipt(id).status,hostReader:db.getExternalReceipt(id).payload.hostSessionId}))
  assert.equal(db.getExternalReceipt(id).status,'pending','the exact joined source was read')
  await h.waitUntil(()=>db.deliveryStatus(id)==='consumed')
  assert.equal(db.deliveryStatus(id),'consumed')
})

test('INTEGRATION-IR-03: exact host event in intermediate owned physical part keeps CLI receipt pending',async t=>{
  const h=await startHost(t,{captureResume:true,prepareSeed:state=>{
    configureAcp(state)
    state.bots.driver.tasks=[{id:'review-task',sessionId:'task-original',status:'waiting_work',title:'Task',goal:'Task',createdAt:1,updatedAt:1,segments:[]}]
  }})
  const key='review-intermediate-reader', id=`reply:${key}`
  const work=h.rt.openWork(key,{from:'driver',to:'planner',goal:'Synthetic intermediate receipt fixture'})
  assert.equal(answerSender(h.rt,'planner',{senderSessionId:'driver',senderPart:'task-original',exchangeId:key,workRef:work.ref},`RESULT-${key}`),true)
  await h.waitUntil(()=>h.rt.wasReplyDelivered('planner','driver',key))
  const [result]=byExchange(h,'task-original',id)
  assert.ok(result)
  const db=h.rt.coordination
  const original=db.lookupDelivery(id).row.args
  assert.equal(db.getExternalReceipt(id).payload.sessionId,'task-original')
  const task=h.rt.botOf('driver').tasks[0]
  task.segments.push({sessionId:'task-original'},{sessionId:'task-middle'});task.sessionId='task-current'
  h.rt.restoreDelivery('task-current',{...original,receiptSessions:['task-original','task-middle']})
  assert.equal(db.lookupDelivery(id).row.sessionId,'task-current')
  assert.equal(h.rt.externalReceiptConversation(db.getExternalReceipt(id)),'task-current')
  h.emit('task-middle','user/message',{source:result.source,content:result.content})
  await h.waitUntil(()=>db.deliveryStatus(id)==='consumed')
  const initial={host:db.deliveryStatus(id),external:db.getExternalReceipt(id).status,hostReader:db.getExternalReceipt(id).payload.hostSessionId}
  console.log('IR03 live',JSON.stringify(initial))
  await h.rt.save({required:true}); await h.rt.flushInflight(); await h.ctx.dispose()
  const r=await boot(t,h.home,sid=>sid==='task-middle'?[receipt(result.source)]:[])
  const after=r.rt.coordination.getExternalReceipt(id)
  console.log('IR03 restart',JSON.stringify({host:r.rt.coordination.deliveryStatus(id),external:after.status,hostReader:after.payload.hostSessionId,reason:after.payload.reason,wakes:byExchange(r,'task-current',id).length}))
  assert.equal(initial.host,'consumed')
  assert.equal(initial.hostReader,'task-middle','verified historical physical reader must be recognized')
  assert.equal(initial.external,'pending')
  assert.equal(after.payload.hostSessionId,'task-middle')
  assert.equal(after.status,'pending')
})

test('receipt discard checks the row again before retiring replay or cancelling admission', async t => {
  const h = await startHost(t, { captureResume: true, prepareSeed: configureAcp })
  const { id, result } = await enqueuePeer(h, 'discard-race')
  const db = h.rt.coordination
  const original = db.lookupDelivery(id).row.args
  const budget = structuredClone(h.rt.state.botRouting.tasks)
  const retired = []
  h.rt.continuousRetireReplay = (...args) => retired.push(args)
  const discard = (source, agent) => {
    for (const listener of h.ctx.listeners.get('agent/inbox/discarded') ?? []) listener({ agent, message: { ...result, source } })
  }
  for (const [source, agent] of [
    [result.source, undefined],
    [result.source, h.agentOf('reviewer')],
    [{ ...result.source, senderSessionId: 'reviewer' }, h.agentOf('driver')],
    [{ ...result.source, replyTo: 'other-work' }, h.agentOf('driver')],
    [{ ...result.source, externalPeerReceipt: 'other-marker' }, h.agentOf('driver')],
  ]) {
    discard(source, agent)
    assert.equal(db.lookupDelivery(id).row.args.transferId, original.transferId)
    assert.equal(db.getExternalReceipt(id).status, 'awaiting_host')
  }
  const remove = db.removeDelivery
  for (const [sessionId, replacement] of [
    ['driver', { ...original, fromId: 'reviewer' }],
    ['task-other', { ...original, sessionId: 'task-other' }],
    ['driver', { ...original, transferId: 'race-replacement' }],
  ]) {
    h.rt.restoreDelivery('driver', original)
    db.removeDelivery = (key, expected) => {
      h.rt.restoreDelivery(sessionId, replacement)
      return remove(key, expected)
    }
    discard(result.source, h.agentOf('driver'))
    db.removeDelivery = remove
    assert.equal(db.lookupDelivery(id).row.sessionId, sessionId)
    assert.deepEqual(db.lookupDelivery(id).row.args, replacement)
    assert.equal(db.getExternalReceipt(id).status, 'awaiting_host')
    assert.deepEqual(retired, [])
  }
  assert.equal(db.lookupDelivery(id).row.args.transferId, 'race-replacement')
  assert.equal(h.rt.unreadOf('driver').some(args => args.transferId === 'race-replacement'), true)
  assert.equal(db.getExternalReceipt(id).status, 'awaiting_host')
  assert.deepEqual(retired, [])
  // A matching discard of the replacement may retire it but not the old receipt.
  discard({ ...result.source, transferId: 'race-replacement', externalPeerReceipt: undefined }, h.agentOf('driver'))
  assert.equal(db.lookupDelivery(id).row, undefined)
  assert.equal(db.getExternalReceipt(id).status, 'awaiting_host')
  assert.equal(retired.length, 1)
  assert.deepEqual(h.rt.state.botRouting.tasks, budget)
})

test('matching external inbox discard cancels admission without confirming CLI', async t => {
  const h = await startHost(t, { captureResume: true, prepareSeed: configureAcp })
  const { id, result } = await enqueuePeer(h, 'matching-discard')
  const agent = h.agentOf('driver')
  assert.equal(agent.inbox.remove(result.id), true)
  for (const listener of h.ctx.listeners.get('agent/inbox/discarded') ?? []) listener({ agent, message: result })
  assert.equal(h.rt.coordination.lookupDelivery(id).row, undefined)
  assert.equal(h.rt.unreadOf('driver').some(args => args.exchangeId === id), false)
  const entry = h.rt.coordination.getExternalReceipt(id)
  assert.equal(entry.status, 'cancelled')
  assert.equal(entry.payload.hostSessionId, undefined)
})

test('joined receipt dedup checks both orderings and competing marker and peer evidence', async t => {
  const h = await startHost(t, { captureResume: true, prepareSeed: configureAcp })
  const db = h.rt.coordination
  for (const reverse of [false, true]) {
    const { id, result } = await enqueuePeer(h, `joined-order-${reverse}`)
    const pristine = result.source
    const stale = [
      { ...pristine, transferId: 'other-transfer' },
      { ...pristine, senderSessionId: 'reviewer' },
      { ...pristine, replyTo: 'other-work' },
      { ...pristine, externalPeerReceipt: 'other-marker' },
    ]
    const joined = sources => ({ ...sources[0], joined: sources.slice(1).map(info => ({ info })) })
    h.emit('driver', 'user/message', { source: joined(stale), content: result.content })
    assert.equal(db.getExternalReceipt(id).status, 'awaiting_host')
    assert.notEqual(db.deliveryStatus(id), 'consumed')
    const sources = reverse ? [pristine, ...stale] : [...stale, pristine]
    const budget = structuredClone(h.rt.state.botRouting.tasks)
    h.emit('driver', 'user/message', { source: joined(sources), content: result.content })
    await h.waitUntil(() => db.deliveryStatus(id) === 'consumed')
    assert.equal(db.deliveryStatus(id), 'consumed')
    assert.equal(db.getExternalReceipt(id).payload.hostSessionId, 'driver')
    assert.equal(db.getExternalReceipt(id).status, 'pending')
    assert.deepEqual(h.rt.state.botRouting.tasks, budget)
    assert.equal(byExchange(h, 'driver', id).length, 1)
  }
})

async function intermediateReceipt(t, key) {
  const h = await startHost(t, { captureResume: true, prepareSeed: state => {
    configureAcp(state)
    state.bots.driver.tasks = [
      { id: 'intermediate-task', sessionId: 'task-original', status: 'waiting_work', title: 'Task', goal: 'Task', createdAt: 1, updatedAt: 1, segments: [] },
      { id: 'unrelated-task', sessionId: 'task-other', status: 'waiting_work', title: 'Other', goal: 'Other', createdAt: 1, updatedAt: 1, segments: [] },
    ]
  } })
  const id = `reply:${key}`
  const work = h.rt.openWork(key, { from: 'driver', to: 'planner', goal: 'Synthetic intermediate receipt' })
  assert.equal(answerSender(h.rt, 'planner', { senderSessionId: 'driver', senderPart: 'task-original', exchangeId: key, workRef: work.ref }, `RESULT-${key}`), true)
  await h.waitUntil(() => h.rt.wasReplyDelivered('planner', 'driver', key))
  const [result] = byExchange(h, 'task-original', id)
  assert.ok(result)
  const row = h.rt.coordination.lookupDelivery(id).row
  const task = h.rt.botOf('driver').tasks[0]
  task.segments.push({ sessionId: 'task-original' }, { sessionId: 'task-middle' })
  task.sessionId = 'task-current'
  h.rt.restoreDelivery('task-current', { ...row.args, receiptSessions: ['task-original', 'task-middle', 'task-other', 'unknown-part'] })
  return { h, id, result }
}

test('cold intermediate host evidence survives restart and ignores mismatched readers and sources', async t => {
  const { h, id, result } = await intermediateReceipt(t, 'cold-middle-reader')
  const db = h.rt.coordination
  for (const sid of [undefined, '', 'task-other', 'unknown-part', 'driver', 'reviewer']) {
    assert.equal(db.takeExternalHostReceipt(sid, result.source), false)
    if (sid) h.emit(sid, 'user/message', { source: result.source, content: result.content })
    assert.equal(db.getExternalReceipt(id).status, 'awaiting_host')
    assert.notEqual(db.deliveryStatus(id), 'consumed')
  }
  const budget = structuredClone(h.rt.state.botRouting.tasks)
  await h.rt.save({ required: true }); await h.rt.flushInflight(); await h.ctx.dispose()
  const stale = { ...result.source, senderSessionId: 'reviewer' }
  const joined = { ...stale, joined: [{ info: result.source }] }
  const r = await boot(t, h.home, sid => sid === 'task-middle' ? [receipt(joined)] : sid === 'task-other' ? [receipt(result.source)] : [])
  await r.waitUntil(() => r.rt.coordination.deliveryStatus(id) === 'consumed')
  assert.equal(r.rt.coordination.deliveryStatus(id), 'consumed')
  assert.equal(r.rt.coordination.getExternalReceipt(id).status, 'pending')
  assert.equal(r.rt.coordination.getExternalReceipt(id).payload.hostSessionId, 'task-middle')
  assert.equal(byExchange(r, 'task-current', id).length, 0)
  assert.deepEqual(r.rt.state.botRouting.tasks, budget)
  await r.ctx.dispose()
  const again = await boot(t, h.home)
  assert.equal(again.rt.coordination.getExternalReceipt(id).payload.hostSessionId, 'task-middle')
  assert.equal(again.rt.coordination.getExternalReceipt(id).status, 'pending')
  assert.equal(byExchange(again, 'task-current', id).length, 0)
})

test('exact joined sources survive the unchecked receipt journal and retry', async t => {
  const h = await startHost(t, { captureResume: true, prepareSeed: configureAcp })
  const { id, result } = await enqueuePeer(h, 'joined-unchecked')
  const db = h.rt.coordination
  const lookup = db.lookupDelivery
  db.lookupDelivery = () => ({ ok: false })
  h.emit('driver', 'user/message', { source: { ...result.source, joined: [{ info: { ...result.source, senderSessionId: 'reviewer' } }] }, content: result.content })
  await h.waitUntil(() => { try { return JSON.parse(readFileSync(join(h.home, 'withdrawal-flushes.json'), 'utf8')).uncheckedReceipts?.length === 2 } catch { return false } })
  const saved = JSON.parse(readFileSync(join(h.home, 'withdrawal-flushes.json'), 'utf8'))
  assert.equal(saved.uncheckedReceipts.length, 2)
  assert.equal(db.getExternalReceipt(id).status, 'awaiting_host')
  db.lookupDelivery = lookup
  await h.rt.flushPendingWithdrawals()
  await h.waitUntil(() => db.deliveryStatus(id) === 'consumed')
  assert.equal(db.deliveryStatus(id), 'consumed')
  assert.equal(db.getExternalReceipt(id).status, 'pending')
  assert.equal(db.getExternalReceipt(id).payload.hostSessionId, 'driver')
  assert.equal(byExchange(h, 'driver', id).length, 1)
})

test('unavailable external host receipt write is journaled before host settlement', async t => {
  const h = await startHost(t, { captureResume: true, prepareSeed: configureAcp })
  const { id, result } = await enqueuePeer(h, 'external-host-write-retry')
  const db = h.rt.coordination
  const take = db.takeExternalHostReceipt
  db.takeExternalHostReceipt = () => false
  h.emit('driver', 'user/message', { source: result.source, content: result.content })
  await h.waitUntil(() => { try { return JSON.parse(readFileSync(join(h.home, 'withdrawal-flushes.json'), 'utf8')).uncheckedReceipts?.length === 1 } catch { return false } })
  assert.notEqual(db.deliveryStatus(id), 'consumed')
  assert.equal(db.getExternalReceipt(id).status, 'awaiting_host')
  assert.equal(await h.rt.flushPendingWithdrawals(), false)
  assert.notEqual(db.deliveryStatus(id), 'consumed')
  db.takeExternalHostReceipt = take
  await h.rt.flushPendingWithdrawals()
  await h.waitUntil(() => db.deliveryStatus(id) === 'consumed')
  assert.equal(db.deliveryStatus(id), 'consumed')
  assert.equal(db.getExternalReceipt(id).payload.hostSessionId, 'driver')
  assert.equal(db.getExternalReceipt(id).status, 'pending')
  assert.equal(byExchange(h, 'driver', id).length, 1)
})

test('cold evidence from a saved but unrelated physical part never certifies the CLI host read', async t => {
  const { h, id, result } = await intermediateReceipt(t, 'cold-unrelated-reader')
  await h.rt.save({ required: true }); await h.rt.flushInflight(); await h.ctx.dispose()
  const r = await boot(t, h.home, sid => sid === 'task-other' ? [receipt(result.source)] : [])
  const entry = r.rt.coordination.getExternalReceipt(id)
  assert.ok(['awaiting_host', 'held'].includes(entry.status))
  assert.equal(entry.payload.hostSessionId, undefined)
  assert.notEqual(r.rt.coordination.deliveryStatus(id), 'consumed')
  assert.equal(byExchange(r, 'task-current', id).length, 0)
})

// Independent rereview controls, test-only overlay of the exact commit.
test('REREVIEW: independent external receipt read outage journals joined evidence before host settlement', async t => {
  const h = await startHost(t, { captureResume: true, prepareSeed: configureAcp })
  const { id, result } = await enqueuePeer(h, 'rereview-external-lookup')
  const db = h.rt.coordination
  const budget = structuredClone(h.rt.state.botRouting.tasks)
  const lookup = db.lookupExternalReceipt
  db.lookupExternalReceipt = () => ({ok:false})
  const stale = { ...result.source, senderSessionId: 'reviewer' }
  h.emit('driver','user/message',{source:{...stale,joined:[{info:result.source}]},content:result.content})
  await h.waitUntil(() => {try {return JSON.parse(readFileSync(join(h.home,'withdrawal-flushes.json'),'utf8')).uncheckedReceipts?.length===2} catch {return false}})
  assert.equal(JSON.parse(readFileSync(join(h.home,'withdrawal-flushes.json'),'utf8')).uncheckedReceipts.length,2)
  assert.equal(db.getExternalReceipt(id).status,'awaiting_host')
  assert.notEqual(db.deliveryStatus(id),'consumed')
  assert.equal(await h.rt.flushPendingWithdrawals(),false)
  db.lookupExternalReceipt = lookup
  await h.rt.flushPendingWithdrawals()
  await h.waitUntil(()=>db.deliveryStatus(id)==='consumed')
  assert.equal(db.deliveryStatus(id),'consumed')
  assert.equal(db.getExternalReceipt(id).payload.hostSessionId,'driver')
  assert.equal(db.getExternalReceipt(id).status,'pending')
  assert.equal(byExchange(h,'driver',id).length,1)
  assert.deepEqual(h.rt.state.botRouting.tasks,budget)
})

test('REREVIEW: cold positive receipt cannot bypass unavailable independent receipt lookup', async t => {
  const {h,id,result}=await intermediateReceipt(t,'rereview-cold-lookup')
  const budget=structuredClone(h.rt.state.botRouting.tasks)
  await h.rt.save({required:true}); await h.rt.flushInflight(); await h.ctx.dispose()
  let get, lookup
  const r=await boot(t,h.home,sid=>sid==='task-middle'?[receipt(result.source)]:[], next=>{
    const db=next.rt.coordination
    get=db.getExternalReceipt; lookup=db.lookupExternalReceipt
    db.getExternalReceipt=key=>key===id?undefined:get(key)
    db.lookupExternalReceipt=key=>key===id?{ok:false}:lookup(key)
    const mark=db.markDeliveryConsumed
    db.markDeliveryConsumed=(key,...args)=>{ if(key===id) console.log('REREVIEW host settlement origin',new Error().stack); return mark(key,...args) }
  })
  const db=r.rt.coordination
  console.log('REREVIEW cold lookup',JSON.stringify({host:db.deliveryStatus(id),external:get(id)?.status,reader:get(id)?.payload.hostSessionId,wakes:byExchange(r,'task-current',id).length}))
  assert.notEqual(db.deliveryStatus(id),'consumed','cold recovery cannot consume a host row while its independent receipt lookup failed')
  assert.equal(get(id).status,'awaiting_host')
  assert.equal(byExchange(r,'task-current',id).length,0)
  assert.deepEqual(r.rt.state.botRouting.tasks,budget)
  db.getExternalReceipt=get;db.lookupExternalReceipt=lookup
  await r.rt.flushPendingWithdrawals()
  await r.waitUntil(()=>db.deliveryStatus(id)==='consumed')
  assert.equal(db.deliveryStatus(id),'consumed','exact cold evidence must be retained for retry')
  assert.equal(get(id).status,'pending')
  assert.equal(get(id).payload.hostSessionId,'task-middle')
  assert.equal(byExchange(r,'task-current',id).length,0)
})

test('REREVIEW: unrelated saved receipt part is not host evidence during an external lookup outage', async t => {
  const {h,id,result}=await intermediateReceipt(t,'rereview-cold-foreign-lookup')
  const budget=structuredClone(h.rt.state.botRouting.tasks)
  await h.rt.save({required:true}); await h.rt.flushInflight(); await h.ctx.dispose()
  let get, lookup
  const r=await boot(t,h.home,sid=>sid==='task-other'?[receipt(result.source)]:[],next=>{
    const db=next.rt.coordination
    get=db.getExternalReceipt; lookup=db.lookupExternalReceipt
    db.getExternalReceipt=key=>key===id?undefined:get(key)
    db.lookupExternalReceipt=key=>key===id?{ok:false}:lookup(key)
    const mark=db.markDeliveryConsumed
    db.markDeliveryConsumed=(key,...args)=>{ if(key===id) console.log('REREVIEW foreign host settlement origin',new Error().stack); return mark(key,...args) }
  })
  const db=r.rt.coordination
  console.log('REREVIEW cold unrelated lookup',JSON.stringify({host:db.deliveryStatus(id),external:get(id)?.status,reader:get(id)?.payload.hostSessionId,wakes:byExchange(r,'task-current',id).length}))
  assert.notEqual(db.deliveryStatus(id),'consumed','evidence in unrelated task must not certify consumption even during outage')
  assert.equal(get(id).payload.hostSessionId,undefined)
  assert.equal(byExchange(r,'task-current',id).length,0)
  assert.deepEqual(r.rt.state.botRouting.tasks,budget)
  db.getExternalReceipt=get;db.lookupExternalReceipt=lookup
  await r.rt.flushPendingWithdrawals()
  assert.notEqual(db.deliveryStatus(id),'consumed')
  assert.equal(get(id).payload.hostSessionId,undefined)
})


// INTEGRATION-IR-04: bounded retries use the existing journal, not a new queue.
function unavailableExternal(db, id) {
  const get = db.getExternalReceipt, lookup = db.lookupExternalReceipt
  db.getExternalReceipt = key => key === id ? undefined : get(key)
  db.lookupExternalReceipt = key => key === id ? { ok: false } : lookup(key)
  return () => { db.getExternalReceipt = get; db.lookupExternalReceipt = lookup }
}
const uncheckedFor = (h, id) => {
  try { return JSON.parse(readFileSync(join(h.home, 'withdrawal-flushes.json'), 'utf8')).uncheckedReceipts?.filter(entry => entry.exchangeId === id) ?? [] }
  catch { return [] }
}

test('INTEGRATION-IR-04: cold exact receipt journal survives a second restart and a failed write', async t => {
  const { h, id, result } = await intermediateReceipt(t, 'journal-restart-outage')
  const budget = structuredClone(h.rt.state.botRouting.tasks)
  await h.rt.save({ required: true }); await h.rt.flushInflight(); await h.ctx.dispose()
  const r = await boot(t, h.home, sid => sid === 'task-middle' ? [receipt(result.source)] : [], next => {
    unavailableExternal(next.rt.coordination, id)
  })
  await r.waitUntil(() => uncheckedFor(r, id).length === 1)
  const [saved] = uncheckedFor(r, id)
  assert.equal(saved.reader, 'task-middle')
  assert.equal(saved.externalSource.transferId, result.source.transferId)
  assert.equal(saved.externalSource.externalPeerReceipt, result.source.externalPeerReceipt)
  assert.equal(saved.externalSource.senderSessionId, result.source.senderSessionId)
  assert.equal(saved.externalSource.replyTo, result.source.replyTo)
  for (let attempt = 0; attempt < 2; attempt++) assert.equal(await r.rt.flushPendingWithdrawals(), false)
  assert.notEqual(r.rt.coordination.deliveryStatus(id), 'consumed')
  assert.equal(byExchange(r, 'task-current', id).length, 0)
  await r.ctx.dispose()
  let restoreLookup, restoreWrite
  const again = await boot(t, h.home, () => [], next => {
    const db = next.rt.coordination
    restoreLookup = unavailableExternal(db, id)
    const take = db.takeExternalHostReceipt
    db.takeExternalHostReceipt = () => false
    restoreWrite = () => { db.takeExternalHostReceipt = take }
  })
  const db = again.rt.coordination
  assert.equal(uncheckedFor(again, id).length, 1)
  assert.equal(await again.rt.flushPendingWithdrawals(), false)
  restoreLookup()
  assert.equal(await again.rt.flushPendingWithdrawals(), false)
  assert.equal(db.getExternalReceipt(id).status, 'awaiting_host')
  assert.notEqual(db.deliveryStatus(id), 'consumed')
  restoreWrite()
  await again.rt.flushPendingWithdrawals()
  await again.waitUntil(() => db.deliveryStatus(id) === 'consumed')
  assert.equal(db.deliveryStatus(id), 'consumed')
  assert.equal(db.getExternalReceipt(id).status, 'pending')
  assert.equal(db.getExternalReceipt(id).payload.hostSessionId, 'task-middle')
  assert.equal(byExchange(again, 'task-current', id).length, 0)
  assert.deepEqual(again.rt.state.botRouting.tasks, budget)
})

test('INTEGRATION-IR-04: retry rejects old journal evidence after same-exchange transfer replacement', async t => {
  const { h, id, result } = await intermediateReceipt(t, 'outage-row-replacement')
  const budget = structuredClone(h.rt.state.botRouting.tasks)
  await h.rt.save({ required: true }); await h.rt.flushInflight(); await h.ctx.dispose()
  let restore
  const r = await boot(t, h.home, sid => sid === 'task-middle' ? [receipt(result.source)] : [], next => {
    restore = unavailableExternal(next.rt.coordination, id)
  })
  await r.waitUntil(() => uncheckedFor(r, id).length === 1)
  assert.equal(uncheckedFor(r, id).length, 1)
  const db = r.rt.coordination
  const row = db.lookupDelivery(id).row
  r.rt.restoreDelivery(row.sessionId, { ...row.args, transferId: 'replacement-during-outage' })
  const inbox = r.agentOf('task-current').inbox.nextTurn
  inbox.push({ ...result, id: 'replacement-copy', source: { ...result.source, transferId: 'replacement-during-outage', externalPeerReceipt: undefined } })
  restore()
  await r.rt.flushPendingWithdrawals()
  assert.equal(db.lookupDelivery(id).row.args.transferId, 'replacement-during-outage')
  assert.notEqual(db.deliveryStatus(id), 'consumed')
  assert.equal(db.getExternalReceipt(id).payload.hostSessionId, undefined)
  assert.equal(inbox[0]?.id, 'replacement-copy')
  assert.equal(byExchange(r, 'task-current', id).length, 0)
  assert.deepEqual(r.rt.state.botRouting.tasks, budget)
})

test('INTEGRATION-IR-04: unavailable lookup without history neither replays nor charges a wake', async t => {
  const { h, id } = await intermediateReceipt(t, 'outage-without-history')
  const budget = structuredClone(h.rt.state.botRouting.tasks)
  const original = h.rt.coordination.lookupDelivery(id).row.args
  await h.rt.save({ required: true }); await h.rt.flushInflight(); await h.ctx.dispose()
  let restore
  const r = await boot(t, h.home, () => [], next => { restore = unavailableExternal(next.rt.coordination, id) })
  const db = r.rt.coordination
  assert.notEqual(db.deliveryStatus(id), 'consumed')
  assert.equal(byExchange(r, 'task-current', id).length, 0)
  await assert.rejects(r.rt.deliver({ ...original, resent: true }), /lookup unavailable/)
  const flushed = await r.rt.flushContinuousUnread('driver', undefined, { exchangeId: original.replyTo, toBotId: 'planner' })
  assert.equal(flushed.flushed, false)
  assert.equal(byExchange(r, 'task-current', id).length, 0)
  assert.deepEqual(r.rt.state.botRouting.tasks, budget)
  restore()
  assert.equal(db.getExternalReceipt(id).status, 'awaiting_host')
})

test('INTEGRATION-IR-04: pristine and healthy absent native receipt permits ordinary cold host consumption', async t => {
  const h = await startHost(t, { captureResume: true })
  assert.deepEqual(h.rt.coordination.lookupExternalReceipt('reply:healthy-native'), { ok: true, row: undefined })
  const { id, result } = await enqueuePeer(h, 'healthy-native')
  assert.equal(result.source.externalPeerReceipt, undefined)
  assert.deepEqual(h.rt.coordination.lookupExternalReceipt(id), { ok: true, row: undefined })
  const budget = structuredClone(h.rt.state.botRouting.tasks)
  await h.rt.save({ required: true }); await h.rt.flushInflight(); await h.ctx.dispose()
  const r = await boot(t, h.home, sid => sid === 'driver' ? [receipt(result.source)] : [])
  assert.equal(r.rt.coordination.deliveryStatus(id), 'consumed')
  assert.deepEqual(r.rt.coordination.lookupExternalReceipt(id), { ok: true, row: undefined })
  assert.equal(byExchange(r, 'driver', id).length, 0)
  assert.deepEqual(r.rt.state.botRouting.tasks, budget)
})

test('INTEGRATION-IR-04: unmarked external input is not generic CLI input on unavailable lookup', async t => {
  const h = await startHost(t, { captureResume: true, prepareSeed: configureAcp })
  const { id, result } = await enqueuePeer(h, 'unmarked-projection-outage')
  const db = h.rt.coordination
  const restore = unavailableExternal(db, id)
  const initial = user('initial', 'initial synthetic input')
  const records = { driver: { route: 'local-acp-fake', cliSessionId: 'cli-fake', handedId: initial.id, model: 'default', cwd: h.home } }
  const seen = { submitted: [], accepted: [], cancels: 0 }
  const adapter = syntheticAdapter(h, records, 'accept', seen)
  const unmarked = { ...result, source: { ...result.source, externalPeerReceipt: undefined } }
  await assert.rejects(collect(adapter.stream(opts([initial, unmarked], AbortSignal.timeout(2000)))), /external peer receipt could not be verified/i)
  assert.equal(seen.submitted.length, 0)
  assert.equal(records.driver.handedId, initial.id)
  restore()
  assert.equal(db.getExternalReceipt(id).status, 'awaiting_host')
  await adapter.dispose()
})


test('INTEGRATION-IR-04: receipt lookup fails during the resend history await', async t => {
  const { h, id, result } = await intermediateReceipt(t, 'resend-history-outage')
  const budget = structuredClone(h.rt.state.botRouting.tasks)
  await h.rt.save({ required: true }); await h.rt.flushInflight(); await h.ctx.dispose()
  let db, restore, middleReads = 0
  const r = await boot(t, h.home, sid => {
    if (sid !== 'task-middle' || ++middleReads === 1) return []
    restore ??= unavailableExternal(db, id)
    return [receipt(result.source)]
  }, next => { db = next.rt.coordination })
  assert.ok(middleReads >= 2, 'startup scan missed; resend inspected the saved middle part again')
  await r.waitUntil(() => uncheckedFor(r, id).length === 1)
  assert.equal(uncheckedFor(r, id)[0]?.reader, 'task-middle')
  assert.notEqual(db.deliveryStatus(id), 'consumed')
  assert.equal(byExchange(r, 'task-current', id).length, 0)
  restore()
  await r.rt.flushPendingWithdrawals()
  await r.waitUntil(() => db.deliveryStatus(id) === 'consumed')
  assert.equal(db.deliveryStatus(id), 'consumed')
  assert.equal(db.getExternalReceipt(id).status, 'pending')
  assert.equal(db.getExternalReceipt(id).payload.hostSessionId, 'task-middle')
  assert.deepEqual(r.rt.state.botRouting.tasks, budget)
})

test('INTEGRATION-IR-04: lookup loss after host receipt write holds final copy settlement', async t => {
  const h = await startHost(t, { captureResume: true, prepareSeed: configureAcp })
  const { id, result } = await enqueuePeer(h, 'final-settlement-outage')
  const db = h.rt.coordination
  const budget = structuredClone(h.rt.state.botRouting.tasks)
  const take = db.takeExternalHostReceipt, get = db.getExternalReceipt
  let restore
  db.takeExternalHostReceipt = (...args) => {
    const recorded = take(...args)
    if (recorded) restore = unavailableExternal(db, id)
    return recorded
  }
  h.emit('driver', 'user/message', { source: result.source, content: result.content })
  assert.equal(get(id).status, 'pending')
  assert.equal(get(id).payload.hostSessionId, 'driver')
  assert.notEqual(db.deliveryStatus(id), 'consumed')
  assert.equal(await h.rt.flushPendingWithdrawals(), false)
  restore()
  db.takeExternalHostReceipt = take
  await h.rt.flushPendingWithdrawals()
  await h.waitUntil(() => db.deliveryStatus(id) === 'consumed')
  assert.equal(db.deliveryStatus(id), 'consumed')
  assert.equal(get(id).status, 'pending')
  assert.equal(byExchange(h, 'driver', id).length, 1)
  assert.deepEqual(h.rt.state.botRouting.tasks, budget)
})

// Review-only API fault injection; no product changes or real CLI/provider.
test('REVIEW-IR04: loss of receipt authority after real reply authorization does not spend an unstarted turn', async t => {
  const h = await startHost(t, { captureResume: true, prepareSeed: configureAcp })
  const db = h.rt.coordination
  const id = 'reply:review-after-authorize'
  const before = structuredClone(h.rt.state.botRouting?.tasks ?? {})
  const authorize = h.rt.authorizeDelivery
  let restore, routing
  h.rt.authorizeDelivery = async (...args) => {
    const admitted = await authorize(...args)
    if (args[0].exchangeId === id) {
      routing = admitted?.routing
      restore ??= unavailableExternal(db, id)
    }
    return admitted
  }
  try {
    await assert.rejects(h.rt.deliver({ fromId: 'planner', toId: 'driver', role: 'reply', exchangeId: id, replyTo: 'review-after-authorize', text: 'synthetic result' }), /lookup unavailable/)
    assert.ok(routing, 'real admission returned routing')
    const row = db.lookupDelivery(id).row
    const after = structuredClone(h.rt.state.botRouting?.tasks ?? {})
    console.log('REVIEW-AUTH', JSON.stringify({before, after, routePersisted: row?.args.routing !== undefined, host: row?.status, wake: byExchange(h, 'driver', id).length, external: db.getExternalReceipt(id)?.status}))
    assert.equal(byExchange(h, 'driver', id).length, 0)
    assert.notEqual(row?.status, 'consumed')
    assert.deepEqual(after, before, 'known pre-enqueue hold must not spend a new automatic turn')
  } finally { restore?.(); h.rt.authorizeDelivery = authorize }
})

test('REVIEW-IR04: receipt read failure during passive reply ledger await retains unverified delivery', async t => {
  const h = await startHost(t, { captureResume: true, prepareSeed: configureAcp })
  const db = h.rt.coordination
  const id = 'reply:review-passive-lookup'
  const written = h.rt.ledger.written
  let restore
  h.rt.ledger.written = async (...args) => {
    await written(...args)
    if (db.lookupDelivery(id).row) restore ??= unavailableExternal(db, id)
  }
  try {
    let outcome
    try {
      await h.rt.deliver({ fromId: 'planner', toId: 'driver', role: 'reply', exchangeId: id, replyTo: 'review-passive-lookup', text: 'synthetic passive result', passive: true, passiveReason: 'task-turn-limit' })
      outcome = 'returned-success'
    } catch (error) { outcome = error.code ?? error.message }
    assert.ok(restore, 'ledger await fault injected')
    const row = db.lookupDelivery(id).row
    const passive = h.rt.stoppedResult('driver', id)
    console.log('REVIEW-PASSIVE', JSON.stringify({outcome, host: row?.status, unread: h.rt.unreadOf('driver').some(entry => entry.exchangeId === id), passive: !!passive, wake: byExchange(h, 'driver', id).length}))
    assert.equal(byExchange(h, 'driver', id).length, 0)
    assert.notEqual(outcome, 'returned-success', 'late unavailable receipt authority cannot certify reply delivery')
    assert.equal(passive, undefined)
    assert.ok(h.rt.unreadOf('driver').some(entry => entry.exchangeId === id))
  } finally { restore?.(); h.rt.ledger.written = written }
})

// Review-only: real policy reservation + actual cold startup, lookup fault only.
test('REVIEW-IR04: cold restart after blocked fresh reply admission preserves admitted route and delivers once', async t => {
  const h = await startHost(t, { captureResume: true, prepareSeed: configureAcp })
  const reservation = await h.rt.botResponse.reserve({ sender: 'driver', recipient: h.rt.botOf('planner'), event: 'review-parent', category: 'coordination' })
  assert.ok(reservation.allow)
  assert.ok(await h.rt.botResponse.claim(reservation.routing))
  const task = reservation.routing.task
  const before = h.rt.state.botRouting.tasks[task]
  const id = 'reply:review-after-authorize-restart'
  const db = h.rt.coordination
  const authorize = h.rt.authorizeDelivery
  let restore, admittedRouting
  h.rt.authorizeDelivery = async (...args) => {
    const admitted = await authorize(...args)
    if (args[0].exchangeId === id) {
      admittedRouting = admitted?.routing
      restore ??= unavailableExternal(db, id)
    }
    return admitted
  }
  try {
    await assert.rejects(h.rt.deliver({ fromId: 'planner', toId: 'driver', role: 'reply', exchangeId: id, replyTo: 'review-after-authorize-restart', text: 'synthetic result', parent: reservation.routing }), /lookup unavailable/)
    assert.equal(admittedRouting?.task, task)
    assert.equal(byExchange(h, 'driver', id).length, 0)
    const row = db.lookupDelivery(id).row
    console.log('REVIEW-AUTH-BEFORE-RESTART', JSON.stringify({ before, after: h.rt.state.botRouting.tasks[task], routePersisted: !!row?.args.routing, host: row?.status, event: h.rt.state.botRouting.events[admittedRouting.key] }))
    await h.rt.save({ required: true }); await h.rt.flushInflight(); await h.ctx.dispose()
    const r = await boot(t, h.home, () => [])
    const state = { count: r.rt.state.botRouting.tasks[task], wake: byExchange(r, 'driver', id).length, host: r.rt.coordination.deliveryStatus(id) ?? null, unread: r.rt.unreadOf('driver').some(entry => entry.exchangeId === id), passive: !!r.rt.stoppedResult('driver', id), external: r.rt.coordination.getExternalReceipt(id)?.status ?? null }
    console.log('REVIEW-AUTH-AFTER-RESTART', JSON.stringify(state))
    assert.equal(state.wake, 1, 'healthy absence and no prior wake must permit the saved admitted reply to reach the recipient once')
    assert.equal(state.count, before + 1)
  } finally { restore?.(); h.rt.authorizeDelivery = authorize }
})

test('REVIEW-IR04: policy-refused peer reply rechecks receipt authority after pair ledger write', async t => {
  const h = await startHost(t, { captureResume: true, prepareSeed: configureAcp })
  h.rt.botOf('driver').botResponse = { mode: 'off' }
  const db = h.rt.coordination
  const id = 'reply:review-real-passive-late-outage'
  const written = h.rt.ledger.written, authorize = h.rt.authorizeDelivery
  let restore, policyResult
  h.rt.authorizeDelivery = async (...args) => {
    const decision = await authorize(...args)
    if (args[0].exchangeId === id) policyResult = decision
    return decision
  }
  h.rt.ledger.written = async (...args) => {
    await written(...args)
    if (db.lookupDelivery(id).row) restore ??= unavailableExternal(db, id)
  }
  try {
    let outcome
    try {
      await h.rt.deliver({ fromId: 'planner', toId: 'driver', role: 'reply', exchangeId: id, replyTo: 'review-real-passive-late-outage', text: 'synthetic refused result' })
      outcome = 'returned-success'
    } catch (error) { outcome = error.code ?? error.message }
    assert.equal(policyResult?.passive, true, 'real Bot Response policy returned passive')
    assert.ok(restore)
    const state = { outcome, policyReason: policyResult.passiveReason, host: db.deliveryStatus(id) ?? null, unread: h.rt.unreadOf('driver').some(entry => entry.exchangeId === id), passive: !!h.rt.stoppedResult('driver', id), wake: byExchange(h, 'driver', id).length }
    console.log('REVIEW-REAL-PASSIVE', JSON.stringify(state))
    assert.equal(state.wake, 0)
    assert.notEqual(outcome, 'returned-success', 'do not retire a reply whose receipt authority became unknown during the awaited write')
    assert.ok(state.unread)
    assert.equal(state.passive, false)
  } finally { restore?.(); h.rt.ledger.written = written; h.rt.authorizeDelivery = authorize }
})

// Review-only: normal answerSender without a separately provisioned obligation.
test('REVIEW-IR04: first fresh completed peer return during lookup outage stays recoverable', async t => {
  const h = await startHost(t, { captureResume: true, prepareSeed: configureAcp })
  const key = 'review-first-reply-outage', id = `reply:${key}`
  const work = h.rt.openWork(key, { from: 'driver', to: 'planner', goal: 'Synthetic completed work' })
  const db = h.rt.coordination
  const before = structuredClone(h.rt.state.botRouting?.tasks ?? {})
  const restore = unavailableExternal(db, id)
  const deliver = h.rt.deliver
  let outcome
  h.rt.deliver = async (...args) => {
    try { const result = await deliver(...args); outcome = 'returned-success'; return result }
    catch (error) { outcome = error.code ?? error.message; throw error }
  }
  try {
    assert.equal(answerSender(h.rt, 'planner', { senderSessionId: 'driver', exchangeId: key, workRef: work.ref }, 'synthetic completed result'), true)
    await h.waitUntil(() => outcome !== undefined)
    assert.equal(outcome, 'bot/unresolved-return')
    const state = { closed: !h.rt.state.works?.[key], host: db.deliveryStatus(id) ?? null, unread: h.rt.unreadOf('driver').some(entry => entry.exchangeId === id), pendingObligation: db.listPendingObligations().some(entry => entry.deliveryId === id), delivered: !!h.rt.deliveredReplyOf('planner', 'driver', key), wake: byExchange(h, 'driver', id).length }
    console.log('REVIEW-FIRST-OUTAGE', JSON.stringify(state))
    assert.equal(state.wake, 0)
    assert.deepEqual(h.rt.state.botRouting?.tasks ?? {}, before)
    await h.rt.save({ required: true }); await h.rt.flushInflight(); await h.ctx.dispose()
    const r = await boot(t, h.home, () => [])
    const recovered = { host: r.rt.coordination.deliveryStatus(id) ?? null, unread: r.rt.unreadOf('driver').some(entry => entry.exchangeId === id), pendingObligation: r.rt.coordination.listPendingObligations().some(entry => entry.deliveryId === id), delivered: !!r.rt.deliveredReplyOf('planner', 'driver', key), passive: !!r.rt.stoppedResult('driver', id), wake: byExchange(r, 'driver', id).length }
    console.log('REVIEW-FIRST-RECOVERED', JSON.stringify(recovered))
    assert.ok(recovered.unread || recovered.pendingObligation || recovered.delivered || recovered.passive || recovered.wake > 0, 'closed ordinary work must not lose its result when receipt authority returns')
  } finally { restore(); h.rt.deliver = deliver }
})

// Same real host, coordination store and policy owner; individual faults are
// injected only at the durability/authorization boundary under examination.
test('IR04 admission: failed initial obligation write retains exact completed work across restart', async t => {
  const h = await startHost(t, { captureResume: true, prepareSeed: configureAcp })
  const key = 'admission-origin-write', id = `reply:${key}`
  const work = h.rt.openWork(key, { from: 'driver', to: 'planner', goal: 'Finish work' })
  const answer = 'Original exact completed result\n' + 'x'.repeat(12000)
  const db = h.rt.coordination
  const commit = db.commitObligation
  db.commitObligation = () => false
  try {
    assert.equal(answerSender(h.rt, 'planner', { senderSessionId: 'driver', exchangeId: key, workRef: work.ref }, answer), false)
    assert.equal(h.rt.state.works[key].held, answer)
    assert.equal(h.rt.state.works[key].heldCompletedReply, true)
    assert.equal(db.lookupDelivery(id).row, undefined)
    assert.equal(byExchange(h, 'driver', id).length, 0)
    assert.deepEqual(h.rt.state.botRouting?.tasks ?? {}, {})
    await h.rt.save({ required: true }); await h.rt.flushInflight(); await h.ctx.dispose()
  } finally { db.commitObligation = commit }
  const r = await boot(t, h.home)
  await r.waitUntil(() => byExchange(r, 'driver', id).length === 1)
  assert.equal(byExchange(r, 'driver', id).length, 1)
  assert.equal(r.rt.state.works[key], undefined)
  const row = r.rt.coordination.lookupDelivery(id).row
  assert.equal(row.args.text, answer)
  assert.equal(Object.values(r.rt.state.botRouting.tasks).reduce((a, b) => a + b, 0), 1)
})

test('IR04 admission: failed host queue write retains original ordinary peer obligation', async t => {
  const h = await startHost(t, { captureResume: true, prepareSeed: configureAcp })
  const key = 'admission-queue-write', id = `reply:${key}`, text = 'Original result before host queue failure'
  const work = h.rt.openWork(key, { from: 'driver', to: 'planner', goal: 'Finish work' })
  const db = h.rt.coordination, upsert = db.upsertDelivery
  db.upsertDelivery = (...args) => args[1].exchangeId === id ? 0 : upsert(...args)
  try {
    assert.equal(answerSender(h.rt, 'planner', { senderSessionId: 'driver', exchangeId: key, workRef: work.ref }, text), true)
    await h.waitUntil(() => db.hasPendingObligation(`peer-result:${key}`))
    const owed = db.listPendingObligations().find(x => x.deliveryId === id)
    assert.equal(owed.payload.text, text)
    assert.equal(h.rt.state.works[key], undefined)
    assert.equal(db.lookupDelivery(id).row, undefined)
    assert.equal(byExchange(h, 'driver', id).length, 0)
    assert.deepEqual(h.rt.state.botRouting?.tasks ?? {}, {})
    await h.rt.save({ required: true }); await h.rt.flushInflight(); await h.ctx.dispose()
  } finally { db.upsertDelivery = upsert }
  const r = await boot(t, h.home)
  assert.equal(byExchange(r, 'driver', id).length, 1)
  assert.equal(r.rt.coordination.lookupDelivery(id).row.args.text, text)
  assert.equal(r.rt.coordination.listPendingObligations().some(x => x.deliveryId === id), false)
})

for (const boundary of ['reserve-return', 'claim-return', 'routing-write', 'final-capability']) {
  test(`IR04 admission: ${boundary} fault refunds an unstarted reply and recovers one wake`, async t => {
    const h = await startHost(t, { captureResume: true, prepareSeed: configureAcp })
    const id = `reply:admission-${boundary}`, db = h.rt.coordination, policy = h.rt.botResponse
    const reserve = policy.reserve, claim = policy.claim, upsert = db.upsertDelivery, ensure = h.rt.ensureCapabilities
    let restore
    if (boundary === 'reserve-return') policy.reserve = async (...args) => { await reserve(...args); throw new Error('reservation return lost') }
    if (boundary === 'claim-return') policy.claim = async (...args) => { await claim(...args); throw new Error('claim return lost') }
    if (boundary === 'routing-write') db.upsertDelivery = (...args) => args[1].exchangeId === id && args[1].routing ? 0 : upsert(...args)
    if (boundary === 'final-capability') h.rt.ensureCapabilities = async (...args) => { await ensure(...args); restore ??= unavailableExternal(db, id) }
    try {
      await assert.rejects(h.rt.deliver({ fromId: 'planner', toId: 'driver', role: 'reply', exchangeId: id, replyTo: `admission-${boundary}`, text: 'one exact answer' }), /lookup unavailable/)
      const row = db.lookupDelivery(id).row
      assert.equal(row.status, 'queued')
      assert.equal(row.args.routing, undefined)
      assert.equal(row.args.text, 'one exact answer')
      assert.equal(byExchange(h, 'driver', id).length, 0)
      assert.deepEqual(h.rt.state.botRouting?.tasks ?? {}, {})
      await h.rt.save({ required: true }); await h.rt.flushInflight(); await h.ctx.dispose()
    } finally { policy.reserve = reserve; policy.claim = claim; db.upsertDelivery = upsert; h.rt.ensureCapabilities = ensure; restore?.() }
    const r = await boot(t, h.home)
    assert.equal(byExchange(r, 'driver', id).length, 1)
    assert.equal(Object.values(r.rt.state.botRouting.tasks).reduce((a, b) => a + b, 0), 1)
  })
}

test('IR04 admission: old late guard cannot replace a foreign transfer or spend its turn', async t => {
  const h = await startHost(t, { captureResume: true, prepareSeed: configureAcp })
  const id = 'reply:admission-replacement', db = h.rt.coordination, written = h.rt.ledger.written
  let replaced = false
  h.rt.ledger.written = async (...args) => {
    await written(...args)
    const row = db.lookupDelivery(id).row
    if (!replaced && row?.args.routing) {
      replaced = true
      const { routing: ignored, ...original } = row.args
      h.rt.restoreDelivery(row.sessionId, { ...original, transferId: 'replacement-admission-transfer', text: 'replacement answer' })
    }
  }
  try {
    await assert.rejects(h.rt.deliver({ fromId: 'planner', toId: 'driver', role: 'reply', exchangeId: id, replyTo: 'admission-replacement', text: 'old answer' }), /lookup unavailable/)
    assert.equal(replaced, true)
    assert.equal(db.lookupDelivery(id).row.args.transferId, 'replacement-admission-transfer')
    assert.equal(db.lookupDelivery(id).row.args.text, 'replacement answer')
    assert.equal(byExchange(h, 'driver', id).length, 0)
    assert.deepEqual(h.rt.state.botRouting?.tasks ?? {}, {})
    await h.rt.save({ required: true }); await h.rt.flushInflight(); await h.ctx.dispose()
  } finally { h.rt.ledger.written = written }
  const r = await boot(t, h.home)
  const messages = byExchange(r, 'driver', id)
  assert.equal(messages.length, 1)
  assert.equal(messages[0].source.transferId, 'replacement-admission-transfer')
  assert.match(messages[0].content[0].text, /replacement answer/)
})

test('IR04 admission: read-only entry cannot save, reserve, publish or wake', async t => {
  const h = await startHost(t, { captureResume: true, prepareSeed: configureAcp })
  const id = 'reply:admission-read-only', db = h.rt.coordination, readOnly = h.rt.readOnly
  h.rt.readOnly = () => 'synthetic read-only owner'
  try {
    await assert.rejects(h.rt.deliver({ fromId: 'planner', toId: 'driver', role: 'reply', exchangeId: id, replyTo: 'admission-read-only', text: 'unstarted' }), /lookup unavailable/)
  } finally { h.rt.readOnly = readOnly }
  assert.equal(db.lookupDelivery(id).row, undefined)
  assert.equal(h.rt.stoppedResult('driver', id), undefined)
  assert.equal(byExchange(h, 'driver', id).length, 0)
  assert.deepEqual(h.rt.state.botRouting?.tasks ?? {}, {})
})

test('IR04 admission: passive publication interrupted after its own ledger write retains the queue until definitive settlement', async t => {
  const h = await startHost(t, { captureResume: true, prepareSeed: configureAcp })
  h.rt.botOf('driver').botResponse = { mode: 'off' }
  const id = 'reply:admission-passive-publication', db = h.rt.coordination, written = h.rt.ledger.written
  let restore
  h.rt.ledger.written = async book => {
    await written(book)
    if (book === 'stopped-results-driver') restore ??= unavailableExternal(db, id)
  }
  try {
    await assert.rejects(h.rt.deliver({ fromId: 'planner', toId: 'driver', role: 'reply', exchangeId: id, replyTo: 'admission-passive-publication', text: 'passively kept' }), /lookup unavailable/)
    assert.ok(restore)
    assert.equal(db.lookupDelivery(id).row.status, 'queued')
    assert.equal(byExchange(h, 'driver', id).length, 0)
    assert.equal(h.rt.deliveredReplyOf('planner', 'driver', 'admission-passive-publication'), undefined)
    assert.deepEqual(h.rt.state.botRouting?.tasks ?? {}, {})
    await h.rt.save({ required: true }); await h.rt.flushInflight(); await h.ctx.dispose()
  } finally { h.rt.ledger.written = written; restore?.() }
  const r = await boot(t, h.home)
  assert.equal(byExchange(r, 'driver', id).length, 0)
  assert.equal(r.rt.coordination.lookupDelivery(id).row, undefined)
  assert.equal(r.rt.ledger.records('stopped-results-driver').filter(record => record.id === id).length, 1)
  assert.ok(r.rt.deliveredReplyOf('planner', 'driver', 'admission-passive-publication'))
  assert.deepEqual(r.rt.state.botRouting?.tasks ?? {}, {})
})

test('IR04 admission: native deferred reply stays on turn journal through unavailable lookup then recovers once', async t => {
  const h = await startHost(t, { captureResume: true })
  const id = 'admission-deferred-native', parent = 'admission-deferred-parent'
  h.rt.openWork(parent, { from: 'reviewer', to: 'driver', goal: 'Use deferred child result' })
  h.rt.coordination.upsertTurn('driver', { botId: 'driver', turn: 1, since: 10 })
  const source = { kind: SOURCE_KIND, role: 'reply', exchangeId: id, senderSessionId: 'planner', work: parent, replyTo: 'admission-deferred-child' }
  const events = [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 2, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'ordinary user turn' }] } },
    { type: 'user/message', seq: 3, data: { source, content: [{ type: 'text', text: '[Reply from Planner]\nDeferred native result' }] } },
    { type: 'assistant/message', seq: 4, data: { message: { content: [{ type: 'text', text: 'Done' }] } } },
    { type: 'turn/end', seq: 5, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  await h.rt.save({ required: true }); await h.rt.flushInflight(); await h.ctx.dispose()
  const eventReader = sid => sid === 'driver' ? events : []
  const r = await boot(t, h.home, eventReader, host => { unavailableExternal(host.rt.coordination, id) })
  assert.equal(byExchange(r, 'driver', id).length, 0)
  assert.ok(r.rt.coordination.loadInitialState().turns.driver?.unverified)
  assert.ok(r.rt.state.works[parent])
  await r.ctx.dispose()
  const healthy = await boot(t, h.home, eventReader)
  assert.equal(byExchange(healthy, 'driver', id).length, 1)
  assert.equal(byExchange(healthy, 'driver', id)[0].source.deferred, true)
})

for (const dispatched of [false, true]) {
  test(`IR04 admission: interruption ${dispatched ? 'after' : 'before'} claim returns preserves exact ordinary reservation`, async t => {
    const h = await startHost(t, { captureResume: true, prepareSeed: configureAcp })
    const id = `reply:admission-claim-crash-${dispatched}`, db = h.rt.coordination, policy = h.rt.botResponse
    const claim = policy.claim
    let pending
    policy.claim = async routing => {
      if (dispatched) assert.equal(await claim(routing), true)
      pending = routing
      return new Promise(() => {})
    }
    void h.rt.deliver({ fromId: 'planner', toId: 'driver', role: 'reply', exchangeId: id, replyTo: `admission-claim-crash-${dispatched}`, text: 'durably admitted reply' }).catch(() => {})
    await h.waitUntil(() => pending !== undefined)
    assert.ok(pending)
    const row = db.lookupDelivery(id).row
    assert.equal(row.args.routing, undefined)
    const admission = h.rt.state.botRouting.events[pending.key]
    assert.equal(admission.status, dispatched ? 'dispatched' : true)
    assert.equal(h.rt.state.botRouting.tasks[pending.task], 1)
    assert.equal(byExchange(h, 'driver', id).length, 0)
    await h.rt.save({ required: true }); await h.rt.flushInflight(); await h.ctx.dispose()
    const r = await boot(t, h.home)
    const messages = byExchange(r, 'driver', id)
    assert.equal(messages.length, 1)
    assert.equal(messages[0].source.routing.key, pending.key)
    assert.equal(messages[0].source.transferId, row.args.transferId)
    assert.equal(r.rt.state.botRouting.tasks[pending.task], 1)
    const foreign = { ...row.args, transferId: 'foreign-claim-transfer', routing: pending, resent: true }
    assert.equal((await r.rt.authorizeDelivery(foreign, { queuedReplay: foreign })).passiveReason, 'duplicate-event')
  })
}

test('IR04 admission: uncertain routing save result does not leave queue pointing to a released reservation', async t => {
  const h = await startHost(t, { captureResume: true, prepareSeed: configureAcp })
  const id = 'reply:admission-routing-write-outcome', db = h.rt.coordination, upsert = db.upsertDelivery
  let committed = false
  db.upsertDelivery = (...args) => {
    const gen = upsert(...args)
    if (!committed && args[1].exchangeId === id && args[1].routing) {
      committed = true
      throw new Error('write completed, return lost')
    }
    return gen
  }
  try {
    await assert.rejects(h.rt.deliver({ fromId: 'planner', toId: 'driver', role: 'reply', exchangeId: id, replyTo: 'admission-routing-write-outcome', text: 'retained exact reply' }), /lookup unavailable/)
    assert.ok(committed)
    assert.equal(db.lookupDelivery(id).row.args.routing, undefined)
    assert.deepEqual(h.rt.state.botRouting?.tasks ?? {}, {})
    assert.equal(byExchange(h, 'driver', id).length, 0)
    await h.rt.save({ required: true }); await h.rt.flushInflight(); await h.ctx.dispose()
  } finally { db.upsertDelivery = upsert }
  const r = await boot(t, h.home)
  assert.equal(byExchange(r, 'driver', id).length, 1)
  assert.equal(Object.values(r.rt.state.botRouting.tasks).reduce((a, b) => a + b, 0), 1)
})

for (const status of ['held', 'consumed']) {
  test(`IR04 admission: terminal native ${status} row cannot grant a fresh wake`, async t => {
    const h = await startHost(t, { captureResume: true })
    const id = `reply:admission-terminal-${status}`, db = h.rt.coordination
    const args = { fromId: 'planner', toId: 'driver', sessionId: 'driver', address: { foreground: true }, role: 'reply', exchangeId: id,
      transferId: `terminal-${status}-transfer`, replyTo: `admission-terminal-${status}`, text: 'already terminal' }
    h.rt.restoreDelivery('driver', args)
    if (status === 'held') db.markDeliveryHeld(id, 'unverified')
    else db.markDeliveryConsumed(id)
    await assert.rejects(h.rt.deliver(args), /lookup unavailable/)
    assert.equal(db.lookupDelivery(id).row.status, status)
    assert.equal(byExchange(h, 'driver', id).length, 0)
    assert.deepEqual(h.rt.state.botRouting?.tasks ?? {}, {})
  })
}

test('IR04 admission: stale host proof cannot retire a separately bound ordinary peer obligation', async t => {
  const h = await startHost(t, { captureResume: true, prepareSeed: configureAcp })
  const { id, result } = await enqueuePeer(h, 'admission-foreign-obligation-proof')
  const db = h.rt.coordination
  const old = db.lookupDelivery(id).row.args
  h.emit('driver', 'user/message', { source: result.source, content: result.content })
  await h.waitUntil(() => db.deliveryStatus(id) === 'consumed')
  assert.equal(db.getExternalReceipt(id).status, 'pending')
  assert.ok(db.getExternalReceipt(id).payload.hostSessionId)
  db.removeDelivery(id)
  assert.equal(db.lookupDelivery(id).row, undefined)
  const obligation = `peer-result:foreign-${id}`
  const payload = { ...old, transferId: 'separately-bound-transfer', text: 'separately bound result' }
  assert.ok(db.commitObligation({ id: obligation, kind: 'peer_result', ownerId: old.replyTo, botId: 'driver', address: old.address,
    deliveryId: id, payload }))
  await h.rt.save({ required: true }); await h.rt.flushInflight(); await h.ctx.dispose()
  const r = await boot(t, h.home)
  assert.equal(byExchange(r, 'driver', id).length, 0)
  assert.equal(r.rt.coordination.hasPendingObligation(obligation), true)
  assert.equal(r.rt.coordination.listPendingObligations().find(x => x.id === obligation).payload.transferId, 'separately-bound-transfer')
})

test('IR04 admission: deferred native handback waits for an in-flight original send but still gets its own wake', async t => {
  const h = await startHost(t, { captureResume: true })
  const id = 'reply:admission-deferred-overlap'
  const original = { fromId: 'planner', toId: 'driver', sessionId: 'driver', role: 'reply', exchangeId: id,
    replyTo: 'admission-deferred-overlap', text: 'child answer' }
  const flush = h.ctx.sessions.flush, gate = Promise.withResolvers()
  let flushing = false
  h.ctx.sessions.flush = async session => {
    if (session.id === 'driver' && !flushing) { flushing = true; await gate.promise }
    return flush(session)
  }
  try {
    const first = h.rt.deliver(original)
    await h.waitUntil(() => flushing && byExchange(h, 'driver', id).length === 1)
    assert.ok(flushing, 'the first reply is already enqueued but still awaiting its durable flush')
    const [message] = byExchange(h, 'driver', id)
    h.emit('driver', 'user/message', { source: message.source, content: message.content })
    const deferred = h.rt.deliver({ ...original, deferred: true, routing: message.source.routing })
    gate.resolve()
    await Promise.all([first, deferred])
    const messages = byExchange(h, 'driver', id)
    assert.equal(messages.length, 2, 'the legitimate handback is not the first send or its duplicate')
    assert.equal(messages[1].source.deferred, true)
    assert.notEqual(messages[1].source.routing.key, message.source.routing.key)
  } finally { gate.resolve(); h.ctx.sessions.flush = flush }
})

function restoreLegacyReply(h, key = 'legacy-unbound') {
  const work = h.rt.openWork(key, { from: 'driver', to: 'planner', goal: 'Return the original result' })
  const args = { fromId: 'planner', toId: 'driver', sessionId: 'driver', role: 'reply', replyTo: key,
    exchangeId: `reply:${key}`, workRef: work.ref, text: 'original legacy result' }
  h.rt.closeWork(key, 'Planner', args.text)
  h.rt.restoreDelivery('driver', args)
  return args
}

const legacyCharges = h => Object.values(h.rt.state.botRouting?.tasks ?? {}).reduce((a, b) => a + b, 0)

test('legacy unbound reply: exact restored owner receives one bound result and one admission', async t => {
  const h = await startHost(t, { captureResume: true, sessionEvents: () => [] })
  const args = restoreLegacyReply(h)
  const db = h.rt.coordination
  assert.equal(db.lookupDelivery(args.exchangeId).row.args.transferId, undefined)
  await Promise.all([h.rt.deliver(args), h.rt.deliver(args)])
  const row = db.lookupDelivery(args.exchangeId).row
  assert.ok(row.args.transferId)
  assert.deepEqual(row.args.address, { foreground: true })
  const [message] = byExchange(h, 'driver', args.exchangeId)
  assert.equal(message.source.transferId, row.args.transferId)
  assert.equal(byExchange(h, 'driver', args.exchangeId).length, 1)
  assert.equal(legacyCharges(h), 1)
  h.emit('driver', 'user/message', { source: message.source, content: message.content })
  await h.waitUntil(() => db.deliveryStatus(args.exchangeId) === 'consumed')
  assert.equal(db.deliveryStatus(args.exchangeId), 'consumed')
})

for (const mismatch of ['peer', 'text', 'reference', 'recipient', 'explicit-transfer', 'foreign-owner', 'external-outage', 'row-outage', 'history-outage', 'already-in-inbox', 'foreign-obligation']) {
  test(`legacy unbound reply: ${mismatch} preserves the original unread row without admission`, async t => {
    const h = await startHost(t, { captureResume: true, sessionEvents: () => [] })
    const args = restoreLegacyReply(h), db = h.rt.coordination, id = args.exchangeId
    let attempt = { ...args }, restore = () => {}
    if (mismatch === 'peer') attempt.fromId = 'reviewer'
    if (mismatch === 'text') attempt.text = 'different result'
    if (mismatch === 'reference') attempt.workRef = 'W999'
    if (mismatch === 'recipient') attempt.sessionId = 'g-driver'
    if (mismatch === 'explicit-transfer') attempt.transferId = 'new-unrelated-transfer'
    if (mismatch === 'foreign-owner') h.rt.state.closedWorks[args.replyTo].to = 'reviewer'
    if (mismatch === 'external-outage') restore = unavailableExternal(db, id)
    if (mismatch === 'row-outage') {
      const lookup = db.lookupDelivery
      db.lookupDelivery = key => key === id ? { ok: false } : lookup(key)
      restore = () => { db.lookupDelivery = lookup }
    }
    if (mismatch === 'history-outage') h.rt.readSessionEvidence = async () => ({ status: 'error' })
    if (mismatch === 'already-in-inbox') h.agentOf('driver').inbox.nextTurn.push({ id: 'legacy-copy', source: { kind: SOURCE_KIND, role: 'reply', exchangeId: id, replyTo: args.replyTo, senderSessionId: 'planner' } })
    if (mismatch === 'foreign-obligation') assert.ok(db.commitObligation({ id: 'peer-result:other', kind: 'peer_result', ownerId: args.replyTo, botId: 'driver', address: { foreground: true }, deliveryId: id, payload: { ...args, transferId: 'other-bound-transfer' } }))
    try { await assert.rejects(h.rt.deliver(attempt), /lookup unavailable/) } finally { restore() }
    assert.deepEqual(db.lookupDelivery(id).row.args, args)
    assert.equal(db.deliveryStatus(id), 'queued')
    assert.equal(byExchange(h, 'driver', id).length, 0)
    assert.equal(legacyCharges(h), 0)
  })
}

test('legacy unbound reply: interrupted bound admission recovers the same transfer on restart', async t => {
  const h = await startHost(t, { captureResume: true, sessionEvents: () => [] })
  const args = restoreLegacyReply(h), id = args.exchangeId, db = h.rt.coordination
  const authorize = h.rt.authorizeDelivery
  h.rt.authorizeDelivery = async () => { throw new Error('synthetic pre-admission stop') }
  try { await assert.rejects(h.rt.deliver(args), /lookup unavailable/) } finally { h.rt.authorizeDelivery = authorize }
  const transferId = db.lookupDelivery(id).row.args.transferId
  assert.ok(transferId, 'legacy owner was durably bound before admission')
  assert.equal(legacyCharges(h), 0)
  await h.rt.save({ required: true }); await h.rt.flushInflight(); await h.ctx.dispose()
  const r = await boot(t, h.home)
  assert.equal(byExchange(r, 'driver', id).length, 1)
  assert.equal(byExchange(r, 'driver', id)[0].source.transferId, transferId)
  assert.equal(legacyCharges(r), 1)
})

for (const foreign of [false, true]) {
  test(`legacy unbound reply: ${foreign ? 'foreign' : 'healthy'} owner across original mirror import and restart`, async t => {
    const home = mkdtempSync(join(tmpdir(), 'legacy-reply-import-'))
    t.after(() => rmSync(home, { recursive: true, force: true }))
    const args = { fromId: 'planner', toId: 'driver', sessionId: 'driver', role: 'reply', replyTo: 'legacy-import',
      exchangeId: 'reply:legacy-import', workRef: 'W1', text: 'pre-transfer mirror result' }
    const state = seedState()
    state.closedWorks = { [args.replyTo]: { id: args.replyTo, ref: args.workRef, from: 'driver', to: foreign ? 'reviewer' : 'planner', status: 'closed', at: Date.now() } }
    writeFileSync(join(home, 'state.json'), JSON.stringify(state))
    writeFileSync(join(home, 'inflight.json'), JSON.stringify({ turns: {}, queued: { driver: [{ at: Date.now(), args }] } }))
    const r = await boot(t, home)
    const db = r.rt.coordination, row = db.lookupDelivery(args.exchangeId).row
    assert.ok(row, 'the imported original result retains its durable owner')
    assert.equal(row.args.text, args.text)
    if (foreign) {
      assert.equal(row.args.transferId, undefined)
      assert.equal(byExchange(r, 'driver', args.exchangeId).length, 0)
      assert.equal(legacyCharges(r), 0)
      assert.ok(r.rt.unreadOf('driver').some(item => item.exchangeId === args.exchangeId))
    } else {
      assert.ok(row.args.transferId, 'the original imported row is bound before recovery admits it')
      assert.equal(byExchange(r, 'driver', args.exchangeId).length, 1)
      assert.equal(byExchange(r, 'driver', args.exchangeId)[0].source.transferId, row.args.transferId)
      assert.equal(legacyCharges(r), 1)
    }
  })
}

for (const ownership of ['healthy', 'foreign', 'missing']) {
  test(`legacy unbound reply: direct unread flush ${ownership === 'healthy' ? 'adopts the original row' : `holds ${ownership} ownership`}`, async t => {
    const h = await startHost(t, { captureResume: true, sessionEvents: () => [] })
    const args = restoreLegacyReply(h), db = h.rt.coordination
    if (ownership === 'foreign') h.rt.state.closedWorks[args.replyTo].to = 'reviewer'
    if (ownership === 'missing') delete h.rt.state.closedWorks[args.replyTo]
    const flush = () => h.rt.flushContinuousUnread('driver', args.workRef, { exchangeId: args.replyTo, toBotId: 'planner' })
    if (ownership !== 'healthy') {
      await assert.rejects(flush(), /lookup unavailable/)
      assert.deepEqual(db.lookupDelivery(args.exchangeId).row.args, args)
      assert.equal(legacyCharges(h), 0)
      assert.equal(byExchange(h, 'driver', args.exchangeId).length, 0)
    } else {
      assert.equal((await flush()).flushed, true)
      const row = db.lookupDelivery(args.exchangeId).row
      assert.ok(row.args.transferId)
      assert.equal(byExchange(h, 'driver', args.exchangeId).length, 1)
      assert.equal(byExchange(h, 'driver', args.exchangeId)[0].source.transferId, row.args.transferId)
      assert.equal(legacyCharges(h), 1)
    }
  })
}

test('legacy unbound reply: direct retry after binding reuses the exact saved transfer', async t => {
  const h = await startHost(t, { captureResume: true, sessionEvents: () => [] })
  const args = restoreLegacyReply(h), db = h.rt.coordination
  const authorize = h.rt.authorizeDelivery
  h.rt.authorizeDelivery = async () => { throw new Error('synthetic pre-admission stop') }
  try { await assert.rejects(h.rt.deliver(args), /lookup unavailable/) } finally { h.rt.authorizeDelivery = authorize }
  const bound = db.lookupDelivery(args.exchangeId).row.args.transferId
  assert.ok(bound)
  assert.equal(legacyCharges(h), 0)
  // An identityless repeat cannot take a bound transfer. The direct recovery
  // owner reads the exact saved row instead of inventing a second identity.
  await assert.rejects(h.rt.deliver(args), /lookup unavailable/)
  assert.equal((await h.rt.flushContinuousUnread('driver', args.workRef, { exchangeId: args.replyTo, toBotId: 'planner' })).flushed, true)
  assert.equal(db.lookupDelivery(args.exchangeId).row.args.transferId, bound)
  assert.equal(byExchange(h, 'driver', args.exchangeId).length, 1)
  assert.equal(byExchange(h, 'driver', args.exchangeId)[0].source.transferId, bound)
  assert.equal(legacyCharges(h), 1)
})

test('legacy unbound reply: conflicting concurrent caller cannot borrow the healthy adoption', async t => {
  const h = await startHost(t, { captureResume: true, sessionEvents: () => [] })
  const args = restoreLegacyReply(h), read = h.rt.readSessionEvidence, gate = Promise.withResolvers()
  h.rt.readSessionEvidence = async (...input) => { await gate.promise; return read(...input) }
  try {
    const first = h.rt.deliver(args)
    await assert.rejects(h.rt.deliver({ ...args, workRef: 'W999' }), /lookup unavailable/)
    gate.resolve()
    await first
    assert.equal(byExchange(h, 'driver', args.exchangeId).length, 1)
    assert.equal(legacyCharges(h), 1)
  } finally { gate.resolve(); h.rt.readSessionEvidence = read }
})
