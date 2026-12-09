/**
 * The sharing rules: which checks the machine-wide store serves, which are security class, and what each key covers
 * beyond the declared inputs.
 */
import { describe, expect, it } from 'vitest'
import type { Check, ForkPackage, UpstreamPackage } from '../src/checks/plan.ts'
import { declarationReaders, dependencyClosure, scopedDirs, securityPackageDirs, shareRule, sharingPolicy, SHARE_RULES, type SharingFacts } from '../src/checks/sharing.ts'

const pkg = (dir: string, forkDependencies: string[] = [], buildOutputs: string[] = []): ForkPackage => ({ name: `@delorun/${dir.split('/').at(-1) ?? ''}`, dir, forkDependencies, upstreamDependencies: [], ownWorkspace: false, ...buildOutputs.length > 0 ? { buildOutputs } : {} })
const upstream = (dir: string, dependencies: string[] = [], security = false): UpstreamPackage => ({ name: `@deepseek-ai/${dir.split('/').at(-1) ?? ''}`, dir, dependencies, runtimeDependencies: dependencies, specs: 1, ...security ? { security: true } : {} })
const check = (id: string, extra: Partial<Check> = {}): Check => ({ id, group: id.split(':')[0] ?? id, title: id, cwd: '', command: ['node'], needs: [], tiers: ['changed'], cpus: 1, memoryBytes: 1, budget: { memoryGiB: 1 }, inputs: ['**'], ...extra })

const packages = [
  pkg('delorun/packages/trash'),
  pkg('delorun/packages/plugin-trash', ['@delorun/trash'], ['lib/index.js']),
  pkg('delorun/packages/plugin-sidebar', ['@delorun/plugin-trash']),
  pkg('delorun/apps/tools', ['@delorun/plugin-sidebar']),
  pkg('delorun/packages/cycle-a', ['@delorun/cycle-b']),
  pkg('delorun/packages/cycle-b', ['@delorun/cycle-a']),
]
const facts: SharingFacts = {
  packages,
  upstream: [upstream('packages/fs/tool-fs', [], true), upstream('packages/fs/tool-fs-search', ['@deepseek-ai/tool-fs']), upstream('packages/web/fetch')],
  securityPackages: ['delorun/packages/trash'],
  declarationReaders: ['delorun/packages/plugin-sidebar/tsconfig.json'],
}
const policy = sharingPolicy(facts)

