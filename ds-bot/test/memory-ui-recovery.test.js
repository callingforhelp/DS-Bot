import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import React, { act } from 'react'
import { filterMemoryEntries, IndexedMemorySearch, MemoryModeControl } from '../src/client/memory-panel.js'
import { EMPTY_ROSTER, createSource, indexRoster } from '../src/client/sources.js'
import { teamActions } from '../src/client/team-actions.js'

const require = createRequire(join(process.env.DSH_HARNESS, 'package.json'))
const { JSDOM } = require('jsdom')

test('memory UI filters only saved entries and scopes default-mode calls to the selected owner', async () => {
  const entries = [{ text: 'Likes tea', topic: 'Preferences' }, { text: 'Builds CAD', topic: 'Work' }]
  assert.deepEqual(filterMemoryEntries(entries, ' PREFERENCES '), [entries[0]])
  assert.deepEqual(filterMemoryEntries(entries, 'absent'), [])
  assert.deepEqual(filterMemoryEntries(entries, ''), entries)
  const calls = []
  const actions = teamActions({
    call: async (endpoint, body) => { calls.push([endpoint, body]); return { mode: body.mode ?? 'on' } },
    after: p => p, partFor: id => id,
    roster: createSource(indexRoster({ ...EMPTY_ROSTER, bots: [{ id: 'b1', name: 'Bot' }], rooms: [{ id: 'r1', name: 'Room' }] })),
    ui: createSource({}),
  })
  await actions.memoryModeFor('b1')
  await actions.memoryModeFor('r1', 'off')
  assert.deepEqual(calls, [['memory-mode', { botId: 'b1' }], ['memory-mode', { roomId: 'r1', mode: 'off' }]])
})

test('memory privacy selection waits for host confirmation, handles errors, and indexed search ignores stale responses', async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/' })
  const previous = Object.fromEntries(['window', 'document', 'IS_REACT_ACT_ENVIRONMENT'].map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]))
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true })
  const { createRoot } = await import('react-dom/client')
  const container = document.querySelector('#root')
  const root = createRoot(container)
  const owner = { id: 'b1' }
  const calls = []
  try {
    const actions = {
      memoryModeFor: async (id, mode) => {
        calls.push([id, mode])
        if (mode === 'off') throw new Error('Read-only fixture')
        return { mode: mode ?? 'incognito' }
      },
    }
    await act(async () => root.render(React.createElement(MemoryModeControl, { owner, actions })))
    const select = container.querySelector('select')
    assert.equal(select.value, 'incognito')
    assert.deepEqual(calls, [['b1', undefined]])
    await act(async () => {
      select.value = 'silent'
      select.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
    })
    assert.equal(select.value, 'silent')
    await act(async () => {
      select.value = 'off'
      select.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
    })
    assert.equal(select.value, 'silent')
    assert.match(container.querySelector('[role="alert"]').textContent, /Read-only fixture/)
    let resolveOld
    const searchCalls = []
    const searchActions = { memorySearch: (id, query, flags) => {
      searchCalls.push([id, query, flags])
      if (query === 'old') return new Promise(resolve => { resolveOld = resolve })
      return Promise.resolve({ hits: [{ id: 'new', title: 'New title', snippet: 'Current result', kind: 'memory' }] })
    } }
    const renderSearch = query => act(async () => root.render(React.createElement(IndexedMemorySearch, { owner, actions: searchActions, query })))
    await renderSearch('old')
    assert.equal(searchCalls.length, 0, 'typing does not submit an indexed search')
    await act(async () => container.querySelector('button').click())
    await renderSearch('new')
    await act(async () => container.querySelector('button').click())
    assert.match(container.textContent, /Current result/)
    await act(async () => resolveOld({ hits: [{ id: 'old', snippet: 'Stale result', kind: 'memory' }] }))
    assert.doesNotMatch(container.textContent, /Stale result/)
    assert.deepEqual(searchCalls, [['b1', 'old', { limit: 20 }], ['b1', 'new', { limit: 20 }]])
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
    for (const [k, descriptor] of Object.entries(previous)) {
      if (descriptor) Object.defineProperty(globalThis, k, descriptor)
      else delete globalThis[k]
    }
  }
})
