/**
 * The release closure built in a container (A764): what the container mounts, what it refuses to mount, the tree form
 * of `build-closure.ts`, and the in-place native compile's refusals outside the pinned builder image. `container-build.docker.spec.ts` runs the container itself.
 */
import { mkdirSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CONTAINER_PATHS, containerMounts, containerRunArgs, mountProblems, type ContainerPlan } from '../../src/build-closure-container.ts'
import { builderIdentity, treeRequest } from '../../src/build-closure.ts'
import { readRecipe } from '../../src/closure/config.ts'
import { compileNativeInPlace } from '../../src/closure/native-build.ts'
import { scratch } from '../support.ts'

/**
 * A home that holds the keys: the keys, the state and the secrets beside the release worktree, the work and the output.
 * @param root - an empty directory.
 * @returns the paths.
 */
function keyHome(root: string): { home: string, keys: string, state: string, secrets: string, release: string, work: string, out: string } {
  const home = join(root, 'owner')
  const paths = { home, keys: join(home, 'release-keys'), state: join(home, 'release-state'), secrets: join(home, '.delorun-secrets'), release: join(home, 'release-worktrees', 'sign'), work: join(home, 'release', 'work-0.5.0'), out: join(home, 'release', 'closure-0.5.0') }
  for (const path of Object.values(paths)) mkdirSync(path, { recursive: true })
  return paths
}

const PLAN: ContainerPlan = { release: '/home/owner/release-worktrees/sign', work: '/home/owner/release/work', out: '/home/owner/release/out', image: 'delorun-release-native:abc', user: '0:0', version: '0.5.0', commit: 'a'.repeat(40), epoch: 1_793_981_656, platforms: ['linux-x64'], builder: { home: '/home/owner', username: 'owner' } }

