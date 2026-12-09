import { chmodSync, existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ALLOWLIST_PATH, declaredLicence, dependencyLicenceErrors, GATE_PATH, installSideRoots, licenceAllowed, licenceErrors, sideRootInstall, sideRootInstallErrors, UNREADABLE_LICENCE, unreadLockfileErrors } from '../../src/checks/gates/licence.ts'
import { scratchRepo, runTsx, gatePath } from './support.ts'

const MIT_LICENSE = 'MIT License\n\nCopyright (c) 2026 Fixture\n\nPermission is hereby granted, free of charge, to any person obtaining a copy\n'

const ALLOWED = ['MIT', 'ISC', 'BSD-2-Clause', 'BSD-3-Clause', 'Apache-2.0', '0BSD', 'BlueOak-1.0.0', 'CC0-1.0', 'MIT-0', 'Python-2.0', 'Unlicense', 'WTFPL', 'Zlib']

/** One installed dependency in a fixture: its lockfile key, the manifest pnpm installed, and the entry's own version. */
interface Installed {
  readonly key: string
  readonly manifest: Record<string, unknown>
  readonly recorded?: string
}

/** One documented exception in a fixture's allow-list. */
interface Exception {
  readonly package: string
  readonly version: string
  readonly licence: string
  readonly scope?: 'development' | 'shipped'
  readonly reason: string
}

/** What a fixture tree holds besides its installed packages. */
interface TreeOptions {
  /** Lockfile packages that are not installed. */
  readonly absent?: readonly string[]
  /** The ids pnpm's state file lists as skipped. */
  readonly skipped?: readonly string[]
  readonly exceptions?: readonly Exception[]
  /** Lockfile keys whose entry declares an operating system, so pnpm installs them only on a matching machine. */
  readonly builds?: readonly string[]
  /** For a build, the keys of the packages only it depends on: no importer names them. */
  readonly buildOnly?: Readonly<Record<string, readonly string[]>>
  /** The allow-list's recorded licences of platform-only packages. */
  readonly platforms?: Readonly<Record<string, string>>
}

/** Split a lockfile key into the name and the resolved version a dependency section records. */
const split = (key: string): [string, string] => [key.slice(0, key.indexOf('@', 1)), key.slice(key.indexOf('@', 1) + 1)]

/**
 * The files of an installed pnpm tree: the lockfile, whose root importer names every package that is not a build or
 * needed only by one; pnpm's state file with the skipped ids and its record of the install, matching the lockfile; one
 * virtual-store entry per installed package; and the allow-list.
 * @param installed - the packages present in the virtual store.
 * @param options - the rest of the tree.
 * @returns the files to write into a scratch repository.
 */
function installedTree(installed: readonly Installed[], options: TreeOptions = {}): Record<string, string> {
  const builds = new Set(options.builds ?? [])
  const buildOnly = new Set(Object.values(options.buildOnly ?? {}).flat())
  const keys = [...installed.map(each => each.key), ...(options.absent ?? [])]
  const recorded = new Map(installed.map(each => [each.key, each.recorded]))
  const lock = {
    lockfileVersion: '9.0',
    importers: { '.': { dependencies: Object.fromEntries(keys.filter(key => !builds.has(key) && !buildOnly.has(key)).map(key => [split(key)[0], { specifier: '*', version: split(key)[1] }])) } },
    packages: Object.fromEntries(keys.map(key => [key, { resolution: { integrity: 'sha512-x' }, ...(recorded.get(key) === undefined ? {} : { version: recorded.get(key) }), ...(builds.has(key) ? { os: ['darwin'] } : {}) }])),
    snapshots: Object.fromEntries(keys.map(key => [key, { dependencies: Object.fromEntries((options.buildOnly?.[key] ?? []).map(split)) }])),
  }
  const files: Record<string, string> = {
    'LICENSE': MIT_LICENSE,
    'delorun/packages/core/package.json': JSON.stringify({ name: '@delorun/core', license: 'MIT' }),
    'pnpm-lock.yaml': JSON.stringify(lock),
    // pnpm's record of what the install holds, which it rewrites on every install.
    'node_modules/.pnpm/lock.yaml': JSON.stringify(lock),
    'node_modules/.modules.yaml': JSON.stringify({ virtualStoreDir: '.pnpm', skipped: options.skipped ?? [] }),
    [ALLOWLIST_PATH]: JSON.stringify({ licences: ALLOWED, exceptions: (options.exceptions ?? []).map(each => ({ scope: 'development', ...each })), platforms: options.platforms ?? {} }),
  }
  for (const dep of installed) {
    const name = String(dep.manifest['name'])
    files[`node_modules/.pnpm/${name.replace('/', '+')}@${String(dep.manifest['version'])}/node_modules/${name}/package.json`] = JSON.stringify(dep.manifest)
  }
  return files
}

const dep = (name: string, version: string, license?: unknown): Installed =>
  ({ key: `${name}@${version}`, manifest: license === undefined ? { name, version } : { name, version, license } })

