import { readFileSync, realpathSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync, gzipSync } from 'node:zlib'
import { shippedPackages } from '@delorun/release/closure/shipped-packages'
import { describe, expect, it } from 'vitest'
import { REGISTRY_FIXTURES, REGISTRY_PACKAGES, readRegistryTarball, readTarball, tarballIntegrity } from '../src/fixtures/registry-packages.ts'

/** The repository root. */
const ROOT = realpathSync(fileURLToPath(new URL('../../../../', import.meta.url)))

/** The manifest fields the release-reach spec reads. */
interface Manifest {
  readonly name?: string
  readonly dependencies?: Readonly<Record<string, string>>
  readonly optionalDependencies?: Readonly<Record<string, string>>
}

/** The specifiers of a dependency on another package of the repository. */
const LOCAL_SPECIFIER = /^(workspace|link|file):/u

/**
 * The repository's packages a production install of the package in `root` reaches through `workspace:`, `link:` and
 * `file:` dependencies, each found through the link pnpm makes in the depending package's `node_modules`.
 * @param root - the starting package's repository-relative directory.
 * @returns each package reached, `root` included, by its repository-relative directory, with the external names
 * declared along the way.
 */
function reachedFrom(root: string): { readonly dirs: ReadonlySet<string>, readonly externals: ReadonlySet<string> } {
  const dirs = new Set<string>()
  const externals = new Set<string>()
  const queue = [root]
  for (let dir = queue.shift(); dir !== undefined; dir = queue.shift()) {
    if (dirs.has(dir)) continue
    dirs.add(dir)
    const manifest = JSON.parse(readFileSync(join(ROOT, dir, 'package.json'), 'utf8')) as Manifest
    for (const [name, specifier] of Object.entries({ ...manifest.dependencies, ...manifest.optionalDependencies })) {
      if (LOCAL_SPECIFIER.test(specifier)) queue.push(relative(ROOT, realpathSync(join(ROOT, dir, 'node_modules', name))))
      else externals.add(name)
    }
  }
  return { dirs, externals }
}

/** One entry of a synthetic tarball. */
interface TarEntry {
  readonly name: string
  readonly prefix?: string
  readonly type?: string
  readonly data?: string
  /** The size field's text, when it is not the data's octal length. */
  readonly size?: string
}

/**
 * A gzipped ustar tarball of synthetic entries, with correct checksums.
 * @param entries - the entries.
 * @returns the tarball.
 */
function syntheticTarball(entries: readonly TarEntry[]): Buffer {
  const blocks = entries.flatMap(entry => {
    const data = Buffer.from(entry.data ?? '')
    const header = Buffer.alloc(512)
    header.write(entry.name, 0)
    header.write('0000644\0', 100)
    header.write(entry.size ?? `${data.length.toString(8).padStart(11, '0')}\0`, 124)
    header.write(entry.type ?? '0', 156)
    header.write('ustar\u000000', 257)
    header.write(entry.prefix ?? '', 345)
    header.fill(0x20, 148, 156)
    let sum = 0
    for (const byte of header) sum += byte
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148)
    return [header, Buffer.concat([data, Buffer.alloc((512 - (data.length % 512)) % 512)])]
  })
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]))
}

describe('reading a tarball', () => {
  it('joins a header\'s prefix and name, and leaves out directories and links', () => {
    const files = readTarball(syntheticTarball([
      { name: 'package/', type: '5' },
      { name: 'index.js', prefix: 'package', data: 'export {}\n' },
      { name: 'package/link.js', type: '2' },
    ]))
    expect([...files.keys()]).toEqual(['package/index.js'])
    expect(files.get('package/index.js')?.toString('utf8')).toBe('export {}\n')
  })

  it('refuses a size that is negative or not octal, rather than looping or reading in part', () => {
    expect(() => readTarball(syntheticTarball([{ name: 'package/a', size: '-1000\0' }]))).toThrow(/size that is not an octal number/u)
    expect(() => readTarball(syntheticTarball([{ name: 'package/a', size: '9z\0' }]))).toThrow(/size that is not an octal number/u)
  })

  it('refuses an entry that runs past the end of the archive', () => {
    expect(() => readTarball(syntheticTarball([{ name: 'package/a', size: '00000077777\0' }]))).toThrow(/runs past the end/u)
  })

  it('refuses a header whose checksum is wrong, a header that is not ustar, and an extended header', () => {
    const tar = gunzipSync(syntheticTarball([{ name: 'package/a', data: 'a' }]))
    const damaged = Buffer.from(tar)
    damaged[0] = 0x71
    expect(() => readTarball(gzipSync(damaged))).toThrow(/fails its checksum/u)
    const plain = Buffer.from(tar)
    plain.write('xxxxx', 257)
    expect(() => readTarball(gzipSync(plain))).toThrow(/not a ustar header/u)
    expect(() => readTarball(syntheticTarball([{ name: 'PaxHeader', type: 'x', data: '30 path=package/long-name.js\n' }]))).toThrow(/extended header/u)
  })
})

