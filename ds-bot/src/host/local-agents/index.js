// Local agents: ordinary Bots whose model route is a local agent CLI (Devin
// CLI, Claude Code, Codex, ACP agents). install() scans for the CLIs, registers
// one DSH LLM adapter for the routes it found, keeps the custom agents and the
// Session→CLI-session map in state, and serves the Settings page.
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { serviceOf } from '../services.js'
import { splitRef } from '../text.js'
import { effectiveModelRef, modelChangeHeld } from '../pending-model-change.js'
import { output } from '../tools.js'
import { LocalAgentAdapter } from './adapter.js'
import { AcpEngine } from './acp.js'
import { CodexEngine } from './codex.js'
import { ClaudeEngine } from './claude.js'
import {
  ENGINES,
  customRoute,
  defaultProfileDir,
  engineOf as engineSpecOf,
  ensureProfileDir,
  isLocalAgentRoute,
  isValidProfileId,
  profileRoute,
  signInFor,
  signedInFor,
  splitProfileRoute,
  supportsProfiles,
  validateCustom,
  validateProfile,
  validateProfileDirUnique,
} from './engines.js'
import { findEngineExecutable, findExecutable, probeEnv, probeSignIn, probeVersion, refreshSearchDirs } from './discover.js'
import { DEVIN_CLOUD_ROUTE, assertBindableDevinCloudSession, devinCloudSessionView, parseDevinCloudSessionRef } from './devin-cloud.js'
import {
  buildCloudHandoffPreparePrompt,
  buildDevinCloudPickupPrompt,
  cleanPickupBranch,
  inferPickupPr,
  parseCloudHandoffMarkers,
  parseGitHubPrRef,
  prepareLocalDevinPickup,
} from './devin-cloud-pickup.js'

const SIGNED_IN_TTL_MS = 60_000
const SIGNED_IN_RETRY_MS = 20_000
const VERSION_FAIL_TTL_MS = 30_000
const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })

export function parseCliSemver(raw) {
  if (typeof raw !== 'string') return undefined
  const match = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(raw)
  if (match === null) return undefined
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3] ?? 0) }
}

// Capability detection for native CLI session fork based on probed CLI version:
// - Codex app-server v2 supports `thread/fork` (>= 0.80.0)
// - Claude Code supports `--resume <id> --fork-session` (>= 2.0.0)
// - ACP has no standard session fork RPC
export function versionSupportsFork(kind, version) {
  const semver = parseCliSemver(version)
  if (semver === undefined) return false
  if (kind === 'codex') return semver.major > 0 || semver.minor >= 80
  if (kind === 'claude') return semver.major >= 2
  return false
}

// The preset a Session runs on: its group's, else its Bot's, else DSH's default — the one
// a Bot without a preset of its own is shown with (permissions.js keeps it applied to the
// Session). A hard-coded workspace-write made a local agent open in a stricter mode than
// the setting the user saw, so its tool calls went through the CLI's permission prompt
// instead of the mode they asked for (#1539).
export function presetOf(rt, sessionId) {
  const bot = rt.botOf(rt.selfOf(sessionId))
  const room = rt.roomOf(rt.groupOwners.get(sessionId)?.roomId ?? rt.taskOwners?.get(sessionId)?.roomId)
  // Approval review is DS Bot's own policy, not a sandbox preset: the Session
  // runs on workspace-write while the review policy does the asking.
  const permission = room?.permission ?? bot?.permission ?? rt.permissionCatalog?.()?.defaultPreset ?? 'workspace-write'
  return permission === 'review' ? 'workspace-write' : permission
}

const spawnEngine = (kind, route, spec) => (kind === 'acp' ? new AcpEngine(route, spec, { findExecutable })
  : kind === 'codex' ? new CodexEngine(route, spec, { findExecutable })
    : new ClaudeEngine(route, spec, { findExecutable }))

