/**
 * Give each confined command of a recorded scenario a network namespace of its own (`off`), so that an abstract Unix
 * socket listening elsewhere on the host, such as a running `docker build`'s `@docker_cli_<hex>`, does not make the
 * local runner refuse the command. Only scenarios whose commands reach no network load it. Only bwrap expresses a
 * network, so the resolver is mounted only on a host where bwrap starts the local provider's probe profile without a
 * network; elsewhere the policy keeps no network, as stock, and the runner's abstract-socket check still applies.
 *
 * Each load writes the marker of [`./sandbox-network-marker.ts`](./sandbox-network-marker.ts) to the DSH home,
 * recording whether the resolver was mounted; the harnesses fail a scenario that loads this fixture when the marker is
 * missing, and name a failed probe when a mounted-false run meets the refusal.
 *
 * The local provider probes bwrap again on its own. When that probe times out or hits a resource limit under load,
 * the provider confines that command with the next runner in its chain, which cannot express a network, and refuses
 * the `off` policy (`the policy asks for no network`); the scenario fails, and a rerun clears it.
 */
import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { SandboxNetwork } from '@deepseek-ai/dsh-sandbox'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { bwrapProfileArgs } from '../../packages/sandbox/sandbox-local/src/profiles.ts'
import { SANDBOX_NETWORK_MARKER } from './sandbox-network-marker.ts'

export const name = 'sandbox-network-off'

const OFF: SandboxNetwork = { mode: 'off' }

/**
 * Whether bwrap runs the local provider's probe profile here with a network namespace of its own.
 * @returns true when it does.
 */
function bwrapRunsWithoutNetwork(): boolean {
  if (process.platform !== 'linux') return false
  const args = [...bwrapProfileArgs({ mode: 'read-only', workspaceRoot: '/', network: OFF }), '--', 'true']
  return spawnSync('bwrap', args, { stdio: 'ignore', timeout: 10_000 }).status === 0
}

/**
 * Record the load and, where bwrap can confine the network, mount a `sandboxNetwork` resolver that answers `off`.
 * @param ctx - the plugin context.
 * @throws Error when `DSH_HOME` is not set, since the load could not be recorded.
 */
export function apply(ctx: Context): void {
  const home = process.env['DSH_HOME']
  if (home === undefined) throw new Error(`${name}: DSH_HOME is not set, so the fixture cannot record that it loaded`)
  const mounted = bwrapRunsWithoutNetwork()
  // Written after the resolver is provided, so a provide that throws leaves no marker and the harness reports it.
  if (mounted) ctx.provide('sandboxNetwork', () => OFF)
  writeFileSync(join(home, SANDBOX_NETWORK_MARKER), `${JSON.stringify({ mounted })}\n`)
}
