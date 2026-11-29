// The dictation-to-voice-message seam: dictation no longer discards its audio.
// The wave is packaged as a File and ridden through the same draft-attachment
// intake a manually attached file uses, so the sent message carries the audio
// and its transcription as one object — voice as a property of the message.
export function attachVoiceDraft({ wave, sessionId, actions, inputActions }) {
  if (!(wave?.byteLength > 0)) return false
  if (typeof actions?.restoreDraftFiles !== 'function' || typeof inputActions?.addAttachments !== 'function') return false
  const file = new File([wave], `voice-message-${Date.now()}.wav`, { type: 'audio/wav' })
  // createDrafts reads .type on the item itself: the intake takes raw Files,
  // the same shape the draft-keeper restore flow passes.
  const ids = actions.restoreDraftFiles(sessionId, [file])
  if (!Array.isArray(ids) || ids.length === 0) return false
  inputActions.addAttachments(ids)
  return true
}
