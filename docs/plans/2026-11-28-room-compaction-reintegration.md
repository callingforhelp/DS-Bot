# Room compaction reintegration onto upstream dev

Status: design approved in principle, implementation not started.
Branch: `fix/upstream-reintegration-20261128`. Working map with code-level detail: `devin-agent-work/subagents/dsbot-upstream-reintegration-20261128/room-compaction-architecture-map.md` (not in repo).

This document records every change the room-compaction port makes, why, where it comes from, and how it interacts with the parallel changes another agent is preparing. It is the contract for the implementation commits.

## Decision being implemented

Port the backup branch's (`034f9a23`) room-note/`commitRoomPart` compaction architecture onto current upstream `dev`, with one deliberate modification beyond the backup: **the compaction decision for a room uses only the configured OpenAI metered steward route** (`stewardModel`, e.g. `openai-metered/gpt-6.2-sol`) through DS Bot's provider setup. No Kev/SystemOne, no Jec, no local CLI agent decides room compaction. No keys are hard-coded. Hard-limit rotation still proceeds without any decision.

## Why

Upstream rotates rooms by measuring the relay Session's own token count. A room's relay Session only relays, so it stays small and size-triggered rotation effectively never fires; when rotation does happen it is `hard` and note-less. The backup measured the shared group transcript instead, wrote a bounded structured handoff note first, published the rotation atomically, and drained in-flight input without loss or duplication. Upstream independently gained newer machinery the backup lacks (handoff budget enforcement, pending-card migration, runtime-lost recovery, crash-recovery markers). The port composes both rather than choosing one.

## Sources

| Label | Source | Role |
|---|---|---|
| UP | integration branch working tree | target architecture |
| BK | `refs/heads/backup/pre-upstream-reintegration-20261128` (`034f9a23`) | final backup room design — primary source |
| RV | ACP review worktree `fix/room-compaction-review-20261127` | `drainSwitchInput` race hardening, uncommitted |
| RE | run-ended-label worktree (parallel agent) | exact-result acceptance — overlapping constraint |
| HI | handoff-index-matching worktree (parallel agent) | own-handoff search — privacy constraint |

The older `compaction.patch` artifact in the ACP area is obsolete: it reads transcripts through `groupRows` instead of the ledger and lacks the atomic commit. Do not use it. `groupLinesAfter` exists identically on both sides (`rt.ledger.after(bookOf(roomId), since).filter(memberLine)`), so transcript reading ports without a translation layer.

## The changes, file by file

### 1. `ds-bot/src/host/store.js` — atomic `commitRoomPart`

New exported function beside `save` (BK store.js:664-743):

- Serialized on the same `writing` queue as normal saves.
- Copies state, appends the room segment, moves `room.sessionId` to the fresh Session, increments revision.
- Validation (`check()`) before write, before rename, and in the final compare loop: lock still owned, no outside edit (adopt path triggered instead), same `lockEpoch`, same room object, room still points at the old Session, caller-supplied `valid()` — used for `!isRoomBusy(room)`.
- Writes the temp file, then `JSON.stringify(state) !== before` compare-retry (up to 20) so unrelated concurrent mutations are never lost, then `renameSync` atomic publish (Windows EPERM/EACCES/EBUSY backoff), then in-memory publication, reindexing, capability notification, saved listeners.
- Invariant: the room never points at a fresh part whose handoff is not durable; a failed commit leaves the old owner fully active and the unused fresh part is archived.

Constraint from RE: the exact-result acceptance patch restructures this same file into `saveState(options, acceptance)` with its own copy-verify-publish transaction. `commitRoomPart` lands as a separate export now; when acceptance is ported later, both are refactored onto one conditional-write primitive. Do not pre-refactor `save` in this port.

### 2. `ds-bot/src/host/parts.js` — room transcript sizing

From BK parts.js:239-302, adapted:

- `roomTranscript(room)`: sums `estimateTokens` over `groupLinesAfter(room.id, afterSeq ?? 0)`. Watermark: `sizeGroupSeq` of the last part if integer, else `groupSeq`, else timestamp fallback against `previous.endedAt`. Equal-timestamp/newer-sequence rows are counted via seq, not time.
- `roomMoveLines()`: soft line `config.roomMoveTokens` (default 60 000), hard line 1.5×.
- `roomMoveDecision(room, sessionId, agent)`: below soft → nothing; at/above hard → forced switch; between → ask the steward at most once per +10 000 tokens (`ROOM_RECHECK_TOKENS`), watermark-invalidate on part change. `isRoomBusy` is checked before asking and again after the answer.
- Trigger: the post-turn path of the room relay Session (BK parts.js:1775 equivalent) and the room branch of `sweepIdleParts`. Rooms route through `roomMoveDecision` exclusively; the sweep's session-token measurement stays correct for Bots only.

