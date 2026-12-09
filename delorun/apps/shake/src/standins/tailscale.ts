/**
 * A stand-in `tailscale` executable for a scenario's root: a machine signed in to a tailnet as one `ts.net` name with
 * HTTPS certificates on, which keeps its serve configuration in a file beside it as `tailscaled` keeps it. It answers
 * exactly the invocations `@delorun/reach` makes, the CLI's `delorun reach` and the Host's reach service alike, so both
 * run their own code unchanged:
 *
 * - `version`;
 * - `status --json`: `BackendState: Running`, `Self.DNSName` and `CertDomains`;
 * - `serve status --json`: the configuration, in the JSON of Go's `ipn.ServeConfig`;
 * - `serve --bg --https=<port> <target>`: sets the port's HTTPS rule to the target;
 * - `serve --https=|--http=|--tcp=<port> off`: removes the port's rule, or fails as Tailscale does when there is none.
 *
 * Any other invocation fails with exit code 2 and is recorded, so a scenario sees what it did not expect. Nothing is
 * forwarded: the scenario's stand-in device sends its requests to the serve target itself, with the `Host` that
 * `tailscaled` would forward. Tailscale's local API (`whois`) has no stand-in, so the Host marks no peer as a tailnet
 * device: a device is admitted on its approved key alone, as it is when `tailscaled` cannot answer.
 *
 * Its in-process twin for the CLI's own specs is `delorun/apps/cli/tests/fixtures/fake-tailscale.ts`.
 *
 * @module @delorun/shake/standins/tailscale
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** The fields of `ipn.ServeConfig` the stand-in keeps. */
export interface ServeConfig {
  TCP?: Record<string, { HTTPS?: boolean }>
  Web?: Record<string, { Handlers: Record<string, { Proxy?: string }> }>
}

/** What the stand-in keeps in its state file. */
interface State {
  readonly host: string
  config: ServeConfig
  calls: string[][]
}

/** The stand-in in a folder. */
export interface TailscaleStandin {
  /** The executable. */
  readonly path: string
  /** Every invocation so far, in order. */
  calls(): readonly (readonly string[])[]
  /** The serve configuration now. */
  config(): ServeConfig
  /**
   * The loopback port Tailscale serves `https://<host>:<servePort>` to.
   * @param servePort - the serve port.
   * @returns the port, or undefined when nothing is served there.
   */
  servedPort(servePort: number): number | undefined
}

/**
 * The executable's program. It is plain JavaScript run by the `node` on its `PATH`, the harness's own, and reads and
 * writes `tailscale.json` beside itself.
 */
const PROGRAM = `#!/usr/bin/env node
'use strict'
const { readFileSync, writeFileSync, renameSync } = require('node:fs')
const { join } = require('node:path')
const file = join(__dirname, 'tailscale.json')
const state = JSON.parse(readFileSync(file, 'utf8'))
const args = process.argv.slice(2)
state.calls.push(args)
const save = () => { writeFileSync(file + '.next', JSON.stringify(state, null, 2)); renameSync(file + '.next', file) }
const without = (map, key) => Object.fromEntries(Object.entries(map || {}).filter(([name]) => name !== key))
let code = 0
if (args[0] === 'version') process.stdout.write('1.80.0-shake\\n')
else if (args[0] === 'status' && args[1] === '--json') process.stdout.write(JSON.stringify({ BackendState: 'Running', Self: { DNSName: state.host + '.' }, CertDomains: [state.host] }) + '\\n')
else if (args[0] === 'serve' && args[1] === 'status' && args[2] === '--json') process.stdout.write(JSON.stringify(state.config, null, 2) + '\\n')
else if (args[0] === 'serve' && args[1] === '--bg' && /^--https=\\d+$/.test(args[2] || '') && args.length === 4) {
  const port = args[2].slice('--https='.length)
  state.config = { ...state.config, TCP: { ...state.config.TCP, [port]: { HTTPS: true } }, Web: { ...state.config.Web, [state.host + ':' + port]: { Handlers: { '/': { Proxy: args[3] } } } } }
} else if (args[0] === 'serve' && /^--(https|http|tcp)=\\d+$/.test(args[1] || '') && args[2] === 'off' && args.length === 3) {
  const port = args[1].replace(/^--[a-z]+=/, '')
  if (state.config.TCP === undefined || state.config.TCP[port] === undefined) { process.stderr.write('error: handler does not exist\\n'); code = 1 }
  else state.config = { ...state.config, TCP: without(state.config.TCP, port), Web: without(state.config.Web, state.host + ':' + port) }
} else { process.stderr.write('shake tailscale stand-in: unexpected invocation ' + args.join(' ') + '\\n'); code = 2 }
save()
process.exitCode = code
`

/**
 * Put a stand-in `tailscale` into a folder, signed in as a `ts.net` name, with nothing served.
 * @param folder - the folder, created when missing; a root's {@link import('../fixtures/home.ts').standinBin}.
 * @param host - this machine's `ts.net` name, such as `home.example.ts.net`.
 * @returns the stand-in.
 * @throws {Error} when the folder already holds one.
 */
export function installTailscale(folder: string, host: string): TailscaleStandin {
  const path = join(folder, 'tailscale')
  const file = join(folder, 'tailscale.json')
  if (existsSync(path)) throw new Error(`${folder} already holds a tailscale`)
  mkdirSync(folder, { recursive: true })
  const initial: State = { host, config: {}, calls: [] }
  writeFileSync(file, JSON.stringify(initial, null, 2))
  // The extension-less file runs as CommonJS: no package.json above it in the root says otherwise.
  writeFileSync(path, PROGRAM)
  chmodSync(path, 0o755)
  const read = (): State => JSON.parse(readFileSync(file, 'utf8')) as State
  return {
    path,
    calls: () => read().calls,
    config: () => read().config,
    servedPort(servePort) {
      const proxy = read().config.Web?.[`${host}:${String(servePort)}`]?.Handlers['/']?.Proxy
      if (proxy === undefined) return undefined
      const url = new URL(proxy)
      return url.hostname === '127.0.0.1' ? Number(url.port) : undefined
    },
  }
}
