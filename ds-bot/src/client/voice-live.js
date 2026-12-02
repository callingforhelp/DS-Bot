import { stripHeader } from './text.js'

export const MAX_COMMENTARY_CHARS = 1600
export const DEFAULT_SPEAK_IDLE_MS = 900

export function formatCommentary(text) {
  if (!text) return ''
  const plain = stripHeader(String(text))
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_`#>|~-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (plain.length <= MAX_COMMENTARY_CHARS) return plain
  return `${plain.slice(0, MAX_COMMENTARY_CHARS - 1).trimEnd()}…`
}

export function createCommentaryEvent(delegationId, text) {
  return {
    type: 'session.commentary.append',
    event_id: `evt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
    delegation_id: delegationId ?? null,
    content: formatCommentary(text),
  }
}

export function waitForIceGathering(pc, timeoutMs = 2000) {
  if (!pc || pc.iceGatheringState === 'complete') return Promise.resolve()
  return new Promise((resolve) => {
    let settled = false
    const done = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (typeof pc.removeEventListener === 'function') {
        pc.removeEventListener('icegatheringstatechange', onChange)
      } else if (pc.onicegatheringstatechange === onChange) {
        pc.onicegatheringstatechange = null
      }
      resolve()
    }
    const onChange = () => {
      if (pc.iceGatheringState === 'complete') done()
    }
    const timer = setTimeout(done, timeoutMs)
    if (typeof pc.addEventListener === 'function') {
      pc.addEventListener('icegatheringstatechange', onChange)
    } else {
      pc.onicegatheringstatechange = onChange
    }
  })
}

