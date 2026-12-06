import test from 'node:test'
import assert from 'node:assert/strict'
import { audioMediaType, audioMimeOf, isAudioFile } from '../src/shared/audio-files.js'

test('audioMediaType reads the extension after either path separator', () => {
  assert.equal(audioMediaType('voice.wav'), 'audio/wav')
  assert.equal(audioMediaType('/tmp/voice.wav'), 'audio/wav')
  assert.equal(audioMediaType('C:\\Users\\chief\\voice.wav'), 'audio/wav')
  assert.equal(audioMediaType('C:\\Users\\chief\\notes.pdf'), undefined)
})

test('audio file recognition prefers a declared audio type and falls back to the filename', () => {
  assert.equal(audioMimeOf({ mediaType: 'audio/mpeg', name: 'voice.bin' }), 'audio/mpeg')
  assert.equal(audioMimeOf({ mediaType: 'text/plain', name: 'voice.wav' }), undefined)
  assert.equal(audioMimeOf({ name: 'memo.MP3' }), 'audio/mpeg')
  assert.equal(isAudioFile({ name: 'notes.pdf' }), false)
})
