// Devin Cloud session references and the Free-mode evidence the cloud ACP
// session list carries. Keeping this pure lets the endpoint and tests share it.
export const DEVIN_CLOUD_ROUTE = 'local-devin-cloud'
export const DEVIN_FREE_VERSION = 'devin-free-for-teams'

const HEX32 = /^[0-9a-f]{32}$/i

export function parseDevinCloudSessionRef(input) {
  const raw = String(input ?? '').trim()
  if (HEX32.test(raw)) return `devin-${raw.toLowerCase()}`
  const prefixed = raw.match(/^devin-([0-9a-f]{32})$/i)
  if (prefixed) return `devin-${prefixed[1].toLowerCase()}`
  try {
    const url = new URL(raw)
    const match = url.pathname.match(/^\/sessions\/([0-9a-f]{32})(?:\/)?$/i)
    if ((url.hostname === 'app.devin.ai' || url.hostname === 'devin.ai') && match) {
      return `devin-${match[1].toLowerCase()}`
    }
  } catch { /* not a URL */ }
  return null
}

export function isFreeDevinCloudSession(session) {
  return session?._meta?.['cognition.ai/devinVersionOverride'] === DEVIN_FREE_VERSION
}

export function devinCloudSessionView(session) {
  const meta = session?._meta ?? {}
  const sessionId = typeof session?.sessionId === 'string' ? session.sessionId : null
  const bareId = sessionId?.replace(/^devin-/, '') ?? null
  return {
    sessionId,
    title: typeof session?.title === 'string' ? session.title : '',
    url: meta['cognition.ai/url'] ?? (bareId ? `https://app.devin.ai/sessions/${bareId}` : null),
    status: meta['cognition.ai/sessionStatus'] ?? meta['cognition.ai/statusEnum'] ?? null,
    lifecycle: meta['cognition.ai/sessionLifecycle'] ?? null,
    archived: meta['cognition.ai/isArchived'] === true,
    freeMode: isFreeDevinCloudSession(session),
    devinVersionOverride: meta['cognition.ai/devinVersionOverride'] ?? null,
    repos: Array.isArray(meta['cognition.ai/sessionRepos'])
      ? meta['cognition.ai/sessionRepos'].map(repo => repo?.name ?? repo?.id).filter(Boolean).slice(0, 20)
      : [],
    updatedAt: session?.updatedAt ?? null,
  }
}

export function assertBindableDevinCloudSession(view, { costMode = 'free' } = {}) {
  if (view?.sessionId == null) throw new Error('Devin Cloud session was not found')
  if (view.archived) throw new Error('That Devin Cloud session is archived; unarchive it or choose another session')
  if (costMode !== 'billed' && !view.freeMode) {
    throw new Error('That Devin Cloud session is not marked Free (powered by SWE-2). Bind refused so cloud usage cannot accidentally be billed; create/select a Free-mode session or explicitly choose billed mode.')
  }
  return view
}
