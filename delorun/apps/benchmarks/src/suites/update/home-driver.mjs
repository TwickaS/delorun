/**
 * The home process of the update suite: `delorun start --foreground`'s own function, run by the installed runtime's
 * own Node from the runtime's own modules, with its update support built from the options `storeUpdateSupport` builds
 * it from (`storeUpdateSupportOptions`): the store, the launcher's anchored roots, the release-log start check, the
 * carry of plugin packs, the channel the installing launcher recorded in `trust/channel.json` (the run's loopback
 * channel), the CLI's report sources, profile history and data copies. Every option and every member of the support
 * passes through as the CLI builds it, so one the CLI adds later reaches the update without a change here.
 *
 * The driver only observes: it wraps the support's store, channel, report sources, profile history and copies to append
 * one timing record per call boundary to a JSON-lines file, and changes no argument or result. The successor an update
 * starts is the target runtime's own `delorun start`, not this driver.
 *
 * Argument: `<timings file>`. The file sits in a directory whose `node_modules` links to the runtime's
 * `app/node_modules`, so every import resolves to the runtime's files; `DELORUN_LAUNCHER_ROOTS` names the launcher's
 * roots, as the launcher sets it for the runtime it starts. Imported rather than run, the module only exports
 * {@link timedUpdates}, which its spec checks with stand-ins for the CLI. It needs a Node with `import.meta.main` (the
 * runtime's pinned Node 24 has it).
 */
import { appendFileSync } from 'node:fs'

/**
 * Time each call of the named async methods of an object, keeping its prototype and every other member.
 * @param {(event: string) => void} mark - appends one timing record.
 * @param {object} target - the object.
 * @param {string} prefix - the records' prefix, such as `store`.
 * @param {readonly string[]} names - the methods to time.
 * @returns {object} the timed object.
 */
function timed(mark, target, prefix, names) {
  return new Proxy(target, {
    get(object, key, receiver) {
      const value = Reflect.get(object, key, receiver)
      if (typeof value !== 'function') return value
      // Every method runs on the object itself, so private fields work as they do without the wrapper.
      if (typeof key !== 'string' || !names.includes(key)) return value.bind(object)
      return async (...args) => {
        mark(`${prefix}.${key}:start`)
        try {
          return await value.apply(object, args)
        } finally {
          mark(`${prefix}.${key}:end`)
        }
      }
    },
  })
}

/**
 * The `updates` dependency of `startForeground`: `storeUpdateSupport`'s support, built from the same options, with the
 * channel, the report's sources, the store, profile history and copies timed. Each install step the channel reports is
 * marked by its `step` and passed on unchanged.
 * @param {(event: string) => void} mark - appends one timing record.
 * @param {{ storeUpdateSupportOptions: (...args: unknown[]) => Record<string, any>, homeUpdateSupport: (options: Record<string, any>) => Record<string, any> }} cli - the runtime's own builders, from `@delorun/cli/src/update/store-support.js` and `support.js`.
 * @returns {(...args: unknown[]) => Record<string, any>} the support for a home, a profile, the running version, a logger, the environment and the version admission.
 */
export function timedUpdates(mark, cli) {
  return (...args) => {
    const options = cli.storeUpdateSupportOptions(...args)
    const openChannel = async (report) => {
      mark('channel.open:start')
      const channel = await options.openChannel((event) => {
        mark(`install.${event.step}`)
        report(event)
      })
      mark('channel.open:end')
      return timed(mark, channel, 'channel', ['resolve', 'fill', 'recordInstalled'])
    }
    const sources = Object.fromEntries(Object.entries(options.sources).map(([name, read]) => [name, name === 'now' ? read : async (...sourceArgs) => {
      mark(`report.${name}:start`)
      try {
        return await read(...sourceArgs)
      } finally {
        mark(`report.${name}:end`)
      }
    }]))
    const support = cli.homeUpdateSupport({ ...options, openChannel, sources })
    return {
      ...support,
      store: timed(mark, support.store, 'store', ['prepare', 'switchTo', 'restore', 'reportRollback']),
      snapshots: timed(mark, support.snapshots, 'snapshots', ['save']),
      copies: timed(mark, support.copies, 'copies', ['plan', 'save', 'rollback', 'discard', 'commit']),
    }
  }
}

// Run as the home process only when Node started this module (`import.meta.main`, which no path comparison can get
// wrong); its spec imports it.
if (import.meta.main) {
  const [timings] = process.argv.slice(2)
  if (timings === undefined) throw new Error('usage: home-driver.mjs <timings file>')
  const mark = (event, data = {}) => appendFileSync(timings, `${JSON.stringify({ event, at: Date.now(), ...data })}\n`)

  const { applyDelorunVersionEnvironment } = await import('@delorun/cli/src/version.js')
  const { prepareHome } = await import('@delorun/cli/src/command.js')
  const { startForeground, upstreamDependencies } = await import('@delorun/cli/src/start.js')
  const { homeUpdateSupport } = await import('@delorun/cli/src/update/support.js')
  const { storeUpdateSupportOptions } = await import('@delorun/cli/src/update/store-support.js')

  const context = { env: { ...process.env }, stdout: text => void process.stdout.write(text), stderr: text => void process.stderr.write(text) }
  applyDelorunVersionEnvironment()
  const { home, profile } = await prepareHome(context, undefined)
  const cli = upstreamDependencies()

  mark('driver.start')
  await startForeground({ home: home.path, profile, open: false, output: context, env: context.env }, { ...cli, updates: timedUpdates(mark, { storeUpdateSupportOptions, homeUpdateSupport }) })
  mark('driver.ready')
}
