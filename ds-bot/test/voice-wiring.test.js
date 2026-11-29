import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installVoice } from '../src/host/voice.js'

// Mirrors the images.test.js harness: hooks registered through ctx.on are captured
// and driven directly, sent[] records what a rewritten request carries.
const fixture = (transcribe, { catalogExtra = [] } = {}) => {
  const home = mkdtempSync(join(tmpdir(), 'dsbot-voice-wire-'))
  const hooks = new Map()
  const sent = []
  const rt = {
    home,
    ctx: {
      on: (event, fn) => hooks.set(event, fn),
      llm: {
        stream: async function* (options) {
          sent.push(options)
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      },
    },
    warn: () => {},
    roomOf: () => undefined,
    catalog: async () => [
      { ref: 'deepseek/text-only', name: 'TextOnly', input: ['text'] },
      { ref: 'deepseek/hearing', name: 'Hearing', input: ['text', 'audio'] },
      ...catalogExtra,
    ],
    defaultRef: () => 'deepseek/text-only',
    ownRequest: () => false,
    tagUsage: messages => messages,
    load: async () => {},
    speech: { transcribe },
  }
  installVoice(rt)
  return { hooks, sent, rt }
}

const attachment = { attachmentId: 'att-wire', data: 'QUJD' }
const voiceMsg = transcript => ({
  role: 'user',
  content: [
    { type: 'audio', attachment },
    { type: 'text', text: transcript, role: 'transcription' },
  ],
})

test('a hearing-incapable model receives transcription instead of the audio block', async () => {
  const { hooks, sent } = fixture(async () => ({ text: 'voice words here', providerId: 'sensevoice' }))
  const hook = hooks.get('llm/stream')
  assert.ok(hook, 'voice wiring registers an llm/stream hook')
  for await (const chunk of hook({ sessionId: 's1', provider: 'deepseek', model: 'text-only', messages: [voiceMsg('voice words here')] }, async function* () {})) void chunk
  assert.equal(sent.length, 1, 'the request is rewritten once')
  const blocks = sent[0].messages[0].content
  assert.ok(blocks.every(block => block.type !== 'audio'), 'no audio block reaches the hearing-incapable model')
  assert.ok(blocks.some(block => block.type === 'text' && block.text.includes('voice words here')), 'the transcription rides instead')
})

test('a hearing-capable model passes through with the audio block intact', async () => {
  const { hooks, sent } = fixture(async () => ({ text: 'x', providerId: 'sensevoice' }))
  const hook = hooks.get('llm/stream')
  let passed = false
  for await (const chunk of hook({ sessionId: 's1', provider: 'deepseek', model: 'hearing', messages: [voiceMsg('x')] }, async function* () {
    passed = true
    yield { type: 'finish', reason: { kind: 'stop' } }
  })) void chunk
  assert.equal(passed, true, 'the original request proceeds')
  assert.equal(sent.length, 0, 'no rewrite happens for a hearing model')
})

test('a request without audio blocks is never rewritten', async () => {
  const { hooks, sent } = fixture(async () => ({ text: 'x' }))
  const hook = hooks.get('llm/stream')
  let passed = false
  for await (const chunk of hook({ sessionId: 's1', provider: 'deepseek', model: 'text-only', messages: [{ role: 'user', content: [{ type: 'text', text: 'plain' }] }] }, async function* () {
    passed = true
    yield { type: 'finish', reason: { kind: 'stop' } }
  })) void chunk
  assert.equal(passed, true)
  assert.equal(sent.length, 0)
})

test('the rewritten request does not loop: substitution output passes through', async () => {
  const { hooks, sent } = fixture(async () => ({ text: 'loopy check', providerId: 'sensevoice' }))
  const hook = hooks.get('llm/stream')
  assert.ok(hook)
  for await (const chunk of hook({ sessionId: 's1', provider: 'deepseek', model: 'text-only', messages: [voiceMsg('loopy check')] }, async function* () {})) void chunk
  assert.equal(sent.length, 1, 'exactly one rewrite, never two')
  // Drive the rewritten request through the hook again: nothing audio-shaped remains.
  let passed = false
  for await (const chunk of hook({ ...sent[0], sessionId: 's1' }, async function* () {
    passed = true
    yield { type: 'finish', reason: { kind: 'stop' } }
  })) void chunk
  assert.equal(passed, true, 'the rewritten request passes untouched')
  assert.equal(sent.length, 1, 'still exactly one rewrite')
})

test('a room session request passes through — groups handle voice their own way', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsbot-voice-room-'))
  const hooks = new Map()
  const rt = {
    home,
    ctx: { on: (e, fn) => hooks.set(e, fn), llm: { stream: async function* () {} } },
    warn: () => {},
    roomOf: () => ({ id: 'room-1' }),
    catalog: async () => [{ ref: 'deepseek/text-only', input: ['text'] }],
    ownRequest: () => false,
    tagUsage: m => m,
    load: async () => {},
    speech: { transcribe: async () => ({ text: 'x' }) },
  }
  installVoice(rt)
  const hook = hooks.get('llm/stream')
  let passed = false
  for await (const chunk of hook({ sessionId: 'room-1', provider: 'deepseek', model: 'text-only', messages: [voiceMsg('x')] }, async function* () {
    passed = true
    yield { type: 'finish', reason: { kind: 'stop' } }
  })) void chunk
  assert.equal(passed, true, 'room sessions are not rewritten by the voice hook')
})

test('a failed transcription still rewrites, with honest fallback text', async () => {
  const { hooks, sent } = fixture(async () => { throw new Error('service down') })
  const hook = hooks.get('llm/stream')
  for await (const chunk of hook({ sessionId: 's1', provider: 'deepseek', model: 'text-only', messages: [voiceMsg('never heard')] }, async function* () {})) void chunk
  assert.equal(sent.length, 1)
  const text = sent[0].messages[0].content.find(block => block.type === 'text' && /voice/i.test(block.text))?.text ?? ''
  assert.match(text, /could not be transcribed/i, 'the model hears the truth, not silence or fabrication')
  assert.ok(!text.includes('never heard'), 'no fabricated transcription leaks')
})
