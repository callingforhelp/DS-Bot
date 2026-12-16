// Catalog membership and successful model selection are not health checks. Only
// observe real turns, scoped to the owning Bot (or one anonymous swarm).
const preferred = { provider: 'sub2api-codex', model: 'sub2api/codex' }
const ttl = 10 * 60_000
const ref = route => `${route.provider}/${route.model}`
const same = (a, b) => a?.provider === b?.provider && a?.model === b?.model

export function safeFailure(error, at) {
  const status = Number(error?.status)
  const code = String(error?.code ?? '').toUpperCase()
  const details = `${code} ${error?.message ?? ''}`
  if (status === 429 || ['429', 'QUOTA', 'ACCOUNT_QUOTA', 'LOCAL_AGENT_QUOTA'].includes(code)) {
    return { code: status === 429 ? '429' : code, message: 'Quota limited. Wait or switch models.', at }
  }
  if ([401, 403].includes(status) || /AUTH|UNAUTHORIZED|FORBIDDEN|INVALID_API_KEY|MISSING_KEY|\b40[13]\b/i.test(details)) {
    return { code: 'AUTH', message: 'Check provider sign-in and access, or switch models.', at }
  }
  if (/TRANSPORT|ECONN|ENOTFOUND|ETIMEDOUT|NETWORK|FETCH FAILED|CONNECTION REFUSED/i.test(details)) {
    return { code: 'TRANSPORT', message: 'Check the provider connection or switch models.', at }
  }
  if (code === 'SELECTION') return { code, message: 'Model selection was not confirmed. Select a model before retrying.', at }
  return { code: 'FAILED', message: 'Check the worker, retry or switch models.', at }
}

export function swarmRoutes(rt, now, quotaMap) {
  const observations = new Map()
  const key = (swarm, route) => JSON.stringify([swarm?.ownerBotId ?? swarm?.id, ref(route)])
  function observe(swarm, member, failure) {
    if (!member.model || member.role !== 'worker') return
    const id = key(swarm, member.model)
    if (!failure) quotaMap.delete(id)
    if (member.quota) quotaMap.set(id, now())
    if (!failure || ['AUTH', 'TRANSPORT'].includes(failure.code)) {
      observations.set(id, { availability: failure ? 'unavailable' : 'available', observedAt: now() })
    }
  }
  function listModelsWithQuota({ all = false, swarmId } = {}) {
    const swarm = rt.state.swarms[swarmId]
    const raw = rt.cachedCatalog?.()
    const rows = []
    for (const entry of Array.isArray(raw) ? raw : raw?.models ?? []) {
      const provider = entry?.provider ?? entry?.providerId
      const model = entry?.model ?? entry?.id
      if (typeof provider !== 'string' || !provider.trim() || typeof model !== 'string' || !model.trim() || (!all && entry.hidden)) continue
      const route = { provider, model }
      const id = key(swarm, route)
      const at = quotaMap.get(id)
      const limited = at !== undefined && now() - at < ttl
      const last = observations.get(id)
      const health = entry.needsKey || entry.disabled ? { availability: 'unavailable', disabled: true }
        : last && now() - last.observedAt < ttl ? last : { availability: 'unknown' }
      const label = entry.name ?? entry.label ?? model
      rows.push({ ...route, id: ref(route), name: label, label, ...health, limited, quota: limited ? 'limited' : 'unknown', ...(limited ? { limitedAt: at } : {}) })
    }
    return rows
  }
  function defaultInfo(swarm) {
    const owner = rt.botOf?.(swarm.ownerBotId) ?? rt.state.bots?.[swarm.ownerBotId]
    const planner = /^planner$/i.test(owner?.name ?? swarm.ownerBotId ?? '')
    const selection = rt.state.sessionModelSelections?.[swarm.coordinatorSessionId]
    const inherited = selection?.resolved ?? selection
    const route = swarm.defaultWorkerModel ?? (planner ? preferred : inherited)
    if (!route?.provider || !route.model) return { availability: 'unknown', requiresChoice: true }
    const row = listModelsWithQuota({ swarmId: swarm.id }).find(item => same(item, route))
    // Older versions silently pinned Codex. Keep the preference, not implicit
    // permission to use an unverified endpoint or a different paid fallback.
    const unverified = same(route, preferred) && !swarm.workerDefaultChosen && row?.availability !== 'available'
    return { model: { provider: route.provider, model: route.model }, availability: row?.availability ?? 'unavailable',
      limited: !!row?.limited, requiresChoice: unverified || !row || row.limited || row.availability === 'unavailable' }
  }
  function validate(swarm, route) {
    const row = listModelsWithQuota({ swarmId: swarm.id }).find(item => same(item, route))
    if (!row || row.disabled || row.limited) throw new Error('Model not selectable. Check the catalog, credentials and quota.')
    const effort = route.reasoningEffort
    if (effort !== undefined && (typeof effort !== 'string' || !/^[a-z0-9_-]{1,32}$/i.test(effort))) throw new Error('Invalid reasoning effort')
    return { provider: row.provider, model: row.model, ...(effort === undefined ? {} : { reasoningEffort: effort }) }
  }
  async function select(member, route, stillWanted) {
    const matches = selected => same(selected, route)
    const result = await rt.selectSessionModel(member.sessionId, route, { force: true, stillWanted, confirmSelected: matches })
    if (!matches(result?.selected) || !stillWanted()) throw new Error('Model selection not confirmed')
  }
  return { observe, listModelsWithQuota, defaultInfo, validate, select }
}
