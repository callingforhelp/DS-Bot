// Audio file recognition shared by the host and the client. DSH file
// references are durable but intentionally small: after restart they carry the
// sanitized filename and byte length, not the browser File's media type.
const AUDIO_MIME_BY_EXTENSION = {
  aac: 'audio/aac',
  amr: 'audio/amr',
  flac: 'audio/flac',
  m4a: 'audio/mp4',
  mp3: 'audio/mpeg',
  oga: 'audio/ogg',
  ogg: 'audio/ogg',
  opus: 'audio/ogg',
  wav: 'audio/wav',
  wave: 'audio/wav',
  weba: 'audio/webm',
}

export function audioMediaType(name) {
  const clean = String(name ?? '').split(/[\\/]/).pop()?.toLowerCase() ?? ''
  const extension = clean.includes('.') ? clean.split('.').pop() : ''
  return Object.hasOwn(AUDIO_MIME_BY_EXTENSION, extension) ? AUDIO_MIME_BY_EXTENSION[extension] : undefined
}

export function audioMimeOf(file) {
  const declared = file?.mediaType ?? file?.mime ?? file?.mimeType
  if (typeof declared === 'string' && declared !== '') return declared.startsWith('audio/') ? declared : undefined
  return audioMediaType(file?.name)
}

export function isAudioFile(file) {
  return audioMimeOf(file) !== undefined
}
