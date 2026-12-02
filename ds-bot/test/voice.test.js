import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { base64Of } from '../src/client/speech.js'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const requireHere = createRequire(import.meta.url)
const { JSDOM } = createRequire(join(process.env.DSH_HARNESS ?? join(PLUGIN, '..', 'deepseek-harness'), 'package.json'))('jsdom')
const realReact = requireHere('react')
let cachedRealReactDom = null
let cachedRealReactDomClient = null
const loadRealReactDom = () => {
  cachedRealReactDom ??= requireHere('react-dom')
  cachedRealReactDomClient ??= requireHere('react-dom/client')
  return { realReactDom: cachedRealReactDom, realReactDomClient: cachedRealReactDomClient }
}

// voice.js imports react; the client tests bundle it and stub react, as the
// other client tests do.
const bundle = await build({
  stdin: { contents: "export { watchReply, watchVoiceReply, transcribeUtterance, prepareVoiceMessage, sendVoiceMessage, VoiceMode } from './src/client/voice.js'; export { Overlays } from './src/client/overlays.js'", resolveDir: PLUGIN },
  bundle: true, format: 'cjs', platform: 'node', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const module = { exports: {} }
const platform = {
  react: {
    createElement: () => null, Fragment: 'fragment', Component: class {},
    useState: initial => [initial, () => {}], useEffect: () => {}, useLayoutEffect: () => {}, useMemo: make => make(), useCallback: fn => fn,
    useRef: current => ({ current }), useId: () => 'id', useSyncExternalStore: (sub, get) => get(),
    createContext: initial => ({ value: initial, Provider: () => null }), useContext: ctx => ctx.value,
  },
  'react-dom': { createPortal: node => node },
  '@deepseek-ai/dsh-client-ui-primitives': { MarkdownText: () => null },
}
// The bundle's sandbox gets the browser APIs the client code uses: the VM
// context carries only the globals put on it.
runInNewContext(bundle.outputFiles[0].text, {
  module, exports: module.exports,
  AbortController, AbortSignal, btoa, atob, performance, setTimeout, clearTimeout, setInterval, clearInterval,
  require: name => platform[name] ?? {},
})
const { watchReply, watchVoiceReply, transcribeUtterance, prepareVoiceMessage, sendVoiceMessage } = module.exports

function makeVoiceHarness({ live = false } = {}) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' })
  const { window } = dom
  const states = new Map()
  const effects = new Map()
  const prevDeps = new Map()
  const cleanups = new Map()
  let activePath = ''
  let hookIdx = 0
  const nextSlot = () => `${activePath}#${hookIdx++}`
  const depsChanged = (prev, next) => {
    if (prev === undefined || next === undefined) return true
    if (prev.length !== next.length) return true
    for (let i = 0; i < prev.length; i += 1) if (!Object.is(prev[i], next[i])) return true
    return false
  }
  const React = {
    Fragment: Symbol('Fragment'),
    Component: class {
      constructor(props) { this.props = props; this.state = {} }
      setState(patch) { Object.assign(this.state, typeof patch === 'function' ? patch(this.state) : patch) }
    },
    createElement(type, props, ...children) {
      return {
        type,
        props: props ?? {},
        children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false && c !== true),
      }
    },
    useState(init) {
      const key = nextSlot()
      if (!states.has(key)) states.set(key, typeof init === 'function' ? init() : init)
      return [states.get(key), (next) => {
        const prev = states.get(key)
        const val = typeof next === 'function' ? next(prev) : next
        if (!Object.is(prev, val)) states.set(key, val)
      }]
    },
    useRef(init) {
      const key = nextSlot()
      if (!states.has(key)) states.set(key, { current: init })
      return states.get(key)
    },
    useMemo(fn, deps) {
      const key = nextSlot()
      const cached = states.get(key)
      if (!cached || depsChanged(cached.deps, deps)) {
        const value = fn()
        states.set(key, { value, deps })
        return value
      }
      return cached.value
    },
    useCallback(fn) { return fn },
    useId: () => 'id',
    useSyncExternalStore: (sub, get) => get(),
    createContext: initial => ({ value: initial, Provider: ({ children }) => children }),
    useContext: ctx => ctx.value,
    useEffect(fn, deps) {
      const key = nextSlot()
      effects.set(key, { fn, deps })
    },
    useLayoutEffect(fn, deps) {
      const key = nextSlot()
      effects.set(key, { fn, deps })
    },
  }
  const expand = (node, path = 'root') => {
    if (!node || typeof node !== 'object') return node
    if (Array.isArray(node)) return node.map((child, idx) => expand(child, `${path}[${idx}]`))
    if (typeof node.type === 'function') {
      if (node.type.prototype?.render) {
        const inst = new node.type({ ...node.props, children: node.children })
        return expand(inst.render(), `${path}/cls`)
      }
      const prevPath = activePath
      const prevIdx = hookIdx
      activePath = path
      hookIdx = 0
      const rendered = node.type({ ...node.props, children: node.children })
      activePath = prevPath
      hookIdx = prevIdx
      return expand(rendered, `${path}/fn`)
    }
    return { ...node, children: node.children.map((c, idx) => expand(c, `${path}.${idx}`)) }
  }
  const flushEffects = () => {
    for (const [key, { fn, deps }] of effects.entries()) {
      if (!depsChanged(prevDeps.get(key), deps)) continue
      prevDeps.set(key, deps)
      const prevCleanup = cleanups.get(key)
      if (typeof prevCleanup === 'function') prevCleanup()
      cleanups.set(key, fn())
    }
  }
  const unmount = () => {
    for (const cleanup of cleanups.values()) {
      if (typeof cleanup === 'function') cleanup()
    }
    cleanups.clear()
    effects.clear()
    prevDeps.clear()
  }

  let liveSessionsCreated = 0
  let liveSessionsClosed = 0
  const fakePeerConnection = live ? class FakeRTCPeerConnection {
    iceGatheringState = 'complete'
    localDescription = { sdp: 'v=0' }
    addTrack() {}
    createDataChannel() { return { readyState: 'open', addEventListener() {}, send() {}, close() {} } }
    async createOffer() { return { type: 'offer', sdp: 'v=0' } }
    async setLocalDescription() {}
    async setRemoteDescription() {}
    close() {}
  } : undefined

  const mod = { exports: {} }
  const sandbox = {
    module: mod, exports: mod.exports,
    AbortController, AbortSignal, btoa, atob, performance, setTimeout, clearTimeout, setInterval, clearInterval,
    requestAnimationFrame: fn => setTimeout(() => fn(Date.now()), 0),
    cancelAnimationFrame: clearTimeout,
    document: window.document,
    window,
    navigator: live ? {
      mediaDevices: {
        getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }),
      },
    } : {},
    RTCPeerConnection: fakePeerConnection,
    require: name => (name === 'react' ? React
      : name === 'react-dom' ? { createPortal: node => node }
        : name === '@deepseek-ai/dsh-client-ui-primitives' ? { MarkdownText: () => null }
          : {}),
  }
  runInNewContext(bundle.outputFiles[0].text, sandbox)

  const render = (element) => {
    effects.clear()
    const tree = expand(element)
    flushEffects()
    return tree
  }
  const findAll = (node, pred, out = []) => {
    if (!node || typeof node !== 'object') return out
    if (Array.isArray(node)) { for (const child of node) findAll(child, pred, out); return out }
    if (pred(node)) out.push(node)
    if (Array.isArray(node.children)) for (const child of node.children) findAll(child, pred, out)
    return out
  }
  const hasClass = (node, cls) => typeof node?.props?.className === 'string' && node.props.className.split(/\s+/).includes(cls)
  const findByClass = (node, cls) => findAll(node, n => hasClass(n, cls))[0] ?? null
  const textOf = (node) => {
    if (node === null || node === undefined) return ''
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(textOf).join('')
    return Array.isArray(node.children) ? node.children.map(textOf).join('') : ''
  }

  return {
    dom, window, React, render, unmount, findAll, findByClass, textOf,
    VoiceMode: mod.exports.VoiceMode,
    Overlays: mod.exports.Overlays,
    getLiveCounts: () => ({ created: liveSessionsCreated, closed: liveSessionsClosed }),
    trackLiveCreate: () => { liveSessionsCreated += 1 },
    trackLiveClose: () => { liveSessionsClosed += 1 },
  }
}

