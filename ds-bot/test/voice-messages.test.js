import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installVoice } from '../src/host/voice.js'

const fixture = (transcribe) => {
  const home = mkdtempSync(join(tmpdir(), 'dsbot-voice-msg-'))
  const rt = { home, ctx: {}, warn: () => {}, speech: { transcribe } }
  return { api: installVoice(rt), rt }
}

test('the unified voice message is file-typed audio plus canonical transcription', () => {
  const { api } = fixture(async () => ({ text: 'x' }))
  const attachment = { receiptId: 'rcpt-9', mediaType: 'audio/wav', name: 'voice.wav' }
  const content = api.voiceMessageContent(attachment, 'the spoken words')
  assert.equal(content.length, 2)
  assert.equal(content[0].type, 'file', 'the audio rides the file lane — the only binary type DSH carries end-to-end')
  assert.deepEqual(content[0].attachment, attachment, 'the file reference passes through unchanged')
  assert.equal(content[1].type, 'text')
  assert.equal(content[1].text, 'the spoken words', 'the transcription is the canonical text')
  assert.equal(content[1].role, 'transcription')
})

test('isVoiceFile recognises audio media types and audio filenames and nothing else', () => {
  const { api } = fixture(async () => ({ text: 'x' }))
  assert.equal(api.isVoiceFile({ type: 'file', attachment: { mediaType: 'audio/wav' } }), true)
  assert.equal(api.isVoiceFile({ type: 'file', attachment: { mediaType: 'audio/mpeg' } }), true)
  assert.equal(api.isVoiceFile({ type: 'file', attachment: { name: 'voice-message-1.wav' } }), true, 'DSH file refs carry no mediaType after restart; the durable filename is the signal')
  assert.equal(api.isVoiceFile({ type: 'file', attachment: { name: 'memo.MP3' } }), true)
  assert.equal(api.isVoiceFile({ type: 'file', attachment: { mediaType: 'image/png' } }), false)
  assert.equal(api.isVoiceFile({ type: 'file', attachment: { mediaType: 'text/plain' } }), false)
  assert.equal(api.isVoiceFile({ type: 'file', attachment: { name: 'clip.mp4' } }), false)
  assert.equal(api.isVoiceFile({ type: 'file', attachment: {} }), false)
  assert.equal(api.isVoiceFile({ type: 'text', text: 'audio/wav' }), false)
  assert.equal(api.isVoiceFile(undefined), false)
})

test('isVoiceFile recognises a real DSH file reference by its audio filename', () => {
  const { api } = fixture(async () => ({ text: 'x' }))
  // FileAttachmentRef carries attachmentId, name and bytes; the store does not
  // preserve the browser MIME that the draft File had at upload time.
  const voice = { attachmentId: 'sha256:voice', name: 'voice-message-1.wav', bytes: 32044 }
  assert.equal(api.isVoiceFile({ type: 'file', attachment: voice }), true)
  for (const name of ['notes.pdf', 'notes.constructor', 'wav']) {
    assert.equal(api.isVoiceFile({ type: 'file', attachment: { ...voice, name } }), false)
  }
  assert.equal(api.isVoiceFile({ type: 'file', attachment: { ...voice, mediaType: 'text/plain' } }), false)
})

test('the transcription cache still serves the composer-side backstop', async () => {
  let calls = 0
  const { api } = fixture(async () => { calls += 1; return { text: 'backstop words', providerId: 'sensevoice' } })
  const attachment = { attachmentId: 'att-voice', data: 'QUJD' }
  const first = await api.voiceReading(attachment, 's1')
  const second = await api.voiceReading(attachment, 's1')
  assert.equal(first.text, 'backstop words')
  assert.equal(second.text, 'backstop words')
  assert.equal(calls, 1, 'the service is hit once per audio, then the cache serves')
})

test('a failed transcription does not retry within the cooldown', async () => {
  let calls = 0
  const { api } = fixture(async () => { calls += 1; throw new Error('service down') })
  const attachment = { attachmentId: 'att-fail', data: 'QUJD' }
  assert.equal(await api.voiceReading(attachment, 's1'), null)
  assert.equal(await api.voiceReading(attachment, 's1'), null)
  assert.equal(calls, 1, 'the failure is remembered — no hot retry loop')
})

test('an empty transcription is treated as failure, not cached', async () => {
  let calls = 0
  const { api } = fixture(async () => { calls += 1; return { text: '   ' } })
  const attachment = { attachmentId: 'att-empty', data: 'QUJD' }
  assert.equal(await api.voiceReading(attachment, 's1'), null)
  assert.equal(await api.voiceReading(attachment, 's1'), null)
  assert.equal(calls, 1, 'empty text is a failure — silence is never cached as words')
})

test('the transcript cache persists to disk and reloads', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsbot-voice-persist-'))
  let calls = 0
  const transcribe = async () => { calls += 1; return { text: 'durable words', providerId: 'sensevoice' } }
  const first = installVoice({ home, ctx: {}, warn: () => {}, speech: { transcribe } })
  await first.voiceReading({ attachmentId: 'att-durable', data: 'QUJD' }, 's1')
  await new Promise(resolve => setTimeout(resolve, 50))
  const second = installVoice({ home, ctx: {}, warn: () => {}, speech: { transcribe } })
  const reading = await second.voiceReading({ attachmentId: 'att-durable' }, 's1')
  assert.equal(reading.text, 'durable words', 'a host restart loses no transcription')
  assert.equal(calls, 1, 'the service is never re-hit after a restart')
})
