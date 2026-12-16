import { ownChatSessions, isMissingSessionError } from './threads.js'

const CHECK_MS = 1000
const MODEL_FIELDS = ['model', 'effort', 'executorModel']
export const ROUTE_FIELDS = ['model', 'appliedModel', 'effort', 'appliedEffort', 'executorModel', 'extraDirs', 'blocked']

// Older profiles could save the requested engine before selecting it, without
// recording an intent. A disagreement is not authority to complete that switch.
export const legacyModelMismatch = (bot, engineOf) => !!bot?.model && !!bot.appliedModel
  && engineOf !== undefined && engineOf(bot.model) !== engineOf(bot.appliedModel)
export const modelChangeHeld = (bot, engineOf) => bot?.pendingModelChange !== undefined || legacyModelMismatch(bot, engineOf)

// The destination in a saved intent is not evidence of a physical selection.
// Keep the last confirmed route authoritative until its owner confirms the change.
export const effectiveModelRef = (bot, engineOf) => modelChangeHeld(bot, engineOf)
  ? bot.appliedModel ?? bot.pendingModelChange?.previousRoute?.appliedModel ?? bot.pendingModelChange?.previousRoute?.model
  : bot?.model ?? bot?.appliedModel

function previousRoute(bot, pending, engineOf) {
  const prior = Object.fromEntries(ROUTE_FIELDS.map(field => [field, structuredClone(bot[field])]))
  // A legacy interrupted application, or retry of a partially applied preference,
  // has no saved rollback snapshot. Restore the applied route, not its destination.
  if (bot.appliedModel !== undefined && bot.model !== bot.appliedModel && (bot.model === pending.patch.model
    || (bot.model !== undefined && engineOf?.(bot.model) !== engineOf?.(bot.appliedModel)))) {
    prior.model = bot.appliedModel
    prior.effort = bot.appliedEffort
  }
  return prior
}
// The whole settings request travels together (not just the route: changing to a
// CLI can also change its avatar and remove incompatible folder permissions).
const SETTINGS_FIELDS = [...MODEL_FIELDS, 'changeEngine', 'name', 'role', 'instructions', 'color', 'avatar', 'workDir', 'extraDirs', 'agentPreset', 'permission', 'browserGrants', 'private', 'section', 'sectionId', 'botResponse', 'responsibility']
export const isModelChange = patch => patch.model !== undefined || patch.effort !== undefined

