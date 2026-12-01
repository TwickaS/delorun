/**
 * The third-party packages the shake test's stand-in npm registry serves, vendored unmodified under
 * `fixtures/registry/`: each package's tarball byte for byte as the npm registry serves it, and the licence file the
 * tarball carries beside it. Together they are each package's whole production dependency closure, so an install from
 * the stand-in needs nothing else. They are test fixtures: no release reaches the shake package, so none of them ships.
 *
 * A tarball is read here without unpacking it to disk: {@link readTarball} returns its regular files, and
 * {@link tarballIntegrity} the Subresource Integrity string npm records for it.
 *
 * @module @delorun/shake/fixtures/registry-packages
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'

/** The folder that holds the vendored tarballs and their licence files. */
export const REGISTRY_FIXTURES = fileURLToPath(new URL('../../fixtures/registry/', import.meta.url))

/** One vendored package. */
export interface RegistryPackage {
  /** The package's name. */
  readonly name: string
  /** The version vendored. */
  readonly version: string
  /** The licence its manifest declares, as an SPDX expression. */
  readonly licence: string
  /** Where the npm registry serves the tarball. */
  readonly source: string
  /**
   * When the npm registry says the version was published (its `time` entry), which a stand-in serves too: pnpm skips
   * a version published less than a day ago, and Delorun's install check reads the time.
   */
  readonly published: string
  /** The tarball's `dist.integrity` in the npm registry. */
  readonly integrity: string
  /** The tarball's file name in {@link REGISTRY_FIXTURES}. */
  readonly tarball: string
  /** The licence file's name in {@link REGISTRY_FIXTURES}, copied from the tarball. */
  readonly licenceFile: string
  /** The licence file's path inside the tarball. */
  readonly licenceInTarball: string
}

/**
 * The vendored packages. `deep-view` is a DeepSeek Harness 0.2.2 plugin with a tool the model calls (`show_view`) and a
 * client half that shows its card in the studio. It has no dependencies and no install scripts; its peers are packages
 * the Host provides, which a Delorun profile never installs (`autoInstallPeers: false`). It carries no NOTICE file.
 */
export const REGISTRY_PACKAGES: readonly RegistryPackage[] = [
  {
    name: 'deep-view',
    version: '0.1.2',
    licence: 'Apache-2.0',
    source: 'https://registry.npmjs.org/deep-view/-/deep-view-0.1.2.tgz',
    published: '2026-11-05T06:16:48.223Z',
    integrity: 'sha512-hOOWWAcdqtQ0M1/+Dg7vfE+qDhqaTcrao+3jwsWQskCJjVSl8NN7stfvPLP9pnNK5nrW3fLTxWTNMdK1hiFdcQ==',
    tarball: 'deep-view-0.1.2.tgz',
    licenceFile: 'deep-view-0.1.2.LICENSE',
    licenceInTarball: 'package/LICENSE',
  },
]

/**
 * A vendored package's tarball, as bytes.
 * @param registryPackage - the package.
 * @returns the tarball.
 */
export function readRegistryTarball(registryPackage: RegistryPackage): Buffer {
  return readFileSync(join(REGISTRY_FIXTURES, registryPackage.tarball))
}

/**
 * The Subresource Integrity string npm records for a tarball: `sha512-` and the base64 SHA-512 digest.
 * @param tarball - the tarball's bytes.
 * @returns the integrity string.
 */
export function tarballIntegrity(tarball: Buffer): string {
  return `sha512-${createHash('sha512').update(tarball).digest('base64')}`
}

/** The size of a tar block, which a header fills and an entry's data is padded to. */
const BLOCK = 512

/** The entry types whose data names a later entry's path or attributes, which this reader does not read. */
const EXTENDED_TYPES = new Set(['x', 'g', 'L', 'K'])

/**
 * The regular files of a gzipped ustar tarball, by path. A path joins the header's prefix and name, as `npm pack`
 * writes them; directories and links are left out. A tarball that is not plain ustar, whose header checksum or size is
 * wrong, or whose entry runs past its end, is refused rather than read in part.
 * @param tarball - the tarball's bytes.
 * @returns each regular file's contents by its path.
 * @throws Error when the tarball is not a plain ustar archive this reader can read whole.
 */
export function readTarball(tarball: Buffer): ReadonlyMap<string, Buffer> {
  const tar = gunzipSync(tarball)
  const files = new Map<string, Buffer>()
  let offset = 0
  while (offset + BLOCK <= tar.length) {
    const header = tar.subarray(offset, offset + BLOCK)
    if (header.every(byte => byte === 0)) break
    const field = (start: number, length: number): string => header.subarray(start, start + length).toString('utf8').replace(/\0.*$/su, '')
    const octal = (start: number, length: number, what: string): number => {
      const text = field(start, length).trim()
      if (!/^[0-7]+$/u.test(text)) throw new Error(`the tarball's header at byte ${offset} has a ${what} that is not an octal number`)
      return Number.parseInt(text, 8)
    }
    if (!field(257, 6).startsWith('ustar')) throw new Error(`the tarball's header at byte ${offset} is not a ustar header`)
    let sum = 0
    for (let index = 0; index < BLOCK; index++) sum += index >= 148 && index < 156 ? 0x20 : header[index]!
    if (octal(148, 8, 'checksum') !== sum) throw new Error(`the tarball's header at byte ${offset} fails its checksum`)
    const size = octal(124, 12, 'size')
    const type = field(156, 1)
    const prefix = field(345, 155)
    const name = prefix === '' ? field(0, 100) : `${prefix}/${field(0, 100)}`
    if (EXTENDED_TYPES.has(type)) throw new Error(`the tarball's entry ${name} is an extended header, which this reader does not read`)
    const start = offset + BLOCK
    if (start + size > tar.length) throw new Error(`the tarball's entry ${name} runs past the end of the archive`)
    if (type === '0' || type === '') files.set(name, Buffer.from(tar.subarray(start, start + size)))
    offset = start + Math.ceil(size / BLOCK) * BLOCK
  }
  return files
}
