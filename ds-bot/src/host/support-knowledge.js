import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { parseDocument, stringify } from 'yaml'

const folders = { policy: 'policies', faq: 'faq', rule: 'rules' }
const statuses = new Set(['draft', 'review', 'published', 'retired'])
const required = ['id', 'version', 'status', 'effective_from', 'effective_to', 'locale', 'kind', 'limits', 'escalate_when', 'approved_by']
const safeId = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(value)
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const date = value => value === null || value === '' ? undefined : typeof value === 'string' ? Date.parse(value) : NaN
const comparable = item => ({ ...item, text: item.text.trimEnd() })
export const supportError = (message, status = 400) => Object.assign(new Error(message), { status, code: 'support/invalid' })
const json = path => JSON.parse(readFileSync(path, 'utf8'))
const readOptional = (path, fallback) => { try { return json(path) } catch (error) { if (error.code === 'ENOENT') return fallback; throw error } }
const plainDir = path => {
  if (existsSync(path) && (!lstatSync(path).isDirectory() || lstatSync(path).isSymbolicLink())) throw supportError('Support directories must be real directories')
}
const atomic = (path, value, create = false) => {
  const temp = `${path}.${process.pid}.tmp`
  writeFileSync(temp, value, { mode: 0o600 })
  if (!create) { renameSync(temp, path); return }
  try { linkSync(temp, path) }
  catch (error) { if (error.code === 'EEXIST') throw supportError('Support source path already exists', 409); throw error }
  finally { unlinkSync(temp) }
}

