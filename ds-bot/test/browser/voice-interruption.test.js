import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { createRuntime } from '../../index.js'
import { fakeAttachments, fakeContext } from '../fake-ctx.js'

const PLUGIN = fileURLToPath(new URL('../..', import.meta.url))

const primitives = `import React from 'react';
export const MarkdownText = ({text}) => React.createElement('div', null, text);
export const FishLogo = () => null, writeClipboard = () => {}, IconAgentPresetOutlineMedium = () => null,
IconArchiveOutlineMedium = () => null, IconPersonalizationOutlineMedium = () => null, IconSettingsOutlineMedium = () => null,
IconUserOutlineMedium = () => null, IconDownloadOutlineRegular = () => null, IconLoadingOutlineRegular = () => null,
RiskConfirmation = () => null, Button = () => null, ConnectionIndicator = () => null, Modal = () => null, Tooltip = () => null,
FileTypeIcon = () => null, JsonBlock = () => null, fileExtension = () => '', fileSizeText = () => '', projectUserText = () => '';
`

let bundlePromise
const voiceBundle = () => (bundlePromise ??= build({
  stdin: {
    resolveDir: PLUGIN,
    contents: `import React from 'react'
      import { createRoot } from 'react-dom/client'
      import { VoiceMode } from './src/client/voice.js'
      import { teamActions } from './src/client/team-actions.js'

      class FakeRecognition {
        constructor() {
          this.lang = ''
          this.interimResults = false
          this.continuous = false
          window.fakeRecognition.instances.push(this)
        }
        start() { window.fakeRecognition.started = this }
        stop() { this.onend?.() }
        abort() { this.onend?.() }
      }
      window.SpeechRecognition = FakeRecognition
      window.webkitSpeechRecognition = FakeRecognition
      window.fakeRecognition = {
        instances: [],
        started: null,
        say(text) {
          const recognition = this.started ?? this.instances.at(-1)
          const result = Object.assign([{ transcript: text }], { isFinal: true })
          recognition?.onresult?.({ resultIndex: 0, results: [result] })
        },
      }

      const call = (endpoint, payload) => fetch('/api/bot', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ endpoint, payload }),
      }).then(async (response) => {
        const json = await response.json()
        if (!json.ok) throw new Error(json.error?.message ?? 'request failed')
        return json.value
      })
      const rosterState = { byId: { chief: { id: 'chief', name: 'Chief' } }, roomsById: {}, prefs: {} }
      const roster = { getSnapshot: () => rosterState, subscribe: () => () => {}, set: () => {} }
      const ui = { set: () => {}, getSnapshot: () => ({}), subscribe: () => () => {} }
      const base = teamActions({
        call,
        after: promise => promise.then(value => value),
        partFor: id => id,
        roster,
        ui,
        live: {}, cards: {}, heldCards: {}, turnClock: {}, panelFolded: () => false,
      })
      const voiceTurnListeners = new Map()
      window.watchesVoiceTurns = sessionId => (voiceTurnListeners.get(sessionId)?.size ?? 0) > 0
      window.publishVoiceTurns = sessionId => {
        for (const listener of voiceTurnListeners.get(sessionId) ?? []) listener()
      }
      const actions = {
        ...base,
        voiceStatus: async () => window.fakeLive?.enabled === true
          ? {
              available: true,
              provider: 'openai',
              model: 'gpt-live-fake',
              models: ['gpt-live-fake'],
              defaultVoice: 'stella',
              voices: ['stella'],
              standby: { enabled: true, wakePolicy: 'speech', idleTimeoutS: 300, vadThreshold: 0.5 },
            }
          : { available: false },
        voiceSessionCreate: async payload => ({
          liveSessionId: 'fake-live-1',
          sdp: 'fake-sdp',
          model: payload?.model ?? 'gpt-live-fake',
          voice: payload?.voice ?? 'stella',
          standby: { enabled: true, wakePolicy: 'speech', idleTimeoutS: 300, vadThreshold: 0.5 },
        }),
        voiceSessionClose: async () => ({ closed: true }),
        voiceRefine: async (sessionId, text) => ({ text }),
        speech: () => null,
        voiceSetup: () => null,
        closeVoice: () => { window.voiceClosed = true },
        closingReply: (sessionId, turn) => window.voiceReplies?.[sessionId]?.[turn],
        turnForRequest: (sessionId, requestId) => window.voiceReplyTurns?.[sessionId]?.[requestId],
        watchTurns: (sessionId, listener) => {
          const listeners = voiceTurnListeners.get(sessionId) ?? new Set()
          voiceTurnListeners.set(sessionId, listeners)
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
      }
      window.renderVoice = (sessionId) => {
        rosterState.byId = { [sessionId]: { id: sessionId, name: 'Chief' } }
        window.voiceRoot?.unmount?.()
        window.voiceRoot = createRoot(document.getElementById('root'))
        window.voiceRoot.render(React.createElement(VoiceMode, {
          sessionId,
          roster: rosterState,
          actions,
          useSessions: selector => selector({ byId: {}, projectionsBySession: {} }),
          useSessionStatus: selector => selector(new Map([[sessionId, { running: true }]])),
        }))
      }`,
  },
  bundle: true,
  format: 'iife',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  plugins: [{ name: 'test-primitives', setup(build) {
    build.onResolve({ filter: /^@deepseek-ai\/dsh-client-ui-primitives$/ }, () => ({ path: 'mock', namespace: 'test-primitives' }))
    build.onLoad({ filter: /.*/, namespace: 'test-primitives' }, () => ({ contents: primitives, loader: 'js', resolveDir: PLUGIN }))
  } }],
}).then(result => result.outputFiles[0].text))