// transcribeUtterance is the utterance lifecycle the pane runs per recording:
// isCurrent() stands in for its turn guard (pause/close/session-switch bump it)
// and ctl for the shared slot pause/close/unmount abort.
const wave = new Uint8Array([1, 2, 3])
const catalog = { maxAudioBytes: 1000, maxDurationSeconds: 30, selection: { providerId: 'p', language: 'auto' } }
const utterance = ({ isCurrent = () => true, transcribe, finish, ...calls }) => transcribeUtterance({
  speech: { transcribe }, catalog,
  capture: { finish: finish ?? (async () => wave) },
  isCurrent,
  ctl: calls.ctl ?? { current: null },
  submit: calls.submit ?? (() => {}),
  resume: calls.resume ?? (() => {}),
  fail: calls.fail ?? (() => {}),
})

test('a finished recording is transcribed once and submitted with its wave', async () => {
  const events = []
  const speech = { transcribe: async (request, signal) => { events.push(['transcribe', signal.aborted]); return { ok: true, value: { text: 'hello' } } } }
  await utterance({ transcribe: speech.transcribe, submit: (text, wave) => events.push(['submit', text, wave]), resume: () => events.push(['resume']), fail: () => events.push(['fail']) })
  assert.deepEqual(events, [['transcribe', false], ['submit', 'hello', wave]])
})

test('prepareVoiceMessage refines the final utterance once before sending', async () => {
  const calls = []
  const actions = {
    voiceRefine: async (sessionId, text) => { calls.push([sessionId, text]); return { text: 'use the other file' } },
  }
  const prepared = await prepareVoiceMessage({ actions, sessionId: 'b1', text: 'use other file' })
  assert.equal(prepared.text, 'use the other file')
  assert.equal(prepared.refineFailed, false)
  assert.deepEqual(calls, [['b1', 'use other file']])
})

test('prepareVoiceMessage keeps the raw transcript when refinement fails', async () => {
  const prepared = await prepareVoiceMessage({
    actions: { voiceRefine: async () => { throw new Error('refine down') } },
    sessionId: 'b1', text: 'wait, use the other file',
  })
  assert.equal(prepared.text, 'wait, use the other file')
  assert.equal(prepared.refineFailed, true)
})

test('a voice-mode utterance stages its wave and sends it as a file with the transcript', async () => {
  const calls = []
  const bytes = Uint8Array.from([82, 73, 70, 70, 1, 2, 3])
  await sendVoiceMessage({
    sessionId: 'b1', text: 'hello', wave: bytes, voiceInterruption: true, voiceInterruptionText: 'wait, hello',
    actions: {
      stageFile: async (name, data, mediaType) => { calls.push(['stage', name, data, mediaType]); return { id: 'staged-voice' } },
      send: async (sessionId, text, options) => { calls.push(['send', sessionId, text, options]) },
    },
  })
  assert.equal(calls[0][0], 'stage')
  assert.match(calls[0][1], /^voice-message-.*\.wav$/)
  assert.equal(calls[0][2], base64Of(bytes))
  assert.equal(calls[0][3], 'audio/wav')
  assert.deepEqual(JSON.parse(JSON.stringify(calls[1])), ['send', 'b1', 'hello', { files: ['staged-voice'], voiceInterruption: true, voiceInterruptionText: 'wait, hello' }])
})

