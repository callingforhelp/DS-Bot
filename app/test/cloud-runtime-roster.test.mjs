import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const tick = () => new Promise(resolve => setImmediate(resolve))

// The native window's team feeds the plugin's Bot views from the same `state`
// endpoint DSH does. The plugin's chat draws the execution-environment chip and
// the Cloud handoff dock from `roster.cloudRuntime`; the window must forward that
// field, including the incremental answers that carry no new revision.
test('the window roster forwards cloudRuntime, including revision-less updates', async (t) => {
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL('../ui/src/team.js', import.meta.url))],
    bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
    external: ['react'],
    plugins: [{
      name: 'cloud-runtime-stubs',
      setup(bundler) {
        bundler.onResolve({ filter: /src\/client\/api\.js$/ }, () => ({ path: 'api-stub', namespace: 'cloud-stub' }))
        bundler.onLoad({ filter: /^api-stub$/, namespace: 'cloud-stub' }, () => ({ contents: 'export const call = (...args) => globalThis.__call(...args)', loader: 'js' }))
        bundler.onResolve({ filter: /src\/client\/cells\.js$/ }, () => ({ path: 'cells-stub', namespace: 'cloud-stub' }))
        bundler.onLoad({ filter: /^cells-stub$/, namespace: 'cloud-stub' }, () => ({ contents: 'export const workPhrase = () => "working"', loader: 'js' }))
        bundler.onResolve({ filter: /^\.\/api\.js$/ }, () => ({ path: 'feed-stub', namespace: 'cloud-stub' }))
        bundler.onLoad({ filter: /^feed-stub$/, namespace: 'cloud-stub' }, () => ({ contents: 'export const openFeed = () => () => {}', loader: 'js' }))
      },
    }],
  })

  let intervalCb = null
  let rosterValue = {
    revision: 1,
    modelsKey: 'm1',
    bots: [{ id: 'b1', sessionId: 'b1', name: 'Alpha', parts: ['b1'] }],
    rooms: [],
    agents: [],
    sections: [],
    activity: {},
    work: { bots: {}, approvals: [] },
    cloudRuntime: {
      configured: true,
      controllerOnline: true,
      syncedAt: '2026-11-30T00:00:00.000Z',
      machines: [],
      sessions: { b1: { location: 'local', phase: 'idle' } },
    },
  }
  let pulls = 0
  const react = {
    useRef: initial => ({ current: initial }),
    useSyncExternalStore(_sub, read) {
      const first = read()
      const second = read()
      assert.ok(Object.is(first, second), 'useSyncExternalStore getSnapshot must be referentially stable')
      return first
    },
  }
  const module = { exports: {} }
  const storageData = new Map()
  const localStorage = {
    getItem: k => storageData.get(k) ?? null,
    setItem: (k, v) => storageData.set(k, String(v)),
    removeItem: k => storageData.delete(k),
  }
  const sandbox = {
    module,
    exports: module.exports,
    __call: async (name, body) => {
      if (name === 'state') {
        pulls += 1
        if (body.since === rosterValue.revision) {
          return { revision: rosterValue.revision, unchanged: true, cloudRuntime: rosterValue.cloudRuntime }
        }
        return rosterValue
      }
      if (name === 'update-check') return null
      return {}
    },
    require(name) {
      if (name === 'react') return react
      throw new Error(`unexpected require ${name}`)
    },
    localStorage,
    navigator: { language: 'en' },
    document: {
      hidden: false,
      addEventListener() {},
      removeEventListener() {},
    },
    window: {
      addEventListener() {},
      removeEventListener() {},
      localStorage,
    },
    setInterval(fn) { intervalCb = fn; return 1 },
    clearInterval() { intervalCb = null },
    setTimeout: () => 0,
    clearTimeout() {},
    console,
  }
  runInNewContext(outputFiles[0].text, sandbox)
  const { createTeam } = module.exports
  const team = createTeam()
  const stop = team.start()
  t.after(stop)

  await tick()
  assert.equal(pulls, 1)
  const first = team.snapshots.roster()
  assert.equal(first.ready, true)
  assert.equal(first.cloudRuntime?.controllerOnline, true, 'the first state answer lands cloudRuntime on the roster')
  assert.equal(first.cloudRuntime?.sessions?.b1?.location, 'local')

  // A revision-less answer still updates the runtime: handoff progress must not
  // wait for the team's next revision.
  rosterValue = {
    ...rosterValue,
    cloudRuntime: {
      ...rosterValue.cloudRuntime,
      sessions: { b1: { location: 'cloud', phase: 'idle', machineName: 'ds-bot-dsh', branch: 'main' } },
    },
  }
  intervalCb()
  await tick()
  const second = team.snapshots.roster()
  assert.notEqual(second, first, 'a changed cloudRuntime replaces the roster snapshot')
  assert.equal(second.cloudRuntime.sessions.b1.location, 'cloud', 'a revision-less cloudRuntime update reaches the roster')
  assert.equal(second.byId.b1.name, 'Alpha', 'the rest of the roster survives the incremental update')

  // The same answer again must not churn the roster: the chat re-renders from it.
  intervalCb()
  await tick()
  const third = team.snapshots.roster()
  assert.equal(third, second, 'an identical cloudRuntime leaves the roster snapshot untouched')
})
