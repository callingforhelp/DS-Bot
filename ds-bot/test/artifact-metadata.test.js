import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import * as artifacts from '../src/host/artifacts.js'
import * as memoryIndex from '../src/host/memory-index.js'

function runtime(t) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-artifact-meta-'))
  const cleanup = []
  const inputs = []
  const rt = {
    home, state: { artifacts: {} },
    memoryExportEntries: async () => [],
    redactSecrets: text => text.replaceAll('demo-synthetic-credential', '[REDACTED]'),
    embedText: async (text, { role }) => {
      if (role !== 'document') return null
      inputs.push(text)
      return { model: 'mock', dim: 2, vec: [1, 0], norm: 1 }
    },
    ctx: { effect: fn => cleanup.push(fn()) },
  }
  memoryIndex.install(rt)
  artifacts.install(rt)
  t.after(async () => {
    for (const dispose of cleanup) await dispose()
    rmSync(home, { recursive: true, force: true })
  })
  return { rt, home, inputs }
}

const nested = '<private>outer<PRIVATE>inner</private> confidential-tail</PRIVATE>'

test('artifact metadata is sanitized before deriving slugs, persisting, and embedding', async t => {
  const { rt, home, inputs } = runtime(t)
  const saved = await rt.saveArtifact({
    title: `Public ${nested} plan`, content: `published ${nested} text`, kind: 'spec',
    tags: ['normal', `pre<private>${'x'.repeat(80)}</private>post`, '<private hidden', 'demo-synthetic-credential'],
    repo: 'owner/<private>private-repo</private>project',
  })
  assert.equal(saved.slug, 'public-plan')
  assert.equal(saved.title, 'Public  plan')
  assert.equal(saved.repo, 'owner/project')
  assert.deepEqual(saved.tags, ['normal', 'prepost', '[REDACTED]'])
  assert.equal(rt.getArtifact(saved.slug).content, 'published  text')
  assert.deepEqual(rt.memoryIndexGet('artifact:public-plan').meta.tags, saved.tags)
  assert.equal(readFileSync(join(home, 'artifacts', 'public-plan.md'), 'utf8'), '# Public  plan\n\npublished  text\n')
  await rt.memoryIndexFlushEmbeddings()
  assert.deepEqual(inputs, ['Public  plan\nspec\npublished  text'])
  await assert.rejects(rt.saveArtifact({ slug: 'demo-synthetic-credential', content: 'Body' }), error => /slug/.test(error.message) && !error.message.includes('demo-synthetic-credential'))
  await assert.rejects(rt.saveArtifact({ title: '<private>hidden</private>', content: 'Body' }), /slug/)
  await rt.saveArtifact({ slug: 'public-plan', content: 'update <private data=sample>hidden</private> tail' })
  assert.deepEqual(rt.getArtifact(saved.slug).tags, saved.tags)
  assert.equal(rt.getArtifact(saved.slug).content, 'update')
})

test('artifact text handles malformed and unmatched private delimiters conservatively', async t => {
  const { rt } = runtime(t)
  for (const [input, expected] of [
    ['public <private>outer <private>inner</private> outer-tail', 'public'],
    ['public <private', 'public'],
    ['public <private=malformed while still private', 'public'],
    ['public < private > hidden </ private > suffix', 'public'],
    ['hidden</private> public', ''],
    ['x <private>1</private> y <private>2</private> z', 'x  y  z'],
    ['public <private-note>ordinary markup</private-note>', 'public <private-note>ordinary markup</private-note>'],
  ]) {
    if (expected === '') await assert.rejects(rt.saveArtifact({ slug: 'delimiter', content: input }), /no content/)
    else {
      await rt.saveArtifact({ slug: 'delimiter', content: input })
      assert.equal(rt.getArtifact('delimiter').content, expected)
    }
  }
})

test('artifact reindex sanitizes legacy projections and evicts invalid rows and vectors without changing originals', async t => {
  const { rt, home, inputs } = runtime(t)
  const record = {
    slug: 'legacy', createdBy: 'user', scope: 'team', title: `Public ${nested} title`, kind: 'note',
    content: `public ${nested} body`, tags: ['normal', `a${nested}b`], repo: 'org/<private>hidden</private>repo',
    version: 2, provenance: { note: `before ${nested} after`, '<private>private-key</private>': 'drop-me', items: ['plain', 'demo-synthetic-credential'] },
  }
  Object.assign(rt.state.artifacts, {
    legacy: record,
    'unsafe-owner': { ...record, slug: 'unsafe-owner', createdBy: `public${nested}` },
    'unsafe-scope': { ...record, slug: 'unsafe-scope', scope: 'group:unknown' },
    'demo-synthetic-credential': { ...record, slug: 'demo-synthetic-credential' },
    'mismatched-key': { ...record, slug: 'other-slug' },
  })
  const originals = structuredClone(rt.state.artifacts)
  const file = join(home, 'artifacts', 'legacy.md')
  mkdirSync(join(home, 'artifacts'))
  writeFileSync(file, record.content)
  const ids = ['legacy', 'unsafe-owner', 'unsafe-scope', 'demo-synthetic-credential', 'other-slug']
  const seed = slug => rt.memoryIndexUpsert({ id: `artifact:${slug}`, kind: 'artifact', title: record.title, body: record.content })
  for (const id of ids) seed(id)
  await rt.memoryIndexFlushEmbeddings()
  const db = new DatabaseSync(join(home, 'memory-index.sqlite'))
  t.after(() => db.close())
  assert.equal(db.prepare('SELECT count(*) AS n FROM doc_vectors').get().n, ids.length)
  inputs.length = 0
  seed('unsafe-owner')
  assert.equal(await rt.memoryIndexSyncMarkdown(), 1)
  await rt.memoryIndexFlushEmbeddings()
  assert.deepEqual(rt.state.artifacts, originals)
  assert.equal(readFileSync(file, 'utf8'), record.content)
  const doc = rt.memoryIndexGet('artifact:legacy')
  assert.equal(doc.title, 'Public  title')
  assert.equal(doc.body, 'public  body')
  assert.equal(doc.repoKey, 'org/repo')
  assert.deepEqual(doc.meta.tags, ['normal', 'ab'])
  assert.deepEqual(doc.meta.provenance, { note: 'before  after', items: ['plain', '[REDACTED]'] })
  assert.deepEqual(inputs, ['Public  title\nnote\npublic  body'])
  for (const id of ids.slice(1)) assert.equal(rt.memoryIndexGet(`artifact:${id}`), null)
  for (const [table, key] of [['docs', 'id'], ['docs_fts', 'id'], ['doc_vectors', 'doc_id']]) {
    assert.deepEqual(db.prepare(`SELECT ${key} AS id FROM ${table}`).all().map(row => row.id), ['artifact:legacy'])
  }
  assert.equal((await rt.hybridSearch('confidential-tail')).hits.length, 0)
  assert.equal((await rt.hybridSearch('public')).hits.length, 1)
})

test('first lookup after loading existing state refreshes stale artifact search rows', async t => {
  const { rt } = runtime(t)
  rt.memoryIndexUpsert({ id: 'artifact:legacy', kind: 'artifact', body: `public ${nested} text`, skipEmbed: true })
  rt.state.artifacts = { legacy: { slug: 'legacy', createdBy: 'user', scope: 'team', content: `public ${nested} text` } }
  rt.hasLoaded = () => true
  assert.equal((await rt.hybridSearch('confidential-tail')).hits.length, 0)
  assert.equal(rt.memoryIndexGet('artifact:legacy').body, 'public  text')
})
