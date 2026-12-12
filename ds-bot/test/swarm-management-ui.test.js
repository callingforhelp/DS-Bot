import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRequire } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import React, { act } from 'react'
import ReactDOM from 'react-dom'

const req = createRequire(import.meta.url)
const harnessReq = createRequire(join(process.env.DSH_HARNESS, 'package.json'))
const { JSDOM } = harnessReq('jsdom')
const bundle = await build({
  stdin: {
    resolveDir: fileURLToPath(new URL('../src/client/', import.meta.url)),
    contents: `export * from './swarm-panel.js'; export { ModelMenu } from './model-menu.js'; export { Overlays } from './overlays.js'; export { teamActions } from './team-actions.js'`,
  },
  bundle: true, format: 'cjs', platform: 'node', write: false,
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const mod = { exports: {} }
new Function('module', 'exports', 'require', bundle.outputFiles[0].text)(mod, mod.exports, id => {
  if (id === 'react') return React
  if (id === 'react-dom') return ReactDOM
  if (id === '@deepseek-ai/dsh-client-ui-primitives') return { MarkdownText: () => null }
  return req(id)
})
const { SwarmDetails, SwarmBoardPanel, SwarmIslandPod, Overlays, teamActions } = mod.exports

async function mount(t) {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/' })
  dom.window.Element.prototype.getAnimations = () => []
  const globals = { ResizeObserver: class { observe() {} disconnect() {} }, requestAnimationFrame: () => 1, cancelAnimationFrame() {}, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true }
  const previous = Object.fromEntries(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  const { createRoot } = await import('react-dom/client')
  const rootNode = document.getElementById('root')
  const root = createRoot(rootNode)
  t.after(async () => {
    await act(() => root.unmount())
    dom.window.close()
    for (const [key, descriptor] of Object.entries(previous)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
  })
  return { root, rootNode, click: button => button.click() }
}

test('swarm details creates once, opens existing boards, and preserves read-only viewing', async t => {
  const { root, rootNode, click } = await mount(t)
  const bot = { id: 'planner', sessionId: 'current-part', name: 'Planner' }
  const opened = [], created = []
  let finish
  const actions = {
    swarmCreate: body => { created.push(body); return new Promise(resolve => { finish = resolve }) },
    openSwarm: (...args) => opened.push(args),
    swarmRead: async () => ({ messages: [] }),
  }
  const render = roster => act(() => root.render(React.createElement(SwarmDetails, { bot, sessionId: 'old-part', roster, actions })))
  await render({ swarms: {} })
  const create = rootNode.querySelector('button')
  assert.match(create.textContent, /Start/)
  assert.match(create.textContent, /local Codex account/)
  await act(() => { click(create); click(create) })
  assert.deepEqual(created, [{ sessionId: 'current-part', ownerBotId: 'planner', title: 'Planner', localCodexChosen: true }])
  assert.equal(create.disabled, true)
  await act(async () => { finish({ error: 'Could not create' }) })
  assert.equal(rootNode.querySelector('[role=alert]').textContent, 'Could not create')
  assert.deepEqual(opened, [])
  await act(async () => click(create))
  await act(async () => { finish({ swarm: { id: 'new' } }) })
  assert.deepEqual(opened, [['old-part', 'new']])
  const swarms = {
    new: { id: 'new', ownerBotId: 'planner', title: 'Planner swarm', status: 'active', members: [], defaultWorkerModel: { provider: 'sub2api-codex', model: 'sub2api/codex' } },
    other: { id: 'other', ownerBotId: 'other', title: 'Other swarm' },
    dead: { id: 'dead', ownerBotId: 'planner', status: 'closed', title: 'Closed' },
  }
  await render({ swarms })
  const rows = rootNode.querySelectorAll('button')
  assert.equal(rows.length, 1)
  assert.match(rows[0].textContent, /Planner swarmOpen/)
  await act(async () => click(rows[0]))
  assert.deepEqual(opened.at(-1), ['old-part', 'new'])
  await render({ swarms: {}, readOnly: true })
  assert.equal(rootNode.querySelector('button'), null)
  await render({ swarms, readOnly: true })
  assert.match(rootNode.querySelector('button').textContent, /Open/)
  await act(() => root.render(React.createElement(SwarmBoardPanel, { swarmId: 'new', roster: { swarms, readOnly: true }, actions })))
  assert.match(rootNode.textContent, /Default worker model: sub2api-codex\/sub2api\/codex/)
  assert.equal(rootNode.querySelector('.bt-swarm-composer'), null)
  assert.equal(rootNode.querySelector('.bt-swarm-close'), null)
})

const bot = { id: 'planner', name: 'Planner', sessionId: 'part', parts: [] }
const swarm = { id: 's1', ownerBotId: bot.id, title: 'Alpha', members: [{ name: 'coordinator', role: 'coordinator', status: 'working' }] }

test('non-quota worker recovery shows unverified routes and rejects unconfirmed switches', async t => {
  const { root, rootNode, click } = await mount(t)
  const calls = []
  const actions = {
    swarmRead: async () => ({ messages: [] }),
    swarmModels: async () => ({ models: [{ id: 'p/a/b', name: 'A', quota: 'ok' }, { id: 'p/c', limited: true }] }),
    swarmSwitchModel: async (...args) => { calls.push(args); return { error: 'private provider details' } },
  }
  const render = (status, readOnly = false, closed = false) => act(async () => {
    const worker = { name: 'helper', role: 'worker', status, failure: { code: 'TRANSPORT' } }
    const board = { ...swarm, closed, members: [...swarm.members, worker], defaultWorkerModel: { provider: 'p', model: 'a/b' } }
    root.render(React.createElement(SwarmBoardPanel, { swarmId: swarm.id, roster: { readOnly, swarms: { s1: board } }, actions }))
  })
  await render('stopped')
  await act(async () => click(rootNode.querySelectorAll('.bt-swarm-member')[1]))
  assert.match(rootNode.textContent, /Default worker model: p\/a\/b · unknown/)
  const select = rootNode.querySelector('select')
  assert.match(select.options[1].textContent, /p\/a\/b.*unknown/)
  assert.equal(select.options[2].disabled, true)
  await act(async () => {
    select.value = 'p/a/b'
    select.dispatchEvent(new window.Event('change', { bubbles: true }))
  })
  assert.deepEqual(calls, [['s1', 'helper', 'p/a/b']])
  assert.match(rootNode.querySelector('[role=alert]').textContent, /Switch model: Request failed/)
  assert.doesNotMatch(rootNode.textContent, /private provider details/)
  for (const args of [['stopped', true], ['stopped', false, true], ['working'], ['starting']]) {
    await render(...args)
    assert.equal(rootNode.querySelector('select'), null)
  }
})
test('worker failures are safe to view and failed or empty catalogs can be reloaded', async t => {
  const { root, rootNode, click } = await mount(t)
  let calls = 0
  const actions = {
    swarmModels() {
      calls++
      if (calls === 1) throw new Error('private diagnostic')
      if (calls === 2) return { error: 'private diagnostic' }
      return { models: calls === 3 ? [] : [{ provider: 'p', model: 'm' }] }
    },
    swarmSwitchModel() { assert.fail('must not switch automatically') },
  }
  const render = async (status, code, readOnly = false, quota = false) => act(async () => {
    const worker = { name: 'helper', role: 'worker', status, quota, failure: { code, message: 'private diagnostic' } }
    const board = { ...swarm, members: [worker], defaultWorkerHealth: { model: { provider: 'p', model: 'm' }, requiresChoice: true, availability: 'unknown' } }
    root.render(React.createElement(SwarmBoardPanel, { swarmId: 's1', roster: { readOnly, swarms: { s1: board } }, actions }))
  })
  await render('stopped', 'AUTH', true)
  assert.match(rootNode.querySelector('.bt-swarm-head .bt-swarm-error').textContent, /p\/m · unknown/)
  const tab = rootNode.querySelector('.bt-swarm-member')
  assert.match(tab.textContent, /Stopped/)
  await act(async () => click(tab))
  assert.match(rootNode.textContent, /model service refused/)
  assert.equal(calls, 0)
  await render('stopped', 'private diagnostic', true)
  assert.match(rootNode.textContent, /Run failed/)
  assert.doesNotMatch(rootNode.textContent, /private diagnostic/)
  await render('stopped', 'TRANSPORT')
  assert.match(rootNode.textContent, /Could not reach the model service/)
  for (const expected of [/Request failed/, /Request failed/, /No models/]) {
    assert.match(rootNode.textContent, expected)
    assert.doesNotMatch(rootNode.textContent, /private diagnostic/)
    assert.equal(rootNode.querySelector('select'), null)
    await act(async () => click(rootNode.querySelector('.bt-swarm-switch button')))
  }
  assert.equal(rootNode.querySelector('select').options[1].value, 'p/m')
  await render('waiting', 'TRANSPORT')
  assert.doesNotMatch(rootNode.textContent, /Could not reach/)
  await render('working', 'TRANSPORT', false, true)
  assert.equal(rootNode.querySelector('select'), null)
  assert.equal(calls, 4)
})

test('same-model recovery retains explicit effort and rejects a reply that drops it', async t => {
  const { root, rootNode, click } = await mount(t)
  const model = { provider: 'p', model: 'a/b', reasoningEffort: 'persistent' }
  const board = { ...swarm, defaultWorkerModel: model, members: [{ name: 'helper', role: 'worker', status: 'stopped', model }] }
  const calls = []
  const actions = {
    swarmModels: () => ({ models: ['p/a/b', 'p/other'] }),
    swarmSwitchModel: (id, name, route) => {
      calls.push(route)
      return { member: { model: typeof route === 'string' ? route : { provider: 'p', model: 'a/b' } } }
    },
  }
  await act(async () => root.render(React.createElement(SwarmBoardPanel, { swarmId: 's1', roster: { swarms: { s1: board } }, actions })))
  assert.match(rootNode.querySelector('.bt-swarm-head').textContent, /p\/a\/b · persistent/)
  assert.match(rootNode.querySelector('.bt-swarm-member').textContent, /p\/a\/b · persistent/)
  await act(async () => click(rootNode.querySelector('.bt-swarm-member')))
  const choose = value => act(async () => {
    const select = rootNode.querySelector('select')
    select.value = value
    select.dispatchEvent(new window.Event('change', { bubbles: true }))
  })
  await choose('p/a/b')
  assert.deepEqual(calls, [model])
  assert.match(rootNode.querySelector('[role=alert]').textContent, /Request failed/)
  await choose('p/other')
  assert.deepEqual(calls, [model, 'p/other'])
  assert.equal(rootNode.querySelector('[role=alert]'), null)
})

const swarms = { s1: swarm }

test('Stop Swarm confirms, cancels, guards duplicate requests and reports host errors', async t => {
  const { root, rootNode, click } = await mount(t)
  const calls = []
  let finish
  const actions = { openSwarm() {}, closeSwarm: id => { calls.push(id); return new Promise(resolve => { finish = resolve }) } }
  const render = readOnly => act(() => root.render(React.createElement(SwarmDetails, { bot, sessionId: 'part', roster: { swarms, readOnly }, actions })))
  const button = label => [...rootNode.querySelectorAll('button')].find(node => node.textContent === label)
  await render(false)
  await act(async () => click(button('Stop Swarm')))
  await act(async () => click(button('Cancel')))
  assert.deepEqual(calls, [])
  await act(async () => click(button('Stop Swarm')))
  const confirm = button('Confirm stop')
  await act(() => { click(confirm); click(confirm) })
  assert.deepEqual(calls, ['s1'])
  await act(async () => { finish({ error: 'Close failed' }) })
  assert.equal(rootNode.querySelector('[role=alert]').textContent, 'Close failed')
  await render(true)
  assert.equal(button('Stop Swarm'), undefined)
})

test('Details and header open the selected board through team actions, Overlays and BotPanel', async t => {
  const { root, rootNode, click } = await mount(t)
  const roster = { swarms, bots: [bot], byId: { part: bot, planner: bot }, rooms: [], roomsById: {}, prefs: {}, models: [], mainBotIds: [], exchangeTurns: {}, sideChats: {}, browser: false }
  const calls = []
  const source = value => select => select(value)
  function App() {
    const [ui, set] = React.useState({})
    const actions = teamActions({ roster: { getSnapshot: () => roster }, ui: { set }, after: promise => promise, call: async (endpoint, body) => {
      calls.push([endpoint, body]); return { messages: [{ seq: 1, text: 'Board loaded' }] }
    } })
    return React.createElement(React.Fragment, null,
      React.createElement(SwarmDetails, { bot, sessionId: 'part', roster, actions }),
      React.createElement(SwarmIslandPod, { swarms: [swarm], targetId: 'part', actions }),
      React.createElement(Overlays, {
        actions, useUi: source(ui), useRoster: source(roster), useRegistry: source(0),
        useSessions: source({ ids: [], byId: {}, projectionsBySession: {} }), useSessionStatus: source(new Map()),
        useActivity: source({}), useWork: source({ bots: {}, rooms: {}, approvals: [], waiting: {} }),
        useComputer: source({ asks: {} }), useBrowserPages: source({}), useBrowserTabs: source({}), useBrowserHolds: source({}),
        useFrame: source({ viewport: 1400, sidebarWidth: 280, collapsedWidth: 0 }),
      }))
  }
  for (const selector of ['.bt-drawer-swarm-row', '.bt-swarm-bar']) {
    await act(() => root.render(React.createElement(App, { key: selector })))
    await act(async () => click(rootNode.querySelector(selector)))
    assert.match(document.querySelector('.bt-swarm-feed')?.textContent ?? '', /Board loaded/)
    assert.deepEqual(calls.at(-1), ['swarm-read', { swarmId: 's1', since: 0 }])
    await act(async () => click(document.querySelector('.bt-swarm-close')))
    assert.equal(calls.at(-1)[0], 'swarm-read')
    await act(async () => click([...document.querySelectorAll('button')].find(node => node.textContent === 'Confirm stop')))
    assert.deepEqual(calls.at(-1), ['swarm-close', { swarmId: 's1' }])
  }
})


test('picker discloses the local account and submits exact advertised effort', async t => {
  const { root, rootNode, click } = await mount(t)
  const model = { provider: 'local-codex-cli', model: 'gpt-6.3-astra', reasoningEffort: 'persistent' }
  const worker = { name: 'one', role: 'worker', status: 'stopped', model }
  const board = { ...swarm, defaultWorkerModel: model, members: [worker] }
  const calls = []
  const actions = {
    swarmModels: () => [model, { provider: 'p', model: 'nested/m', efforts: ['high'] }],
    swarmSwitchModel: (id, name, selected) => { calls.push(selected); return { member: { model: selected } } },
  }
  await act(async () => root.render(React.createElement(SwarmBoardPanel, { swarmId: 's1', roster: { swarms: { s1: board } }, actions })))
  await act(async () => click(rootNode.querySelector('.bt-swarm-member')))
  assert.match(rootNode.textContent, /local Codex account and its usage limits/)
  const select = rootNode.querySelector('select')
  for (const level of ['persistent', 'high']) await act(async () => {
    select.value = Array.from(select.options).find(option => option.dataset.effort === level).value
    select.dispatchEvent(new window.Event('change', { bubbles: true }))
  })
  assert.deepEqual(calls, [model, { provider: 'p', model: 'nested/m', reasoningEffort: 'high' }])
})

test('board saves a scoped worker default through the operator channel, without starting or changing workers', async t => {
  const home = mkdtempSync(join(tmpdir(), 'swarm-picker-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home })
  await rt.load()
  rt.state.bots.planner = { ...bot, model: 'p/parent', permission: 'workspace-write' }
  await rt.save({ required: true })
  const native = { provider: 'local-codex-cli', model: 'gpt-6.3-astra', reasoningEffort: 'persistent' }
  const remote = { provider: 'p', model: 'model/a', reasoningEffort: 'high' }
  const catalog = () => [{ provider: 'p', model: 'model/a', reasoning: { efforts: [{ id: 'high' }] } }, { provider: 'p', model: 'disabled', disabled: true }]
  rt.cachedCatalog = catalog
  rt.isLocalAgentAvailable = () => true
  rt.selectWorkerModel = () => assert.fail('picker must not select a worker')
  rt.localAgentModels = () => assert.fail('picker must not contact Codex')
  const sw = rt.swarm.createSwarm({ coordinatorSessionId: bot.sessionId, ownerBotId: bot.id })
  const swarmId = sw.id
  const sessionId = bot.sessionId
  await rt.save()
  const body = { swarmId, sessionId, model: native, userDefault: true, localCodexChosen: true }
  const endpoint = 'swarm-set-default'
  assert.ok((await rt.swarmEndpoint(endpoint, body)).error)
  assert.equal((await rt.channelCall(endpoint, body, undefined, true)).ok, false)
  const call = async (key, payload) => {
    const answer = await rt.channelCall(key, payload)
    assert.equal(answer.ok, true, answer.error?.message)
    return answer.value
  }
  for (const patch of [{ sessionId: 'foreign' }, { localCodexChosen: false }, { model: { ...native, reasoningEffort: 'high' } },
    { model: { ...remote, reasoningEffort: 'persistent' } }, { model: { ...remote, model: 'disabled' } }]) {
    assert.ok((await call(endpoint, { ...body, ...patch })).error)
  }
  assert.equal(sw.localCodexChosen, false)
  const { rootNode, root, click } = await mount(t)
  let saving
  const actions = teamActions({ call, after: p => { saving = p; return p } })
  const render = (id = sessionId, readOnly = false, closed = false) => act(async () => {
    const view = { ...rt.swarm.statusView(swarmId), closed }
    root.render(React.createElement(SwarmBoardPanel, { swarmId, sessionId: id, roster: { readOnly, swarms: { [swarmId]: view } }, actions }))
  })
  for (const args of [['foreign'], [sessionId, true], [sessionId, false, true]]) {
    await render(...args)
    assert.equal(rootNode.querySelector('select'), null)
  }
  await render()
  const select = rootNode.querySelector('select')
  assert.equal(select.options[1].dataset.route, 'local-codex-cli/gpt-6.3-astra')
  assert.match(select.options[1].textContent, /GPT-6.3 Astra Persistent.*local Codex account.*unknown/)
  assert.equal(window.getComputedStyle(rootNode.querySelector('.bt-swarm-head')).display, 'grid')
  assert.equal(window.getComputedStyle(rootNode.querySelector('.bt-swarm-composer')).display, 'flex')
  assert.equal(select.querySelector('[data-route="p/disabled"]').disabled, true)
  const pick = effort => act(async () => {
    select.value = select.querySelector(`[data-effort="${effort}"]`).value
    select.dispatchEvent(new window.Event('change', { bubbles: true }))
  })
  const save = () => act(async () => {
    click(rootNode.querySelector('.bt-swarm-switch button'))
    await saving
  })
  await pick('persistent')
  assert.equal(sw.localCodexChosen, false)
  assert.match(rootNode.querySelector('.bt-swarm-switch').textContent, /usage limits.*Allow Codex/)
  const original = rt.save
  rt.save = async () => { throw new Error('private storage details') }
  await save()
  assert.match(rootNode.querySelector('[role=alert]').textContent, /not confirmed/)
  assert.equal(sw.localCodexChosen, false)
  rt.save = original
  await save()
  assert.equal(sw.localCodexChosen, true)
  assert.deepEqual(sw.defaultWorkerModel, native)
  await pick('high')
  await save()
  assert.deepEqual(sw.defaultWorkerModel, remote)
  assert.equal(Object.keys(sw.members).length, 1)
  assert.equal(rt.state.bots.planner.model, 'p/parent')
  await ctx.dispose()
  const second = fakeContext()
  t.after(() => second.dispose())
  const fresh = createRuntime(second, { home })
  await fresh.load()
  fresh.cachedCatalog = catalog
  const restored = fresh.swarm.swarmOf(swarmId)
  assert.deepEqual(restored.defaultWorkerModel, remote)
  assert.equal(restored.localCodexChosen, true)
  fresh.createSession = async () => 'independent'
  fresh.selectSessionModel = async (id, selected) => ({ selected })
  fresh.swarmDeliver = async () => {}
  const [worker] = await fresh.swarm.addMembers(swarmId, 'coordinator', { name: 'helper', brief: 'Check' })
  assert.equal(worker.status, 'starting')
  assert.deepEqual(worker.model, remote)
  const before = structuredClone(worker)
  const answer = await fresh.channelCall(endpoint, { swarmId, sessionId, model: { provider: 'p', model: 'model/a' } })
  assert.deepEqual(answer.value.defaultWorkerModel, { provider: 'p', model: 'model/a' })
  assert.deepEqual(worker, before)
  restored.closed = true
  assert.ok((await fresh.channelCall(endpoint, body)).value.error)
})

for (const inline of [true, false]) {
  test(`${inline ? 'inline' : 'popup'} picker counts the Persistent shortcut as a search result only when visible`, async t => {
    const { root, rootNode, click } = await mount(t)
    const bot = { id: 'b1', name: 'Planner', model: 'openai-chatgpt/gpt-6.3-astra' }
    const models = [{ ref: bot.model, name: 'GPT-6.3-Astra', provider: 'openai-chatgpt', providerName: 'ChatGPT (plan)' }]
    const actions = { openSettings: () => assert.fail('search must not open settings') }
    const render = readOnly => act(async () => root.render(React.createElement(mod.exports.ModelMenu, { bot, roster: { models, readOnly }, actions, inline })))
    await render(false)
    await act(async () => click(rootNode.querySelector('.bt-model-trigger')))
    const menu = document.querySelector('.bt-model-menu')
    const input = menu.querySelector('input[type=search]')
    const search = value => act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, value)
      input.dispatchEvent(new window.Event('input', { bubbles: true }))
    })
    await search('  PeRsIsTeNt  ')
    assert.ok(menu.querySelector('.bt-persistent-path'))
    assert.equal(menu.querySelector('[role=status]')?.textContent, undefined)
    await search('no-such-model')
    assert.equal(menu.querySelector('.bt-persistent-path'), null)
    assert.equal(menu.querySelector('[role=status]').textContent, 'No matching models.')
    await search('Astra')
    assert.ok(menu.querySelector('.bt-persistent-path'))
    assert.ok(menu.querySelector('[role=menuitemradio]'))
    await search('Persistent')
    await render(true)
    assert.equal(menu.querySelector('.bt-persistent-path'), null)
    assert.equal(menu.querySelector('[role=status]').textContent, 'No matching models.')
  })
}

test('Astra Persistent in the Bot picker opens engine settings without changing the plan', async t => {
  const { rootNode, root, click } = await mount(t)
  const opened = []
  const bot = { id: 'b1', name: 'Planner', model: 'openai-chatgpt/gpt-6.3-astra' }
  const roster = { models: [{ ref: bot.model, name: 'GPT-6.3-Astra', provider: 'openai-chatgpt', providerName: 'ChatGPT (plan)' }] }
  const actions = { openSettings: (...args) => opened.push(args), updateBot: () => assert.fail('unexpected engine switch') }
  await act(async () => root.render(React.createElement(mod.exports.ModelMenu, { bot, roster, actions, inline: true, wide: true })))
  await act(async () => click(rootNode.querySelector('.bt-model-trigger')))
  const entry = rootNode.querySelector('.bt-persistent-path')
  assert.match(entry.textContent, /GPT-6.3 Astra Persistent.*Local agent.*Codex/)
  await act(async () => click(entry))
  assert.deepEqual(opened, [['bots', 'b1']])
})
