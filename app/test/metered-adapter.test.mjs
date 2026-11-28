import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { applyUnifiedDiff, guardVersions } from '../scripts/metered-adapter.mjs'

const manifest = {
  marker: 'dsbot-metered-adapter/v1',
  adapter: { package: '@deepseek-ai/dsh-llm-pi-ai', version: '0.2.2-rc.5' },
  sdk: { package: '@earendil-works/pi-ai', version: '1.6.0' },
  guards: {},
  files: {},
}

function fakeApp({ adapter = '0.2.2-rc.5', sdk = '1.6.0' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'metered-adapter-test-'))
  for (const [path, pkg, version] of [
    ['@deepseek-ai/dsh-llm-pi-ai', '@deepseek-ai/dsh-llm-pi-ai', adapter],
    ['@earendil-works/pi-ai', '@earendil-works/pi-ai', sdk],
  ]) {
    const dir = join(root, 'node_modules', ...path.split('/'))
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package.json'), `${JSON.stringify({ name: pkg, version })}\n`)
  }
  return root
}

test('the guard accepts the exact verified package pair', () => {
  const root = fakeApp()
  try {
    guardVersions(root, manifest)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the guard fails closed on an adapter version the patch was not verified against', () => {
  const root = fakeApp({ adapter: '0.2.2-rc.6' })
  try {
    assert.throws(() => guardVersions(root, manifest), /dsh-llm-pi-ai is 0\.2\.2-rc\.6, the verified patch requires 0\.2\.2-rc\.5/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the guard fails closed on an SDK version the patch was not verified against', () => {
  const root = fakeApp({ sdk: '1.5.0' })
  try {
    assert.throws(() => guardVersions(root, manifest), /pi-ai is 1\.5\.0, the verified patch requires 1\.6\.0/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a patch applies only where the exact context is present', () => {
  const source = 'one\ntwo\nthree\n'
  const patch = [
    '--- a/file.js',
    '+++ b/file.js',
    '@@ -1,3 +1,4 @@',
    ' one',
    '+inserted',
    ' two',
    ' three',
    '',
  ].join('\n')
  assert.equal(applyUnifiedDiff(source, patch, 'file.js'), 'one\ninserted\ntwo\nthree\n')
  assert.throws(() => applyUnifiedDiff('one\nTWO\nthree\n', patch, 'file.js'), /removal mismatch|context mismatch/)
})
