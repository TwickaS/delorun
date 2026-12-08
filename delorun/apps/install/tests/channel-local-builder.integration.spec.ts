/**
 * A production channel and a release built and signed by `local-release.ts`: installed only while it is a 0.x or 1.x
 * release under a chain that holds the pinned release root, root 3, which its own root key signs (A760). A 2.x release,
 * another root identity, a release under the retired preview roots, a root that does not chain from root 3 and a bad
 * signature or digest all refuse. The channel's one refusal site serves resolve, newest and the update-from-a-folder
 * path, which `productionRoot` selects.
 */
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { RELEASE_METADATA_ORIGIN } from '@delorun/contract-release-manifest'
import { RELEASE_ROOT } from '@delorun/release-formats/sign/pinned-roots'
import { LOCAL_RELEASE_BUILDER } from '@delorun/release-formats/sign/schemas'
import { Downloader } from '../src/download.ts'
import { isInstallError, type InstallError } from '../src/errors.ts'
import { LauncherChannel, type ReleaseSource } from '../src/channel.ts'
import { writeStoredRootChain, writeStoredTimestamp, writeTrustedRoot } from '../src/state.ts'
import { envelope, fixtureKeys, fixtureRelease, logService, nextRoot, NOW, releasePaths, sha256, type Fixture, type FixtureOptions } from './support.ts'

let homes: string[] = []

afterEach(async () => {
  await Promise.all(homes.map(home => rm(home, { recursive: true, force: true })))
  homes = []
})

/**
 * A channel over contract C2's production publication, answered from a map of paths, so it fetches as a production
 * launcher does without a network.
 * @param fixture - the release the publication serves.
 * @param change - the extra files served and the options the channel gets.
 * @returns the channel.
 */
async function production(fixture: Fixture, change: { readonly extra?: ReadonlyMap<string, Buffer>, readonly pinnedRoots?: readonly string[], readonly roots?: readonly Uint8Array[], readonly productionRoot?: boolean, readonly source?: ReleaseSource, readonly home?: string } = {}): Promise<LauncherChannel> {
  const files = releasePaths(fixture)
  for (const [path, bytes] of change.extra ?? []) files.set(path, bytes)
  const served: typeof globalThis.fetch = async (input) => {
    const bytes = files.get(new URL(input instanceof Request ? input.url : String(input)).pathname)
    return bytes === undefined ? new Response(null, { status: 404 }) : new Response(new Uint8Array(bytes), { status: 200 })
  }
  const home = change.home ?? await mkdtemp(join(tmpdir(), 'delorun-install-local-builder-'))
  homes.push(home)
  const source = change.source ?? { metadata: RELEASE_METADATA_ORIGIN, files: (version: string, name: string) => `${RELEASE_METADATA_ORIGIN}/releases/${version}/${name}` }
  const origin = new URL(source.metadata)
  return new LauncherChannel({
    home,
    platform: fixture.platform,
    roots: change.roots ?? fixture.roots,
    channel: 'stable',
    log: logService(fixture.checkpoint),
    source,
    ...change.productionRoot === undefined ? {} : { productionRoot: change.productionRoot },
    ...change.pinnedRoots === undefined ? {} : { pinnedRoots: change.pinnedRoots },
    downloader: new Downloader({ fetch: served, hosts: { scheme: origin.protocol, hosts: [origin.hostname], maxRedirects: 0 } }),
    now: () => NOW * 1000,
  })
}

/**
 * A local release under a root 3 that its own root key signs, as the key ceremony's root is.
 * @param options - what the release changes.
 * @returns the fixture.
 */
function local(options: FixtureOptions = {}): Promise<Fixture> {
  return fixtureRelease({ builder: LOCAL_RELEASE_BUILDER, rootVersion: 3, version: '0.5.0', ...options })
}

/**
 * The failure of a step.
 * @param step - the pending step.
 * @returns its `INSTALL_VERIFY_FAILED` refusal.
 */
async function refused(step: Promise<unknown>): Promise<InstallError> {
  const error: unknown = await step.then(() => undefined, (failure: unknown) => failure)
  expect(isInstallError(error, 'INSTALL_VERIFY_FAILED'), error instanceof Error ? error.message : String(error)).toBe(true)
  return error as InstallError
}

/**
 * The pinned release root for a fixture: its own root 3, standing in for the published digest.
 * @param fixture - the release.
 * @returns the digests the channel accepts as the pinned root.
 */
function pinOf(fixture: Fixture): readonly string[] {
  return [sha256(fixture.roots[0]!)]
}

/**
 * A new, empty staging directory for a fill.
 * @returns its path.
 */
async function staging(): Promise<string> {
  const parent = await mkdtemp(join(tmpdir(), 'delorun-install-local-builder-staging-'))
  homes.push(parent)
  const directory = join(parent, '0123456789abcdef')
  await mkdir(directory, { mode: 0o700 })
  return directory
}