test('a voice-mode utterance keeps the transcript when its audio cannot be staged', async () => {
  const calls = []
  const notices = []
  await sendVoiceMessage({
    sessionId: 'b1', text: 'hello', wave: Uint8Array.from([1]),
    actions: {
      stageFile: async () => { throw new Error('no file uploads') },
      send: async (sessionId, text, options) => { calls.push([sessionId, text, options]) },
      notice: text => notices.push(text),
    },
  })
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [['b1', 'hello', { files: [] }]])
  assert.deepEqual(notices, ['Audio unavailable'])
})

test('a recording with nothing in it goes back to listening without a request', async () => {
  const events = []
  await utterance({ finish: async () => null, transcribe: async () => { events.push(['transcribe']); return { ok: true, value: { text: 'x' } } }, resume: () => events.push(['resume']) })
  assert.deepEqual(events, [['resume']])
})

test('a transcript landing after pause or unmount does not submit', async () => {
  // The pane's turn guard flips while the paid request is out: the answer is
  // dropped, nothing is submitted and the pane does not resume recording.
  let current = true
  const events = []
  await utterance({ isCurrent: () => current, transcribe: async () => { current = false; return { ok: true, value: { text: 'late' } } }, submit: text => events.push(['submit', text]), resume: () => events.push(['resume']) })
  assert.deepEqual(events, [])
})

test('the pending transcription is aborted and its result dropped', async () => {
  // What pause/close does to the shared slot: the request's signal aborts and
  // the late answer never submits.
  const ctl = { current: null }
  const events = []
  const pending = utterance({
    ctl, events,
    transcribe: (request, signal) => new Promise(resolve => signal.addEventListener('abort', () => {
      events.push(['aborted', signal.aborted])
      resolve({ ok: true, value: { text: 'late' } })
    })),
    submit: text => events.push(['submit', text]),
  })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.notEqual(ctl.current, null)
  ctl.current.abort()
  await pending
  assert.deepEqual(events, [['aborted', true]])
  assert.equal(ctl.current, null)
})

test('a session switch during recording drops the transcript without resuming', async () => {
  let current = true
  const events = []
  const pending = utterance({ isCurrent: () => current, finish: async () => { current = false; return wave }, transcribe: async () => { events.push(['transcribe']); return { ok: true, value: { text: 'x' } } }, resume: () => events.push(['resume']) })
  await pending
  assert.deepEqual(events, [])
})

test('a transcription failure while current is a note, not a submission', async () => {
  const events = []
  await utterance({ transcribe: async () => ({ ok: false, error: { message: 'down' } }), submit: text => events.push(['submit', text]), fail: error => events.push(['fail', error.kind]) })
  assert.deepEqual(events, [['fail', 'service']])
})

test('a reply published synchronously during subscribe is spoken once', () => {
  const consumed = []
  // DSH's target publishes on subscribe, before watch() returns the disposer.
  const watch = (listener) => { listener(); return () => {} }
  const off = watchReply(() => 'the answer', watch, text => consumed.push(text))
  assert.deepEqual(consumed, ['the answer'])
  off()
})

test('watchReply waits for the reply, speaks it once, then stops', () => {
  const consumed = []
  const calls = []
  let text
  const listeners = new Set()
  const off = watchReply(
    () => text,
    (listener) => { listeners.add(listener); return () => listeners.delete(listener) },
    (value) => { calls.push('consume'); consumed.push(value) })
  assert.deepEqual(consumed, [])
  text = 'first'
  for (const listener of listeners) listener()
  assert.deepEqual(consumed, ['first'])
  assert.equal(listeners.size, 0)
  // A later publish must not speak the same reply again.
  text = 'again'
  assert.deepEqual(consumed, ['first'])
  assert.equal(calls.length, 1)
  off()
})

test('watchVoiceReply waits for the exact turn before waiting for its closing reply', () => {
  const consumed = []
  const listeners = new Set()
  let turn
  let reply
  const replyReads = []
  const off = watchVoiceReply(
    () => turn,
    (value) => { replyReads.push(value); return reply },
    (listener) => { listeners.add(listener); return () => listeners.delete(listener) },
    text => consumed.push(text),
  )
  assert.deepEqual(consumed, [])
  turn = 4
  for (const listener of listeners) listener()
  assert.deepEqual(replyReads, [4])
  assert.deepEqual(consumed, [])
  reply = 'the queued reply'
  for (const listener of listeners) listener()
  assert.deepEqual(consumed, ['the queued reply'])
  assert.equal(listeners.size, 0)
  reply = 'a later reply'
  assert.deepEqual(consumed, ['the queued reply'])
  off()
})

test('watchVoiceReply consumes an already materialized exact reply once', () => {
  const consumed = []
  const listeners = new Set()
  const off = watchVoiceReply(() => 2, () => 'the steered reply', listener => {
    listeners.add(listener)
    listener()
    return () => listeners.delete(listener)
  }, text => consumed.push(text))
  assert.deepEqual(consumed, ['the steered reply'])
  assert.equal(listeners.size, 0)
  off()
  assert.deepEqual(consumed, ['the steered reply'])
})

