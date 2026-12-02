// DSH file references omit the browser MIME, so audio recognition needs the
// same filename extension fallback every file surface already uses.
export const AUDIO_FILE_MIMES = {
  aac: 'audio/aac',
  amr: 'audio/amr',
  flac: 'audio/flac',
  m4a: 'audio/mp4',
  mp3: 'audio/mpeg',
  oga: 'audio/ogg',
  ogg: 'audio/ogg',
  opus: 'audio/opus',
  wav: 'audio/wav',
  wave: 'audio/wav',
  weba: 'audio/webm',
}

export function audioMimeOfName(name) {
  if (typeof name !== 'string') return undefined
  const extension = name.split(/[\\/]/).pop()?.split('.').pop()?.toLowerCase()
  return AUDIO_FILE_MIMES[extension]
}

export function audioMimeOf(file) {
  const declared = file?.mediaType ?? file?.mime ?? file?.mimeType
  if (typeof declared === 'string' && declared !== '') return declared.startsWith('audio/') ? declared : undefined
  return audioMimeOfName(file?.name)
}

export const isAudioFileAttachment = file => audioMimeOf(file) !== undefined
