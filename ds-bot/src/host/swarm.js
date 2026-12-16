// Swarms: a coordinator Session and the helper Sessions it adds, talking over one board
// (swarm-board.js). A member is a DSH Session; DS Bot owns who is waiting, working,
// stopped or killed, wakes a member when a post rings its doorbell, and keeps a swarm from
// ringing itself forever. Nothing here patches DSH: Sessions are made, forked and modelled
// through `ctx.sessionController`, and a member hears the board as an ordinary follow-up.
//
// Hooks the turn code calls (see `rt.swarmHooks`): turnStart, turnEnd, turnFailure.
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { MAIN, createBoard } from './swarm-board.js'
import { safeFailure, swarmRoutes } from './swarm-routes.js'

const run = promisify(execFile)

export const MAX_SWARM_HOPS = 24
export const COORDINATOR = 'coordinator'
export const QUOTA_CODES = new Set(['429', 'QUOTA', 'ACCOUNT_QUOTA', 'LOCAL_AGENT_QUOTA'])
export const QUOTA_TTL_MS = 10 * 60_000
export const STATUSES = ['starting', 'working', 'waiting', 'stopped', 'killed']
const WORKSPACES = ['inherit', 'share', 'branch']
const DEFAULT_WORKER_MODEL = { provider: 'local-codex-cli', model: 'gpt-6.3-astra', reasoningEffort: 'persistent' }
const NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/i
const WAKE_TEXT_MAX = 1500
const SHA = /\b(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b/g

const isQuota = failure => QUOTA_CODES.has(String(failure?.code ?? '')) || failure?.status === 429

export function install(rt) {
  const { ctx } = rt
  const state = rt.state ?? (rt.state = {})
  state.swarms ??= {}
  /** @type {Map<string, { swarmId: string, memberName: string, role: string, ownerBotId?: string }>} */
  const owners = rt.swarmOwners ??= new Map()
  const boards = new Map()
  const closing = new Map()
  const savingDefault = new Map()
  // Do not let an in-flight save grant account access before the write succeeds.
  const authorized = swarm => savingDefault.has(swarm.id) ? savingDefault.get(swarm.id) : swarm.localCodexChosen === true
  const quotaMap = new Map()
  const failed = new Set()
  const now = () => rt.now?.() ?? Date.now()
  const warn = (...args) => rt.warn?.(...args)
  const save = () => Promise.resolve(rt.save?.()).catch(error => warn('ds-bot: swarms not saved: %s', error))

  const swarmOf = (id) => {
    const swarm = state.swarms[id]
    if (swarm === undefined) throw new Error(`No swarm "${id}"`)
    return swarm
  }
  const boardOf = (id) => {
    if (!boards.has(id)) boards.set(id, createBoard(rt.ledger, id, { now }))
    return boards.get(id)
  }
  const memberOf = (swarm, name) => {
    const key = Object.keys(swarm.members).find(known => known.toLowerCase() === String(name ?? '').toLowerCase())
    if (key === undefined) throw new Error(`No member "${name}" in swarm "${swarm.title}"`)
    return swarm.members[key]
  }
  const roster = swarm => Object.values(swarm.members).filter(member => member.status !== 'killed').map(member => ({ name: member.name }))
  const own = (swarm, caller) => {
    const member = memberOf(swarm, caller)
    return member
  }
  const register = (swarm, member) => {
    owners.set(member.sessionId, { swarmId: swarm.id, memberName: member.name, role: member.role, ...(swarm.ownerBotId === undefined ? {} : { ownerBotId: swarm.ownerBotId }) })
  }

  // ── delivery ────────────────────────────────────────────────────────────────
  async function deliver(sessionId, text) {
    if (typeof rt.swarmDeliver === 'function') return rt.swarmDeliver(sessionId, text)
    const { createUserMessage } = await import('@deepseek-ai/dsh-llm')
    const agent = await rt.resolveAgent(sessionId)
    const at = hooked(sessionId)
    if (!at || !active(at.swarm, at.member) || at.member.status === 'stopped') return
    agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'swarm' } }))
    await ctx.sessions?.flush?.(agent.session)
  }
  const clip = text => (text.length > WAKE_TEXT_MAX ? `${text.slice(0, WAKE_TEXT_MAX)}… (read_board seqs=[…] for the rest)` : text)

  // Rings the doorbell of every member a post names. A member that is working gets it as
  // a follow-up for its next turn; one that is waiting starts a turn.
  async function ring(swarm, record) {
    if (swarm.closed || closing.has(swarm.id) || record.wake === undefined) return []
    const rung = []
    for (const name of record.wake) {
      const member = swarm.members[name]
      if (member === undefined || member.status === 'killed') continue
      if (member.status === 'stopped' && member.role === 'worker') continue
      if (record.agent !== 'user' && record.agent !== 'monitor') {
        swarm.hops = (swarm.hops ?? 0) + 1
        if (swarm.hops > MAX_SWARM_HOPS) {
          if (!swarm.halted) {
            swarm.halted = true
            boardOf(swarm.id).post({ agent: 'monitor', kind: 'system', text: `[halt] ${MAX_SWARM_HOPS} bells in a row with no user post (#${record.seq}); the swarm waits for the user.`, members: [] })
            await save()
          }
          return rung
        }
      }
      if (selecting.has(member.sessionId) || !active(swarm, member)) continue
      if (member.status !== 'working') { member.status = member.role === 'worker' ? 'starting' : 'working'; member.since = now() }
      const text = `[swarm "${swarm.title}" · board #${record.seq} from ${record.agent}${record.channel === MAIN ? '' : ` on #${record.channel}`}]\n${clip(record.text)}`
      try {
        if (member.role === 'worker' && member.model && !await allowed(swarm, member, member.model)) throw Object.assign(new Error('Selection unavailable'), { code: 'SELECTION' })
        if (!active(swarm, member) || member.status === 'stopped') continue
        await deliver(member.sessionId, text)
        member.lastBellSeq = record.seq
        rung.push(name)
      } catch (error) {
        if (active(swarm, member)) hooks.turnFailure(member.sessionId, error)
      }
    }
    return rung
  }

  /** A post on the board, by a member (or `user`), with its doorbells rung. */
  async function post(swarmId, { agent, text, channel }) {
    const swarm = swarmOf(swarmId)
    if (rt.readOnly?.() !== undefined || rt.isCustomerPart?.(swarm.coordinatorSessionId)) throw new Error('Board is read-only')
    const external = agent === 'user' || agent === 'monitor' || (typeof agent === 'string' && agent.startsWith('mcp:'))
    if (!external) memberOf(swarm, agent)
    if (swarm.closed || closing.has(swarm.id)) throw new Error(`Swarm "${swarm.title}" is closed`)
    if (agent === 'user') { swarm.hops = 0; swarm.halted = false; swarm.dormant = false; swarm.idleTicks = 0 }
    const kind = agent === 'user' ? 'user' : agent === 'monitor' ? 'system' : 'post'
    const record = boardOf(swarmId).post({ agent, text, channel, kind, members: roster(swarm) })
    const member = swarm.members[agent]
    if (member !== undefined) member.lastPostSeq = record.seq
    swarm.lastPostAt = now()
    if (agent !== 'monitor') swarm.dormant = false
    await ring(swarm, record)
    await save()
    return record
  }

  // ── workspaces ──────────────────────────────────────────────────────────────
  async function worktree(swarm, member, mode) {
    const repo = rt.swarmRepoDir?.(swarm.coordinatorSessionId) ?? rt.config?.cwd ?? process.cwd()
    const path = join(rt.home, 'swarms', swarm.id, 'wt', member)
    mkdirSync(join(rt.home, 'swarms', swarm.id, 'wt'), { recursive: true })
    const branch = `swarm/${swarm.id.slice(0, 8)}/${member}`
    const args = mode === 'branch' ? ['worktree', 'add', '-b', branch, path] : ['worktree', 'add', '--detach', path]
    await run('git', ['-C', repo, ...args], { timeout: 60_000 })
    return { path, repo, ...(mode === 'branch' ? { branch } : {}) }
  }

  async function startSession(swarm, name, { fork, dir }) {
    const sourceName = fork === 'coordinator' ? COORDINATOR : fork
    const source = sourceName === undefined ? undefined : swarm.members[sourceName]
    if (sourceName !== undefined && source === undefined) throw new Error(`Cannot fork "${fork}": not a member`)
    if (source !== undefined && dir === undefined && typeof ctx.sessionController?.fork === 'function') {
      try {
        const res = await ctx.sessionController.fork({ sessionId: source.sessionId })
        if (typeof res?.sessionId === 'string' && res.sessionId !== '') return { sessionId: res.sessionId, warm: true }
      } catch { /* the first turn of a Session cannot be forked: start cold */ }
    }
    const sessionId = await rt.createSession(`${swarm.title} · ${name}`, dir === undefined ? {} : { dir })
    return { sessionId, warm: false }
  }

  const memberNames = (swarm, base, count) => {
    if (count === 1 && !(base in swarm.members)) return [base]
    const names = []
    for (let k = 1; names.length < count; k += 1) {
      const name = `${base}-${k}`
      if (!(name in swarm.members)) names.push(name)
    }
    return names
  }

  // ── public operations ───────────────────────────────────────────────────────
  function createSwarm({ coordinatorSessionId, ownerBotId, title, name = COORDINATOR }, localCodexChosen = false) {
    if (typeof coordinatorSessionId !== 'string' || coordinatorSessionId === '') throw new Error('A swarm needs a coordinator Session')
    const held = owners.get(coordinatorSessionId)
    if (held !== undefined) return state.swarms[held.swarmId]
    const id = randomUUID()
    if (rt.readOnly?.() !== undefined || rt.isCustomerPart?.(coordinatorSessionId)) throw new Error('Swarm creation unavailable in this Session.')
    const actual = rt.selfOf?.(coordinatorSessionId)
    if (actual && ownerBotId && actual !== ownerBotId) throw new Error('Coordinator owner mismatch')
    ownerBotId = actual ?? ownerBotId
    const swarm = {
      id, title: String(title ?? 'swarm').slice(0, 80) || 'swarm', coordinatorSessionId, ...(ownerBotId === undefined ? {} : { ownerBotId }),
      createdAt: now(), hops: 0, members: {},
      defaultWorkerModel: { ...DEFAULT_WORKER_MODEL }, localCodexChosen,
    }
    swarm.members[name] = { name, sessionId: coordinatorSessionId, role: 'coordinator', addedBy: 'user', status: 'working', since: now(), lastPostSeq: 0, workspace: 'inherit' }
    state.swarms[id] = swarm
    register(swarm, swarm.members[name])
    boardOf(id)
    void save()
    return swarm
  }

  /**
   * Adds one worker, `n` copies (`name-1`…), or one per entry of `tasks`. The brief is
   * posted on the board as an @mention of each and is what the member starts from.
   */
  async function addMembers(swarmId, caller, { name, brief, model, n, tasks, fork, workspace = 'inherit' } = {}) {
    const swarm = swarmOf(swarmId)
    if (swarm.closed || closing.has(swarm.id)) throw new Error(`Swarm "${swarm.title}" is closed`)
    own(swarm, caller)
    if (!NAME.test(String(name ?? ''))) throw new Error('A member name is 1-32 letters, digits, "_" or "-"')
    if (name.toLowerCase() === 'all' || name.toLowerCase() === 'user' || name.toLowerCase() === 'monitor') throw new Error(`"${name}" is reserved`)
    if (!WORKSPACES.includes(workspace)) throw new Error(`workspace is one of ${WORKSPACES.join(', ')}`)
    if (typeof brief !== 'string' || brief.trim() === '') throw new Error('A member needs a brief: what it owns and what done looks like')
    const slices = Array.isArray(tasks) && tasks.length > 0 ? tasks.map(String) : undefined
    const count = slices?.length ?? (Number.isInteger(n) && n > 0 ? n : 1)
    if (count > 12) throw new Error('At most 12 members at once')
    const names = memberNames(swarm, name, count)
    if (rt.readOnly?.() !== undefined || rt.isCustomerPart?.(swarm.coordinatorSessionId) || rt.isCustomerPart?.(memberOf(swarm, caller).sessionId)) throw new Error('Worker creation unavailable')
    if (model === undefined && savingDefault.has(swarm.id)) throw new Error('Worker default is being saved. Try again.')
    const workerModel = parseModelArg(model === undefined ? swarm.defaultWorkerModel ?? DEFAULT_WORKER_MODEL : model)
    if (typeof workerModel?.provider !== 'string' || typeof workerModel.model !== 'string') throw new Error('Model needs provider and model')
    if (native(workerModel) && workspace !== 'inherit') throw new Error('Native Codex needs the same confirmed workspace. Choose an explicit model or inherit the workspace.')
    const added = []
    for (const [at, memberName] of names.entries()) {
      if (swarm.closed || closing.has(swarm.id)) break
      let tree
      let dir = native(workerModel) && swarm.ownerBotId ? rt.workDirOf?.({ botId: swarm.ownerBotId }) : undefined
      if (workspace !== 'inherit') {
        tree = await worktree(swarm, memberName, workspace)
        dir = tree.path
      }
      let started
      try {
        started = await startSession(swarm, memberName, { fork: native(workerModel) ? undefined : fork, dir })
        if (swarm.closed || closing.has(swarm.id) || !started.sessionId || owners.has(started.sessionId) || swarm.members[memberName]) throw new Error('Independent worker Session unavailable')
      } catch (error) {
        if (tree !== undefined) await run('git', ['-C', tree.repo, 'worktree', 'remove', tree.path], { timeout: 30_000 }).catch(() => {})
        throw error
      }
      const member = {
        name: memberName, sessionId: started.sessionId, role: 'worker', addedBy: caller, status: 'waiting', since: now(), lastPostSeq: 0, workspace,
        warm: started.warm, model: { provider: workerModel.provider, model: workerModel.model,
          ...(workerModel.reasoningEffort === undefined ? {} : { reasoningEffort: workerModel.reasoningEffort }) },
        ...(tree === undefined ? {} : { worktree: tree.path, repo: tree.repo, ...(tree.branch === undefined ? {} : { branch: tree.branch }) }),
      }
      swarm.members[memberName] = member
      workerIds.add(member.sessionId)
      register(swarm, member)
      if (tree !== undefined && !native(workerModel)) await Promise.resolve(rt.preauthorizeDir?.(member.sessionId, tree.path)).catch(error => warn('ds-bot: swarm folder not pre-authorized: %s', error))
      try { await choose(swarm, member, workerModel) } catch { added.push(member); continue }
      const intro = [
        slices === undefined ? brief.trim() : `${brief.trim()}\n\nYour slice: ${slices[at]}`,
        started.warm ? '' : await coldStartContext(member, swarm),
      ].filter(Boolean).join('\n\n')
      if (!active(swarm, member)) break
      await post(swarmId, { agent: caller, text: `@${memberName} ${intro}` })
      added.push(member)
    }
    await save()
    return added
  }

  async function coldStartContext(member, swarm) {
    if (rt.canInjectMemory?.() !== true) return ''
    try {
      const context = await rt.buildStartupContext?.({ sessionId: member.sessionId, swarmId: swarm.id })
      return typeof context === 'string' && context !== '' ? `[Memory]\n${context}` : ''
    } catch (error) {
      warn('ds-bot: swarm startup memory skipped: %s', error)
      return ''
    }
  }

  function statusView(swarmId, viewer) {
    const swarm = swarmOf(swarmId)
    const board = boardOf(swarmId)
    const model = swarm.defaultWorkerModel ?? DEFAULT_WORKER_MODEL
    const health = routes.defaultInfo({ ...swarm, defaultWorkerModel: model })
    if (native(model)) {
      const row = listModelsWithQuota({ swarmId }).find(item => native(item))
      health.availability = row?.availability ?? 'unavailable'
      health.requiresChoice = !authorized(swarm) || health.limited || health.availability === 'unavailable'
    }
    return {
      id: swarm.id, title: swarm.title, head: board.lastSeq(), channels: board.channelNames(),
      status: swarm.closed === true ? 'closed' : 'active',
      closed: swarm.closed === true, dormant: swarm.dormant === true, halted: swarm.halted === true, hops: swarm.hops ?? 0,
      ownerSessionId: swarm.coordinatorSessionId,
      ownerBotId: swarm.ownerBotId ?? null,
      ...(swarm.defaultWorkerModel === undefined ? {} : { defaultWorkerModel: swarm.defaultWorkerModel }),
      defaultWorkerHealth: { ...health, model },
      canSetDefault: canSetDefault(swarm),
      needsLocalConsent: native(model) && !authorized(swarm),
      createdAt: swarm.createdAt,
      updatedAt: swarm.lastPostAt ?? swarm.createdAt,
      members: Object.values(swarm.members).map(member => ({
        name: member.name, role: member.role, status: member.status, state: member.status, model: member.model, addedBy: member.addedBy,
        lastPostSeq: member.lastPostSeq ?? 0, workspace: member.workspace, ...(member.worktree === undefined ? {} : { worktree: member.worktree }),
        ...(member.failure === undefined ? {} : { failure: safeFailure(member.failure, member.failure.at) }),
        ...(member.quota === undefined ? {} : { quota: member.quota }),
        ...(viewer !== undefined && member.name === viewer ? { you: true } : {}),
      })),
    }
  }

  const routes = swarmRoutes(rt, now, quotaMap)
  const selecting = new Map()
  const scopeRef = id => {
    const at = hooked(id)
    if (at?.member.role !== 'worker') return undefined
    const route = selecting.get(id) ?? (at.member.workerRoute || at.member.status !== 'stopped' ? at.member.model : undefined)
    return route ? `${route.provider}/${route.model}` : undefined
  }
  const native = route => Object.keys(DEFAULT_WORKER_MODEL).every(key => route?.[key] === DEFAULT_WORKER_MODEL[key])
  const active = (swarm, member) => !swarm.closed && !closing.has(swarm.id) && member.status !== 'killed'
    && owners.get(member.sessionId)?.swarmId === swarm.id && rt.readOnly?.() === undefined
  function nativeWorker(sessionId) {
    const at = hooked(sessionId)
    if (!at || at.member.role !== 'worker' || !native(at.member.model) || !active(at.swarm, at.member) || !['starting', 'working'].includes(at.member.status) || !authorized(at.swarm)) return
    const workerRoute = at.member.workerRoute
    if (workerRoute?.ref !== 'local-codex-cli/gpt-6.3-astra' || workerRoute.effort !== 'persistent') return
    return { from: at.swarm.coordinatorSessionId, workerRoute }
  }
  function listModelsWithQuota(options = {}) {
    const rows = routes.listModelsWithQuota(options)
    const raw = rt.cachedCatalog?.()
    const entries = Array.isArray(raw) ? raw : raw?.models ?? []
    const byRef = new Map(entries.map(item => [`${item?.provider ?? item?.providerId}/${item?.model ?? item?.id}`, item]))
    // Local CLI discovery is lazy. Offer a check, never a claim of availability.
    if (rt.isLocalAgentAvailable?.(DEFAULT_WORKER_MODEL.provider) && !byRef.has('local-codex-cli/gpt-6.3-astra')) {
      rows.push({ ...DEFAULT_WORKER_MODEL, id: 'local-codex-cli/gpt-6.3-astra', name: 'Check Astra Persistent', availability: 'unknown' })
    }
    return rows.map(row => {
      if (!row.provider.startsWith('local-')) {
        const entry = byRef.get(row.id)
        const efforts = entry?.reasoning?.efforts?.map(level => level.id).filter(id => typeof id === 'string' && id.toLowerCase() !== 'persistent')
        return efforts?.length ? { ...row, efforts } : row
      }
      if (row.provider !== DEFAULT_WORKER_MODEL.provider || row.model !== DEFAULT_WORKER_MODEL.model
        || typeof rt.selectWorkerModel !== 'function' || rt.isLocalAgentAvailable?.(row.provider) !== true) {
        return { ...row, disabled: true, availability: 'unavailable' }
      }
      return { ...row, reasoningEffort: 'persistent' }
    })
  }
  function canSetDefault(swarm) {
    const id = swarm.coordinatorSessionId
    const owner = owners.get(id)
    return !!swarm.ownerBotId && owner?.swarmId === swarm.id && owner.role === 'coordinator'
      && rt.chatOwners?.get(id) === swarm.ownerBotId && !rt.taskOwners?.has(id) && !rt.groupOwners?.has(id)
      && !rt.isCustomerPart?.(id) && !swarm.closed && !closing.has(swarm.id) && rt.readOnly?.() === undefined
  }
  async function setDefault({ swarmId, sessionId, model, localCodexChosen }) {
    const swarm = swarmOf(swarmId)
    if (!canSetDefault(swarm) || sessionId !== swarm.coordinatorSessionId || savingDefault.has(swarmId)) {
      throw new Error('Change the default from the active coordinator chat.')
    }
    const row = listModelsWithQuota({ swarmId }).find(item => item.provider === model?.provider && item.model === model?.model)
    if (!row || row.disabled || row.limited || row.availability === 'unavailable') throw new Error('Worker model unavailable.')
    const effort = model.reasoningEffort
    if (row.provider.startsWith('local-')) {
      if (!native(model) || localCodexChosen !== true) throw new Error('Confirm local Codex usage for this swarm.')
    } else if (effort !== undefined && !row.efforts?.includes(effort)) throw new Error('Unsupported worker effort.')
    const route = native(model) ? { ...DEFAULT_WORKER_MODEL } : routes.validate(swarm, model)
    const previous = { defaultWorkerModel: swarm.defaultWorkerModel, workerDefaultChosen: swarm.workerDefaultChosen, localCodexChosen: swarm.localCodexChosen }
    savingDefault.set(swarmId, swarm.localCodexChosen === true)
    swarm.defaultWorkerModel = route
    swarm.workerDefaultChosen = true
    if (native(route)) swarm.localCodexChosen = true
    try {
      await rt.save({ required: true })
    } catch {
      Object.assign(swarm, previous)
      throw new Error('Could not save the worker default.')
    } finally { savingDefault.delete(swarmId) }
    return { defaultWorkerModel: route }
  }
  async function allowed(swarm, member, route, userPicker = false) {
    const from = swarm.coordinatorSessionId
    if (!active(swarm, member) || rt.isCustomerPart?.(from) || rt.isCustomerPart?.(member.sessionId)) return false
    if (!native(route)) return !route?.provider?.startsWith('local-') && String(route?.reasoningEffort).toLowerCase() !== 'persistent'
    if (rt.taskOwners?.has(from) || rt.groupOwners?.has(from) || (!userPicker && !authorized(swarm)) || member.warm || !swarm.ownerBotId || rt.chatOwners?.get(from) !== swarm.ownerBotId || rt.isLocalAgentAvailable?.(route.provider) !== true
      || typeof rt.selectWorkerModel !== 'function' || !rt.ctx.tools?.schemas || !rt.resolveAgent) return false
    const [parent, child] = await Promise.all([rt.resolveAgent(from), rt.resolveAgent(member.sessionId)])
    const bot = rt.botOf?.(swarm.ownerBotId) ?? state.bots?.[swarm.ownerBotId]
    if (!bot || bot.pendingModelChange || bot.permission === 'review' || parent.session.id !== from || child.session.id !== member.sessionId) return false
    const cwd = parent.session.header?.cwd
    if (!cwd || child.session.header?.cwd !== cwd || member.workspace !== 'inherit') return false
    rt.hideBotUnusedTools?.(child)
    const approval = ctx.get?.('approval')
    if (!approval?.request || !approval.overrideOf || approval.overrideOf(parent.session) !== undefined || approval.overrideOf(child.session) !== undefined) return false
    const policy = ctx.get?.('sandboxPolicy')
    const mode = policy?.resolve({ session: parent.session })?.mode
    if ((bot.permission ?? rt.permissionCatalog?.()?.defaultPreset) !== mode || !['workspace-write', 'danger-full-access'].includes(mode) || policy.resolve({ session: child.session })?.mode !== mode) return false
    const tools = agent => new Set(ctx.tools.schemas(agent).map(tool => tool.name))
    const source = tools(parent)
    const target = tools(child)
    return source.has('swarm') && target.has('approve_agent_action') && target.has('post_message') && target.has('read_board') && active(swarm, member)
  }
  async function choose(swarm, member, requested, userPicker = false) {
    const id = member.sessionId
    if (selecting.has(id)) throw new Error('Worker selection in progress')
    selecting.set(id, requested)
    try {
      const route = native(requested) ? { ...DEFAULT_WORKER_MODEL } : routes.validate(swarm, requested)
      const wanted = () => active(swarm, member) && rt.live?.get(id)?.turn === undefined && !rt.localAgentBusy?.(id)
      if (!wanted() || !await allowed(swarm, member, route, userPicker)) throw new Error('Worker access unavailable')
      const workerRoute = { ref: `${route.provider}/${route.model}`, ...(route.reasoningEffort ? { effort: route.reasoningEffort } : {}) }
      if (native(route)) {
        const models = await rt.localAgentModels(route.provider)
        if (!models.some(entry => entry.id === route.model && entry.reasoning?.efforts?.some(level => level.id === 'persistent'))
          || !wanted() || !await allowed(swarm, member, route, userPicker)) throw new Error('Native Persistent unavailable')
        await rt.catalog?.({ fresh: true })
        routes.validate(swarm, route)
        if (!wanted()) throw new Error('Worker stopped')
        await rt.selectWorkerModel(id, workerRoute)
        if (!wanted()) throw new Error('Worker stopped')
        if (userPicker) swarm.localCodexChosen = true
      } else {
        if (native(member.model)) await rt.closeLocalAgentSession?.(id, 'worker model changed')
        const result = await rt.selectSessionModel(id, route, { force: true, stillWanted: wanted, confirmSelected: selected => matches(route, selected) })
        if (!wanted() || !matches(route, result?.selected)) throw new Error('Unconfirmed worker selection')
      }
      member.workerRoute = workerRoute
      member.model = route
      delete member.quota
      delete member.failure
      member.status = 'waiting'
      failed.delete(id)
    } catch (error) {
      if (active(swarm, member)) hooks.turnFailure(id, { code: 'SELECTION' })
      throw new Error('Select an available worker model and check Session access.', { cause: error })
    } finally { selecting.delete(id) }
  }
  function matches(route, selected) {
    return selected?.provider === route.provider && selected.model === route.model
      && (route.reasoningEffort === undefined || selected.reasoningEffort === route.reasoningEffort)
  }
  async function switchMemberModel(swarmId, caller, name, route, userPicker = false) {
    const swarm = swarmOf(swarmId)
    const actor = own(swarm, caller)
    const member = memberOf(swarm, name)
    if (member.role !== 'worker' || !active(swarm, member) || !['waiting', 'stopped'].includes(member.status)) throw new Error('Choose an idle worker')
    if (actor.role !== 'coordinator' && actor.name !== member.name && member.addedBy !== actor.name) throw new Error('Not your worker')
    await choose(swarm, member, route, userPicker)
    await save()
    return member
  }

  async function killMember(swarmId, caller, name, { removeWorkspace = false } = {}) {
    const swarm = swarmOf(swarmId)
    const actor = own(swarm, caller)
    const member = memberOf(swarm, name)
    if (member.role === 'coordinator') throw new Error('The coordinator cannot be killed; close the swarm instead')
    if (actor.role !== 'coordinator' && member.addedBy !== actor.name) throw new Error(`${actor.name} may kill only the members it added`)
    if (member.status === 'killed') return { member, workspace: 'kept' }
    if (!active(swarm, member)) throw new Error('Worker cannot be stopped here')
    member.status = 'killed'
    try { await stopWorker(member.sessionId) } catch {
      member.status = 'stopped'
      await save()
      throw new Error('Worker cancellation not confirmed. Try again.')
    }
    member.since = now()
    owners.delete(member.sessionId)
    let workspace = member.worktree === undefined ? 'none' : 'kept'
    if (removeWorkspace && member.worktree !== undefined) {
      // No --force: a worktree with uncommitted work stays, and the caller is told.
      try {
        await run('git', ['-C', member.repo, 'worktree', 'remove', member.worktree], { timeout: 30_000 })
        workspace = 'removed'
      } catch (error) { workspace = `kept (${String(error?.stderr ?? error?.message ?? error).trim().split('\n')[0].slice(0, 120)})` }
    }
    await save()
    return { member, workspace }
  }

  function channelOp(swarmId, caller, { op, name, member, members }) {
    const swarm = swarmOf(swarmId)
    own(swarm, caller)
    const names = (members ?? []).map(each => memberOf(swarm, each).name)
    return boardOf(swarmId).channelOp({ op, name, member: member === undefined ? undefined : memberOf(swarm, member).name, members: names, by: caller })
  }

  async function setTitle(swarmId, caller, title) {
    const swarm = swarmOf(swarmId)
    if (own(swarm, caller).role !== 'coordinator') throw new Error('Only the coordinator names the swarm')
    swarm.title = String(title ?? '').trim().slice(0, 80) || swarm.title
    await save()
    return swarm.title
  }

  async function stopWorker(sessionId) {
    await rt.closeLocalAgentSession?.(sessionId, 'swarm stopped')
    if (rt.stopSession) return rt.stopSession(sessionId)
    const agent = await rt.resolveAgent?.(sessionId)
    if (!agent) return
    // A queued doorbell could otherwise restart the helper after cancellation.
    for (const message of [...(agent.inbox?.nextStep ?? []), ...(agent.inbox?.nextTurn ?? [])]) {
      if (message.source?.kind === 'swarm') agent.inbox.remove(message.id)
    }
    agent.cancel({ kind: 'hook', reason: 'ds-bot/stopped' })
    await rt.stopSubagents?.(sessionId)
  }

  // Closing keeps what the swarm decided: each `[done]` post goes to memory as an
  // observation, and each commit it names as provenance.
  async function closeSwarm(swarmId, caller) {
    if (rt.readOnly?.() !== undefined) throw new Error('Host is read-only.')
    const swarm = swarmOf(swarmId)
    if (caller !== 'user' && own(swarm, caller).role !== 'coordinator') throw new Error('Only the coordinator closes the swarm')
    if (closing.has(swarmId)) return closing.get(swarmId)
    if (swarm.closed) return { decisions: 0, shas: 0 }
    const result = finishClose(swarm).finally(() => closing.delete(swarmId))
    closing.set(swarmId, result)
    return result
  }

  async function finishClose(swarm) {
    const swarmId = swarm.id
    for (const member of Object.values(swarm.members)) {
      if (member.role !== 'worker' || member.status === 'killed' || member.sessionId === swarm.coordinatorSessionId) continue
      await stopWorker(member.sessionId)
      member.status = 'stopped'
    }
    const dones = rt.ledger.records(boardOf(swarmId).book).filter(record => Number.isInteger(record.seq) && /^\s*(?:@[\w#-]+\s+)*\[done\]/i.test(record.text))
    let decisions = 0
    let shas = 0
    for (const record of dones) {
      const text = record.text.replace(/^\s*(?:@[\w#-]+\s+)*/, '').slice(0, 2000)
      try { await rt.ingestObservation?.({ source: 'swarm', swarmId, swarmTitle: swarm.title, member: record.agent, seq: record.seq, text }); decisions += 1 } catch (error) { warn('ds-bot: swarm decision not kept: %s', error) }
      for (const sha of new Set(text.match(SHA) ?? [])) {
        try { await rt.recordProvenance?.({ sha, source: 'swarm', swarmId, member: record.agent, seq: record.seq }); shas += 1 } catch (error) { warn('ds-bot: swarm commit not recorded: %s', error) }
      }
    }
    swarm.closed = true
    swarm.closedAt = now()
    for (const member of Object.values(swarm.members)) {
      owners.delete(member.sessionId)
    }
    await save()
    return { decisions, shas }
  }

  // ── turn hooks ──────────────────────────────────────────────────────────────
  const hooked = sessionId => {
    const held = owners.get(sessionId)
    if (held === undefined) return undefined
    const swarm = state.swarms[held.swarmId]
    const member = swarm?.members[held.memberName]
    return swarm === undefined || member === undefined || member.status === 'killed' ? undefined : { swarm, member }
  }
  const hooks = {
    turnStart(sessionId, nativeAccepted = false) {
      const at = hooked(sessionId)
      if (at === undefined || (at.member.role === 'worker' && at.member.status === 'stopped') || !active(at.swarm, at.member)) return
      if (native(at.member.model) && !nativeAccepted) return
      failed.delete(sessionId)
      at.member.status = 'working'
      at.member.since = now()
      delete at.member.failure
    },
    // A turn that ends cleanly parks the member as waiting, whether or not it called
    // swarm_wait; a failed turn leaves it stopped.
    turnEnd(sessionId) {
      const at = hooked(sessionId)
      if (at === undefined || failed.has(sessionId) || at.member.status === 'stopped') return
      if (at.member.status === 'starting') return hooks.turnFailure(sessionId, { code: 'SELECTION' })
      if (at.member.status !== 'working') return
      delete at.member.quota
      routes.observe(at.swarm, at.member)
      at.member.status = 'waiting'
      at.member.since = now()
      void save()
    },
    turnFailure(sessionId, failure = {}) {
      const at = hooked(sessionId)
      if (at === undefined || !active(at.swarm, at.member)) return
      failed.add(sessionId)
      at.member.status = 'stopped'
      at.member.since = now()
      at.member.failure = safeFailure(failure, now())
      delete at.member.quota
      if (isQuota(at.member.failure)) at.member.quota = { code: at.member.failure.code, at: now() }
      routes.observe(at.swarm, at.member, at.member.failure)
      if (at.member.role === 'worker' && active(at.swarm, at.member)) {
        const tag = at.member.quota ? 'quota' : 'failed'
        const text = `[${tag}] ${at.member.name} stopped. ${at.member.failure.message} @coordinator choose a model and send a new mention.`
        try {
          const record = boardOf(at.swarm.id).post({ agent: 'monitor', kind: 'system', text, members: roster(at.swarm) })
          void ring(at.swarm, record).catch(() => warn('Swarm notice failed'))
        } catch { warn('Swarm notice failed') }
      }
      void save()
    },
  }

  // A restart leaves no turn running: whatever was working is stopped, not working.
  const workerIds = new Set()
  function restoreOwners() {
    for (const swarm of Object.values(state.swarms)) {
      for (const member of Object.values(swarm.members)) {
        if (member.role === 'worker') {
          workerIds.add(member.sessionId)
          if (['starting', 'working'].includes(member.status)) member.status = 'stopped'
        }
        if (member.status !== 'killed' && !swarm.closed) register(swarm, member)
      }
    }
  }
  restoreOwners()

  function expireStartup(id) {
    const at = hooked(id)
    if (!at || at.member.status !== 'starting' || !active(at.swarm, at.member)) return
    hooks.turnFailure(id, { code: 'SELECTION' })
    selecting.set(id, at.member.model)
    void stopWorker(id).catch(() => warn('Worker cancellation not confirmed')).finally(() => selecting.delete(id))
  }

  async function checkStep(options) {
    if (!workerIds.has(options.sessionId)) return undefined
    const at = hooked(options.sessionId)
    if (!at || !['starting', 'working'].includes(at.member.status)) return false
    const route = at.member.model
    if (native(route) && !nativeWorker(options.sessionId)) return false
    if (!active(at.swarm, at.member) || (String(options.reasoningEffort).toLowerCase() === 'persistent' && !native(route))) return false
    if (!route) return !options.provider?.startsWith('local-')
    return matches(route, options) && await allowed(at.swarm, at.member, route) && active(at.swarm, at.member)
  }

  // ── views and endpoint for the MCP server and the channel ───────────────────
  const swarmsView = () => Object.fromEntries(Object.values(state.swarms).map(swarm => [swarm.id, statusView(swarm.id)]))
  const swarmsLiveView = () => Object.fromEntries(Object.values(state.swarms).map(swarm => [swarm.id, {
    ...statusView(swarm.id),
    lastPostAt: swarm.lastPostAt, idleTicks: swarm.idleTicks ?? 0, stalls: swarm.stalls ?? 0,
  }]))

  const parseModelArg = (value) => {
    if (value && typeof value === 'object') return value
    const raw = String(value ?? '').trim()
    const slash = raw.indexOf('/')
    if (slash > 0 && slash < raw.length - 1) return { provider: raw.slice(0, slash), model: raw.slice(slash + 1) }
    return value
  }

  async function swarmEndpoint(endpoint, body = {}, { userPicker = false, userStart = false, userDefault = false } = {}) {
    try {
      switch (endpoint) {
        case 'list':
        case 'swarm-list':
          return { swarms: swarmsView() }
        case 'live':
          return { swarms: swarmsLiveView() }
        case 'status':
        case 'swarm-status':
          return body.swarmId ? statusView(body.swarmId) : { swarms: swarmsView() }
        case 'board':
        case 'swarm-read':
          return boardOf(swarmOf(body.swarmId).id).readBoard({ since: body.since, limit: body.limit, seqs: body.seqs, channel: body.channel, viewer: body.viewer, coordinator: COORDINATOR })
        case 'post':
        case 'swarm-post':
          return { post: await post(body.swarmId, { agent: body.agent ?? body.from ?? 'user', text: body.text, channel: body.channel }) }
        case 'models':
        case 'swarm-models':
          return { models: listModelsWithQuota(body) }
        case 'create':
        case 'swarm-create': {
          const created = createSwarm({
            coordinatorSessionId: body.coordinatorSessionId ?? body.sessionId,
            ownerBotId: body.ownerBotId,
            title: body.title,
            name: body.name,
          }, userStart && body.localCodexChosen === true)
          return { swarm: statusView(created.id) }
        }
        case 'add':
        case 'swarm-add':
          return { added: await addMembers(body.swarmId, body.agent ?? COORDINATOR, body) }
        case 'swarm-set-default':
          if (!userDefault) throw new Error('Only the user can set the worker default.')
          return await setDefault(body)
        case 'switch-model':
        case 'swarm-switch-model': {
          const updated = await switchMemberModel(body.swarmId, body.agent ?? COORDINATOR, body.name, parseModelArg(body.model), userPicker)
          return { member: updated }
        }
        case 'close':
        case 'swarm-close':
          return await closeSwarm(body.swarmId, body.agent ?? 'user')
        case 'kill':
        case 'swarm-kill':
          return await killMember(body.swarmId, body.agent ?? COORDINATOR, body.name, { removeWorkspace: body.removeWorkspace === true })
        default: return { error: `Unknown swarm endpoint "${endpoint}"` }
      }
    } catch (error) {
      return { error: String(error?.message ?? error) }
    }
  }

  const swarm = {
    createSwarm, addMembers, statusView, listModelsWithQuota, switchMemberModel, killMember, channelOp, closeSwarm, setTitle,
    post, ring, boardOf, swarmOf, memberOf, roster, hooks, quotaMap, nativeWorker, restoreOwners, checkStep, expireStartup, scopeRef, isWorker: id => workerIds.has(id),
    readBoard: (swarmId, options) => boardOf(swarmId).readBoard({ coordinator: COORDINATOR, ...options }),
  }
  Object.assign(rt, {
    swarm, swarmHooks: hooks, swarmsView, swarmsLiveView, swarmEndpoint,
    swarmBoard: { post, read: swarm.readBoard, channels: swarmId => boardOf(swarmId).channelNames() },
  })
  return swarm
}
