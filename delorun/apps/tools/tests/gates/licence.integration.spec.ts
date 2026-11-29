import { describe, expect, it } from 'vitest'
import { ALLOWLIST_PATH, dependencyLicenceErrors, licenceAllowed, licenceErrors } from '../../src/checks/gates/licence.ts'
import { scratchRepo, runTsx, gatePath } from './support.ts'

const MIT_LICENSE = 'MIT License\n\nCopyright (c) 2026 Fixture\n\nPermission is hereby granted, free of charge, to any person obtaining a copy\n'

const ALLOWED = ['MIT', 'ISC', 'BSD-2-Clause', 'BSD-3-Clause', 'Apache-2.0', '0BSD', 'BlueOak-1.0.0', 'CC0-1.0']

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
  readonly reason: string
}

/**
 * The files of an installed pnpm tree: the lockfile naming every package, pnpm's state file with the skipped platform
 * packages, one virtual-store entry per installed package (holding a link-like sibling that is not a directory), and the
 * allow-list.
 * @param installed - the packages present in the virtual store.
 * @param options - lockfile packages that are not installed, the skipped ids, and the exceptions.
 * @returns the files to write into a scratch repository.
 */
function installedTree(installed: readonly Installed[], options: { absent?: readonly string[]; skipped?: readonly string[]; exceptions?: readonly Exception[] } = {}): Record<string, string> {
  const entries = [
    ...installed.map(dep => `  '${dep.key}':\n    resolution: {integrity: sha512-x}\n${dep.recorded === undefined ? '' : `    version: ${dep.recorded}\n`}`),
    ...(options.absent ?? []).map(key => `  '${key}':\n    resolution: {integrity: sha512-x}\n`),
  ]
  const files: Record<string, string> = {
    'LICENSE': MIT_LICENSE,
    'delorun/packages/core/package.json': JSON.stringify({ name: '@delorun/core', license: 'MIT' }),
    'pnpm-lock.yaml': `lockfileVersion: '9.0'\n\nimporters:\n\n  .: {}\n\npackages:\n\n${entries.join('\n')}`,
    'node_modules/.modules.yaml': JSON.stringify({ virtualStoreDir: '.pnpm', skipped: options.skipped ?? [] }),
    [ALLOWLIST_PATH]: JSON.stringify({ licences: ALLOWED, exceptions: options.exceptions ?? [] }),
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

  it('refuses a Delorun package that declares another licence, and one that declares none', (test) => {
    const repo = scratchRepo(test)
    repo.write({
      'LICENSE': MIT_LICENSE,
      'delorun/packages/core/package.json': JSON.stringify({ name: '@delorun/core', license: 'Apache-2.0' }),
      'delorun/apps/web/package.json': JSON.stringify({ name: '@delorun/web' }),
      'delorun/apps/web/node_modules/dep/package.json': JSON.stringify({ license: 'Apache-2.0' }),
    })
    expect(licenceErrors(repo.root).sort()).toEqual([
      'delorun/apps/web/package.json: declares no licence, not MIT',
      'delorun/packages/core/package.json: declares Apache-2.0, not MIT',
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
  })

  it('passes installed dependencies whose licences are allowed or excepted, and skips the platform packages pnpm skipped', (test) => {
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
      exceptions: [
        { package: 'excepted', version: '4.0.0', licence: 'MPL-2.0', reason: 'used unmodified' },
        { package: '@scope/native-darwin-arm64', version: '2.0.0', licence: 'MPL-2.0', reason: 'another platform\'s build' },
      ],
    }))
    expect(dependencyLicenceErrors(repo.root)).toEqual([])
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
})
