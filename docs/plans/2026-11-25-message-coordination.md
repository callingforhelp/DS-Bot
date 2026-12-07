# Message and Async Coordination Base

- Date: 2026-11-25
- Related: [Bot handoffs](2026-10-16-bot-handoffs.md), [Group chat](2026-10-07-group-chat.md), [Message ledger](2026-11-10-message-ledger.md), [Async work](2026-11-16-async-work.md), [External API](2026-11-21-external-api.md), #2235, #2265

## Why

DS Bot's message ledger (`ledger/*.jsonl`), handoff work tree (`state.works`), and DSH Session logs already answer what was said, who owes whom a result, and which turn read which event. What remained split across separate files (`state.json`, `inflight.json`, and in-memory maps) was the **delivery obligation**: committing a terminal state transition together with the report or return it owes, addressing a logical target instead of a transient DSH Session id, and verifying durable DSH session history before replaying after a restart.

This split caused four reproducible cross-process recovery failures:

1. A background task whose opening delivery failed stayed in `inflight.json` and replayed `role: 'task'` into the Bot's foreground private chat on restart.
2. Exiting between saving a task's terminal `completed` state and submitting its `task-report` lost the owed report permanently.
3. A stale queued delivery snapshot replayed an already-consumed `exchangeId`, causing the same Session to consume the message twice.
4. A stale running-turn snapshot issued a redundant `role: 'resume'` turn even when the DSH Session log already held `turn/end: completed`, because recovery only checked the removed `sessionController.inspect` method.

## Decided behavior

### 1. Local SQLite coordination store (`coordination.sqlite`)

- Owned exclusively by the lock-holding host process (`node:sqlite`, WAL mode, `busy_timeout = 5000`); read-only windows never write to it, and Bot file/shell tools are blocked from accessing it (`privacy.js`).
- Stores only coordination truth: `deliveries`, `active_turns`, `obligations` (`task_report`, `room_report`, `peer_result`), and `silent_notes` (session-buffered notices and work-scoped mid-step updates).
- Chat transcripts, attachments, and tool logs stay in DSH Sessions and `ledger/*.jsonl`; no bodies are migrated into SQLite.
- On startup, a legacy `inflight.json` (from earlier versions) is imported once into `coordination.sqlite`; `inflight.json` is kept as a generation-tagged compatibility mirror so stale mirrors never resurrect cleared SQLite rows.

### 2. Logical addresses replace Session IDs as delivery targets

- Every tracked delivery carries a logical address (`{ foreground: true }`, `{ roomId }`, `{ taskId }`, or `{ retired: true }`) resolved at admission and recovery via `addressedSession()`.
- Context part switches keep the same logical address and route to the newest segment.
- A closed/failed background task, deleted group, or removed member resolves to `undefined` and cancels cleanly with a diagnostic notice (`RECIPIENT_CLOSED`) — it never falls back to the Bot's private foreground chat.

### 3. Atomic terminal obligations and shared cold-evidence verification

- `settleTask` commits task-start cancellation and any owed `task_report` obligation in a single SQLite transaction (`commitTaskTerminal`) before saving `state.json` or calling `deliver()`. `deliverRoomReport` and `answerSender` commit `room_report` and `peer_result` obligations before clearing pending state or sending.
- Live recovery, queued replay, obligation replay, and `reconcileEndedTask` all share one `readSessionEvidence()` reader backed by real DSH `sessionQuery` (`inspectSession` / `readSession`), `sessionController.page`, live snapshots, and test `inspect` hooks.
- Replay checks live inboxes and durable session history by `(exchangeId, role, deferred, resumed, retried)`. Already-consumed messages are forgotten; cold-read I/O errors fail closed (`CONSUMPTION_UNVERIFIED` / `TURN_UNVERIFIED`) instead of blindly duplicating; turns with unconfirmed `tool/call` events (and no pending approval) are held for user verification instead of automatically re-running side-effectful tools.

### 4. Non-interrupting work updates and progress-based loop guards