test('VoiceMode defaults to compact bottom bar, coordinates body dataset, and honors panelShown', () => {
  const h = makeVoiceHarness()
  let closed = 0
  const props = {
    sessionId: 'b1',
    paneLeft: 280,
    panelShown: false,
    roster: { byId: { b1: { id: 'b1', name: 'Chief' } }, roomsById: {}, prefs: {} },
    actions: {
      speech: () => null,
      voiceSetup: () => null,
      closeVoice: () => { closed += 1 },
      send: async () => {},
      closingReply: () => undefined,
      watchTurns: () => () => {},
    },
    useSessions: selector => selector({ byId: {} }),
    useSessionStatus: selector => selector(new Map()),
  }
  const tree = h.render(h.React.createElement(h.VoiceMode, props))
  const wrap = h.findByClass(tree, 'bt-voice-compact-wrap')
  assert.ok(wrap, 'compact wrapper renders by default')
  assert.equal(h.findByClass(tree, 'bt-voice-pane'), null)
  assert.equal(h.findByClass(tree, 'bt-pane'), null)
  assert.equal(wrap.props.style.left, 280)
  assert.equal(wrap.props.style.right, 0)
  const bar = h.findByClass(tree, 'bt-voice-compact')
  assert.ok(bar)
  assert.equal(bar.props.role, 'region')
  assert.ok(h.findByClass(tree, 'bt-voice-compact-orb'))
  assert.equal(h.textOf(h.findByClass(tree, 'bt-voice-compact-name')), 'Chief')
  assert.ok(h.findByClass(tree, 'bt-voice-expand'))
  assert.ok(h.findByClass(tree, 'bt-voice-end'))
  assert.equal(h.dom.window.document.body.dataset.btVoice, 'compact')

  const withPanel = h.render(h.React.createElement(h.VoiceMode, { ...props, panelShown: true }))
  assert.equal(h.findByClass(withPanel, 'bt-voice-compact-wrap').props.style.right, 'var(--bt-panel-w, 320px)')

  h.unmount()
  assert.equal(h.dom.window.document.body.dataset.btVoice, undefined)
  assert.equal(closed, 0)
})

test('VoiceMode expand/collapse toggles full-screen stage without interrupting active live session, and Esc closes only when expanded', async () => {
  const h = makeVoiceHarness({ live: true })
  let closed = 0
  const props = {
    sessionId: 'b1',
    paneLeft: 88,
    panelShown: true,
    roster: { byId: { b1: { id: 'b1', name: 'Chief' } }, roomsById: {}, prefs: {} },
    actions: {
      speech: () => null,
      voiceStatus: async () => ({ available: true, model: 'gpt-live-1.1', defaultVoice: 'alloy' }),
      voiceSessionCreate: async () => {
        h.trackLiveCreate()
        return { liveSessionId: 'ls-1', answerSdp: 'v=0', model: 'gpt-live-1.1' }
      },
      voiceSessionClose: async () => { h.trackLiveClose() },
      voiceSetup: () => null,
      closeVoice: () => { closed += 1 },
      send: async () => {},
      closingReply: () => undefined,
      watchTurns: () => () => {},
    },
    useSessions: selector => selector({ byId: {} }),
    useSessionStatus: selector => selector(new Map()),
  }

  let tree = h.render(h.React.createElement(h.VoiceMode, props))
  await new Promise(resolve => setTimeout(resolve, 15))
  // Re-render once voiceStatus resolves engine='live' so the live-session effect runs.
  tree = h.render(h.React.createElement(h.VoiceMode, props))
  await new Promise(resolve => setTimeout(resolve, 25))
  tree = h.render(h.React.createElement(h.VoiceMode, props))
  assert.equal(h.getLiveCounts().created, 1)
  assert.equal(h.getLiveCounts().closed, 0)
  assert.equal(h.textOf(h.findByClass(tree, 'bt-voice-compact-meta')), 'GPT-Live 1.1 · Local')
  assert.equal(h.dom.window.document.body.dataset.btVoice, 'compact')

  // Escape in compact mode must NOT close voice mode.
  h.window.dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'Escape' }))
  assert.equal(closed, 0)
  assert.equal(h.dom.window.document.body.dataset.btVoice, 'compact')

  // Expand to full-screen stage without dropping the session.
  h.findByClass(tree, 'bt-voice-expand').props.onClick()
  tree = h.render(h.React.createElement(h.VoiceMode, props))
  assert.ok(h.findByClass(tree, 'bt-voice-pane'))
  assert.ok(h.findByClass(tree, 'bt-pane'))
  assert.equal(h.findByClass(tree, 'bt-voice-compact-wrap'), null)
  assert.equal(h.dom.window.document.body.dataset.btVoice, undefined)
  assert.equal(h.getLiveCounts().created, 1)
  assert.equal(h.getLiveCounts().closed, 0)

  // Collapse back to compact bar without dropping the session.
  h.findByClass(tree, 'bt-voice-collapse').props.onClick()
  tree = h.render(h.React.createElement(h.VoiceMode, props))
  assert.ok(h.findByClass(tree, 'bt-voice-compact-wrap'))
  assert.equal(h.dom.window.document.body.dataset.btVoice, 'compact')
  assert.equal(h.getLiveCounts().created, 1)
  assert.equal(h.getLiveCounts().closed, 0)

  // Re-expand and press Escape: closes voice mode in expanded mode.
  h.findByClass(tree, 'bt-voice-expand').props.onClick()
  tree = h.render(h.React.createElement(h.VoiceMode, props))
  h.window.dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'Escape' }))
  assert.equal(closed, 1)
  assert.equal(h.dom.window.document.body.dataset.btVoice, undefined)
  h.unmount()
})

test('VoiceMode shows setup button and prioritizes note in compact bar', async () => {
  const h = makeVoiceHarness()
  const props = {
    sessionId: 'b1',
    paneLeft: 0,
    roster: { byId: { b1: { id: 'b1', name: 'Chief' } }, roomsById: {}, prefs: {} },
    actions: {
      speech: () => ({ catalog: async () => ({ ok: true, value: { providers: [], selection: { providerId: 'whisper' } } }) }),
      voiceSetup: () => ({ prepare: async () => true }),
      closeVoice: () => {},
      send: async () => {},
      closingReply: () => undefined,
      watchTurns: () => () => {},
    },
    useSessions: selector => selector({ byId: {} }),
    useSessionStatus: selector => selector(new Map()),
  }
  let tree = h.render(h.React.createElement(h.VoiceMode, props))
  await new Promise(resolve => setTimeout(resolve, 25))
  tree = h.render(h.React.createElement(h.VoiceMode, props))
  const setupBtn = h.findByClass(tree, 'bt-voice-compact-setup')
  assert.ok(setupBtn, 'inline setup button renders in compact bar when setup is needed')
  assert.equal(h.textOf(setupBtn), 'Set up voice input')
  h.unmount()
})

