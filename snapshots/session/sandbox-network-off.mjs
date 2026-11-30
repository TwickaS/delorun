/**
 * Give each confined command of a recorded scenario a network namespace of its own (`off`), so that an abstract Unix
 * socket listening elsewhere on the host, such as a running `docker build`'s `@docker_cli_<hex>`, does not make the
 * local runner refuse the command. Only scenarios whose commands reach no network load it. Only bwrap expresses a
 * network, so the resolver is mounted only on a host where bwrap starts the local provider's probe profile without a
 * network; elsewhere the policy keeps no network, as stock, and the runner's abstract-socket check still applies.
 */
import { spawnSync } from 'node:child_process'
import { bwrapProfileArgs } from '../../packages/sandbox/sandbox-local/src/profiles.ts'

export const name = 'sandbox-network-off'

const OFF = Object.freeze({ mode: 'off' })

/**
 * Whether bwrap runs the local provider's probe profile here with a network namespace of its own.
 * @returns true when it does.
 */
function bwrapRunsWithoutNetwork() {
  if (process.platform !== 'linux') return false
  const args = [...bwrapProfileArgs({ mode: 'read-only', workspaceRoot: '/', network: OFF }), '--', 'true']
  return spawnSync('bwrap', args, { stdio: 'ignore', timeout: 10_000 }).status === 0
}

/** Mount a `sandboxNetwork` resolver that answers `off` for every call, where bwrap can confine the network. */
export function apply(ctx) {
  if (!bwrapRunsWithoutNetwork()) return
  ctx.provide('sandboxNetwork', () => OFF)
}
