# Context Maintenance Operations

Use this reference when the user asks to compact, rotate, inspect, or automate maintenance of long Bot conversations. It describes the supported maintenance surface; do not invent one-off controls for a single chat or request.

## Supported operation

The host operation is the `sweep-idle-parts` channel endpoint. Settings → Overview → Team → **Compact idle chats** is a thin UI entry point over the same operation, not a separate implementation.

Payload:

```json
{
  "scope": "all",
  "dryRun": false
}
```

- `scope: "own"` — private Bot own chats only.
- `scope: "rooms"` — group/shared room parts and each Bot's current room member part only.
- `scope: "all"` — both private and room parts; this is the UI default.
- `dryRun: true` — asks the steward and reports what would happen without compacting or rotating.

Every result row includes the session `id`, `botId` when applicable, `roomId` when applicable, `action`, `status`, and measured `tokens`/`messages` when available. Important statuses include `compacted`, `started`, `active`, `waiting`, `too-short`, `too-few-tokens`, `steward-declined`, `steward-failed`, `maintenance-failed`, `room-busy`, `pending`, `live-activity`, `recently-active`, `switching`, `checking`, `unplaced`, and `unavailable`.

## Safety contract

The sweep never edits session files directly. It uses the live host's normal agent/session machinery and skips chats that are active, busy, waiting on a question/view, already switching, currently being checked, or still have live shell jobs/subagents. Rooms are skipped while the room is busy. A failed steward or compaction for one chat is reported in that chat's row and must not abort the rest of the sweep.

The steward still chooses `compact` or `switch`; this operation is not a blind force-compaction control. `compact` condenses in place where the backend supports it. `switch` writes or reuses a handoff and starts a fresh part. If compaction does not make enough room, rotation may follow.

## Room semantics

A Bot's room member session is a real model or local-agent context and can be compacted or rotated. The shared room session is primarily the group relay/ledger: it can rotate to a fresh room part, but it is not checkpoint-compacted as if it were one Bot's private model context. Do not report a shared-room rotation as a member compaction.

## Model routing

`maintenanceModel` is the configured host maintenance writer for checkpoint summaries and handoff notes. `stewardModel` is the more specific steward-decision route; it falls back to `maintenanceModel`, then to the conversation's own model.

For local-agent Bots (Devin CLI, Codex CLI, Claude, Grok CLI, custom ACP), the CLI remains the primary steward/compactor because it owns hidden working context that the DSH transcript may not contain. In user-requested maintenance only, a local CLI steward failure may fall back to `maintenanceModel`; if the local note writer then fails, the handoff note may also be written from the saved DSH transcript. This fallback is a recovery path, not the preferred path, because the transcript can omit hidden CLI-internal context.

## Operational rules

1. Prefer `dryRun: true` first when diagnosing why chats are or are not maintained.
2. Run the narrowest useful scope: `rooms` for room maintenance, `own` for private chats, `all` for the normal user-requested sweep.
3. Read the per-row report before retrying. Do not repeatedly run the sweep against rows marked active, waiting, pending, switching, or live-activity.
4. Treat `steward-declined` as a decision/reporting outcome, not proof that the chat is small. If it appears repeatedly on large chats, inspect steward raw-output handling and provider health before asking for a force mode.
5. Never hand-edit `bot/state.json`, session logs, segment notes, or local-agent metadata to simulate maintenance.