- Callers can attach mid-work corrections to an open delegation or group assignment via `note_bot(to, note, work_id)`. Updates persist in `coordination.sqlite` (`scope = 'work'`), reject unauthorized third parties, inject at the worker's next `agent/pre-step` without interrupting running commands, and clear only after `sessions.flush(session) === true`.
- Foreground chats remain able to execute fast tools and direct Q&A without forcing every action into a background task; slow shell auto-backgrounding, explicit `fg-handoff`, and `bot-handoff` continue as designed.
- Fixed turn-count cutoffs (`WORK_REWORK_CHECKPOINT` and `ROOM_ZERO_WORK_RELAY_LIMIT`) are replaced by content-hash no-progress detection and directed cycle detection so long productive chains run uninterrupted while genuine stalls pause visibly.
- Permanent `session/not-found` failures during group model sync are dropped from `roomRetry` and logged once instead of retrying indefinitely (#2265).

### 5. External ACP peer-result receipts

Host consumption (the DSH `user/message` event) closes the host delivery obligation. It is not evidence that an external CLI received that result, and does not change Continuous Mode's existing dispatch accounting.

For a newly admitted, waking peer reply to an effective ACP Session, the host commits an `external_peer_receipt` in the existing obligations table before enqueue. Route evidence comes from an in-flight CLI, the live Session selection, or its durable resolved model selection; a Bot-wide applied model is the legacy fallback, not its requested preference. The namespaced statuses are separate from ordinary obligation replay; legacy mirrors neither create nor remove these receipts. The receipt binds the exchange, original work, Bot, logical conversation address, physical host Session, and marked message ID. Outstanding rows keep the original message content after the existing secret redaction so a consumed text result can survive a missing/truncated message history. The adapter preserves the durable text, verifies the expected image identities against marked DSH projection when available, and applies the existing redactor again immediately before rendering. Only results with complete per-result projections contribute their receipt IDs to a prompt. An unsupported/missing image, offload or path-only hint (not proven accessible to the external CLI), or unsupported file block holds the affected result, not another complete result sharing that prompt. Confirmation retains metadata and a prompt digest, not the body; only the most recent 500 confirmed rows are kept. Outstanding and uncertain rows for existing recipients are not pruned. Explicitly discarded unconsumed inbox entries and durably deleted recipients retain cancellation identity/disposition without a duplicate body. A held result is not automatically cancelled or marked successful because a timeout expires. There is no generic user-approved resolution UI in this change.

- `awaiting_host`: no correlated host consumption yet. Only the existing host delivery recovery path may enqueue it.
- `pending`: the host received the marked message, but no ACP prompt attempt could have been sent, or an exact JSON-RPC request rejection proved it was not executed. The adapter includes it on the next eligible real input in the same logical conversation (including a verified active part rotation), never a second host wake or human card answer.
- `sent`: the write-ahead record immediately before `session/prompt`; the attempt may have reached the CLI. Its exact response is required to confirm it. Uncorrelated activity, tools, usage, MCP attachment, or late notifications are not proof.
- `confirmed`: a correlated non-cancelled ACP completion response. This is protocol evidence, **not** human or model comprehension and not assignment acceptance.
- `held` / `cancelled`: uncertain prompt outcome, changed effective route, invalid/closed target, held host delivery, or discarded admission. No automatic replay of an uncertain attempt. A diagnostic identifies the affected peer result. The hold is not evidence of host receipt: repeats and upstream settlement require the independently matched host Session event. Exact late host evidence can record host consumption without clearing the CLI hold.

A host receipt must match the durable transfer, peer and marker, and the reading Session must be the registered part, the current logical destination, or an exact saved receipt location proved to belong to the same conversation. Joined sources retain distinct physical evidence until this check; the original unchecked-receipt journal retains that distinction when the store is unavailable. The external host-read write precedes ordinary all-copy host settlement and never confirms the CLI prompt. A discard can retire only the matching still-waiting row, not a replacement that reused its exchange ID. Live and cold recovery distinguish a definitive absent external receipt from an unavailable lookup. On the latter, positive history retains its reader and source identity in the same unchecked journal; no generic host settlement, replay wake or new admission follows until the identity and external host-read write are verified. A saved receipt snapshot is only a history search hint, not reader authority.

Reply admission shares one ownership chain, including passive returns and ordinary native replies. A completed work first commits its exact `peer_result` obligation before closing; if that write fails, its existing work remains open with its full completed answer held for recovery. Only the host queue's exact transfer/peer/recipient can take that obligation. A failed initial host queue write leaves the obligation, and a failed receipt lookup after the queue write leaves the queued result unread. The queue is not delivery evidence. No automatic response reservation is made until those writes and the definitive lookup allow admission.

The existing policy reservation binds a queued reply to its original transfer, logical scope and peers in the same serialized write that counts its turn. A crash between reserve, claim and queue-route persistence can recover that exact reservation, not another transfer's event. A known unstarted live attempt releases only its fresh, still-owned reservation; if its saved routing cannot be durably removed, recovery retains the bound admission instead of creating another charge. Recheck exact queue ownership and receipt authority after authorization, before routing persistence, after pair-ledger and capability/agent awaits, and immediately before the low-level enqueue or passive publication. A passive result additionally rechecks after its ledger and work-settlement writes before retirement. A result already published before a subsequent read failure remains recoverable and is not published again. Duplicate policy events alone do not prove delivery. A successful receipt or explicit policy refusal has its existing effect; unavailable or replaced rows cannot be certified by a stale attempt. Ordinary deferred native replies use definitive absence to recover from the existing turn journal; unavailable receipt authority keeps that journal unverified, never issues a blind deferred wake or treats an exchange ID string as a receipt row. A legitimate native deferred handback that arrives while the original reply is still flushing waits for that exact in-flight send, then performs its own continuation admission; it is not coalesced into the originating send's successful return.

A genuinely new local CLI can receive a bounded excerpt of a positively confirmed result from the same logical conversation as explicitly labelled historical context. The marker and exchange must match the retained confirmation; an unchanged resumed CLI does not repeat it. This path neither opens work nor starts receipt attempts. Held/cancelled results and markers whose bounded confirmation evidence was pruned are not reconstructed as actionable deliveries. The normal handoff note remains the source for older historical context.

An explicit stop before the write boundary remains pending; stop or loss after it holds the result unless the exact prompt rejection was definite. Receipt recovery does not reopen closed work or route a closed background task to the foreground. The initial contract covers ACP peer replies, including replies to active background tasks, not other CLI engines or native model calls. Existing legacy messages with no typed receipt are not retroactively certified. An unread native peer reply can cross to ACP during a safe model change: while the model-selection owner still holds the maintenance boundary, the host registers only an exact existing unread delivery whose transfer identity, sender, recipient and logical conversation match. The part-forward and host-intake paths recheck the same identity, not a new queue or new dispatch; the original transfer ID can serve as the receipt marker if the immutable logged source has no external marker. Uncertain or failed admission remains unresolved rather than claiming successful CLI delivery.

An `UNSUPPORTED_REASONING_EFFORT` failure (#3391) may repair the same confirmed physical Session's unsupported thinking level through the existing model-change owner at an idle maintenance boundary. A live readback and model capability check—not a historical request header or saved witness—must establish the stale level. The selection write is confirmed from the controller and live Session; pending model changes, cards, recovered/retired Sessions and superseding turns retain their authority. This is configuration sanitation only. A failed turn may already have produced tool effects or settled its work even if the last request failed during preparation; it remains visibly failed and is not automatically replayed. Any subsequent continuation uses the ordinary authorized turn path and its existing receipt and budget rules.

## Non-goals

- Do not patch DeepSeek Harness (`@deepseek-ai/*`).
- Do not migrate chat bodies or replace `ledger/*.jsonl`.
- Do not ban foreground fast tools or introduce static write-region locking schedulers.