function startHost(t, config = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-voice-browser-'))
  const ctx = fakeContext({ services: { attachments: fakeAttachments() } })
  const sent = []
  let sessions = 0
  const workspaces = new Map()
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listModels: async () => [{ id: 'deepseek-v4-flash' }],
      resolveModelInfo: async () => ({}),
    },
    workspaceRegistry: {
      get: id => workspaces.get(id),
      resolveByPath: async () => undefined,
      create: async (path) => {
        const workspace = { id: `w${workspaces.size + 1}`, path }
        workspaces.set(workspace.id, workspace)
        return workspace
      },
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: `s${++sessions}` }),
      resolveAgent: async sessionId => ({ agent: { session: { id: sessionId, seq: 1 }, followup: () => {} } }),
      selectModel: async () => {},
      prompt: async request => sent.push(request),
      page: async () => ({ records: [], hasMore: false }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const routes = {}
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    routes[options.path] = options
    return register(options)
  }
  const rt = createRuntime(ctx, { home, ...config })
  const call = async (endpoint, payload) => {
    const response = await routes['/api/bot'].fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint, payload }),
    }))
    return response.json()
  }
  const sockets = new Set()
  const server = createServer(async (request, response) => {
    if (request.url === '/') {
      response.writeHead(200, { 'content-type': 'text/html' })
      response.end('<!doctype html><html><body><div id="root"></div><script src="/bundle.js"></script></body></html>')
      return
    }
    if (request.url === '/bundle.js') {
      response.writeHead(200, { 'content-type': 'text/javascript' })
      response.end(await voiceBundle())
      return
    }
    if (request.url === '/api/bot' && request.method === 'POST') {
      const body = await new Promise((resolve, reject) => {
        let text = ''
        request.on('data', chunk => { text += chunk })
        request.on('end', () => resolve(text))
        request.on('error', reject)
      })
      const upstream = await routes['/api/bot'].fetch(new Request('http://localhost/api/bot', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      }))
      response.writeHead(upstream.status, { 'content-type': 'application/json' })
      response.end(await upstream.text())
      return
    }
    response.writeHead(404)
    response.end()
  })
  server.on('connection', socket => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  t.after(async () => {
    for (const socket of sockets) socket.destroy()
    await new Promise(resolve => server.close(resolve))
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  return { ctx, call, sent, server, rt }
}

async function launchBrowser(t) {
  try {
    return await chromium.launch({ headless: true, ...(process.env.BROWSER_EXECUTABLE_PATH ? { executablePath: process.env.BROWSER_EXECUTABLE_PATH } : {}) })
  } catch (error) {
    if (!process.env.CI && /not found|doesn't exist|not installed/i.test(error.message)) {
      t.skip('Chrome or Chromium is required')
      return undefined
    }
    throw error
  }
}


async function installFakeLive(page) {
  await page.evaluate(() => {
    const store = { enabled: true, pcs: [], events: [] }
    Object.defineProperty(window, 'fakeLive', { value: store, configurable: true })
    class FakeTrack {
      constructor() {
        this.kind = 'audio'
        this.label = 'fake microphone'
        this.readyState = 'live'
        this.enabled = true
        this.muted = false
      }
      stop() { this.readyState = 'ended' }
      getSettings() { return { sampleRate: 48000 } }
    }
    class FakeMediaStream {
      constructor() { this.tracks = [new FakeTrack()] }
      getTracks() { return this.tracks }
      getAudioTracks() { return this.tracks }
    }
    class FakeDataChannel {
      constructor() { this.readyState = 'open' }
      send() {}
      close() { this.readyState = 'closed' }
    }
    class FakeRTCPeerConnection {
      constructor() {
        this.iceGatheringState = 'complete'
        this.connectionState = 'connected'
        this.iceConnectionState = 'connected'
        this.localDescription = null
        store.pcs.push(this)
        store.pc = this
      }
      addTrack() {}
      createDataChannel() {
        this.dataChannel = new FakeDataChannel()
        return this.dataChannel
      }
      async createOffer() { return { type: 'offer', sdp: 'v=0\r\nfake-offer' } }
      async setLocalDescription(description) { this.localDescription = description }
      async setRemoteDescription() {}
      close() { this.connectionState = 'closed' }
    }
    Object.defineProperty(window, 'RTCPeerConnection', { value: FakeRTCPeerConnection, configurable: true, writable: true })
    Object.defineProperty(navigator, 'mediaDevices', {
      value: { getUserMedia: async () => new FakeMediaStream() },
      configurable: true,
    })
    store.emit = event => {
      store.events.push(event)
      store.pc?.dataChannel?.onmessage?.({ data: JSON.stringify(event) })
    }
  })
}

async function voiceFixture(t, { live = false } = {}) {
  const host = startHost(t)
  const state = await host.call('state', {})
  assert.equal(state.ok, true)
  const chief = state.value.mainBotId
  const sessionId = state.value.bots.find(bot => bot.id === chief).sessionId
  const previousGet = host.ctx.get
  const agent = { status: 'running', inbox: { nextTurn: [], nextStep: [] } }
  host.ctx.get = name => (name === 'agents' ? { get: id => (id === sessionId ? agent : undefined) } : previousGet(name))
  await new Promise(resolve => host.server.listen(0, '127.0.0.1', resolve))
  const browser = await launchBrowser(t)
  if (!browser) return undefined
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 900, height: 620 } })
  await page.goto(`http://127.0.0.1:${host.server.address().port}/`)
  await page.waitForFunction(() => typeof window.renderVoice === 'function')
  if (live) await installFakeLive(page)
  await page.evaluate(id => window.renderVoice(id), sessionId)
  if (live) await page.waitForFunction(() => window.fakeLive?.pc?.dataChannel != null, null, { timeout: 5_000 })
  else await page.waitForFunction(() => window.fakeRecognition.started != null, null, { timeout: 5_000 })
  return { ...host, agent, chief, page, sessionId }
}

