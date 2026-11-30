/**
 * The record that the `sandbox-network-off` fixture ([`./sandbox-network-off.ts`](./sandbox-network-off.ts)) loaded in
 * a scenario's run, and the check that fails the scenario when it did not. The loader skips a plugin that fails to
 * import, which would leave the scenario on the abstract-socket refusal the fixture exists to avoid.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** The file each load of the fixture writes to the DSH home: `{"mounted": boolean}`. */
export const SANDBOX_NETWORK_MARKER = 'sandbox-network-off.json'

/**
 * Fail a scenario whose profile patches load the fixture when the fixture did not load.
 * @param patches - the scenario's profile patch files.
 * @param dshHome - the DSH home the scenario ran with.
 * @throws Error when a patch names the fixture and the DSH home holds no {@link SANDBOX_NETWORK_MARKER}.
 */
export function expectSandboxNetworkFixture(patches: readonly string[], dshHome: string): void {
  if (!patches.some(patch => readFileSync(patch, 'utf8').includes('sandbox-network-off'))) return
  if (!existsSync(join(dshHome, SANDBOX_NETWORK_MARKER))) {
    throw new Error(`the scenario loads the sandbox-network-off fixture (snapshots/session/sandbox-network-off.ts), but it did not load (no ${SANDBOX_NETWORK_MARKER} in ${dshHome}), so its confined commands would share the host's network`)
  }
}
