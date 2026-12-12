import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { openWatch } from './watch.mjs'

const repo = 'foostan/crkbd'
const root = `https://github.com/${repo}/releases/tag/`
function directory(t) {
  const path = mkdtempSync(join(tmpdir(), 'hardware-watch-'))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  return path
}

test('deduplicates across restarts, processes, feeds and API without fetching assets', async t => {
  const dir = directory(t)
  const urls = []
  const read = async url => {
    urls.push(url)
    if (url.endsWith('.atom')) return `<feed><entry><link href="${root}v1"/></entry></feed>`
    if (url.includes('/git/trees/')) return JSON.stringify({ tree: ['LICENSE.md', 'PCB/main.kicad_pcb', 'BOM list.csv'].map(path => ({ type: 'blob', path })) })
    return JSON.stringify([{ tag_name: 'v1', assets: [{ url: 'https://example.org/file' }] }, { tag_name: 'v2', draft: true }])
  }
  const first = openWatch(dir, read)
  assert.deepEqual((await first.call('list_sources')).watching, [])
  for (const source of [repo, repo, `${repo}:feed`]) await first.call('add_source', { source })
  first.close()
  const a = openWatch(dir, read)
  const b = openWatch(dir, read)
  t.after(() => { a.close(); b.close() })
  assert.equal((await a.call('list_sources')).watching.length, 2)
  const results = await Promise.all([a.call('check_releases'), b.call('check_releases')])
  const items = results.flatMap(r => r.releases)
  assert.equal(items.length, 1)
  assert.equal(items[0].url, `${root}v1`)
  assert.match(items[0].evidence.bom, /BOM%20list.csv$/)
  assert.match(items[0].evidence.license, /LICENSE.md$/)
  assert.match(items[0].evidence.design, /main.kicad_pcb$/)
  assert.deepEqual((await b.call('list_seen')).seen, items)
  assert.deepEqual((await a.call('check_releases')).releases, [])
  assert.ok(urls.every(url => url.includes('/releases?') || url.includes('/git/trees/') || url.endsWith('/releases.atom')))
})

test('accepts only reviewed sources and matching RSS links, isolates failed checks', async t => {
  let feed = `<rss><item><link>${root}v2</link></item><item><link>http://localhost</link></item><item><link>${root}../</link></item><item><title>surveillance</title><link>${root}v3</link></item></rss>`
  const watch = openWatch(directory(t), async url => {
    if (url.endsWith('.atom')) return feed
    throw new Error('do not disclose this detail')
  })
  t.after(() => watch.close())
  for (const args of [{ source: 'http://localhost' }, { source: 'other/repo' }, { source: repo, url: 'https://example.org' }, null]) {
    await assert.rejects(watch.call('add_source', args))
  }
  await watch.call('add_source', { source: repo })
  await watch.call('add_source', { source: `${repo}:feed` })
  const result = await watch.call('check_releases')
  assert.deepEqual(result.failed, [repo])
  assert.deepEqual(result.releases.map(r => r.tag), ['v2'])
  assert.equal(result.releases[0].evidence.status, 'unavailable')
  assert.equal(result.releases[0].evidence.license, null)
  feed = '<!DOCTYPE rss><rss/>'
  assert.deepEqual((await watch.call('check_releases')).failed, [repo, `${repo}:feed`])
})

test('stdio discovery, notifications, malformed input and offline calls', t => {
  const input = ['{', ...['initialize', 'notifications/initialized', 'tools/list', 'tools/call', 'tools/call'].map((method, id) => JSON.stringify({
    jsonrpc: '2.0', id: id === 1 ? undefined : id, method, params: { name: id === 3 ? 'add_source' : 'list_sources', arguments: {} },
  }))].join('\n') + '\n'
  const child = spawnSync(process.execPath, ['server.mjs'], { cwd: import.meta.dirname, encoding: 'utf8', input, env: { HARDWARE_WATCH_DIR: directory(t) } })
  assert.equal(child.status, 0, child.stderr)
  const replies = child.stdout.trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(replies.map(r => r.id), [null, 0, 2, 3, 4])
  assert.equal(replies[0].error.code, -32700)
  assert.equal(replies[1].result.serverInfo.name, 'hardware-watch')
  assert.equal(replies[2].result.tools.length, 4)
  assert.equal(replies[3].result.isError, true)
  assert.deepEqual(JSON.parse(replies[4].result.content[0].text).watching, [])
})