test('Overlays keeps VoiceMode mounted and passes panelShown from layout', async () => {
  const h = makeVoiceHarness({ live: true })
  const renderOverlays = ({ viewport, ui }) => h.render(h.React.createElement(h.Overlays, {
    useRoster: sel => sel({ byId: { b1: { id: 'b1', name: 'Chief' } }, roomsById: {}, exchangeTurns: {}, questions: {}, prefs: {}, models: [], capabilities: [], packs: [] }),
    useUi: sel => sel(ui),
    useSessions: sel => sel({ byId: {}, projectionsBySession: {} }),
    useSessionStatus: sel => sel(new Map()),
    useActivity: sel => sel(new Map()),
    useWork: sel => sel({}),
    useComputer: sel => sel({}),
    useRegistry: sel => sel({}),
    useBrowserPages: sel => sel(new Map()),
    useBrowserTabs: sel => sel(new Map()),
    useBrowserHolds: sel => sel(new Map()),
    useUpdate: sel => sel({}),
    useFrame: sel => sel({ viewport, sidebarWidth: 280, collapsedWidth: 0 }),
    useSidebarPref: sel => sel('open'),
    useSettingsShellHeld: sel => sel(false),
    actions: {
      speech: () => null,
      voiceStatus: async () => ({ available: true, model: 'gpt-live-1.1', defaultVoice: 'alloy' }),
      voiceSessionCreate: async () => {
        h.trackLiveCreate()
        return { liveSessionId: 'ls-ov-1', answerSdp: 'v=0', model: 'gpt-live-1.1' }
      },
      voiceSessionClose: async () => { h.trackLiveClose() },
      voiceSetup: () => null,
      closeVoice: () => {},
      send: async () => {},
      closingReply: () => undefined,
      watchTurns: () => () => {},
    },
  }))

  // Wide viewport with details panel open -> panelShown: true -> right uses --bt-panel-w
  let openPanelTree = renderOverlays({ viewport: 1400, ui: { voice: 'b1', details: 'b1', view: 'details' } })
  await new Promise(resolve => setTimeout(resolve, 15))
  openPanelTree = renderOverlays({ viewport: 1400, ui: { voice: 'b1', details: 'b1', view: 'details' } })
  await new Promise(resolve => setTimeout(resolve, 25))
  openPanelTree = renderOverlays({ viewport: 1400, ui: { voice: 'b1', details: 'b1', view: 'details' } })
  assert.equal(h.findByClass(openPanelTree, 'bt-voice-compact-wrap').props.style.right, 'var(--bt-panel-w, 320px)')
  assert.equal(h.getLiveCounts().created, 1)
  assert.equal(h.getLiveCounts().closed, 0)

  // Wide viewport with no panel open -> panelShown: false -> right: 0, live session remains connected
  const noPanelTree = renderOverlays({ viewport: 1400, ui: { voice: 'b1', details: null } })
  assert.equal(h.findByClass(noPanelTree, 'bt-voice-compact-wrap').props.style.right, 0)
  assert.equal(h.getLiveCounts().created, 1)
  assert.equal(h.getLiveCounts().closed, 0)
  h.unmount()
})