describe('the container build\'s mounts', () => {
  it('mounts the release worktree, the tree, Node and pnpm read-only, and only the work, the build root and the output writable', () => {
    expect(containerMounts(PLAN).map(mount => `${mount.source} ${mount.target} ${mount.readOnly ? 'ro' : 'rw'}`)).toEqual([
      '/home/owner/release-worktrees/sign /release ro',
      '/home/owner/release/work/tree /in ro',
      '/home/owner/release/work/node /opt/node ro',
      '/home/owner/release/work/pnpm /opt/pnpm ro',
      '/home/owner/release/work/cache /cache rw',
      '/home/owner/release/work/home /home/builder rw',
      '/home/owner/release/work/varTmp /var/tmp rw',
      '/home/owner/release/out /out rw',
    ])
  })

  it('runs with a read-only root, no capabilities and only those mounts, and builds in the tree form', () => {
    const args = containerRunArgs(PLAN, containerMounts(PLAN))
    expect(args.slice(0, 7)).toEqual(['run', '--rm', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges'])
    expect(args.filter((_, index) => args[index - 1] === '--volume')).toEqual(containerMounts(PLAN).map(mount => `${mount.source}:${mount.target}:${mount.readOnly ? 'ro' : 'rw'}`))
    expect(args.filter((_, index) => args[index - 1] === '--tmpfs')).toEqual(['/tmp', '/build/system:rw,exec'])
    expect(args.join(' ')).toContain(`--tree ${CONTAINER_PATHS.tree}/tree.tar --epoch 1793981656 --native in-place --cache /cache --builder-home /home/owner --builder-name owner`)
    expect(args.some(arg => arg.startsWith('/var/run/docker') || arg.includes('docker.sock'))).toBe(false)
  })

  it('passes a layout whose mounts hold none of the keys, the state or the secrets', (test) => {
    const owner = keyHome(scratch(test))
    expect(mountProblems(containerMounts(owner), owner.home, [owner.keys, owner.state, owner.secrets])).toEqual([])
  })

  it('container-refuses-home-mount: refuses a mount that is or holds the home directory', (test) => {
    const owner = keyHome(scratch(test))
    expect(mountProblems(containerMounts({ ...owner, out: owner.home }), owner.home, [])).toEqual([expect.stringContaining('is or holds the home directory')])
    expect(mountProblems(containerMounts({ ...owner, release: join(owner.home, '..') }), owner.home, [])).toEqual([expect.stringContaining('is or holds the home directory')])
  })

  it('container-refuses-key-mount: refuses a mount that is, holds or lies inside a refused directory, through a link too', (test) => {
    const owner = keyHome(scratch(test))
    const forbidden = [owner.keys, owner.state, owner.secrets]
    expect(mountProblems(containerMounts({ ...owner, out: owner.keys }), owner.home, forbidden)).toEqual([expect.stringContaining(`is or holds ${owner.keys}`)])
    expect(mountProblems(containerMounts({ ...owner, out: join(owner.state, 'closure') }), owner.home, forbidden)).toEqual([expect.stringContaining(`lies inside ${owner.state}`)])
    const parent = join(owner.home, 'everything')
    mkdirSync(join(parent, 'secrets'), { recursive: true })
    expect(mountProblems(containerMounts({ ...owner, release: parent }), owner.home, [join(parent, 'secrets')])).toEqual([expect.stringContaining(`is or holds ${join(parent, 'secrets')}`)])
    // Only the work directory's own subdirectories are mounted, so a refused directory beside them stays unseen.
    expect(mountProblems(containerMounts({ ...owner, work: parent }), owner.home, [join(parent, 'secrets')])).toEqual([])
    const link = join(owner.home, 'release', 'looks-harmless')
    symlinkSync(owner.secrets, link)
    expect(mountProblems(containerMounts({ ...owner, out: link }), owner.home, forbidden)).toEqual([expect.stringContaining(`is or holds ${owner.secrets}`)])
  })
})

describe('build-closure.ts\'s tree form', () => {
  it('takes the tree, the committer time and the full commit id together', () => {
    expect(treeRequest(undefined, undefined, 'HEAD')).toBeUndefined()
    expect(treeRequest('/in/tree.tar', '1793981656', 'a'.repeat(40))).toEqual({ archive: '/in/tree.tar', epoch: 1_793_981_656 })
  })

  it('refuses one without the other, an epoch that is not whole seconds, and a short or symbolic commit', () => {
    expect(() => treeRequest('/in/tree.tar', undefined, 'a'.repeat(40))).toThrow('pass --tree and --epoch together')
    expect(() => treeRequest(undefined, '1', 'a'.repeat(40))).toThrow('pass --tree and --epoch together')
    expect(() => treeRequest('/in/tree.tar', '1.5', 'a'.repeat(40))).toThrow('committer time in seconds')
    expect(() => treeRequest('/in/tree.tar', '1793981656', 'HEAD')).toThrow('the commit\'s full id')
    expect(() => treeRequest('/in/tree.tar', '1793981656', 'abc1234')).toThrow('the commit\'s full id')
  })
})

describe('the builder the home-path gate looks for', () => {
  it('is the host account named on the command line inside a container, and this account otherwise', () => {
    expect(builderIdentity('/home/owner', 'owner')).toEqual({ home: '/home/owner', username: 'owner' })
    expect(builderIdentity(undefined, undefined).username).not.toBe('')
  })

  it('refuses one name without the other, and a value that is not a path or a user name', () => {
    expect(() => builderIdentity('/home/owner', undefined)).toThrow('together')
    expect(() => builderIdentity(undefined, 'owner')).toThrow('together')
    expect(() => builderIdentity('home/owner', 'owner')).toThrow('an absolute path')
    expect(() => builderIdentity('/home/owner', 'a b')).toThrow('a user name')
  })
})

describe('the in-place native compile', () => {
  const recipe = readRecipe()
  const platform = process.arch === 'arm64' ? 'linux-arm64' : 'linux-x64'
  const other = platform === 'linux-x64' ? 'linux-arm64' : 'linux-x64'
  const source = (test: Parameters<typeof scratch>[0]): string => {
    const root = scratch(test)
    for (const each of ['linux-x64', 'linux-arm64']) mkdirSync(join(root, 'native/system/packages', each), { recursive: true })
    return root
  }

  it('in-place-refuses-other-image: refuses to compile where the packages are not the pinned builder image\'s', async (test) => {
    const exec = (command: string) => ({ status: 0, stdout: command === 'dpkg-query' ? 'gcc=4:13.2.0-1\n' : `v${recipe.toolchain.node.version}\n`, stderr: '' })
    await expect(compileNativeInPlace({ toolchain: recipe.toolchain, source: source(test), platforms: [platform], epoch: 1, exec })).rejects.toThrow('this container is not the pinned builder image')
  })

  it('refuses a Node at the mount point that is not the pinned one', async (test) => {
    const installed = recipe.toolchain.native.builder.packages.join('\n')
    const exec = (command: string) => ({ status: 0, stdout: command === 'dpkg-query' ? `${installed}\n` : 'v20.0.0\n', stderr: '' })
    await expect(compileNativeInPlace({ toolchain: recipe.toolchain, source: source(test), platforms: [platform], epoch: 1, exec })).rejects.toThrow(`but toolchain.json pins v${recipe.toolchain.node.version}`)
  })

  it('refuses a platform that is not this computer\'s', async (test) => {
    const exec = () => { throw new Error('nothing runs') }
    await expect(compileNativeInPlace({ toolchain: recipe.toolchain, source: source(test), platforms: [other], epoch: 1, exec })).rejects.toThrow(`builds only this computer's platform, ${platform}, not ${other}`)
  })
})
