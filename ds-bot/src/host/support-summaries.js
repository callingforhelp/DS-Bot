import { supportError } from './support-knowledge.js'

export const DAILY_SCHEDULE_TITLE = 'Support daily operational summary'
export const WEEKLY_SCHEDULE_TITLE = 'Support weekly case & lesson review'

const clampInt = (value, fallback, min, max) => {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.round(n)))
}

const channelOf = entry => {
  const explicit = entry?.support?.origin?.channel
  if (explicit === 'website' || entry?.customer_source?.connId?.startsWith('website:')) return 'website'
  if (explicit === 'im' || entry?.customer_source?.connId) return 'im'
  return 'other'
}

const botOfEntry = entry => entry?.bot_id ?? entry?.support?.bot_id ?? entry?.handoff?.botId ?? null

const timestampOf = entry => {
  const raw = entry?.created
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  const parsed = typeof raw === 'string' ? Date.parse(raw) : NaN
  return Number.isFinite(parsed) ? parsed : 0
}

const sortCounts = map => [...map.entries()]
  .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  .map(([key, count]) => ({ key, count }))

const filterAccessible = (entries, canAccessBot, unrestricted = false) => {
  if (typeof canAccessBot !== 'function') return entries
  return entries.filter(entry => {
    const botId = botOfEntry(entry)
    return botId ? canAccessBot(botId) : unrestricted
  })
}

export async function buildDailySummary(bank, options = {}) {
  const hours = clampInt(options.hours, 24, 1, 168)
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const since = now - hours * 3_600_000
  const all = filterAccessible(await (bank.allCases ? bank.allCases() : bank.supportCases()), options.canAccessBot, options.unrestricted)
  const recent = all.filter(entry => timestampOf(entry) >= since)
  const pendingLessons = filterAccessible(
    bank.pendingLessons ? await bank.pendingLessons() : [],
    options.canAccessBot,
    options.unrestricted,
  )

  const byChannel = { im: 0, website: 0, other: 0 }
  const routeCounts = new Map()
  const triggerCounts = new Map()
  const escalations = { total: 0, pending: 0, sent: 0, rejected: 0, undeliverable: 0, delivery_unknown: 0, closed: 0, no_reply: 0 }
  const handoffs = { total: 0, pending: 0, handled: 0 }

  for (const entry of recent) {
    byChannel[channelOf(entry)]++
    const route = entry.misroute?.correct_route ?? entry.outcome?.correct_route ?? entry.routed_to
    if (route) routeCounts.set(route, (routeCounts.get(route) ?? 0) + 1)
    if (entry.support) {
      escalations.total++
      const st = entry.support.status
      if (st in escalations) escalations[st]++
      for (const trigger of entry.support.triggers ?? []) {
        triggerCounts.set(trigger, (triggerCounts.get(trigger) ?? 0) + 1)
      }
    }
    if (entry.handoff) {
      handoffs.total++
      if (entry.handoff.status === 'pending') handoffs.pending++
      else handoffs.handled++
    }
  }

  const topTriggers = sortCounts(triggerCounts).slice(0, 10).map(({ key, count }) => ({ trigger: key, count }))
  const topRoutes = sortCounts(routeCounts).slice(0, 10).map(({ key, count }) => ({ route: key, count }))
  const openQueue = all.filter(entry =>
    (entry.support && ['pending', 'rejected', 'undeliverable', 'delivery_unknown'].includes(entry.support.status))
    || entry.handoff?.status === 'pending'
  ).length

  const lines = [
    `# Support Daily Summary (last ${hours}h)`,
    `- Cases: ${recent.length} (WeChat/IM: ${byChannel.im}, Website: ${byChannel.website}, Other: ${byChannel.other})`,
    `- Open staff queue items: ${openQueue} (pending drafts: ${escalations.pending}, pending handoffs: ${handoffs.pending})`,
    `- Support outcomes: sent ${escalations.sent}, rejected ${escalations.rejected}, undeliverable ${escalations.undeliverable}, delivery_unknown ${escalations.delivery_unknown}, closed ${escalations.closed}`,
    `- Private unpublished lessons awaiting staff review: ${pendingLessons.length}`,
    ...(topTriggers.length ? [`- Top triggers: ${topTriggers.map(t => `${t.trigger} (${t.count})`).join(', ')}`] : []),
    ...(topRoutes.length ? [`- Top routes: ${topRoutes.map(r => `${r.route} (${r.count})`).join(', ')}`] : []),
  ]

  return {
    window_hours: hours,
    from: new Date(since).toISOString(),
    to: new Date(now).toISOString(),
    total_cases: recent.length,
    open_queue: openQueue,
    by_channel: byChannel,
    escalations,
    handoffs,
    top_triggers: topTriggers,
    top_routes: topRoutes,
    unpublished_lessons: pendingLessons.length,
    markdown: lines.join('\n'),
  }
}