describe('a production channel and a release signed under the pinned release root', () => {
  it('installs a 0.x release under root 3, through resolve and newest', async () => {
    const fixture = await local()
    expect(fixture.rootMetadata.version).toBe(3)
    expect(String((await (await production(fixture, { pinnedRoots: pinOf(fixture) })).resolve()).version)).toBe('0.5.0')
    expect(String((await (await production(fixture, { pinnedRoots: pinOf(fixture) })).newest()).manifest.version)).toBe('0.5.0')
  })

  it.each(['1.0.0', '1.0.0-rc.1'])('installs release %s under root 3', async (version) => {
    const fixture = await local({ version })
    expect(String((await (await production(fixture, { pinnedRoots: pinOf(fixture) })).resolve()).version)).toBe(version)
  })

  it('installs the same release from a folder whose roots are production roots', async () => {
    const fixture = await local()
    const channel = await production(fixture, { pinnedRoots: pinOf(fixture), productionRoot: true, source: { metadata: 'http://folder.test', files: (version, name) => `http://folder.test/releases/${version}/${name}` } })
    expect(String((await channel.resolve()).version)).toBe('0.5.0')
  })

  it('refuses a release under a root whose digest is not the pinned release root, as the launcher\'s own pin does for a throwaway root', async () => {
    const fixture = await local()
    expect(pinOf(fixture)).not.toContain(RELEASE_ROOT.sha256)
    for (const channel of [await production(fixture), await production(fixture, { pinnedRoots: [RELEASE_ROOT.sha256] })]) {
      const error = await refused(channel.resolve())
      expect(error.detail).toContain(`names the builder "${LOCAL_RELEASE_BUILDER}"`)
      expect(error.detail).toContain('only while it is a 0.x or 1.x release, not a nightly, under a root chain that holds the release root this launcher pins')
    }
  })

  it.each(['2.0.0', '2.3.4'])('refuses release %s under root 3, through resolve and newest', async (version) => {
    const fixture = await local({ version })
    const error = await refused((await production(fixture, { pinnedRoots: pinOf(fixture) })).resolve())
    expect(error.detail).toContain(`names the builder "${LOCAL_RELEASE_BUILDER}"`)
    await refused((await production(fixture, { pinnedRoots: pinOf(fixture) })).newest())
  })

  it('new-root-refuses-preview-release: a launcher that ships root 3 refuses a release signed under a preview root 2 the channel still serves', async () => {
    const launcher = await local()
    const previewKeys = fixtureKeys()
    const preview = await fixtureRelease({ builder: LOCAL_RELEASE_BUILDER, version: '0.1.0-preview.4', keys: previewKeys })
    const two = nextRoot(preview.rootMetadata, previewKeys, [previewKeys.root])
    const timestamp = envelope({ ...preview.timestamp, root: { version: 2, sha256: sha256(two) } }, [previewKeys.timestamp])
    const extra = new Map([['/timestamp.json', timestamp], ['/root/2.root.json', two]])
    // The preview channel as it stands, with the preview release's own pin: the launcher still walks from root 3 only.
    for (const pinned of [pinOf(launcher), [sha256(preview.roots[0]!)], [sha256(two)]]) {
      const error = await refused((await production(preview, { extra, roots: launcher.roots, pinnedRoots: pinned })).resolve())
      expect(error.detail).toContain('the timestamp names root 2, older than root 3, which this home trusts')
    }
    // A preview root's timestamp moved past root 3's number still names a root that root 3 never signed.
    const forward = envelope({ ...preview.timestamp, root: { version: 4, sha256: sha256(two) } }, [previewKeys.timestamp])
    const error = await refused((await production(preview, { extra: new Map([['/timestamp.json', forward], ['/root/4.root.json', two]]), roots: launcher.roots, pinnedRoots: pinOf(launcher) })).resolve())
    expect(error.detail).toContain('root 4 does not follow root 3')
  })

  it('new-root-refuses-unchained-root: refuses a root 4 that root 3\'s root key did not sign, and a release that preview keys signed under root 3\'s number', async () => {
    const fixture = await local()
    const stranger = fixtureKeys()
    const forged = nextRoot(fixture.rootMetadata, stranger, [stranger.root])
    const timestamp = envelope({ ...fixture.timestamp, root: { version: 4, sha256: sha256(forged) } }, [stranger.timestamp])
    const error = await refused((await production(fixture, { extra: new Map([['/timestamp.json', timestamp], ['/root/4.root.json', forged]]), pinnedRoots: pinOf(fixture) })).resolve())
    expect(error.detail).toContain('root 4 does not follow root 3')
    // A manifest that a preview targets key signed fails root 3's targets threshold before the builder is read.
    const signedByPreview = await local({ manifestSigners: [fixtureKeys().targets], keys: fixture.keys })
    const refusal = await refused((await production(signedByPreview, { pinnedRoots: pinOf(signedByPreview) })).resolve())
    expect(refusal.detail).not.toContain('names the builder')
  })

  it('allows a release under a later root that root 3 signed, also once the home stored that root', async () => {
    const fixture = await local()
    const four = nextRoot(fixture.rootMetadata, fixture.keys, [fixture.keys.root])
    const timestamp = envelope({ ...fixture.timestamp, root: { version: 4, sha256: sha256(four) } }, [fixture.keys.timestamp])
    const extra = new Map([['/timestamp.json', timestamp], ['/root/4.root.json', four]])
    expect(String((await (await production(fixture, { extra, pinnedRoots: pinOf(fixture) })).resolve()).version)).toBe('0.5.0')
    // A home that adopted root 4 walks from the launcher's shipped root 3 through its stored chain, so the pin is still in the walk.
    const home = await mkdtemp(join(tmpdir(), 'delorun-install-local-builder-'))
    await writeTrustedRoot(home, four)
    await writeStoredRootChain(home, [fixture.roots[0]!, four])
    expect(String((await (await production(fixture, { extra, pinnedRoots: pinOf(fixture), home })).resolve()).version)).toBe('0.5.0')
  })

  it('refuses a release from a launcher whose shipped root 3 is another root 3 than the channel\'s, though both are signed and numbered alike', async () => {
    const fixture = await local()
    const other = await local()
    const error = await refused((await production(fixture, { roots: other.roots, pinnedRoots: pinOf(other) })).resolve())
    expect(error.detail).not.toContain('names the builder')
  })

  it('still refuses a local release a stranger signed, before the builder is read', async () => {
    const fixture = await local({ manifestSigners: [fixtureKeys().targets] })
    const error = await refused((await production(fixture, { pinnedRoots: pinOf(fixture) })).resolve())
    expect(error.detail).not.toContain('names the builder')
  })

  it('still refuses a local release whose manifest bytes are not the timestamp\'s digest', async () => {
    const fixture = await local()
    const tampered = Buffer.from(fixture.manifestBytes)
    tampered[tampered.length - 2] = tampered[tampered.length - 2] === 0x20 ? 0x21 : 0x20
    const extra = new Map([[`/releases/${fixture.manifest.version}/delorun-${fixture.manifest.version}.manifest.json`, tampered]])
    const error = await refused((await production(fixture, { extra, pinnedRoots: pinOf(fixture) })).resolve())
    expect(error.detail).not.toContain('names the builder')
  })

  it('new-root-refuses-tampered-target: refuses a runtime archive whose bytes are not the ones the manifest signed, before it is extracted', async () => {
    const fixture = await local()
    const name = String(fixture.manifest.version)
    const tampered = Buffer.from(fixture.archive)
    tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0xff
    const channel = await production(fixture, { extra: new Map([[`/releases/${name}/delorun-${name}-${fixture.platform}.tar.gz`, tampered]]), pinnedRoots: pinOf(fixture) })
    const release = await channel.resolve()
    const directory = await staging()
    const error = await refused(channel.fill(release, directory))
    expect(error.source).toContain('.tar.gz')
    await expect(readdir(directory)).resolves.toEqual([])
  })
})

