// Auto-update preference persistence under userData.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { migrateAutoUpdateOff, readAutoUpdate, UPDATE_PREFS_VERSION, writeAutoUpdate } from '../src/update-prefs.mjs'

describe('update-prefs', () => {
  test('defaults to false when missing or unreadable, and persists false/true atomically', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'ds-bot-update-prefs-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const file = join(dir, 'nested', 'update-prefs.json')

    assert.equal(readAutoUpdate(file), false)

    writeAutoUpdate(file, false)
    assert.equal(readAutoUpdate(file), false)
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { autoUpdate: false, prefsVersion: UPDATE_PREFS_VERSION })

    writeAutoUpdate(file, true)
    assert.equal(readAutoUpdate(file), true)
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { autoUpdate: true, prefsVersion: UPDATE_PREFS_VERSION })

    writeFileSync(file, '{not json')
    assert.equal(readAutoUpdate(file), false)
  })

  test('one migration turns an earlier ON preference off and marks the file', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'ds-bot-update-migrate-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const file = join(dir, 'update-prefs.json')
    writeFileSync(file, JSON.stringify({ autoUpdate: true }))

    assert.equal(migrateAutoUpdateOff(file), true)
    assert.equal(readAutoUpdate(file), false)
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { autoUpdate: false, prefsVersion: UPDATE_PREFS_VERSION })

    // The marker makes it one-time: a later manual switch-on is not overridden again.
    writeAutoUpdate(file, true)
    assert.equal(migrateAutoUpdateOff(file), false)
    assert.equal(readAutoUpdate(file), true)
  })

  test('a fresh profile gets the OFF default written before any read', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'ds-bot-update-fresh-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const file = join(dir, 'update-prefs.json')

    assert.equal(migrateAutoUpdateOff(file), true)
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { autoUpdate: false, prefsVersion: UPDATE_PREFS_VERSION })
    assert.equal(migrateAutoUpdateOff(file), false)
    assert.equal(readAutoUpdate(file), false)
  })
})
