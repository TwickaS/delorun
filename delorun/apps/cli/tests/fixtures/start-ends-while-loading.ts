/**
 * A real foreground start of a set-up CLI profile, in its own process, whose process ends while its Host loads (the
 * stage 1 `breakages` fault `plugin-exit-linked`, #276). `start-ends-while-loading.ts <home> <profile> <mode>`:
 * - `exit:<code>`: the profile runner ends the process with that code, as a linked plugin that calls
 *   `process.exit(<code>)` when it is imported does.
 * - `stop`: Delorun ends the process itself while its Host loads, through the home process's answer to an interrupt.
 * - `throw:store` or `throw:disk`: with the CLI's last-resort handler installed, as `bin.ts` installs it, an uncaught
 *   failure ends the process while its Host loads: the runtime store's refusal, or an error that names a full disk on
 *   a disk that is not full.
 *
 * Inside the profile runner, before the process ends, it prints the record that its Host loads as one line,
 * `record <json>`, or `record null` when there is none.
 *
 * @module @delorun/cli/tests/fixtures/start-ends-while-loading
 */
import { writeSync } from 'node:fs'
import { join } from 'node:path'
import { createLaunchEnvironmentSnapshot } from '@deepseek-ai/dsh-launch-environment'
import { RuntimeStoreError } from '@delorun/runtime-store'
import { readBootMarker } from '../../src/changes/boot-marker.ts'
import { NO_APPROVED_CONTENT } from '../../src/compose.ts'
import { requestStudioLink } from '../../src/open/studio.ts'
import { installCliLastResort } from '../../src/last-resort.ts'
import { NO_RELEASE_PACKS } from '../../src/release-packs.ts'
import { realPreStartSteps, startForeground, upstreamDependencies, type StartDependencies } from '../../src/start.ts'
import { runtimeOfFile } from '../../src/update/runtime.ts'

const [home, profile, mode] = process.argv.slice(2)
if (home === undefined || profile === undefined || mode === undefined || !(mode === 'stop' || /^(?:exit:\d+|throw:(?:store|disk))$/u.test(mode))) {
  throw new Error('usage: start-ends-while-loading.ts <home> <profile> <exit:<code>|stop|throw:store|throw:disk>')
}
if (mode.startsWith('throw:')) installCliLastResort(['start', '--foreground', '--profile', profile])

// The real start, its exit listeners, its signal listener and its exit; only what reaches outside the home is replaced.
const dependencies: StartDependencies = {
  ...upstreamDependencies(),
  approvedPluginContent: NO_APPROVED_CONTENT,
  releasePacks: NO_RELEASE_PACKS,
  preStartSteps: realPreStartSteps(() => Promise.resolve(false), () => Promise.resolve(false)),
  fatalRelease: () => () => undefined,
  loadEnvironment: () => createLaunchEnvironmentSnapshot([{ source: 'process', values: {} }]),
  probe: () => () => Promise.resolve('answered'),
  captureOutput: () => () => undefined,
  runtime: root => runtimeOfFile(root, join(root, 'not-a-runtime')),
  handover: () => Promise.resolve(undefined),
  handOff: () => Promise.resolve(undefined),
  opener: { canOpen: () => false, link: requestStudioLink, open: () => Promise.reject(new Error('no browser here')) },
  async runProfile() {
    writeSync(1, `record ${JSON.stringify((await readBootMarker(home, profile)) ?? null)}\n`)
    if (mode === 'stop') {
      // The home process answers the first interrupt with its stop, and a second, if the stop still runs, at once; both
      // end the process through its own exit.
      process.kill(process.pid, 'SIGINT')
      setTimeout(() => { process.kill(process.pid, 'SIGINT') }, 200)
      return new Promise<never>(() => {})
    }
    if (mode.startsWith('throw:')) {
      // A failure no code awaits, as a plugin's own timer throws it while the Host loads.
      const failure = mode === 'throw:store'
        ? new RuntimeStoreError('RUNTIME_CHANGED', join(home, 'runtimes'), 'app/x.js differs from the signed list', [])
        : Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' })
      setImmediate(() => { throw failure })
      return new Promise<never>(() => {})
    }
    // The plugin's module, imported by the Host as it loads.
    process.exit(Number(mode.slice('exit:'.length)))
  },
}

await startForeground({
  home,
  profile,
  open: false,
  output: { stdout: text => void process.stdout.write(text), stderr: text => void process.stderr.write(text) },
  env: { ...process.env },
}, dependencies)
