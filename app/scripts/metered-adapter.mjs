// The metered-fork cache affinity patch for the bundled pi-ai adapter.
//
// The patch is a verified, pinned build input (build/metered-adapter/): the exact bytes of every
// file it changes, plus a guard that only lets them land on the two package versions they were
// verified against. A build must never ship the unpatched adapter: `npm run dist`/`pack` apply it
// first, beforePack refuses to package an unpatched or partially patched tree, and afterPack
// re-reads the produced app archive and refuses to finish unless the adapter inside it carries the
// patched runtime bytes.
//
// Usage:
//   node scripts/metered-adapter.mjs apply    # guard, then patch an unpatched or already patched tree
//   node scripts/metered-adapter.mjs verify   # assert the tree and the recorded marker agree
//   node scripts/metered-adapter.mjs check    # dry run: report what apply would do, change nothing
//   node scripts/metered-adapter.mjs verify-generated
//                                             # replay the declaration/map generation (needs DS_BOT_TYPESCRIPT)
import { createHash } from 'node:crypto'
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const payloadDir = join(root, 'build', 'metered-adapter')
const manifestFile = join(payloadDir, 'manifest.json')
const markerFile = join(payloadDir, 'state.json')
const adapterRel = 'node_modules/@deepseek-ai/dsh-llm-pi-ai'
const sdkRel = 'node_modules/@earendil-works/pi-ai'

/** @param {Buffer|string} value - Bytes to hash. @returns {string} lower-case hex SHA-256 */
export function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

/** @param {string} file - Path of a regular file. @returns {string|undefined} its SHA-256, or undefined when absent */
function fileSha(file) {
  return existsSync(file) ? sha256(readFileSync(file)) : undefined
}

/** @param {string} file - Path of a regular file. @returns {string} its SHA-256 */
function requireSha(file) {
  const hash = fileSha(file)
  if (hash === undefined) throw new Error(`metered-adapter: missing required file ${file}`)
  return hash
}

/** Reject anything but a real package path (not a symlink; files not hard-linked). @param {string} file - Path to check */
function assertIndependentPath(file) {
  if (!existsSync(file)) throw new Error(`metered-adapter: missing required dependency path ${file}`)
  if (realpathSync(file) !== resolve(file)) throw new Error(`metered-adapter: ${file} is a symlink or does not resolve to itself`)
  const stat = lstatSync(file)
  if (stat.isFile() && stat.nlink !== 1) throw new Error(`metered-adapter: ${file} is hard-linked; patch a fresh dependency install`)
}

/** @param {string} dir - An app directory, possibly reached through a symlink. @returns {string} its canonical path */
function canonicalDir(dir) {
  return realpathSync(dir)
}

/** @param {string} json - An object to parse. @returns {Record<string, any>} the parsed value */
function parseJson(json) {
  return /** @type {Record<string, any>} */ (JSON.parse(json))
}

/** @param {string} appDir - The app directory. @returns {{ manifest: any, manifestSha: string }} */
function loadManifest(appDir) {
  const manifest = parseJson(readFileSync(manifestFile, 'utf8'))
  return { manifest, manifestSha: sha256(readFileSync(manifestFile)) }
}

/**
 * The version/path guard: the patch only applies to the exact package pair it was verified against.
 * @param {string} appDir - The app directory.
 * @param {Record<string, any>} manifest - The parsed manifest.
 */
export function guardVersions(appDir, manifest) {
  appDir = canonicalDir(appDir)
  if (manifest.marker !== 'dsbot-metered-adapter/v1') throw new Error(`metered-adapter: unknown manifest marker ${String(manifest.marker)}`)
  for (const entry of [manifest.adapter, manifest.sdk]) {
    const dir = join(appDir, 'node_modules', ...entry.package.split('/'))
    assertIndependentPath(dir)
    const pkgFile = join(dir, 'package.json')
    assertIndependentPath(pkgFile)
    const actual = parseJson(readFileSync(pkgFile, 'utf8'))
    if (actual.name !== entry.package || actual.version !== entry.version)
      throw new Error(`metered-adapter: refusing: ${entry.package} is ${String(actual.version)}, the verified patch requires ${entry.version}. Re-derive the patch for the new version; a silent unpatched build is not allowed.`)
  }
  for (const [rel, expected] of Object.entries(manifest.guards)) {
    const file = join(appDir, 'node_modules', ...rel.split('/'))
    if (fileSha(file) !== expected)
      throw new Error(`metered-adapter: refusing: the pinned SDK file ${rel} does not match the verified bytes. The patch's import and cache-key clamp were verified against pi-ai ${manifest.sdk.version} exactly.`)
  }
}