export function pendingModelChanges(rt, apply, apiActor) {
  const { ctx, state } = rt
  const updates = new Map()
  const applying = new Map()
  // A persisted 'applying' flag is not a live capability after restart. Only the
  // current owner, holding the maintenance locks, may select the new route.
  rt.modelChangeOwnsSelection = (bot, pending) => pending !== undefined && bot?.pendingModelChange === pending
    && applying.get(bot.id)?.pending === pending && applying.get(bot.id).valid() && !applying.get(bot.id).signals.some(signal => signal.aborted)
  let timer
  let disposed = false
  const writable = () => !disposed && rt.readOnly?.() === undefined
  const sessionsOf = bot => [...new Set([...ownChatSessions(bot), ...rt.groupSessionsOf(bot.id)])]
  const blocked = sid => rt.live?.get(sid)?.turn !== undefined
    || rt.localAgentBusy?.(sid) === true || rt.hasPendingTurnRecovery?.(sid) === true
    || rt.isSwitchingPart?.(sid) === true || state.switching?.[sid] !== undefined
    || state.questions?.[sid] !== undefined || state.views?.[sid] !== undefined

  function serialize(id, fn) {
    const run = (updates.get(id) ?? Promise.resolve()).catch(() => {}).then(fn)
    updates.set(id, run)
    void run.finally(() => { if (updates.get(id) === run) updates.delete(id) }).catch(() => {})
    return run
  }

  // The Agent phase's maintenance lock holds normal queued wakes until it exits;
  // it refuses busy agents rather than cancelling them. Lock every current part
  // before changing the shared Bot destination, or change none of them.
  async function atBoundary(bot, commit, { target, wanted = () => true } = {}) {
    const sessions = target === undefined ? sessionsOf(bot) : [target]
    if (!wanted() || (target !== undefined && !sessionsOf(bot).includes(target)) || sessions.some(blocked)) return false
    const agents = []
    for (const sid of sessions) {
      if (!writable()) return false
      try {
        const agent = await rt.resolveAgent(sid)
        if (agent.status !== 'idle' || blocked(sid)) return false
        agents.push(agent)
      } catch (error) {
        if (!isMissingSessionError(error)) throw error
      }
    }
    const unchanged = () => {
      const now = sessionsOf(bot)
      const sameParts = target === undefined
        ? now.length === sessions.length && now.every(id => sessions.includes(id))
        : now.includes(target) && agents.length === 1
      return writable() && wanted() && rt.botOf(bot.id) === bot && sameParts && !sessions.some(blocked)
    }
    const lock = async (index, signals = []) => {
      if (!unchanged() || signals.some(signal => signal.aborted)) return false
      if (index === agents.length) { await commit(signals, unchanged, agents); return true }
      const agent = agents[index]
      if (agent.status !== 'idle' || typeof agent.runMaintenance !== 'function') return false
      let entered = false
      try {
        return await agent.runMaintenance(signal => {
          entered = true
          return lock(index + 1, [...signals, signal])
        })
      } catch (error) {
        if (!entered && /already has active work|busy/i.test(String(error?.message ?? error))) return false
        throw error
      }
    }
    return lock(0)
  }

  async function tryApply(bot, pending) {
    if (!pending || !writable() || rt.botOf(bot.id) !== bot || bot.pendingModelChange !== pending || pending.status === 'failed') return false
    try {
      return await atBoundary(bot, async (signals, valid) => {
        if (!writable() || bot.pendingModelChange !== pending || signals.some(signal => signal.aborted)) return
        if (pending.quota !== undefined) {
          const { from, sessionId } = pending.quota
          const to = pending.patch.model
          const continuing = pending.status === 'applying' && bot.model === to
          if ((!continuing && (bot.model ?? bot.appliedModel) !== from) || !sessionsOf(bot).includes(sessionId)
            || await rt.quotaModelChangeAllowed?.(bot, from, to) !== true) throw new Error('The original quota route is no longer eligible')
          const agent = await rt.resolveAgent(sessionId)
          const selected = agent.model?.current?.()
          if (selected?.provider && selected?.model) {
            const actual = `${selected.provider}/${selected.model}`
            if (actual !== from && !(continuing && actual === to)) throw new Error('The physical session route has changed')
          }
        }
        pending.previousRoute ??= previousRoute(bot, pending, rt.engineOf)
        pending.status = 'applying'
        await rt.save({ required: true })
        if (!writable() || signals.some(signal => signal.aborted)) { pending.status = 'waiting'; return }
        const actor = pending.api ? apiActor : pending.actor
        if (actor !== undefined && actor !== apiActor && actor !== bot.id && !rt.isMain(actor)) throw new Error('The original caller can no longer change this Bot')
        // Bot-wide metadata alone can miss a partially selected member. A Bot or
        // API retry must not use that disagreement as cross-engine authority.
        const target = pending.patch.model ?? bot.model ?? bot.appliedModel
        if (actor !== undefined && pending.quota === undefined && target !== undefined) {
          for (const sid of sessionsOf(bot)) {
            if (await rt.conflictingSessionRoute?.(bot, sid, target) === true) throw new Error('Only the user can confirm an unresolved change of run mode')
          }
        }
        if (!valid() || signals.some(signal => signal.aborted)) throw new Error('The model change boundary ended before application')
        // apply() validates the exact saved destination again; a disappeared route
        // or changed authority is a visible failure, not a silent fallback.
        applying.set(bot.id, { pending, signals, valid })
        try {
          await apply(bot.id, pending.patch, actor, pending.fromSessionId, pending)
          if (!rt.modelChangeOwnsSelection(bot, pending)) throw new Error('The model change boundary ended before confirmation')
        } finally {
          applying.delete(bot.id)
        }
        if (bot.pendingModelChange === pending) {
          delete bot.pendingModelChange
          try { await rt.save({ required: true }) } catch (error) { bot.pendingModelChange = pending; throw error }
          if (pending.patch.model !== undefined) void rt.followEngine(bot.id)
        }
      })
    } catch (error) {
      if (bot.pendingModelChange === pending) {
        pending.status = 'failed'
        pending.error = 'The model change could not be applied. Pick the model again to retry.'
        if (writable()) await rt.save({ required: true }).catch(() => {})
      }
      rt.warn('ds-bot: deferred model change for %s not applied (%s)', bot.name, error?.code ?? error?.name ?? 'error')
      return false
    }
  }

  function schedule() {
    if (!writable() || timer !== undefined || !Object.values(state.bots).some(bot => bot.pendingModelChange && bot.pendingModelChange.status !== 'failed')) return
    timer = setTimeout(() => {
      timer = undefined
      if (!writable()) return
      const pending = Object.values(state.bots).filter(bot => bot.pendingModelChange && bot.pendingModelChange.status !== 'failed')
      void Promise.all(pending.map(bot => serialize(bot.id, () => tryApply(bot, bot.pendingModelChange))))
        .finally(schedule).catch(() => {})
    }, CHECK_MS)
    timer.unref?.()
  }

  async function stage(bot, pending) {
    const prior = bot.pendingModelChange
    bot.pendingModelChange = pending
    try { await rt.save({ required: true }) } catch (error) {
      if (bot.pendingModelChange === pending) {
        if (prior === undefined) delete bot.pendingModelChange
        else bot.pendingModelChange = prior
      }
      throw error
    }
  }

  // A recovery hold shares the existing intent owner and is never auto-applied.
  // Only an explicit new selection can establish authority to cross the engine.
  rt.holdUnconfirmedModelChange = async (bot, target = bot.model) => {
    if (bot.pendingModelChange !== undefined || !writable() || rt.botOf(bot.id) !== bot) return
    const pending = { patch: { model: target }, status: 'failed', requestedAt: Date.now(),
      error: 'Saved and applied model routes disagree. Pick the model again to confirm the change.' }
    await stage(bot, pending)
  }

  async function submit(bot, patch, actorId, fromSessionId) {
    const saved = Object.fromEntries(SETTINGS_FIELDS.filter(field => patch[field] !== undefined).map(field => [field, structuredClone(patch[field])]))
    const prior = bot.pendingModelChange
    const rollback = prior?.previousRoute ?? (prior?.status === 'applying' ? previousRoute(bot, prior, rt.engineOf) : undefined)
    const pending = {
      patch: saved, status: 'waiting', requestedAt: Date.now(),
      ...(rollback !== undefined ? { previousRoute: rollback } : {}),
      ...(actorId === apiActor ? { api: true } : actorId === undefined ? {} : { actor: actorId }),
      ...(fromSessionId !== undefined ? { fromSessionId } : {}),
    }
    await stage(bot, pending)
    await tryApply(bot, pending)
    schedule()
    return bot
  }

  // #3391: repair only the failed physical selection, using the same owner and
  // maintenance lock as settings changes. A failed turn still settles normally;
  // a configuration repair is not authority to start another turn.
  rt.repairUnsupportedEffort = async (bot, sid, currentFailure) => {
    const profile = [bot.model, bot.effort, bot.appliedModel, bot.appliedEffort]
    const wanted = () => writable() && rt.botOf(bot.id) === bot && !modelChangeHeld(bot, rt.engineOf)
      && sessionsOf(bot).includes(sid) && rt.selfOf(sid) === bot.id && currentFailure()
      && profile.every((value, index) => value === [bot.model, bot.effort, bot.appliedModel, bot.appliedEffort][index])
    if (!wanted() || blocked(sid)) return false
    const agent = await rt.resolveAgent(sid)
    const selection = agent.model?.current?.()
    if (!selection?.provider || !selection?.model || typeof selection.reasoningEffort !== 'string') return false
    const failed = { ...selection }
    // The turn/end event may precede the Agent's idle status. Wait briefly outside
    // the settings mutex; a user selection or a newer turn may supersede this repair.
    if (agent.status !== 'idle' && typeof agent.whenIdle === 'function') {
      await new Promise(resolve => {
        const done = () => { clearTimeout(timer); resolve() }
        const timer = setTimeout(done, 2000)
        timer.unref?.()
        Promise.resolve().then(() => agent.whenIdle()).then(done, done)
      })
    }
    return serialize(bot.id, async () => {
      if (!wanted() || agent.status !== 'idle' || blocked(sid)) return false
      let repaired = false
      await atBoundary(bot, async (signals, valid, agents) => {
        const held = () => valid() && !signals.some(signal => signal.aborted)
        if (agents[0] !== agent || !held()) return
        repaired = await rt.sanitizeFailedEffort?.(bot, agent, failed, held) === true && held()
      }, { target: sid, wanted })
      return repaired
    })
  }

  // Called inside the old stream. Persist an intent only: waiting for idle or
  // starting maintenance here would wait on the very stream that is calling us.
  rt.scheduleQuotaModelChange = (id, from, to, sessionId) => serialize(id, async () => {
    const bot = rt.botOf(id)
    const eligible = () => writable() && bot !== undefined && rt.botOf(id) === bot
      && !modelChangeHeld(bot, rt.engineOf) && (bot.model ?? bot.appliedModel) === from
      && sessionsOf(bot).includes(sessionId) && rt.selfOf?.(sessionId) === id
    if (!eligible() || await rt.quotaModelChangeAllowed?.(bot, from, to) !== true || !eligible()) return false
    await stage(bot, { patch: { model: to, changeEngine: true }, quota: { from, sessionId }, status: 'waiting', requestedAt: Date.now() })
    schedule()
    return true
  })

  ctx.on('agent/status', ({ status }) => { if (status === 'idle') schedule() })
  ctx.effect(() => {
    // createRuntime installs its modules synchronously; loading inside this
    // effect would adopt persisted groups/Continuous Mode before their owners exist.
    void Promise.resolve().then(() => disposed ? undefined : rt.load()).then(schedule).catch(() => {})
    return () => { disposed = true; clearTimeout(timer) }
  }, 'ds-bot: pending model changes')
  return { submit, serialize }
}
