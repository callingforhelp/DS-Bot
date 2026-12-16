// The metered adapter exception is part of the pinned DSH test input too: without
// its cache-key hook the metered fork tests exercise a different adapter than the app.
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { applyMeteredAdapter } from '../../app/scripts/metered-adapter.mjs'

const harness = join(dirname(fileURLToPath(import.meta.url)), '..', 'dev', 'harness')
try {
  applyMeteredAdapter({ appDir: harness, marker: false })
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
