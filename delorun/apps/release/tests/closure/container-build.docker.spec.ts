/**
 * Docker lane: the container `build-closure-container.ts` runs (A764). With a home whose keys, timestamp state and
 * secrets hold marker files, a container with the plan's own mounts and options sees none of those paths nor the home,
 * cannot write the release worktree, and mounts nothing but the plan's directories and Docker's own; and the native addon compiled in place inside the builder image, at the paths a
 * container run uses, has the digests `prebuilt-pins.json` pins. It builds the pinned builder image and downloads the
 * pinned Node distribution into the release cache, so it runs only with `DELORUN_DOCKER_SPECS=1`, as the check runner's
 * Docker lane (`tests:docker`) sets once a Docker engine answers.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { x as extractTar } from 'tar'
import { describe, expect, it } from 'vitest'
import { CONTAINER_PATHS, containerMounts, containerRunArgs, mountProblems, type ContainerPlan } from '../../src/build-closure-container.ts'
import { readRecipe } from '../../src/closure/config.ts'
import { builderImage, builderUser, engineIsRootless, NATIVE_SOURCE, ociPlatform, runDocker } from '../../src/closure/native-build.ts'
import { fetchPinned } from '../../src/closure/sources.ts'
import { readImagesRecipe } from '../../src/images/build.ts'
import { REPO, scratch } from '../support.ts'

const PLATFORM = process.arch === 'arm64' ? 'linux-arm64' : 'linux-x64'
const EPOCH = 1_793_981_656
const BINARIES = ['bin/landlock-run', 'bin/glibc/system.node', 'bin/musl/system.node']

/** Mount points Docker itself adds to every container. */
const DOCKER_OWN = /^\/(?:$|proc(?:\/|$)|dev(?:\/|$)|sys(?:\/|$)|etc\/(?:hostname|hosts|resolv\.conf)$)/u

/**
 * The plan's `docker run` arguments with another command after the image.
 * @param plan - the plan.
 * @param command - the command.
 * @returns the arguments.
 */
function runWith(plan: ContainerPlan, command: readonly string[]): string[] {
  const args = containerRunArgs(plan, containerMounts(plan))
  return [...args.slice(0, args.indexOf(plan.image) + 1), ...command]
}

describe.runIf(process.env.DELORUN_DOCKER_SPECS === '1')('the release closure container', () => {
  it('container-sees-no-key: sees none of the home, the keys, the state or the secrets, and cannot write the release worktree', { timeout: 1_800_000 }, async (test) => {
    const recipe = readRecipe()
    const image = await builderImage({ toolchain: recipe.toolchain, base: readImagesRecipe().base }, ociPlatform(PLATFORM)!, runDocker)
    const home = join(scratch(test, 'delorun-container-home-'), 'owner')
    const refused = { keys: join(home, 'release-keys'), state: join(home, 'release-state'), secrets: join(home, '.delorun-secrets') }
    const markers = Object.values(refused).map(directory => join(directory, 'marker'))
    for (const directory of Object.values(refused)) mkdirSync(directory, { recursive: true, mode: 0o700 })
    for (const marker of markers) writeFileSync(marker, 'the container must not see this\n', { mode: 0o600 })
    const release = join(home, 'release-worktrees', 'sign')
    const work = join(home, 'release', 'work')
    const out = join(home, 'release', 'out')
    for (const directory of [release, out, ...['tree', 'node', 'pnpm', 'cache', 'home', 'varTmp'].map(name => join(work, name))]) mkdirSync(directory, { recursive: true })
    const plan: ContainerPlan = { release, work, out, image, user: builderUser(engineIsRootless(runDocker)), version: '0.5.0', commit: 'a'.repeat(40), epoch: EPOCH, platforms: [PLATFORM], builder: { home: homedir(), username: 'owner' } }
    expect(mountProblems(containerMounts(plan), home, Object.values(refused))).toEqual([])
    const probe = 'for p in "$@"; do if [ -e "$p" ]; then echo "seen $p"; fi; done; '
      + 'if touch /release/written 2>/dev/null; then echo "wrote /release"; fi; '
      + 'awk \'{print "mount " $5}\' /proc/self/mountinfo'
    const finished = spawnSync('docker', runWith(plan, ['sh', '-c', probe, 'probe', home, ...Object.values(refused), ...markers]), { encoding: 'utf8', timeout: 300_000 })
    expect(finished.status, finished.stderr).toBe(0)
    const lines = finished.stdout.trim().split('\n')
    expect(lines.filter(line => line.startsWith('seen ') || line.startsWith('wrote '))).toEqual([])
    const allowed = new Set<string>([...Object.values(CONTAINER_PATHS), '/tmp', '/build/system'])
    expect(lines.filter(line => line.startsWith('mount ')).map(line => line.slice('mount '.length)).filter(target => !allowed.has(target) && !DOCKER_OWN.test(target))).toEqual([])
  })

  it('compiles the native addon in place inside the builder image to the pinned digests', { timeout: 1_800_000 }, async (test) => {
    const recipe = readRecipe()
    const image = await builderImage({ toolchain: recipe.toolchain, base: readImagesRecipe().base }, ociPlatform(PLATFORM)!, runDocker)
    const root = scratch(test, 'delorun-in-place-')
    const work = join(root, 'work')
    const out = join(root, 'out')
    for (const directory of [out, ...['tree', 'node', 'pnpm', 'cache', 'home', 'varTmp'].map(name => join(work, name))]) mkdirSync(directory, { recursive: true })
    const distribution = recipe.toolchain.node.distributions[PLATFORM]
    const archive = await fetchPinned(`${recipe.toolchain.node.origin}/${distribution.file}`, { algorithm: 'sha256', hex: distribution.sha256 }, join(homedir(), '.cache', 'delorun-release'))
    await extractTar({ file: archive, cwd: join(work, 'node'), strip: 1 })
    cpSync(join(REPO, NATIVE_SOURCE), join(out, 'tree', NATIVE_SOURCE), { recursive: true, filter: path => !path.includes('node_modules') })
    const plan: ContainerPlan = { release: REPO, work, out, image, user: builderUser(engineIsRootless(runDocker)), version: '0.5.0', commit: 'a'.repeat(40), epoch: EPOCH, platforms: [PLATFORM], builder: { home: homedir(), username: 'owner' } }
    const finished = spawnSync('docker', runWith(plan, [
      `${CONTAINER_PATHS.node}/bin/node`, `${CONTAINER_PATHS.release}/node_modules/tsx/dist/cli.mjs`,
      `${CONTAINER_PATHS.release}/delorun/apps/release/tests/closure/fixtures/in-place-compile.ts`, `${CONTAINER_PATHS.out}/tree`, String(EPOCH), PLATFORM,
    ]), { encoding: 'utf8', timeout: 1_200_000 })
    expect(finished.status, `${finished.stdout}\n${finished.stderr}`).toBe(0)
    const digests = Object.fromEntries(BINARIES.map(binary => [
      `app/node_modules/@deepseek-ai/node-addon-system-${PLATFORM}/${binary}`,
      createHash('sha256').update(readFileSync(join(out, 'tree', NATIVE_SOURCE, 'packages', PLATFORM, binary))).digest('hex'),
    ]))
    expect(digests).toEqual(Object.fromEntries(Object.entries(recipe.pins.files[PLATFORM]).filter(([path]) => path.includes('/node-addon-system-'))))
  })
})
