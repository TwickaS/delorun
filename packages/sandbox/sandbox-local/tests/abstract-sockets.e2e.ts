/**
 * The abstract Unix socket check against the real kernel table and a real bwrap: a listener this test owns makes an
 * open-network wrap refuse and name it, the same listener is reachable from a command that was allowed to run with the
 * risk accepted, and an `off` command cannot reach it. Linux only; on a Linux CI host without a usable bwrap the
 * suite fails instead of skipping.
 *
 * The cases run in [`abstract-sockets-cases.ts`](./abstract-sockets-cases.ts), which this spec starts inside a user and
 * network namespace of its own (`unshare --user --map-current-user --net`). Abstract names belong to the network
 * namespace, so the cases' listeners never refuse another process's open-network wrap on the same machine. Where
 * `unshare` cannot make that namespace the cases are skipped rather than run in the host's namespace.
 */

import { spawnSync } from 'node:child_process'
import { readlinkSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { beforeAll, describe, expect, it } from 'vitest'
import { bwrapProfileArgs } from '../src/profiles.ts'
import { OUTER_NAMESPACE, type AbstractSocketReport } from './abstract-sockets-cases.ts'

const linux = process.platform === 'linux'
const probe = linux
  ? spawnSync('bwrap', [...bwrapProfileArgs({ mode: 'read-only', workspaceRoot: '/', network: { mode: 'off' } }), '--', 'true'], { timeout: 5_000, stdio: 'ignore' })
  : undefined
const bwrapUsable = probe?.status === 0
/** CI hosts run Linux with bubblewrap, so a missing one is a failure there. */
const required = linux && process.env['CI'] !== undefined
/** The command that gives the cases a user and network namespace of their own. */
const ISOLATE = ['unshare', '--user', '--map-current-user', '--net']
const isolated = linux && spawnSync(ISOLATE[0] as string, [...ISOLATE.slice(1), 'true'], { timeout: 5_000, stdio: 'ignore' }).status === 0

/**
 * Run the cases in their own process, inside a user and network namespace of their own.
 * @returns their report.
 * @throws Error when the process fails.
 */
function runCases(): AbstractSocketReport {
  const argv = [...ISOLATE, process.execPath, '--import', import.meta.resolve('tsx/esm'), fileURLToPath(new URL('./abstract-sockets-cases.ts', import.meta.url))]
  // The cases file refuses to bind unless its network namespace differs from this one.
  const env = { ...process.env, [OUTER_NAMESPACE]: readlinkSync('/proc/self/ns/net') }
  const result = spawnSync(argv[0] as string, argv.slice(1), { encoding: 'utf8', timeout: 120_000, env })
  if (result.status !== 0) throw new Error(`the abstract-socket cases failed (${String(result.status ?? result.signal)}): ${result.stderr}`)
  return JSON.parse(result.stdout.trim().split('\n').at(-1) ?? '') as AbstractSocketReport
}

describe.runIf(required)('sandbox-local: the platform must support bwrap', () => {
  it('has a usable bwrap', () => {
    expect(bwrapUsable).toBe(true)
  })
})

describe.runIf(bwrapUsable && !isolated)('sandbox-local: the abstract socket check under real bwrap', () => {
  it.skip('is skipped: unshare cannot make a user and network namespace here, and the cases never bind an abstract socket in the host\'s namespace', () => {})
})

describe.skipIf(!bwrapUsable || !isolated)('sandbox-local: the abstract socket check under real bwrap, in a network namespace of its own', () => {
  let report: AbstractSocketReport

  beforeAll(() => { report = runCases() }, 150_000)

  it('refuses an open-network wrap while a listener this test owns exists, and names it', () => {
    expect(report.refused).toMatchObject({
      code: 'SANDBOX_UNSUPPORTED_POLICY',
      message: expect.stringContaining(report.refused.name) as string,
    })
  })

  it('runs the command with the risk accepted, and the command reaches the listener', () => {
    expect(report.accepted).toBe('reached\n')
  })

  it('does not refuse an `off` wrap, whose network namespace cannot reach the listener', () => {
    expect(report.off).toBe('error ECONNREFUSED\n')
  })
})
