import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installVoice, voiceOffloadTargets } from '../src/host/voice.js'

const fixture = (transcribe) => {
  const home = mkdtempSync(join(tmpdir(), 'dsbot-voice-'))
  const warnings = []
  const rt = {
    home,
    ctx: {},
    warn: (...args) => warnings.push(args.join(' ')),
    speech: { transcribe },
  }
  return { api: installVoice(rt), rt, warnings, home }
}

const attachment = { attachmentId: 'att-1', data: 'QUJD', language: 'en' }

test('a voice message is audio and transcription in one content array', () => {
  const { api } = fixture(async () => ({ text: 'hello there', providerId: 'sensevoice' }))
  const content = api.voiceMessageContent(attachment, 'hello there')
  assert.equal(content.length, 2)
  assert.equal(content[0].type, 'audio')
  assert.equal(content[0].attachment.attachmentId, 'att-1')
  assert.equal(content[1].type, 'text')
  assert.equal(content[1].text, 'hello there')
  assert.equal(content[1].role, 'transcription')
})

test('transcription is cached per attachment: the service is called once', async () => {
  let calls = 0
  const { api } = fixture(async () => { calls += 1; return { text: 'fix the bug', providerId: 'sensevoice' } })
  const first = await api.voiceReading(attachment, 's1')
  const second = await api.voiceReading(attachment, 's1')
  assert.equal(first.text, 'fix the bug')
  assert.equal(second.text, 'fix the bug')
  assert.equal(calls, 1, 'the second read is served from cache')
})

test('a failed transcription does not retry within the cooldown', async () => {
  let calls = 0
  const { api, warnings } = fixture(async () => { calls += 1; throw new Error('service down') })
  assert.equal(await api.voiceReading(attachment, 's1'), null)
  assert.equal(await api.voiceReading(attachment, 's1'), null)
  assert.equal(calls, 1, 'failure is not retried inside the cooldown window')
  assert.ok(warnings.some(line => line.includes('could not transcribe')))
})

test('an empty transcription is treated as failure, not cached', async () => {
  const { api } = fixture(async () => ({ text: '   ', providerId: 'sensevoice' }))
  assert.equal(await api.voiceReading(attachment, 's1'), null)
})

test('offload targets find non-offloaded audio blocks before the cutoff only', () => {
  const events = [
    { type: 'user/message', data: { content: [{ type: 'audio', attachment }, { type: 'text', text: 'x' }] } },
    { type: 'user/message', data: { content: [{ type: 'audio', attachment, offloaded: true }] } },
    { type: 'user/message', data: { content: [{ type: 'audio', attachment }] } },
  ]
  const session = {
    surface: { nodes: [0, 1, 2] },
    eventAt: seq => events[seq],
    deriveEventMessage: event => ({ content: event.data.content }),
  }
  const targets = voiceOffloadTargets(session, 2)
  assert.equal(targets.length, 1, 'only the live, non-offloaded audio before seq 2 is a target')
  assert.equal(targets[0].seq, 0)
  assert.deepEqual(targets[0].audioIndexes, [0])
})

test('the transcript cache persists to disk and reloads', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsbot-voice-persist-'))
  const transcribe = async () => ({ text: 'persisted words', providerId: 'sensevoice' })
  const mk = () => installVoice({ home, ctx: {}, warn: () => {}, speech: { transcribe } })
  await mk().voiceReading(attachment, 's1')
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.ok(existsSync(join(home, 'voice-transcripts.json')), 'cache file written')
  const reloaded = await mk().voiceReading(attachment, 's1')
  assert.equal(reloaded.text, 'persisted words', 'transcription survives a host restart')
})
