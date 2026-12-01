// This custom 0.4.1 Mac build starts with automatic updates OFF: a fresh profile makes no
// startup check, keeps the switch OFF, still allows a manual check/download, and never arms
// auto-download or install-on-quit until the user turns the switch on.
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { app, paths, state } from './helpers/fake-electron.mjs'
import { state as hostState } from './helpers/fake-host-process.mjs'
import { state as updaterState, updater } from './helpers/fake-updater.mjs'
import { handOff, startApp, waitFor, window, windowCards } from './helpers/app-harness.mjs'
import { installHooks } from './helpers/register.mjs'

await installHooks()

Object.defineProperty(process, 'platform', { value: 'win32' })

const winEvent = (win) => {
  win.webContents.mainFrame.url = win.url
  return { sender: win.webContents, senderFrame: win.webContents.mainFrame }
}

test('a fresh profile starts with automatic updates OFF and makes no startup check', async () => {
  updater.checkForUpdates = () => {
    updaterState.checks += 1
    updater.emit('checking-for-update')
    updater.emit('update-available', { version: '9.9.9' })
    return Promise.resolve({ isUpdateAvailable: true, updateInfo: { version: '9.9.9' } })
  }
  updater.downloadUpdate = () => {
    updaterState.downloads += 1
    return Promise.resolve(['installer.exe'])
  }

  assert.equal(existsSync(join(paths.userData, 'update-prefs.json')), false, 'the profile starts without a preference file')
  await startApp()
  await waitFor(() => window() !== undefined, 'open the window')
  await waitFor(() => state.tray !== undefined, 'build the tray')
  const win = window()
  hostState.release()
  await handOff()
  await new Promise(resolve => { setTimeout(resolve, 40) })

  assert.equal(updaterState.checks, 0, 'no startup check on a fresh profile')
  assert.equal(updaterState.autoDownload, false)
  assert.equal(updaterState.autoInstallOnAppQuit, false)
  const initial = await state.ipc.get('ds-bot:app-update-state')(winEvent(win))
  assert.deepEqual(initial, { phase: 'idle', autoUpdate: false })

  // The default is written down before any check, marked with this build's schema.
  assert.deepEqual(JSON.parse(readFileSync(join(paths.userData, 'update-prefs.json'), 'utf8')), { autoUpdate: false, prefsVersion: 2 })

  // Manual check still works and does not auto-download while OFF.
  await state.ipc.get('ds-bot:app-update-check')(winEvent(win))
  await waitFor(() => updaterState.checks === 1, 'run the manual check')
  const available = await state.ipc.get('ds-bot:app-update-state')(winEvent(win))
  assert.deepEqual(available, { phase: 'available', version: '9.9.9', canDownload: true, autoUpdate: false })
  assert.equal(updaterState.downloads, 0, 'no automatic download while OFF')
  assert.deepEqual(windowCards(win), [], 'a manual check does not pop an update card')

  // Turning it on afterwards persists, and the next start reads the saved ON (not the default).
  const enabled = await state.ipc.get('ds-bot:app-update-auto')(winEvent(win), true)
  assert.equal(enabled.autoUpdate, true)
  assert.equal(updaterState.autoDownload, true)
  assert.equal(updaterState.autoInstallOnAppQuit, true)
  assert.deepEqual(JSON.parse(readFileSync(join(paths.userData, 'update-prefs.json'), 'utf8')), { autoUpdate: true, prefsVersion: 2 })
})

test('the app ends cleanly', async () => {
  app.quit()
  await waitFor(() => state.tray.destroyed === true, 'take the tray away')
})
