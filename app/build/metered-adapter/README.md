# Metered-fork cache affinity patch (pinned build input)

This directory is the reproducible input for the experimental metered cache-key adapter patch. The
desktop build applies it to the bundled `@deepseek-ai/dsh-llm-pi-ai` 0.2.2-rc.5 dependency; nothing
here is a DeepSeek Harness source fork or a runtime remote fetch. It was derived from the verified
offline work recorded for DS Bot 0.4.1 and is still an unsigned verification artifact, not a
release claim. The policy that allows this payload, its exact scope, and its reversion steps are
recorded in
[`docs/plans/2026-11-28-metered-adapter-patch-exception.md`](../../../docs/plans/2026-11-28-metered-adapter-patch-exception.md);
it covers this package version and nothing else.

## What the build does

`scripts/metered-adapter.mjs` (run by `npm run patch:adapter`, which `predist` and `prepack` call):

1. checks that the dependency pair is exactly the verified one — adapter `0.2.2-rc.5`, SDK
   `@earendil-works/pi-ai` `1.6.0` — and that the SDK's cache-key clamp file is the verified one;
2. accepts only a pristine dependency tree or one already carrying these exact patched bytes, and
   refuses anything else;
3. lands the files below and asserts each one's SHA-256 equals `manifest.json`'s `after` hash;
4. writes `state.json` (git-ignored), the marker `beforePack` asserts.

`scripts/before-pack.mjs` refuses to package when the marker or any patched hash is missing.
`scripts/after-pack.mjs` then reads the bundled adapter out of the produced `app.asar`, asserts its
runtime hash and that there is exactly one copy, and writes `dist-pack/metered-adapter-receipt.json`
beside the app. A version bump of either package fails the build instead of shipping the stock
adapter.

## Files

| File | Source |
|---|---|
| `runtime.patch` | `lib/index.js`: the pinned `withCacheKey` hook, applied as a diff and checked against its verified SHA-256 |
| `files/package.json`, `files/src/*.ts` | patched dependency sources (the SDK range moves to the version whose exported clamp is imported) |
| `files/lib/types/*.d.ts`, `*.d.ts.map` | regenerated declarations and source maps (see below) |
| `manifest.json` | versions, before/after SHA-256 for every touched file, SDK guards |
| `tsconfig.generated.json` | exact options of the declaration generator |

## Types and maps

The published package's `lib/types` came from its own TypeScript build, which the app does not run.
The declarations were regenerated from the patched `src` with TypeScript 6.0.3 and this
`tsconfig.generated.json` at the package layout (`rootDir: src`, `outDir: lib/types`), so the maps
keep the package's `../../src/...` source paths. With these options the generator reproduces the
pristine published `adapter.d.ts` and `index.d.ts` byte-for-byte, and the untouched declarations
(`auth`, `catalog`, `login`, `models`, `types`) byte-for-byte as well. `npm run
verify:adapter` does not run a compiler; the replay is a separate, explicit check:

```sh
DS_BOT_TYPESCRIPT=/path/to/typescript/lib/tsc.js node scripts/metered-adapter.mjs verify-generated
```

It re-emits from the patched `src` in a package copy and asserts the six generated files match the
pinned bytes. `lib/types/*.js.map` are upstream artifacts for per-file `lib/*.js` files that the
published package does not ship; they map no shipped file and are left untouched. The app has no
lint or typecheck script of its own; the app test suite covers the guard and the hook wiring.

## Limits

This is the same experimental patch the 0.4.1 packaging verified: no cache-hit, billing, cost or
paid-API claim; the package remains unsigned; upstream still owns a final review of the adapter
change and its publication. Do not install this build as a release without the separate release
gates in the desktop receipt.