test('Overlays scopes composer hiding to the voice session conversation and reserves overlay panel clearance', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
  const { window } = dom
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    MutationObserver: globalThis.MutationObserver,
    ResizeObserver: globalThis.ResizeObserver,
    HTMLElement: globalThis.HTMLElement,
    Node: globalThis.Node,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  }
  Object.assign(globalThis, {
    window,
    document: window.document,
    MutationObserver: window.MutationObserver,
    ResizeObserver: class { observe() {} disconnect() {} },
    HTMLElement: window.HTMLElement,
    Node: window.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  let root = null
  try {
    const composerRoot = window.document.createElement('div')
    composerRoot.className = 'x_root'
    composerRoot.innerHTML = '<div data-composer-card="true"></div>'
    composerRoot.getBoundingClientRect = () => ({ height: 84 })
    window.document.body.appendChild(composerRoot)

    const { realReactDom, realReactDomClient } = loadRealReactDom()
    const mod = { exports: {} }
    runInNewContext(bundle.outputFiles[0].text, {
      module: mod, exports: mod.exports,
      AbortController, AbortSignal, btoa, atob, performance, setTimeout, clearTimeout, setInterval, clearInterval,
      requestAnimationFrame: fn => setTimeout(() => fn(Date.now()), 0),
      cancelAnimationFrame: clearTimeout,
      document: window.document,
      window,
      navigator: {},
      MutationObserver: window.MutationObserver,
      ResizeObserver: class { observe() {} disconnect() {} },
      require: name => (name === 'react' ? realReact
        : name === 'react-dom' ? realReactDom
          : name === '@deepseek-ai/dsh-client-ui-primitives' ? { MarkdownText: () => null }
            : {}),
    })

    const container = window.document.getElementById('root')
    root = realReactDomClient.createRoot(container)
    const flush = () => realReact.act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
    const renderWithMain = async (mainId, { viewport = 1400, ui = { voice: 'b1', details: null } } = {}) => {
      await realReact.act(async () => {
        root.render(realReact.createElement(mod.exports.Overlays, {
          useRoster: sel => sel({
            byId: {
              b1: { id: 'b1', name: 'Chief', sessionId: 'b1-p2', parts: ['b1', 'b1-p2'] },
              'b1-p2': { id: 'b1', name: 'Chief', sessionId: 'b1-p2', parts: ['b1', 'b1-p2'] },
              b2: { id: 'b2', name: 'Writer', sessionId: 'b2', parts: ['b2'] },
            },
            roomsById: {}, exchangeTurns: {}, questions: {}, prefs: {}, models: [], capabilities: [], packs: [],
            sideChats: { b1: [{ id: 's1', title: 'Side', messages: [] }] },
          }),
          useUi: sel => sel(ui),
          useSessions: sel => sel({
            byId: { [mainId]: { id: mainId, retainedBy: { mainView: 1 } } },
            projectionsBySession: {},
          }),
          useSessionStatus: sel => sel(new Map()),
          useActivity: sel => sel(new Map()),
          useWork: sel => sel({}),
          useComputer: sel => sel({}),
          useRegistry: sel => sel({}),
          useBrowserPages: sel => sel(new Map()),
          useBrowserTabs: sel => sel(new Map()),
          useBrowserHolds: sel => sel(new Map()),
          useUpdate: sel => sel({}),
          useFrame: sel => sel({ viewport, sidebarWidth: 280, collapsedWidth: 0 }),
          useSidebarPref: sel => sel('open'),
          useSettingsShellHeld: sel => sel(false),
          actions: {
            speech: () => null,
            voiceSetup: () => null,
            closeVoice: () => {},
            setPanelView: () => {},
            send: async () => {},
            closingReply: () => undefined,
            watchTurns: () => () => {},
          },
        }))
      })
      await flush()
    }

    // Own conversation (including latest part) sets data-bt-voice="compact" and data-bt-voice-bar="compact".
    await renderWithMain('b1-p2')
    assert.equal(window.document.body.dataset.btVoice, 'compact')
    assert.equal(window.document.body.dataset.btVoiceBar, 'compact')
    assert.equal(window.document.body.dataset.btVoiceAway, undefined)
    const ownWrap = window.document.body.querySelector('.bt-voice-compact-wrap')
    assert.equal(ownWrap.hasAttribute('data-away'), false)

    // Switching to Bot B clears data-bt-voice, sets data-bt-voice-away="compact" and --bt-voice-away-h, and lifts compact bar above composer.
    await renderWithMain('b2')
    assert.equal(window.document.body.dataset.btVoice, undefined)
    assert.equal(window.document.body.dataset.btVoiceBar, 'compact')
    assert.equal(window.document.body.dataset.btVoiceAway, 'compact')
    assert.equal(window.document.body.style.getPropertyValue('--bt-voice-away-h'), '72px')
    const awayWrap = window.document.body.querySelector('.bt-voice-compact-wrap')
    assert.equal(awayWrap.hasAttribute('data-away'), true)
    assert.equal(awayWrap.style.bottom, '84px')

    // Narrow viewport with yielded side-chat overlay panel sets left: 0px, right: 0px, clears bottom and away state, and keeps data-bt-voice-bar="compact".
    await renderWithMain('b1-p2', { viewport: 520, ui: { voice: 'b1', details: 'b1', view: 'side', side: 's1', panelYield: true } })
    const overlayWrap = window.document.body.querySelector('.bt-voice-compact-wrap')
    assert.equal(overlayWrap.style.left, '0px')
    assert.equal(overlayWrap.style.right, '0px')
    assert.equal(overlayWrap.style.bottom, '')
    assert.equal(window.document.body.dataset.btVoiceBar, 'compact')
    assert.equal(window.document.body.dataset.btVoiceAway, undefined)

    await renderWithMain('b2', { viewport: 520, ui: { voice: 'b1', details: 'b1', view: 'side', side: 's1', panelYield: true } })
    assert.equal(window.document.body.dataset.btVoiceAway, undefined)
    assert.equal(window.document.body.style.getPropertyValue('--bt-voice-away-h'), '')

    await realReact.act(async () => { root.unmount(); root = null })
    assert.equal(window.document.body.dataset.btVoice, undefined)
    assert.equal(window.document.body.dataset.btVoiceBar, undefined)
    assert.equal(window.document.body.dataset.btVoiceAway, undefined)
    assert.equal(window.document.body.style.getPropertyValue('--bt-voice-clearance'), '')
    assert.equal(window.document.body.style.getPropertyValue('--bt-voice-away-h'), '')
  } finally {
    if (root) await realReact.act(async () => { root.unmount() })
    Object.assign(globalThis, prev)
  }
})

