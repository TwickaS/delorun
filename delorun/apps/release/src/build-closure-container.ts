/**
 * A runtime closure built inside the account's own Docker, so no dependency's install or build script runs where the
 * release keys can be read (A764). The owner runs it from the signing worktree at the release commit; the signing steps
 * read only the files it writes to `--out`, as data:
 *
 * `node_modules/.bin/tsx delorun/apps/release/src/build-closure-container.ts --version <version> --commit <rev>
 * --work <new dir> --out <dir> [--platform <platform>]... [--forbid <dir>]...`
 *
 * On the host it runs no third-party script: it writes the commit's `git archive`, fetches the pinned Node and pnpm,
 * each checked against `toolchain.json`, and builds the pinned builder image. Then it runs
 * `build-closure.ts --tree … --native in-place` in that image with a read-only root, no capabilities and only these
 * mounts: the worktree it runs from, read-only, at {@link CONTAINER_PATHS}`.release`; from `--work`, the tree and the
 * pinned Node and pnpm read-only, and a cache, a home and the build root's `/var/tmp` writable; and `--out`. It has
 * ordinary network access, for the locked install and the packs: nothing it can see is secret, and a hostile script
 * could change the output with or without a network, which the comparison of a cut with a host build of the same
 * commit is there to catch. It refuses, before anything runs, a mount that is or holds the home directory or that is,
 * holds or lies inside a `--forbid` directory: the owner passes the keys, the timestamp state and the secrets. The
 * worktree is the one the signing steps load their dependencies from, installed with `--ignore-scripts`, so the
 * container reads it but never writes it.
 *
 * The build inside is `build-closure.ts`'s own, at the fixed build root, so the closure is the one a host build of the
 * commit makes.
 *
 * @module @delorun/release/build-closure-container
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { x as extractTar } from 'tar'
import type { RuntimePlatform } from '@delorun/contract-release-manifest'
import { repositoryRoot } from '@delorun/tools/src/git.ts'
import { readRecipe, type Recipe } from './closure/config.ts'
import { BUILDER_PATH, builderImage, builderUser, CONTAINER_NODE, CONTAINER_SOURCE, engineIsRootless, ociPlatform, runDocker, type Docker } from './closure/native-build.ts'
import { fetchPinned, integrityDigest } from './closure/sources.ts'
import { readImagesRecipe } from './images/build.ts'
import { isRuntimePlatform } from './build-closure.ts'

/** Where each mount lies inside the container. */
export const CONTAINER_PATHS = {
  release: '/release',
  tree: '/in',
  node: CONTAINER_NODE,
  pnpm: '/opt/pnpm',
  cache: '/cache',
  home: '/home/builder',
  varTmp: '/var/tmp',
  out: '/out',
} as const

/** The directories `--work` holds, by the mount each becomes. */
const WORK_DIRECTORIES = ['tree', 'node', 'pnpm', 'cache', 'home', 'varTmp'] as const

/** One bind mount. */
export interface Mount {
  /** The host directory. */
  readonly source: string
  /** Where it lies in the container. */
  readonly target: string
  /** Whether the container may only read it. */
  readonly readOnly: boolean
}

/** What a container build mounts and runs. */
export interface ContainerPlan {
  /** The worktree this command runs from: the release commit with its `--ignore-scripts` install. */
  readonly release: string
  /** The new working directory. */
  readonly work: string
  /** The output directory. */
  readonly out: string
  /** The builder image's tag. */
  readonly image: string
  /** The user the container runs as. */
  readonly user: string
  /** The release version. */
  readonly version: string
  /** The commit's full id. */
  readonly commit: string
  /** The commit's committer time. */
  readonly epoch: number
  /** The closure platforms, each this computer's own. */
  readonly platforms: readonly RuntimePlatform[]
  /** The host account, whose home and name the output may not hold. */
  readonly builder: { readonly home: string, readonly username: string }
}

/**
 * The container's mounts: the release worktree and, from the working directory, the tree, Node and pnpm read-only; the
 * cache, the home, `/var/tmp` and the output writable.
 * @param plan - the build.
 * @returns the mounts.
 */
export function containerMounts(plan: Pick<ContainerPlan, 'release' | 'work' | 'out'>): Mount[] {
  const readOnly = new Set<string>(['tree', 'node', 'pnpm'])
  return [
    { source: plan.release, target: CONTAINER_PATHS.release, readOnly: true },
    ...WORK_DIRECTORIES.map(name => ({ source: join(plan.work, name), target: CONTAINER_PATHS[name], readOnly: readOnly.has(name) })),
    { source: plan.out, target: CONTAINER_PATHS.out, readOnly: false },
  ]
}