### 3. `ds-bot/src/host/parts.js` — OpenAI-only room decision

New behavior beyond both codebases:

- `askSteward` gains a room-decision path that skips `kevSteward`/`askKevSteward` and `localAgentAsk`, and goes directly to the `splitRef(config.stewardModel) ?? own` route through `assembleLlm` with `STEWARD_SYSTEM`/`stewardRequest`.
- Applies to room compaction decisions only; Bot parts keep the existing chain.
- Test override hooks (`rt.kevSteward`-style injection or equivalent) stay so tests need no network.
- Timeout/malformed answer: warn, re-ask as the transcript grows; hard-limit rotation never waits.

### 4. `ds-bot/src/host/parts.js` — room note generation

From BK parts.js:700-768, nearly verbatim:

- Keeper = room admin, else first member; writes via `rt.botShot(keeper, ROOM_NOTE_SYSTEM, …, { sessionId: room.id, kind: 'memory' })`. This is note authoring on the keeper's own route — not the compaction decision, so unaffected by the OpenAI-only constraint.
- Input bounded: 8 000-char line pieces, 14 000-token chunks, at most 32 chunks; oversized input throws and the caller falls back deterministically. Rolling update: each chunk refines the note seeded from the previous note, so facts survive chunk boundaries.
- Exact `NOTE_SECTIONS` headings enforced; missing-section and over-budget retries; `NOTE_ATTEMPTS` per chunk.
- Returns `{ note, attempts, groupSeq }`; `groupSeq` is the highest ledger seq the note actually covers — the honest note boundary.

### 5. `ds-bot/src/host/parts.js` — rotation semantics inside upstream `startSwitch`

The room branch (`bot === undefined`) is injected into upstream's `startSwitch`; Bot paths stay entirely upstream. For rooms:

1. Read the full shared transcript once (`groupLinesAfter(room.id, 0)`) for `sizeGroupSeq` and the trace.
2. Write the note before rotating (skip conditions as in BK: engine/overflow/cutoff/failed/whole-part). Below the hard line a failed note aborts the rotation with cooldown (`noteFailures`, `NOTE_COOLDOWN_MS`) — the part goes on and a later try may write one; past the hard line, deterministic fallback + any earlier note.
3. Segment fields: `groupSeq` (note coverage), `sizeGroupSeq` (all rows existing at rotation start), `note`/`noteFrom`/`fallback` chain, `handoff` — the full package text, because a room never receives it as a message.
4. Fresh part: `selectRoomSession`, capabilities, folder handling — upstream versions retained.
5. Handoff first: queue the package on the fresh part and confirm it durably flushed, using upstream's `confirmHandoffFlushed` machinery.
6. Then `await rt.commitRoomPart(room, agent.id, freshId, segment, () => !isRoomBusy(room, { excludeSessionId: agent.id }))` — instead of upstream's in-memory mutation + plain save.
7. Only then drain input (below) and save the group trace; `roomStewardChecks` invalidated.
8. Failure before commit: archive the unused fresh part; old owner intact. Failure after commit: never resurrect the old owner.

Upstream features preserved throughout: `applyHandoffBudget` with fallback-honesty re-save, `handoffPending`/`handoffMeta` crash recovery, runtime-lost verbatim forwarding, `movePendingCards`, `authorizePartResume`, `moveSilentNotes`, `rescued` markers, engine/folder retries.

### 6. `ds-bot/src/host/parts.js` — input draining (RV semantics)

Adopt RV's `drainSwitchInput` loop (review worktree parts.js:1277-1295): re-snapshot both `job.carry` and `agent.inbox.nextStep/nextTurn` and forward until both are empty; per-iteration failure restores the unforwarded batch and rethrows; drain again inside `finishSwitch` after `moveSchedules` and after archive so input claimed during teardown reaches the successor. Composition constraint: upstream's claim/park lifecycle (`parkClaimedMessages`, `movingInboxMessages`, `removeForMove`, `heldBack`) differs from the fork's — integrate rather than replace. Highest-risk item. The RV race tests plus upstream's `switch-keeps-input.test.js` are the contract; every deliberate divergence is documented in the commit message.

### 7. Trace and metadata

- Keep upstream's `buildGroupTrace`/`saveGroupTrace` (already ledger-based); feed BK metadata (`groupSeq`/`sizeGroupSeq`/fallback reason) into it.
- Room steward watermarks reset on successful commit.
- Default: no memory ingestion of room notes (final BK behavior; `ingestObservation` wiring is a separate decision, see open questions).

### 8. Tests