describe('gates:licence', () => {
  it('passes a tree whose packages and root LICENSE are MIT', (test) => {
    const repo = scratchRepo(test)
    repo.write({
      'LICENSE': MIT_LICENSE,
      'delorun/apps/tools/package.json': JSON.stringify({ name: '@delorun/tools', license: 'MIT' }),
      'delorun/packages/core/package.json': JSON.stringify({ name: '@delorun/core', license: 'MIT' }),
    })
    expect(licenceErrors(repo.root)).toEqual([])
  })

  it('refuses a Delorun package that declares another licence, one that declares none, and one whose field is not a string', (test) => {
    const repo = scratchRepo(test)
    repo.write({
      'LICENSE': MIT_LICENSE,
      'delorun/packages/core/package.json': JSON.stringify({ name: '@delorun/core', license: 'Apache-2.0' }),
      'delorun/packages/legacy/package.json': JSON.stringify({ name: '@delorun/legacy', license: { type: 'MIT' } }),
      'delorun/apps/web/package.json': JSON.stringify({ name: '@delorun/web' }),
      'delorun/apps/web/node_modules/dep/package.json': JSON.stringify({ license: 'Apache-2.0' }),
    })
    expect(licenceErrors(repo.root).sort()).toEqual([
      'delorun/apps/web/package.json: declares no licence, not MIT',
      'delorun/packages/core/package.json: declares Apache-2.0, not MIT',
      'delorun/packages/legacy/package.json: declares an unreadable licence field, not MIT',
    ])
  })

  it('refuses a root LICENSE that is not the MIT licence text, and a tree with no Delorun packages', (test) => {
    const repo = scratchRepo(test)
    repo.write({ 'LICENSE': 'Apache License\nVersion 2.0\n', 'delorun/packages/core/package.json': JSON.stringify({ license: 'MIT' }) })
    expect(licenceErrors(repo.root)).toEqual(['LICENSE: the root licence is not the MIT licence text'])

    const bare = scratchRepo(test)
    bare.write({ 'LICENSE': MIT_LICENSE })
    expect(licenceErrors(bare.root)).toEqual(['delorun/: no Delorun tree at the repository root, so there are no packages to check'])
  })

  it('reads an SPDX expression: OR needs one allowed licence, AND needs all, and anything unfamiliar is refused', () => {
    const allowed = new Set(ALLOWED)
    expect(licenceAllowed('MIT', allowed)).toBe(true)
    expect(licenceAllowed('(MIT OR GPL-3.0-or-later)', allowed)).toBe(true)
    expect(licenceAllowed('MIT/X11', allowed)).toBe(true)
    expect(licenceAllowed('(BSD-2-Clause OR MIT OR Apache-2.0)', allowed)).toBe(true)
    expect(licenceAllowed('MIT AND (ISC OR GPL-2.0)', allowed)).toBe(true)
    expect(licenceAllowed('GPL-3.0-only', allowed)).toBe(false)
    expect(licenceAllowed('MIT AND MPL-2.0', allowed)).toBe(false)
    expect(licenceAllowed('Apache-2.0 WITH LLVM-exception', allowed)).toBe(false)
    expect(licenceAllowed('Apache-2.0+', allowed)).toBe(false)
    expect(licenceAllowed('mit', allowed)).toBe(false)
    expect(licenceAllowed('(MIT', allowed)).toBe(false)
    expect(licenceAllowed('MIT OR', allowed)).toBe(false)
    expect(licenceAllowed('MIT ISC', allowed)).toBe(false)
    expect(licenceAllowed('SEE LICENSE IN LICENSE', allowed)).toBe(false)
    expect(licenceAllowed('GPL-3.0-only AND MIT/ISC', allowed)).toBe(false)
    expect(licenceAllowed('(MIT/ISC)', allowed)).toBe(false)
  })

  it('reads a licence field it cannot parse as unreadable, never as a licence or as absent', () => {
    expect(declaredLicence({ license: { url: 'https://example.invalid' } })).toBe(UNREADABLE_LICENCE)
    expect(declaredLicence({ license: null })).toBe(UNREADABLE_LICENCE)
    expect(declaredLicence({ licenses: 'MIT' })).toBe(UNREADABLE_LICENCE)
    expect(declaredLicence({ licenses: [{ type: 'MIT' }, { type: 'GPL-3.0-only' }] })).toBe('MIT AND GPL-3.0-only')
    expect(declaredLicence({})).toBe('none')
  })

  it('passes dependencies whose installed or recorded licences are allowed or excepted', (test) => {
    const repo = scratchRepo(test)
    repo.write(installedTree([
      dep('plain', '1.0.0', 'MIT'),
      dep('@scope/choice', '2.0.0', '(MIT OR GPL-3.0-or-later)'),
      dep('legacy', '0.1.0', { type: 'BSD-3-Clause', url: 'https://example.invalid/licence' }),
      { key: 'listed@1.0.0', manifest: { name: 'listed', version: '1.0.0', licenses: [{ type: 'ISC' }] } },
      { key: 'tarball@https://example.invalid/tarball-3.1.0.tgz', manifest: { name: 'tarball', version: '3.1.0', license: 'Apache-2.0' }, recorded: '3.1.0' },
      dep('excepted', '4.0.0', 'MPL-2.0'),
    ], {
      absent: ['@scope/native-darwin-arm64@2.0.0', 'peered@1.0.0'],
      skipped: ['@scope/native-darwin-arm64@2.0.0', 'peered@1.0.0(react@18.3.1)'],
      builds: ['@scope/native-darwin-arm64@2.0.0'],
      exceptions: [
        { package: 'excepted', version: '4.0.0', licence: 'MPL-2.0', reason: 'used unmodified' },
        { package: '@scope/native-darwin-arm64', version: '2.0.0', licence: 'MPL-2.0', reason: 'another platform\'s build' },
      ],
      platforms: { '@scope/native-darwin-arm64@2.0.0': 'MPL-2.0', 'peered@1.0.0': 'MIT' },
    }))
    expect(dependencyLicenceErrors(repo.root)).toEqual([])
  })

  it('refuses a package pnpm skipped with no recorded licence, and judges a recorded licence like an installed one', (test) => {
    const repo = scratchRepo(test)
    repo.write(installedTree([dep('plain', '1.0.0', 'MIT')], {
      absent: ['foo-darwin-arm64@1.0.0', 'peered@1.0.0', 'gpl-darwin-arm64@1.0.0'],
      skipped: ['foo-darwin-arm64@1.0.0', 'peered@1.0.0', 'gpl-darwin-arm64@1.0.0'],
      builds: ['foo-darwin-arm64@1.0.0', 'gpl-darwin-arm64@1.0.0'],
      platforms: { 'gpl-darwin-arm64@1.0.0': 'GPL-3.0-only' },
    }))
    expect(dependencyLicenceErrors(repo.root)).toEqual([
      `foo-darwin-arm64@1.0.0: pnpm installs it only on some platforms, and ${ALLOWLIST_PATH} records no licence for it under platforms; run the gate with --record`,
      `peered@1.0.0: pnpm installs it only on some platforms, and ${ALLOWLIST_PATH} records no licence for it under platforms; run the gate with --record`,
      `gpl-darwin-arm64@1.0.0: declares GPL-3.0-only, which is not an allowed licence; add an exception with its reason to ${ALLOWLIST_PATH}, or drop the package`,
    ])
  })

  it('needs a record for a platform-only package where it is installed too, and refuses one that differs from its manifest', (test) => {
    const repo = scratchRepo(test)
    repo.write(installedTree([
      dep('native-linux-x64', '1.0.0', 'MIT'),
      dep('changed-linux-x64', '1.0.0', 'Apache-2.0 AND LGPL-3.0-or-later'),
      dep('runtime-for-wasm', '1.0.0', 'MIT'),
      dep('wasm-build', '1.0.0', 'MIT'),
    ], {
      builds: ['native-linux-x64@1.0.0', 'changed-linux-x64@1.0.0', 'wasm-build@1.0.0'],
      buildOnly: { 'wasm-build@1.0.0': ['runtime-for-wasm@1.0.0'] },
      platforms: { 'changed-linux-x64@1.0.0': 'Apache-2.0', 'wasm-build@1.0.0': 'MIT' },
    }))
    expect(dependencyLicenceErrors(repo.root)).toEqual([
      `native-linux-x64@1.0.0: pnpm installs it only on some platforms, and ${ALLOWLIST_PATH} records no licence for it under platforms; run the gate with --record`,
      `changed-linux-x64@1.0.0: declares Apache-2.0 AND LGPL-3.0-or-later, but ${ALLOWLIST_PATH} records Apache-2.0 under platforms; review the new terms and run the gate with --record`,
      `runtime-for-wasm@1.0.0: pnpm installs it only on some platforms, and ${ALLOWLIST_PATH} records no licence for it under platforms; run the gate with --record`,
    ])
  })

  it('refuses a platform record for a package every platform installs, or for no locked package', (test) => {
    const repo = scratchRepo(test)
    repo.write(installedTree([dep('plain', '1.0.0', 'MIT')], { platforms: { 'plain@1.0.0': 'MIT', 'gone@1.0.0': 'MIT' } }))
    expect(dependencyLicenceErrors(repo.root)).toEqual([
      `${ALLOWLIST_PATH}: plain@1.0.0 is installed on every platform, so its record under platforms is not needed; run the gate with --record`,
      `${ALLOWLIST_PATH}: the record for gone@1.0.0 under platforms names no package in pnpm-lock.yaml; run the gate with --record`,
    ])
  })

  it('refuses a dependency whose licence is not allowed, naming the package and its licence', (test) => {
    const repo = scratchRepo(test)
    repo.write(installedTree([dep('plain', '1.0.0', 'MIT'), dep('copyleft', '2.1.0', 'GPL-3.0-only'), dep('mixed', '1.0.0', 'MIT AND MPL-2.0'), dep('silent', '0.1.0')]))
    expect(dependencyLicenceErrors(repo.root)).toEqual([
      `copyleft@2.1.0: declares GPL-3.0-only, which is not an allowed licence; add an exception with its reason to ${ALLOWLIST_PATH}, or drop the package`,
      `mixed@1.0.0: declares MIT AND MPL-2.0, which is not an allowed licence; add an exception with its reason to ${ALLOWLIST_PATH}, or drop the package`,
      `silent@0.1.0: declares none, which is not an allowed licence; add an exception with its reason to ${ALLOWLIST_PATH}, or drop the package`,
    ])
  })

  it('reads every pnpm root present, with one exception or record covering a package in any of them', (test) => {
    const repo = scratchRepo(test)
    const side = installedTree([dep('shared', '1.0.0', 'MPL-2.0'), dep('site-only', '2.0.0', 'GPL-3.0-only')])
    repo.write({
      ...installedTree([dep('shared', '1.0.0', 'MPL-2.0'), dep('plain', '1.0.0', 'MIT')], {
        exceptions: [
          { package: 'shared', version: '1.0.0', licence: 'MPL-2.0', reason: 'used unmodified' },
          { package: 'nowhere', version: '1.0.0', licence: 'MPL-2.0', reason: 'removed since' },
        ],
      }),
      'delorun/apps/website/package.json': JSON.stringify({ name: '@delorun/website', license: 'MIT' }),
      'delorun/apps/website/pnpm-lock.yaml': side['pnpm-lock.yaml']!,
      ...Object.fromEntries(Object.entries(side).filter(([path]) => path.startsWith('node_modules/')).map(([path, text]) => [`delorun/apps/website/${path}`, text])),
      'delorun/apps/docs/package.json': JSON.stringify({ name: '@delorun/docs', license: 'MIT' }),
    })
    expect(dependencyLicenceErrors(repo.root)).toEqual([
      'delorun/apps/docs/pnpm-lock.yaml: missing, so the dependencies cannot be read',
    ])
    repo.write({ 'delorun/apps/docs/pnpm-lock.yaml': side['pnpm-lock.yaml']! })
    expect(dependencyLicenceErrors(repo.root)).toEqual([
      'delorun/apps/docs/node_modules: the dependencies are not installed; run pnpm --dir delorun/apps/docs install --frozen-lockfile',
    ])
    expect(dependencyLicenceErrors(repo.root, ['.', 'delorun/apps/website'])).toEqual([
      `site-only@2.0.0: declares GPL-3.0-only, which is not an allowed licence; add an exception with its reason to ${ALLOWLIST_PATH}, or drop the package`,
      `${ALLOWLIST_PATH}: the exception for nowhere@1.0.0 names no package in pnpm-lock.yaml, delorun/apps/website/pnpm-lock.yaml; remove it`,
    ])
  })

  it('compares a platform record with the manifest another root installs', (test) => {
    const repo = scratchRepo(test)
    const side = installedTree([dep('native-darwin-arm64', '1.0.0', 'GPL-3.0-only')])
    repo.write({
      ...installedTree([dep('plain', '1.0.0', 'MIT')], {
        absent: ['native-darwin-arm64@1.0.0'],
        skipped: ['native-darwin-arm64@1.0.0'],
        builds: ['native-darwin-arm64@1.0.0'],
        platforms: { 'native-darwin-arm64@1.0.0': 'MIT' },
      }),
      'delorun/apps/website/package.json': JSON.stringify({ name: '@delorun/website', license: 'MIT' }),
      'delorun/apps/website/pnpm-lock.yaml': side['pnpm-lock.yaml']!,
      ...Object.fromEntries(Object.entries(side).filter(([path]) => path.startsWith('node_modules/')).map(([path, text]) => [`delorun/apps/website/${path}`, text])),
    })
    expect(dependencyLicenceErrors(repo.root)).toEqual([
      `native-darwin-arm64@1.0.0: declares GPL-3.0-only, but ${ALLOWLIST_PATH} records MIT under platforms; review the new terms and run the gate with --record`,
      `native-darwin-arm64@1.0.0: declares GPL-3.0-only, which is not an allowed licence; add an exception with its reason to ${ALLOWLIST_PATH}, or drop the package`,
    ])
  })

  it('refuses a tracked pnpm lockfile outside the roots it reads, but not one in a test fixture', (test) => {
    const repo = scratchRepo(test)
    repo.commit({
      ...installedTree([dep('plain', '1.0.0', 'MIT')]),
      'delorun/apps/docs/pnpm-lock.yaml': '{}',
      'delorun/apps/cli/tests/fixtures/home/pnpm-lock.yaml': '{}',
      'delorun/apps/extra/pnpm-lock.yaml': '{}',
    })
    expect(unreadLockfileErrors(repo.root)).toEqual([
      `delorun/apps/extra/pnpm-lock.yaml: a pnpm root the licence gate does not read; add delorun/apps/extra to LOCKFILE_ROOTS in ${GATE_PATH}`,
    ])
  })

  it('installs only the present separate roots that have no install, offline, frozen and without install scripts', (test) => {
    const repo = scratchRepo(test)
    repo.write({
      ...installedTree([dep('plain', '1.0.0', 'MIT')]),
      'delorun/apps/website/package.json': JSON.stringify({ name: '@delorun/website', license: 'MIT' }),
      'delorun/apps/docs/package.json': JSON.stringify({ name: '@delorun/docs', license: 'MIT' }),
      'delorun/apps/docs/node_modules/.modules.yaml': JSON.stringify({ virtualStoreDir: '.pnpm', skipped: [] }),
    })
    const calls: (readonly string[])[] = []
    expect(installSideRoots(repo.root, (args) => {
      calls.push(args)
      return { status: 0, output: 'Done\n' }
    })).toEqual([{ dir: 'delorun/apps/website', errors: [] }])
    expect(calls).toEqual([['--dir', 'delorun/apps/website', 'install', '--frozen-lockfile', '--offline', '--ignore-scripts', '--ignore-pnpmfile']])
    expect(sideRootInstall('delorun/apps/docs')).toEqual(['--dir', 'delorun/apps/docs', 'install', '--frozen-lockfile', '--offline', '--ignore-scripts', '--ignore-pnpmfile'])
  })

  it('keeps pnpm\'s own error lines from a failed offline install, and names the online install a store miss needs', () => {
    const dir = 'delorun/apps/docs'
    const tarball = 'Progress: resolved 1, reused 0\n ERR_PNPM_NO_OFFLINE_TARBALL  A package is missing from the store but cannot download it in offline mode\n'
    expect(sideRootInstallErrors(dir, { status: 1, output: tarball })).toEqual([
      `${dir}: the offline install failed: ERR_PNPM_NO_OFFLINE_TARBALL  A package is missing from the store but cannot download it in offline mode`,
      `${dir}: the pnpm store lacks packages this root locks, and an offline install cannot fetch them; run pnpm --dir ${dir} install --frozen-lockfile --ignore-scripts --ignore-pnpmfile once while online, which fills the store`,
    ])
    expect(sideRootInstallErrors(dir, { status: 1, output: '  ╰─▶ ERR_PNPM_NO_OFFLINE_META: Failed to resolve x in package mirror\n' })).toContain(`${dir}: the pnpm store lacks packages this root locks, and an offline install cannot fetch them; run pnpm --dir ${dir} install --frozen-lockfile --ignore-scripts --ignore-pnpmfile once while online, which fills the store`)
    expect(sideRootInstallErrors(dir, { status: 1, output: ' ERR_PNPM_LOCKFILE_CONFIG_MISMATCH  Cannot proceed with the frozen installation\n' })).toEqual([`${dir}: the offline install failed: ERR_PNPM_LOCKFILE_CONFIG_MISMATCH  Cannot proceed with the frozen installation`])
    expect(sideRootInstallErrors(dir, { status: 1, output: 'one\ntwo\nthree\nfour\n' })).toEqual(['two', 'three', 'four'].map(line => `${dir}: the offline install failed: ${line}`))
    expect(sideRootInstallErrors(dir, { status: 1, output: '' })).toEqual([`${dir}: the offline install failed with status 1 and printed nothing`])
    expect(sideRootInstallErrors(dir, { status: null, output: '\n', error: 'spawnSync pnpm ENOENT' })).toEqual([`${dir}: the offline install did not finish: spawnSync pnpm ENOENT`])
    expect(sideRootInstallErrors(dir, { status: 1, output: '\u001b[31m ERR_PNPM_LOCKFILE_CONFIG_MISMATCH  Cannot proceed\u001b[39m\n' })).toEqual([`${dir}: the offline install failed: ERR_PNPM_LOCKFILE_CONFIG_MISMATCH  Cannot proceed`])
    expect(sideRootInstallErrors(dir, { status: 0, output: ' ERR_PNPM_NOTHING\n' })).toEqual([])
  })

  it('reports an offline install error pnpm prints only on stdout, from the command line', (test) => {
    const repo = scratchRepo(test)
    repo.write({
      ...installedTree([dep('plain', '1.0.0', 'MIT')]),
      'delorun/apps/docs/package.json': JSON.stringify({ name: '@delorun/docs', license: 'MIT', private: true }),
      'delorun/apps/docs/pnpm-lock.yaml': installedTree([dep('plain', '1.0.0', 'MIT')])['pnpm-lock.yaml'] ?? '',
    })
    // A stand-in pnpm that fails the way a store without the root's tarballs does, writing its error to stdout only.
    const bin = join(repo.root, 'stand-in-bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'pnpm'), '#!/bin/sh\necho " ERR_PNPM_NO_OFFLINE_TARBALL  A package is missing from the store but cannot download it in offline mode"\nexit 1\n')
    chmodSync(join(bin, 'pnpm'), 0o755)
    const result = runTsx(repo.root, gatePath('licence'), [], { PATH: `${bin}:${process.env['PATH'] ?? ''}` })
    expect(result.status).toBe(1)
    expect(result.output).toContain('gates:licence: delorun/apps/docs: the offline install failed: ERR_PNPM_NO_OFFLINE_TARBALL  A package is missing from the store but cannot download it in offline mode')
    expect(result.output).toContain('gates:licence: delorun/apps/docs: the pnpm store lacks packages this root locks, and an offline install cannot fetch them; run pnpm --dir delorun/apps/docs install --frozen-lockfile --ignore-scripts --ignore-pnpmfile once while online, which fills the store')
  }, 60_000)

  it('keeps a registry package\'s id from its key, so an entry\'s own version cannot swap in a handwritten record', (test) => {
    const repo = scratchRepo(test)
    const gpl: Installed = { key: 'gpl@2.0.0', manifest: { name: 'gpl', version: '2.0.0', license: 'GPL-3.0-only' }, recorded: '9.9.9' }
    repo.write(installedTree([dep('plain', '1.0.0', 'MIT'), gpl], { builds: ['gpl@2.0.0'], platforms: { 'gpl@9.9.9': 'MIT' } }))
    expect(dependencyLicenceErrors(repo.root)).toEqual([
      `gpl@2.0.0: pnpm installs it only on some platforms, and ${ALLOWLIST_PATH} records no licence for it under platforms; run the gate with --record`,
      `${ALLOWLIST_PATH}: the record for gpl@9.9.9 under platforms names no package in pnpm-lock.yaml; run the gate with --record`,
    ])
    repo.write(installedTree([dep('plain', '1.0.0', 'MIT'), gpl], { builds: ['gpl@2.0.0'], platforms: { 'gpl@2.0.0': 'MIT' } }))
    expect(dependencyLicenceErrors(repo.root)).toEqual([
      `gpl@2.0.0: declares GPL-3.0-only, but ${ALLOWLIST_PATH} records MIT under platforms; review the new terms and run the gate with --record`,
    ])
  })

  it('takes the version a tarball entry records, as the key holds no plain version', (test) => {
    const repo = scratchRepo(test)
    const tarball: Installed = { key: 'xlsx@https://cdn.example/xlsx-0.20.3/xlsx-0.20.3.tgz', manifest: { name: 'xlsx', version: '0.20.3', license: 'Apache-2.0' }, recorded: '0.20.3' }
    repo.write(installedTree([dep('plain', '1.0.0', 'MIT'), tarball]))
    expect(dependencyLicenceErrors(repo.root)).toEqual([])
  })

  it('skips a package pnpm left in its store after an install that no longer reaches it, and says how many', (test) => {
    const repo = scratchRepo(test)
    repo.write({
      ...installedTree([dep('plain', '1.0.0', 'MIT')]),
      // The version an earlier lockfile installed: pnpm keeps it in the store, but its record of the install drops it.
      'node_modules/.pnpm/plain@0.9.0/node_modules/plain/package.json': JSON.stringify({ name: 'plain', version: '0.9.0', license: 'GPL-3.0-only' }),
      'node_modules/.pnpm/gone@1.0.0/node_modules/gone/package.json': JSON.stringify({ name: 'gone', version: '1.0.0', license: 'GPL-3.0-only' }),
    })
    const notes: string[] = []
    expect(dependencyLicenceErrors(repo.root, undefined, note => notes.push(note))).toEqual([])
    expect(notes).toEqual(['node_modules: skipped 2 package(s) pnpm left in its store that the install no longer reaches'])
  })

  it('refuses an installed package the install reaches but no lockfile entry maps to, or any unmapped one without pnpm\'s record of the install', (test) => {
    const repo = scratchRepo(test)
    const tree = installedTree([dep('plain', '1.0.0', 'MIT'), dep('stale', '1.0.0', 'GPL-3.0-only')])
    repo.write(tree)
    // The lockfile moved on, and the install was not run again: pnpm's record still lists the old package.
    repo.write({ 'pnpm-lock.yaml': installedTree([dep('plain', '1.0.0', 'MIT')])['pnpm-lock.yaml'] ?? '' })
    expect(dependencyLicenceErrors(repo.root)).toEqual(['stale@1.0.0: installed under node_modules, but no entry in pnpm-lock.yaml maps to it, so its licence is not judged; run pnpm install'])
    const unknown = 'node_modules: 1 installed package(s) that no entry in pnpm-lock.yaml maps to (stale@1.0.0), and pnpm\'s record of the install, node_modules/.pnpm/lock.yaml, is missing or unreadable, so they cannot be told from packages pnpm left behind; remove node_modules and run pnpm install'
    repo.write({ 'node_modules/.pnpm/lock.yaml': JSON.stringify({ packages: 'not a map' }) })
    expect(dependencyLicenceErrors(repo.root)).toEqual([unknown])
    rmSync(join(repo.root, 'node_modules/.pnpm/lock.yaml'))
    expect(dependencyLicenceErrors(repo.root)).toEqual([unknown])
  })

  it('judges a package the lockfile locks even when pnpm\'s record of the install leaves it out', (test) => {
    const repo = scratchRepo(test)
    const tree = installedTree([dep('plain', '1.0.0', 'MIT'), dep('copyleft', '2.1.0', 'GPL-3.0-only')])
    repo.write({ ...tree, 'node_modules/.pnpm/lock.yaml': installedTree([dep('plain', '1.0.0', 'MIT')])['pnpm-lock.yaml'] ?? '' })
    expect(dependencyLicenceErrors(repo.root)).toEqual(['copyleft@2.1.0: declares GPL-3.0-only, which is not an allowed licence; add an exception with its reason to delorun/apps/tools/src/checks/gates/licence.allowlist.json, or drop the package'])
  })

  it('refuses one name and version installed twice with different licences, and a store manifest without a name and version', (test) => {
    const repo = scratchRepo(test)
    repo.write({
      ...installedTree([dep('plain', '1.0.0', 'MIT')]),
      'node_modules/.pnpm/plain@1.0.0_peer/node_modules/plain/package.json': JSON.stringify({ name: 'plain', version: '1.0.0', license: 'GPL-3.0-only' }),
      'node_modules/.pnpm/broken@1.0.0/node_modules/broken/package.json': JSON.stringify({ license: 'MIT' }),
    })
    const errors = dependencyLicenceErrors(repo.root)
    expect(errors).toHaveLength(2)
    expect(errors).toContainEqual(expect.stringMatching(/^plain@1\.0\.0: installed twice, declaring (MIT and GPL-3\.0-only|GPL-3\.0-only and MIT)$/))
    expect(errors).toContainEqual(expect.stringMatching(/broken\/package\.json: an installed manifest without a name and version, so its licence cannot be judged$/))
  })

  it('refuses a store package directory without a package.json, at either depth, so nothing installed goes unjudged', (test) => {
    const repo = scratchRepo(test)
    repo.write({
      ...installedTree([dep('plain', '1.0.0', 'MIT')]),
      'node_modules/.pnpm/bare@1.0.0/node_modules/bare/index.js': 'module.exports = 1\n',
      'node_modules/.pnpm/@scope+bare@1.0.0/node_modules/@scope/bare/index.js': 'module.exports = 1\n',
    })
    expect(dependencyLicenceErrors(repo.root).sort()).toEqual([
      `${join(repo.root, 'node_modules/.pnpm/@scope+bare@1.0.0/node_modules/@scope/bare')}: a package directory in pnpm's store without a package.json, so its licence cannot be judged`,
      `${join(repo.root, 'node_modules/.pnpm/bare@1.0.0/node_modules/bare')}: a package directory in pnpm's store without a package.json, so its licence cannot be judged`,
    ])
  })

  it('refuses a link where pnpm writes a store entry or its own package, and keeps ignoring pnpm\'s dependency links', (test) => {
    const repo = scratchRepo(test)
    repo.write({
      ...installedTree([dep('plain', '1.0.0', 'MIT'), dep('helper', '1.0.0', 'MIT')]),
      'elsewhere/linked@1.0.0/node_modules/linked/package.json': JSON.stringify({ name: 'linked', version: '1.0.0', license: 'GPL-3.0-only' }),
      'elsewhere/own/package.json': JSON.stringify({ name: 'own', version: '1.0.0', license: 'GPL-3.0-only' }),
    })
    const store = join(repo.root, 'node_modules/.pnpm')
    // pnpm's own link: plain depends on helper, so plain's entry links helper's package.
    symlinkSync('../../helper@1.0.0/node_modules/helper', join(store, 'plain@1.0.0/node_modules/helper'))
    // pnpm's hoisting folder: links to entries, and its folder of executable links.
    mkdirSync(join(store, 'node_modules/.bin'), { recursive: true })
    symlinkSync('../helper@1.0.0/node_modules/helper', join(store, 'node_modules/helper'))
    expect(dependencyLicenceErrors(repo.root)).toEqual([])
    symlinkSync(join(repo.root, 'elsewhere/linked@1.0.0'), join(store, 'linked@1.0.0'))
    mkdirSync(join(store, 'own@1.0.0/node_modules'), { recursive: true })
    symlinkSync(join(repo.root, 'elsewhere/own'), join(store, 'own@1.0.0/node_modules/own'))
    // A scope folder that is a link, beside the entry's own package.
    symlinkSync(join(repo.root, 'elsewhere'), join(store, 'plain@1.0.0/node_modules/@scope'))
    expect(dependencyLicenceErrors(repo.root).sort()).toEqual([
      `${join(store, 'linked@1.0.0')}: a link where pnpm's store holds a directory, so the packages behind it are not judged`,
      `${join(store, 'own@1.0.0')}: a store entry with no package directory of its own, only links, so its package is not judged`,
      `${join(store, 'plain@1.0.0/node_modules/@scope')}: a link where pnpm's store holds a scope folder, so the packages behind it are not judged`,
    ])
  })

  it('judges a package directory in pnpm\'s hoisting folder, which holds only links', (test) => {
    const repo = scratchRepo(test)
    repo.write({
      // The lockfile locks it, and its only copy is the directory in the hoisting folder.
      ...installedTree([dep('plain', '1.0.0', 'MIT')], { absent: ['hoisted@1.0.0'] }),
      'node_modules/.pnpm/node_modules/hoisted/package.json': JSON.stringify({ name: 'hoisted', version: '1.0.0', license: 'GPL-3.0-only' }),
    })
    expect(dependencyLicenceErrors(repo.root)).toEqual([`hoisted@1.0.0: declares GPL-3.0-only, which is not an allowed licence; add an exception with its reason to ${ALLOWLIST_PATH}, or drop the package`])
  })

  it('refuses a tarball entry whose recorded version takes on the id of another locked package', (test) => {
    const repo = scratchRepo(test)
    const tree = installedTree([dep('plain', '1.0.0', 'MIT')], { platforms: { 'plain@1.0.0': 'MIT' } })
    const lock = JSON.parse(tree['pnpm-lock.yaml'] ?? '{}') as { packages: Record<string, unknown> }
    // A build pnpm skips on this machine, so only its record could vouch for it, and the record is the registry package's.
    lock.packages['plain@https://cdn.example/plain-gpl.tgz'] = { resolution: { tarball: 'https://cdn.example/plain-gpl.tgz' }, version: '1.0.0', os: ['darwin'] }
    repo.write({ ...tree, 'pnpm-lock.yaml': JSON.stringify(lock) })
    const refusal = 'pnpm-lock.yaml: plain@https://cdn.example/plain-gpl.tgz records version 1.0.0, so it and plain@1.0.0 both name plain@1.0.0, and their licences cannot be told apart'
    expect(dependencyLicenceErrors(repo.root)).toContainEqual(refusal)
    // The same refusal when the tarball's entry comes first in the lockfile.
    const { 'plain@1.0.0': registry, ...rest } = lock.packages
    repo.write({ 'pnpm-lock.yaml': JSON.stringify({ ...lock, packages: { ...rest, 'plain@1.0.0': registry } }) })
    expect(dependencyLicenceErrors(repo.root)).toContainEqual(refusal)
  })

  it('refuses a lockfile package that is neither installed nor skipped', (test) => {
    const repo = scratchRepo(test)
    repo.write(installedTree([dep('plain', '1.0.0', 'MIT')], { absent: ['missing@1.0.0'] }))
    expect(dependencyLicenceErrors(repo.root)).toEqual(['missing@1.0.0: in pnpm-lock.yaml but not installed; run pnpm install'])
  })

  it('refuses an exception that records other terms, names no locked package, is not needed, or is listed twice', (test) => {
    const repo = scratchRepo(test)
    repo.write(installedTree([dep('changed', '1.0.0', 'GPL-3.0-only'), dep('plain', '1.0.0', 'MIT')], {
      exceptions: [
        { package: 'changed', version: '1.0.0', licence: 'MPL-2.0', reason: 'was MPL' },
        { package: 'plain', version: '1.0.0', licence: 'MIT', reason: 'not needed' },
        { package: 'gone', version: '1.0.0', licence: 'MPL-2.0', reason: 'removed since' },
        { package: 'gone', version: '1.0.0', licence: 'MPL-2.0', reason: 'removed since' },
      ],
    }))
    expect(dependencyLicenceErrors(repo.root)).toEqual([
      `${ALLOWLIST_PATH}: gone@1.0.0 is listed twice`,
      `changed@1.0.0: declares GPL-3.0-only, but its exception in ${ALLOWLIST_PATH} records MPL-2.0; review the new terms`,
      `plain@1.0.0: declares MIT, which is allowed, so its exception in ${ALLOWLIST_PATH} is not needed`,
      `${ALLOWLIST_PATH}: the exception for gone@1.0.0 names no package in pnpm-lock.yaml; remove it`,
    ])
  })

  /**
   * A package's manifest as its host ships it inside its own `node_modules`, as pnpm unpacks a bundled dependency.
   * @param host - the host's `name@version`.
   * @param path - the bundled package's path below the host's own folder, such as `node_modules/inner`.
   * @param name - the bundled package's name.
   * @param version - its version.
   * @param license - its declared licence.
   * @returns the file to write.
   */
  const bundledFile = (host: string, path: string, name: string, version: string, license: string): Record<string, string> => {
    const at = host.indexOf('@', 1)
    const hostName = host.slice(0, at)
    return { [`node_modules/.pnpm/${hostName.replace('/', '+')}@${host.slice(at + 1)}/node_modules/${hostName}/${path}/package.json`]: JSON.stringify({ name, version, license }) }
  }

  it('refuses a disallowed package an allowed one bundles, at any depth, naming the host (#207)', (test) => {
    const repo = scratchRepo(test)
    repo.write({
      ...installedTree([dep('host', '1.0.0', 'MIT'), dep('@scope/other', '2.0.0', 'ISC')]),
      ...bundledFile('host@1.0.0', 'node_modules/gpl', 'gpl', '3.0.0', 'GPL-3.0-only'),
      ...bundledFile('host@1.0.0', 'node_modules/fine/node_modules/@deep/agpl', '@deep/agpl', '1.0.0', 'AGPL-3.0-only'),
      ...bundledFile('host@1.0.0', 'node_modules/fine', 'fine', '1.0.0', 'MIT'),
      ...bundledFile('@scope/other@2.0.0', 'node_modules/gpl', 'gpl', '3.0.0', 'GPL-3.0-only'),
    })
    expect(dependencyLicenceErrors(repo.root).sort()).toEqual([
      `@deep/agpl@1.0.0 (bundled inside host@1.0.0, which ships it in its own node_modules): declares AGPL-3.0-only, which is not an allowed licence; add an exception with its reason to ${ALLOWLIST_PATH}, or drop the package`,
      `gpl@3.0.0 (bundled inside @scope/other@2.0.0, host@1.0.0, which ship it in their own node_modules): declares GPL-3.0-only, which is not an allowed licence; add an exception with its reason to ${ALLOWLIST_PATH}, or drop the package`,
    ])
  })

  it('takes an exception for a bundled package by name and version, keeps it as needed, and refuses one whose terms changed (#207)', (test) => {
    const repo = scratchRepo(test)
    repo.write({
      ...installedTree([dep('host', '1.0.0', 'MIT')], {
        exceptions: [
          { package: 'kept', version: '1.0.0', licence: 'MPL-2.0', reason: 'file-level copyleft, shipped unchanged' },
          { package: 'changed', version: '1.0.0', licence: 'MPL-2.0', reason: 'was MPL' },
        ],
      }),
      ...bundledFile('host@1.0.0', 'node_modules/kept', 'kept', '1.0.0', 'MPL-2.0'),
      ...bundledFile('host@1.0.0', 'node_modules/changed', 'changed', '1.0.0', 'GPL-3.0-only'),
    })
    expect(dependencyLicenceErrors(repo.root)).toEqual([
      `changed@1.0.0 (bundled inside host@1.0.0, which ships it in its own node_modules): declares GPL-3.0-only, but its exception in ${ALLOWLIST_PATH} records MPL-2.0; review the new terms`,
    ])
  })

  it('refuses a folder inside a package\'s own node_modules that it cannot read as a package, and reads no dot folder (#207)', (test) => {
    const repo = scratchRepo(test)
    repo.write({
      ...installedTree([dep('host', '1.0.0', 'MIT')]),
      'node_modules/.pnpm/host@1.0.0/node_modules/host/node_modules/odd/readme.md': 'not a package',
      'node_modules/.pnpm/host@1.0.0/node_modules/host/node_modules/.cache/x/package.json': JSON.stringify({ name: 'x', version: '1.0.0', license: 'GPL-3.0-only' }),
    })
    expect(dependencyLicenceErrors(repo.root)).toEqual([
      `${join(repo.root, 'node_modules/.pnpm/host@1.0.0/node_modules/host/node_modules/odd')}: a directory inside host@1.0.0's own node_modules without a package.json, so a package it may bundle cannot be judged`,
    ])
  })

  it('refuses a tree with no allow-list, no lockfile or no install', (test) => {
    const full = installedTree([dep('plain', '1.0.0', 'MIT')])
    const without = (name: string): Record<string, string> => Object.fromEntries(Object.entries(full).filter(([path]) => path !== name))

    const noAllowlist = scratchRepo(test)
    noAllowlist.write(without(ALLOWLIST_PATH))
    expect(dependencyLicenceErrors(noAllowlist.root)).toEqual([`${ALLOWLIST_PATH}: missing, so no licence is allowed`])

    const noLockfile = scratchRepo(test)
    noLockfile.write(without('pnpm-lock.yaml'))
    expect(dependencyLicenceErrors(noLockfile.root)).toEqual(['pnpm-lock.yaml: missing, so the dependencies cannot be read'])

    const notInstalled = scratchRepo(test)
    notInstalled.write(without('node_modules/.modules.yaml'))
    expect(dependencyLicenceErrors(notInstalled.root)).toEqual(['node_modules: the dependencies are not installed; run pnpm install'])
  })

  it('exits 1 with the violation and 0 on a clean tree, from the command line', (test) => {
    const bad = scratchRepo(test)
    bad.write({ ...installedTree([dep('plain', '1.0.0', 'MIT')]), 'delorun/packages/core/package.json': JSON.stringify({ license: 'ISC' }) })
    const failed = runTsx(bad.root, gatePath('licence'))
    expect(failed.status).toBe(1)
    expect(failed.output).toContain('delorun/packages/core/package.json: declares ISC, not MIT')

    const gpl = scratchRepo(test)
    gpl.write(installedTree([dep('plain', '1.0.0', 'MIT'), dep('copyleft', '2.1.0', 'GPL-3.0-only')]))
    const refused = runTsx(gpl.root, gatePath('licence'))
    expect(refused.status).toBe(1)
    expect(refused.output).toContain('copyleft@2.1.0: declares GPL-3.0-only, which is not an allowed licence')

    const good = scratchRepo(test)
    good.write(installedTree([dep('plain', '1.0.0', 'MIT')]))
    expect(runTsx(good.root, gatePath('licence')).status).toBe(0)
  }, 60_000)

  it('installs a separate root only offline, and reports the install command when the store cannot supply it', (test) => {
    const repo = scratchRepo(test)
    const side = installedTree([dep('not-in-any-store', '9.9.9', 'MIT')])
    repo.write({
      ...installedTree([dep('plain', '1.0.0', 'MIT')]),
      'delorun/apps/release-channel/deploy/package.json': JSON.stringify({ name: '@delorun/release-channel-deploy', license: 'MIT', private: true, dependencies: { 'not-in-any-store': '9.9.9' } }),
      'delorun/apps/release-channel/deploy/pnpm-lock.yaml': side['pnpm-lock.yaml']!,
    })
    const result = runTsx(repo.root, gatePath('licence'))
    expect(result.status).toBe(1)
    expect(result.output).toContain('delorun/apps/release-channel/deploy/node_modules: the dependencies are not installed; run pnpm --dir delorun/apps/release-channel/deploy install --frozen-lockfile')
    expect(existsSync(join(repo.root, 'delorun/apps/release-channel/deploy/node_modules/.modules.yaml'))).toBe(false)
  }, 60_000)
})
