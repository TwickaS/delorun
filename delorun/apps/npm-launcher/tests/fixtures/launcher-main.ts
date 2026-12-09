/**
 * Runs the launcher's `main` for a spec that needs it in a process of its own, such as one inside a namespace, against
 * a home a fixture release was installed into: the clock reads the fixture's time, as the integration spec's fake
 * timers do, and the roots are the ones the fixture's package directory holds. The release log and the channel are
 * unreachable, so nothing leaves the machine. The installed release starts for real: the fixture's `node` is a stub that
 * exits 0.
 *
 * Usage: `tsx launcher-main.ts <home> <package-directory> [arguments...]`; it exits with `main`'s status.
 *
 * @module @delorun/npm-launcher/tests/fixtures/launcher-main
 */
import { NOW } from '../../../install/tests/support.ts'
import { main } from '../../src/bin.ts'

const RealDate = Date
/** `Date` fixed at the fixture's time, which its signed metadata was issued against. */
class FixtureDate extends RealDate {
  constructor(...args: ConstructorParameters<DateConstructor> | []) {
    if (args.length === 0) super(NOW * 1000)
    else super(...args as ConstructorParameters<DateConstructor>)
  }

  static override now(): number {
    return NOW * 1000
  }
}
globalThis.Date = FixtureDate as DateConstructor

const [home, packageDirectory, ...args] = process.argv.slice(2)
if (home === undefined || packageDirectory === undefined) {
  process.stderr.write('usage: launcher-main.ts <home> <package-directory> [arguments...]\n')
  process.exit(2)
}
const unreachable = 'http://127.0.0.1:1'
process.exit(await main(args, {
  env: { DELORUN_HOME: home },
  output: { stdout: text => void process.stdout.write(text), stderr: text => void process.stderr.write(text) },
  packageDirectory,
  constants: { channelOrigin: unreachable, logOrigin: unreachable },
}))
