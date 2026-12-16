import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { buffer } from 'node:stream/consumers'
import { Context } from '@deepseek-ai/cordis'
import LocalAttachments from '@deepseek-ai/dsh-attachment-local'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import * as Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import { waveBytes } from '../src/client/speech.js'
import { attachVoiceDraft } from '../src/client/voice-draft.js'
import { audioMimeOf } from '../src/shared/audio-files.js'

test('the transcript and playable WAV survive reopening both DSH stores', async t => {
  const home = await mkdtemp(join(tmpdir(), 'dsb-voice-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const id = 'voice-session'
  const transcript = 'Move the meeting to Thursday'
  const wave = waveBytes(Float32Array.of(0, 0.5, -0.5, 0), 16000)

  async function openStores(host) {
    await host.plugin(LocalAttachments, { dshHome: home })
    await host.plugin(Jsonl, { root: join(home, 'sessions') })
  }

  const writer = new Context()
  try {
    await openStores(writer)
    let file
    assert.ok(attachVoiceDraft({
      wave, sessionId: id,
      addFiles(files) {
        file = files[0]
        return true
      },
    }))
    const attachment = await writer.attachments.saveFile({ name: file.name, data: Buffer.from(await file.arrayBuffer()) })
    const content = await writer.attachments.admitPromptContent([{ type: 'file', attachment }, { type: 'text', text: transcript }])
    const handle = await writer.sessionPersistence.create({ version: SESSION_FORMAT_VERSION, id, createdAt: Date.now(), isSeeded: false })
    await handle.append([{ type: 'user/message', seq: 0, time: Date.now(), surfaceOp: 'append', data: createUserMessage({ source: { kind: 'user' }, content }) }])
    await handle.flush()
    await handle.close()
  } finally {
    await writer.fiber.dispose()
  }

  const reader = new Context()
  try {
    await openStores(reader)
    const handle = await reader.sessionPersistence.open(id, 'read')
    const { events } = await handle.read()
    await handle.close()
    const [file, text] = events[0].data.content
    assert.deepEqual(text, { type: 'text', text: transcript })
    assert.equal(file.type, 'file')
    assert.equal(audioMimeOf(file.attachment), 'audio/wav')
    assert.deepEqual(await buffer(reader.attachments.readFileStream(file.attachment)), Buffer.from(wave))
  } finally {
    await reader.fiber.dispose()
  }
})