export function install(rt, { probeSignIn: checkSignIn = probeSignIn, probeVersion: checkVersion = probeVersion, now = Date.now } = {}) {
  const { ctx, state } = rt
  // state.localAgents is replaced by the state load after install; read it
  // each time instead of holding the pre-load object.
  const store = () => {
    const live = state.localAgents ??= { custom: [], profiles: [], retiredProfiles: [], sessions: {} }
    live.custom ??= []
    live.profiles ??= []
    live.retiredProfiles ??= []
    live.sessions ??= {}
    return live
  }

  const customAgents = () => store().custom
  const profiles = () => store().profiles
  const customRouteId = () => store().custom.map(agent => customRoute(agent.id))
  const profileRouteId = () => store().profiles
    .filter(profile => ENGINES[profile?.baseRoute] !== undefined && supportsProfiles(profile.baseRoute) && isValidProfileId(profile?.id))
    .map(profile => profileRoute(profile.baseRoute, profile.id))
  const allRoutes = () => [...Object.keys(ENGINES), ...profileRouteId(), ...customRouteId()]

  // Only CLIs found on this machine get a route; the scan result feeds the page.
  const found = new Map()
  // Isolated probe state per profile route (`route -> { signedIn, signedInAt, signInProbe, signInEpoch, signInAbort }`).
  const profileProbes = new Map()
  let nextProbeEpoch = 0
  let disposed = false
  const clearProfileProbe = (route) => {
    const pState = profileProbes.get(route)
    pState?.signInAbort?.abort()
    profileProbes.delete(route)
  }
  const clearEngineProfileProbes = (baseRoute) => {
    for (const route of profileProbes.keys()) {
      if (splitProfileRoute(route)?.baseRoute === baseRoute) clearProfileProbe(route)
    }
  }
  async function scan() {
    await refreshSearchDirs()
    if (disposed) return []
    for (const route of Object.keys(ENGINES)) {
      const spec = ENGINES[route]
      const path = findEngineExecutable(spec, findExecutable)
      if (path === undefined) {
        const prev = found.get(route)
        prev?.versionAbort?.abort()
        prev?.signInAbort?.abort()
        found.delete(route)
        clearEngineProfileProbes(route)
      } else if (found.get(route)?.path !== path) {
        found.set(route, { route, name: spec.name, path, version: undefined, signIn: signInFor(spec, path) })
      }
    }
    applyRoutes()
    return [...found.values()]
  }
  async function probeEntryVersion(entry, { force = false } = {}) {
    if (entry === undefined) return
    if (!force && entry.version !== undefined) return
    if (!force && entry.versionFailedAt !== undefined && now() - entry.versionFailedAt < VERSION_FAIL_TTL_MS) return
    if (force || entry.versionProbe === undefined) {
      const epoch = ++nextProbeEpoch
      entry.versionEpoch = epoch
      entry.versionAbort?.abort()
      const controller = new AbortController()
      entry.versionAbort = controller
      const spec = ENGINES[entry.route]
      const probe = Promise.resolve()
        .then(() => checkVersion(entry.path, spec.version ?? ['--version'], probeEnv(spec.env ?? {}), { signal: controller.signal }))
        .catch(() => undefined)
        .then((result) => {
          if (entry.versionEpoch !== epoch || entry.versionProbe !== probe || found.get(entry.route) !== entry) return
          if (result?.version !== undefined) {
            entry.version = result.version
            entry.supportsFork = versionSupportsFork(spec.kind, result.version)
            delete entry.versionFailedAt
          } else {
            if (force) {
              entry.version = undefined
              entry.supportsFork = false
            }
            entry.versionFailedAt = now()
          }
        })
        .finally(() => {
          if (entry.versionProbe === probe) {
            delete entry.versionProbe
            delete entry.versionAbort
          }
        })
      entry.versionProbe = probe
    }
    while (entry.versionProbe !== undefined) {
      await entry.versionProbe
    }
  }
  async function probeVersions({ force = false } = {}) {
    await Promise.all([...found.values()].map(entry => probeEntryVersion(entry, { force })))
  }
  async function probeProfileSignIn(profile, { force = false } = {}) {
    if (ENGINES[profile?.baseRoute] === undefined || !isValidProfileId(profile?.id)) return
    const route = profileRoute(profile.baseRoute, profile.id)
    const baseFound = found.get(profile.baseRoute)
    if (baseFound === undefined || !supportsProfiles(profile.baseRoute)) {
      clearProfileProbe(route)
      return
    }
    const spec = engineSpecOf(route, [], store().profiles, { home: rt.home })
    let entry = profileProbes.get(route)
    if (entry === undefined) {
      entry = {}
      profileProbes.set(route, entry)
    }
    const check = signedInFor(spec, baseFound.path)
    if (check === undefined) {
      entry.signedIn = null
      return
    }
    if (!force) {
      const ttl = entry.signedIn === null ? SIGNED_IN_RETRY_MS : SIGNED_IN_TTL_MS
      if (entry.signedIn !== undefined && now() - entry.signedInAt < ttl) return
    }
    if (force || entry.signInProbe === undefined) {
      const epoch = ++nextProbeEpoch
      entry.signInEpoch = epoch
      entry.signInAbort?.abort()
      const controller = new AbortController()
      entry.signInAbort = controller
      const probe = Promise.resolve()
        .then(() => checkSignIn(baseFound.path, check, { extraEnv: spec.env, isolated: true, signal: controller.signal }))
        .catch(() => null)
        .then((result) => {
          if (entry.signInEpoch !== epoch || entry.signInProbe !== probe || profileProbes.get(route) !== entry) return
          entry.signedIn = result
          entry.signedInAt = now()
        })
        .finally(() => {
          if (entry.signInProbe === probe) {
            delete entry.signInProbe
            delete entry.signInAbort
          }
        })
      entry.signInProbe = probe
    }
    while (entry.signInProbe !== undefined) {
      await entry.signInProbe
    }
  }

  // Asked only when the list of CLIs is about to show, never at start or for a menu.
  async function probeSignIns({ force = false } = {}) {
    await Promise.all([
      ...[...found.values()].map(async (entry) => {
        const check = signedInFor(ENGINES[entry.route], entry.path)
        if (check === undefined) {
          entry.signedIn = null
          return
        }
        if (!force) {
          const ttl = entry.signedIn === null ? SIGNED_IN_RETRY_MS : SIGNED_IN_TTL_MS
          if (entry.signedIn !== undefined && now() - entry.signedInAt < ttl) return
        }
        if (force || entry.signInProbe === undefined) {
          const epoch = ++nextProbeEpoch
          entry.signInEpoch = epoch
          entry.signInAbort?.abort()
          const controller = new AbortController()
          entry.signInAbort = controller
          const probe = Promise.resolve()
            .then(() => checkSignIn(entry.path, check, { signal: controller.signal }))
            .catch(() => null)
            .then((result) => {
              if (entry.signInEpoch !== epoch || entry.signInProbe !== probe || found.get(entry.route) !== entry) return
              entry.signedIn = result
              entry.signedInAt = now()
            })
            .finally(() => {
              if (entry.signInProbe === probe) {
                delete entry.signInProbe
                delete entry.signInAbort
              }
            })
          entry.signInProbe = probe
        }
        while (entry.signInProbe !== undefined) {
          await entry.signInProbe
        }
      }),
      ...store().profiles.map(profile => probeProfileSignIn(profile, { force })),
    ])
  }
  // A signed-out CLI or a slow one never holds back the list for long: each check is bounded.
  async function freshList({ forceSignIn = false, forceVersion = forceSignIn } = {}) {
    await Promise.all([probeVersions({ force: forceVersion }), probeSignIns({ force: forceSignIn })])
    return { available: supported(), detected: detected(), profiles: profilesView(), custom: customView() }
  }

  const adapter = new LocalAgentAdapter({
    rt,
    home: rt.home,
    customAgents,
    profiles,
    findExecutable,
    spawnEngine,
    prepareSecretEnvForSession: (sessionId, signal) => rt.prepareSecretEnvForSession?.(sessionId, signal),
    secretEnvForSession: sessionId => rt.swarm?.isWorker?.(sessionId) ? {} : rt.secretEnvForSession?.(sessionId),
    usedModels: route => usedRefs().map(ref => splitRef(ref)).filter(used => used?.provider === route).map(used => used.model),
    record: sessionId => store().sessions[sessionId],
    saveRecord: (sessionId, record) => {
      store().sessions[sessionId] = record
      void rt.save().catch(() => {})
    },
    recordUsage: entry => rt.recordUsage?.(entry),
    // A change that rides along with the next save: the CLI reports its context on
    // every model call.
    patchRecord: (sessionId, patch) => {
      const record = store().sessions[sessionId]
      if (record !== undefined) Object.assign(record, patch)
    },
    presetFor: sessionId => presetOf(rt, sessionId),
    freshMemoryView: sessionId => rt.freshMemoryView?.(sessionId),
    onCompaction: (sessionId, info) => {
      rt.contextRuntime?.bumpEpoch(sessionId, info?.reason ?? 'cli-compaction')
      if (info?.reason === 'resume-dropped' && Number.isInteger(info?.compactions)) {
        rt.contextRuntime?.setCliCompactions(sessionId, info.compactions)
      }
      rt.renewMemory?.(sessionId)
    },
    switchOnResumeLost: sessionId => rt.isBotSession?.(sessionId) === true && rt.readOnly?.() === undefined,
    cwdFor: async (sessionId) => {
      try {
        const agent = await rt.resolveAgent(sessionId)
        return agent.session.header?.cwd ?? rt.workDirOf?.({ botId: rt.selfOf(sessionId), roomId: rt.groupOwners.get(sessionId)?.roomId ?? rt.taskOwners?.get(sessionId)?.roomId }) ?? rt.teamFolder?.() ?? tmpdir()
      } catch {
        return rt.teamFolder?.() ?? tmpdir()
      }
    },
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    toolsFor: (options, sessionId = options?.sessionId) => {
      // Only DS Bot's own team tools cross the bridge; the CLI keeps its own.
      // Read live scoped schemas from the active Agent when available so
      // `notifications/tools/list_changed` immediately serves fresh tools/list
      // without waiting for the next adapter.stream() turn.
      const names = new Set([...rt.teamTools.map(def => def.name), 'approve_agent_action'])
      const liveAgent = sessionId === undefined ? undefined : ctx.get?.('agents')?.get?.(sessionId)
      const schemas = liveAgent !== undefined && typeof ctx.tools?.schemas === 'function'
        ? ctx.tools.schemas(liveAgent)
        : (options?.tools ?? [])
      if (rt.swarm?.isWorker?.(sessionId)) {
        // A helper can use the board and its own approval flow, not the owner's management tools.
        const board = new Set(['post_message', 'read_board', 'swarm_wait', 'approve_agent_action'])
        return schemas.filter(tool => board.has(tool.name))
      }
      return schemas.filter(tool => names.has(tool.name))
    },
  })

  let registration
  let registeredRoutes = new Set()
  const llm = () => serviceOf(ctx, 'llm')
  const supported = () => typeof llm()?.registerAdapter === 'function'
  const usedRefs = () => [...new Set(Object.values(state.bots ?? {}).flatMap(bot => [bot.model, bot.appliedModel]).filter(Boolean))]
  // A route a Bot runs on stays registered when its CLI goes away: the turn then fails
  // with the repair card, and nothing moves the Bot to another run mode by itself.
  const activeProfileRoutes = () => profileRouteId().filter(route => found.has(splitProfileRoute(route).baseRoute))
  const servedRoutes = () => [...new Set([...found.keys(), ...activeProfileRoutes(), ...customRouteId(), ...usedRefs().map(ref => splitRef(ref)?.provider).filter(isLocalAgentRoute)])]
  function applyRoutes() {
    if (!supported()) return
    const candidates = servedRoutes()
    if (registration === undefined && candidates.length === 0) return
    const taken = new Set(llm().listProviders().map(provider => provider.id).filter(route => !registeredRoutes.has(route)))
    const routes = candidates.filter(route => {
      if (!taken.has(route)) return true
      rt.warn?.('ds-bot: skipping local agent route "%s": another adapter is registered', route)
      return false
    })
    // The initial registration needs at least one provider; an empty replace
    // is legal and keeps the adapter registered with zero routes.
    if (registration === undefined) {
      if (routes.length === 0) return
      registration = llm().registerAdapter(routes, adapter)
    } else registration.replace(routes)
    registeredRoutes = new Set(routes)
  }
  // Custom agents hold a route whether or not their command resolves yet; a
  // missing one fails at prompt time with a typed error.
  try { applyRoutes() } catch (error) { rt.warn?.('ds-bot: initial local agent registration failed: %s', error) }
  const initialScan = scan().catch(error => rt.warn?.('ds-bot: initial local agent scan failed: %s', error))
  // Custom agents arrive with the state load; their routes register then too.
  void rt.load?.().then(() => { if (!disposed) applyRoutes() }).catch(() => {})
  const prevSecretsChanged = rt.secretsChanged
  rt.secretsChanged = () => {
    prevSecretsChanged?.()
    if (!disposed) void adapter.secretsChanged?.().catch(() => {})
  }
  // The callback returns the disposer: running adapter.dispose() inside the
  // setup would leave the adapter disposed from the moment it installs.
  ctx.effect(() => async () => {
    disposed = true
    for (const entry of found.values()) {
      entry.versionAbort?.abort()
      entry.signInAbort?.abort()
    }
    for (const entry of profileProbes.values()) {
      entry.signInAbort?.abort()
    }
    profileProbes.clear()
    registration?.()
    await Promise.all([initialScan, adapter.dispose()])
  }, 'ds-bot: local agents')

  // ---------------------------------------------------------------------------
  // Helpers the rest of the host asks.

  const isLocalAgentRef = ref => isLocalAgentRoute(splitRef(ref)?.provider ?? '')
  // What a ref runs on: the local agent's route, or 'model' for DS Bot's own models.
  // Two refs with the same answer share a conversation; two with different ones never do.
  const engineOf = (ref) => {
    if (!ref) return undefined
    return isLocalAgentRef(ref) ? splitRef(ref).provider : 'model'
  }
  // During a persisted pending switch the last confirmed route still owns the
  // live turn, including the old CLI's approval tools and card response.
  const engineOfBot = bot => engineOf(effectiveModelRef(bot, engineOf))
  const localAgentOf = (bot) => {
    const ref = effectiveModelRef(bot, engineOf)
    return ref !== undefined && isLocalAgentRef(ref) ? ref : undefined
  }
  const localAgentBusy = sessionId => {
    const live = adapter.live.get(String(sessionId))
    return live !== undefined && (live.state !== 'idle' || live.pending?.size > 0)
  }
  const activeLocalAgentRef = sessionId => {
    const live = adapter.live.get(String(sessionId))
    return live && localAgentBusy(sessionId) ? `${live.route}/default` : undefined
  }
  const isLocalAgentSession = (sessionId) => {
    const worker = rt.swarm?.scopeRef?.(sessionId)
    if (worker) return isLocalAgentRef(worker)
    const bot = rt.botOf(rt.selfOf(sessionId))
    if (bot !== undefined && localAgentBusy(sessionId)) return true
    if (modelChangeHeld(bot, engineOf)) {
      const actual = serviceOf(ctx, 'agents')?.get?.(sessionId)?.model?.current?.()
      if (actual?.provider && actual?.model) return isLocalAgentRoute(actual.provider)
      const witness = state.sessionModelSelections?.[sessionId]
      const resolved = witness?.resolved ?? witness
      if (resolved?.provider && resolved?.model) return isLocalAgentRoute(resolved.provider)
    }
    return bot !== undefined && localAgentOf(bot) !== undefined
  }

  // ---------------------------------------------------------------------------
  // approve_agent_action: served only to abot sessions; the CLI's permission
  // prompts arrive through it as an ordinary approval card. It stays off
  // rt.teamTools (the catalog every Bot gets) and joins the scope only for a
  // local-agent Bot.

  rt.localAgentTools = [defineTool({
    name: 'approve_agent_action',
    description: 'Ask the user to approve an action you want to take: running a command, changing files, or reaching the network. The agent runtime asks this on your behalf when its own permission system wants a decision.',
    parameters: {
      action: { type: 'string', required: true, description: 'What the action does, in one line' },
      detail: { type: 'string', description: 'The exact command, paths, or arguments, when it helps the decision' },
    },
    output,
    localAgentOnly: true,
    async execute(args, exec) {
      const approval = ctx.get?.('approval')
      if (approval === undefined || exec.agent?.session === undefined) return 'denied: approvals are not available here'
      const text = `${args.action}${args.detail ? `\n${args.detail}` : ''}`
      const request = {
        agent: exec.agent,
        toolName: exec.name,
        ...(exec.callId !== undefined ? { callId: exec.callId } : {}),
        reason: text.slice(0, 500),
        displayReason: { en: text.slice(0, 500) },
        ...(exec.signal ? { signal: exec.signal } : {}),
      }
      const evidence = adapter.approvalEvidence(exec.agent.session.id, exec.callId)
      const outcome = await (rt.requestActionApproval
        ? rt.requestActionApproval(request, evidence)
        : approval.request(request))
      // The adapter decides the CLI's option from this structured result;
      // only an explicit {"decision":"allow"} counts.
      return JSON.stringify({ decision: outcome === 'allowed-once' ? 'allow' : 'deny' })
    },
  })]

  // ---------------------------------------------------------------------------
  // The Settings page's endpoints.

  const detected = () => [...found.values()].filter(entry => registeredRoutes.has(entry.route)).map(entry => ({ route: entry.route, name: entry.name, path: entry.path, version: entry.version ?? null, signIn: entry.signIn, signedIn: entry.signedIn ?? null, supportsProfiles: supportsProfiles(entry.route) }))
  const profileViewOf = (profile) => {
    const route = profileRoute(profile.baseRoute, profile.id)
    const baseFound = found.get(profile.baseRoute)
    const spec = engineSpecOf(route, [], store().profiles, { home: rt.home })
    const pState = profileProbes.get(route)
    return {
      id: profile.id,
      baseRoute: profile.baseRoute,
      route,
      name: profile.name,
      displayName: spec?.name ?? `${ENGINES[profile.baseRoute]?.name ?? profile.baseRoute} (${profile.name})`,
      configDir: spec?.profileDir ?? profile.configDir ?? null,
      customConfigDir: profile.configDir ?? null,
      env: profile.env ?? {},
      available: Boolean(baseFound && registeredRoutes.has(route)),
      path: baseFound?.path ?? null,
      version: baseFound?.version ?? null,
      signIn: signInFor(spec, baseFound?.path),
      signedIn: baseFound ? (pState?.signedIn ?? null) : null,
    }
  }
  const profilesView = () => store().profiles
    .filter(profile => ENGINES[profile?.baseRoute] !== undefined && isValidProfileId(profile?.id))
    .map(profileViewOf)
  const customView = () => store().custom.map(agent => ({ ...agent, route: customRoute(agent.id), available: registeredRoutes.has(customRoute(agent.id)) }))

  const findProfile = (body) => {
    if (typeof body?.route === 'string' && body.route.trim() !== '') {
      const split = splitProfileRoute(body.route.trim())
      if (split === null) return { index: -1, entry: undefined }
      const index = store().profiles.findIndex(profile => profile?.baseRoute === split.baseRoute && profile?.id === split.profileId)
      return { index, entry: index === -1 ? undefined : store().profiles[index] }
    }
    const baseRoute = typeof body?.baseRoute === 'string' ? body.baseRoute.trim() : ''
    const id = typeof body?.id === 'string' ? body.id.trim() : ''
    if (baseRoute === '' || id === '') return { index: -1, entry: undefined }
    const index = store().profiles.findIndex(profile => profile?.baseRoute === baseRoute && profile?.id === id)
    return { index, entry: index === -1 ? undefined : store().profiles[index] }
  }

  const clearRouteSessions = (route) => {
    const sessions = store().sessions
    for (const [sessionId, record] of Object.entries(sessions)) {
      if (record?.route === route) delete sessions[sessionId]
    }
  }

  // Collects active, retired, and Bot-referenced profile IDs for a base CLI route
  // so removing and recreating a profile never silently rebinds an existing Bot.
  const reservedProfileIds = (baseRoute) => {
    const activeIds = new Set(
      store().profiles
        .filter(profile => profile?.baseRoute === baseRoute && typeof profile.id === 'string')
        .map(profile => profile.id),
    )
    const retiredOrReferencedIds = new Set()
    for (const route of store().retiredProfiles) {
      const split = splitProfileRoute(route)
      if (split?.baseRoute === baseRoute) retiredOrReferencedIds.add(split.profileId)
    }
    for (const ref of usedRefs()) {
      const split = splitProfileRoute(splitRef(ref)?.provider)
      if (split?.baseRoute === baseRoute) retiredOrReferencedIds.add(split.profileId)
    }
    const allIds = new Set([...activeIds, ...retiredOrReferencedIds])
    return { activeIds, retiredOrReferencedIds, allIds }
  }

  // One CLI's models: the first look starts that CLI, later ones read what it said.
  const localAgentModels = route => (registeredRoutes.has(route) ? adapter.probeModels(route) : Promise.resolve([]))

  const cloudTargets = () => Object.values(state.bots ?? {})
    .filter(bot => typeof bot?.sessionId === 'string' && bot.sessionId !== '')
    .map(bot => ({
      botId: bot.id,
      name: bot.name ?? bot.id,
      sessionId: bot.sessionId,
      model: bot.model ?? bot.appliedModel ?? null,
    }))

  const cloudBindings = () => Object.entries(store().sessions ?? {})
    .filter(([, record]) => record?.route === DEVIN_CLOUD_ROUTE && typeof record.cliSessionId === 'string')
    .map(([sessionId, record]) => {
      const bot = Object.values(state.bots ?? {}).find(item => item?.sessionId === sessionId)
      return {
        sessionId,
        botId: bot?.id ?? null,
        botName: bot?.name ?? null,
        cloudSessionId: record.cliSessionId,
        cloudSessionUrl: record.cloudSessionUrl ?? null,
        cloudSessionTitle: record.cloudSessionTitle ?? null,
        costMode: record.cloudCostMode ?? 'free',
        freeValidatedAt: record.cloudFreeValidatedAt ?? null,
      }
    })

  async function listDevinCloudSessions() {
    const raw = await adapter.listAgentSessions(DEVIN_CLOUD_ROUTE)
    return raw.map(devinCloudSessionView)
      .filter(session => typeof session.sessionId === 'string')
      .sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))
  }

  function targetSessionForCloudBind(body) {
    if (typeof body.sessionId === 'string' && body.sessionId.trim() !== '') return body.sessionId.trim()
    const bot = rt.botOf?.(String(body.botId ?? ''))
    return typeof bot?.sessionId === 'string' && bot.sessionId !== '' ? bot.sessionId : null
  }

  async function localAgentsEndpoint(endpoint, body) {
    switch (endpoint) {
      case 'local-agents': {
        await scan()
        return freshList()
      }
      case 'local-agent-refresh': {
        adapter.dropModelCache()
        await scan()
        await rt.catalog?.({ fresh: true })
        return freshList({ forceSignIn: true, forceVersion: true })
      }
      case 'local-agent-models': {
        const models = await localAgentModels(String(body.route ?? ''))
        await rt.catalog?.({ fresh: true })
        return models
      }
      case 'local-agent-add': {
        const clean = validateCustom(body)
        await refreshSearchDirs()
        if (findExecutable(clean.command) === undefined && !clean.command.includes('/') && !clean.command.includes('\\')) {
          throw new Error(`No program named ${clean.command} was found`)
        }
        const entry = { id: `agent-${Date.now().toString(36)}`, ...clean }
        store().custom.push(entry)
        applyRoutes()
        await rt.save()
        return { ...entry, route: customRoute(entry.id) }
      }
      case 'local-agent-update': {
        const entry = store().custom.find(agent => agent.id === body.id)
        if (entry === undefined) throw new Error('Unknown agent')
        const clean = validateCustom({ name: body.name ?? entry.name, command: body.command ?? entry.command, args: body.args ?? entry.args })
        Object.assign(entry, clean)
        adapter.dropModelCache(customRoute(entry.id))
        await rt.save()
        return { ...entry, route: customRoute(entry.id) }
      }
      case 'local-agent-remove': {
        const at = store().custom.findIndex(agent => agent.id === body.id)
        if (at === -1) throw new Error('Unknown agent')
        store().custom.splice(at, 1)
        applyRoutes()
        await rt.save()
        return customView()
      }
      case 'local-agent-profile-add': {
        const baseRoute = String(body?.baseRoute ?? '').trim()
        const { activeIds, retiredOrReferencedIds, allIds } = reservedProfileIds(baseRoute)
        const clean = validateProfile(body ?? {}, { existingIds: allIds })
        if (activeIds.has(clean.id)) throw invalid(`A profile with ID "${clean.id}" already exists for ${ENGINES[clean.baseRoute].name}`)
        if (retiredOrReferencedIds.has(clean.id)) {
          throw invalid(`Profile ID "${clean.id}" for ${ENGINES[clean.baseRoute].name} was previously removed or is still referenced by a Bot; choose a different ID`)
        }
        const managed = clean.configDir === undefined
        const dir = clean.configDir ?? defaultProfileDir(rt.home, clean.baseRoute, clean.id)
        validateProfileDirUnique(clean.baseRoute, dir, store().profiles, { home: rt.home })
        ensureProfileDir(dir, { managed })
        store().profiles.push(clean)
        if (!found.has(clean.baseRoute)) await scan()
        applyRoutes()
        await Promise.all([probeVersions(), probeProfileSignIn(clean, { force: true })])
        await rt.catalog?.({ fresh: true })
        await rt.save()
        return profileViewOf(clean)
      }
      case 'local-agent-profile-update': {
        const { entry } = findProfile(body)
        if (entry === undefined) throw new Error('Unknown profile')
        const route = profileRoute(entry.baseRoute, entry.id)
        const prevDir = entry.configDir ?? defaultProfileDir(rt.home, entry.baseRoute, entry.id)
        const prevEnv = JSON.stringify(entry.env ?? {})
        const nextConfigDir = body?.configDir === undefined ? entry.configDir : body.configDir
        const nextEnv = body?.env === undefined ? entry.env : body.env
        const clean = validateProfile({
          id: entry.id,
          baseRoute: entry.baseRoute,
          name: body?.name ?? entry.name,
          configDir: nextConfigDir,
          env: nextEnv,
        })
        const managed = clean.configDir === undefined
        const newDir = clean.configDir ?? defaultProfileDir(rt.home, clean.baseRoute, clean.id)
        validateProfileDirUnique(clean.baseRoute, newDir, store().profiles, { home: rt.home, ignoreId: entry.id })
        const dirChanged = newDir !== prevDir
        const configChanged = dirChanged || JSON.stringify(clean.env ?? {}) !== prevEnv
        ensureProfileDir(newDir, { managed })
        entry.name = clean.name
        if (clean.configDir !== undefined) entry.configDir = clean.configDir
        else delete entry.configDir
        if (clean.env !== undefined && Object.keys(clean.env).length > 0) entry.env = clean.env
        else delete entry.env
        if (configChanged) {
          await adapter.closeRoute(route, 'the local agent configuration changed', { code: 'LOCAL_AGENT_EXIT' })
          if (dirChanged) clearRouteSessions(route)
          clearProfileProbe(route)
          await probeProfileSignIn(entry, { force: true })
        }
        await rt.catalog?.({ fresh: true })
        await rt.save()
        return profileViewOf(entry)
      }
      case 'local-agent-profile-remove': {
        const { index, entry } = findProfile(body)
        if (index === -1 || entry === undefined) throw new Error('Unknown profile')
        const route = profileRoute(entry.baseRoute, entry.id)
        store().profiles.splice(index, 1)
        const retired = store().retiredProfiles
        if (!retired.includes(route)) retired.push(route)
        clearProfileProbe(route)
        await adapter.closeRoute(route, 'the local agent profile was removed', { code: 'LOCAL_AGENT_MISSING' })
        clearRouteSessions(route)
        applyRoutes()
        await rt.catalog?.({ fresh: true })
        await rt.save()
        return profilesView()
      }
      case 'local-agent-cloud-sessions': {
        const sessions = await listDevinCloudSessions()
        return { sessions, targets: cloudTargets(), bindings: cloudBindings() }
      }
      case 'local-agent-cloud-bind': {
        await rt.load()
        const targetSessionId = targetSessionForCloudBind(body)
        if (targetSessionId === null) throw new Error('Choose a Bot or DS Bot session to bind')
        const cloudSessionId = parseDevinCloudSessionRef(body.cloudSession ?? body.cloudSessionId ?? body.url)
        if (cloudSessionId === null) throw new Error('Enter a Devin Cloud session URL or devin-<32 hex> session id')
        const costMode = body.costMode === 'billed' ? 'billed' : 'free'
        const sessions = await listDevinCloudSessions()
        const found = sessions.find(session => session.sessionId === cloudSessionId)
        const view = assertBindableDevinCloudSession(found, { costMode })
        const existing = store().sessions[targetSessionId] ?? {}
        store().sessions[targetSessionId] = {
          ...existing,
          route: DEVIN_CLOUD_ROUTE,
          cliSessionId: cloudSessionId,
          cwd: '',
          cloudSessionUrl: view.url,
          cloudSessionTitle: view.title,
          cloudCostMode: costMode,
          cloudFreeValidatedAt: costMode === 'free' ? new Date().toISOString() : null,
        }
        await rt.save()
        return {
          ok: true,
          binding: cloudBindings().find(binding => binding.sessionId === targetSessionId) ?? null,
          session: view,
          sessions,
          targets: cloudTargets(),
          bindings: cloudBindings(),
        }
      }
      case 'local-agent-cloud-unbind': {
        await rt.load()
        const targetSessionId = targetSessionForCloudBind(body)
        if (targetSessionId === null) throw new Error('Choose a Bot or DS Bot session to unbind')
        delete store().sessions[targetSessionId]
        await adapter.closeSession(targetSessionId, 'cloud binding removed').catch(() => {})
        await rt.save()
        return { ok: true, targets: cloudTargets(), bindings: cloudBindings() }
      }
      case 'local-agent-cloud-pickup-local': {
        await rt.load()
        const targetSessionId = targetSessionForCloudBind(body)
        if (targetSessionId === null) throw new Error('Choose a Bot or DS Bot session to pick up')
        const record = store().sessions[targetSessionId]
        if (record?.route !== DEVIN_CLOUD_ROUTE || typeof record.cliSessionId !== 'string') {
          throw new Error('That Bot is not bound to a Devin Cloud session')
        }
        const bot = Object.values(state.bots ?? {}).find(item => item?.sessionId === targetSessionId)
        const refInput = String(body.ref ?? body.branch ?? body.prUrl ?? body.pr ?? '').trim()
        let preparation = null
        let pr = null
        let branch = null
        if (refInput === '') {
          const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 12)
          const suggestedBranch = `wip/handoff-${stamp}`
          const prepared = await adapter.promptBoundSession(targetSessionId, buildCloudHandoffPreparePrompt({ suggestedBranch }))
          const markers = parseCloudHandoffMarkers(prepared.text)
          if (markers.status !== 'ready' || typeof markers.branch !== 'string' || markers.branch === '') {
            throw new Error(`The cloud session did not produce a safe handoff branch${markers.status === 'blocked' ? ': it reported blocked' : ''}`)
          }
          branch = cleanPickupBranch(markers.branch)
          if (typeof markers.pr === 'string' && parseGitHubPrRef(markers.pr) !== null) pr = { url: parseGitHubPrRef(markers.pr).url, title: '' }
          preparation = { ...markers, suggestedBranch, response: prepared.text.slice(-4000) }
        } else if (parseGitHubPrRef(refInput) !== null) {
          pr = await inferPickupPr(refInput, { cwd: body.repoPath ?? bot?.workDir })
          branch = pr.branch
        } else {
          branch = cleanPickupBranch(refInput)
          if (typeof body.prUrl === 'string' && parseGitHubPrRef(body.prUrl) !== null) pr = { url: parseGitHubPrRef(body.prUrl).url, title: '' }
        }
        const workDir = typeof body.repoPath === 'string' && body.repoPath.trim() !== '' ? body.repoPath.trim() : bot?.workDir ?? record.cwd
        if (workDir === undefined) throw new Error('Choose the local repository folder for the pickup')
        const localModel = await rt.resolveModel('local-devin-cli/default')
        const pickup = await prepareLocalDevinPickup({ workDir, branch })
        const prompt = buildDevinCloudPickupPrompt({
          cloudSessionId: record.cliSessionId,
          cloudSessionUrl: record.cloudSessionUrl,
          cloudSessionTitle: record.cloudSessionTitle,
          branch: pickup.branch,
          commit: preparation?.commit ?? pickup.commit,
          prUrl: pr?.url,
          note: typeof body.note === 'string' ? body.note.trim().slice(0, 1000) : '',
        })
        store().sessions[targetSessionId] = {
          route: 'local-devin-cli',
          cwd: pickup.workDir,
          cloudPickup: {
            pending: true,
            prompt,
            cloudSessionId: record.cliSessionId,
            cloudSessionUrl: record.cloudSessionUrl ?? null,
            cloudSessionTitle: record.cloudSessionTitle ?? null,
            cloudCostMode: record.cloudCostMode ?? 'free',
            preparation,
            branch: pickup.branch,
            branchSource: pickup.branchSource,
            commit: pickup.commit,
            prUrl: pr?.url ?? null,
            prTitle: pr?.title ?? null,
            preparedAt: new Date().toISOString(),
          },
        }
        await rt.save()
        await adapter.closeSession(targetSessionId, 'cloud session handed back to local Devin').catch(() => {})
        if (bot !== undefined && body.switchModel !== false) {
          await rt.updateBot(bot.id, { model: localModel, changeEngine: true })
        }
        return {
          ok: true,
          targetSessionId,
          botId: bot?.id ?? null,
          model: bot === undefined || body.switchModel === false ? null : localModel,
          pickup,
          preparation,
          cloudPickup: store().sessions[targetSessionId].cloudPickup,
        }
      }
      default:
        throw new Error(`Unknown endpoint ${endpoint}`)
    }
  }

  // Cleans up a forgotten or archived session's live CLI handle and persisted record.
  function forgetLocalAgentSession(sessionId, { persist = true } = {}) {
    if (typeof sessionId !== 'string' || sessionId === '') return false
    void adapter.closeSession(sessionId, 'session forgotten').catch(() => {})
    const sessions = store().sessions
    if (!Object.hasOwn(sessions, sessionId)) return false
    delete sessions[sessionId]
    if (persist && rt.readOnly?.() === undefined) void rt.save().catch(() => {})
    return true
  }

  // Prunes orphaned `state.localAgents.sessions` entries whose DS Bot sessions are no
  // longer active (archived parts, deleted Bots, left groups, or settled tasks).
  function pruneLocalAgentSessions(liveIds) {
    if (!(liveIds instanceof Set)) return 0
    const sessions = store().sessions
    let removed = 0
    for (const sid of Object.keys(sessions)) {
      if (!liveIds.has(sid)) {
        void adapter.closeSession(sid, 'session pruned').catch(() => {})
        delete sessions[sid]
        removed += 1
      }
    }
    if (removed > 0 && rt.readOnly?.() === undefined) void rt.save().catch(() => {})
    return removed
  }

  const localAgentSupportsFork = (route) => {
    if (typeof route !== 'string' || route === '') return false
    if (adapter.isForkUnsupported(route)) return false
    return found.get(route)?.supportsFork === true
  }

  // On-demand version probe for one route when starting a fork-eligible task,
  // reusing the cached/in-flight probe so native forks work immediately after restart
  // without waiting for Settings -> Local agents to be opened.
  async function ensureLocalAgentForkCapability(route) {
    if (typeof route !== 'string' || route === '' || adapter.isForkUnsupported(route)) return false
    await initialScan.catch(() => {})
    const entry = found.get(route)
    if (entry === undefined) return false
    if (entry.supportsFork !== undefined) return entry.supportsFork === true
    await probeEntryVersion(entry).catch(() => {})
    return !adapter.isForkUnsupported(route) && entry.supportsFork === true
  }

  const asAcp = route => route !== undefined && adapter.specOf(route)?.kind === 'acp' ? route : undefined
  // A requested Bot model is not a witness of a physical Session's applied
  // route. In-flight/suspended CLI work, the live Session selection and the
  // persisted per-Session resolved selection outrank the Bot-wide fields.
  function acpRouteOfSession(sessionId, bot = rt.botOf(rt.selfOf(sessionId)), agent) {
    const live = adapter.live.get(String(sessionId))
    if (live && !live.dead && ['running', 'suspended'].includes(live.state)) return asAcp(live.route)
    const current = (agent ?? serviceOf(ctx, 'agents')?.get?.(sessionId))?.model?.current?.()
    if (current?.provider && current?.model) return asAcp(current.provider)
    const witness = state.sessionModelSelections?.[sessionId]
    const resolved = witness?.resolved ?? witness
    if (resolved?.provider && resolved?.model) return asAcp(resolved.provider)
    return asAcp(engineOf(bot?.appliedModel ?? bot?.model))
  }

  ctx.on('llm/stream', (options, next) => {
    // Installed after model routing; inspect the actual stream, not a requested
    // preference or a maintenance/auxiliary call. A different route cannot
    // settle or automatically replay an unresolved ACP prompt receipt.
    if (options.sessionId !== undefined && options.purpose === undefined && !rt.ownRequest?.(options)) {
      rt.observeExternalReceiptRoute?.(options.sessionId, options.provider)
    }
    return next()
  })

  Object.assign(rt, {
    isLocalAgentRoute, isLocalAgentRef, engineOf, engineOfBot, localAgentOf, isLocalAgentSession,
    acpRouteOfBot: bot => asAcp(engineOfBot(bot)), acpRouteOfSession,
    localAgentRoutes: allRoutes, localAgentsEndpoint, localAgentModels,
    isLocalAgentAvailable: route => registeredRoutes.has(route),
    localAgentSupportsFork,
    ensureLocalAgentForkCapability,
    forkLocalAgentSession: (fromSessionId, toSessionId, options) => adapter.forkSession(fromSessionId, toSessionId, options),
    forgetLocalAgentSession,
    pruneLocalAgentSessions,
    engineNameOf: ref => (isLocalAgentRef(ref) ? adapter.providerInfo(splitRef(ref).provider).name : `the model ${ref}`),
    closeLocalAgentSession: (sessionId, reason) => adapter.closeSession(sessionId, reason),
    localAgentLaunchPreset: sessionId => adapter.live.get(String(sessionId))?.preset,
    localAgentBusy, activeLocalAgentRef,
    // The parts module's view of a CLI session's context, and the requests it makes of
    // the CLI when the conversation grows long: condense, write the handoff note, and
    // answer the context steward when the team has no model of its own.
    localAgentContext: sessionId => adapter.contextOf(String(sessionId)),
    localAgentCompact: (sessionId, signal) => adapter.compact(String(sessionId), signal),
    localAgentNote: (sessionId, text, signal) => adapter.note(String(sessionId), text, signal),
    localAgentAsk: (sessionId, request) => adapter.ask(String(sessionId), request),
    notifyLocalAgentToolsChanged: sessionId => adapter.notifyToolsChanged(sessionId),
    localAgentBadge: (ref) => {
      const provider = splitRef(ref)?.provider
      return provider !== undefined && isLocalAgentRoute(provider) ? provider : undefined
    },
  })
}
