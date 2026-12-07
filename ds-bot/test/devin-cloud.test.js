import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { ENGINES } from '../src/host/local-agents/engines.js'
import { DEVIN_CLOUD_ROUTE, assertBindableDevinCloudSession, devinCloudSessionView, isFreeDevinCloudSession, parseDevinCloudSessionRef } from '../src/host/local-agents/devin-cloud.js'

const id32 = 'b89987f3ff9b4b38aacb7ee90b8326fe'
const cloudId = `devin-${id32}`

test('Devin Cloud session references accept bare ids, prefixed ids and web URLs', () => {
  assert.equal(parseDevinCloudSessionRef(id32), cloudId)
  assert.equal(parseDevinCloudSessionRef(cloudId), cloudId)
  assert.equal(parseDevinCloudSessionRef(`https://app.devin.ai/sessions/${id32}`), cloudId)
  assert.equal(parseDevinCloudSessionRef(`https://app.devin.ai/sessions/${id32}/`), cloudId)
  assert.equal(parseDevinCloudSessionRef('devin-not-a-session'), null)
  assert.equal(parseDevinCloudSessionRef('https://example.com/sessions/' + id32), null)
})

test('Devin Cloud session view exposes the free-for-teams evidence', () => {
  const session = {
    sessionId: cloudId,
    title: 'Report Hostname and UTC Date',
    updatedAt: '2026-12-07T00:00:00Z',
    _meta: {
      'cognition.ai/url': `https://app.devin.ai/sessions/${id32}`,
      'cognition.ai/sessionStatus': 'suspended',
      'cognition.ai/sessionLifecycle': 'suspended',
      'cognition.ai/isArchived': false,
      'cognition.ai/devinVersionOverride': 'devin-free-for-teams',
      'cognition.ai/sessionRepos': [{ name: 'callingforhelp/DS-Bot' }],
    },
  }
  assert.equal(isFreeDevinCloudSession(session), true)
  const view = devinCloudSessionView(session)
  assert.equal(view.freeMode, true)
  assert.equal(view.archived, false)
  assert.deepEqual(view.repos, ['callingforhelp/DS-Bot'])
  assert.equal(assertBindableDevinCloudSession(view, { costMode: 'free' }), view)
})

test('non-Free and archived Devin Cloud sessions are refused by default', () => {
  const billed = { sessionId: cloudId, archived: false, freeMode: false }
  assert.throws(() => assertBindableDevinCloudSession(billed, { costMode: 'free' }), /not marked Free/)
  assert.equal(assertBindableDevinCloudSession(billed, { costMode: 'billed' }), billed)
  assert.throws(() => assertBindableDevinCloudSession({ ...billed, archived: true, freeMode: true }, { costMode: 'free' }), /archived/)
})

test('the Devin Cloud route is guarded against implicit session creation', async () => {
  const spec = ENGINES[DEVIN_CLOUD_ROUTE]
  assert.equal(spec.args.join(' '), 'acp --cloud')
  assert.equal(spec.requiresBoundSession, true)
  assert.equal(spec.teamMcp, false)
  assert.equal(spec.skipModelProbe, true)
  const engine = new AcpEngine(DEVIN_CLOUD_ROUTE, spec, {
    findExecutable: () => { throw new Error('must not spawn for an unbound cloud session') },
  })
  await assert.rejects(
    engine.open('dsh-session', { cwd: '', mcp: undefined, preset: 'workspace-write', model: 'default' }),
    error => error?.code === 'LOCAL_AGENT_CLOUD_UNBOUND' && /requires a bound cloud session/.test(error.message),
  )
})

test('a failed cloud session load cannot fall back to implicit session creation', async () => {
  const spec = ENGINES[DEVIN_CLOUD_ROUTE]
  const engine = new AcpEngine(DEVIN_CLOUD_ROUTE, spec, { findExecutable: () => '/unused' })
  const peer = {
    request(method) {
      if (method === 'session/load') throw new Error('missing cloud session')
      if (method === 'session/new') throw new Error('session/new must not be attempted')
      throw new Error(`unexpected ${method}`)
    },
  }
  await assert.rejects(
    engine.loadSession(peer, { cwd: '', mcp: undefined, resumeId: 'devin-b89987f3ff9b4b38aacb7ee90b8326fe' }),
    error => error?.code === 'LOCAL_AGENT_SESSION_LOST' && /could not be resumed/.test(error.message),
  )
})
