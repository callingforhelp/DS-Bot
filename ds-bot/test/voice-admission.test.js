import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installVoice } from '../src/host/voice.js'

const fixture = (transcribe) => {
  const home = mkdtempSync(join(tmpdir(), 'dsbot-voice-admit-'))
  let seq = 0
  const rt = {
    home,
    ctx: {},
    warn: () => {},
    speech: { transcribe },
    attachments: {
      store: async (bytes, meta) => ({ attachmentId: `att-${++seq}` }),
      resolve: async () => 'QUJD',
    },
  }
  return { api: installVoice(rt), rt }
}
const attachment = { attachmentId: 'att-9', data: 'QUJD', language: 'en' }
const input = { data: 'QUJD', language: 'en' }

test('admitVoice returns audio payload and transcription as one content array', async () => {
  const { api } = fixture(async () => ({ text: 'ship it', providerId: 'sensevoice' }))
  const content = await api.admitVoice(input, 's1')
  assert.equal(content.length, 2)
  assert.equal(content[0].type, 'audio')
  assert.ok(content[0].attachment.attachmentId, 'the block carries the storage reference')
  assert.equal(content[1].type, 'text')
  assert.equal(content[1].text, 'ship it')
  assert.equal(content[1].role, 'transcription')
})

test('admitVoice with a failed transcription still delivers, honestly marked', async () => {
  const { api } = fixture(async () => { throw new Error('service down') })
  const content = await api.admitVoice(input, 's1')
  assert.equal(content.length, 2, 'the voice message is not dropped when transcription fails')
  assert.equal(content[0].type, 'audio')
  assert.equal(content[1].type, 'text')
  assert.match(content[1].text, /transcription unavailable/i, 'canonical text admits the failure instead of fabricating')
})

test('audioAsText frames a transcription for hearing-incapable models', async () => {
  const { api } = fixture(async () => ({ text: 'the build passed', providerId: 'sensevoice' }))
  const reading = await api.voiceReading(attachment, 's1')
  const block = api.audioAsText(attachment, reading)
  assert.equal(block.type, 'text')
  assert.match(block.text, /voice message/i)
  assert.match(block.text, /transcribed/i)
  assert.ok(block.text.includes('the build passed'), 'the transcription itself is carried')
  assert.match(block.text, /\[end of/i, 'the framing closes explicitly')
})

test('audioAsText with no reading never fabricates words', async () => {
  const { api } = fixture(async () => { throw new Error('down') })
  await api.voiceReading(attachment, 's1')
  const block = api.audioAsText(attachment, null)
  assert.match(block.text, /could not be transcribed/i)
  assert.ok(!block.text.includes('the build passed'))
})

test('substituteVoice replaces audio blocks in place, preserving order and other blocks', () => {
  const { api } = fixture(async () => ({ text: 'x', providerId: 'sensevoice' }))
  const readings = new Map([['att-9', { text: 'voice words', provider: 'sensevoice' }]])
  const content = [
    { type: 'text', text: 'typed before' },
    { type: 'audio', attachment },
    { type: 'image', attachment: { attachmentId: 'img-1' } },
  ]
  const out = api.substituteVoice(content, readings)
  assert.equal(out.length, 3)
  assert.equal(out[0].text, 'typed before', 'text blocks pass through untouched')
  assert.equal(out[1].type, 'text', 'audio becomes text in the same position')
  assert.ok(out[1].text.includes('voice words'))
  assert.equal(out[2].type, 'image', 'other payload blocks are untouched')
})

test('substituteVoice leaves content without audio unchanged', () => {
  const { api } = fixture(async () => ({ text: 'x' }))
  const content = [{ type: 'text', text: 'plain' }]
  assert.deepEqual(api.substituteVoice(content, new Map()), content)
})
