# Approved exception: metered-fork cache key

The maintainer approved this **one exception** to the [DSH no-patching rule](../../AGENTS.md#hard-rules) on 2026-11-28. It covers only the build-time, hash-pinned payload for `@deepseek-ai/dsh-llm-pi-ai` **0.2.2-rc.5**. The SDK `@earendil-works/pi-ai` **1.6.0** is separately pinned and guarded, not patched by this exception. No other package, version, purpose or patch is authorized: if DSH lacks anything else, stop and say so.

## Purpose and boundaries

The adapter adds a cache-key-only hook so a host-verified `openai-metered` child fork can reuse its parent's `prompt_cache_key` without substituting the parent session identity. The DS Bot host supplies the affinity only for verified lineage and matching route/account scope. Routing hooks, headers, usage and session ownership must remain the child's; cache-off must omit the key. No callback or missing lineage leaves ordinary adapter behavior intact. This is a request-behavior guarantee to verify, not a claim of cache hits or billing savings.

The payload changes eleven files within that one adapter package, including its runtime, source, metadata and generated types/maps. See [the payload README](../../app/build/metered-adapter/README.md) and manifest for the exact files and hashes.

## Enforcement and reversal

The [patcher](../../app/scripts/metered-adapter.mjs) checks adapter and SDK versions, SDK guards, and before/after SHA-256 hashes; it fails closed on an unexpected or partially patched tree. `predist` and `prepack` apply the payload. The existing before-pack hook verifies it; the after-pack hook reads the packaged runtime back from `app.asar` on macOS/Windows (or the unpacked Linux app), checks its hash, and writes a receipt. The macOS/Windows ASAR check also rejects duplicate adapter copies. The dist wrapper explicitly passes both hooks, including when a custom config replaces the default.

To revert to the stock adapter, remove the payload and patcher, remove only their calls/imports from the before/after-pack hooks and package scripts, and remove any now-unused after-pack hook references from `app/electron-builder.yml` and `app/scripts/dist.mjs`. Preserve the unrelated before-pack checks and frontend build steps. Reinstall the locked dependencies in a clean build tree so already-patched `node_modules` cannot persist, then verify the packaged adapter is stock. Removing the payload alone makes the current build fail; it does not restore already-patched bytes. The resulting build has no metered fork-cache parity unless independently supported upstream.

## UPG-001: every DS Bot or DSH upgrade

On the **exact candidate build**, test serialized requests offline for both **Responses** and **Chat Completions**. Check that only eligible parent/child forks share the parent cache key; unrelated sessions do not. Check child routing, identity headers and usage, cache-off omission, and normal behavior without the override. If the override is unsupported, verify ordinary-child fallback for both protocols and record **verified fallback — metered parity unavailable**. Unverified behavior blocks release sign-off; fallback is not a parity pass.

For the present pinned candidate, the following checks run from `app/` after dependencies and the patch are in place:

```sh
npm run verify:adapter
node --test test/metered-adapter.test.mjs test/before-pack.test.mjs
```

These are build guards, **not** a substitute for UPG-001's packaged, offline wire tests. The integrated fixture is `ds-bot/test/bot-tasks.test.js`, with test name `real DS Bot task fork through real DSH serializer`; run it against the actual packaged candidate using an isolated offline mock transport for each protocol and stock-fallback control. Record the candidate/build hash, exact commands, test logs and outcome in the release review. A version bump fails the current guard; this exception does not authorize patching the new version. Stop for a separate decision rather than shipping an unverified or silently changed patch.

The 0.4.1 scratch-build receipt recorded both protocols and fallback against an unsigned verification artifact; it does not establish that any later build, installed app or paid API works.
.