- Restore `test/group-trace.test.js` and `test/room-compaction.test.js` from BK (they are the target contract; unstage the deletion in the integration repo first — Phase 0).
- Harness adaptation only where BK APIs genuinely diverged from UP; behavioral assertions unchanged.
- Add: OpenAI-only decision routing tests (no Kev/local path taken for rooms), commit-during-busy rejection, concurrent-save preservation during commit, drain race tests from RV.
- Adjacent suites that must stay green: `switch-keeps-input`, `room-races`, `delivery-dedup`, `delivery-durability`, `bot-call-return`, `follow-through`.

### 9. Docs/config

- README + README.zh.md: `roomMoveTokens` option (default 60 000; 1.5× forces rotation).

## Parallel changes and how they interact

| Change | Overlap | Interaction | Sequencing |
|---|---|---|---|
| RE: worker Run-ended + exact-result acceptance | `store.js` save structure; small `parts.js` taskPage region | Room notes must represent `needsFollowUp`/unverified results truthfully; transactions coexist on the `writing` queue | Port after room compaction, refactor shared conditional-write primitive then |
| HI: handoff-note search | `groups.js`/`constants.js` tool registration only | Actual scope is own individual notes — group sessions denied. Room notes need a separate room-membership-scoped search design; no indexing by default | Independent; after note semantics stabilize |
| Cloud decision-notification safety | none in host files | Complementary invariant: absent card ≠ answered; busy checks already block rotation on live question/view cards | Independent; port from the tested scratch diff, not the branch |

## Verification order

1. Restored room suites green, then adjacent recovery suites.
2. `npm run build` + `node scripts/build-client.mjs --check` (client unaffected expected, but verified).
3. `npm run lint`.
4. Full `npm test`.
5. Smoke bench on free ports (host change).
6. App tests/build/pack/check-packed; asar inspection.
7. Only then, with explicit user approval: install.

## Commit plan

1. Restore legacy room-architecture tests (harness-adapted).
2. `commitRoomPart` in store.js + tests.
3. Room transcript sizing + OpenAI-only decisioning + trigger hooks.
4. Room notes, watermarks, startSwitch injection, drain hardening.
5. Trace/metadata + reconciliation fixes.

## Coordination protocol with the parallel agent

Validated 2026-11-28 by their compatibility run at `4bcb75ff` (scratch copy, neither worktree touched): exact-result acceptance and `commitRoomPart` preserve each other in both write orders because both serialize on the same `writing` queue; stale operations are rejected. Consequences:

- No semantic merge of the two store transactions is needed; the shared-primitive refactor stays a later cleanup.
- The acceptance work must not restructure `save` until the startSwitch injection lands, or both agents edit the same moving target.
- Merge gate (their step 3-5): a real room rotation with input injected before commit, after commit, and during forwarding, while a result is unread and approvals are pending — messages exactly once, unread state survives, approvals stay task-bound, notes stay private.
- Failure accounting invariant: nothing outside the 27 room-contract tests plus the 11 known pre-existing regressions; loopback-blocked failures are environmental and tracked separately.

## Open questions

1. Whether room notes should ingest into memory (`ingestObservation`) — default no; needs the room-membership privacy design first.
2. Whether the OpenAI-only rule stays scoped to room compaction or extends to all steward decisions — default scoped to rooms.
3. Whether `handoffPending` is redundant for rooms given flush-before-commit ordering — keep for uniformity unless verification shows otherwise.
4. Whether to merge the 15 newest upstream commits before or after this port — the port targets the current integration state either way.

## Implementation outcome (2026-11-28)

Implemented in commits up to `a0c06ea0`. Both contract suites pass: group-trace.test.js 23/23, room-compaction.test.js 9/9; focused regression (switch-keeps-input, room-races, delivery-dedup, store) 88/88; lint clean.

Divergences from the plan as written:

- The drain is one loop (`drainSwitchInput`) that re-reads both the carry queue and the old inbox until neither holds input through a successful forward; it runs at the end of moveOn, after schedules move, and after archival.
- Late input inserted into a retired part is handed on by an `agent/inbox/inserted` hook keyed on `pastOwners` — upstream never had one; the backup did.
- Room rotations record their decision in the trace as steward provenance (`{ action, steward: true, model }` in the kevDecision slot) because a room decision never consults Kev.
- Room handoff notes are readable through `read_group_chat` with `part N`, and the latest-messages read names the newest one.
- Harness adaptations where upstream genuinely diverged from the backup: mock agents carry `status: 'idle'`; the steward decision arrives through `assembleLlm` purpose `compaction`; notes are read through `readSegmentNote` (upstream externalizes them); folder functions are mocked consistently because upstream's `followFolder` re-rotates a mismatched fresh part; the mock session records admitted prompts in its event log before flush, as a real session does.