async function waitForPrompt(sent, timeoutMs = 5_000) {
  const started = Date.now()
  while (sent.length === 0) {
    if (Date.now() - started > timeoutMs) throw new Error('the voice utterance did not reach the host')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  return sent[0]
}

test('a spoken high-confidence interruption drives the real client/host path into steer and says Interrupting', async (t) => {
  const fixture = await voiceFixture(t)
  if (!fixture) return
  await fixture.page.evaluate(() => window.fakeRecognition.say('wait, use the other file'))
  const prompt = await waitForPrompt(fixture.sent)
  assert.equal(prompt.mode, 'steer')
  assert.equal(prompt.sessionId, fixture.sessionId)
  assert.equal(prompt.content[0]?.text, 'wait, use the other file')
  await fixture.page.getByText('Interrupting…').waitFor({ timeout: 2_000 })
})

test('a spoken deferral stays queued through the real client/host path and the UI keeps saying Queued', async (t) => {
  const fixture = await voiceFixture(t)
  if (!fixture) return
  await fixture.page.evaluate(() => window.fakeRecognition.say("when you're done, use the other file"))
  const prompt = await waitForPrompt(fixture.sent)
  assert.equal(prompt.mode, 'queue')
  assert.equal(prompt.sessionId, fixture.sessionId)
  assert.equal(prompt.content[0]?.text, "when you're done, use the other file")
  const note = fixture.page.locator('.bt-voice-compact-note', { hasText: 'Queued' })
  await note.waitFor({ timeout: 2_000 })
  // The transient diagnostic-note timeout is 2.6s; queued delivery must survive it
  // because the wait behind running work can be much longer.
  await fixture.page.waitForTimeout(2_900)
  assert.equal(await note.isVisible(), true)
})

async function recordSpokenReplies(page) {
  await page.evaluate(() => {
    window.spokenReplies = []
    window.SpeechSynthesisUtterance = class {
      constructor(text) { this.text = text }
    }
    Object.defineProperty(window, 'speechSynthesis', {
      configurable: true,
      value: {
        cancel() {},
        speak(utterance) {
          window.spokenReplies.push(utterance.text)
          setTimeout(() => utterance.onend?.(), 0)
        },
      },
    })
  })
}

test('a queued voice utterance waits for its own reply instead of speaking the running turn', async (t) => {
  const fixture = await voiceFixture(t)
  if (!fixture) return
  await recordSpokenReplies(fixture.page)
  await fixture.page.evaluate(() => window.fakeRecognition.say("when you're done, use the other file"))
  const prompt = await waitForPrompt(fixture.sent)
  assert.equal(prompt.mode, 'queue')
  assert.equal(typeof prompt.requestId, 'string')

  await fixture.page.evaluate((sessionId) => {
    window.voiceReplies = { [sessionId]: { 2: 'reply to the running turn' } }
    window.publishVoiceTurns(sessionId)
  }, fixture.sessionId)
  await fixture.page.waitForTimeout(150)
  assert.deepEqual(await fixture.page.evaluate(() => window.spokenReplies), [])

  await fixture.page.evaluate(({ sessionId, requestId }) => {
    window.voiceReplyTurns = { [sessionId]: { [requestId]: 4 } }
    window.voiceReplies[sessionId][4] = 'reply to the queued utterance'
    window.publishVoiceTurns(sessionId)
  }, prompt)
  await fixture.page.waitForFunction(() => window.spokenReplies?.includes('reply to the queued utterance'), null, { timeout: 2_000 })
  assert.deepEqual(await fixture.page.evaluate(() => window.spokenReplies), ['reply to the queued utterance'])
})

test('voice speaks the reply from the session that receives a foreground handoff', async (t) => {
  const fixture = await voiceFixture(t)
  if (!fixture) return
  const newSessionId = 's-foreground'
  fixture.rt.mustIsolateHiddenWork = () => true
  fixture.rt.handoffForeground = async () => newSessionId
  await recordSpokenReplies(fixture.page)
  await fixture.page.evaluate(() => window.fakeRecognition.say('use the foreground chat'))
  const prompt = await waitForPrompt(fixture.sent)
  assert.equal(prompt.sessionId, newSessionId)
  assert.equal(typeof prompt.requestId, 'string')
  await fixture.page.waitForFunction(id => window.watchesVoiceTurns(id), newSessionId, { timeout: 2_000 })

  await fixture.page.evaluate(({ oldSessionId, newSessionId, requestId }) => {
    window.voiceReplyTurns = { [newSessionId]: { [requestId]: 2 } }
    window.voiceReplies = {
      [oldSessionId]: { 2: 'reply from the previous session' },
      [newSessionId]: { 2: 'reply from the new foreground session' },
    }
    window.publishVoiceTurns(oldSessionId)
    window.publishVoiceTurns(newSessionId)
  }, { oldSessionId: fixture.sessionId, newSessionId, requestId: prompt.requestId })
  await fixture.page.waitForFunction(() => window.spokenReplies?.length > 0, null, { timeout: 2_000 })
  assert.deepEqual(await fixture.page.evaluate(() => window.spokenReplies), ['reply from the new foreground session'])
})

test('a GPT-Live delegation uses the complete raw transcript for steering while sending the clean query', async (t) => {
  const fixture = await voiceFixture(t, { live: true })
  if (!fixture) return
  await fixture.page.waitForFunction(() => window.fakeLive?.pc?.dataChannel != null, null, { timeout: 5_000 })
  await fixture.page.evaluate(async () => {
    const emit = event => window.fakeLive.emit(event)
    const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
    emit({ type: 'session.started' })
    emit({ type: 'input_audio_buffer.speech_started' })
    await pause(20)
    emit({ type: 'conversation.item.input_audio_transcription.delta', delta: 'wait, use ' })
    await pause(20)
    emit({ type: 'session.delegation.created', delegation: { id: 'del_live', type: 'client', query: 'Use the other file' } })
    await pause(120)
    emit({ type: 'conversation.item.input_audio_transcription.delta', delta: 'the other file' })
    await pause(20)
    emit({ type: 'session.input_transcript.done' })
  })
  const prompt = await waitForPrompt(fixture.sent)
  assert.equal(prompt.mode, 'steer')
  assert.equal(prompt.sessionId, fixture.sessionId)
  assert.equal(prompt.content[0]?.text, 'Use the other file')
  await fixture.page.getByText('Interrupting…').waitFor({ timeout: 2_000 })
})