describe('the sharing rules', () => {
  it('take an id\'s own entry, then its families\', and name no rule for an unaudited check', () => {
    expect(shareRule('typecheck:delorun:cli')).toBe(SHARE_RULES['typecheck:delorun'])
    expect(shareRule('typecheck:upstream')).toBe(SHARE_RULES['typecheck:upstream'])
    expect(shareRule('tests:fork:integration')).toBe(SHARE_RULES['tests:fork'])
    expect(shareRule('gates:new')).toBeUndefined()
    expect(policy.unshared(check('gates:new'))).toBe('its inputs have not been audited for sharing')
  })

  it('share an audited check and refuse one that reads history, naming the reason', () => {
    expect(policy.unshared(check('gates:package-states'))).toBeUndefined()
    expect(policy.unshared(check('gates:plugin-sentences'))).toBeUndefined()
    expect(policy.unshared(check('gates:dco'))).toMatch(/^reads the range's commits/)
    expect(policy.unshared(check('typecheck:upstream'))).toMatch(/^writes the declarations/)
  })

  it('mark the security-class checks, and the unscoped suites, which run the security packages', () => {
    const security = Object.keys(SHARE_RULES).filter(id => policy.security(check(id)))
    expect(security).toEqual(['gates:secrets', 'gates:personal-data', 'gates:infrastructure', 'gates:security-digests', 'gates:fundamentals', 'gates:security-core', 'tests:fork', 'tests:upstream-changed'])
  })

  it('share a Delorun program\'s typecheck unless the program reads emitted declarations', () => {
    const program = (config: string): Check => check(`typecheck:delorun:${config}`, { command: ['tsc', '--noEmit', '-p', config] })
    expect(policy.unshared(program('delorun/packages/trash/tsconfig.json'))).toBeUndefined()
    expect(policy.unshared(program('delorun/packages/plugin-sidebar/tsconfig.json'))).toBe('delorun/packages/plugin-sidebar/tsconfig.json reads emitted declarations, which no key covers')
    expect(policy.unshared(check('typecheck:delorun:odd', { command: ['tsc'] }))).toBeUndefined()
  })

  it('refuse a fork-suite pass that runs a package reading state outside its key, and mark one that runs a security package', () => {
    const suite = (scope?: string[]): Check => check('tests:fork', scope === undefined ? {} : { scope })
    expect(policy.unshared(suite(['delorun/packages/plugin-sidebar/']))).toBeUndefined()
    expect(policy.security(suite(['delorun/packages/plugin-sidebar/']))).toBe(false)
    expect(policy.unshared(suite(['delorun/packages/trash/']))).toBeUndefined()
    expect(policy.security(suite(['delorun/packages/trash/tests/a.spec.ts']))).toBe(true)
    expect(policy.unshared(suite(['delorun/apps/tools/']))).toBe('it runs the specs of delorun/apps/tools, which read state outside the key')
    // The whole suite runs every package.
    expect(policy.unshared(suite())).toMatch(/delorun\/apps\/tools/)
    expect(policy.security(suite())).toBe(true)
  })

  it('mark the changed-upstream lane security class when it runs a security-ledger package or a direct dependent of one', () => {
    const lane = (scope?: string[]): Check => check('tests:upstream-changed', scope === undefined ? {} : { scope })
    expect(policy.security(lane(['packages/web/fetch/']))).toBe(false)
    expect(policy.security(lane(['packages/fs/tool-fs-search/']))).toBe(true)
    expect(policy.security(lane(['packages/fs/tool-fs/']))).toBe(true)
    expect(policy.unshared(lane(['packages/fs/tool-fs/']))).toBeUndefined()
    expect(policy.stateFiles(lane())).toEqual(['packages/experimental/liveshare/lib/typert.remote-client.js'])
    expect(policy.stateFiles(check('jsdoc'))).toEqual([])
  })

  it('key the source of the Delorun packages a command runs and of their dependencies, and upstream\'s scripts', () => {
    expect(policy.codeInputs(check('gates:x', { command: ['tsx', 'delorun/apps/tools/src/checks/gates/x.ts'] }))).toEqual([
      'delorun/apps/tools/package.json', 'delorun/apps/tools/src/**',
      'delorun/packages/plugin-sidebar/package.json', 'delorun/packages/plugin-sidebar/src/**',
      'delorun/packages/plugin-trash/package.json', 'delorun/packages/plugin-trash/src/**',
      'delorun/packages/trash/package.json', 'delorun/packages/trash/src/**',
    ])
    expect(policy.codeInputs(check('generated:notices', { command: ['tsx', 'scripts/gen.ts', 'scripts/other.ts'] }))).toEqual(['scripts/**'])
    expect(policy.codeInputs(check('tests:fork', { command: ['vitest', 'run'] }))).toEqual([])
    // The packages a suite is narrowed to, and a spec file, are not code the command runs.
    expect(policy.codeInputs(check('tests:fork', { command: ['vitest', 'run', 'delorun/apps/tools/', 'delorun/packages/trash/tests/a.spec.ts', 'delorun/packages/trash/tests/b.test.tsx'] }))).toEqual([])
  })
})

describe('the package facts', () => {
  it('follow dependencies through a cycle and ignore an unknown directory', () => {
    expect(dependencyClosure(packages, ['delorun/packages/cycle-a', 'delorun/nowhere'])).toEqual(['delorun/packages/cycle-a', 'delorun/packages/cycle-b'])
  })

  it('find the package directories a scope runs', () => {
    expect(scopedDirs(['delorun/packages/trash/', 'delorun/packages/plugin-trash/tests/x.spec.ts'], ['delorun/packages/trash', 'delorun/packages/plugin-trash', 'delorun/packages/tra'])).toEqual(['delorun/packages/trash', 'delorun/packages/plugin-trash'])
    expect(scopedDirs(undefined, ['a', 'b'])).toEqual(['a', 'b'])
  })

  it('take the security packages from the files the enforced fundamentals name', () => {
    expect(securityPackageDirs(['delorun/packages/trash/src/a.ts', 'delorun/packages/trash/tests/b.spec.ts', 'delorun/apps/cli/src/c.ts', 'packages/fs/tool-fs/src/d.ts', 'delorun/docs/x.md'])).toEqual(['delorun/apps/cli', 'delorun/packages/trash'])
  })

  it('list the programs that read emitted declarations: references, the CLI, and a dependency with a build', () => {
    expect(declarationReaders([
      { config: 'delorun/packages/trash/tsconfig.json', references: false },
      { config: 'delorun/packages/trash/tsconfig.tests.json', references: true },
      { config: 'delorun/packages/plugin-trash/tsconfig.json', references: false },
      { config: 'delorun/packages/plugin-sidebar/tsconfig.json', references: false },
      { config: 'delorun/apps/cli/tsconfig.json', references: false },
      { config: 'tsconfig.json', references: false },
    ], packages)).toEqual(['delorun/apps/cli/tsconfig.json', 'delorun/packages/plugin-sidebar/tsconfig.json', 'delorun/packages/trash/tsconfig.tests.json'])
  })
})
