#!/usr/bin/env node
// Measures provider prompt-cache behavior for the same structured workload across
// Codex threads and direct metered-model sessions. The runner never prints or
// writes credentials; direct runs read the API key only through the named
// environment variable.
import { createRequire } from 'node:module'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createHash, randomUUID } from 'node:crypto'

export const SCENARIOS = ['codex-fresh', 'codex-continued', 'codex-resumed', 'direct-metered', 'direct-forked']
const DIRECT_PROVIDER = 'openai-metered'
const SYSTEM = 'You are running a prompt-cache benchmark. Answer the question directly and briefly. Do not use tools.'

function prng(seed) {
  let x = 2166136261
  for (const ch of String(seed)) x = Math.imul(x ^ ch.charCodeAt(0), 16777619) >>> 0
  return () => {
    x ^= x << 13; x >>>= 0
    x ^= x >>> 17
    x ^= x << 5; x >>>= 0
    return x / 0x100000000
  }
}

export function benchmarkWorkload(seed, targetTokens = 2400) {
  const random = prng(seed)
  const adjectives = ['amber', 'brisk', 'careful', 'delta', 'elastic', 'formal', 'gentle', 'hidden', 'inland', 'joint', 'keen', 'lucid']
  const nouns = ['anchor', 'boundary', 'carbon', 'diagram', 'engine', 'fabric', 'granule', 'harbor', 'inlet', 'jigsaw', 'kernel', 'lattice']
  const verbs = ['aligns', 'buffers', 'carries', 'divides', 'encrypts', 'filters', 'gathers', 'holds', 'indexes', 'joins', 'keeps', 'layers']
  const objects = ['memory', 'packets', 'queries', 'records', 'segments', 'sessions', 'tokens', 'units', 'vectors', 'windows', 'workloads', 'yield']
  const sentences = []
  let words = 0
  let index = 0
  while (words < targetTokens) {
    const pick = list => list[Math.floor(random() * list.length)]
    const serial = `${seed}-${String(index).padStart(4, '0')}`
    const sentence = `${serial}: The ${pick(adjectives)} ${pick(nouns)} ${pick(verbs)} ${pick(objects)} while observer ${Math.floor(random() * 1000000)} records invariant ${Math.floor(random() * 1000000)}.`
    sentences.push(sentence)
    words += sentence.split(/\s+/).length
    index += 1
  }
  const document = sentences.join('\n')
  return {
    seed,
    approximateTokens: words,
    document,
    firstPrompt: `Read this benchmark document. Its invariant is the number in the final line.\n\n${document}\n\nQuestion one: in one short sentence, what kind of document is this?`,
    followupPrompt: 'Question two: answer with only the final invariant number from the document.',
  }
}

export function emptyUsage() {
  return { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0, calls: 0 }
}

export function addUsage(total, usage) {
  if (!usage || typeof usage !== 'object') return total
  total.inputTokens += usage.inputTokens ?? 0
  total.cacheReadTokens += usage.cacheReadTokens ?? 0
  total.cacheWriteTokens += usage.cacheWriteTokens ?? 0
  total.outputTokens += usage.outputTokens ?? 0
  total.reasoningTokens += usage.reasoningTokens ?? 0
  total.calls += 1
  return total
}

export function usageSummary(usage) {
  const inputTokens = usage?.inputTokens ?? 0
  const cacheReadTokens = usage?.cacheReadTokens ?? 0
  const cacheWriteTokens = usage?.cacheWriteTokens ?? 0
  const outputTokens = usage?.outputTokens ?? 0
  const reasoningTokens = usage?.reasoningTokens ?? 0
  const billedInput = inputTokens + cacheReadTokens + cacheWriteTokens
  return {
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    reasoningTokens,
    calls: usage?.calls ?? 1,
    billedInputTokens: billedInput,
    cacheHitRate: billedInput > 0 ? cacheReadTokens / billedInput : 0,
    uncachedInputTokens: inputTokens,
  }
}

function usageRecord(label, usage, extra = {}) {
  return { label, ...usageSummary(usage), ...extra }
}

