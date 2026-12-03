import { createElement as h, useEffect, useRef, useState } from 'react'
import { stripHeader } from './text.js'
import { MicIcon, CloseIcon, ExpandIcon, CollapseIcon } from './icons.js'
import { BotMark, RoomAvatar } from './mark.js'
import { speechApi, useDictation } from './composer.js'
import { Shimmer } from './cells.js'
import { useEscape } from './overlay-hooks.js'
import { t } from './i18n.js'
import { base64Of, openCapture, preparationStep, speechCatalog, transcribeWave, turnDetector } from './speech.js'
import { createSpeechPlayer, replyVoice, settleSpeech } from './speech-playback.js'
import { openLiveVoiceSession } from './voice-live.js'
import { runtimeOf } from './runtime-pill.js'

// Voice chat: defaults to OpenAI GPT-Live 1.1 WebRTC (with Standby and client
// delegation to DS Bot) across both Local and Cloud bots, falling back to DSH's
// Voice Input plugin or browser speech recognition/synthesis (or DeepSeek TTS)
// when unavailable.
const plainSpeech = text => stripHeader(text).replace(/```[\s\S]*?```/g, ' ').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*_`#>|~-]+/g, ' ').replace(/\s+/g, ' ').trim()
const VOICE_LABELS = {
  connecting: 'Connecting…', listening: 'Listening', thinking: 'Thinking', speaking: 'Speaking', standby: 'Standby', paused: 'Paused',
  setup: 'Voice input needs its speech model', preparing: 'Preparing voice input…',
  unsupported: 'Voice chat is not available in this browser',
}
const CAPTURE_NOTES = { blocked: 'Microphone access is blocked', unavailable: 'Voice chat is not available in this browser', 'too-long': 'That was too long to recognize', service: "Couldn't reach the speech service" }

// One utterance: finish the recording, transcribe it, submit the text.
// isCurrent() is the pane's turn guard — a pause, close or session switch that
// ran since the recording began makes a late transcript drop instead of
// submitting to a Session the pane left. `ctl` is the shared transcription
// slot: the abort that pause/close/unmount sends lands on it, and only the
// utterance that installed it may clear it.
export async function transcribeUtterance({ speech, catalog, capture, isCurrent, ctl, submit, resume, fail }) {
  const controller = new AbortController()
  try {
    const wave = await capture.finish(catalog.maxDurationSeconds)
    if (!wave || !isCurrent() || controller.signal.aborted) { if (isCurrent()) resume(); return }
    ctl.current = controller
    const text = await transcribeWave(speech, catalog, wave, controller.signal)
    if (!isCurrent() || controller.signal.aborted) return
    if (text) submit(text, wave)
    else resume()
  } catch (error) {
    if (!isCurrent() || controller.signal.aborted) return
    fail(error)
  } finally {
    if (ctl.current === controller) ctl.current = null
  }
}

export async function prepareVoiceMessage({ actions, sessionId, text }) {
  let finalText = text.trim()
  let refineFailed = false
  if (finalText !== '' && typeof actions.voiceRefine === 'function') {
    try {
      const refined = await actions.voiceRefine(sessionId, finalText)
      const refinedText = typeof refined === 'string' ? refined : refined?.text
      if (typeof refinedText === 'string' && refinedText.trim() !== '') finalText = refinedText.trim()
    } catch {
      refineFailed = true
      void actions.voiceDiag?.(sessionId, 'voice refinement failed; raw transcript used', 'error')
    }
  }
  return { text: finalText, refineFailed }
}

// Voice-mode utterances use the same first-class shape as composer dictation:
// the transcript is the message text and the recording rides as a WAV file.
// If the host cannot stage files, the words still send and the pane says what
// was lost instead of dropping the whole utterance.
export async function sendVoiceMessage({ actions, sessionId, text, wave, requestId, voiceInterruption = false, voiceInterruptionText }) {
  const files = []
  if (wave?.byteLength > 0 && typeof actions.stageFile === 'function') {
    try {
      const staged = await actions.stageFile(`voice-message-${Date.now()}.wav`, base64Of(wave), 'audio/wav')
      const id = typeof staged === 'string' ? staged : staged?.id
      if (typeof id !== 'string' || id === '') throw new Error('the host returned no staged file id')
      files.push(id)
    } catch (error) {
      void actions.voiceDiag?.(sessionId, `voice attachment unavailable; transcript sent without audio: ${error?.message ?? error}`, 'error')
      actions.notice?.(t('Audio unavailable'))
    }
  }
  return actions.send(sessionId, text, {
    files,
    ...(typeof requestId === 'string' && requestId.trim() !== '' ? { requestId: requestId.trim() } : {}),
    ...(voiceInterruption === true ? { voiceInterruption: true } : {}),
    ...(voiceInterruption === true && typeof voiceInterruptionText === 'string' && voiceInterruptionText.trim() !== '' ? { voiceInterruptionText } : {}),
  })
}

// Reads the reply until it lands, then consumes it once. The chat target can
// publish synchronously inside `watch`, before it returns the disposer, so the
// consumed flag — not the disposer — is what stops a second pass: a reply
// already spoken is never spoken again.
export function watchReply(read, watch, consume) {
  let off = () => {}
  let consumed = false
  const attempt = () => {
    if (consumed) return
    const text = read()
    if (text === undefined) return
    consumed = true
    off()
    consume(text)
  }
  off = watch(attempt)
  attempt()
  return () => { consumed = true; off() }
}

// Waits first for the utterance's durable prompt identity to enter a turn,
// then for that exact turn's closing reply. Steering and queueing both use the
// same rpc identity, so a queued utterance cannot accidentally consume the
// reply to the turn it was waiting behind.
export function watchVoiceReply(readTurn, readReply, watch, consume) {
  let off = () => {}
  let consumed = false
  let turn
  const attempt = () => {
    if (consumed) return
    if (turn === undefined) {
      const found = readTurn()
      if (found === undefined) return
      turn = found
    }
    const text = readReply(turn)
    if (text === undefined) return
    consumed = true
    off()
    consume(text)
  }
  off = watch(attempt)
  if (consumed) off()
  else attempt()
  return () => { consumed = true; off() }
}

const voiceRequestId = () => globalThis.crypto?.randomUUID?.() ?? `voice-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`

function useMicLevel(enabled, targetRef) {
  useEffect(() => {
    if (!enabled || !navigator.mediaDevices?.getUserMedia) return undefined
    let stream = null
    let audio = null
    let frame = 0
    let stopped = false
    let lastLevel = ''
    const write = (value) => {
      const next = String(value)
      if (next === lastLevel) return
      lastLevel = next
      targetRef.current?.style.setProperty('--bt-level', next)
    }
    navigator.mediaDevices.getUserMedia({ audio: true }).then((media) => {
      if (stopped) { media.getTracks().forEach(track => track.stop()); return }
      stream = media
      try {
        audio = new AudioContext()
        const analyser = audio.createAnalyser()
        analyser.fftSize = 256
        audio.createMediaStreamSource(media).connect(analyser)
        const data = new Uint8Array(analyser.frequencyBinCount)
        let smooth = 0
        const tick = () => {
          analyser.getByteTimeDomainData(data)
          let sum = 0
          for (const value of data) sum += ((value - 128) / 128) ** 2
          smooth = smooth * 0.8 + Math.min(1, Math.sqrt(sum / data.length) * 4) * 0.2
          write(Math.round(smooth * 100) / 100)
          frame = requestAnimationFrame(tick)
        }
        tick()
      } catch {
        stream.getTracks().forEach(track => track.stop())
        stream = null
        void audio?.close().catch(() => {})
        audio = null
      }
    }).catch(() => {})
    return () => {
      stopped = true
      cancelAnimationFrame(frame)
      stream?.getTracks().forEach(track => track.stop())
      void audio?.close().catch(() => {})
      write(0)
    }
  }, [enabled])
}

export function VoiceMode({ sessionId, paneLeft = 0, panelShown = false, panelOverlay = false, onOwnConversation = true, paneRight, roster, actions }) {
  const bot = roster.byId[sessionId]
  const room = roster.roomsById[sessionId]
  const name = bot?.name ?? room?.name ?? t('Bot')
  const runtime = runtimeOf(roster, sessionId)
  // The Voice Input plugin's Remote, read once: the engine does not change mid-chat.
  const [speech] = useState(() => actions.speech())
  const hasVoiceStatus = typeof actions.voiceStatus === 'function'
  const [engine, setEngine] = useState(() => (hasVoiceStatus ? 'probing' : 'legacy'))
  const [liveMeta, setLiveMeta] = useState(null)
  const [phase, setPhase] = useState(() => (hasVoiceStatus ? 'starting' : (speech ? 'starting' : speechApi() ? 'listening' : 'unsupported')))
  const [catalog, setCatalog] = useState(null)
  const [heard, setHeard] = useState('')
  const [said, setSaid] = useState('')
  const [note, setNote] = useState('')
  const [queuedDelivery, setQueuedDelivery] = useState(false)
  const [cycle, setCycle] = useState(0)
  const [liveAttempt, setLiveAttempt] = useState(0)
  const [expanded, setExpanded] = useState(false)
  const [composerOffset, setComposerOffset] = useState(0)
  const orbRef = useRef(null)
  const compactWrapRef = useRef(null)
  const compactBarRef = useRef(null)
  const toggleFocusRef = useRef(null)
  const restoreToggleFocus = useRef(false)
  const waiting = useRef(null)
  const [replyWait, setReplyWait] = useState(null)
  const liveRef = useRef(null)
  const pendingDelegation = useRef(null)
  const prevLocation = useRef(runtime.location)
  // The voice pref is read when a reply is spoken, not when the pane mounted:
  // the thinking effect does not re-run on a roster poll.
  const prefs = useRef(roster.prefs)
  prefs.current = roster.prefs
  // Bumped on pause and close, so a transcript that arrives later is dropped.
  const turn = useRef(0)
  // The cloud speaker's player: one per pane, lazily made on the first reply
  // spoken through the TTS endpoint.
  const player = useRef(null)
  // The in-flight transcription's controller: pause, close and unmount abort it
  // so a late transcript neither submits to a Session the pane left nor keeps a
  // paid request running. A normal listen→transcribe cycle clears it itself;
  // the effect's own cleanup must not abort the transcription it started.
  const transcribeCtl = useRef(null)
  // Which cloud speech owns 'speaking': a say replaced or stopped resolves late
  // and must not touch the phase or write a note under a newer speech.
  const speechSeq = useRef(0)
  const stopSpeech = () => {
    speechSeq.current += 1
    window.speechSynthesis?.cancel()
    player.current?.stop()
  }
  const close = () => {
    if (typeof document !== 'undefined' && document.body) {
      if (document.body.dataset.btVoice === 'compact') delete document.body.dataset.btVoice
      if (document.body.dataset.btVoiceBar === 'compact') delete document.body.dataset.btVoiceBar
      if (document.body.dataset.btVoiceAway === 'compact') delete document.body.dataset.btVoiceAway
      document.body.style.removeProperty('--bt-voice-clearance')
      document.body.style.removeProperty('--bt-voice-away-h')
    }
    turn.current += 1
    liveRef.current?.close()
    liveRef.current = null
    pendingDelegation.current = null
    transcribeCtl.current?.abort()
    stopSpeech()
    actions.closeVoice()
  }
  useEscape(close, expanded)
  useEffect(() => {
    if (!restoreToggleFocus.current) return undefined
    restoreToggleFocus.current = false
    const button = toggleFocusRef.current
    if (typeof button?.focus === 'function') button.focus({ preventScroll: true })
    return undefined
  }, [expanded])
  useEffect(() => {
    if (typeof document === 'undefined' || !document.body) return undefined
    const body = document.body
    const clearVars = () => {
      body.style.removeProperty('--bt-voice-clearance')
      body.style.removeProperty('--bt-voice-away-h')
    }
    if (expanded) {
      delete body.dataset.btVoiceBar
      delete body.dataset.btVoice
      delete body.dataset.btVoiceAway
      clearVars()
      return undefined
    }
    body.dataset.btVoiceBar = 'compact'
    if (onOwnConversation) {
      body.dataset.btVoice = 'compact'
      delete body.dataset.btVoiceAway
    } else {
      delete body.dataset.btVoice
      if (panelOverlay) delete body.dataset.btVoiceAway
      else body.dataset.btVoiceAway = 'compact'
    }
    const syncBarMetrics = () => {
      const barHeight = Math.round(compactBarRef.current?.getBoundingClientRect?.().height ?? 0)
      if (barHeight > 0) body.style.setProperty('--bt-voice-clearance', `${Math.max(88, barHeight + 32)}px`)
      else body.style.removeProperty('--bt-voice-clearance')
      if (!onOwnConversation && !panelOverlay) {
        const effectiveBar = barHeight > 0 ? barHeight : 56
        body.style.setProperty('--bt-voice-away-h', `${effectiveBar + 16}px`)
      } else {
        body.style.removeProperty('--bt-voice-away-h')
      }
    }
    syncBarMetrics()
    const resizeObs = typeof ResizeObserver === 'function' ? new ResizeObserver(syncBarMetrics) : null
    if (compactBarRef.current) resizeObs?.observe(compactBarRef.current)
    return () => {
      resizeObs?.disconnect()
      if (body.dataset.btVoiceBar === 'compact') delete body.dataset.btVoiceBar
      if (body.dataset.btVoice === 'compact') delete body.dataset.btVoice
      if (body.dataset.btVoiceAway === 'compact') delete body.dataset.btVoiceAway
      clearVars()
    }
  }, [expanded, onOwnConversation, panelOverlay])
  useEffect(() => {
    if (expanded || onOwnConversation || panelOverlay || typeof document === 'undefined') {
      setComposerOffset(0)
      return undefined
    }
    let last = -1
    let observedSeat = null
    const resizeObs = typeof ResizeObserver === 'function'
      ? new ResizeObserver(() => readOffset())
      : null
    const readOffset = () => {
      // A retained-but-hidden conversation can still own the first card in the document, so prefer a laid-out one.
      const cards = Array.from(document.querySelectorAll('[data-composer-card]'))
      const card = cards.find((el) => (el.getBoundingClientRect?.().height ?? 0) > 0) ?? cards[0] ?? null
      // The seat wraps the whole composer stack, including queued-message and long-paste controls above the input.
      // Measuring the input's own root would let the bar cover those controls, so prefer the seat.
      const seat = card?.closest('[data-composer-seat]')
        ?? Array.from(document.querySelectorAll('[data-composer-seat]')).find((el) => (el.getBoundingClientRect?.().height ?? 0) > 0)
        ?? card?.closest('[class*="_root"]')
        ?? card
        ?? null
      if (seat !== observedSeat) {
        resizeObs?.disconnect()
        observedSeat = seat
        if (seat) resizeObs?.observe(seat)
      }
      const height = seat ? Math.round(seat.getBoundingClientRect?.().height ?? 0) : 0
      const next = seat ? (height > 0 ? height : 76) : 0
      if (next !== last) { last = next; setComposerOffset(next) }
    }
    readOffset()
    const mutObs = typeof MutationObserver === 'function' && document.body
      ? new MutationObserver(readOffset)
      : null
    mutObs?.observe(document.body, { childList: true, subtree: true })
    return () => {
      resizeObs?.disconnect()
      mutObs?.disconnect()
    }
  }, [expanded, onOwnConversation, panelOverlay])
  useEffect(() => {
    const wrap = compactWrapRef.current
    if (!wrap || expanded || !panelShown || panelOverlay || paneRight !== undefined || typeof document === 'undefined') {
      wrap?.style.removeProperty('--bt-panel-w')
      wrap?.removeAttribute('data-dragging')
      return undefined
    }
    let observedPanel = null
    let resizeObs = null
    let attrObs = null
    const syncWidth = () => {
      const panel = document.querySelector('.bt-panel:not([data-leaving]):not([data-overlay])')
      if (!panel) {
        wrap.style.removeProperty('--bt-panel-w')
        wrap.removeAttribute('data-dragging')
        return
      }
      if (panel.hasAttribute('data-dragging')) wrap.setAttribute('data-dragging', '')
      else wrap.removeAttribute('data-dragging')
      const inlineWidth = panel.style.width.trim()
      const rectWidth = Math.round(panel.getBoundingClientRect?.().width ?? 0)
      const varWidth = panel.style.getPropertyValue('--bt-panel-w').trim()
      const next = inlineWidth || (rectWidth > 0 ? `${rectWidth}px` : varWidth)
      if (next) wrap.style.setProperty('--bt-panel-w', next)
      else wrap.style.removeProperty('--bt-panel-w')
    }
    const attach = () => {
      const panel = document.querySelector('.bt-panel:not([data-leaving]):not([data-overlay])')
      if (panel !== observedPanel) {
        resizeObs?.disconnect()
        attrObs?.disconnect()
        observedPanel = panel
        if (panel) {
          if (typeof ResizeObserver === 'function') {
            resizeObs = new ResizeObserver(syncWidth)
            resizeObs.observe(panel)
          }
          if (typeof MutationObserver === 'function') {
            attrObs = new MutationObserver(syncWidth)
            attrObs.observe(panel, { attributes: true, attributeFilter: ['style', 'data-dragging', 'data-leaving', 'data-overlay'] })
          }
        }
      }
      syncWidth()
    }
    attach()
    const bodyObs = typeof MutationObserver === 'function' && document.body
      ? new MutationObserver(attach)
      : null
    bodyObs?.observe(document.body, { childList: true })
    return () => {
      bodyObs?.disconnect()
      resizeObs?.disconnect()
      attrObs?.disconnect()
      wrap.style.removeProperty('--bt-panel-w')
      wrap.removeAttribute('data-dragging')
    }
  }, [expanded, panelShown, panelOverlay, paneRight])
  const submit = (text, wave, controlText) => {
    const raw = text.trim()
    const interruptionText = typeof controlText === 'string' && controlText.trim() !== '' ? controlText.trim() : raw
    setHeard(raw)
    setQueuedDelivery(false)
    setPhase('thinking')
    const requestId = voiceRequestId()
    const pending = { requestId }
    waiting.current = pending
    setReplyWait(null)
    void (async () => {
      const prepared = await prepareVoiceMessage({ actions, sessionId, text: raw })
      if (waiting.current === pending && prepared.text !== raw) setHeard(prepared.text)
      const sent = await sendVoiceMessage({ actions, sessionId, text: prepared.text, wave, requestId, voiceInterruption: true, voiceInterruptionText: interruptionText })
      if (waiting.current !== pending) return
      // The host decides queue vs steer with the authoritative agent state. A
      // queued utterance can wait indefinitely, so that state must outlive the
      // transient note timeout instead of decaying back to a misleading "Thinking".
      if (sent?.delivery === 'steered') setNote(t('Interrupting…'))
      else if (sent?.delivery === 'queued') setQueuedDelivery(true)
      waiting.current = { requestId, sessionId: sent?.sessionId ?? sessionId }
      setReplyWait(waiting.current)
    })().catch(() => {
      if (waiting.current !== pending) return
      waiting.current = null
      setReplyWait(null)
      setQueuedDelivery(false)
      setPhase('listening')
    })
  }
  const dictation = useDictation((text, final) => {
    setHeard(text)
    if (!final) return
    dictation.stop()
    submit(text)
  })
  useEffect(() => {
    if (!hasVoiceStatus) return undefined
    let alive = true
    const canWebRtc = typeof RTCPeerConnection === 'function' && Boolean(navigator.mediaDevices?.getUserMedia)
    void Promise.resolve(actions.voiceStatus(sessionId)).then((status) => {
      if (!alive) return
      if (status?.available === true && canWebRtc) {
        setLiveMeta(status)
        setEngine('live')
        setPhase('connecting')
      } else {
        setEngine('legacy')
        setPhase(speech ? 'starting' : speechApi() ? 'listening' : 'unsupported')
      }
    }, () => {
      if (!alive) return
      setEngine('legacy')
      setPhase(speech ? 'starting' : speechApi() ? 'listening' : 'unsupported')
    })
    return () => { alive = false }
  }, [sessionId])
  useEffect(() => {
    if (engine !== 'live') return undefined
    let disposed = false
    setNote('')
    setPhase('connecting')
    void openLiveVoiceSession({
      sessionId,
      model: liveMeta?.model,
      voice: liveMeta?.defaultVoice,
      idleTimeoutS: liveMeta?.standby?.idleTimeoutS,
      vadThreshold: liveMeta?.standby?.vadThreshold,
      createSession: actions.voiceSessionCreate,
      closeSession: actions.voiceSessionClose,
      onPhase: (next) => {
        if (disposed) return
        if (next === 'standby') setHeard('')
        setPhase((curr) => {
          if (curr === 'paused') return curr
          if (next === 'listening' && waiting.current !== null) return 'thinking'
          return next
        })
      },
      onTranscript: ({ role, text }) => {
        if (disposed) return
        if (role === 'user') setHeard(text)
        else setSaid(text)
      },
      onTranscriptCommit: ({ role, text }) => {
        if (disposed || !text) return
        void actions.voiceTranscriptAppend?.(sessionId, role, text)
      },
      onLevel: (value) => { if (!disposed) orbRef.current?.style.setProperty('--bt-level', String(value)) },
      onDelegation: ({ delegationId, query, rawText }) => {
        if (disposed || !query) return
        pendingDelegation.current = delegationId ?? null
        submit(query, undefined, rawText)
      },
      onDiag: text => void actions.voiceDiag?.(sessionId, text, 'info'),
      onError: (msg) => {
        if (disposed) return
        const text = typeof msg === 'string' && msg ? msg : t("Couldn't connect voice session")
        void actions.voiceDiag?.(sessionId, text, 'error')
        setNote(text)
        setPhase('paused')
      },
    }).then((session) => {
      if (disposed) { session.close(); return }
      liveRef.current = session
      setLiveMeta(session.meta ?? liveMeta)
    }).catch((error) => {
      if (disposed) return
      const msg = error?.kind === 'blocked'
        ? t(CAPTURE_NOTES.blocked)
        : error?.kind === 'unavailable'
          ? t(CAPTURE_NOTES.unavailable)
          : (error?.message || t("Couldn't connect voice session"))
      void actions.voiceDiag?.(sessionId, msg, 'error')
      setNote(msg)
      setPhase('paused')
    })
    return () => {
      disposed = true
      const current = liveRef.current
      liveRef.current = null
      pendingDelegation.current = null
      current?.close()
    }
  }, [engine, sessionId, liveAttempt])
  useEffect(() => {
    if (engine !== 'live') {
      prevLocation.current = runtime.location
      return
    }
    if (prevLocation.current === runtime.location) return
    prevLocation.current = runtime.location
    liveRef.current?.sendEvent({
      type: 'session.instructions.append',
      event_id: `evt_${Date.now().toString(36)}`,
      delegation_id: null,
      content: runtime.location === 'cloud'
        ? `Runtime update: this Bot is now handed off to Cloud machine "${runtime.machineName ?? runtime.machineId ?? 'AWS'}".`
        : 'Runtime update: this Bot is now running back on the Local machine.',
    })
  }, [engine, runtime.location, runtime.machineId, runtime.machineName])
  useEffect(() => {
    if (!note || (engine === 'live' && phase === 'paused' && !liveRef.current)) return undefined
    const timer = setTimeout(() => setNote(''), 2600)
    return () => clearTimeout(timer)
  }, [note, engine, phase])
  useEffect(() => {
    if (engine !== 'legacy' || !speech) return undefined
    let live = true
    speechCatalog(speech).then(({ catalog: next, usable }) => {
      if (!live) return
      setCatalog(next)
      setPhase(usable ? 'listening' : 'setup')
    }, () => { if (live) setPhase('setup') })
    return () => { live = false }
  }, [engine, speech])
  const listen = phase === 'listening'
  useEffect(() => {
    if (engine !== 'legacy' || speech || !listen || dictation.listening) return undefined
    const timer = setTimeout(() => {
      const started = dictation.start({
        continuous: false,
        onEnd: () => {},
        onError: (code) => {
          if (code === 'not-allowed' || code === 'service-not-allowed' || code === 'audio-capture') {
            setNote(t(CAPTURE_NOTES.blocked))
            setPhase('paused')
          }
        },
      })
      if (!started) setPhase('paused')
    }, 250)
    return () => clearTimeout(timer)
  }, [engine, listen, dictation.listening])
  // Recognition stops on silence; keep listening until the user pauses or ends.
  useEffect(() => {
    if (engine === 'legacy' && phase !== 'listening') dictation.stop()
  }, [engine, phase])
  // The plugin's recognizer: record one utterance, end it after a pause, transcribe it.
  useEffect(() => {
    if (engine !== 'legacy' || !speech || !catalog || !listen) return undefined
    const own = turn.current
    let capture = null
    let frame = 0
    let stopped = false
    let smooth = 0
    const detect = turnDetector()
    const limit = Math.max(1, catalog.maxDurationSeconds - 1) * 1000
    let lastLevel = ''
    const writeLevel = (value) => {
      const next = String(value)
      if (next === lastLevel) return
      lastLevel = next
      orbRef.current?.style.setProperty('--bt-level', next)
    }
    const finish = (current) => {
      setPhase('transcribing')
      void transcribeUtterance({
        speech, catalog, capture: current,
        isCurrent: () => turn.current === own,
        ctl: transcribeCtl,
        submit,
        resume: () => setPhase('listening'),
        fail: (error) => {
          setNote(t(CAPTURE_NOTES[error?.kind] ?? "Couldn't hear that"))
          setPhase('listening')
        },
      })
    }
    openCapture().then((opened) => {
      if (stopped) { opened.cancel(); return }
      capture = opened
      const began = performance.now()
      const tick = () => {
        const now = performance.now()
        const level = capture.level()
        smooth = smooth * 0.8 + level * 0.2
        writeLevel(Math.round(smooth * 100) / 100)
        const state = detect(level, now)
        if (state === 'done' || (state === 'speech' && now - began >= limit)) {
          const current = capture
          capture = null
          writeLevel(0)
          void finish(current)
          return
        }
        // Nothing said for a whole recording: start a fresh one.
        if (state === 'waiting' && now - began >= limit) { setCycle(value => value + 1); return }
        frame = requestAnimationFrame(tick)
      }
      tick()
    }, (error) => {
      if (stopped) return
      setNote(t(CAPTURE_NOTES[error?.kind] ?? "Couldn't hear that"))
      setPhase('paused')
    })
    return () => {
      stopped = true
      cancelAnimationFrame(frame)
      capture?.cancel()
      writeLevel(0)
    }
  }, [engine, speech, catalog, listen, cycle])
  useEffect(() => {
    if ((engine !== 'live' && phase !== 'thinking') || replyWait?.requestId === undefined) return undefined
    const clearWaiting = () => {
      waiting.current = null
      setReplyWait(null)
    }
    const speak = (text) => {
      clearWaiting()
      if (engine === 'live' && liveRef.current) {
        const delegationId = pendingDelegation.current
        pendingDelegation.current = null
        setHeard('')
        setPhase(curr => (curr === 'paused' ? curr : 'listening'))
        liveRef.current.sendCommentary(delegationId, text)
        return
      }
      const spoken = plainSpeech(text)
      setSaid(spoken)
      setHeard('')
      if (!spoken) { setPhase('listening'); return }
      // The cloud voice does not need speechSynthesis, and a failure comes back
      // as a note — the reply text is never read as an error and nothing plays.
      const cloud = typeof actions.synthesizeSpeech === 'function' ? replyVoice(prefs.current) : null
      if (cloud) {
        // A reply spoken by the other engine (the pref changed between replies)
        // must not overlap this one.
        window.speechSynthesis?.cancel()
        // The channel takes the whole request body; the player calls per chunk.
        player.current ??= createSpeechPlayer((text, voice, signal) => actions.synthesizeSpeech({ text, voice }, signal))
        const own = ++speechSeq.current
        setPhase('speaking')
        void settleSpeech(player.current.say(spoken, cloud), () => speechSeq.current === own, {
          failed: () => setNote(t("Couldn't read the reply")),
          done: () => setPhase(current => (current === 'speaking' ? 'listening' : current)),
        })
        return
      }
      if (!window.speechSynthesis) { setPhase('listening'); return }
      // Switching to the system engine makes any cloud say still out stale.
      speechSeq.current += 1
      player.current?.stop()
      const utterance = new SpeechSynthesisUtterance(spoken)
      utterance.lang = /[\u3400-\u9fff]/.test(spoken) ? 'zh-CN' : 'en-US'
      utterance.onend = () => setPhase(current => (current === 'speaking' ? 'listening' : current))
      utterance.onerror = utterance.onend
      setPhase('speaking')
      window.speechSynthesis.cancel()
      window.speechSynthesis.speak(utterance)
    }
    // The exact prompt rpc first identifies the turn (the same turn for a
    // steer, or the later claimed turn for a queue). The full closing text can
    // still trail the turn boundary, so the chat view's own changes drive both reads.
    const replySession = replyWait.sessionId
    return watchVoiceReply(
      () => actions.turnForRequest?.(replySession, replyWait.requestId),
      turn => actions.closingReply(replySession, turn),
      listener => (actions.watchVoiceTurns ?? actions.watchTurns)(replySession, listener),
      (text) => {
        if (waiting.current !== replyWait) return
        setQueuedDelivery(false)
        if (text === null) {
          clearWaiting()
          pendingDelegation.current = null
          setPhase('listening')
          return
        }
        speak(text)
      })
  }, [phase, replyWait, engine])
  // Unmount (close, or the pane's key moving to another Session) invalidates
  // every pending completion before it settles: the late transcript drops and
  // the say's then is stale before its state writes would land.
  useEffect(() => () => { waiting.current = null; turn.current += 1; transcribeCtl.current?.abort(); stopSpeech() }, [])
  useMicLevel(engine === 'legacy' && !speech && phase === 'listening' && dictation.listening, orbRef)
  const markState = phase === 'thinking' || phase === 'transcribing' || phase === 'connecting' ? 'thinking' : phase === 'speaking' ? 'sending' : 'idle'
  const blocked = phase === 'unsupported' || phase === 'setup' || phase === 'starting' || phase === 'preparing' || phase === 'connecting'
  const togglePause = () => {
    if (engine === 'live') {
      if (phase === 'paused') {
        if (!liveRef.current) {
          setLiveAttempt(n => n + 1)
          return
        }
        liveRef.current.setMuted(false)
        setPhase('listening')
      } else {
        liveRef.current?.setMuted(true)
        setPhase('paused')
      }
      return
    }
    if (phase === 'paused') { setPhase('listening'); return }
    turn.current += 1
    transcribeCtl.current?.abort()
    stopSpeech()
    setPhase('paused')
  }
  // A 'preparing' phase follows the speech Remote's own catalog until the
  // provider is usable; the plugin-manager path navigates away instead.
  useEffect(() => {
    if (engine !== 'legacy' || phase !== 'preparing' || !speech) return undefined
    let stopped = false
    let timer
    const tick = async () => {
      try {
        const { catalog: next } = await speechCatalog(speech)
        if (stopped) return
        setCatalog(next)
        const step = preparationStep(next)
        if (step.state === 'usable') { setPhase('listening'); return }
        if (step.state === 'done') {
          setPhase('setup')
          if (step.failed) setNote(t("Couldn't prepare voice input"))
          return
        }
        setNote(step.pct === undefined ? '' : t('Downloading the speech model… {pct}%', { pct: step.pct }))
      } catch { if (!stopped) { setPhase('setup'); return } }
      timer = setTimeout(tick, 1500)
    }
    timer = setTimeout(tick, 800)
    return () => { stopped = true; clearTimeout(timer) }
  }, [phase, speech])
  const openSetup = phase === 'setup' ? actions.voiceSetup(catalog?.selection?.providerId) : null
  const startSetup = () => {
    if (openSetup?.navigate) { close(); openSetup.navigate(); return }
    turn.current += 1
    transcribeCtl.current?.abort()
    stopSpeech()
    setPhase('preparing')
    void Promise.resolve(openSetup.prepare()).then((started) => {
      if (started === false) { setPhase('setup'); setNote(t("Couldn't prepare voice input")) }
    })
  }
  const caption = phase === 'speaking' ? said : heard
  const shownNote = note || (queuedDelivery ? t('Queued') : '') || dictation.note
  const modelBadge = liveMeta?.model === 'gpt-live-1' ? 'GPT-Live 1' : 'GPT-Live 1.1'
  const locationBadge = runtime.location === 'cloud' ? t('Cloud') : t('Local')
  const metaLabel = engine === 'live'
    ? `${modelBadge} · ${locationBadge}${phase === 'standby' ? ` · ${t('Standby')}` : ''}`
    : null
  const stagePhase = phase === 'transcribing' || phase === 'connecting' ? 'thinking' : phase
  const statusContent = phase === 'thinking' ? h(Shimmer, null, t('Thinking…'))
    : phase === 'transcribing' ? h(Shimmer, null, t('Recognizing…'))
      : VOICE_LABELS[phase] ? t(VOICE_LABELS[phase]) : ''
  const pauseLabel = phase === 'paused' ? t('Resume listening') : t('Pause')
  if (!expanded) {
    const subText = shownNote || caption
    const hasSub = Boolean(subText || openSetup)
    return h('div', {
      ref: compactWrapRef,
      className: 'bt-voice-compact-wrap',
      'data-away': !onOwnConversation || undefined,
      style: {
        left: panelOverlay ? 0 : paneLeft,
        right: panelOverlay ? 0 : (paneRight ?? (panelShown ? 'var(--bt-panel-w, 320px)' : 0)),
        ...(composerOffset > 0 ? { bottom: composerOffset } : {}),
      },
    },
      h('div', {
        ref: compactBarRef,
        className: 'bt-voice-compact',
        role: 'region',
        'aria-label': t('Voice chat with {name}', { name }),
        'data-phase': stagePhase,
      },
        h('div', { ref: orbRef, className: 'bt-voice-compact-orb' },
          h('span', { className: 'bt-voice-ring', 'aria-hidden': true }),
          h('span', { className: 'bt-voice-ring bt-voice-ring-2', 'aria-hidden': true }),
          bot ? h(BotMark, { bot, size: 28, state: markState, live: true, gaze: phase === 'listening' }) : room ? h(RoomAvatar, { room, roster, size: 28 }) : null),
        h('div', { className: 'bt-voice-compact-mid' },
          h('div', { className: 'bt-voice-compact-top' },
            h('span', { className: 'bt-voice-compact-name' }, name),
            statusContent ? h('span', { className: 'bt-voice-compact-status', role: 'status' }, statusContent) : null,
            metaLabel ? h('span', { className: 'bt-voice-meta bt-voice-compact-meta' }, metaLabel) : null),
          hasSub ? h('div', { className: 'bt-voice-compact-sub' },
            shownNote
              ? h('span', { className: 'bt-voice-compact-note', 'data-preparing': phase === 'preparing' || undefined }, shownNote)
              : caption
                ? h('span', { className: 'bt-voice-compact-caption' }, caption)
                : null,
            openSetup ? h('button', { type: 'button', className: 'bt-voice-compact-setup', onClick: startSetup }, t('Set up voice input')) : null) : null),
        h('div', { className: 'bt-voice-compact-actions' },
          h('button', {
            type: 'button', className: 'bt-voice-btn bt-voice-compact-btn', 'aria-pressed': phase === 'paused', disabled: blocked,
            'aria-label': pauseLabel, title: pauseLabel, onClick: togglePause,
          }, h(MicIcon, { size: 16 }), phase === 'paused' ? h('span', { className: 'bt-voice-slash', 'aria-hidden': true }) : null),
          h('button', {
            ref: toggleFocusRef,
            type: 'button', className: 'bt-voice-btn bt-voice-compact-btn bt-voice-expand',
            'aria-label': t('Expand voice chat'), title: t('Expand voice chat'), onClick: () => { restoreToggleFocus.current = true; setExpanded(true) },
          }, h(ExpandIcon)),
          h('button', {
            type: 'button', className: 'bt-voice-btn bt-voice-compact-btn bt-voice-end',
            'aria-label': t('End voice chat'), title: t('End voice chat'), onClick: close,
          }, h(CloseIcon)))))
  }
  return h('div', { className: 'bt-pane bt-voice-pane', style: { left: paneLeft } },
    h('div', { className: 'bt-voice-stage', role: 'dialog', 'aria-label': t('Voice chat with {name}', { name }), 'data-phase': stagePhase },
      h('div', { ref: orbRef, className: 'bt-voice-orb' },
        h('span', { className: 'bt-voice-ring', 'aria-hidden': true }),
        h('span', { className: 'bt-voice-ring bt-voice-ring-2', 'aria-hidden': true }),
        bot ? h(BotMark, { bot, size: 112, state: markState, live: true, gaze: phase === 'listening' }) : room ? h(RoomAvatar, { room, roster, size: 112 }) : null),
      h('div', { className: 'bt-voice-name' }, name),
      metaLabel ? h('div', { className: 'bt-voice-meta' }, metaLabel) : null,
      h('div', { className: 'bt-voice-status', role: 'status' }, statusContent),
      h('div', { className: 'bt-voice-caption', key: `${phase}:${caption.slice(0, 12)}` }, caption),
      openSetup ? h('button', { type: 'button', className: 'bt-voice-setup', onClick: startSetup }, t('Set up voice input')) : null,
      shownNote ? h('div', { className: 'bt-voice-note' }, shownNote) : null),
    h('div', { className: 'bt-voice-bar' },
      h('button', {
        type: 'button', className: 'bt-voice-btn', 'aria-pressed': phase === 'paused', disabled: blocked,
        'aria-label': pauseLabel, title: pauseLabel, onClick: togglePause,
      }, h(MicIcon, { size: 20 }), phase === 'paused' ? h('span', { className: 'bt-voice-slash', 'aria-hidden': true }) : null),
      h('button', {
        ref: toggleFocusRef,
        type: 'button', className: 'bt-voice-btn bt-voice-collapse',
        'aria-label': t('Minimize voice chat'), title: t('Minimize voice chat'), onClick: () => { restoreToggleFocus.current = true; setExpanded(false) },
      }, h(CollapseIcon)),
      h('button', { type: 'button', className: 'bt-voice-btn bt-voice-end', 'aria-label': t('End voice chat'), title: t('End voice chat'), onClick: close }, h(CloseIcon))))
}
