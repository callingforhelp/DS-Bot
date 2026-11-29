// Voice messages as first-class citizens: the audio rides as a file block
// (audio/wav — DSH's content taxonomy is exactly text/file/image, so the file
// lane carries it end-to-end, content-addressed and offloaded at birth) and
// its transcription is the message's canonical text. No substitution layer is
// needed: the transcription rides as a plain text block every model already
// reads, so rotation, notes and search see the same words natively. What this
// module keeps is the transcription cache — the backstop for audio that
// arrives without a transcript (API clients) and for retries — with the same
// pending/failed discipline as the image OCR cache, plus the composition
// helper the unified message is built with.
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { replaceFile } from './files.js'
const VOICE_CACHE_MAX = 500
const VOICE_RETRY_MS = 60_000
const VOICE_FAILED_MAX = 500

export function installVoice(rt) {
  const home = join(rt.home, 'voice')
  const voicePath = join(home, 'transcriptions.json')
  const ctx = rt.ctx ?? {}
  let cache = null
  let writing = Promise.resolve()
  const pending = new Map()
  const failed = new Map()
  async function loadCache() {
    if (cache !== null) return
    try {
      cache = new Map(Object.entries(JSON.parse(await readFile(voicePath, 'utf8'))))
    } catch (error) {
      if (error?.code !== 'ENOENT') rt.warn('ds-bot: unreadable voice transcript cache %s: %s', voicePath, error)
      cache = new Map()
    }
  }
  function saveCache() {
    while (cache.size > VOICE_CACHE_MAX) cache.delete(cache.keys().next().value)
    const snapshot = JSON.stringify(Object.fromEntries(cache))
    writing = writing.then(async () => {
      await mkdir(home, { recursive: true })
      const temp = `${voicePath}.${process.pid}.tmp`
      await writeFile(temp, snapshot, 'utf8')
      await replaceFile(temp, voicePath)
    }).catch(error => rt.warn('ds-bot: voice transcript cache write failed: %s', error))
  }
  // Transcribes one audio payload through the host speech service; the usage
  // counts on the Session the reading is for, like image OCR does.
  async function transcribeAttachment(attachment, sessionId) {
    if (rt.speech?.transcribe === undefined) throw new Error('no speech service is available')
    const result = await rt.speech.transcribe({
      audioBase64: attachment.data ?? attachment.audioBase64,
      ...(attachment.language === undefined ? {} : { language: attachment.language }),
    })
    const text = typeof result === 'string' ? result : result?.text
    if (typeof text !== 'string' || text.trim() === '') throw new Error('the speech service returned no text')
    return { text: text.trim(), provider: typeof result === 'object' ? result?.providerId : undefined }
  }
  // Resolves to the cached transcription, or to null when the audio cannot be
  // transcribed now. Same pending/failed discipline as the OCR cache.
  async function voiceReading(attachment, sessionId) {
    await loadCache()
    const id = String(attachment.attachmentId)
    if (cache.has(id)) return cache.get(id)
    const entry = failed.get(id)
    if (entry) {
      if (Date.now() - entry.at < VOICE_RETRY_MS) return null
      failed.delete(id)
    }
    if (!pending.has(id)) {
      pending.set(id, transcribeAttachment(attachment, sessionId).then((reading) => {
        cache.set(id, reading)
        failed.delete(id)
        saveCache()
        return reading
      }, (error) => {
        rt.warn('ds-bot: could not transcribe audio %s: %s', id, error?.message ?? error)
        if (failed.size >= VOICE_FAILED_MAX) failed.delete(failed.keys().next().value)
        failed.set(id, { at: Date.now() })
        return null
      }).finally(() => pending.delete(id)))
    }
    return pending.get(id)
  }
  // The unified voice message: the audio as a file block and its transcription
  // as the canonical text, one message's blocks. The file lane is what makes
  // this first-class without any DSH change: the audio is durable, referenced,
  // and never inline in the session record.
  const voiceMessageContent = (fileAttachment, transcription) => [
    { type: 'file', attachment: fileAttachment },
    { type: 'text', text: transcription, role: 'transcription' },
  ]
  // A file block is voice when its media type is audio; the rendering layer
  // shows these as player-with-transcript bubbles and the behavior layer can
  // tell spoken input from typed.
  const isVoiceFile = (block) => block?.type === 'file'
    && typeof block.attachment?.mediaType === 'string'
    && block.attachment.mediaType.startsWith('audio/')
  const api = { voiceReading, voiceMessageContent, isVoiceFile }
  ctx.voice = api
  return api
}