function parseArgs(argv) {
  const options = {
    target: resolve(dirname(fileURLToPath(import.meta.url)), '..', '..'),
    scenarios: [...SCENARIOS],
    directModel: 'gpt-6.2-astra',
    codexModel: 'gpt-6-astra',
    api: 'openai-responses',
    apiKeyEnv: 'OPENAI_API_KEY',
    baseURL: 'https://api.openai.com/v1',
    effort: undefined,
    directEffort: undefined,
    codexEffort: 'low',
    prefixTokens: 2400,
    out: undefined,
    workdir: undefined,
    codexHome: undefined,
    codexCommand: 'codex',
  }
  const values = {
    '--target': 'target', '--out': 'out', '--direct-model': 'directModel', '--codex-model': 'codexModel',
    '--api': 'api', '--api-key-env': 'apiKeyEnv', '--base-url': 'baseURL', '--effort': 'effort',
    '--workdir': 'workdir', '--codex-home': 'codexHome', '--codex-command': 'codexCommand',
    '--direct-effort': 'directEffort', '--codex-effort': 'codexEffort',
  }
  const numbers = { '--prefix-tokens': 'prefixTokens' }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') options.help = true
    else if (arg === '--scenario') {
      const list = argv[++index]?.split(',').map(item => item.trim()).filter(Boolean) ?? []
      if (list.some(item => !SCENARIOS.includes(item))) throw new Error(`unknown scenario in ${list.join(',')}`)
      options.scenarios = list
    } else if (values[arg]) options[values[arg]] = argv[++index]
    else if (numbers[arg]) options[numbers[arg]] = Number(argv[++index])
    else throw new Error(`unknown argument ${arg}`)
  }
  if (!Number.isFinite(options.prefixTokens) || options.prefixTokens < 1200) throw new Error('--prefix-tokens must be at least 1200')
  if (!['openai-responses', 'openai-completions'].includes(options.api)) throw new Error('--api must be openai-responses or openai-completions')
  return options
}

function help() {
  return `usage: node dev/cache-benchmark.mjs [options]

Options:
  --target <repo>           DS Bot checkout to measure (default: this checkout)
  --scenario <a,b>          subset of ${SCENARIOS.join(',')}
  --direct-model <id>       direct metered model (default: gpt-6.2-astra)
  --codex-model <id>        Codex model (default: gpt-6-astra)
  --api <api>               openai-responses or openai-completions
  --api-key-env <NAME>      environment variable for the metered key (default: OPENAI_API_KEY)
  --base-url <url>          direct provider base URL (default: https://api.openai.com/v1)
  --codex-command <path>    Codex executable (default: codex)
  --codex-home <path>       CODEX_HOME for the run; omitted means the CLI's normal home
  --effort <level>          reasoning effort hint for both paths
  --direct-effort <level>   direct reasoning effort (default: adapter/model default)
  --codex-effort <level>    Codex reasoning effort (default: low)
  --prefix-tokens <n>       synthetic workload size, minimum 1200 (default: 2400)
  --workdir <dir>           scratch workdir for Codex threads
  --out <file>              write the JSON report here

Direct scenarios need the named API key. Codex scenarios use the signed-in Codex CLI.
Every scenario uses a unique synthetic document so earlier scenarios cannot warm later ones.`
}

async function importHarness(target, id) {
  const require = createRequire(import.meta.url)
  const roots = [join(target, 'ds-bot', 'dev', 'harness', 'node_modules'), join(target, 'dev', 'harness', 'node_modules')]
  try {
    return await import(pathToFileURL(require.resolve(id, { paths: roots })).href)
  } catch (error) {
    throw new Error(`cannot load ${id} from ${roots[0]}; run (cd ds-bot && npm run harness) in the target checkout first: ${error.message}`)
  }
}

