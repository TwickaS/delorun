/**
 * The plugin packages a scenario adds from a file, as a person adds a package they were handed: `npm pack` of one of
 * the folders under `scenarios/fixtures`, into the scenario's root.
 *
 * @module @delorun/shake/fixtures/packages
 */
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expectSuccess, run } from '../harness/processes.ts'
import { childEnvironment, type BenchRoot } from '../harness/roots.ts'

/** The folder that holds the scenarios' fixture packages. */
export const FIXTURE_PACKAGES = fileURLToPath(new URL('../../scenarios/fixtures', import.meta.url))

/**
 * Pack a fixture package into the root's temporary folder.
 * @param root - the scenario's root.
 * @param name - the fixture's folder under {@link FIXTURE_PACKAGES}, such as `engines-plugin`.
 * @returns the tarball's path.
 * @throws {Error} when `npm pack` fails or names no tarball.
 */
export async function packFixture(root: BenchRoot, name: string): Promise<string> {
  // npm sits beside the harness's own Node; the environment is built from nothing, so it reaches only the root.
  const bin = dirname(process.execPath)
  const packed = expectSuccess(await run({
    command: join(bin, 'npm'),
    args: ['pack', '--silent', '--pack-destination', root.tmp, join(FIXTURE_PACKAGES, name)],
    env: childEnvironment(root, [bin]),
    cwd: root.tmp,
    timeoutMs: 120_000,
  }), `npm pack of the ${name} fixture`)
  const tarball = packed.lines.filter(line => line.stream === 'stdout').map(line => line.text.trim()).findLast(text => text.endsWith('.tgz'))
  if (tarball === undefined) throw new Error(`npm pack of the ${name} fixture named no tarball`)
  return join(root.tmp, tarball)
}
