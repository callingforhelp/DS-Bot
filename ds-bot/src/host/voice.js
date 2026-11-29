// Voice messages as first-class citizens: an audio block and its transcription
// travel as one message. The transcription is the canonical text — it is what the
// ledger, rotation sizing, notes and search see — while the audio rides along for
// playback and offloads to blob storage like an image. Mirrors images.js: most
// models cannot hear audio, so before a request reaches one each audio block
// becomes its transcription, kept per attachment so later requests repeat the
// same words and the prompt cache still hits.
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { replaceFile } from './files.js'

const VOICE_CACHE_MAX = 500
const VOICE_RETRY_MS = 60_000
const VOICE_FAILED_MAX = 500

export function voiceOffloadTargets(session, beforeSeq) {
  const targets = []
  for (const seq of session.surface.nodes) {
    if (seq >= beforeSeq) continue
    const event = session.eventAt(seq)
    if (event?.type !== 'user/message' && event?.type !== 'tool/result') continue
    const message = session.deriveEventMessage(event)
    const audioIndexes = []
    let audioIndex = 0
    for (const block of message?.content ?? []) {
      if (block?.type !== 'audio') continue
      if (block.offloaded !== true) audioIndexes.push(audioIndex)
      audioIndex += 1
    }
    if (audioIndexes.length > 0) targets.push({ seq, audioIndexes })
  }
  return targets
}

export function installVoice(rt) {
  const { ctx, home } = rt
  const voicePath = join(home, 'voice-transcripts.json')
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

  // Transcribes one audio attachment through the host speech service; the usage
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

  // Builds the unified voice message content: the audio payload and its
  // canonical transcription as one message's blocks.
  const voiceMessageContent = (attachment, transcription) => [
    { type: 'audio', attachment },
    { type: 'text', text: transcription, role: 'transcription' },
  ]

  // Admission: raw audio becomes a unified voice message. The bytes are stored
  // as an attachment at birth — the block carries only the reference, so the
  // session record never holds audio (the image offload lifecycle is unneeded
  // and unavailable to plugins). The transcription cache keys on the storage id.
  // A failed transcription never drops the message: the canonical text marks
  // the failure honestly so rotation, notes and search never treat fabricated
  // words as spoken ones.
  async function admitVoice(input, sessionId) {
    if (typeof rt.attachments?.store !== 'function') throw new Error('no attachment storage is available')
    const storedRef = await rt.attachments.store(input.data ?? input.audioBase64, {
      kind: 'voice',
      ...(input.language === undefined ? {} : { language: input.language }),
      ...(input.durationMs === undefined ? {} : { durationMs: input.durationMs }),
      ...(input.name === undefined ? {} : { name: input.name }),
    })
    const attachment = {
      attachmentId: storedRef.attachmentId,
      ...(input.language === undefined ? {} : { language: input.language }),
      ...(input.durationMs === undefined ? {} : { durationMs: input.durationMs }),
      ...(input.name === undefined ? {} : { name: input.name }),
    }
    const reading = await voiceReading({ ...attachment, data: input.data ?? input.audioBase64 }, sessionId)
    if (reading !== null) return voiceMessageContent(attachment, reading.text)
    return [
      { type: 'audio', attachment },
      { type: 'text', text: '[transcription unavailable]', role: 'transcription' },
    ]
  }

  // Playback resolution: the bytes behind a stored voice attachment.
  async function resolveVoiceAudio(attachmentId) {
    if (typeof rt.attachments?.resolve !== 'function') return undefined
    return rt.attachments.resolve(attachmentId)
  }

  const audioLabel = attachment => (attachment.name
    ? `${JSON.stringify(attachment.name)}`
    : `#${String(attachment.attachmentId)}`)

  // What a hearing-incapable model reads in place of the audio block, mirroring
  // imageAsText: framed, attributed, closed, and honest when there are no words.
  function audioAsText(attachment, reading) {
    const label = audioLabel(attachment)
    return {
      type: 'text',
      text: reading === null
        ? `[Voice message ${label}: you cannot hear audio and it could not be transcribed right now. Ask the user what they said if it matters.]`
        : `[Voice message ${label}. You cannot hear audio, so it was transcribed for you:]\n${reading.text}\n[End of voice message ${label}]`,
    }
  }

  // Replaces audio blocks with their transcription framing before a request
  // reaches a model that cannot hear, preserving position and every other block.
  function substituteVoice(content, readings) {
    if (!Array.isArray(content) || !content.some(block => block?.type === 'audio')) return content
    return content.map((block) => {
      if (block?.type !== 'audio') return block
      const reading = readings.get(String(block.attachment?.attachmentId)) ?? null
      return audioAsText(block.attachment ?? {}, reading)
    })
  }

  const hasLiveAudio = message => Array.isArray(message?.content)
    && message.content.some(block => block?.type === 'audio' && block.offloaded !== true)

  // A model hears audio only when its catalog entry says so; everything else
  // reads the transcription instead. Mirrors the image input-capability check.
  async function hearsAudio(provider, model) {
    if (typeof rt.catalog !== 'function') return false
    const entries = await rt.catalog().catch(() => [])
    const ref = `${provider}/${model}`
    const entry = entries.find(item => item.ref === ref)
    return Array.isArray(entry?.input) && entry.input.includes('audio')
  }

  // Before a request reaches a hearing-incapable model, every audio block becomes
  // its transcription framing. Room sessions pass through: members read the group
  // as text their own way, as images do. The rewrite carries no audio blocks, so
  // it passes this listener untouched on its second pass — no loop.
  if (typeof ctx.on === 'function') {
    ctx.on('llm/stream', (options, next) => {
      const incoming = options.messages ?? []
      if (options.sessionId === undefined || rt.ownRequest?.(options) || !incoming.some(hasLiveAudio)) return next()
      return (async function* voiceAsTextOrPass() {
        await rt.load?.()
        if (rt.roomOf?.(options.sessionId) !== undefined || await hearsAudio(options.provider, options.model)) {
          yield* next()
          return
        }
        const readings = new Map()
        for (const message of incoming) {
          for (const block of message?.content ?? []) {
            if (block?.type !== 'audio') continue
            const id = String(block.attachment?.attachmentId)
            if (!readings.has(id)) readings.set(id, await voiceReading(block.attachment ?? {}, options.sessionId))
          }
        }
        const rewritten = incoming.map(message => (hasLiveAudio(message)
          ? { ...message, content: substituteVoice(message.content, readings) }
          : message))
        yield* ctx.llm.stream({ ...options, messages: rewritten })
      })()
    })
  }

  const api = { voiceReading, voiceMessageContent, voiceOffloadTargets, admitVoice, audioAsText, substituteVoice, hearsAudio, resolveVoiceAudio }
  if (typeof ctx.onDispose === 'function') ctx.onDispose(() => writing.catch(() => {}))
  return api
}
