/**
 * A stand-in home process for the launcher's specs: it takes a profile's home lock as a home process does, prints
 * `held`, and on `SIGTERM` releases the lock and exits 0, as a home process's orderly shutdown ends. It runs no Host and
 * opens no socket. Its arguments begin as a home process's do, `start --foreground --profile <name>`, so a spec that
 * starts it from an entry file inside the home's runtimes reads as that home's home process.
 *
 * Usage: `tsx stand-in-home.ts start --foreground --profile <name> <run-directory> <runtime-version>`.
 *
 * @module @delorun/npm-launcher/tests/fixtures/stand-in-home
 */
import { acquireHomeLock, newStartId } from '@delorun/home'
import { parseRuntimeVersion } from '@delorun/runtime-store'

const [directory, version] = process.argv.slice(-2)
const runtime = version === undefined ? undefined : parseRuntimeVersion(version)
if (process.argv.length < 4 || directory === undefined || runtime === undefined) {
  process.stderr.write('usage: stand-in-home.ts start --foreground --profile <name> <run-directory> <runtime-version>\n')
  process.exit(2)
}
const lock = await acquireHomeLock({ runDirectory: directory, runtime, probe: () => Promise.resolve('silent'), startId: newStartId() })
process.on('SIGTERM', () => {
  lock.release()
  process.exit(0)
})
process.stdout.write('held\n')
// Stay alive until a signal ends the process.
setInterval(() => undefined, 1_000_000)