/**
 * Whether one path lies inside another, or is it.
 * @param path - the candidate.
 * @param directory - the directory.
 * @returns true when `path` is `directory` or below it.
 */
function within(path: string, directory: string): boolean {
  return path === directory || path.startsWith(directory.endsWith(sep) ? directory : `${directory}${sep}`)
}

/**
 * A path with its links resolved as far as it exists, so a link cannot carry a mount into a refused directory.
 * @param path - the path.
 * @returns the resolved path.
 */
function resolved(path: string): string {
  const absolute = resolve(path)
  if (existsSync(absolute)) return realpathSync(absolute)
  const parent = dirname(absolute)
  return parent === absolute ? absolute : join(resolved(parent), absolute.slice(parent.length + 1))
}

/**
 * Why the mounts would show the container something it must not see, or nothing when they would not.
 * @param mounts - the mounts.
 * @param home - the home directory, which no mount is or holds.
 * @param forbidden - directories no mount is, holds or lies inside.
 * @returns one message per offending mount and directory.
 */
export function mountProblems(mounts: readonly Mount[], home: string, forbidden: readonly string[]): string[] {
  const problems: string[] = []
  const homeDirectory = resolved(home)
  for (const mount of mounts) {
    const source = resolved(mount.source)
    if (within(homeDirectory, source)) problems.push(`${mount.source} (${mount.target}) is or holds the home directory ${home}`)
    for (const directory of forbidden.map(resolved)) {
      if (within(directory, source)) problems.push(`${mount.source} (${mount.target}) is or holds ${directory}, which the container must not see`)
      else if (within(source, directory)) problems.push(`${mount.source} (${mount.target}) lies inside ${directory}, which the container must not see`)
    }
  }
  return problems
}

/**
 * The `docker run` arguments of the build: a read-only root, every capability dropped, the builder's user,
 * the mounts, an executable scratch directory where the native workspace is compiled, and `build-closure.ts` in its
 * tree form.
 * @param plan - the build.
 * @param mounts - {@link containerMounts}'s mounts.
 * @returns the arguments after `docker`.
 */
export function containerRunArgs(plan: ContainerPlan, mounts: readonly Mount[]): string[] {
  return [
    'run', '--rm', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--user', plan.user, '--workdir', CONTAINER_PATHS.release,
    '--tmpfs', '/tmp', '--tmpfs', `${CONTAINER_SOURCE}:rw,exec`,
    '--env', `PATH=${CONTAINER_PATHS.pnpm}/bin:${CONTAINER_PATHS.node}/bin:${BUILDER_PATH}`, '--env', `HOME=${CONTAINER_PATHS.home}`,
    ...mounts.flatMap(mount => ['--volume', `${mount.source}:${mount.target}:${mount.readOnly ? 'ro' : 'rw'}`]),
    plan.image,
    `${CONTAINER_PATHS.node}/bin/node`, `${CONTAINER_PATHS.release}/node_modules/tsx/dist/cli.mjs`, `${CONTAINER_PATHS.release}/delorun/apps/release/src/build-closure.ts`,
    '--version', plan.version, '--commit', plan.commit, '--out', CONTAINER_PATHS.out,
    ...plan.platforms.flatMap(platform => ['--platform', platform]),
    '--tree', `${CONTAINER_PATHS.tree}/tree.tar`, '--epoch', String(plan.epoch), '--native', 'in-place',
    '--cache', CONTAINER_PATHS.cache, '--builder-home', plan.builder.home, '--builder-name', plan.builder.username,
  ]
}

/** One host step's settings. */
interface Prepare {
  readonly recipe: Recipe
  readonly release: string
  readonly work: string
  readonly commit: string
  readonly platforms: readonly RuntimePlatform[]
}

/**
 * Fill the working directory on the host, running no third-party script: the commit's tree and the pinned Node and pnpm.
 * @param request - the recipe, the worktree, the directory, the commit and the platforms.
 */