/**
 * Apply a unified diff with exact line matching. Supports any number of hunks in one file.
 * @param {string} source - The text to patch.
 * @param {string} patch - The diff for that one file.
 * @param {string} label - The path to name in errors.
 * @returns {string} the patched text
 */
export function applyUnifiedDiff(source, patch, label) {
  const lines = patch.split('\n')
  if (lines.at(-1) === '') lines.pop()
  const header = lines.findIndex(line => line.startsWith('@@ '))
  if (header < 0) throw new Error(`metered-adapter: ${label}: patch has no hunks`)
  if (!lines[0].startsWith('--- ') || !lines[1].startsWith('+++ ')) throw new Error(`metered-adapter: ${label}: malformed patch header`)
  const sourceLines = source.match(/[^\n]*\n|[^\n]+$/g) ?? []
  const result = []
  let cursor = 0
  for (let index = header; index < lines.length; index += 1) {
    const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u.exec(lines[index])
    if (match === null) {
      // Continuation of the previous hunk's change lines is handled below; anything else is malformed.
      if (/^[ +\-\\]/u.test(lines[index])) throw new Error(`metered-adapter: ${label}: hunk line outside a hunk: ${lines[index]}`)
      continue
    }
    const oldStart = Number(match[1]) - 1
    const oldCount = match[2] === undefined ? 1 : Number(match[2])
    if (oldStart < cursor) throw new Error(`metered-adapter: ${label}: overlapping hunks`)
    result.push(...sourceLines.slice(cursor, oldStart))
    cursor = oldStart
    let oldSeen = 0
    let index2 = index + 1
    for (; index2 < lines.length; index2 += 1) {
      const line = lines[index2]
      if (line.startsWith('@@ ') || line.startsWith('--- ')) break
      if (line === '') continue
      const kind = line[0]
      const body = line.slice(1)
      if (kind === ' ') {
        if (sourceLines[cursor] !== body + '\n' && sourceLines[cursor] !== body) throw new Error(`metered-adapter: ${label}: context mismatch at line ${String(cursor + 1)}: ${JSON.stringify(body)}`)
        result.push(sourceLines[cursor])
        cursor += 1
        oldSeen += 1
      } else if (kind === '-') {
        if (sourceLines[cursor] !== body + '\n' && sourceLines[cursor] !== body) throw new Error(`metered-adapter: ${label}: removal mismatch at line ${String(cursor + 1)}: ${JSON.stringify(body)}`)
        cursor += 1
        oldSeen += 1
      } else if (kind === '+') {
        result.push(body + '\n')
      } else if (kind === '\\') {
        continue
      } else throw new Error(`metered-adapter: ${label}: unexpected diff line ${JSON.stringify(line)}`)
    }
    if (oldSeen !== oldCount) throw new Error(`metered-adapter: ${label}: hunk expected ${String(oldCount)} old lines, matched ${String(oldSeen)}`)
    index = index2 - 1
  }
  result.push(...sourceLines.slice(cursor))
  return result.join('')
}

