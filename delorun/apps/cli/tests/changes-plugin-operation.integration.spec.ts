/**
 * The plugin operation `delorun changes apply` runs for an agent's plugin request: `@delorun/changes`' shared operation
 * from the command's directory, its output on the command's streams, with this installation's anchor. The denial cases
 * apply a held request through `applyInstallChange` with upstream's real operation and pnpm.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { activeDirectory, applyChange, applyInstallChange, attestTerminal, ChangesError, enforceApprovedContent, listChanges, readChangeLog, recordPluginRequest, setProtection, turnOff, undoChange, type ChangesContext, type PluginOperation } from '@delorun/changes'
import { composedRowIds } from '@delorun/changes/setup-transfer'
import type { PackageOperationContext, PackageOperationOptions } from '@deepseek-ai/dsh-plugin-manager/operations'
import { loadUpstream, upstreamPluginOperation, type UpstreamOperation } from '../src/changes/plugin-operation.ts'
import { PNPM_SETTINGS_ENV } from '../src/package-manager.ts'

// Loading upstream's profile boot module and running pnpm take several seconds under a loaded host.
vi.setConfig({ testTimeout: 120_000 })

const roots: string[] = []

afterEach(() => {
  vi.unstubAllEnvs()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/**
 * A Delorun home whose profile `default` has a manifest with the given dependencies.
 * @param dependencies - the profile's dependencies.
 * @returns the root and the profile's context.
 */
function profile(dependencies: Record<string, string> = {}): { readonly root: string, readonly ctx: ChangesContext } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'delorun-plugin-operation-')))
  roots.push(root)
  const home = join(root, '.delorun')
  const profileDir = join(home, 'profiles', 'default')
  mkdirSync(profileDir, { recursive: true, mode: 0o700 })
  writeFileSync(join(profileDir, 'package.json'), `${JSON.stringify({ name: 'dsh-profile-default', private: true, dependencies, dsh: { profile: { bundles: [] } } }, undefined, 2)}\n`)
  return { root, ctx: { home, profile: 'default', profileDir } }
}

/**
 * @param dir - a directory.
 * @param manifest - its `package.json`.
 * @returns the directory.
 */
function packageAt(dir: string, manifest: object): string {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest))
  return dir
}

/**
 * Upstream with a stubbed `runProfilePnpm` that sets the profile's dependencies, and stubbed checks.
 * @param ctx - the profile.
 * @param result - what the run reports, and the dependencies it leaves.
 * @param checks - the checks' answers.
 * @returns the upstream loader and the stub.
 */
function stubbed(ctx: ChangesContext, result: { readonly exitCode?: number, readonly dependencies?: Record<string, string>, readonly incompatible?: { name: string, version: string }[] } = {}, checks: Partial<Pick<UpstreamOperation, 'bundleManifest' | 'incompatibility'>> = {}) {
  const runProfilePnpm = vi.fn(async (_context: PackageOperationContext, _args: readonly string[], options: PackageOperationOptions) => {
    options.onOutput?.('added 1\n', 'stdout')
    options.onOutput?.('warning\n', 'stderr')
    if (result.dependencies !== undefined) writeFileSync(join(ctx.profileDir, 'package.json'), JSON.stringify({ dependencies: result.dependencies }))
    return { exitCode: result.exitCode ?? 0, logPath: '/l', output: 'out', ...result.incompatible === undefined ? {} : { incompatible: result.incompatible } }
  })
  const upstream: UpstreamOperation = {
    installAnchor: '/anchor',
    runProfilePnpm,
    bundleManifest: checks.bundleManifest ?? (() => ({ dsh: { bundle: { patch: 'cordis.patch.yml' } } })),
    incompatibility: checks.incompatibility ?? (() => undefined),
    platformRefusal: () => undefined,
  }
  return { load: async () => upstream, runProfilePnpm }
}

const QUIET = { stdout: () => {}, stderr: () => {} }

/**
 * A plugin bundle packed as pnpm packs it, for an install that is not a folder.
 * @param root - the root.
 * @param name - the package's name.
 * @returns the tarball.
 */
