# Voice as a first-class message citizen

Status: active implementation. Playable voice messages, desktop dictation
persistence, voice-mode recording admission, and the interruption-intent
prototype are implemented and bench-verified through 2026-12-03.
Spokenness-aware replies, modality stickiness, streaming transcription, and
true audio barge-in remain open. Branch: feat/voice-first-class-rendering-20261202.

## The problem, grounded in the current build

Voice today is two disconnected surfaces, neither first-class
(composer.js: "dictation mic and the voice-chat button. The shell's send
button stays the submit path"):

1. The dictation mic — transcribeWave() turns speech into composer text.
   The sent message is plain text; no trace it was ever spoken. Voice is a
   keyboard alternative.
2. The voice-chat button — a separate mode beside the conversation,
   disconnected from the normal stream.

What users mean by first-class: a voice message exists as ONE object that is
both playable audio and its transcription — in the same conversation stream,
searchable, referenceable, survivable across compaction, with Bots able to
respond in kind. Voice is a property of the message, not a separate mode and
not a disposable input method.

## The core design move

Messages are already multi-block (content is an array of typed blocks).
First-class voice adds a block type, not a new message kind:

    content: [
      { type: 'audio', ref: <blob>, duration, ... },
      { type: 'text',  text: <transcription>, role: 'transcription' }
    ]

Division of labor: THE TRANSCRIPTION IS THE CANONICAL TEXT; the audio is the
payload. Everything rebuilt in the room-compaction chapter — ledger, rotation
sizing, notes, search — operates on text. If transcription is canonical,
voice messages survive compaction, appear in room notes, stay searchable, and
count correctly in token accounting WITH ZERO CHANGES to that machinery.
Audio lives in blob storage (attachments/, blob_storage/ already exist in the
data home), never enters token accounting, playback only.

## Behavior levels, in build order

1. Unified voice message: speak, transcribe, send one object; one bubble with
   player plus transcript.
2. Spokenness as metadata: the Bot receives the transcription marked as
   spoken input. Spoken input changes what a good reply is — conversational,
   short, no markdown read aloud.
3. Modality stickiness: voice in, voice out; in a spoken thread the Bot's
   replies get TTS by default. Modality attaches to the conversation, not a
   mode switch.
4. Search and memory: transcription indexed; mostly free if 1-3 are right.

Explicit non-goals for this design: streaming transcription, barge-in,
real-time interaction. Those are a separate, harder project on top.

## The decisive unknown (read, never patch — hard rule 1)

Does the DSH session pipeline carry non-text content blocks end to end —
admission, JSONL persistence, model-request assembly, rendering?

- If yes: clean implementation.
- If no: fallback is audio-as-attachment-reference inside a text block —
  uglier internally, still unified at the user-visible level.

## Execution plan

1. SPIKE (hours): trace one {type:'audio'} content block through the harness
   DSH pipeline. Needs the deepseek-harness checkout restored (it was missing
   at ../deepseek-harness as of 2026-11-28). The answer shapes everything.
2. This design doc, critiqued by a multi-model panel before implementation.
3. Thinnest proof slice: one voice message in a Bot's own chat — audio plus
   transcription as one object, rendering both, surviving a restart. Prove
   the schema before building levels 2-4.

## Context from the parent chapter

Built on fix/upstream-reintegration-20261128 @ 8b53c6de: rotation, exactly-once
delivery, crash recovery are proven — a voice turn is still a turn. Test
contract: ds-bot/test/group-trace.test.js 23/23, room-compaction.test.js 9/9
were green at the branch point. Harness invocation needs the resolver:
node --import ./test/harness-resolve.mjs --test ...

## Spike result (2026-11-29): YES — the pipeline carries non-text blocks, by precedent

The decisive unknown is resolved without new probing: images already travel
the exact pipeline voice needs, in production. Evidence in ds-bot/src/host/images.js:

- `{ type: 'image', attachment }` blocks ride messages end to end, with an
  `offloaded` flag once the binary moves to blob storage (line 265).
- Multi-block composition of payload-plus-text in ONE message is the
  established pattern: `[{ type: 'image', attachment }, { type: 'text', ... }]`
  is sent through the model pipeline for OCR (line 128).
- Even the canonical-text concept has precedent: images get OCR text as
  their textual representation — the exact analogue of transcription for audio.

Consequences: voice is not a feasibility question but a replication exercise
on the image pattern: audio block + transcription block in one message, blob
offload with the same offloaded-flag lifecycle, attachment refs into
blob storage. The implementation study starts at images.js — its lifecycle
(admission, offload, persistence, model assembly, rendering) is the template.

## Implementation findings: the admission path (2026-11-29, increment 1 done)

Increment 1 committed (6701a7c3): voice.js transcription cache, unified
message shape, offload scan — 6/6 tests green. NOT yet wired anywhere.

Admission-path architecture, mapped for increment 2 (channel.js ~1395-1445):

- Sending goes through session-command-run. Attachments arrive as ids into
  TWO separate staging maps: `staged` (images) and `stagedFiles` (generic
  files), claimed and uploaded to DSH only after validation.
- The lanes are type-specific, not generic: voice needs either a third
  `stagedAudio` lane mirroring the image lane, or a deliberate decision to
  generalize the file lane. Design decision required here — the audio lane
  is cleaner (keeps type:'audio' semantics end-to-end) but touches more code.
- body.images / body.files are id arrays validated for duplicates; voice adds
  body.audio in the same shape.
- The transcription timing question: transcribe BEFORE send (composer already
  does transcribeWave for dictation — reuse) vs after admission (host-side,
  asynchronous, message says "transcribing…" briefly). Composer-side is
  simpler and gives the user edit-before-send for free; host-side is more
  robust for API/IM-originated voice. Recommend: composer-side for the
  composer, host-side voiceReading cache as the backstop for everything else.

Remaining increments in order: (2) admission lane + unified message creation,
(3) model-assembly substitution of transcription for audio blocks (mirror the
image-to-OCR substitution point), (4) blob offload lifecycle, (5) client
composer + bubble rendering, (6) spokenness metadata + modality stickiness.

## Architectural finding: offload-at-birth replaces the image offload lifecycle

DSH hardcodes MESSAGE_PROJECTION_EVENT_TYPES = ["image/offload"] in
dsh-session/lib/index.js — plugins cannot register a voice/offload projection,
and hard rule 1 forbids patching DSH. This constraint forces the better design:
images need post-hoc offload because users paste them inline and sessions grow,
but voice messages are created by the system itself, so the audio bytes never
enter the session JSONL in the first place. Admission stores the audio as an
attachment (reusing the staged-upload machinery); the content block carries the
attachmentId reference and no inline bytes from birth. Increments 2 (admission)
and 4 (offload) collapse into one: there is no post-hoc offload pass for voice.

## Design pivot: DSH's content taxonomy is exactly three types — voice composes them

Evidence: dsh-attachment/lib/index.js admitPromptContent is the funnel every Host
prompt passes through. Text parts pass through, file parts pass through, and ANY
other part carrying an attachment is coerced to type image — "{type:'audio'}"
blocks would reach the session mangled as images. Hard rule 1 forbids patching
DSH, so voice cannot exist as a fourth block type. This invalidates the first
substitution design (audio blocks replaced before the model) — its unit tests
passed against invented seams, never against the real funnel.

The pivot is the fallback this document anticipated, and it is simpler than the
original design: the unified voice message is file-typed audio (audio/wav, the
existing file lane carries it end-to-end, content-addressed and offloaded at
birth by DSH's own machinery) plus the transcription as the message's text —
both natively searchable, rotation-safe, and readable by every model with zero
substitution. The composer transcribes first (existing speech endpoint), stages
the wav as a file (existing lane), and sends transcript-as-line with the file
attached: the unified object is automatic, needing no new host admission path
for the base case. What survives of the host module: the voiceReading
transcription cache (backstop for API clients that send audio without text,
and for retries) and the composition helper. Deleted as dead-premise: the
llm/stream substitution wiring, audioAsText, substituteVoice, the invented
rt.attachments seam, and the offload scan. Their tests deleted with them.

## Implementation state after the first build session (branch feat/voice-first-class)

Done and green:
- voice.js host module: transcription cache (restart-proof, failure-cooldown,
  single-flight) + voiceMessageContent composition + isVoiceFile media check. 6/6.
- voice-draft.js client seam: the wave is packaged as a File and ridden through
  the existing draft-attachment intake (actions.restoreDraftFiles ->
  inputActions.addAttachments — both pre-existing). 4/4.
- composer.js wiring: finishHostDictation attaches the wave before inserting
  the transcription. Pre-existing client voice suite still 16/16; lint exit 0;
  client.js staleness check passes. The unified voice message now happens with
  ZERO new host surface — the file lane carries everything.

Open investigations for the next session, in order:
1. RENDERING — the remaining first-class half. DSH has no native audio player
   (grep of the conversation/attachment client libs finds only MIME tables).
   File attachments render as generic chips. The precedent seam exists though:
   ds-bot already injects conversation.chat.node renderers keyed by node type
   (AssistantCell, ToolCell, ...). Next question: can a node renderer shadow
   file-attachment nodes for audio media types, rendering player+transcript?
   Verify in the DSH client lib how chat.node keys resolve.
2. RESOLVED: createDrafts reads .type on the item itself — the intake takes
   raw Files, not {kind, file} wrappers (the draft-keeper restore flow passes
   item.file for the same reason). The first wiring passed wrappers and its
   unit tests pinned the wrong contract; caught by reading the real intake
   and corrected in the test before the fix. Lesson recorded: pin the seam's
   contract from the implementation's evidence, not from assumptions.
3. End-to-end: dictate in a Bot chat, confirm the sent message carries the wav
   attachment with the transcription, survives restart, rides rotation/search.
4. Spokenness behavior (design levels 2-3): the model sees transcription text
   plus a file block; whether it needs explicit spokenness framing is a
   behavior experiment, not yet scoped.

Environment notes for this worktree: npm's shared cache at ~/.npm/_cacache has
permission damage (EACCES, pre-existing, not ours to fix) — use
--cache /tmp/npm-cache-voice-worktree for all installs. npm ci, npm ci --prefix
../link and npm ci --prefix dev/harness are all required before build/test.

## Rendering investigation — first findings

The conversation.chat.node seam is keyed by chat-stream node type (assistant-step,
turn-trigger, tool-call, turn-error). User message content blocks — files included —
render INSIDE the user message node, not as shadowable nodes of their own. A scan of
the conversation client lib shows no message-content or per-block render slot. The
submission path is confirmed end-to-end though: draft files serialize as
{type:'file', receiptId} into session.beginSubmission — the record side is solid.
Next session's rendering question is therefore precise: either find a finer slot in
the DSH slots registry (the full registry scan was not yet done), or accept that
player rendering needs a different hook — and if none exists, that is a hard-rule-1
finding to report, not work around. Interim truth: audio files open/playback through
the generic file chip's download path — functional, not first-class.

## Rendering implementation — second build session (2026-12-02)

The finer-slot scan ended in a negative but useful result: `conversation.chat.user.content`
is a whole-message factory, not a per-attachment slot, and its DSH implementation renders
all non-image files as one generic attachment row. DS Bot already owns the user-message row
through `conversation.chat.node` for both modern and legacy DSH versions, so the legitimate
seam is DS Bot's own row renderer rather than a DSH patch.

Implemented shape:
- In the modern host-factory path, audio file entries are removed from the attachment list
  passed to the host. A message whose content is only voice attachments plus transcription
  renders as one voice bubble: player plus host-ruled transcript. Mixed messages render the
  players beside the same bubble while ordinary files and images still go through DSH's
  factory unchanged.
- In the legacy projection path, DS Bot already draws attachments itself; audio entries render
  as the same player in their original attachment order.
- The player is lazy: rendering a transcript row downloads nothing. On first play it fetches
  bytes through the existing authenticated `file-download` client channel, chunked with
  `fileChunks`, creates an object URL, and owns play/pause/seek cleanup. Starting one voice
  message pauses another. React deliberately does not rewrite the audio element's `src`:
  the first click assigns it imperatively because even rewriting the same URL starts a new
  load and aborts that play request.
- Because DSH's durable file reference does not preserve browser media types after restart,
  audio recognition is shared in `src/shared/audio-files.js`: explicit `audio/*` metadata wins,
  and common unambiguous audio extensions are the durable fallback. `.mp4` and `.webm` remain
  video/ambiguous files, while `.weba` is audio-only WebM. `file-download` now returns audio
  MIME types for these extensions.
- The transcription remains the canonical text in the same user message. Copy, search,
  compaction, restart and token accounting therefore remain unchanged.

Trade-off accepted at this seam: on modern DSH, mixed non-audio files and audio files cannot
interleave exactly because the host factory is monolithic. Audio players render in their own
row before the host's ordinary attachment row; the legacy path preserves exact order. This is
a rendering-order limitation only, not a content or persistence change.

Verification for this increment: failing-first tests covered modern user-message rendering,
filename-based voice recognition, and `file-download` WAV metadata. The first live-browser
check exposed a real playback bug harness rendering could not see: after the lazy download,
React rewrote the same `src`, started a second media load, and the first click always ended in
the failed state until a second click. The fix keeps `src` out of React's rewrite loop. The
same live check also hardened the player lifecycle for StrictMode remounts, concurrent first
clicks, empty transcripts, and retry after a failed load.

Current evidence after those fixes: the targeted user-message, voice-message, voice-draft,
voice-wave integration, mobile and i18n suites pass (82/82); the generated client check passes;
lint exits 0. In a disposable DSH Web bench with the mock model, a real 1.4-second PCM WAV was
uploaded with the text `browser voice transcript`. The durable `user/message` record contained
exactly the file attachment (`voice-fixture.wav`, 44,844 bytes, no durable media type) plus the
canonical text. The row rendered as one bubble with player and transcript, with no generic file
chip and no `file-download` request before interaction. The first click used the authenticated
`file-download` lane once, created a blob URL, played the audio (duration 1.4), pause returned
the control to `ready`, and the browser console stayed clean. After the web process was fully
restarted, the same durable row still rendered as a player and played again. Both bench
processes were stopped afterward.

The full unit suite was also run after the fix: 5,920 of 5,937 tests passed, with 11 failures
and one cancellation in unrelated host/bench areas and no failure in a voice, user-message,
mobile, or i18n test. That failure count matches the branch baseline recorded before this
increment, so it is evidence of no new unit-test regression rather than a clean full-suite
pass claim.

## Desktop dictation and earlier chat parts

The desktop composer stages the captured WAV through its file picker. Both composers
insert the transcript before staging the recording so a refused attachment leaves
the words available to edit and send. The desktop transcript and earlier-part rows
use the same player as the live DSH user row. The history API includes the stored
file reference alongside the transcript.

A Chromium check drove the desktop Dictate and Send controls against an isolated
DSH 0.2.2-rc.5 host using a simulated microphone and a fixture speech provider.
The player decoded and played the exact WAV passed to transcription. A separate
host check sent a WAV and text, restarted the host, switched the Bot's working
folder to open a new part, and downloaded identical bytes through the earlier
message's reference. Searching for a word from the transcript with `read_own_chat`
returned the original user message with its earlier-part anchor.


## Voice-mode recording admission (2026-12-02 continuation)

The fallback voice pane now keeps the utterance it already records instead of dropping it
after transcription: when the plugin recognizer finishes a wave, the pane stages that WAV
through the existing `stage-file` lane and sends the refined transcript with the staged file
on the same `send` call. The browser speech-recognition fallback has no recording bytes, and
GPT-Live hears the microphone upstream rather than through a local WAV capture; those paths
still send text only. If file staging fails, the transcript still sends and the user is told
the audio is unavailable.

This narrows the voice-mode gap without changing context accounting: the model still receives
the transcript as canonical text, while the WAV is durable attachment payload outside token
accounting. Spokenness-aware replies and modality stickiness outside the open voice pane
remain unimplemented.

## Interruption-intent prototype (2026-12-02 continuation)

The voice pane now carries an interruption-intent experiment on final utterances.
The client refines the transcript once and marks the send as voice-originated; it does not
pre-decide steering. Because refinement may remove discourse markers such as “wait” or
“hold on”, the send also carries the bounded raw spoken text only as classification input;
the refined text remains the canonical message. GPT-Live delegations pass their raw input
transcript through the same lane when the live session exposes one. The host classifies that
control text with a deliberately narrow deterministic corpus and uses its own authoritative
Agent state before admission: only a high-confidence interruption while that Agent is
running becomes `mode: 'steer'`; uncertain, ordinary, deferred, idle-Bot,
handoff-fallback and local-CLI cases remain queued. If DSH reports
`session/steer-unavailable`, the existing same-request queue retry is used. Non-ordinary
voice classifications write a bounded diagnostic entry with the decision, reason, state,
queued count, transcript length and matched rule so shadow evidence can be reviewed without
copying the utterance into the public diagnostics report.

The first corpus is precision-oriented rather than comprehensive. It recognizes leading
conversational control or correction phrases in English and Chinese, such as “wait, …”,
“hold on, …”, “scratch that”, “cancel that”, “that's wrong”, “等等…”, “先别…” and
“不对…”. Bare imperative correction shapes that are also ordinary task instructions —
“use … instead”, “change that…”, “stop using…”, “改成…” and “换成…” — are uncertain and
therefore queue. Bare task uses such as “stop the server”, “cancel the job”, “hold on to
the artifact” and “actually implement …” remain queued. The classifier is not a general
semantic intent model; misses are expected and are safer than false steering.

## Interruption feedback and transcript race closure (2026-12-03 continuation)

The prototype's remaining proof gaps are closed structurally rather than by assuming the
live service's event ordering:

- **Classifier modes.** `voiceInterruption` in the plugin config (or
  `DS_BOT_VOICE_INTERRUPTION`) selects `active` (default), `shadow` or `off`. Shadow
  classifies and writes the same diagnostic entries but never upgrades the mode, so real
  traffic can be scored without touching running work; off skips classification entirely.
  An explicit caller `mode: 'steer'` passes through in every mode.
- **GPT-Live raw transcript completion.** The live session keeps its own raw speech-turn
  transcript, independent of the display transcript's reset logic. Both the
  `session.input_transcript.*` family and the Realtime
  `conversation.item.input_audio_transcription.*` family feed that accumulator. A
  delegation is held briefly (bounded, 800 ms by default) whenever the current speech
  transcript is incomplete — including the race where the delegation arrives before the
  first partial transcript. Completion flushes immediately; new speech or standby flushes
  before reset; close drops the wait; and the timeout bounds the wait when the service
  supplies no transcription.
- **Delivery feedback.** Voice-interruption sends report what happened to the message:
  `steered` into the running turn, `queued` behind it, or `started` on an idle Bot. The
  richer response is limited to callers that opted into voice interruption classification;
  typed/API sends keep their long-standing boolean response. The voice pane shows transient
  **Interrupting…** for a steered utterance and keeps **Queued** visible until the reply
  path consumes the turn, so it does not decay back to a misleading **Thinking** after the
  ordinary note timeout.
- **Browser proof.** The regression test drives the real `VoiceMode` component in Chromium
  with fixture speech recognition, the real client `teamActions` wiring, the real
  `/api/bot` send endpoint and the real host classifier. “wait, use the other file” reaches
  `sessionController.prompt` as `mode: 'steer'` and shows **Interrupting…**;
  “when you're done, use the other file” reaches it as `mode: 'queue'` and still shows
  **Queued** after the 2.6-second transient note timeout. A second fixture drives the
  GPT-Live data-channel events: the delegation arrives after only “wait, use ” and its
  clean query is “Use the other file”, then the trailing transcript delta completes the
  raw utterance. The host still receives enough raw control text to steer while the
  canonical message remains the clean query.

  A full mock-model bench then validated the path against a real DSH Web 0.2.2-rc.5
  agent loop in Chromium. The steered utterance was admitted into the active turn
  (both user entries had the same turn number), the endpoint returned `steered` and
  the pane showed **Interrupting…**. An ordinary utterance returned `queued`, the
  pane showed **Queued**, and its user entry started the following turn after the
  active turn completed. The browser console stayed clean. A second real-DSH bench
  drove the browser-speech fallback rather than GPT-Live; after excluding the
  auxiliary voice-refinement call from model-input evidence, the same turn ordering
  held: interruption turn 2 equalled its running task's turn, while the deferral
  started turn 4 behind task turn 3.

What remains outside this slice is unchanged: no real-microphone or paid live-service
validation is claimed, streaming ASR and true audio barge-in are still separate projects,
and modality stickiness outside explicit Voice Chat is still unimplemented. The browser
fixture deliberately validates queue/steer semantics without those realtime-service
variables. Spokenness-aware reply style and speaking every reply of the shared
conversation also remain open.

Reply consumption no longer depends on turn-position guessing. The voice pane generates a
prompt rpc identity for each utterance, the existing send lane carries it onto the durable
user message, and the pane waits for that exact identity to enter a turn before reading
that turn's closing reply. A steered utterance therefore resolves to the turn it joined,
while a queued utterance waits for the later turn that actually claimed it; it cannot
consume the reply to the running turn it was behind. The Chromium regression drives the
real client send path and proves that the running turn's reply is ignored, then the
queued utterance's own later reply is spoken.