export function validateSupportItem(item) {
  if (!object(item) || required.some(key => !Object.hasOwn(item, key))) throw supportError('Missing required front matter')
  if (!safeId(item.id) || !Object.hasOwn(folders, item.kind) || !statuses.has(item.status)) throw supportError('Invalid item identity, kind or status')
  if (!['string', 'number'].includes(typeof item.version) || !String(item.version).trim() || String(item.version).length > 100) throw supportError('Invalid version')
  if (typeof item.locale !== 'string' || !item.locale.trim() || typeof item.approved_by !== 'string') throw supportError('Invalid locale or approver')
  if (required.filter(key => key.startsWith('effective_')).some(key => Number.isNaN(date(item[key])))) throw supportError('Invalid effective date')
  if (date(item.effective_from) !== undefined && date(item.effective_to) !== undefined && date(item.effective_from) >= date(item.effective_to)) throw supportError('Invalid effective interval')
  if (!object(item.limits) || !Array.isArray(item.escalate_when) || item.escalate_when.some(name => typeof name !== 'string' || !name.trim())) throw supportError('Invalid limits or escalation triggers')
  for (const kind of ['refund', 'compensation', 'concession']) {
    const limit = item.limits[kind]?.max_auto_cny
    if (limit !== undefined && (typeof limit !== 'number' || !Number.isFinite(limit) || limit < 0)) throw supportError('Limits must be nonnegative finite CNY amounts')
  }
  if (typeof item.text !== 'string' || !item.text.trim() || item.text.length > 128_000) throw supportError('Item text is required (up to 128000 characters)')
  if (item.status === 'published' && !item.approved_by.trim()) throw supportError('Published items require an approver')
  return { ...item, version: String(item.version), title: item.title?.trim() || item.text.match(/^#\s+(.+)$/m)?.[1] || item.id }
}

export function parseSupportItem(source) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(source)
  if (!match) throw supportError('Expected Markdown with YAML front matter')
  const doc = parseDocument(match[1], { uniqueKeys: true })
  if (doc.errors.length) throw supportError('Malformed YAML front matter')
  return validateSupportItem({ ...doc.toJS({ maxAliasCount: 20 }), text: match[2] })
}

export const supportTerms = value => {
  const text = String(value ?? '').trim().slice(0, 4000).toLowerCase()
  const chars = [...text.replace(/\s/g, '')]
  return new Set([...chars.slice(1).map((char, index) => chars[index] + char), ...(text.match(/[a-z0-9]+/g) ?? [])])
}
export const supportOverlap = (a, b) => {
  const union = new Set([...a, ...b]).size
  return union ? [...a].filter(term => b.has(term)).length / union : 0
}
export const supportEffective = (item, now) => item.status === 'published'
  && (date(item.effective_from) === undefined || date(item.effective_from) <= now)
  && (date(item.effective_to) === undefined || now < date(item.effective_to))

export function createSupportKnowledge({ home, workspace, writable = () => {}, now = Date.now, scorer = supportOverlap }) {
  let indexed
  const data = join(home, 'support')
  const config = () => readOptional(join(home, 'triage', 'config.json'), {})
  const root = () => resolve(workspace(), config().knowledge_dir || 'support')
  const historyPath = (kind, id) => join(data, 'history', `${kind}-${id}.jsonl`)
  const check = (kind, id) => { if (!Object.hasOwn(folders, kind) || !safeId(id)) throw supportError('Invalid kind or id') }
  const history = (kind, id) => {
    check(kind, id)
    try { return readFileSync(historyPath(kind, id), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) }
    catch (error) { if (error.code === 'ENOENT') return []; throw error }
  }
  const scan = () => {
    const items = [], errors = []
    plainDir(root())
    for (const [kind, dir] of Object.entries(folders)) {
      const path = join(root(), dir)
      plainDir(path)
      if (!existsSync(path)) continue
      for (const entry of readdirSync(path, { withFileTypes: true })) {
        if (!entry.name.endsWith('.md')) continue
        if (items.length + errors.length >= 1000) throw supportError('Support item limit exceeded')
        try {
          if (!entry.isFile() || entry.isSymbolicLink() || lstatSync(join(path, entry.name)).size > 256_000) throw supportError('Unsafe or oversized source file')
          const item = parseSupportItem(readFileSync(join(path, entry.name), 'utf8'))
          if (item.kind !== kind) throw supportError('Item kind differs from its source directory')
          items.push({ ...item, file: join(path, entry.name) })
        } catch (error) { errors.push({ file: `${dir}/${entry.name}`, error: error.message }) }
      }
    }
    const duplicate = new Set(items.filter(item => items.filter(other => other.id === item.id && other.kind === item.kind).length > 1).map(item => `${item.kind}:${item.id}`))
    for (const id of duplicate) errors.push({ file: id, error: 'Duplicate item identity' })
    return { items: items.filter(item => !duplicate.has(`${item.kind}:${item.id}`)), errors }
  }
  const reindex = () => {
    writable()
    indexed = undefined
    const { items, errors } = scan()
    let sha = null
    try { sha = execFileSync('git', ['-C', root(), 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim() } catch { /* not a git repository */ }
    const candidates = items.map(({ file, ...item }) => {
      if (!['draft', 'review'].includes(item.status)) return item
      const revisions = history(item.kind, item.id)
      const revision = revisions.findLastIndex(record => record.item.version === item.version
        && isDeepStrictEqual(comparable(record.item), comparable(item)))
      if (revision < 0) return item
      return revisions.slice(0, revision).findLast(record => ['published', 'retired'].includes(record.item.status))?.item ?? item
    })
    const published = candidates.filter(item => supportEffective(item, now())).map(item => ({ ...item, sha }))
    const chunks = published.filter(item => item.kind !== 'rule').flatMap(item => {
      const parts = []
      for (let offset = 0; offset < item.text.length; offset += 1050) parts.push({ ...item, text: item.text.slice(offset, offset + 1200) })
      return parts
    })
    const boundaries = candidates.filter(item => item.status === 'published').flatMap(item => [date(item.effective_from), date(item.effective_to)]).filter(value => value > now())
    const index = { indexed_at: now(), next_change: boundaries.length ? Math.min(...boundaries) : null, sha, items: published, chunks, errors }
    plainDir(data)
    mkdirSync(data, { recursive: true })
    atomic(join(data, 'index.json'), JSON.stringify(index))
    indexed = index
    return index
  }
  const get = (kind, id) => {
    check(kind, id)
    const item = scan().items.find(item => item.id === id && item.kind === kind)
    if (!item) throw supportError('Support item not found', 404)
    const { file, ...value } = item
    return { item: value, history: history(kind, id) }
  }
  const save = (kind, id, action, body = {}, actor) => {
    writable()
    check(kind, id)
    if (typeof actor !== 'string' || !actor.trim()) throw supportError('Staff identity is required', 403)
    const found = scan().items.find(item => item.id === id && item.kind === kind)
    if (action === 'create' && found) throw supportError('Support item already exists', 409)
    if (action !== 'create' && !found) throw supportError('Support item not found', 404)
    if (!['create', 'update', 'submit', 'publish', 'retire', 'rollback'].includes(action)) throw supportError('Invalid item action')
    if (body.expected_version !== undefined && String(body.expected_version) !== found?.version) throw supportError('Item version changed; reload before saving', 409)
    const prior = history(kind, id)
    const snapshot = item => { const { file, ...value } = item; return value }
    const records = [...prior]
    if (found && !records.some(record => record.item.version === found.version)) records.push({ at: now(), actor: 'source', item: snapshot(found) })
    let next
    if (action === 'create' || action === 'update') {
      const allowed = new Set(['title', 'text', 'locale', 'effective_from', 'effective_to', 'limits', 'escalate_when', 'from_case', 'expected_version'])
      if (Object.keys(body).some(key => !allowed.has(key))) throw supportError('Unsupported item field')
      next = { effective_from: null, effective_to: null, locale: 'zh-CN', limits: {}, escalate_when: [], ...(found ? snapshot(found) : {}), ...body, id, kind, status: 'draft', approved_by: '' }
    } else if (action === 'rollback') {
      const previous = records.find(record => record.item.version === String(body.version))
      if (!previous) throw supportError('Prior version not found', 404)
      next = { ...previous.item }
    } else {
      if ((action === 'submit' && found.status !== 'draft') || (action === 'publish' && found.status !== 'review')) throw supportError('Invalid lifecycle transition', 409)
      next = { ...snapshot(found), status: { submit: 'review', publish: 'published', retire: 'retired' }[action] }
    }
    let version = Math.max(records.length, ...records.map(record => Number(record.item.version)).filter(Number.isSafeInteger)) + 1
    while (records.some(record => record.item.version === String(version))) version++
    next.version = String(version)
    if (next.status === 'published') next.approved_by = actor
    delete next.expected_version
    next = validateSupportItem(next)
    const dir = join(root(), folders[kind])
    plainDir(dir)
    mkdirSync(dir, { recursive: true })
    const historyDir = join(data, 'history')
    plainDir(data)
    plainDir(historyDir)
    mkdirSync(historyDir, { recursive: true })
    const { text, ...front } = next
    const source = `---\n${stringify(front)}---\n${text}\n`
    if (!found) atomic(join(dir, `${id}.md`), source, true)
    for (const record of records.slice(prior.length)) appendFileSync(historyPath(kind, id), JSON.stringify(record) + '\n', { mode: 0o600 })
    appendFileSync(historyPath(kind, id), JSON.stringify({ at: now(), actor, item: next }) + '\n', { mode: 0o600 })
    if (found) atomic(found.file, source)
    reindex()
    return get(kind, id)
  }
  const current = () => !indexed || (indexed.next_change !== null && now() >= indexed.next_change) ? reindex() : indexed
  const search = (query, limit = 3) => {
    const index = current()
    return index.chunks.map(item => ({ ...item, score: scorer(supportTerms(query), supportTerms(`${item.title}\n${item.text}`)) }))
      .filter(item => item.score > 0).sort((a, b) => b.score - a.score).slice(0, Math.min(3, Math.max(1, Number(limit) || 3)))
  }
  return { root, config, get, save, reindex, search, list: () => scan(), rules: () => current().items.filter(item => item.kind === 'rule') }
}