export async function loadTarget(target) {
  target = resolve(target)
  const [cordis, llm, pi, sessions] = await Promise.all([
    importHarness(target, '@deepseek-ai/cordis'),
    importHarness(target, '@deepseek-ai/dsh-llm'),
    importHarness(target, '@deepseek-ai/dsh-llm-pi-ai'),
    importHarness(target, '@deepseek-ai/dsh-session'),
  ])
  const local = file => import(pathToFileURL(join(target, 'ds-bot', 'src', 'host', file)).href)
  const [chatgpt, codex, engines, discover] = await Promise.all([
    local('chatgpt.js'),
    local(join('local-agents', 'codex.js')),
    local(join('local-agents', 'engines.js')),
    local(join('local-agents', 'discover.js')),
  ])
  return { target, cordis, llm, pi, sessions, chatgpt, codex, engines, discover }
}


function headerPick(headers) {
  const picked = {}
  for (const name of ['session-id', 'x-client-request-id', 'x-ds-bot-cache-root']) {
    const value = headers?.get?.(name)
    if (value) picked[name] = value
  }
  return picked
}

async function requestBodyText(input, init) {
  if (typeof init?.body === 'string') return init.body
  if (init?.body instanceof Uint8Array) return Buffer.from(init.body).toString('utf8')
  if (typeof Request !== 'undefined' && input instanceof Request) return input.clone().text()
  return undefined
}

export function installFetchRecorder() {
  const original = globalThis.fetch
  const records = []
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input?.url
    const bodyText = await requestBodyText(input, init)
    const responsePromise = original(input, init)
    if (typeof url === 'string' && /\/v1\/(?:responses|chat\/completions)$/.test(new URL(url).pathname)) {
      const headers = new Headers(typeof input === 'object' && input?.headers ? input.headers : undefined)
      for (const [name, value] of new Headers(init?.headers)) headers.set(name, value)
      const index = records.length
      records.push({ index, url, bodyText, headers: headerPick(headers), status: undefined })
      try {
        const response = await responsePromise
        records[index].status = response.status
        return response
      } catch (error) {
        records[index].error = error?.message ?? String(error)
        throw error
      }
    }
    return responsePromise
  }
  return {
    records,
    restore: () => { if (globalThis.fetch !== original) globalThis.fetch = original },
  }
}

function payloadSummary(record) {
  if (!record) return undefined
  let payload = {}
  try { payload = JSON.parse(record.bodyText ?? '{}') } catch {}
  return {
    index: record.index,
    status: record.status,
    path: new URL(record.url).pathname,
    bodyBytes: Buffer.byteLength(record.bodyText ?? ''),
    bodySha256: createHash('sha256').update(record.bodyText ?? '').digest('hex'),
    promptCacheKey: typeof payload.prompt_cache_key === 'string' ? payload.prompt_cache_key : undefined,
    affinityHeaders: record.headers,
  }
}

function firstDivergence(a, b) {
  if (!a?.bodyText || !b?.bodyText) return undefined
  const limit = Math.min(a.bodyText.length, b.bodyText.length)
  let index = 0
  while (index < limit && a.bodyText[index] === b.bodyText[index]) index += 1
  return {
    commonPrefixChars: index,
    commonPrefixBytes: Buffer.byteLength(a.bodyText.slice(0, index)),
    firstDifferenceChar: index,
    shorterLengthChars: limit,
  }
}

function wireEvidence(first, second) {
  return {
    first: payloadSummary(first?.wire),
    second: payloadSummary(second?.wire),
    firstDivergence: firstDivergence(first?.wire, second?.wire),
  }
}

function assistantFrom(assembler, provider, model) {
  return assembler.message({ provider, model, replayState: assembler.replayState })
}

async function directCall(root, llm, options, sessionId, messages, recorder) {
  const assembler = new llm.BlockAssembler()
  const beforeWire = recorder?.records.length ?? 0
  let failure
  for await (const chunk of root.llm.stream({
    provider: DIRECT_PROVIDER,
    model: options.directModel,
    sessionId,
    system: SYSTEM,
    messages,
    ...(options.directEffort ?? options.effort ? { reasoningEffort: options.directEffort ?? options.effort } : {}),
  })) {
    assembler.push(chunk)
    if (chunk.type === 'finish' && chunk.reason?.kind === 'error') failure = chunk.reason
  }
  if (failure) throw new Error(failure.failure?.message ?? failure.error?.message ?? failure.message ?? 'direct benchmark call failed')
  return { assembler, usage: assembler.usage ?? emptyUsage(), finish: assembler.finish, wire: recorder?.records.slice(beforeWire).at(-1) }
}