async function packedBundle(root: string, name: string): Promise<string> {
  const dir = packageAt(join(root, 'source', name), { name, version: '1.0.0', type: 'module', main: 'index.js', dsh: { bundle: { patch: 'cordis.patch.yml' } } })
  writeFileSync(join(dir, 'cordis.patch.yml'), `- insert:\n    - id: ${name}\n      name: ${name}\n`)
  writeFileSync(join(dir, 'index.js'), `export const name = '${name}'\nexport function apply() {}\n`)
  execFileSync('pnpm', ['pack', '--pack-destination', root], { cwd: dir, stdio: 'ignore', timeout: 60_000 })
  return join(root, `${name}-1.0.0.tgz`)
}

describe('upstreamPluginOperation', () => {
  it('runs @delorun/changes\' shared operation from the command\'s directory and prints its output on the command\'s streams', async () => {
    const { ctx } = profile()
    const printed: string[] = []
    const errors: string[] = []
    const { load, runProfilePnpm } = stubbed(ctx, { dependencies: { x: '1.0.0' } })
    const run = upstreamPluginOperation(ctx, { stdout: text => void printed.push(text), stderr: text => void errors.push(text) }, load)
    expect(await run(['add', 'x@1'])).toEqual({ exitCode: 0, logPath: '/l', output: 'out' })
    expect(runProfilePnpm).toHaveBeenCalledWith(
      { profile: 'default', dir: ctx.profileDir, installAnchor: '/anchor', cwd: process.cwd(), home: ctx.home },
      ['add', 'x@1'],
      expect.objectContaining({ execution: 'service', outputBytes: 16_384, lookupTimeoutMs: 120_000 }),
    )
    expect(printed).toEqual(['added 1\n'])
    expect(errors).toEqual(['warning\n'])
    // The shared operation's checks run here too.
    const plain = stubbed(ctx, { dependencies: { x: '1.0.0', plain: '1.0.0' } }, { bundleManifest: () => undefined })
    expect(await upstreamPluginOperation(ctx, QUIET, plain.load)(['add', 'plain'])).toMatchObject({ exitCode: 1, failure: 'plain is no DSH plugin bundle: its package.json declares no dsh.bundle.patch, so nothing was installed' })
  })

  it('runs the installation\'s pnpm with its settings, so pnpm\'s update notifier stays off', async () => {
    const { ctx } = profile()
    const { load, runProfilePnpm } = stubbed(ctx, { exitCode: 1 })
    const pnpm = { command: '/runtime/node/bin/node', args: ['/runtime/pnpm/bin/pnpm.cjs'], env: { PATH: '/runtime/node/bin', ...PNPM_SETTINGS_ENV } }
    await upstreamPluginOperation(ctx, QUIET, load, pnpm)(['remove', 'x'])
    expect(runProfilePnpm).toHaveBeenCalledWith(expect.anything(), ['remove', 'x'], expect.objectContaining({ command: pnpm.command, args: pnpm.args, env: pnpm.env }))
    expect(runProfilePnpm.mock.calls[0]![2].env).toMatchObject({ pnpm_config_update_notifier: 'false' })
  })

  it('loads upstream\'s operation, checks and this installation\'s anchor by default', async () => {
    const upstream = await loadUpstream()
    const { INSTALL_ANCHOR } = await import('@deepseek-ai/dsh/profile-boot')
    expect(upstream.installAnchor).toBe(INSTALL_ANCHOR)
    expect(typeof upstream.runProfilePnpm).toBe('function')
    expect(upstream.incompatibility({ name: 'p', version: '1.0.0' }, '/nonexistent')).toBeUndefined()
    // The default loader is the one the operation uses when none is given.
    expect(upstreamPluginOperation({ home: '/h', profile: 'default', profileDir: '/h/p' }, QUIET)).toBeTypeOf('function')
  })
})

