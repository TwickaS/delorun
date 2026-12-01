/**
 * The stand-in npm registry: a loopback server that serves the vendored packages of `fixtures/registry/` and nothing
 * else, so a scenario installs a real published plugin with `--registry=<url>` inside the shake test's loopback-only
 * namespace. It answers a package's metadata at `/<name>` (scoped names as `/@scope%2fname`) and each tarball at the
 * canonical `/<name>/-/<file>.tgz`, which pnpm leaves out of the lockfile as it does for the npm registry; a query
 * string is ignored. Every request that reaches it is recorded with its answer, and anything else gets a 404, so a
 * scenario that finds no 404 knows that no request reaching the stand-in asked for more than the vendored closure. A
 * request to any other address fails in the loopback-only namespace without reaching it.
 *
 * A package's metadata is its tarball's own `package.json` with the `dist` and `time` the npm registry gives it: its
 * integrity, the stand-in's tarball URL and the registry's publish time, which pnpm compares with its minimum release
 * age.
 *
 * @module @delorun/shake/standins/registry
 */
import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { readRegistryTarball, readTarball, REGISTRY_PACKAGES, type RegistryPackage } from '../fixtures/registry-packages.ts'

/** One request the stand-in answered. */
export interface RegistryRequest {
  readonly method: string
  /** The request's path, as sent. */
  readonly path: string
  /** The HTTP status it got. */
  readonly status: number
}

/** A running stand-in registry. */
export interface StandInRegistry {
  /** The value for `--registry`: the origin with a trailing slash. */
  readonly url: string
  /** Every request, in arrival order. */
  readonly requests: readonly RegistryRequest[]
  /**
   * The requests it answered with anything but 200.
   * @returns them, in arrival order.
   */
  misses(): readonly RegistryRequest[]
  /**
   * Stop the server and close open connections.
   * @returns when it stopped.
   */
  close(): Promise<void>
}

/** One package as the stand-in serves it. */
interface Served {
  readonly registryPackage: RegistryPackage
  readonly tarball: Buffer
  readonly manifest: Readonly<Record<string, unknown>>
}

/**
 * The path a package's metadata is served at, as pnpm asks for it: a scoped name's slash is encoded.
 * @param name - the package's name.
 * @returns the path, with its leading slash.
 */
export function metadataPath(name: string): string {
  return `/${name.replace('/', '%2f')}`
}

/**
 * The canonical path of a package's tarball.
 * @param registryPackage - the package.
 * @returns the path, with its leading slash.
 */
export function tarballPath(registryPackage: RegistryPackage): string {
  const base = registryPackage.name.split('/').at(-1)!
  return `/${registryPackage.name}/-/${base}-${registryPackage.version}.tgz`
}

/**
 * A package's metadata document, as the npm registry shapes one.
 * @param served - the package.
 * @param origin - the stand-in's origin, without a trailing slash.
 * @returns the document.
 */
export function packument(served: Served, origin: string): Record<string, unknown> {
  const { registryPackage, tarball, manifest } = served
  const { version, published } = registryPackage
  return {
    'name': registryPackage.name,
    'dist-tags': { latest: version },
    'versions': {
      [version]: {
        ...manifest,
        dist: {
          tarball: `${origin}${tarballPath(registryPackage)}`,
          integrity: registryPackage.integrity,
          shasum: createHash('sha1').update(tarball).digest('hex'),
        },
      },
    },
    'time': { created: published, modified: published, [version]: published },
    'modified': published,
  }
}

/**
 * Read the vendored packages as the stand-in serves them.
 * @param packages - the packages.
 * @returns each with its tarball and its tarball's manifest.
 * @throws Error when a tarball has no `package/package.json`.
 */
function readServed(packages: readonly RegistryPackage[]): readonly Served[] {
  return packages.map(registryPackage => {
    const tarball = readRegistryTarball(registryPackage)
    const manifest = readTarball(tarball).get('package/package.json')
    if (manifest === undefined) throw new Error(`the vendored tarball of ${registryPackage.name} has no package/package.json`)
    return { registryPackage, tarball, manifest: JSON.parse(manifest.toString('utf8')) as Record<string, unknown> }
  })
}

/**
 * Start the stand-in on a loopback port the system assigns.
 * @param packages - the vendored packages it serves; all of them by default.
 * @returns the running stand-in.
 */
export async function startRegistry(packages: readonly RegistryPackage[] = REGISTRY_PACKAGES): Promise<StandInRegistry> {
  const served = readServed(packages)
  const requests: RegistryRequest[] = []
  let origin = ''
  const answer = (request: IncomingMessage, response: ServerResponse): void => {
    const method = request.method ?? ''
    const path = (request.url ?? '').split('?')[0]!
    const send = (status: number, type: string, body: string | Buffer): void => {
      requests.push({ method, path: request.url ?? '', status })
      response.writeHead(status, { 'content-type': type, 'content-length': String(Buffer.byteLength(body)) }).end(method === 'HEAD' ? undefined : body)
    }
    if (method === 'GET' || method === 'HEAD') {
      for (const entry of served) {
        if (path.toLowerCase() === metadataPath(entry.registryPackage.name).toLowerCase()) {
          send(200, 'application/json', JSON.stringify(packument(entry, origin)))
          return
        }
        if (path === tarballPath(entry.registryPackage)) {
          send(200, 'application/octet-stream', entry.tarball)
          return
        }
      }
    }
    send(404, 'application/json', '{"error":"Not found: the shake stand-in serves only its vendored packages"}')
  }
  const server = createServer((request, response) => {
    // The body of a request the stand-in does not serve is never read; draining it lets the connection close.
    request.resume()
    answer(request, response)
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { resolve() })
  })
  origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
  return {
    url: `${origin}/`,
    requests,
    misses: () => requests.filter(({ status }) => status !== 200),
    close: () => new Promise<void>((resolve) => {
      server.close(() => { resolve() })
      server.closeAllConnections()
    }),
  }
}