/** @param {string} file - Destination path. @param {string|Buffer} bytes - New contents. */
function writeAtomically(file, bytes) {
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.metered-adapter.tmp`
  writeFileSync(temp, bytes)
  renameSync(temp, file)
}

/**
 * Whether the package currently holds the patched bytes for every file.
 * @param {string} adapterDir - The adapter package directory.
 * @param {Record<string, any>} manifest - The parsed manifest.
 * @returns {{ patched: boolean, pristine: boolean, foreign: string[] }} the state
 */
function packageState(adapterDir, manifest) {
  let patched = true
  let pristine = true
  const foreign = []
  for (const [rel, entry] of Object.entries(manifest.files)) {
    const hash = fileSha(join(adapterDir, rel)) ?? null
    if (hash !== entry.after) patched = false
    if (hash !== entry.before) pristine = false
    if (hash !== entry.before && hash !== entry.after) foreign.push(rel)
  }
  return { patched, pristine, foreign }
}

/**
 * Apply the pinned patch to an unpatched or already patched dependency tree.
 * @param {{ appDir?: string, dryRun?: boolean, log?: (line: string) => void, marker?: boolean, markerPath?: string }} [options] - Options.
 * @returns {{ status: 'applied'|'already'|'would-apply', manifestSha: string }} what happened
 */
export function applyMeteredAdapter(options = {}) {
  const appDir = canonicalDir(options.appDir ?? root)
  const log = options.log ?? ((line) => { console.log(line) })
  const { manifest, manifestSha } = loadManifest(appDir)
  guardVersions(appDir, manifest)
  const adapterDir = join(appDir, adapterRel)
  const state = packageState(adapterDir, manifest)
  if (state.foreign.length > 0)
    throw new Error(`metered-adapter: refusing to patch: these files match neither the pristine ${manifest.adapter.version} bytes nor the verified patched bytes: ${state.foreign.join(', ')}. Restore the pinned dependency and build again.`)
  if (state.patched) {
    if (!options.dryRun && options.marker !== false) writeMarker(appDir, manifest, manifestSha, log, options.markerPath)
    log(`metered-adapter: adapter already patched (${String(Object.keys(manifest.files).length)} files verified)`)
    return { status: 'already', manifestSha }
  }
  if (!state.pristine)
    throw new Error('metered-adapter: refusing to patch: the dependency is partially patched. Restore the pinned dependency and build again.')
  log(`metered-adapter: applying ${String(Object.keys(manifest.files).length)} pinned files from build/metered-adapter (${manifestSha.slice(0, 12)})`)
  for (const [rel, entry] of Object.entries(manifest.files)) {
    const file = join(adapterDir, rel)
    let bytes
    if (entry.payload === 'runtime.patch') bytes = applyUnifiedDiff(readFileSync(file, 'utf8'), readFileSync(join(payloadDir, 'runtime.patch'), 'utf8'), rel)
    else if (typeof entry.payload === 'string') bytes = readFileSync(join(payloadDir, entry.payload))
    else throw new Error(`metered-adapter: no payload for ${rel}`)
    if (sha256(bytes) !== entry.after)
      throw new Error(`metered-adapter: generated bytes for ${rel} do not match the pinned SHA-256; refusing to write them`)
    if (options.dryRun) continue
    writeAtomically(file, bytes)
    if (fileSha(file) !== entry.after) throw new Error(`metered-adapter: ${rel} did not land with the pinned SHA-256`)
  }
  if (options.dryRun) return { status: 'would-apply', manifestSha }
  if (options.marker !== false) writeMarker(appDir, manifest, manifestSha, log, options.markerPath)
  log('metered-adapter: patch applied and verified')
  return { status: 'applied', manifestSha }
}

/**
 * Write the marker beforePack asserts.
 * @param {string} appDir - The app directory.
 * @param {Record<string, any>} manifest - The parsed manifest.
 * @param {string} manifestSha - SHA-256 of the manifest file.
 * @param {((line: string) => void)|undefined} log - Logger.
 */
function writeMarker(appDir, manifest, manifestSha, log, markerPath = markerFile) {
  const marker = {
    marker: manifest.marker,
    app: parseJson(readFileSync(join(appDir, 'package.json'), 'utf8')).version,
    adapter: manifest.adapter,
    sdk: manifest.sdk,
    payload: {
      manifest_sha256: manifestSha,
      runtime_patch_sha256: requireSha(join(payloadDir, 'runtime.patch')),
      types: manifest.types,
    },
    files: Object.fromEntries(Object.entries(manifest.files).map(([rel, entry]) => [rel, entry.after])),
  }
  writeAtomically(markerPath, `${JSON.stringify(marker, null, 2)}\n`)
  log?.(`metered-adapter: marker written to ${markerPath}`)
}

/**
 * Assert that the tree holds exactly the patched bytes recorded in the marker.
 * @param {{ appDir?: string, markerPath?: string, log?: (line: string) => void }} [options] - Options.
 * @returns {Record<string, any>} the marker
 */
export function verifyMeteredAdapter(options = {}) {
  const appDir = canonicalDir(options.appDir ?? root)
  const markerPath = options.markerPath ?? markerFile
  const { manifest, manifestSha } = loadManifest(appDir)
  guardVersions(appDir, manifest)
  if (!existsSync(markerPath))
    throw new Error(`metered-adapter: ${markerPath} is missing. The metered adapter patch was not applied; run "npm run patch:adapter" before packaging. Refusing to package an unpatched adapter.`)
  const marker = parseJson(readFileSync(markerPath, 'utf8'))
  if (marker.marker !== manifest.marker) throw new Error(`metered-adapter: marker ${String(marker.marker)} does not belong to this patch payload`)
  if (marker.payload?.manifest_sha256 !== manifestSha)
    throw new Error('metered-adapter: the marker was written from a different patch payload; run "npm run patch:adapter" again')
  if (marker.adapter?.version !== manifest.adapter.version || marker.sdk?.version !== manifest.sdk.version)
    throw new Error('metered-adapter: the marker records different package versions; run "npm run patch:adapter" again')
  const adapterDir = join(appDir, adapterRel)
  for (const [rel, entry] of Object.entries(manifest.files)) {
    const hash = fileSha(join(adapterDir, rel))
    if (hash !== entry.after) throw new Error(`metered-adapter: ${rel} is ${hash ?? 'missing'}, expected the patched ${entry.after}. Refusing to package an unpatched adapter.`)
    if (marker.files?.[rel] !== entry.after) throw new Error(`metered-adapter: the marker's hash for ${rel} does not match the patch payload`)
  }
  return marker
}