export async function buildWeeklyReview(bank, options = {}) {
  const days = clampInt(options.days, 7, 1, 90)
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const since = now - days * 86_400_000
  const all = filterAccessible(await (bank.allCases ? bank.allCases() : bank.supportCases()), options.canAccessBot, options.unrestricted)
  const recent = all.filter(entry => timestampOf(entry) >= since)
  const pendingLessons = filterAccessible(
    bank.pendingLessons ? await bank.pendingLessons() : [],
    options.canAccessBot,
    options.unrestricted,
  )

  const routeCounts = new Map()
  const triggerCounts = new Map()
  let misroutesCount = 0
  let escalationsCount = 0
  let handoffsCount = 0

  for (const entry of recent) {
    if (entry.misroute || entry.outcome?.result === 'misrouted') misroutesCount++
    if (entry.support?.triggers?.length) escalationsCount++
    if (entry.handoff) handoffsCount++
    const route = entry.misroute?.correct_route ?? entry.outcome?.correct_route ?? entry.routed_to
    if (route) routeCounts.set(route, (routeCounts.get(route) ?? 0) + 1)
    for (const trigger of entry.support?.triggers ?? []) {
      triggerCounts.set(trigger, (triggerCounts.get(trigger) ?? 0) + 1)
    }
  }

  const topTriggers = sortCounts(triggerCounts).slice(0, 10).map(({ key, count }) => ({ trigger: key, count }))
  const topRoutes = sortCounts(routeCounts).slice(0, 10).map(({ key, count }) => ({ route: key, count }))

  const lines = [
    `# Support Weekly Review (last ${days}d)`,
    `- Total cases: ${recent.length} | Escalations: ${escalationsCount} | Handoffs: ${handoffsCount} | Misroutes: ${misroutesCount}`,
    `- Unpublished private lessons (${pendingLessons.length}) — review and publish sanitized rules manually; raw lessons are never auto-published:`,
    ...(pendingLessons.length
      ? pendingLessons.slice(0, 20).map(item =>
          `  - [${item.case_id.slice(0, 8)}] ${item.routed_to ?? '?'} -> ${item.corrected_to ?? '?'}: ${item.lesson || '(no lesson text)'}`
        )
      : ['  - (none pending)']),
    ...(topTriggers.length ? [`- Top triggers: ${topTriggers.map(t => `${t.trigger} (${t.count})`).join(', ')}`] : []),
    ...(topRoutes.length ? [`- Top routes: ${topRoutes.map(r => `${r.route} (${r.count})`).join(', ')}`] : []),
  ]

  return {
    window_days: days,
    from: new Date(since).toISOString(),
    to: new Date(now).toISOString(),
    total_cases: recent.length,
    misroutes_count: misroutesCount,
    escalations_count: escalationsCount,
    handoffs_count: handoffsCount,
    top_triggers: topTriggers,
    top_routes: topRoutes,
    unpublished_lessons: pendingLessons,
    markdown: lines.join('\n'),
  }
}

export async function ensureSupportSchedules(rt, options = {}) {
  if (typeof rt.scheduleEndpoint !== 'function') {
    return { available: false, created: [], existing: [] }
  }
  const view = await rt.scheduleEndpoint('schedules')
  if (!view?.available) return { available: false, created: [], existing: [] }

  const bots = Array.isArray(rt.state?.bots) ? rt.state.bots : Object.values(rt.state?.bots ?? {})
  const targetBot = options.bot_id
    ? (rt.botOf?.(String(options.bot_id)) ?? bots.find(b => b.id === String(options.bot_id)))
    : bots.find(b => !options.canAccessBot || options.canAccessBot(b.id))
  if (!targetBot || (options.canAccessBot && !options.canAccessBot(targetBot.id))) {
    throw supportError('Target staff bot not found', 404)
  }

  const timeZone = typeof options.time_zone === 'string' && options.time_zone.trim() ? options.time_zone.trim() : 'Asia/Shanghai'
  const dailyTime = typeof options.daily_time === 'string' && options.daily_time.trim() ? options.daily_time.trim() : '09:00'
  const weeklyTime = typeof options.weekly_time === 'string' && options.weekly_time.trim() ? options.weekly_time.trim() : '09:30'
  const weeklyWeekdays = Array.isArray(options.weekly_weekdays) && options.weekly_weekdays.length ? options.weekly_weekdays : ['mon']

  const specs = [
    {
      title: DAILY_SCHEDULE_TITLE,
      prompt: 'Generate the daily customer support operational summary (case counts by channel, open escalations/handoffs, top triggers, and count of unpublished private lessons) and post it for staff.',
      when: { kind: 'daily', time: dailyTime, timeZone },
    },
    {
      title: WEEKLY_SCHEDULE_TITLE,
      prompt: 'Run the weekly customer support ReasoningBank review: summarize the last 7 days of cases, escalations, and misroutes, and list unpublished private lessons for staff to sanitize and publish manually. Never auto-publish raw customer lessons.',
      when: { kind: 'weekly', time: weeklyTime, timeZone, weekdays: weeklyWeekdays },
    },
  ]

  const existing = []
  const created = []
  const currentTasks = view.tasks ?? []
  for (const spec of specs) {
    const match = currentTasks.find(task => task.botId === targetBot.id && task.title === spec.title && task.status !== 'finished')
    if (match) {
      existing.push({ id: match.id, title: match.title, bot_id: targetBot.id })
      continue
    }
    await rt.scheduleEndpoint('schedule-create', {
      target: targetBot.id,
      title: spec.title,
      prompt: spec.prompt,
      when: spec.when,
    })
    created.push({ title: spec.title, bot_id: targetBot.id })
  }

  return { available: true, bot_id: targetBot.id, created, existing }
}
