import { sanitizeText } from './ingest.js'

export const ARTIFACT_SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/
export const ARTIFACT_KINDS = new Set(['spec', 'plan', 'note', 'decision', 'handoff'])
const OWNER = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/
const TITLE_MAX = 200

function stripPrivate(text) {
  const input = String(text ?? '')
  const marker = /<\s*(\/?)\s*private(?![\w-])[^<>]*(?:>|(?=<|$))/gi
  const publicParts = []
  let depth = 0
  let start = 0
  for (const match of input.matchAll(marker)) {
    const closing = match[1] === '/'
    if (closing && depth === 0) return ''
    if (depth === 0) publicParts.push(input.slice(start, match.index))
    if (match[0].toLowerCase() !== (closing ? '</private>' : '<private>')) return publicParts.join('')
    depth += closing ? -1 : 1
    start = match.index + match[0].length
  }
  if (depth === 0) publicParts.push(input.slice(start))
  return publicParts.join('')
}

export function cleanArtifactText(text, redact) {
  return sanitizeText(stripPrivate(text), redact)
}

export function artifactTitle(text, slug, redact) {
  return cleanArtifactText(text, redact).slice(0, TITLE_MAX) || slug
}

export function artifactTags(tags, redact) {
  if (!Array.isArray(tags)) return []
  return tags.map(tag => cleanArtifactText(tag, redact).slice(0, 40)).filter(Boolean).slice(0, 12)
}

export function artifactRepo(repo, redact) {
  return typeof repo === 'string' ? cleanArtifactText(repo, redact) || null : null
}

function cleanProvenance(value, redact, depth = 0) {
  if (depth > 8 || value == null) return null
  if (typeof value === 'string') return cleanArtifactText(value, redact)
  if (Array.isArray(value)) return value.map(item => cleanProvenance(item, redact, depth + 1))
  if (typeof value === 'object') {
    return Object.fromEntries(Object.entries(value)
      .filter(([key]) => key !== '' && cleanArtifactText(key, redact) === key)
      .map(([key, item]) => [key, cleanProvenance(item, redact, depth + 1)]))
  }
  return typeof value === 'boolean' || Number.isFinite(value) ? value : null
}

export function artifactIndexDocument(key, art, redact) {
  if (art?.slug !== key || !ARTIFACT_SLUG.test(key) || cleanArtifactText(key, redact) !== key) return null
  const scope = art.scope === undefined ? 'team' : art.scope
  const owner = art.createdBy
  // Do not repair an ambiguous identity by turning it into a public team row.
  if (scope !== 'team' || typeof owner !== 'string' || !OWNER.test(owner) || cleanArtifactText(owner, redact) !== owner) return null
  const kind = ARTIFACT_KINDS.has(art.kind) ? art.kind : 'note'
  const body = cleanArtifactText(art.content ?? art.summary, redact)
  if (body === '') return null
  const meta = { slug: key, kind, tags: artifactTags(art.tags, redact), version: Number.isInteger(art.version) && art.version > 0 ? art.version : 1 }
  if (art.provenance != null) meta.provenance = cleanProvenance(art.provenance, redact)
  return {
    id: `artifact:${key}`, kind: 'artifact', scopeKey: scope, botId: owner, repoKey: artifactRepo(art.repo, redact),
    topic: kind, title: artifactTitle(art.title, key, redact), body, meta, isPrivate: false,
    createdAt: art.createdAt, updatedAt: art.updatedAt,
  }
}
