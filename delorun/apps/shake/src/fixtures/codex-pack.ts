/**
 * Upstream's Codex pack with a stand-in for Codex's program, as a plugin package a person adds from a file. The release's
 * own Codex pack (`@deepseek-ai/dsh-subagent-codex`, built with the closure) carries `@openai/codex`, whose launcher
 * runs a native program the pack fetches from the npm registry; the shake test's loopback-only network reaches no
 * registry, and the pack's install checks that program against the digest its release signed. So the scenario takes the
 * pack's archive from the closure, keeps its package as built, and gives it:
 *
 * - `@openai/codex` at the version the seat's driver has tested, whose `codex` bin is the stand-in app-server
 *   (`../standins/codex-app-server.mjs`), bundled into the tarball;
 * - the pack's other dependencies as peers, which the release carries and links into the pack as it installs it.
 *
 * `npm pack` makes the tarball `delorun plugin add file:<tarball>` installs into the profile, where the seat looks for
 * the pack. No product code changes.
 *
 * @module @delorun/shake/fixtures/codex-pack
 */
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expectSuccess, run } from '../harness/processes.ts'
import { childEnvironment, type BenchRoot } from '../harness/roots.ts'
import { BENCH_PLATFORM } from './closure.ts'

/** The Codex pack's package. */
export const CODEX_PACK = '@deepseek-ai/dsh-subagent-codex'

/** The package that holds Codex's launcher. */
export const CODEX_PACKAGE = '@openai/codex'

/** The Codex version the seat's driver has tested, which it refuses to run another of. */
export const STAND_IN_CODEX_VERSION = '0.153.4'

/** The stand-in app-server program. */
export const CODEX_STAND_IN = fileURLToPath(new URL('../standins/codex-app-server.mjs', import.meta.url))

/** A package manifest, as far as this module reads and writes it. */
interface Manifest {
  dependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  bundleDependencies?: string[]
  [field: string]: unknown
}

/**
 * The Codex pack's archive among a release's files.
 * @param packs - the folder holding the release's pack archives, beside its closure.
 * @returns the archive's path.
 * @throws {Error} when the folder holds no Codex pack for the shake test's platform.
 */
export function codexPackArchive(packs: string): string {
  const name = readdirSync(packs).find(file => file.endsWith(`-pack-deepseek-ai__dsh-subagent-codex.${BENCH_PLATFORM}.tar.gz`))
  if (name === undefined) throw new Error(`${packs} holds no Codex pack for ${BENCH_PLATFORM}`)
  return join(packs, name)
}

/**
 * The pack's manifest as a plugin package: every dependency but Codex's own becomes a peer at the version the pack
 * pinned, a `workspace:` peer range becomes any version, and Codex's package is bundled.
 * @param manifest - the pack's `package.json`.
 * @returns the manifest to pack.
 */
export function standInManifest(manifest: Readonly<Manifest>): Manifest {
  const peers: Record<string, string> = {}
  for (const [name, range] of Object.entries(manifest.peerDependencies ?? {})) peers[name] = range.startsWith('workspace:') ? '*' : range
  for (const [name, range] of Object.entries(manifest.dependencies ?? {})) if (name !== CODEX_PACKAGE) peers[name] = range
  return { ...manifest, dependencies: { [CODEX_PACKAGE]: STAND_IN_CODEX_VERSION }, peerDependencies: peers, bundleDependencies: [CODEX_PACKAGE] }
}

/**
 * Make the Codex pack with the stand-in program as a tarball in the root's temporary folder.
 * @param root - the scenario's root.
 * @param packs - the folder holding the release's pack archives.
 * @returns the tarball's path.
 * @throws {Error} when the archive does not unpack or `npm pack` fails.
 */
export async function codexStandInPack(root: BenchRoot, packs: string): Promise<string> {
  const folder = join(root.tmp, 'codex-pack')
  rmSync(folder, { recursive: true, force: true })
  mkdirSync(folder, { recursive: true })
  const bin = dirname(process.execPath)
  const env = childEnvironment(root, [bin])
  expectSuccess(await run({ command: 'tar', args: ['-x', '-z', '-f', codexPackArchive(packs), '-C', folder], env, cwd: root.tmp, timeoutMs: 60_000 }), 'unpacking the Codex pack')
  const manifestPath = join(folder, 'package.json')
  writeFileSync(manifestPath, `${JSON.stringify(standInManifest(JSON.parse(readFileSync(manifestPath, 'utf8')) as Manifest), undefined, 2)}\n`)
  // The pack's lockfile pins the real Codex; the stand-in has none.
  rmSync(join(folder, 'pnpm-lock.yaml'), { force: true })
  const codex = join(folder, 'node_modules', CODEX_PACKAGE)
  rmSync(codex, { recursive: true, force: true })
  mkdirSync(join(codex, 'bin'), { recursive: true })
  writeFileSync(join(codex, 'package.json'), `${JSON.stringify({ name: CODEX_PACKAGE, version: STAND_IN_CODEX_VERSION, description: 'The shake test\'s stand-in for Codex\'s app-server', license: 'MIT', type: 'module', bin: { codex: 'bin/codex.js' } }, undefined, 2)}\n`)
  copyFileSync(CODEX_STAND_IN, join(codex, 'bin', 'codex.js'))
  const packed = expectSuccess(await run({
    command: join(bin, 'npm'), args: ['pack', '--silent', '--pack-destination', root.tmp, folder], env, cwd: root.tmp, timeoutMs: 120_000,
  }), 'npm pack of the Codex pack with the stand-in')
  const tarball = packed.lines.filter(line => line.stream === 'stdout').map(line => line.text.trim()).findLast(text => text.endsWith('.tgz'))
  if (tarball === undefined) throw new Error('npm pack of the Codex pack named no tarball')
  return join(root.tmp, tarball)
}
