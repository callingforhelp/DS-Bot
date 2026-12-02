import test from 'node:test'
import assert from 'node:assert/strict'
import { attachVoiceDraft } from '../src/client/voice-draft.js'

// The dictation-to-voice-message seam: the wave is packaged as a draft
// attachment riding with the transcribed text, so the sent message carries
// audio and transcription as one object. Pure logic, mocked seams.
test('the wave becomes a wav draft attachment through the existing file lane', () => {
  const wave = new Uint8Array([82, 73, 70, 70, 1, 2, 3])
  const restored = []
  const added = []
  const actions = {
    restoreDraftFiles: (sessionId, files) => {
      restored.push({ sessionId, files })
      return ['draft-1']
    },
  }
  const inputActions = { addAttachments: ids => added.push(ids) }
  const result = attachVoiceDraft({ wave, sessionId: 's1', actions, inputActions })
  assert.equal(result, true)
  assert.equal(restored.length, 1)
  assert.equal(restored[0].sessionId, 's1')
  const item = restored[0].files[0]
  assert.ok(item instanceof File, 'the draft intake takes raw Files — the same shape the draft-keeper restore flow passes (createDrafts reads .type on the item itself)')
  assert.equal(item.type, 'audio/wav')
  assert.match(item.name, /\.wav$/)
  assert.deepEqual(added, [['draft-1']], 'the draft attachment id lands on the composer draft')
})

test('nothing is attached when the wave is empty', () => {
  const calls = []
  const actions = { restoreDraftFiles: (...args) => { calls.push(args); return [] } }
  const inputActions = { addAttachments: () => {} }
  assert.equal(attachVoiceDraft({ wave: new Uint8Array(0), sessionId: 's1', actions, inputActions }), false)
  assert.equal(calls.length, 0, 'empty audio never enters the draft')
})

test('a missing restore or attach seam refuses honestly instead of half-attaching', () => {
  const wave = new Uint8Array([1])
  assert.equal(attachVoiceDraft({ wave, sessionId: 's1', actions: {}, inputActions: { addAttachments: () => {} } }), false)
  assert.equal(attachVoiceDraft({ wave, sessionId: 's1', actions: { restoreDraftFiles: () => ['x'] }, inputActions: {} }), false)
})

test('the attachment ids come only from what the draft intake returns', () => {
  const wave = new Uint8Array([1, 2])
  const added = []
  const actions = { restoreDraftFiles: () => [] }
  const inputActions = { addAttachments: ids => added.push(ids) }
  assert.equal(attachVoiceDraft({ wave, sessionId: 's1', actions, inputActions }), false, 'no ids, no attachment, no false success')
  assert.deepEqual(added, [])
})

test('a composer that refuses the recording releases the staged file', () => {
  for (const addAttachments of [() => false, () => { throw new Error('composer closed') }]) {
    const released = []
    const actions = {
      restoreDraftFiles: () => ['recording'],
      releaseDraftFiles: ids => released.push(...ids),
    }
    assert.equal(attachVoiceDraft({ wave: Uint8Array.of(1), sessionId: 's1', actions, inputActions: { addAttachments } }), false)
    assert.deepEqual(released, ['recording'])
  }
})
