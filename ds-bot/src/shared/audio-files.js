// Audio file recognition shared by the host and the client. DSH file
// references are durable but intentionally small: after restart they carry the
// sanitized filename and byte length, not the browser File's media type.
const AUDIO_MIME_BY_EXTENSION = {
  wav: 'audio/wav',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  weba: 'audio/webm',
  flac: 'audio/flac',
}

export function audioMediaType(name) {
  const clean = String(name ?? '').split(/[\\/]/).pop()?.toLowerCase() ?? ''
  const extension = clean.includes('.') ? clean.split('.').pop() : ''
  return AUDIO_MIME_BY_EXTENSION[extension]
}

export function isAudioFile(file) {
  if (typeof file?.mediaType === 'string') return file.mediaType.startsWith('audio/')
  if (typeof file?.mime === 'string') return file.mime.startsWith('audio/')
  if (typeof file?.mimeType === 'string') return file.mimeType.startsWith('audio/')
  return audioMediaType(file?.name) !== undefined
}
