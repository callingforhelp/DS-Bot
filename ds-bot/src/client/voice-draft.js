// The dictation-to-voice-message seam: dictation no longer discards its audio.
// The wave is packaged as a File and ridden through the same draft-attachment
// intake a manually attached file uses, so the sent message carries the audio
// and its transcription as one object — voice as a property of the message.
export function attachVoiceDraft({ wave, sessionId, actions, inputActions, addFiles }) {
  if (!(wave?.byteLength > 0)) return false
  let ids
  try {
    const file = new File([wave], `voice-message-${Date.now()}.wav`, { type: 'audio/wav' })
    if (addFiles) return addFiles([file])
    if (typeof actions?.restoreDraftFiles !== 'function' || typeof inputActions?.addAttachments !== 'function') return false
    ids = actions.restoreDraftFiles(sessionId, [file])
    if (!Array.isArray(ids) || ids.length === 0) return false
    if (inputActions.addAttachments(ids) !== false) return true
  } catch (error) {
    console.warn('[ds-bot] could not attach the recording', error)
  }
  if (ids?.length) actions.releaseDraftFiles?.(ids)
  return false
}