test('VoiceMode tracks panel resize width over stale --bt-panel-w and preserves focus on Expand/Minimize in React DOM', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
  const { window } = dom
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    MutationObserver: globalThis.MutationObserver,
    ResizeObserver: globalThis.ResizeObserver,
    HTMLElement: globalThis.HTMLElement,
    Node: globalThis.Node,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  }
  const resizeCallbacks = new Set()
  class FakeResizeObserver {
    constructor(cb) { this.cb = cb }
    observe() { resizeCallbacks.add(this.cb) }
    disconnect() { resizeCallbacks.delete(this.cb) }
  }
  Object.assign(globalThis, {
    window,
    document: window.document,
    MutationObserver: window.MutationObserver,
    ResizeObserver: FakeResizeObserver,
    HTMLElement: window.HTMLElement,
    Node: window.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  let root = null
  try {
    const panel = window.document.createElement('aside')
    panel.className = 'bt-panel'
    panel.style.setProperty('--bt-panel-w', '320px')
    let panelRectWidth = 320
    panel.getBoundingClientRect = () => ({ width: panelRectWidth })
    window.document.body.appendChild(panel)

    const { realReactDom, realReactDomClient } = loadRealReactDom()
    const mod = { exports: {} }
    runInNewContext(bundle.outputFiles[0].text, {
      module: mod, exports: mod.exports,
      AbortController, AbortSignal, btoa, atob, performance, setTimeout, clearTimeout, setInterval, clearInterval,
      requestAnimationFrame: fn => setTimeout(() => fn(Date.now()), 0),
      cancelAnimationFrame: clearTimeout,
      document: window.document,
      window,
      navigator: {},
      MutationObserver: window.MutationObserver,
      ResizeObserver: FakeResizeObserver,
      require: name => (name === 'react' ? realReact
        : name === 'react-dom' ? realReactDom
          : name === '@deepseek-ai/dsh-client-ui-primitives' ? { MarkdownText: () => null }
            : {}),
    })

    const container = window.document.getElementById('root')
    root = realReactDomClient.createRoot(container)
    const flush = () => realReact.act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
    await realReact.act(async () => {
      root.render(realReact.createElement(mod.exports.VoiceMode, {
        sessionId: 'b1',
        paneLeft: 88,
        panelShown: true,
        roster: { byId: { b1: { id: 'b1', name: 'Chief' } }, roomsById: {}, prefs: {} },
        actions: {
          speech: () => null,
          voiceSetup: () => null,
          closeVoice: () => {},
          send: async () => {},
          closingReply: () => undefined,
          watchTurns: () => () => {},
        },
        useSessions: sel => sel({ byId: {} }),
        useSessionStatus: sel => sel(new Map()),
      }))
    })
    await flush()

    const wrap = container.querySelector('.bt-voice-compact-wrap')
    assert.equal(wrap.style.getPropertyValue('--bt-panel-w'), '320px')

    // Simulate panel drag resize: style.width updates while inline --bt-panel-w stays stale at 320px.
    panel.setAttribute('data-dragging', '')
    panel.style.width = '480px'
    panelRectWidth = 480
    await realReact.act(async () => {
      for (const cb of resizeCallbacks) cb()
    })
    await flush()
    assert.equal(wrap.style.getPropertyValue('--bt-panel-w'), '480px')
    assert.equal(wrap.hasAttribute('data-dragging'), true)

    // Focus Expand button, click it, and verify focus moves to Minimize button (not document.body).
    const expandBtn = container.querySelector('.bt-voice-expand')
    expandBtn.focus()
    assert.equal(window.document.activeElement, expandBtn)
    await realReact.act(async () => { expandBtn.click() })
    await flush()
    const collapseBtn = container.querySelector('.bt-voice-collapse')
    assert.ok(collapseBtn)
    assert.equal(window.document.activeElement, collapseBtn)

    // Click Minimize button and verify focus moves back to Expand button.
    await realReact.act(async () => { collapseBtn.click() })
    await flush()
    const nextExpandBtn = container.querySelector('.bt-voice-expand')
    assert.ok(nextExpandBtn)
    assert.equal(window.document.activeElement, nextExpandBtn)

    await realReact.act(async () => { root.unmount(); root = null })
  } finally {
    if (root) await realReact.act(async () => { root.unmount() })
    Object.assign(globalThis, prev)
  }
})

test('VoiceMode reattaches ResizeObserver when the destination composer element is replaced', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
  const { window } = dom
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    MutationObserver: globalThis.MutationObserver,
    ResizeObserver: globalThis.ResizeObserver,
    HTMLElement: globalThis.HTMLElement,
    Node: globalThis.Node,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  }
  const observedByTarget = new Map()
  class FakeResizeObserver {
    constructor(cb) { this.cb = cb; this.targets = new Set() }
    observe(target) {
      this.targets.add(target)
      let set = observedByTarget.get(target)
      if (!set) { set = new Set(); observedByTarget.set(target, set) }
      set.add(this.cb)
    }
    disconnect() {
      for (const target of this.targets) observedByTarget.get(target)?.delete(this.cb)
      this.targets.clear()
    }
  }
  Object.assign(globalThis, {
    window,
    document: window.document,
    MutationObserver: window.MutationObserver,
    ResizeObserver: FakeResizeObserver,
    HTMLElement: window.HTMLElement,
    Node: window.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  let root = null
  try {
    const makeComposer = (height) => {
      let currentHeight = height
      const seat = window.document.createElement('div')
      seat.className = 'x_root'
      seat.innerHTML = '<div data-composer-card="true"></div>'
      seat.getBoundingClientRect = () => ({ height: currentHeight })
      return { seat, setHeight: (next) => { currentHeight = next } }
    }
    const first = makeComposer(84)
    window.document.body.appendChild(first.seat)

    const { realReactDom, realReactDomClient } = loadRealReactDom()
    const mod = { exports: {} }
    runInNewContext(bundle.outputFiles[0].text, {
      module: mod, exports: mod.exports,
      AbortController, AbortSignal, btoa, atob, performance, setTimeout, clearTimeout, setInterval, clearInterval,
      requestAnimationFrame: fn => setTimeout(() => fn(Date.now()), 0),
      cancelAnimationFrame: clearTimeout,
      document: window.document,
      window,
      navigator: {},
      MutationObserver: window.MutationObserver,
      ResizeObserver: FakeResizeObserver,
      require: name => (name === 'react' ? realReact
        : name === 'react-dom' ? realReactDom
          : name === '@deepseek-ai/dsh-client-ui-primitives' ? { MarkdownText: () => null }
            : {}),
    })

    const container = window.document.getElementById('root')
    root = realReactDomClient.createRoot(container)
    const flush = () => realReact.act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
    await realReact.act(async () => {
      root.render(realReact.createElement(mod.exports.VoiceMode, {
        sessionId: 'b1',
        paneLeft: 88,
        panelShown: false,
        onOwnConversation: false,
        roster: { byId: { b1: { id: 'b1', name: 'Chief' } }, roomsById: {}, prefs: {} },
        actions: {
          speech: () => null,
          voiceSetup: () => null,
          closeVoice: () => {},
          send: async () => {},
          closingReply: () => undefined,
          watchTurns: () => () => {},
        },
        useSessions: sel => sel({ byId: {} }),
        useSessionStatus: sel => sel(new Map()),
      }))
    })
    await flush()

    const wrap = container.querySelector('.bt-voice-compact-wrap')
    assert.equal(wrap.style.bottom, '84px')
    assert.equal(observedByTarget.get(first.seat)?.size, 1)

    // Replace the composer element (simulating navigation to another chat with a different composer height).
    const second = makeComposer(96)
    await realReact.act(async () => { first.seat.replaceWith(second.seat) })
    await flush()
    assert.equal(wrap.style.bottom, '96px')
    assert.equal(observedByTarget.get(first.seat)?.size ?? 0, 0)
    assert.equal(observedByTarget.get(second.seat)?.size, 1)

    // Grow the replacement composer and fire its ResizeObserver callbacks.
    second.setHeight(180)
    await realReact.act(async () => {
      for (const cb of observedByTarget.get(second.seat)) cb()
    })
    await flush()
    assert.equal(wrap.style.bottom, '180px')

    // When the compact bar wraps onto two rows on narrow widths, its ResizeObserver updates clearance metrics.
    const bar = container.querySelector('.bt-voice-compact')
    bar.getBoundingClientRect = () => ({ height: 104 })
    await realReact.act(async () => {
      for (const cb of observedByTarget.get(bar)) cb()
    })
    await flush()
    assert.equal(window.document.body.style.getPropertyValue('--bt-voice-clearance'), '136px')
    assert.equal(window.document.body.style.getPropertyValue('--bt-voice-away-h'), '120px')

    await realReact.act(async () => { root.unmount(); root = null })
  } finally {
    if (root) await realReact.act(async () => { root.unmount() })
    Object.assign(globalThis, prev)
  }
})