describe.each(REGISTRY_PACKAGES)('the vendored package $name@$version', registryPackage => {
  const tarball = readRegistryTarball(registryPackage)
  /** The tarball's files, unpacked in the spec that reads them so a damaged tarball fails there. */
  const files = (): ReadonlyMap<string, Buffer> => readTarball(tarball)
  /** The tarball's manifest. */
  const manifest = (): Record<string, unknown> => JSON.parse(files().get('package/package.json')?.toString('utf8') ?? '{}') as Record<string, unknown>

  it('is the tarball the npm registry serves, byte for byte', () => {
    expect(tarballIntegrity(tarball)).toBe(registryPackage.integrity)
  })

  it('is the package and licence it is recorded as', () => {
    expect(manifest()).toMatchObject({ name: registryPackage.name, version: registryPackage.version, license: registryPackage.licence })
  })

  it('needs no other package and runs nothing when installed', () => {
    const { dependencies, optionalDependencies, scripts } = manifest()
    expect(dependencies ?? {}).toEqual({})
    expect(optionalDependencies ?? {}).toEqual({})
    for (const hook of ['preinstall', 'install', 'postinstall', 'prepare']) expect((scripts ?? {}) as Record<string, unknown>).not.toHaveProperty(hook)
    expect(files().has('package/binding.gyp')).toBe(false)
  })

  it('leaves only Host packages to its peers, and bundles none', () => {
    const { peerDependencies, bundleDependencies, bundledDependencies } = manifest()
    const peers = Object.keys((peerDependencies ?? {}) as Record<string, string>)
    expect(peers.filter(name => !name.startsWith('@deepseek-ai/'))).toEqual([])
    expect(bundleDependencies ?? bundledDependencies ?? []).toEqual([])
  })

  it('has its own licence file beside it, and no NOTICE', () => {
    const unpacked = files()
    expect(readFileSync(join(REGISTRY_FIXTURES, registryPackage.licenceFile))).toEqual(unpacked.get(registryPackage.licenceInTarball))
    expect([...unpacked.keys()].filter(path => /(^|\/)notice[^/]*$/iu.test(path))).toEqual([])
  })
})

describe('the vendored packages', () => {
  it('are never shipped: the release closure reaches neither the shake package nor a vendored package', () => {
    const recipe = JSON.parse(readFileSync(join(ROOT, 'delorun/apps/release/closure.json'), 'utf8')) as { readonly deployRoot: string }
    const root = 'delorun/apps/runtime-closure'
    expect((JSON.parse(readFileSync(join(ROOT, root, 'package.json'), 'utf8')) as Manifest).name).toBe(recipe.deployRoot)
    const { dirs, externals } = reachedFrom(root)
    expect(dirs.has('delorun/apps/cli')).toBe(true)
    expect(dirs.has('delorun/apps/shake')).toBe(false)
    for (const { name } of REGISTRY_PACKAGES) expect(externals.has(name)).toBe(false)
  })

  it('are in no list of the packages a release ships, which the third-party notices are made from', () => {
    const names = new Set(REGISTRY_PACKAGES.map(({ name }) => name))
    const shipped = shippedPackages(ROOT, names)
    expect(shipped.length).toBeGreaterThan(100)
    expect(shipped.filter(({ name }) => names.has(name))).toEqual([])
  })
})
