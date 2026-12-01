import { afterEach, describe, expect, it } from 'vitest'
import { REGISTRY_PACKAGES, tarballIntegrity } from '../src/fixtures/registry-packages.ts'
import { metadataPath, startRegistry, tarballPath, type StandInRegistry } from '../src/standins/registry.ts'

/** The Accept header pnpm sends for a package's metadata. */
const PNPM_ACCEPT = 'application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8, */*'

const running: StandInRegistry[] = []
afterEach(async () => {
  await Promise.all(running.splice(0).map(registry => registry.close()))
})

/**
 * Start a stand-in serving every vendored package.
 * @returns the stand-in.
 */
async function started(): Promise<StandInRegistry> {
  const registry = await startRegistry()
  running.push(registry)
  return registry
}

describe('the stand-in npm registry', () => {
  const [plugin] = REGISTRY_PACKAGES

  it('serves a package\'s metadata as the npm registry shapes it, with its publish time and its tarball here', async () => {
    const registry = await started()
    const response = await fetch(new URL(plugin!.name, registry.url), { headers: { accept: PNPM_ACCEPT } })
    expect(response.status).toBe(200)
    const document = await response.json() as { name: string, 'dist-tags': Record<string, string>, versions: Record<string, Record<string, unknown>>, time: Record<string, string> }
    expect(document.name).toBe(plugin!.name)
    expect(document['dist-tags']).toEqual({ latest: plugin!.version })
    expect(document.time[plugin!.version]).toBe(plugin!.published)
    const version = document.versions[plugin!.version]!
    expect(version).toMatchObject({ name: plugin!.name, version: plugin!.version, license: plugin!.licence })
    expect(version.dist).toMatchObject({ tarball: `${registry.url.slice(0, -1)}${tarballPath(plugin!)}`, integrity: plugin!.integrity })
  })

  it('serves the tarball byte for byte at its canonical path', async () => {
    const registry = await started()
    const response = await fetch(new URL(tarballPath(plugin!).slice(1), registry.url))
    expect(response.status).toBe(200)
    expect(tarballIntegrity(Buffer.from(await response.arrayBuffer()))).toBe(plugin!.integrity)
    expect(registry.misses()).toEqual([])
  })

  it('answers anything else with a 404 and records it', async () => {
    const registry = await started()
    const other = await fetch(new URL('left-pad', registry.url))
    const advisories = await fetch(new URL('-/npm/v1/security/advisories/bulk', registry.url), { method: 'POST', body: '{"deep-view":["0.1.2"]}' })
    const otherVersion = await fetch(new URL(`${plugin!.name}/-/${plugin!.name}-9.9.9.tgz`, registry.url))
    expect([other.status, advisories.status, otherVersion.status]).toEqual([404, 404, 404])
    expect(registry.misses().map(({ method, path }) => `${method} ${path}`)).toEqual([
      'GET /left-pad',
      'POST /-/npm/v1/security/advisories/bulk',
      `GET /${plugin!.name}/-/${plugin!.name}-9.9.9.tgz`,
    ])
  })

  it('answers a HEAD without a body, matches a name in any case, and ignores a query string', async () => {
    const registry = await started()
    const head = await fetch(new URL(tarballPath(plugin!).slice(1), registry.url), { method: 'HEAD' })
    expect(head.status).toBe(200)
    expect((await head.arrayBuffer()).byteLength).toBe(0)
    expect((await fetch(new URL(plugin!.name.toUpperCase(), registry.url))).status).toBe(200)
    expect((await fetch(new URL(`${plugin!.name}?write=true`, registry.url))).status).toBe(200)
    expect(registry.requests.map(({ method, path, status }) => `${method} ${path} ${String(status)}`)).toEqual([
      `HEAD ${tarballPath(plugin!)} 200`,
      `GET /${plugin!.name.toUpperCase()} 200`,
      `GET /${plugin!.name}?write=true 200`,
    ])
  })

  it('encodes a scoped name\'s slash in the metadata path, as pnpm asks for it', () => {
    expect(metadataPath('@scope/name')).toBe('/@scope%2fname')
    expect(metadataPath('deep-view')).toBe('/deep-view')
  })
})
