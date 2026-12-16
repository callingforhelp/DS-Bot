import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

// This is a reviewed allowlist, not a general URL fetcher. Only maintainers can add projects.
const projects = [
  { repo: 'foostan/crkbd', name: 'Corne keyboard' },
  { repo: 'josefadamcik/SofleKeyboard', name: 'Sofle keyboard' },
]
const sources = projects.flatMap(({ repo, name, rss }) => [
  { id: repo, name, repo, kind: 'github', url: `https://api.github.com/repos/${repo}/releases?per_page=10` },
  { id: `${repo}:feed`, name, repo, kind: 'feed', url: rss ?? `https://github.com/${repo}/releases.atom` },
])
const tagPattern = /^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,79}$/
const excluded = /weapon|firearm|explosive|surveill|keylog|spycam|munition|drone|hazard|military|dual.use/i
const releaseRoot = repo => `https://github.com/${repo}/releases/tag/`

async function metadata(url) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(8000), redirect: 'error', credentials: 'omit',
    headers: { 'user-agent': 'DS-Bot-Hardware-Watch/1' },
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error('Metadata unavailable')
  }
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > 2_000_000) throw new Error('Metadata too large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

// Accept only canonical project release links. Never render feed descriptions or follow links.
function feedTags(text, repo) {
  if (/<!DOCTYPE|<!ENTITY/i.test(text) || !/<(?:feed|rss)\b/i.test(text)) throw new Error('Unsupported feed')
  const root = releaseRoot(repo)
  const tags = []
  for (const [, , entry] of text.matchAll(/<(entry|item)\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
    if (excluded.test(entry)) continue
    const url = entry.match(/<link\b[^>]*?\bhref=["']([^"']+)["']/i)?.[1] ?? entry.match(/<link>\s*([^<]+?)\s*<\/link>/i)?.[1]
    if (url?.startsWith(root)) tags.push(url.slice(root.length))
  }
  return tags
}

function releaseTags(text, source) {
  const tags = source.kind === 'feed' ? feedTags(text, source.repo) : JSON.parse(text)
    .filter(r => r && !r.draft && !excluded.test(`${r.name} ${r.body}`)).map(r => r.tag_name)
  return [...new Set(tags.filter(tag => typeof tag === 'string' && tagPattern.test(tag) && !excluded.test(tag)))].slice(0, 10)
}

async function evidence(repo, tag, read) {
  const result = { license: null, design: null, bom: null }
  try {
    const { tree, truncated } = JSON.parse(await read(`https://api.github.com/repos/${repo}/git/trees/${encodeURIComponent(tag)}?recursive=1`))
    for (const file of tree) {
      const path = file?.path
      if (file?.type !== 'blob' || typeof path !== 'string' || path.length > 300 || excluded.test(path) || path.split('/').some(p => !p || p === '.' || p === '..')) continue
      const link = `https://github.com/${repo}/blob/${encodeURIComponent(tag)}/${path.split('/').map(encodeURIComponent).join('/')}`
      if (/(^|\/)(license|licence|copying)(\.[a-z0-9]+)?$/i.test(path)) result.license ??= link
      if (/\.(kicad_pcb|kicad_sch|sch|brd|scad|fcstd)$/i.test(path)) result.design ??= link
      if (/(^|\/)(bom|bill[ _-]of[ _-]materials)([._ -]|$)/i.test(path)) result.bom ??= link
    }
    return { ...result, status: truncated ? 'partial' : 'checked' }
  } catch { return { ...result, status: 'unavailable' } }
}

export function openWatch(directory, read = metadata) {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(join(directory, 'watch.sqlite'))
  db.exec(`PRAGMA busy_timeout=3000;
    CREATE TABLE IF NOT EXISTS watchlist (id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS seen (url TEXT PRIMARY KEY, data TEXT NOT NULL);`)
  const active = () => {
    const ids = new Set(db.prepare('SELECT id FROM watchlist').all().map(row => row.id))
    return sources.filter(s => ids.has(s.id))
  }
  const seen = db.prepare('SELECT 1 FROM seen WHERE url=?')
  const remember = db.prepare('INSERT OR IGNORE INTO seen VALUES (?,?)')
  const call = async (name, args = {}) => {
    const add = name === 'add_source'
    if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(k => !add || k !== 'source')) throw new Error('Invalid arguments')
    if (add) {
      if (!sources.some(s => s.id === args.source)) throw new Error('Choose a reviewed source from list_sources')
      db.prepare('INSERT OR IGNORE INTO watchlist VALUES (?)').run(args.source)
    }
    if (add || name === 'list_sources') return { watching: active(), available: sources }
    if (name === 'list_seen') return { seen: db.prepare('SELECT data FROM seen ORDER BY rowid DESC LIMIT 100').all().map(row => JSON.parse(row.data)) }
    if (name !== 'check_releases') throw new Error('Unknown tool')
    const releases = []
    const failed = []
    for (const source of active()) {
      const { repo } = source
      try {
        for (const tag of releaseTags(await read(source.url), source)) {
          const url = releaseRoot(repo) + tag
          if (seen.get(url)) continue
          const entry = { repo, tag, url, evidence: await evidence(repo, tag, read), seenAt: new Date().toISOString() }
          if (remember.run(url, JSON.stringify(entry)).changes) releases.push(entry)
        }
      } catch { failed.push(source.id) }
    }
    return { releases, failed }
  }
  return { call, close: () => db.close() }
}

export const tools = [
  ['list_sources', 'List reviewed public keyboard release sources and the active watchlist.'],
  ['add_source', 'Add a reviewed release source to the local watchlist.'],
  ['check_releases', 'Return new release links and candidate evidence, recording seen releases locally. No downloads of project files.'],
  ['list_seen', 'List the last 100 recorded releases, newest first.'],
].map(([name, description]) => ({ name, description, inputSchema: {
  type: 'object', additionalProperties: false, properties: name === 'add_source' ? { source: { type: 'string', enum: sources.map(s => s.id) } } : {},
  required: name === 'add_source' ? ['source'] : [],
} }))