describe('applying the agent\'s held plugin request with upstream\'s operation', () => {
  /**
   * Apply a request with upstream's real operation.
   * @param ctx - the profile.
   * @param spec - the spec the agent asked for.
   * @returns the request's id and the failure the apply threw.
   */
  async function applyHeld(ctx: ChangesContext, spec: string): Promise<{ readonly id: string, readonly error: unknown }> {
    const request = await recordPluginRequest(ctx, { action: 'install', spec })
    const presence = attestTerminal({ stdin: { isTTY: true }, stdout: { isTTY: true } })
    const error = await applyInstallChange(ctx, request.id, presence, { reload: async () => undefined, run: upstreamPluginOperation(ctx, QUIET) }).then(() => undefined, (failure: unknown) => failure)
    return { id: request.id, error }
  }

  it('applying a held install keeps install scripts held back as stock does', async () => {
    const { root, ctx } = profile()
    // pnpm's own setting for build scripts nobody decided: fail rather than skip them, as pnpm 11 does by default.
    writeFileSync(join(ctx.profileDir, 'pnpm-workspace.yaml'), `packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\nstrictDepBuilds: true\nstoreDir: ${join(root, 'store')}\n`)
    const manifest = readFileSync(join(ctx.profileDir, 'package.json'), 'utf8')
    const marker = join(root, 'script-ran')
    const scripted = packageAt(join(root, 'scripted'), {
      name: 'scripted', version: '1.0.0', dsh: { bundle: { patch: 'cordis.patch.yml' } },
      scripts: { postinstall: `node -e "require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')"` },
    })
    execFileSync('pnpm', ['pack', '--pack-destination', root], { cwd: scripted, stdio: 'ignore', timeout: 60_000 })
    const tarball = join(root, 'scripted-1.0.0.tgz')

    const { id, error } = await applyHeld(ctx, tarball)
    expect(error).toBeInstanceOf(ChangesError)
    expect((error as ChangesError).code).toBe('OPERATION_FAILED')
    // The script never ran, nothing allowed it, and the profile names no new dependency.
    expect(existsSync(marker)).toBe(false)
    const workspace = readFileSync(join(ctx.profileDir, 'pnpm-workspace.yaml'), 'utf8')
    expect(workspace).toMatch(/allowBuilds:\n {2}scripted@file:\S+: set this to true or false\n/)
    expect(workspace).not.toMatch(/^ {2}\S+: true$/m)
    expect(readFileSync(join(ctx.profileDir, 'package.json'), 'utf8')).toBe(manifest)
    expect(existsSync(join(ctx.profileDir, 'pnpm-lock.yaml'))).toBe(false)
    const entry = (await readChangeLog(ctx.home, ctx.profile)).entries.find(candidate => candidate.id === id)
    expect(entry?.state).toBe('pending')
    expect(entry?.lastFailure?.failure).toMatch(/nothing was installed, and pnpm holds back the build scripts of scripted@file:\S+ until you decide under allowBuilds in .+pnpm-workspace\.yaml: true lets one run, false installs without it$/)
  })

  /**
   * A plugin folder the agent wrote: a compatible bundle with its patch.
   * @param root - the root.
   * @param name - the package's name.
   * @returns the folder.
   */
  function pluginFolder(root: string, name: string): string {
    const folder = packageAt(join(root, name), { name, version: '1.0.0', type: 'module', main: 'index.js', dsh: { bundle: { patch: 'cordis.patch.yml' } } })
    writeFileSync(join(folder, 'cordis.patch.yml'), `- insert:\n    - id: ${name}\n      name: ${name}\n`)
    writeFileSync(join(folder, 'index.js'), `export const name = '${name}'\nexport function apply() {}\n`)
    return folder
  }

  /**
   * The profile manifest's dependency specs and bundle list.
   * @param ctx - the profile.
   * @returns them.
   */
  function manifestOf(ctx: ChangesContext): { readonly dependencies: Record<string, string>, readonly bundles: readonly string[] } {
    const manifest = JSON.parse(readFileSync(join(ctx.profileDir, 'package.json'), 'utf8')) as { dependencies?: Record<string, string>, dsh?: { profile?: { bundles?: string[] } } }
    return { dependencies: manifest.dependencies ?? {}, bundles: manifest.dsh?.profile?.bundles ?? [] }
  }

  it('applying a held install of a folder links its empty active directory and lists its bundle only once the person applies its content', async () => {
    const { root, ctx } = profile()
    const folder = pluginFolder(root, 'plug')
    const request = await recordPluginRequest(ctx, { action: 'install', spec: folder })
    const presence = attestTerminal({ stdin: { isTTY: true }, stdout: { isTTY: true } })
    const reload = async (): Promise<undefined> => undefined

    const result = await applyInstallChange(ctx, request.id, presence, { reload, run: upstreamPluginOperation(ctx, QUIET) })
    const active = activeDirectory(ctx.home, ctx.profile, 'plug')
    // Linked, not listed: nothing from the folder is in place before the person reviews it, and every listed bundle resolves.
    expect(manifestOf(ctx)).toEqual({ dependencies: { plug: `link:${active}` }, bundles: [] })
    expect(readdirSync(active)).toEqual([])
    const log = await readChangeLog(ctx.home, ctx.profile)
    expect(log.entries.find(entry => entry.id === request.id)?.state).toBe('applied')
    expect(log.entries.find(entry => entry.id === result.folderChange)).toMatchObject({ kind: 'plugin-install', state: 'pending', subject: { plugin: 'plug', source: folder } })

    // A later operation in the profile still runs.
    const other = await recordPluginRequest(ctx, { action: 'install', spec: await packedBundle(root, 'other') })
    await applyInstallChange(ctx, other.id, presence, { reload, run: upstreamPluginOperation(ctx, QUIET) })
    expect(manifestOf(ctx).bundles).toEqual(['other'])

    // Applying the folder's content puts it in the active directory and lists the bundle; undoing it takes both back.
    await applyChange(ctx, result.folderChange!, presence, { reload })
    expect(readdirSync(active).sort()).toEqual(['cordis.patch.yml', 'index.js', 'package.json'])
    expect(manifestOf(ctx).bundles).toEqual(['other', 'plug'])
    await undoChange(ctx, result.folderChange!, presence, { reload })
    expect(readdirSync(active)).toEqual([])
    expect(manifestOf(ctx).bundles).toEqual(['other'])
  })

  it('a later removal still runs after a folder\'s install was applied, while its content waits for review', async () => {
    const { root, ctx } = profile()
    const presence = attestTerminal({ stdin: { isTTY: true }, stdout: { isTTY: true } })
    const apply = async (spec: string, action: 'install' | 'remove' = 'install'): Promise<void> => {
      const request = await recordPluginRequest(ctx, { action, spec })
      await applyInstallChange(ctx, request.id, presence, { reload: async () => undefined, run: upstreamPluginOperation(ctx, QUIET) })
    }
    await apply(await packedBundle(root, 'other'))
    await apply(pluginFolder(root, 'plug'))
    await apply('other', 'remove')
    expect(Object.keys(manifestOf(ctx).dependencies)).toEqual(['plug'])
    expect(manifestOf(ctx).bundles).not.toContain('other')
  })

  it('after delorun plugin add link:<folder> with protection on, leaves the bundle unlisted until its content is applied, so setup import and a later install run (#397)', async () => {
    const { root, ctx } = profile()
    const presence = attestTerminal({ stdin: { isTTY: true }, stdout: { isTTY: true } })
    const reload = async (): Promise<undefined> => undefined
    await enforceApprovedContent({ home: ctx.home, profile: ctx.profile, profileDir: ctx.profileDir })
    await setProtection(ctx.home, 'on', presence)
    // As `delorun plugin add link:<folder>` runs it: upstream's operation on the folder itself, which lists the bundle,
    // then the step a start and the command run, which moves the link to the plugin's active directory, holding nothing
    // until review. As an agent's folder request leaves it (#386), the bundle is not listed while it holds nothing.
    const folder = pluginFolder(root, 'plug')
    expect((await upstreamPluginOperation(ctx, QUIET)(['add', `link:${folder}`])).exitCode).toBe(0)
    expect(manifestOf(ctx).bundles).toEqual(['plug'])
    await enforceApprovedContent({ home: ctx.home, profile: ctx.profile, profileDir: ctx.profileDir })
    const active = activeDirectory(ctx.home, ctx.profile, 'plug')
    expect(manifestOf(ctx).dependencies.plug).toBe(`link:${active}`)
    expect(readdirSync(active)).toEqual([])
    expect(manifestOf(ctx).bundles).toEqual([])
    // Every listed bundle resolves, so a setup can be checked against the profile's rows.
    expect(() => composedRowIds(ctx.profileDir)).not.toThrow()

    const later = await recordPluginRequest(ctx, { action: 'install', spec: await packedBundle(root, 'other') })
    await applyInstallChange(ctx, later.id, presence, { reload, run: upstreamPluginOperation(ctx, QUIET) })
    expect(manifestOf(ctx).bundles).toEqual(['other'])

    // Applying the folder's content lists the bundle; undoing it leaves the directory holding nothing and unlists it.
    const content = (await listChanges(ctx)).pending.find(change => change.plugin === 'plug')
    expect(content).toBeDefined()
    await applyChange(ctx, content!.id, presence, { reload })
    expect(manifestOf(ctx).bundles).toEqual(['other', 'plug'])
    await undoChange(ctx, content!.id, presence, { reload })
    expect(manifestOf(ctx).bundles).toEqual(['other'])
    expect(() => composedRowIds(ctx.profileDir)).not.toThrow()
  })

  it('keeps a linked plugin listed when a start moves its link and the active directory holds approved content', async () => {
    const { root, ctx } = profile()
    const presence = attestTerminal({ stdin: { isTTY: true }, stdout: { isTTY: true } })
    const reload = async (): Promise<undefined> => undefined
    await enforceApprovedContent({ home: ctx.home, profile: ctx.profile, profileDir: ctx.profileDir })
    await setProtection(ctx.home, 'on', presence)
    const folder = pluginFolder(root, 'plug')
    expect((await upstreamPluginOperation(ctx, QUIET)(['add', `link:${folder}`])).exitCode).toBe(0)
    await enforceApprovedContent({ home: ctx.home, profile: ctx.profile, profileDir: ctx.profileDir })
    const content = (await listChanges(ctx)).pending.find(change => change.plugin === 'plug')
    await applyChange(ctx, content!.id, presence, { reload })
    expect(manifestOf(ctx).bundles).toEqual(['plug'])
    // The person links the plugin again, to the same folder; the start moves the link back and the approved content stays.
    expect((await upstreamPluginOperation(ctx, QUIET)(['add', `link:${folder}`])).exitCode).toBe(0)
    await enforceApprovedContent({ home: ctx.home, profile: ctx.profile, profileDir: ctx.profileDir })
    expect(readdirSync(activeDirectory(ctx.home, ctx.profile, 'plug')).sort()).toEqual(['cordis.patch.yml', 'index.js', 'package.json'])
    expect(manifestOf(ctx).bundles).toEqual(['plug'])
  })

  it('a plugin the person turned off stays off when its folder\'s content is applied, or the agent asks to install it again', async () => {
    const { root, ctx } = profile()
    const presence = attestTerminal({ stdin: { isTTY: true }, stdout: { isTTY: true } })
    const reload = async (): Promise<undefined> => undefined
    await enforceApprovedContent({ home: ctx.home, profile: ctx.profile, profileDir: ctx.profileDir })
    await setProtection(ctx.home, 'on', presence)
    // Linked by `delorun plugin add link:<folder>`, its content applied, which lists it, then turned off; an edit of the
    // folder applied later leaves it off.
    const folder = pluginFolder(root, 'plug')
    expect((await upstreamPluginOperation(ctx, QUIET)(['add', `link:${folder}`])).exitCode).toBe(0)
    await enforceApprovedContent({ home: ctx.home, profile: ctx.profile, profileDir: ctx.profileDir })
    const content = (await listChanges(ctx)).pending.find(change => change.plugin === 'plug')
    expect(content).toBeDefined()
    await applyChange(ctx, content!.id, presence, { reload })
    expect(manifestOf(ctx).bundles).toEqual(['plug'])
    await turnOff(ctx, 'plug', presence, { reload })
    writeFileSync(join(folder, 'index.js'), 'export const name = "plug"\nexport function apply() {}\n// edited\n')
    await enforceApprovedContent({ home: ctx.home, profile: ctx.profile, profileDir: ctx.profileDir })
    const edit = (await listChanges(ctx)).pending.find(change => change.plugin === 'plug')
    expect(edit).toBeDefined()
    await applyChange(ctx, edit!.id, presence, { reload })
    expect(readFileSync(join(activeDirectory(ctx.home, ctx.profile, 'plug'), 'index.js'), 'utf8')).toContain('// edited')
    expect(manifestOf(ctx).bundles).toEqual([])

    // An agent's request to install the approved folder again leaves the plugin off as well.
    const again = await recordPluginRequest(ctx, { action: 'install', spec: folder })
    await applyInstallChange(ctx, again.id, presence, { reload, run: upstreamPluginOperation(ctx, QUIET) })
    expect(manifestOf(ctx).bundles).toEqual([])
  })

  it('an agent\'s request to install a folder whose content is approved already keeps the plugin listed once', async () => {
    const { root, ctx } = profile()
    const presence = attestTerminal({ stdin: { isTTY: true }, stdout: { isTTY: true } })
    const reload = async (): Promise<undefined> => undefined
    const folder = pluginFolder(root, 'plug')
    const first = await recordPluginRequest(ctx, { action: 'install', spec: folder })
    const { folderChange } = await applyInstallChange(ctx, first.id, presence, { reload, run: upstreamPluginOperation(ctx, QUIET) })
    await applyChange(ctx, folderChange!, presence, { reload })
    expect(manifestOf(ctx).bundles).toEqual(['plug'])
    // Asked for again: the folder's content is the approved one, so nothing waits for review and the list is unchanged.
    const again = await recordPluginRequest(ctx, { action: 'install', spec: folder })
    const result = await applyInstallChange(ctx, again.id, presence, { reload, run: upstreamPluginOperation(ctx, QUIET) })
    expect(result.folderChange).toBeUndefined()
    expect(readdirSync(activeDirectory(ctx.home, ctx.profile, 'plug')).sort()).toEqual(['cordis.patch.yml', 'index.js', 'package.json'])
    expect(manifestOf(ctx).bundles).toEqual(['plug'])
  })

  it('applying a held install whose operation throws after pnpm ran leaves the profile as it was', async () => {
    const { root, ctx } = profile()
    const folder = pluginFolder(root, 'plug')
    const manifest = readFileSync(join(ctx.profileDir, 'package.json'), 'utf8')
    const operation = upstreamPluginOperation(ctx, QUIET)
    const throwing: PluginOperation = async (args, from) => {
      await operation(args, from)
      throw new Error('the operation broke after pnpm ran')
    }
    const request = await recordPluginRequest(ctx, { action: 'install', spec: folder })
    const presence = attestTerminal({ stdin: { isTTY: true }, stdout: { isTTY: true } })

    const error = await applyInstallChange(ctx, request.id, presence, { reload: async () => undefined, run: throwing }).then(() => undefined, (failure: unknown) => failure)
    expect(error).toBeInstanceOf(ChangesError)
    expect((error as ChangesError).code).toBe('OPERATION_FAILED')
    expect((error as ChangesError).message).toContain('the operation broke after pnpm ran')
    expect(readFileSync(join(ctx.profileDir, 'package.json'), 'utf8')).toBe(manifest)
    expect(existsSync(join(ctx.profileDir, 'pnpm-lock.yaml'))).toBe(false)
    const entry = (await readChangeLog(ctx.home, ctx.profile)).entries.find(candidate => candidate.id === request.id)
    expect(entry?.state).toBe('pending')
    expect(entry?.lastFailure?.failure).toContain('the operation broke after pnpm ran')
  })

  it('applying a held install refuses a version incompatible with this Delorun', async () => {
    vi.stubEnv('DELORUN_VERSION', '0.1.0')
    const { root, ctx } = profile()
    const manifest = readFileSync(join(ctx.profileDir, 'package.json'), 'utf8')
    const folder = packageAt(join(root, 'plug'), { name: 'plug', version: '1.0.0', engines: { delorun: '>=99.0.0' }, dsh: { bundle: { patch: 'cordis.patch.yml' } } })

    const { id, error } = await applyHeld(ctx, `link:${folder}`)
    expect((error as ChangesError).code).toBe('OPERATION_FAILED')
    expect((error as ChangesError).message).toContain('plug@1.0.0 requires Delorun >=99.0.0; this is Delorun 0.1.0')
    expect((error as ChangesError).message).toContain('Nothing was installed.')
    expect(readFileSync(join(ctx.profileDir, 'package.json'), 'utf8')).toBe(manifest)
    expect(existsSync(join(ctx.profileDir, 'node_modules', 'plug'))).toBe(false)
    expect((await readChangeLog(ctx.home, ctx.profile)).entries.find(candidate => candidate.id === id)?.state).toBe('pending')
  })
})