describe('a home a 0.1.0 preview installed, repaired by a launcher that ships root 3', () => {
  /**
   * A home as a preview left it: its own root and the last timestamp it verified, at `version`.
   * @param version - the stored timestamp's version.
   * @returns the home.
   */
  async function previewHome(version: number): Promise<string> {
    const preview = await fixtureRelease({ version: '0.1.0', timestampVersion: version })
    const home = await mkdtemp(join(tmpdir(), 'delorun-install-preview-home-'))
    homes.push(home)
    await writeTrustedRoot(home, preview.roots[0]!)
    await writeStoredTimestamp(home, preview.timestampBytes)
    return home
  }

  it('installs 0.5.0 under root 3 when its first timestamp follows the preview\'s, as the floor makes it', async () => {
    const fixture = await local({ timestampVersion: 41 })
    const channel = await production(fixture, { pinnedRoots: pinOf(fixture), home: await previewHome(40) })
    expect(String((await channel.resolve()).version)).toBe('0.5.0')
  })

  it('repair-needs-timestamp-floor: refuses 0.5.0 when its first timestamp is below the preview\'s stored one, as without the floor', async () => {
    const fixture = await local({ timestampVersion: 1 })
    const channel = await production(fixture, { pinnedRoots: pinOf(fixture), home: await previewHome(40) })
    const error: unknown = await channel.resolve().then(() => undefined, (failure: unknown) => failure)
    expect(isInstallError(error), error instanceof Error ? error.message : String(error)).toBe(true)
    expect((error as Error).message).toMatch(/40/u)
  })
})
