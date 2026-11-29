import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installVoice } from '../src/host/voice.js'

// Offload-at-birth: admission stores audio bytes in attachment storage and the
// content block carries only the reference — the session record never holds audio.
const fixture = (transcribe) => {
  const home = mkdtempSync(join(tmpdir(), 'dsbot-voice-store-'))
  const stored = new Map()
  let seq = 0
  const rt = {
    home,
    ctx: {},
    warn: () => {},
    speech: { transcribe },
    attachments: {
      store: async (bytes, meta) => {
        seq += 1
        const id = `att-${seq}`
        stored.set(id, { bytes, meta })
        return { attachmentId: id }
      },
      resolve: async id => stored.get(id)?.bytes,
    },
  }
  return { api: installVoice(rt), rt, stored }
}

test('admitVoice stores audio bytes in attachment storage, never inline', async () => {
  const { api, stored } = fixture(async () => ({ text: 'hello', providerId: 'sensevoice' }))
  const content = await api.admitVoice({ data: 'QUJD', language: 'en' }, 's1')
  assert.equal(stored.size, 1, 'exactly one attachment stored')
  const audio = content[0]
  assert.equal(audio.type, 'audio')
  assert.ok(audio.attachment.attachmentId, 'the block carries a storage reference')
  assert.equal(audio.attachment.data, undefined, 'no inline bytes in the block')
  assert.equal(audio.attachment.audioBase64, undefined, 'no inline base64 in the block')
})

test('the stored bytes are retrievable for playback by attachment id', async () => {
  const { api, stored } = fixture(async () => ({ text: 'x', providerId: 'sensevoice' }))
  const content = await api.admitVoice({ data: 'QUJD' }, 's1')
  const id = content[0].attachment.attachmentId
  const bytes = await api.resolveVoiceAudio(id)
  assert.equal(bytes, 'QUJD', 'playback resolves exactly what was stored')
})

test('transcription cache keys on the storage id, not the transient input', async () => {
  let calls = 0
  const { api } = fixture(async () => { calls += 1; return { text: 'stable key', providerId: 'sensevoice' } })
  const content = await api.admitVoice({ data: 'QUJD' }, 's1')
  const id = content[0].attachment.attachmentId
  const reading = await api.voiceReading({ attachmentId: id }, 's1')
  assert.equal(reading.text, 'stable key')
  assert.equal(calls, 1, 'the admission transcription is reused, never redone')
})

test('each admission is its own attachment even for identical bytes', async () => {
  const { api, stored } = fixture(async () => ({ text: 'x', providerId: 'sensevoice' }))
  await api.admitVoice({ data: 'QUJD' }, 's1')
  await api.admitVoice({ data: 'QUJD' }, 's1')
  assert.equal(stored.size, 2, 'two voice messages, two attachments — no cross-message aliasing')
})

test('storage metadata carries duration and language when known', async () => {
  const { api, stored } = fixture(async () => ({ text: 'x', providerId: 'sensevoice' }))
  await api.admitVoice({ data: 'QUJD', language: 'en', durationMs: 2400 }, 's1')
  const meta = [...stored.values()][0].meta
  assert.equal(meta.language, 'en')
  assert.equal(meta.durationMs, 2400)
  assert.equal(meta.kind, 'voice')
})
