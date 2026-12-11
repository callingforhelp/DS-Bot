import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import React, { act } from 'react'
import ReactDOM from 'react-dom'

const req = createRequire(import.meta.url)
const harnessReq = createRequire(join(process.env.DSH_HARNESS, 'package.json'))
const { JSDOM } = harnessReq('jsdom')
const bundle = await build({
  entryPoints: [fileURLToPath(new URL('../src/client/swarm-panel.js', import.meta.url))],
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
const { SwarmDetails, SwarmBoardPanel } = mod.exports

test('swarm details creates once, opens existing boards, and preserves read-only viewing', async t => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/' })
  const globals = { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true }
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
  const bot = { id: 'planner', sessionId: 'current-part', name: 'Planner' }
  const opened = [], created = []
  let finish
  const actions = {
    swarmCreate: body => { created.push(body); return new Promise(resolve => { finish = resolve }) },
    openSwarm: (...args) => opened.push(args),
    swarmRead: async () => ({ messages: [] }),
  }
  const render = roster => act(() => root.render(React.createElement(SwarmDetails, { bot, sessionId: 'old-part', roster, actions })))
  const click = button => button.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
  await render({ swarms: {} })
  const create = rootNode.querySelector('button')
  assert.match(create.textContent, /Start/)
  await act(() => { click(create); click(create) })
  assert.deepEqual(created, [{ sessionId: 'current-part', ownerBotId: 'planner', title: 'Planner' }])
  assert.equal(create.disabled, true)
  await act(async () => { finish({ error: 'Could not create' }) })
  assert.equal(rootNode.querySelector('[role=alert]').textContent, 'Could not create')
  assert.deepEqual(opened, [])
  await act(() => click(create))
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
  await act(() => click(rows[0]))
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