async function prepareWork(request: Prepare): Promise<void> {
  const { recipe, release, work, commit } = request
  for (const name of WORK_DIRECTORIES) mkdirSync(join(work, name), { mode: 0o700 })
  execFileSync('git', ['archive', '--format=tar', '--output', join(work, 'tree', 'tree.tar'), commit], { cwd: release, stdio: 'inherit' })
  const { toolchain } = recipe
  for (const platform of request.platforms) {
    const distribution = toolchain.node.distributions[platform]
    const archive = await fetchPinned(`${toolchain.node.origin}/${distribution.file}`, { algorithm: 'sha256', hex: distribution.sha256 }, join(work, 'cache'))
    await extractTar({ file: archive, cwd: join(work, 'node'), strip: 1 })
  }
  const pnpm = await fetchPinned(toolchain.pnpm.tarball, integrityDigest(toolchain.pnpm.integrity), join(work, 'cache'))
  mkdirSync(join(work, 'pnpm', 'package'))
  await extractTar({ file: pnpm, cwd: join(work, 'pnpm', 'package'), strip: 1 })
  mkdirSync(join(work, 'pnpm', 'bin'))
  writeFileSync(join(work, 'pnpm', 'bin', 'pnpm'), `#!/bin/sh\nexec ${CONTAINER_PATHS.node}/bin/node ${CONTAINER_PATHS.pnpm}/package/bin/pnpm.cjs "$@"\n`)
  chmodSync(join(work, 'pnpm', 'bin', 'pnpm'), 0o755)
}

/**
 * Build the closures in the container.
 * @param options - the settings.
 * @param options.version - the release version.
 * @param options.commit - the commit, any revision git names.
 * @param options.work - a directory that does not exist yet.
 * @param options.out - the output directory.
 * @param options.platforms - the closure platforms.
 * @param options.forbidden - directories the container must not see.
 * @param options.docker - the Docker command.
 * @throws Error when a mount would show a refused directory, a platform is not this computer's, or a step fails.
 */
export async function buildInContainer(options: { readonly version: string, readonly commit: string, readonly work: string, readonly out: string, readonly platforms: readonly RuntimePlatform[], readonly forbidden: readonly string[], readonly docker?: Docker }): Promise<void> {
  const docker = options.docker ?? runDocker
  const release = repositoryRoot(process.cwd())
  const recipe = readRecipe()
  const commit = execFileSync('git', ['rev-parse', '--verify', `${options.commit}^{commit}`], { cwd: release, encoding: 'utf8' }).trim()
  if (execFileSync('git', ['rev-parse', 'HEAD'], { cwd: release, encoding: 'utf8' }).trim() !== commit) throw new Error(`${release} is not at ${commit}: the container reads the recipe and the tools from this worktree`)
  if (existsSync(options.work)) throw new Error(`${options.work} exists; pass a new directory`)
  const oci = ociPlatform(options.platforms[0]!)
  if (oci === undefined || options.platforms.some(platform => ociPlatform(platform) !== oci)) throw new Error('the container builds the closure of one Linux platform, this computer\'s')
  mkdirSync(options.work, { mode: 0o700 })
  mkdirSync(options.out, { recursive: true })
  const plan: ContainerPlan = {
    release, work: resolve(options.work), out: resolve(options.out), image: '', user: builderUser(engineIsRootless(docker)), version: options.version, commit,
    epoch: Number(execFileSync('git', ['log', '-1', '--format=%ct', commit], { cwd: release, encoding: 'utf8' }).trim()), platforms: options.platforms,
    builder: { home: homedir(), username: userInfo().username },
  }
  const mounts = containerMounts(plan)
  const problems = mountProblems(mounts, homedir(), options.forbidden)
  if (problems.length > 0) throw new Error(`the container would see what it must not:\n${problems.join('\n')}`)
  await prepareWork({ recipe, release, work: plan.work, commit, platforms: options.platforms })
  const image = await builderImage({ toolchain: recipe.toolchain, base: readImagesRecipe().base }, oci, docker)
  // The image's name, for a later container step of the same cut (the production test).
  writeFileSync(join(plan.work, 'image'), `${image}\n`)
  console.log(`build-closure-container: building ${options.version} from ${commit} in ${image}`)
  const finished = spawnSync('docker', containerRunArgs({ ...plan, image }, mounts), { stdio: 'inherit' })
  if (finished.status !== 0) throw new Error(`the build in the container exited with ${String(finished.status ?? finished.signal)}`)
}

async function main(argv: readonly string[]): Promise<number> {
  try {
    const { values } = parseArgs({
      args: [...argv],
      strict: true,
      options: {
        version: { type: 'string' },
        commit: { type: 'string', default: 'HEAD' },
        work: { type: 'string' },
        out: { type: 'string' },
        platform: { type: 'string', multiple: true, default: ['linux-x64'] },
        forbid: { type: 'string', multiple: true, default: [] },
      },
    })
    if (values.version === undefined || values.work === undefined || values.out === undefined) throw new Error('pass --version, --work and --out')
    const platforms = values.platform.map((platform) => {
      if (!isRuntimePlatform(platform)) throw new Error(`unknown platform ${platform}`)
      return platform
    })
    await buildInContainer({ version: values.version, commit: values.commit, work: values.work, out: values.out, platforms, forbidden: values.forbid })
    return 0
  } catch (error) {
    console.error(`build-closure-container: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2))
}
