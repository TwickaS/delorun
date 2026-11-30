/**
 * A fresh first start of a profile whose process ends while its Host loads, as one does when a linked plugin calls
 * `process.exit` as it is imported (the stage 1 `breakages` fault `plugin-exit-linked`, #276): it records that its Host
 * loads, as the start does just before the Host boots, and then ends with the code given, running none of the start's
 * failure paths. `ends-while-loading.ts <home> <profile> <code>`.
 */
import { startRetry } from '../../src/changes/retry.ts'

const [home, profile, code] = process.argv.slice(2)
if (home === undefined || profile === undefined || code === undefined) throw new Error('usage: ends-while-loading.ts <home> <profile> <code>')
const retry = startRetry({
  home,
  profile,
  env: {},
  successor: false,
  output: { stdout: text => void process.stdout.write(text), stderr: text => void process.stderr.write(text) },
  logger: { error: () => {}, warn: message => void process.stderr.write(`${message}\n`), info: () => {}, debug: () => {} },
  onExit: (listener) => { process.on('exit', listener) },
})
await retry.beforeBoot()
// The plugin's module, imported by the Host as it loads.
process.exit(Number(code))
