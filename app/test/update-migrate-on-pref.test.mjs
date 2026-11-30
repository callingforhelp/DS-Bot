// A profile written by an earlier build may say autoUpdate: true. This build turns that OFF
// once, before the first check, and a later manual switch-on sticks.
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { app, paths, state } from './helpers/fake-electron.mjs'
import { state as hostState } from './helpers/fake-host-process.mjs'
import { state as updaterState, updater } from './helpers/fake-updater.mjs'
import { handOff, startApp, waitFor, window } from './helpers/app-harness.mjs'
import { installHooks } from './helpers/register.mjs'

await installHooks()

Object.defineProperty(process, 'platform', { value: 'win32' })

const winEvent = (win) => {
  win.webContents.mainFrame.url = win.url
  return { sender: win.webContents, senderFrame: win.webContents.mainFrame }
}

test('an existing ON preference is turned OFF once before the first check', async () => {
  updater.checkForUpdates = () => {
    updaterState.checks += 1
    updater.emit('checking-for-update')
    updater.emit('update-available', { version: '9.9.9' })
    return Promise.resolve({ isUpdateAvailable: true, updateInfo: { version: '9.9.9' } })
  }

  // The shape an earlier build wrote: no schema marker.
  mkdirSync(paths.userData, { recursive: true })
  writeFileSync(join(paths.userData, 'update-prefs.json'), JSON.stringify({ autoUpdate: true }))

  await startApp()
  await waitFor(() => window() !== undefined, 'open the window')
  await waitFor(() => state.tray !== undefined, 'build the tray')
  const win = window()
  hostState.release()
  await handOff()
  await new Promise(resolve => { setTimeout(resolve, 40) })

  assert.equal(updaterState.checks, 0, 'the upgrade makes no startup check')
  assert.equal(updaterState.autoDownload, false)
  assert.equal(updaterState.autoInstallOnAppQuit, false)
  assert.deepEqual(await state.ipc.get('ds-bot:app-update-state')(winEvent(win)), { phase: 'idle', autoUpdate: false })
  assert.deepEqual(JSON.parse(readFileSync(join(paths.userData, 'update-prefs.json'), 'utf8')), { autoUpdate: false, prefsVersion: 2 })

  // One-time: turning it back on is remembered as ON with the marker, so it is not forced off again.
  const enabled = await state.ipc.get('ds-bot:app-update-auto')(winEvent(win), true)
  assert.equal(enabled.autoUpdate, true)
  assert.deepEqual(JSON.parse(readFileSync(join(paths.userData, 'update-prefs.json'), 'utf8')), { autoUpdate: true, prefsVersion: 2 })
})

test('the app ends cleanly', async () => {
  app.quit()
  await waitFor(() => state.tray.destroyed === true, 'take the tray away')
})
