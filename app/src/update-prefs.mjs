// Persists the desktop app's auto-update preference under userData so the main process knows
// whether to check and download updates before the DSH Host starts.
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

// This custom 0.4.1 Mac build ships with automatic updates OFF. A fresh or unreadable
// preference file reads as OFF, so no launch can reach the release feed before the user has
// seen Settings > About DS Bot > Automatic updates. The switch can still turn it on.
export function readAutoUpdate(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return parsed?.autoUpdate === true
  } catch {
    return false
  }
}

// The preference schema of this build. Earlier builds wrote {autoUpdate} only; this build adds
// the marker so that the one-time change below runs once and a manual switch-on sticks.
export const UPDATE_PREFS_VERSION = 2

/**
 * Turn automatic updates OFF once for a profile written by an earlier build, before any check.
 * `writeAutoUpdate` records the schema version, so a later manual switch-on is not overridden
 * again. Returns whether this call changed the stored preference.
 */
export function migrateAutoUpdateOff(file) {
  let parsed = null
  try { parsed = JSON.parse(readFileSync(file, 'utf8')) } catch { parsed = null }
  if (parsed !== null && typeof parsed === 'object' && parsed.prefsVersion === UPDATE_PREFS_VERSION) return false
  writeAutoUpdate(file, false)
  return true
}

/** Atomically persist the auto-update preference next to locations.json. */
export function writeAutoUpdate(file, enabled) {
  mkdirSync(dirname(file), { recursive: true })
  const temporary = `${file}.tmp`
  try {
    writeFileSync(temporary, `${JSON.stringify({ autoUpdate: enabled === true, prefsVersion: UPDATE_PREFS_VERSION }, null, 2)}\n`)
    renameSync(temporary, file)
  } catch (error) {
    try { unlinkSync(temporary) } catch { /* ignore cleanup failure */ }
    throw error
  }
}
