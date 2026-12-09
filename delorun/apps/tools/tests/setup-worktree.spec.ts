import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { LOCKFILE_ROOTS } from '../src/checks/gates/licence.ts'
import { LEFTHOOK_LOCAL_CONTENT, nodeProblem, parseNodeRelease, pinnedNode, pinnedPnpm, separateRootInstalls, setupSteps, step, stepFailure, writeHooksFile } from '../src/setup-worktree.ts'

describe('setup-worktree', () => {
  it('installs every separate pnpm root the licence gate reads, the release channel\'s deploy tooling among them', () => {
    const root = mkdtempSync(join(tmpdir(), 'setup-worktree-'))
    const separate = LOCKFILE_ROOTS.filter(dir => dir !== '.')
    for (const dir of separate) {
      mkdirSync(join(root, dir), { recursive: true })
      writeFileSync(join(root, dir, 'package.json'), '{}\n')
    }
    expect(separateRootInstalls(root)).toEqual(separate.map(dir => ['--dir', dir, 'install', '--frozen-lockfile']))
    // The setup runs them, after the root install and before the hooks.
    expect(setupSteps(root).filter(([command]) => command === 'pnpm').map(([, args]) => args)).toEqual([['install', '--frozen-lockfile'], ...separate.map(dir => ['--dir', dir, 'install', '--frozen-lockfile'])])
    expect(setupSteps(root)).toContainEqual(['pnpm', ['--dir', 'delorun/apps/release-channel/deploy', 'install', '--frozen-lockfile']])
    // A checkout without one of them, such as an older branch, installs the others.
    expect(separateRootInstalls(mkdtempSync(join(tmpdir(), 'setup-worktree-')))).toEqual([])
  })

  it('reads the pinned Node release from .nvmrc, a major alone or a full release', () => {
    const root = mkdtempSync(join(tmpdir(), 'setup-worktree-'))
    expect(pinnedNode(root)).toBeUndefined()
    writeFileSync(join(root, '.nvmrc'), '24\n')
    expect(pinnedNode(root)).toEqual([24])
    writeFileSync(join(root, '.nvmrc'), 'v24.22.0\n')
    expect(pinnedNode(root)).toEqual([24, 22, 0])
    writeFileSync(join(root, '.nvmrc'), 'lts/*\n')
    expect(pinnedNode(root)).toBeUndefined()
    expect(parseNodeRelease('24.22')).toBeUndefined()
  })

  it('pins the release the release toolchain builds with', () => {
    const repository = join(import.meta.dirname, '../../../..')
    const toolchain = JSON.parse(readFileSync(join(repository, 'delorun/apps/release/toolchain.json'), 'utf8')) as { node: { version: string } }
    expect(pinnedNode(repository)).toEqual(parseNodeRelease(toolchain.node.version))
    const manifest = JSON.parse(readFileSync(join(repository, 'package.json'), 'utf8')) as { engines: { node: string } }
    expect(manifest.engines.node).toBe(`>=${toolchain.node.version}`)
  })

  it('writes lefthook-local.yml extending delorun/lefthook.yml, and keeps an existing file that extends it', () => {
    const root = mkdtempSync(join(tmpdir(), 'setup-worktree-'))
    expect(writeHooksFile(root)).toBe(true)
    expect(readFileSync(join(root, 'lefthook-local.yml'), 'utf8')).toBe(LEFTHOOK_LOCAL_CONTENT)
    writeFileSync(join(root, 'lefthook-local.yml'), 'extends: [delorun/lefthook.yml]\npre-commit:\n  jobs: []\n')
    expect(writeHooksFile(root)).toBe(false)
    expect(readFileSync(join(root, 'lefthook-local.yml'), 'utf8')).toContain('pre-commit:')
  })

  it('refuses an existing lefthook-local.yml that does not extend delorun/lefthook.yml, a commented one included', () => {
    const root = mkdtempSync(join(tmpdir(), 'setup-worktree-'))
    for (const text of ['extends:\n  - other.yml\n', '# extends: [delorun/lefthook.yml]\n']) {
      writeFileSync(join(root, 'lefthook-local.yml'), text)
      expect(() => writeHooksFile(root)).toThrow('does not extend delorun/lefthook.yml, so Delorun\'s hooks would not run')
    }
  })

  it('refuses another major than the pin, and an earlier release of its major than the pinned one (#506)', () => {
    expect(nodeProblem('v24.22.0', [24, 22, 0])).toBeUndefined()
    expect(nodeProblem('v24.22.1', [24, 22, 0])).toBeUndefined()
    expect(nodeProblem('v24.23.0', [24, 22, 0])).toBeUndefined()
    expect(nodeProblem('v24.21.0', [24, 22, 0])).toContain('pins Node 24.22.0 or a later 24.x')
    expect(nodeProblem('v24.21.0', [24, 22, 0])).toContain('zstdDecompressSync')
    expect(nodeProblem('v24.9.9', [24, 22, 0])).toContain('pins Node 24.22.0')
    expect(nodeProblem('v26.12.1', [24, 22, 0])).toContain('pins Node 24.22.0 (.nvmrc)')
    expect(nodeProblem('v26.12.1', [24])).toContain('pins Node 24 (.nvmrc)')
    expect(nodeProblem('v24.1.0', [24])).toBeUndefined()
    expect(nodeProblem('v26.12.1', undefined)).toBeUndefined()
  })

  it('names a step\'s program that is not installed, and how to get pnpm without root (#507)', () => {
    const missing = Object.assign(new Error('spawnSync pnpm ENOENT'), { code: 'ENOENT' })
    const said = stepFailure('pnpm', ['install', '--frozen-lockfile'], { status: null, error: missing }, 'pnpm@11.28.5')
    expect(said).toContain('pnpm is not installed or not on the PATH, so `pnpm install --frozen-lockfile` could not start')
    expect(said).toContain('(pnpm@11.28.5)')
    expect(said).toContain('corepack enable pnpm --install-directory ~/.local/bin')
    expect(said).not.toContain('exited with null')
    expect(stepFailure('git', ['config'], { status: null, error: Object.assign(new Error('x'), { code: 'ENOENT' }) })).toBe('setup-worktree: git is not installed or not on the PATH, so `git config` could not start.')
    expect(stepFailure('pnpm', ['install'], { status: null, signal: 'SIGKILL' })).toBe('setup-worktree: `pnpm install` was stopped by SIGKILL')
    expect(stepFailure('pnpm', ['install'], { status: 1 })).toBe('setup-worktree: `pnpm install` exited with 1')
    expect(stepFailure('pnpm', ['install'], { status: 0 })).toBeUndefined()
  })

  it('stops the setup at a program that cannot start, with the real spawn', () => {
    const root = mkdtempSync(join(tmpdir(), 'setup-worktree-'))
    expect(() => { step(root, 'delorun-no-such-program', ['--version']) }).toThrow('delorun-no-such-program is not installed or not on the PATH')
  })

  it('reads the pnpm the root manifest pins', () => {
    const root = mkdtempSync(join(tmpdir(), 'setup-worktree-'))
    expect(pinnedPnpm(root)).toBeUndefined()
    writeFileSync(join(root, 'package.json'), JSON.stringify({ packageManager: 'pnpm@11.28.5+sha512.abc' }))
    expect(pinnedPnpm(root)).toBe('pnpm@11.28.5')
  })
})