export async function openLiveVoiceSession({
  sessionId,
  model,
  voice,
  idleTimeoutS,
  vadThreshold,
  speakIdleMs = DEFAULT_SPEAK_IDLE_MS,
  delegationTranscriptWaitMs = 800,
  createSession,
  closeSession,
  onEvent,
  onPhase,
  onTranscript,
  onTranscriptCommit,
  onLevel,
  onDelegation,
  onError,
  onDiag,
  mediaDevices = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined,
  PeerConnection = globalThis.RTCPeerConnection,
  createAudioElement,
  AudioContextImpl = globalThis.AudioContext ?? globalThis.webkitAudioContext,
} = {}) {
  if (!mediaDevices?.getUserMedia || typeof PeerConnection !== 'function') {
    throw Object.assign(new Error('unavailable'), { kind: 'unavailable' })
  }
  if (typeof createSession !== 'function') {
    throw Object.assign(new Error('createSession is required'), { kind: 'unavailable' })
  }

  let stream
  try {
    stream = await mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: false,
    })
  } catch (error) {
    const kind = error?.name === 'NotAllowedError' || error?.name === 'PermissionDeniedError' ? 'blocked' : 'failed'
    throw Object.assign(new Error(kind), { kind, cause: error })
  }

  let closed = false
  let liveSessionId = null
  let currentPhase = 'connecting'
  let inputText = ''
  let outputText = ''
  // The raw speech-turn transcript for interruption classification, accumulated
  // independently of inputText: the display transcript's reset logic (beginUserTurn)
  // can cut a trailing delta down to a fragment, while the delegation's rawText
  // needs everything said since speech_started, reset only by the next speech.
  let rawInput = ''
  let rawInputDone = false
  let delegationHold = null
  let delegatedThisTurn = false
  let committedInput = false
  let committedOutput = false
  let speakingTimer = null
  let diagTimer = null
  let muted = false
  let maxLocalLevel = 0
  let lastLoggedEvent = ''
  let rafId = 0
  let audioEl = null
  let audioCtx = null
  let localAnalyser = null
  let remoteAnalyser = null
  let remoteSource = null
  let pc = null
  let dc = null

  const scheduleFrame = typeof requestAnimationFrame === 'function'
    ? requestAnimationFrame
    : (fn => setTimeout(fn, 16))
  const cancelFrame = typeof cancelAnimationFrame === 'function'
    ? cancelAnimationFrame
    : clearTimeout

  const setPhase = (next) => {
    currentPhase = next
    onPhase?.(next)
  }

  const clearSpeakingTimer = () => {
    if (speakingTimer) {
      clearTimeout(speakingTimer)
      speakingTimer = null
    }
  }

  const commitInput = () => {
    if (committedInput || delegatedThisTurn) return
    const text = inputText.trim()
    if (!text) return
    committedInput = true
    onTranscriptCommit?.({ role: 'user', text })
  }

  const commitOutput = () => {
    if (committedOutput || delegatedThisTurn) return
    const text = outputText.trim()
    if (!text) return
    committedOutput = true
    onTranscriptCommit?.({ role: 'assistant', text })
  }

  const finishOutput = () => {
    clearSpeakingTimer()
    commitOutput()
    if (currentPhase === 'speaking') setPhase('listening')
  }

  const scheduleFinishOutput = () => {
    clearSpeakingTimer()
    if (Number.isFinite(speakIdleMs) && speakIdleMs > 0) {
      speakingTimer = setTimeout(() => {
        speakingTimer = null
        if (!closed) finishOutput()
      }, speakIdleMs)
    }
  }

  const beginUserTurn = () => {
    if (currentPhase === 'speaking' || outputText !== '') {
      clearSpeakingTimer()
      commitOutput()
      outputText = ''
      committedOutput = false
    }
    if (committedInput || delegatedThisTurn) {
      inputText = ''
      committedInput = false
      delegatedThisTurn = false
      // A held delegation means the delta still belongs to the utterance being
      // classified; without one, input after a committed or delegated turn is a
      // new utterance in the delta-only event family and the raw transcript starts over.
      if (delegationHold === null) resetSpeechInput()
    }
  }

  // The delegation's query and rawText are read when the hold flushes, not when
  // the event lands: trailing transcript deltas that arrive during the wait still
  // reach the interruption classifier.
  const fireDelegation = (held) => {
    const payload = held.event.delegation?.query ?? held.event.delegation?.input ?? held.event.delegation?.prompt
    const query = typeof payload === 'string' && payload.trim() !== '' ? payload.trim() : rawInput.trim()
    onDelegation?.({ delegationId: held.delegationId, query, rawText: rawInput, event: held.event })
  }
  const clearDelegationHold = () => {
    if (delegationHold?.timer) clearTimeout(delegationHold.timer)
    delegationHold = null
  }
  const flushDelegation = () => {
    const held = delegationHold
    clearDelegationHold()
    if (held) fireDelegation(held)
  }
  const resetSpeechInput = () => {
    rawInput = ''
    rawInputDone = false
  }

  const cleanup = ({ notifyClose = true } = {}) => {
    if (closed) return
    closed = true
    clearSpeakingTimer()
    clearDelegationHold()
    if (diagTimer) {
      clearTimeout(diagTimer)
      diagTimer = null
    }
    if (rafId) {
      cancelFrame(rafId)
      rafId = 0
    }
    try { remoteSource?.disconnect?.() } catch {}
    remoteSource = null
    remoteAnalyser = null
    localAnalyser = null
    try { stream?.getTracks?.().forEach(track => track.stop()) } catch {}
    if (audioCtx) {
      void Promise.resolve(audioCtx.close?.()).catch(() => {})
      audioCtx = null
    }
    if (audioEl) {
      try { audioEl.pause?.() } catch {}
      try { audioEl.srcObject = null } catch {}
      try { audioEl.remove?.() } catch {}
      audioEl = null
    }
    try { dc?.close?.() } catch {}
    try { pc?.close?.() } catch {}
    onLevel?.(0)
    if (notifyClose && liveSessionId) {
      const id = liveSessionId
      liveSessionId = null
      void Promise.resolve(closeSession?.(id)).catch(() => {})
    }
  }

  try {
    let remoteData = null
    if (typeof AudioContextImpl === 'function') {
      try {
        audioCtx = new AudioContextImpl()
        void Promise.resolve(audioCtx.resume?.()).catch(() => {})
        localAnalyser = audioCtx.createAnalyser()
        localAnalyser.fftSize = 256
        audioCtx.createMediaStreamSource(stream).connect(localAnalyser)
      } catch {}
    }

    pc = new PeerConnection()
    for (const track of stream.getTracks()) {
      pc.addTrack(track, stream)
    }
    const micTrack = stream.getAudioTracks?.()[0] ?? stream.getTracks?.()[0]
    const micSettings = micTrack?.getSettings?.() ?? {}
    onDiag?.(`mic: label=${micTrack?.label ?? '?'} muted=${Boolean(micTrack?.muted)} ready=${micTrack?.readyState ?? '?'} sr=${micSettings.sampleRate ?? '?'} ctxRate=${audioCtx?.sampleRate ?? '?'} ctxState=${audioCtx?.state ?? '?'}`)

    dc = pc.createDataChannel('oai-events')
    dc.onopen = () => { if (!closed) onDiag?.('dc: open') }
    dc.onclose = () => { if (!closed) onDiag?.('dc: close') }

    pc.ontrack = (event) => {
      if (closed) return
      const remoteStream = event.streams?.[0] ?? (typeof MediaStream === 'function' && event.track ? new MediaStream([event.track]) : null)
      if (!remoteStream) return
      if (!audioEl) {
        if (typeof createAudioElement === 'function') {
          audioEl = createAudioElement()
        } else if (typeof document !== 'undefined') {
          audioEl = document.createElement('audio')
          audioEl.hidden = true
          document.body?.appendChild?.(audioEl)
        }
      }
      let routedViaAudioCtx = false
      if (audioCtx && typeof audioCtx.createMediaStreamSource === 'function') {
        try {
          try { remoteSource?.disconnect?.() } catch {}
          void Promise.resolve(audioCtx.resume?.()).catch(() => {})
          if (!remoteAnalyser) {
            remoteAnalyser = audioCtx.createAnalyser()
            remoteAnalyser.fftSize = 256
            remoteData = new Uint8Array(remoteAnalyser.frequencyBinCount)
          }
          remoteSource = audioCtx.createMediaStreamSource(remoteStream)
          remoteSource.connect(remoteAnalyser)
          if (audioCtx.destination) {
            remoteSource.connect(audioCtx.destination)
            routedViaAudioCtx = true
          }
        } catch {}
      }
      if (audioEl) {
        audioEl.autoplay = true
        audioEl.playsInline = true
        audioEl.muted = routedViaAudioCtx
        audioEl.srcObject = remoteStream
        void Promise.resolve(audioEl.play?.()).catch(() => {})
      }
    }

    pc.onconnectionstatechange = () => {
      if (closed) return
      onDiag?.(`pc: conn=${pc.connectionState} ice=${pc.iceConnectionState ?? '?'}`)
      if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
        onError?.('Voice connection lost')
      }
    }
    pc.oniceconnectionstatechange = () => {
      if (closed) return
      onDiag?.(`ice: ${pc.iceConnectionState}`)
    }

    dc.onmessage = (message) => {
      if (closed) return
      let event
      try {
        event = typeof message.data === 'string' ? JSON.parse(message.data) : message.data
      } catch {
        return
      }
      if (!event || typeof event !== 'object') return
      onEvent?.(event)
      if (!event.type?.endsWith('.delta') || lastLoggedEvent !== event.type) {
        lastLoggedEvent = String(event.type ?? '')
        onDiag?.(`event: ${lastLoggedEvent}`)
      }

      switch (event.type) {
        case 'session.started':
          setPhase('listening')
          break
        case 'session.paused':
          // Keep the microphone track active during Standby so speech wakes the model.
          clearSpeakingTimer()
          flushDelegation()
          commitInput()
          commitOutput()
          inputText = ''
          outputText = ''
          delegatedThisTurn = false
          committedInput = false
          committedOutput = false
          resetSpeechInput()
          setPhase('standby')
          break
        case 'session.resumed':
          setPhase('listening')
          break
        case 'input_audio_buffer.speech_started':
        case 'session.input_speech.started':
          clearSpeakingTimer()
          flushDelegation()
          commitOutput()
          inputText = ''
          outputText = ''
          delegatedThisTurn = false
          committedInput = false
          committedOutput = false
          resetSpeechInput()
          setPhase('listening')
          break
        case 'session.input_transcript.delta':
        case 'conversation.item.input_audio_transcription.delta':
          beginUserTurn()
          inputText += String(event.delta ?? '')
          rawInput += String(event.delta ?? '')
          rawInputDone = false
          onTranscript?.({ role: 'user', text: inputText })
          if (currentPhase !== 'listening') setPhase('listening')
          break
        case 'session.input_transcript.done':
          rawInputDone = true
          commitInput()
          flushDelegation()
          break
        case 'conversation.item.input_audio_transcription.completed':
          beginUserTurn()
          inputText = String(event.transcript ?? '')
          rawInput = String(event.transcript ?? '')
          rawInputDone = true
          onTranscript?.({ role: 'user', text: inputText })
          commitInput()
          flushDelegation()
          break
        case 'session.output_transcript.delta':
        case 'response.output_audio_transcript.delta':
        case 'response.audio_transcript.delta':
          commitInput()
          if (committedOutput) {
            outputText = ''
            committedOutput = false
          }
          outputText += String(event.delta ?? '')
          onTranscript?.({ role: 'assistant', text: outputText })
          setPhase('speaking')
          scheduleFinishOutput()
          break
        case 'session.output_transcript.done':
        case 'response.done':
          finishOutput()
          break
        case 'session.delegation.created': {
          clearSpeakingTimer()
          delegatedThisTurn = true
          flushDelegation()
          const delegationId = event.delegation?.id ?? event.delegation_id ?? null
          // The model hears the audio, so it can delegate before the separate
          // transcription pass finishes — and even before its first partial
          // transcript arrives. Hold the delegation briefly either way so the
          // classifier sees the control phrase when the service provides one.
          if (!rawInputDone && delegationTranscriptWaitMs > 0) {
            delegationHold = {
              delegationId,
              event,
              timer: setTimeout(() => { if (!closed) flushDelegation() }, delegationTranscriptWaitMs),
            }
          } else {
            fireDelegation({ delegationId, event })
          }
          break
        }
        case 'error':
          onError?.(event.error?.message ?? event.message ?? 'Voice session error')
          break
        default:
          break
      }
    }

    if (localAnalyser || typeof AudioContextImpl === 'function') {
      try {
        const localData = localAnalyser ? new Uint8Array(localAnalyser.frequencyBinCount) : null
        const measure = (analyser, buf) => {
          analyser.getByteTimeDomainData(buf)
          let sum = 0
          for (const value of buf) sum += ((value - 128) / 128) ** 2
          return Math.min(1, Math.sqrt(sum / buf.length) * 4)
        }
        let smooth = 0
        const tick = () => {
          if (closed) return
          const localLevel = !muted && localAnalyser && localData ? measure(localAnalyser, localData) : 0
          if (localLevel > maxLocalLevel) maxLocalLevel = localLevel
          const remoteLevel = remoteAnalyser && remoteData ? measure(remoteAnalyser, remoteData) : 0
          if (currentPhase === 'speaking' && remoteLevel > 0.03) {
            scheduleFinishOutput()
          }
          const activeLevel = currentPhase === 'standby'
            ? 0
            : currentPhase === 'speaking'
              ? Math.max(remoteLevel, localLevel)
              : localLevel
          smooth = smooth * 0.8 + activeLevel * 0.2
          onLevel?.(Math.round(smooth * 100) / 100)
          rafId = scheduleFrame(tick)
        }
        if (localAnalyser) tick()
      } catch {}
    }

    const offer = await pc.createOffer()
    await pc.setLocalDescription(offer)
    await waitForIceGathering(pc)

    const sdpOffer = pc.localDescription?.sdp ?? offer?.sdp
    const meta = await createSession({
      sessionId,
      sdp: sdpOffer,
      ...(model ? { model } : {}),
      ...(voice ? { voice } : {}),
      ...(idleTimeoutS !== undefined ? { idleTimeoutS } : {}),
      ...(vadThreshold !== undefined ? { vadThreshold } : {}),
      standby: true,
    })

    if (closed) {
      if (meta?.liveSessionId) void Promise.resolve(closeSession?.(meta.liveSessionId)).catch(() => {})
      throw new Error('Voice session closed during setup')
    }

    liveSessionId = meta.liveSessionId
    await pc.setRemoteDescription({ type: 'answer', sdp: meta.sdp })
    onDiag?.(`session: id=${liveSessionId} via=${meta.via ?? '?'} model=${meta.model ?? '?'}`)
    if (typeof pc.getStats === 'function' && typeof onDiag === 'function') {
      diagTimer = setTimeout(async () => {
        diagTimer = null
        if (closed) return
        try {
          let out = null, inp = null, src = null, pair = null
          for (const [, s] of await pc.getStats()) {
            if (s.type === 'outbound-rtp') out = `${s.packetsSent ?? 0}pkt/${s.bytesSent ?? 0}B`
            else if (s.type === 'inbound-rtp') inp = `${s.packetsReceived ?? 0}pkt/${s.bytesReceived ?? 0}B`
            else if (s.type === 'media-source') src = `lvl=${Number(s.audioLevel ?? 0).toFixed(4)},energy=${Number(s.totalAudioEnergy ?? 0).toFixed(4)}`
            else if (s.type === 'candidate-pair' && s.nominated) pair = s.state
          }
          onDiag(`stats(3s): pair=${pair ?? '?'} out=${out ?? '?'} in=${inp ?? '?'} src=${src ?? '?'} maxLocal=${maxLocalLevel.toFixed(3)}`)
        } catch {}
      }, 3000)
    }

    if (closed) {
      cleanup({ notifyClose: true })
      throw new Error('Voice session closed during setup')
    }

    const setMuted = (nextMuted) => {
      muted = Boolean(nextMuted)
      const tracks = typeof stream.getAudioTracks === 'function' ? stream.getAudioTracks() : stream.getTracks()
      for (const track of tracks) track.enabled = !muted
    }

    const sendEvent = (obj) => {
      if (closed || !dc || dc.readyState !== 'open') return false
      dc.send(JSON.stringify(obj))
      return true
    }

    const sendCommentary = (delegationId, text) => {
      const event = createCommentaryEvent(delegationId, text)
      if (!event.content) return false
      return sendEvent(event)
    }

    return {
      liveSessionId,
      meta,
      setMuted,
      sendEvent,
      sendCommentary,
      close: () => cleanup({ notifyClose: true }),
    }
  } catch (error) {
    cleanup({ notifyClose: true })
    throw error
  }
}