/**
 * Read the adapter runtime bytes out of a packaged app and assert they are the patched bytes.
 * @param {{ appOutDir: string, platform: string, arch?: string, appDir?: string, log?: (line: string) => void }} options - Pack context.
 * @returns {{ asar: string, entry: string, sha256: string, marker: Record<string, any> }} the receipt
 */
export function verifyPackagedAdapter(options) {
  const appDir = options.appDir ?? root
  const { manifest, manifestSha } = loadManifest(appDir)
  const marker = verifyMeteredAdapter({ appDir, log: options.log })
  const log = options.log ?? ((line) => { console.log(line) })
  const entry = `${adapterRel}/lib/index.js`
  const expected = manifest.files['lib/index.js'].after
  let file
  let bytes
  if (options.platform === 'linux') {
    file = join(options.appOutDir, 'resources', 'app', ...entry.split('/'))
    if (!existsSync(file)) throw new Error(`metered-adapter: the packaged app has no ${entry}`)
    bytes = readFileSync(file)
  } else {
    // macOS gets appOutDir/<product>.app/Contents/Resources/app.asar; Windows <unpacked>/resources/app.asar.
    const bundle = options.platform === 'darwin'
      ? readdirSync(options.appOutDir).filter((name) => name.endsWith('.app')).map((name) => join(options.appOutDir, name, 'Contents', 'Resources', 'app.asar'))
      : [join(options.appOutDir, 'resources', 'app.asar')]
    file = bundle.find((candidate) => existsSync(candidate))
    if (file === undefined) throw new Error(`metered-adapter: the packaged app has no app.asar under ${options.appOutDir}`)
    const { listPackage, extractFile } = requireAsar(appDir)
    const copies = listPackage(file).map(path => path.replace(/^\//, '')).filter(path => path === entry || path.endsWith(`/${entry}`))
    if (copies.length !== 1) throw new Error(`metered-adapter: expected exactly one bundled adapter runtime, found ${String(copies.length)}: ${copies.join(', ')}`)
    bytes = extractFile(file, copies[0])
  }
  const hash = sha256(bytes)
  if (hash !== expected) throw new Error(`metered-adapter: the packaged adapter is ${hash}, not the patched ${expected}. Refusing to finish this build.`)
  const receipt = { asar: file, entry, sha256: hash, marker }
  const receiptFile = join(dirname(options.appOutDir), 'metered-adapter-receipt.json')
  writeAtomically(receiptFile, `${JSON.stringify({ ...receipt, manifestSha, app: marker.app, platform: options.platform, arch: options.arch }, null, 2)}\n`)
  log(`metered-adapter: packaged adapter verified (${hash}); receipt at ${receiptFile}`)
  return receipt
}

/** @param {string} appDir - The app directory. @returns {{ listPackage: (file: string) => string[], extractFile: (file: string, entry: string) => Buffer }} the asar API */
function requireAsar(appDir) {
  const require = createRequire(join(appDir, 'package.json'))
  return require('@electron/asar')
}

/**
 * Replay the pinned TypeScript declaration/map generation and compare it with the payload bytes.
 * This is the regeneration check for the generated types; it is not part of a normal build because
 * the compiler is not an app dependency. Set DS_BOT_TYPESCRIPT to a tsc executable to run it.
 * @param {{ appDir?: string, tsc?: string, log?: (line: string) => void }} [options] - Options.
 */
export function verifyGeneratedTypes(options = {}) {
  const appDir = canonicalDir(options.appDir ?? root)
  const tsc = options.tsc ?? process.env.DS_BOT_TYPESCRIPT
  const log = options.log ?? ((line) => { console.log(line) })
  if (!tsc) throw new Error('metered-adapter: set DS_BOT_TYPESCRIPT to a TypeScript tsc executable to replay the declaration generation')
  const { manifest } = loadManifest(appDir)
  guardVersions(appDir, manifest)
  const adapterDir = join(appDir, adapterRel)
  // The emitted maps name their source relative to lib/types, so the replay runs in a package
  // copy at the same layout the declarations were generated in; a foreign outDir shifts the paths.
  const replay = join(appDir, 'node_modules/@deepseek-ai', `dsh-llm-pi-ai-replay-${String(process.pid)}`)
  rmSync(replay, { recursive: true, force: true })
  try {
    cpSync(adapterDir, replay, { recursive: true })
    copyFileSync(join(payloadDir, 'tsconfig.generated.json'), join(replay, 'tsconfig.replay.json'))
    const run = tsc.endsWith('.js') || tsc.endsWith('.cjs') || tsc.endsWith('.mjs')
      ? spawnSync(process.execPath, [tsc, '-p', 'tsconfig.replay.json'], { cwd: replay, encoding: 'utf8' })
      : spawnSync(tsc, ['-p', 'tsconfig.replay.json'], { cwd: replay, encoding: 'utf8' })
    if (run.error) throw run.error
    // Semantic errors from peer-version type drift in unrelated files do not stop declaration emit;
    // only a run that produced nothing for the patched files is fatal here.
    if (!existsSync(join(replay, 'lib/types/adapter.d.ts')))
      throw new Error(`metered-adapter: declaration replay produced no output (exit ${String(run.status)}): ${(run.stderr ?? '').split('\n').slice(0, 5).join(' ')}`)
    const compared = []
    for (const rel of Object.keys(manifest.files).filter(rel => rel.startsWith('lib/types/'))) {
      const emitted = readFileSync(join(replay, rel))
      const expected = readFileSync(join(payloadDir, manifest.files[rel].payload))
      if (sha256(emitted) !== sha256(expected)) throw new Error(`metered-adapter: replay of ${rel} does not reproduce the pinned bytes`)
      compared.push(rel)
    }
    // Fidelity check: files the patch does not touch must replay to the shipped declaration bytes.
    for (const rel of ['auth.d.ts', 'login.d.ts', 'models.d.ts', 'types.d.ts']) {
      const emitted = readFileSync(join(replay, 'lib/types', rel))
      const shipped = readFileSync(join(adapterDir, 'lib/types', rel))
      if (sha256(emitted) !== sha256(shipped)) throw new Error(`metered-adapter: the generator does not reproduce the untouched ${rel}; its output is not the package's declaration style`)
    }
    log(`metered-adapter: TypeScript declaration replay reproduces ${compared.join(', ')} and the untouched declarations`)
  } finally {
    rmSync(replay, { recursive: true, force: true })
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const command = process.argv[2] ?? 'apply'
  try {
    if (command === 'apply') applyMeteredAdapter()
    else if (command === 'check' || command === '--check') applyMeteredAdapter({ dryRun: true })
    else if (command === 'verify') {
      const marker = verifyMeteredAdapter()
      console.log(`metered-adapter: verified ${String(Object.keys(marker.files).length)} patched files against ${marker.adapter.version} / ${marker.sdk.version}`)
    } else if (command === 'verify-generated') verifyGeneratedTypes()
    else throw new Error(`metered-adapter: unknown command ${command}`)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