test('VoiceMode measures the whole composer seat so queued controls above the input stay clear', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
  const { window } = dom
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    MutationObserver: globalThis.MutationObserver,
    ResizeObserver: globalThis.ResizeObserver,
    HTMLElement: globalThis.HTMLElement,
    Node: globalThis.Node,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  }
  const observedByTarget = new Map()
  class FakeResizeObserver {
    constructor(cb) { this.cb = cb; this.targets = new Set() }
    observe(target) {
      this.targets.add(target)
      let set = observedByTarget.get(target)
      if (!set) { set = new Set(); observedByTarget.set(target, set) }
      set.add(this.cb)
    }
    disconnect() {
      for (const target of this.targets) observedByTarget.get(target)?.delete(this.cb)
      this.targets.clear()
    }
  }
  Object.assign(globalThis, {
    window,
    document: window.document,
    MutationObserver: window.MutationObserver,
    ResizeObserver: FakeResizeObserver,
    HTMLElement: window.HTMLElement,
    Node: window.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  let root = null
  try {
    // Real harness markup: the seat wraps the composer stack, the input's own root only wraps the card.
    let seatHeight = 112
    const seat = window.document.createElement('div')
    seat.setAttribute('data-composer-seat', '')
    const stack = window.document.createElement('div')
    stack.className = 'stack_abc'
    const inputRoot = window.document.createElement('div')
    inputRoot.className = 'input_root'
    const card = window.document.createElement('div')
    card.setAttribute('data-composer-card', '')
    inputRoot.appendChild(card)
    stack.appendChild(inputRoot)
    seat.appendChild(stack)
    seat.getBoundingClientRect = () => ({ height: seatHeight })
    inputRoot.getBoundingClientRect = () => ({ height: 56 })
    window.document.body.appendChild(seat)

    const { realReactDom, realReactDomClient } = loadRealReactDom()
    const mod = { exports: {} }
    runInNewContext(bundle.outputFiles[0].text, {
      module: mod, exports: mod.exports,
      AbortController, AbortSignal, btoa, atob, performance, setTimeout, clearTimeout, setInterval, clearInterval,
      requestAnimationFrame: fn => setTimeout(() => fn(Date.now()), 0),
      cancelAnimationFrame: clearTimeout,
      document: window.document,
      window,
      navigator: {},
      MutationObserver: window.MutationObserver,
      ResizeObserver: FakeResizeObserver,
      require: name => (name === 'react' ? realReact
        : name === 'react-dom' ? realReactDom
          : name === '@deepseek-ai/dsh-client-ui-primitives' ? { MarkdownText: () => null }
            : {}),
    })

    const container = window.document.getElementById('root')
    root = realReactDomClient.createRoot(container)
    const flush = () => realReact.act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
    await realReact.act(async () => {
      root.render(realReact.createElement(mod.exports.VoiceMode, {
        sessionId: 'b1',
        paneLeft: 88,
        panelShown: false,
        onOwnConversation: false,
        roster: { byId: { b1: { id: 'b1', name: 'Chief' } }, roomsById: {}, prefs: {} },
        actions: {
          speech: () => null,
          voiceSetup: () => null,
          closeVoice: () => {},
          send: async () => {},
          closingReply: () => undefined,
          watchTurns: () => () => {},
        },
        useSessions: sel => sel({ byId: {} }),
        useSessionStatus: sel => sel(new Map()),
      }))
    })
    await flush()

    // The bar clears the full seat, not the 56px input root nested inside it.
    const wrap = container.querySelector('.bt-voice-compact-wrap')
    assert.equal(wrap.style.bottom, '112px')
    assert.equal(observedByTarget.get(seat)?.size, 1)
    assert.equal(observedByTarget.get(inputRoot), undefined)

    // A queued message appears above the input: the seat grows and the bar follows it.
    seatHeight = 168
    await realReact.act(async () => {
      for (const cb of observedByTarget.get(seat)) cb()
    })
    await flush()
    assert.equal(wrap.style.bottom, '168px')

    // The input still reports 56px; the bar keeps the seat clearance rather than dropping to the input.
    await realReact.act(async () => {
      for (const cb of observedByTarget.get(seat) ?? []) cb()
    })
    await flush()
    assert.equal(wrap.style.bottom, '168px')

    await realReact.act(async () => { root.unmount(); root = null })
  } finally {
    if (root) await realReact.act(async () => { root.unmount() })
    Object.assign(globalThis, prev)
  }
})
