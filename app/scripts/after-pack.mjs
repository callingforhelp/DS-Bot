// electron-builder's afterPack hook. The packaged app archive is read back before the build can be
// called done: the bundled pi-ai adapter inside it must carry the patched runtime bytes recorded in
// build/metered-adapter/manifest.json. A pack that produced anything else (an unpatched dependency,
// a different duplicate copy, a platform layout the check cannot read) fails here, and a receipt is
// written beside the app so the exact artifact hash used for the release checks is on record.
import { Arch } from 'electron-builder'
import { verifyPackagedAdapter } from './metered-adapter.mjs'

/**
 * @param {*} context - electron-builder's afterPack context.
 * @param {typeof verifyPackagedAdapter} [verify] - Test seam.
 * @returns {Promise<void>} resolves when the packaged adapter is the patched one
 */
export async function afterPack(context, verify = verifyPackagedAdapter) {
  const appDir = context.packager?.appDir ?? context.packager?.projectDir
  if (typeof appDir !== 'string' || typeof context.appOutDir !== 'string')
    throw new Error('The packaged app directory is unknown, so the bundled adapter cannot be verified.')
  verify({
    appDir,
    appOutDir: context.appOutDir,
    platform: context.electronPlatformName,
    arch: Arch[context.arch],
  })
}
