/**
 * The record that the `sandbox-network-off` fixture ([`./sandbox-network-off.ts`](./sandbox-network-off.ts)) loaded in
 * a scenario's run, and the checks that fail the scenario when it did not load, or loaded without its resolver and a
 * confined command was then refused. The loader skips a plugin that fails to import, which would leave the scenario on
 * the abstract-socket refusal the fixture exists to avoid.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** The file each load of the fixture writes to the DSH home: `{"mounted": boolean}`. */
export const SANDBOX_NETWORK_MARKER = 'sandbox-network-off.json'

/**
 * The local runner's two refusals of a wrap on the host's network: an abstract socket listens, or `/proc/net/unix`
 * cannot be read to tell.
 */
const REFUSALS = [
  "the command would share this computer's network, where",
  "to check for abstract Unix sockets on the host's network, so the command is refused",
] as const

/**
 * Fail a scenario whose profile patches load the fixture when the fixture did not load. Run it before the scenario's
 * logs are read, so a failed read cannot hide it.
 * @param patches - the scenario's profile patch files.
 * @param dshHome - the DSH home the scenario ran with.
 * @returns whether the fixture mounted its resolver, or undefined when no patch loads the fixture.
 * @throws Error when a patch names the fixture and the DSH home holds no {@link SANDBOX_NETWORK_MARKER}.
 */
export function expectSandboxNetworkFixture(patches: readonly string[], dshHome: string): boolean | undefined {
  if (!patches.some(patch => readFileSync(patch, 'utf8').includes('sandbox-network-off'))) return undefined
  const marker = join(dshHome, SANDBOX_NETWORK_MARKER)
  if (!existsSync(marker)) {
    throw new Error(`the scenario loads the sandbox-network-off fixture (snapshots/session/sandbox-network-off.ts), but it did not load (no ${SANDBOX_NETWORK_MARKER} in ${dshHome}), so its confined commands would share the host's network`)
  }
  return (JSON.parse(readFileSync(marker, 'utf8')) as { readonly mounted: boolean }).mounted
}

/**
 * Fail a scenario whose fixture loaded without mounting its resolver when a confined command was then refused by the
 * runner's abstract-socket check, naming the failed probe.
 * @param mounted - what {@link expectSandboxNetworkFixture} returned.
 * @param logs - the scenario's persisted session logs.
 * @throws Error when `mounted` is false and a log holds one of the refusals.
 */
export function expectNoFailedProbeRefusal(mounted: boolean | undefined, logs: readonly { readonly content: string }[]): void {
  if (mounted !== false) return
  if (logs.some(log => REFUSALS.some(refusal => log.content.includes(refusal)))) {
    throw new Error(`the sandbox-network-off fixture loaded with mounted: false: its bwrap probe failed on this host, so a confined command shared the host's network and was refused by the abstract Unix socket check`)
  }
}