function directRt(root) {
  const affinity = new Map()
  const bot = { id: 'benchmark-bot', sessionId: undefined, tasks: [] }
  const rt = {
    ctx: root,
    chatOwners: new Map(),
    taskOwners: new Map(),
    botOf: () => bot,
    cacheAffinityOf: id => affinity.get(id),
    ownRequest: () => false,
    isLocalAgentRoute: () => false,
    warn: () => {},
  }
  return { rt, bot, affinity }
}

function installCacheBehavior(chatgpt, rt) {
  if (typeof chatgpt.installRelayAffinity === 'function') {
    chatgpt.installRelayAffinity(rt, () => undefined)
    return 'separate-cache-key-hook'
  }
  if (typeof chatgpt.install === 'function') {
    chatgpt.install(rt, { env: {}, request: async () => ({ state: 'unsupported' }), ipc: {} })
    return 'session-id-rewrite'
  }
  return 'none'
}

async function createDirectRuntime(modules, options) {
  const { cordis, llm, pi, sessions, chatgpt } = modules
  const root = new cordis.Context()
  root.provide('credentials', {
    resolve: async ref => {
      const value = process.env[String(ref)]
      return value === undefined || value === '' ? undefined : { value }
    },
  })
  root.plugin(llm.LlmRuntime)
  root.plugin(sessions.default ?? sessions)
  root.plugin(pi, { providers: {
    [DIRECT_PROVIDER]: {
      api: options.api,
      baseURL: options.baseURL,
      cacheRetention: 'short',
      apiKeyEnv: options.apiKeyEnv,
      models: [{ id: options.directModel }],
    },
  } })
  await new Promise(resolve => setImmediate(resolve))
  const ownership = directRt(root)
  const behavior = installCacheBehavior(chatgpt, ownership.rt)
  const recorder = installFetchRecorder()
  return {
    root,
    llm,
    behavior,
    recorder,
    ...ownership,
    dispose: async () => {
      recorder.restore()
      await root.fiber.dispose()
    },
  }
}

