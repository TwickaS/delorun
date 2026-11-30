/**
 * Two plugins that throw at start: `plugin-throws` is linked from a local folder (`delorun plugin add link:<folder>`,
 * as `delorun plugin dev` links one), and `registry-plugin` is installed from a registry (`delorun plugin add <name>`),
 * served by a stand-in registry on loopback for the install only. Each plugin is a bundle with one row whose `apply`
 * throws. `plant` keeps the profile, the Changes records and the profile's run folder first; `undo` puts them back and
 * removes the plugin's files.
 *
 * @module breakages/faults/plugins
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { join } from 'node:path'
import type { Fault } from '../fault.ts'
import { delorun, profileDirectory, tail, type BreakageHome } from '../home.ts'
import { keepFolders, restoreFolders } from '../stash.ts'

/** The stand-in registry's port. */
export const REGISTRY_PORT = 20202

/**
 * Write a plugin package whose one row throws when it starts.
 * @param folder - the package folder.
 * @param name - the package name.
 */
export function writeThrowingPlugin(folder: string, name: string): void {
  mkdirSync(join(folder, 'lib'), { recursive: true })
  writeFileSync(join(folder, 'package.json'), `${JSON.stringify({
    name,
    version: '0.1.0',
    description: 'A planted breakage: its plugin throws when it starts.',
    type: 'module',
    main: './lib/index.js',
    exports: { '.': './lib/index.js', './cordis.patch.yml': './cordis.patch.yml', './package.json': './package.json' },
    files: ['lib/index.js', 'cordis.patch.yml'],
    dsh: { bundle: { patch: './cordis.patch.yml' } },
    engines: { delorun: '*' },
    license: 'MIT',
  }, undefined, 2)}\n`)
  writeFileSync(join(folder, 'lib', 'index.js'), `export const name = '${name}'\n\nexport function apply() {\n  throw new Error('planted breakage: ${name} throws when it starts')\n}\n`)
  writeFileSync(join(folder, 'cordis.patch.yml'), `- insert:\n    - id: '${name}'\n      name: '${name}'\n`)
}

/** The folders a plugin fault changes. */
function changedFolders(home: BreakageHome): string[] {
  return [`profiles/${home.profile}`, 'changes', `run/${home.profile}`]
}

function installed(home: BreakageHome, name: string): boolean {
  const manifest = join(profileDirectory(home), 'package.json')
  return existsSync(manifest) && readFileSync(manifest, 'utf8').includes(`"${name}"`)
}

function pluginFault(id: string, summary: string, name: string, add: (home: BreakageHome) => Promise<void>): Fault {
  return {
    id,
    summary,
    async plant(home) {
      keepFolders(home, id, changedFolders(home))
      await add(home)
      if (!installed(home, name)) throw new Error(`${id}: ${name} is not in the profile after the install`)
    },
    check(home) {
      const present = installed(home, name)
      return Promise.resolve({ present, detail: present ? `the profile depends on ${name}` : `the profile does not depend on ${name}` })
    },
    undo(home) {
      restoreFolders(home, id)
      rmSync(join(home.paths.home, 'plugins', name), { recursive: true, force: true })
      rmSync(join(home.stash, `${id}-registry`), { recursive: true, force: true })
      return Promise.resolve()
    },
  }
}

const FOLDER_PLUGIN = 'breakage-throws-at-start'

export const pluginThrows = pluginFault('plugin-throws', 'a plugin linked from a local folder throws when it starts', FOLDER_PLUGIN, async (home) => {
  const folder = join(home.paths.home, 'plugins', FOLDER_PLUGIN)
  writeThrowingPlugin(folder, FOLDER_PLUGIN)
  const added = await delorun(home, ['plugin', 'add', `link:${folder}`], { timeoutMs: 300_000 })
  if (added.status !== 0) throw new Error(`plugin add link: exited ${String(added.status)}:\n${tail(added.output)}`)
})

/**
 * Serve one package as an npm registry does: its packument, its tarball, and an empty answer to an advisory query.
 * @param tarball - the package's `.tgz`.
 * @param manifest - its `package.json`.
 * @param port - the port.
 * @returns the server, listening.
 */
export async function serveRegistry(tarball: string, manifest: { readonly name: string, readonly version: string }, port: number): Promise<Server> {
  const bytes = readFileSync(tarball)
  const file = `${manifest.name}-${manifest.version}.tgz`
  const origin = `http://127.0.0.1:${String(port)}`
  // Old enough for a minimum release age.
  const published = '2024-01-01T00:00:00.000Z'
  const packument = {
    name: manifest.name,
    'dist-tags': { latest: manifest.version },
    time: { created: published, modified: published, [manifest.version]: published },
    versions: {
      [manifest.version]: {
        ...manifest,
        dist: { tarball: `${origin}/${manifest.name}/-/${file}`, integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`, shasum: createHash('sha1').update(bytes).digest('hex') },
      },
    },
  }
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? '/', origin).pathname
    if (request.method === 'POST') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end('{}')
    } else if (path === `/${manifest.name}`) {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify(packument))
    } else if (path === `/${manifest.name}/-/${file}`) {
      response.writeHead(200, { 'content-type': 'application/octet-stream' })
      response.end(bytes)
    } else {
      response.writeHead(404, { 'content-type': 'application/json' })
      response.end('{"error":"not found"}')
    }
  })
  await new Promise<void>(settle => server.listen(port, '127.0.0.1', settle))
  return server
}

const REGISTRY_PLUGIN = 'breakage-registry-throws'

export const registryPlugin = pluginFault('registry-plugin', 'a plugin installed from a registry throws when it starts', REGISTRY_PLUGIN, async (home) => {
  const source = join(home.stash, 'registry-plugin-registry', 'package')
  writeThrowingPlugin(source, REGISTRY_PLUGIN)
  const packed = execFileSync('npm', ['pack', '--json', '--pack-destination', join(source, '..')], { cwd: source, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home.paths.home, npm_config_cache: home.paths.npm } })
  const tarball = join(source, '..', (JSON.parse(packed) as [{ filename: string }])[0].filename)
  const manifest = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8')) as { name: string, version: string }
  const server = await serveRegistry(tarball, manifest, REGISTRY_PORT)
  try {
    const added = await delorun(home, ['plugin', 'add', REGISTRY_PLUGIN, `--registry=http://127.0.0.1:${String(REGISTRY_PORT)}/`], { timeoutMs: 300_000 })
    if (added.status !== 0) throw new Error(`plugin add from the registry exited ${String(added.status)}:\n${tail(added.output)}`)
  } finally {
    await new Promise<void>(settle => server.close(() => settle()))
  }
})
