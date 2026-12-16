import test from 'node:test'
import assert from 'node:assert/strict'
import { waveBytes } from '../src/client/speech.js'
import { attachVoiceDraft } from '../src/client/voice-draft.js'

// Integration of the two real units the dictation flow chains: the capture's
// WAV encoder feeding the draft packaging. No browser APIs needed — waveBytes
// is pure PCM→WAV, and the File it becomes must carry exactly those bytes.
test('real encoded WAV bytes survive packaging into the draft File byte-for-byte', async () => {
  const samples = new Float32Array(16000) // one second of silence-ish audio at 16kHz
  for (let i = 0; i < samples.length; i += 1) samples[i] = Math.sin(i / 10) * 0.3
  const wave = waveBytes(samples, 16000)
  assert.ok(wave.byteLength > 44, 'the encoder produces a real WAV, not a stub')
  assert.equal(String.fromCharCode(...wave.slice(0, 4)), 'RIFF', 'valid WAV header')
  assert.equal(String.fromCharCode(...wave.slice(8, 12)), 'WAVE', 'valid WAV format marker')

  let captured
  const actions = {
    restoreDraftFiles: (sessionId, files) => {
      captured = files[0]
      return ['draft-x']
    },
  }
  const added = []
  const inputActions = { addAttachments: ids => added.push(ids) }
  const ok = attachVoiceDraft({ wave, sessionId: 's1', actions, inputActions })
  assert.equal(ok, true)
  assert.equal(captured.type, 'audio/wav')
  const roundTrip = new Uint8Array(await captured.arrayBuffer())
  assert.equal(roundTrip.byteLength, wave.byteLength, 'no bytes lost in packaging')
  assert.deepEqual(roundTrip, wave, 'the draft File carries exactly the encoded WAV — the voice itself, not a copy of a copy')
  assert.deepEqual(added, [['draft-x']])
})

test('the encoder output is large enough to be real audio, and the seam never truncates it', async () => {
  const samples = new Float32Array(16000 * 12) // twelve seconds — a real utterance length
  for (let i = 0; i < samples.length; i += 1) samples[i] = Math.sin(i / 20) * 0.5
  const wave = waveBytes(samples, 16000)
  assert.ok(wave.byteLength > 380000, 'twelve seconds of 16-bit mono 16kHz is hundreds of KB')
  let captured
  const actions = { restoreDraftFiles: (s, files) => { captured = files[0]; return ['d'] } }
  attachVoiceDraft({ wave, sessionId: 's1', actions, inputActions: { addAttachments: () => {} } })
  const roundTrip = new Uint8Array(await captured.arrayBuffer())
  assert.equal(roundTrip.byteLength, wave.byteLength, 'a real-length voice message survives whole')
})