function userMessage(llm, text) {
  return llm.createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

async function directConversation(runtime, options, seed, sessionId) {
  const work = benchmarkWorkload(seed, options.prefixTokens)
  const firstInput = userMessage(runtime.llm, work.firstPrompt)
  const first = await directCall(runtime.root, runtime.llm, options, sessionId, [firstInput], runtime.recorder)
  const assistant = assistantFrom(first.assembler, DIRECT_PROVIDER, options.directModel)
  const secondInput = userMessage(runtime.llm, work.followupPrompt)
  const second = await directCall(runtime.root, runtime.llm, options, sessionId, [firstInput, assistant, secondInput], runtime.recorder)
  return { work, firstInput, assistant, secondInput, first, second }
}

export async function runDirectBenchmark(modules, options) {
  if (!process.env[options.apiKeyEnv]) {
    return { skipped: true, reason: `${options.apiKeyEnv} is not set` }
  }
  const runtime = await createDirectRuntime(modules, options)
  try {
    const out = { skipped: false, behavior: runtime.behavior }
    if (options.scenarios.includes('direct-metered')) {
      const seed = `direct-metered-${randomUUID()}`
      const parent = `bench-parent-${seed}`
      runtime.root.sessions.create(parent)
      runtime.rt.chatOwners.set(parent, 'benchmark-bot')
      runtime.bot.sessionId = parent
      const run = await directConversation(runtime, options, seed, parent)
      out.metered = {
        cold: usageRecord('first request', run.first.usage),
        continued: usageRecord('continued request', run.second.usage),
        wire: wireEvidence(run.first, run.second),
      }
    }
    if (options.scenarios.includes('direct-forked')) {
      const seed = `direct-forked-${randomUUID()}`
      const parent = `bench-parent-${seed}`
      const child = `bench-child-${seed}`
      runtime.root.sessions.create(parent)
      runtime.rt.chatOwners.set(parent, 'benchmark-bot')
      runtime.bot.sessionId = parent
      const work = benchmarkWorkload(seed, options.prefixTokens)
      const firstInput = userMessage(runtime.llm, work.firstPrompt)
      const parentTurn = await directCall(runtime.root, runtime.llm, options, parent, [firstInput], runtime.recorder)
      const pin = runtime.rt.pinMeteredFork?.(parent)
      if (typeof runtime.root.sessions.fork === 'function') runtime.root.sessions.fork(parent, undefined, child)
      else runtime.root.sessions.create(child)
      pin?.(child)
      runtime.rt.chatOwners.set(child, 'benchmark-bot')
      runtime.rt.taskOwners.set(child, { botId: 'benchmark-bot', taskId: 'benchmark-task' })
      runtime.bot.tasks = [{ id: 'benchmark-task', sessionId: child, cacheAffinity: { sessionId: child, root: parent } }]
      runtime.affinity.set(child, parent)
      const assistant = assistantFrom(parentTurn.assembler, DIRECT_PROVIDER, options.directModel)
      const secondInput = userMessage(runtime.llm, work.followupPrompt)
      const forked = await directCall(runtime.root, runtime.llm, options, child, [firstInput, assistant, secondInput], runtime.recorder)
      out.forked = {
        parent: usageRecord('parent warm request', parentTurn.usage),
        forked: usageRecord('first forked-child request', forked.usage),
        wire: wireEvidence(parentTurn, forked),
      }
    }
    return out
  } finally {
    await runtime.dispose()
  }
}

async function readCodexTurn(thread) {
  const usage = emptyUsage()
  let context
  let error
  for (;;) {
    const event = await thread.next()
    if (event.type === 'usage') addUsage(usage, event.usage)
    else if (event.type === 'context') context = event
    else if (event.type === 'error') error = event.error
    else if (event.type === 'done') break
  }
  if (error) throw error
  return { usage, context }
}

function codexEngineOptions(modules, options, findExecutable) {
  const spec = modules.engines.ENGINES['local-codex-cli']
  const engine = {
    ...spec,
    command: options.codexCommand,
    env: { ...(spec.env ?? {}), ...(options.codexHome ? { CODEX_HOME: options.codexHome } : {}) },
  }
  return {
    engine,
    findExecutable,
  }
}

async function openCodexThread(modules, options, engine, session, cwd, resumeId) {
  const thread = await engine.open(session, {
    cwd,
    model: options.codexModel,
    mode: 'read-only',
    instructions: SYSTEM,
    ...(resumeId ? { resumeId, resumeOnly: true } : {}),
  })
  return thread
}

async function codexTurn(engine, thread, text, options) {
  await engine.prompt(thread, [{ type: 'text', text }], { effort: options.codexEffort ?? options.effort })
  return readCodexTurn(thread)
}

export async function runCodexBenchmark(modules, options) {
  const { CodexEngine } = modules.codex
  const route = 'local-codex-cli'
  const setup = codexEngineOptions(modules, options, modules.discover.findExecutable)
  const out = { skipped: false }
  const workdir = options.workdir ?? mkdtempSync(join(tmpdir(), 'dsb-cachebench-'))
  mkdirSync(workdir, { recursive: true })

  if (options.scenarios.includes('codex-fresh') || options.scenarios.includes('codex-continued')) {
    const seed = `codex-live-${randomUUID()}`
    const work = benchmarkWorkload(seed, options.prefixTokens)
    const engine = new CodexEngine(route, setup.engine, { findExecutable: setup.findExecutable })
    try {
      const thread = await openCodexThread(modules, options, engine, `bench-live-${seed}`, workdir)
      const cold = await codexTurn(engine, thread, work.firstPrompt, options)
      const continued = await codexTurn(engine, thread, work.followupPrompt, options)
      if (options.scenarios.includes('codex-fresh')) out.fresh = usageRecord('first fresh-thread turn', cold.usage, { context: cold.context })
      if (options.scenarios.includes('codex-continued')) out.continued = usageRecord('continued same-thread turn', continued.usage, { context: continued.context })
    } finally {
      await engine.close().catch(() => {})
    }
  }

  if (options.scenarios.includes('codex-resumed')) {
    const seed = `codex-resume-${randomUUID()}`
    const work = benchmarkWorkload(seed, options.prefixTokens)
    const session = `bench-resume-${seed}`
    const firstEngine = new CodexEngine(route, setup.engine, { findExecutable: setup.findExecutable })
    let threadId
    let warm
    try {
      const thread = await openCodexThread(modules, options, firstEngine, session, workdir)
      threadId = thread.threadId
      warm = await codexTurn(firstEngine, thread, work.firstPrompt, options)
    } finally {
      await firstEngine.close().catch(() => {})
    }
    const secondEngine = new CodexEngine(route, setup.engine, { findExecutable: setup.findExecutable })
    try {
      const resumedThread = await openCodexThread(modules, options, secondEngine, session, workdir, threadId)
      const resumed = await codexTurn(secondEngine, resumedThread, work.followupPrompt, options)
      out.resumed = {
        warm: usageRecord('pre-restart warm request', warm.usage),
        resumed: usageRecord('first resumed-after-restart turn', resumed.usage, { context: resumed.context }),
      }
    } finally {
      await secondEngine.close().catch(() => {})
    }
  }
  return out
}

function scenarioError(error) {
  return { error: error?.message ?? String(error) }
}

export async function runBenchmark(options) {
  const modules = await loadTarget(options.target)
  const report = {
    schema: 'ds-bot-cache-benchmark/v1',
    startedAt: new Date().toISOString(),
    target: modules.target,
    options: {
      scenarios: options.scenarios,
      api: options.api,
      directModel: options.directModel,
      codexModel: options.codexModel,
      baseURL: options.baseURL,
      effort: options.effort,
      directEffort: options.directEffort,
      codexEffort: options.codexEffort,
      prefixTokens: options.prefixTokens,
    },
    scenarios: {},
  }
  const wantsCodex = options.scenarios.some(item => item.startsWith('codex-'))
  const wantsDirect = options.scenarios.some(item => item.startsWith('direct-'))
  if (wantsCodex) {
    try { report.scenarios.codex = await runCodexBenchmark(modules, options) }
    catch (error) { report.scenarios.codex = scenarioError(error) }
  }
  if (wantsDirect) {
    try { report.scenarios.direct = await runDirectBenchmark(modules, options) }
    catch (error) { report.scenarios.direct = scenarioError(error) }
  }
  report.finishedAt = new Date().toISOString()
  return report
}

export function renderMarkdown(report) {
  const rows = []
  const push = (scenario, label, usage) => {
    if (!usage) return
    rows.push(`| ${scenario} | ${label} | ${usage.billedInputTokens} | ${usage.uncachedInputTokens} | ${usage.cacheReadTokens} | ${usage.cacheWriteTokens} | ${usage.outputTokens} | ${(usage.cacheHitRate * 100).toFixed(1)}% |`)
  }
  const codex = report.scenarios?.codex ?? {}
  push('codex-fresh', 'first turn', codex.fresh)
  push('codex-continued', 'second turn', codex.continued)
  push('codex-resumed', 'after restart', codex.resumed?.resumed)
  const direct = report.scenarios?.direct ?? {}
  push('direct-metered', 'first request', direct.metered?.cold)
  push('direct-metered', 'continued request', direct.metered?.continued)
  push('direct-forked', 'first child request', direct.forked?.forked)
  const lines = [
    '| scenario | measurement | billed input | uncached input | cache read | cache write | output | cache hit |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...rows,
  ]
  for (const [group, value] of Object.entries(report.scenarios ?? {})) {
    if (value?.error) lines.push(`\n${group}: error — ${value.error}`)
    if (value?.skipped) lines.push(`\n${group}: skipped — ${value.reason}`)
  }
  return lines.join('\n')
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    console.log(help())
    return
  }
  const report = await runBenchmark(options)
  const json = JSON.stringify(report, null, 2)
  if (options.out) {
    mkdirSync(dirname(resolve(options.out)), { recursive: true })
    writeFileSync(options.out, `${json}\n`)
  }
  console.log(renderMarkdown(report))
  if (!options.out) console.log(json)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(`cache-benchmark: ${error.message}`)
    process.exitCode = 1
  })
}
