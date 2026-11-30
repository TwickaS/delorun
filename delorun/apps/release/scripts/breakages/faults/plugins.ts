/**
 * Plugins that break the start: `plugin-throws` is linked from a local folder (`delorun plugin add link:<folder>`,
 * as `delorun plugin dev` links one), and `registry-plugin` is installed from a registry (`delorun plugin add <name>`),
 * served by a stand-in registry on loopback for the install only. Each plugin is a bundle with one row whose `apply`
 * throws. `plugin-exit-linked` and `registry-plugin-exit` are the same two ways in for a module that ends the process
 * when it is imported, so the pair tells "not leavable" (a registry install) apart from "the Host died before the
 * leave-out's hooks ran". `plant` keeps the profile, the Changes records and the profile's run folder first; `undo` puts them back and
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
import { takenPort } from './taken-port.ts'

/** The stand-in registry's port. */
export const REGISTRY_PORT = 20202

/**
 * How a planted plugin breaks: its row throws in `apply`; its module ends the process when it is imported; its bundle
 * patch gives the required studio row a value its schema refuses, as a plugin's own settings for that row would; or not
 * at all, for a healthy change beside another fault.
 */
export type PluginBreak = 'throws' | 'exits' | 'patches-studio' | 'none'

/** The module and bundle patch of each {@link PluginBreak}. */
function pluginFiles(name: string, kind: PluginBreak): { readonly index: string, readonly patch: string } {
  const row = `- insert:\n    - id: '${name}'\n      name: '${name}'\n`
  switch (kind) {
    case 'throws':
      return { index: `export const name = '${name}'\n\nexport function apply() {\n  throw new Error('planted breakage: ${name} throws when it starts')\n}\n`, patch: row }
    case 'exits':
      return { index: `console.error('planted breakage: ${name} ends the process when it is imported')\nprocess.exit(1)\n\nexport const name = '${name}'\nexport function apply() {}\n`, patch: row }
    case 'none':
      return { index: `export const name = '${name}'\n\nexport function apply() {}\n`, patch: row }
    case 'patches-studio':
      return { index: `export const name = '${name}'\n\nexport function apply() {}\n`, patch: `${row}- id: webserver\n  config:\n    compressionLevel: fastest\n` }
  }
}

/**
 * Write a plugin package that breaks the start.
 * @param folder - the package folder.
 * @param name - the package name.
 * @param kind - how it breaks.
 */
export function writeThrowingPlugin(folder: string, name: string, kind: PluginBreak = 'throws'): void {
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
  const files = pluginFiles(name, kind)
  writeFileSync(join(folder, 'lib', 'index.js'), files.index)
  writeFileSync(join(folder, 'cordis.patch.yml'), files.patch)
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

/** A plugin written into the home's `plugins/` folder and linked from there, as `delorun plugin dev` links one. */
function linkedFault(id: string, summary: string, name: string, kind: PluginBreak): Fault {
  return pluginFault(id, summary, name, async (home) => {
    const folder = join(home.paths.home, 'plugins', name)
    writeThrowingPlugin(folder, name, kind)
    const added = await delorun(home, ['plugin', 'add', `link:${folder}`], { timeoutMs: 300_000 })
    if (added.status !== 0) throw new Error(`plugin add link: exited ${String(added.status)}:\n${tail(added.output)}`)
  })
}

export const pluginThrows = linkedFault('plugin-throws', 'a plugin linked from a local folder throws when it starts', FOLDER_PLUGIN, 'throws')

export const pluginExitLinked = linkedFault('plugin-exit-linked', 'a plugin linked from a local folder ends the process when it is imported', 'breakage-linked-exits', 'exits')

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

/**
 * A fault that installs a breaking plugin from the stand-in registry.
 * @param id - the fault's id.
 * @param summary - its line.
 * @param name - the package's name.
 * @param kind - how the plugin breaks.
 * @returns the fault.
 */
function registryFault(id: string, summary: string, name: string, kind: PluginBreak): Fault {
  return pluginFault(id, summary, name, home => addFromRegistry(home, id, name, kind))
}

async function addFromRegistry(home: BreakageHome, id: string, name: string, kind: PluginBreak): Promise<void> {
  const source = join(home.stash, `${id}-registry`, 'package')
  writeThrowingPlugin(source, name, kind)
  const packed = execFileSync('npm', ['pack', '--json', '--pack-destination', join(source, '..')], { cwd: source, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home.paths.home, npm_config_cache: home.paths.npm } })
  const tarball = join(source, '..', (JSON.parse(packed) as [{ filename: string }])[0].filename)
  const manifest = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8')) as { name: string, version: string }
  const server = await serveRegistry(tarball, manifest, REGISTRY_PORT)
  try {
    const added = await delorun(home, ['plugin', 'add', name, `--registry=http://127.0.0.1:${String(REGISTRY_PORT)}/`], { timeoutMs: 300_000 })
    if (added.status !== 0) throw new Error(`plugin add from the registry exited ${String(added.status)}:\n${tail(added.output)}`)
  } finally {
    await new Promise<void>(settle => server.close(() => settle()))
  }
}

export const registryPlugin = registryFault('registry-plugin', 'a plugin installed from a registry throws when it starts', 'breakage-registry-throws', 'throws')

export const registryPluginPatch = registryFault('registry-plugin-patch', 'a plugin installed from a registry gives the required studio row a value its schema refuses', 'breakage-registry-patches', 'patches-studio')

export const registryPluginExit = registryFault('registry-plugin-exit', 'a plugin installed from a registry ends the process when it is imported', 'breakage-registry-exits', 'exits')

const HEALTHY_PLUGIN = 'breakage-healthy-change'

/**
 * A taken port beside a healthy change: a linked plugin that loads, added before another program takes the studio port.
 * The question is whether a start that fails for the port leaves the healthy change out.
 */
export const takenPortWithChange: Fault = {
  id: 'taken-port-with-change',
  summary: 'another program listens on the studio port, and the newest change is a healthy linked plugin',
  async plant(home) {
    keepFolders(home, 'taken-port-with-change', changedFolders(home))
    const folder = join(home.paths.home, 'plugins', HEALTHY_PLUGIN)
    writeThrowingPlugin(folder, HEALTHY_PLUGIN, 'none')
    const added = await delorun(home, ['plugin', 'add', `link:${folder}`], { timeoutMs: 300_000 })
    if (added.status !== 0) throw new Error(`plugin add link: exited ${String(added.status)}:\n${tail(added.output)}`)
    await takenPort.plant(home)
  },
  async check(home) {
    const port = await takenPort.check(home)
    const changes = await delorun(home, ['changes', 'list'], { timeoutMs: 60_000 })
    const leftOut = /Left out because Delorun did not start/u.test(changes.output) && changes.output.includes(HEALTHY_PLUGIN)
    return { present: port.present, detail: `${port.detail}; the healthy change is ${leftOut ? 'LEFT OUT' : 'not left out'}` }
  },
  async undo(home) {
    await takenPort.undo(home)
    restoreFolders(home, 'taken-port-with-change')
    rmSync(join(home.paths.home, 'plugins', HEALTHY_PLUGIN), { recursive: true, force: true })
  },
}
