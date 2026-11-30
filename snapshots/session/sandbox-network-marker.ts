/**
 * The record that the `sandbox-network-off` fixture ([`./sandbox-network-off.ts`](./sandbox-network-off.ts)) loaded in
 * a scenario's run, and the check that fails the scenario when it did not. The loader skips a plugin that fails to
 * import, which would leave the scenario on the abstract-socket refusal the fixture exists to avoid.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** The file each load of the fixture writes to the DSH home: `{"mounted": boolean}`. */
export const SANDBOX_NETWORK_MARKER = 'sandbox-network-off.json'

/** The start of the local runner's refusal of a wrap on the host's network while an abstract socket listens. */
const REFUSAL = "the command would share this computer's network, where"

/**
 * Fail a scenario whose profile patches load the fixture when the fixture did not load, or when it loaded without
 * mounting its resolver and a confined command was then refused for a listening abstract Unix socket.
 * @param patches - the scenario's profile patch files.
 * @param dshHome - the DSH home the scenario ran with.
 * @param logs - the scenario's persisted session logs.
 * @throws Error when a patch names the fixture and the DSH home holds no {@link SANDBOX_NETWORK_MARKER}, or the marker
 * records `mounted: false` and a log holds the refusal.
 */
export function expectSandboxNetworkFixture(patches: readonly string[], dshHome: string, logs: readonly { readonly content: string }[]): void {
  if (!patches.some(patch => readFileSync(patch, 'utf8').includes('sandbox-network-off'))) return
  const marker = join(dshHome, SANDBOX_NETWORK_MARKER)
  if (!existsSync(marker)) {
    throw new Error(`the scenario loads the sandbox-network-off fixture (snapshots/session/sandbox-network-off.ts), but it did not load (no ${SANDBOX_NETWORK_MARKER} in ${dshHome}), so its confined commands would share the host's network`)
  }
  const { mounted } = JSON.parse(readFileSync(marker, 'utf8')) as { readonly mounted: boolean }
  if (!mounted && logs.some(log => log.content.includes(REFUSAL))) {
    throw new Error(`the sandbox-network-off fixture loaded with mounted: false: its bwrap probe failed on this host, so a confined command shared the host's network and was refused for a listening abstract Unix socket`)
  }
}
