/**
 * The batch's process guard: every argument and variable that would let a commit reach the trunk without the merge tier is
 * refused before a process starts, the runner's overrides never reach a process, and the push always runs the merge tier.
 * The landing's narrower doors admit only a lease-guarded push of a lane branch, an unforced push of a landing branch and
 * the pull request commands the landings use.
 */
import { describe, expect, it, vi } from 'vitest'
import { BatchError } from '../../src/batch/errors.ts'
import { assertGated, assertGitHub, assertLandingPush, assertLanePush, childEnvironment, PAIRING, processPorts, RUN_CHECKS, spawnExec, TSX, type Exec } from '../../src/batch/process.ts'

describe('assertGated', () => {
  it.each([
    [['push', '--force', 'origin', 'x']],
    [['push', '-f', 'origin', 'x']],
    [['push', '--force-with-lease', 'origin', 'x']],
    [['push', '--force-with-lease=main:abc', 'origin', 'x']],
    [['push', '--force-if-includes', 'origin', 'x']],
    [['push', '--no-verify', 'origin', 'x']],
    [['push', 'origin', '+batch/1:refs/heads/main']],
    [['--changed', '--tier', 'agent']],
    [['--changed', '--tier=agent']],
    [['--changed', '--tier', 'lane']],
    [['--changed', '--tier=lane']],
    [['--changed', '--skip', 'tests']],
    [['--changed', '--skip=tests:fork']],
    [['-c', 'core.hooksPath=/dev/null', 'push']],
    [['-c', 'CORE.hookspath=/dev/null', 'push']],
    [['-ccore.hooksPath=/dev/null', 'push']],
    [['-c', '--config-env=core.hooksPath=X', 'push']],
    [['--config-env=core.hooksPath=X', 'push']],
  ])('refuses %j', args => {
    expect(() => { assertGated(args, {}) }).toThrow(BatchError)
  })

  it('refuses skipped checks and the agent tier in the environment', () => {
    expect(() => { assertGated(['push'], { DELORUN_PUSH_SKIP: '' }) }).toThrow(/DELORUN_PUSH_SKIP/)
    expect(() => { assertGated(['push'], { DELORUN_TIER: 'agent' }) }).toThrow(/DELORUN_TIER=agent/)
    expect(() => { assertGated(['push'], { DELORUN_TIER: 'lane' }) }).toThrow(/DELORUN_TIER=lane/)
  })

  it.each([
    [{ LEFTHOOK: '0' }, 'LEFTHOOK'],
    [{ LEFTHOOK_EXCLUDE: 'pre-push' }, 'LEFTHOOK_EXCLUDE'],
    [{ LEFTHOOK_BIN: '/bin/true' }, 'LEFTHOOK_BIN'],
    [{ GIT_CONFIG_COUNT: '1' }, 'GIT_CONFIG_COUNT'],
    [{ GIT_CONFIG_KEY_0: 'core.hooksPath' }, 'GIT_CONFIG_KEY_0'],
    [{ GIT_CONFIG_PARAMETERS: 'x' }, 'GIT_CONFIG_PARAMETERS'],
    [{ GIT_CONFIG_GLOBAL: '/dev/null' }, 'GIT_CONFIG_GLOBAL'],
    [{ GIT_CONFIG_SYSTEM: '/dev/null' }, 'GIT_CONFIG_SYSTEM'],
    [{ GIT_CONFIG_NOSYSTEM: '1' }, 'GIT_CONFIG_NOSYSTEM'],
  ])('refuses the hook variable %j', (env, name) => {
    expect(() => { assertGated(['push'], env) }).toThrow(name)
  })

  it('lets the merge tier and ordinary git through', () => {
    expect(() => { assertGated(['--changed', '--tier', 'merge'], { DELORUN_TIER: 'merge' }) }).not.toThrow()
    expect(() => { assertGated(['push', 'origin', 'batch/1:refs/heads/main'], {}) }).not.toThrow()
    expect(() => { assertGated(['--tier'], {}) }).not.toThrow()
    expect(() => { assertGated(['-c', 'user.name=x', 'commit'], { LEFTHOOK: '1', GIT_DIR: '.git' }) }).not.toThrow()
    expect(() => { assertGated(['commit'], { LEFTHOOK: 'true' }) }).not.toThrow()
    expect(() => { assertGated(['-c'], {}) }).not.toThrow()
    expect(() => { assertGated(['cherry-pick', '--skip'], {}) }).not.toThrow()
  })
})

describe('processPorts', () => {
  it('removes the runner\'s overrides, runs the merge tier on the push and refuses before starting a forbidden process', () => {
    const exec = vi.fn<Exec>(() => ({ status: 0, stdout: 'out', stderr: '' }))
    const ports = processPorts(exec, '/repo', { PATH: '/bin', DELORUN_PUSH_SKIP: 'tests', DELORUN_TIER: 'agent', LEFTHOOK: '1', LEFTHOOK_EXCLUDE: 'x', LEFTHOOK_BIN: 'y', GIT_CONFIG_COUNT: '1', GIT_CONFIG_GLOBAL: '/dev/null' })
    expect(ports.git(['status'])).toEqual({ status: 0, stdout: 'out', stderr: '' })
    expect(exec).toHaveBeenLastCalledWith('git', ['status'], { cwd: '/repo', env: { PATH: '/bin' }, output: 'capture' })
    expect(ports.checks(['--changed'])).toBe(0)
    expect(exec).toHaveBeenLastCalledWith(TSX, [RUN_CHECKS, '--changed'], { cwd: '/repo', env: { PATH: '/bin' }, output: 'show' })
    ports.push('origin', 'batch/1:refs/heads/main')
    expect(exec).toHaveBeenLastCalledWith('git', ['push', 'origin', 'batch/1:refs/heads/main'], { cwd: '/repo', env: { PATH: '/bin', DELORUN_TIER: 'merge' }, output: 'show' })
    exec.mockClear()
    expect(() => ports.push('origin', '+batch/1:refs/heads/main')).toThrow(BatchError)
    expect(() => ports.git(['push', '--force'])).toThrow(BatchError)
    expect(() => ports.checks(['--tier', 'agent'])).toThrow(BatchError)
    expect(exec).not.toHaveBeenCalled()
  })

  it('reports a check runner stopped by a signal as a failure', () => {
    const ports = processPorts(() => ({ status: null, stdout: '', stderr: '' }), '/repo', {})
    expect(ports.checks([])).toBe(1)
  })

  it('keeps the integrator\'s other variables', () => {
    expect(childEnvironment({ HOME: '/h', DELORUN_FULL_GATE: '1', DELORUN_TIER: 'merge' })).toEqual({ HOME: '/h', DELORUN_FULL_GATE: '1' })
  })
})

const HEAD = 'a'.repeat(40)
const LEASE = 'b'.repeat(40)

describe('the landing\'s doors', () => {
  it.each([
    ['main', HEAD, LEASE, {}, /is the trunk/],
    ['-x', HEAD, LEASE, {}, /not a plain branch name/],
    ['a..b', HEAD, LEASE, {}, /not a plain branch name/],
    ['+lane', HEAD, LEASE, {}, /not a plain branch name/],
    ['lane', 'HEAD', LEASE, {}, /full commit ids/],
    ['lane', HEAD, 'main', {}, /full commit ids/],
    ['lane', HEAD, LEASE, { LEFTHOOK: '0' }, /LEFTHOOK/],
    ['lane', HEAD, LEASE, { DELORUN_PUSH_SKIP: 'tests' }, /DELORUN_PUSH_SKIP/],
  ] as const)('refuses to push the lane branch %j', (branch, commit, expected, env, message) => {
    expect(() => { assertLanePush('origin', branch, 'main', commit, expected, env) }).toThrow(message)
  })

  it('refuses a remote that is not a plain name', () => {
    expect(() => { assertLanePush('--receive-pack=x', 'lane', 'main', HEAD, LEASE, {}) }).toThrow(/not a plain remote name/)
  })

  it('pushes one commit to a lane branch under a lease, with the hook in its default tier', () => {
    const seen: { command: string, args: readonly string[], env: NodeJS.ProcessEnv }[] = []
    const exec: Exec = (command, args, options) => {
      seen.push({ command, args, env: options.env })
      return { status: 0, stdout: '', stderr: '' }
    }
    const ports = processPorts(exec, '/repo', { DELORUN_TIER: 'merge', HOME: '/h' })
    ports.pushLane({ remote: 'origin', trunk: 'main', branch: 'fix/x', commit: HEAD, expected: LEASE })
    ports.pairing(['--write', 'README.md'])
    ports.gh(['pr', 'view', '12', '--json', 'state'])
    expect(seen).toEqual([
      { command: 'git', args: ['push', `--force-with-lease=refs/heads/fix/x:${LEASE}`, 'origin', `${HEAD}:refs/heads/fix/x`], env: { HOME: '/h' } },
      { command: TSX, args: [PAIRING, '--write', 'README.md'], env: { HOME: '/h' } },
      { command: 'gh', args: ['pr', 'view', '12', '--json', 'state'], env: { HOME: '/h' } },
    ])
    expect(() => ports.pushLane({ remote: 'origin', trunk: 'main', branch: 'main', commit: HEAD, expected: LEASE })).toThrow(BatchError)
    expect(seen).toHaveLength(3)
  })

  it.each([
    [['repo', 'delete']],
    [['pr', 'close', '12']],
    [['pr', 'merge', '12', '--squash']],
    [['pr', 'merge', '12', '--match-head-commit', HEAD]],
    [['pr', 'merge', '12', '--squash', '--match-head-commit', 'main']],
    [['pr', 'merge', '12', '--squash', '--match-head-commit', HEAD, '--admin']],
    [['pr', 'merge', '12', '--squash', '--match-head-commit', HEAD, '--auto']],
    [['pr', 'merge', '12', '--squash', '--match-head-commit', HEAD, '--delete-branch']],
    [['pr', 'merge', '12', '--squash', '--match-head-commit', HEAD, '--subject', 's', '--body', 'b', '--admin=true']],
    [['pr', 'merge', '12', '--squash', '--match-head-commit', HEAD, '--subject', 's', '--admin', 'b']],
    [['pr', 'merge', 'https://example.com/pull/12', '--squash', '--match-head-commit', HEAD, '--subject', 's', '--body', 'b']],
    [['pr', 'view', '12', '--json', 'state', '-R', 'other/repo']],
    [['pr', 'list', '--head', '-x', '--state', 'open', '--json', 'number']],
    [['pr', 'list', '--head', 'fix/x', '--state', 'all', '--json', 'number']],
    [['pr', 'merge', '12', '--rebase', '--match-head-commit', HEAD, '--subject', 's', '--body', 'b']],
    [['pr', 'merge', '12', '--merge', '--match-head-commit', 'main', '--subject', 's', '--body', 'b']],
    [['pr', 'merge', '12', '--merge', '--match-head-commit', HEAD, '--subject', 's', '--body', 'b', '--admin']],
    [['pr', 'merge', '12', '--merge']],
    [['pr', 'create', '--base', 'main', '--head', 'fix/x', '--title', 't', '--body', 'b']],
    [['pr', 'create', '--base', 'main', '--head', 'land/1/x', '--title', 't', '--body', 'b']],
    [['pr', 'create', '--base', 'main', '--head', 'land/..', '--title', 't', '--body', 'b']],
    [['pr', 'create', '--base', '-x', '--head', 'land/1', '--title', 't', '--body', 'b']],
    [['pr', 'create', '--base', 'main', '--head', 'land/1', '--title', 't']],
    [['pr', 'create', '--base', 'main', '--head', 'land/1', '--title', 't', '--body', 'b', '--label']],
    [['pr', 'create', '--base', 'main', '--head', 'land/1', '--title', 't', '--body', 'b', '--label', ' ']],
    [['pr', 'create', '--base', 'main', '--head', 'land/1', '--title', 't', '--body', 'b', '--draft', 'x']],
    [['pr', 'create', '--base', 'main', '--head', 'land/1', '--title', 't', '--body', 'b', '--repo', 'other/repo']],
    [['pr', 'create', '--head', 'land/1', '--base', 'main', '--title', 't', '--body', 'b']],
    [['pr', 'close', '12', '--comment', '']],
    [['pr', 'close', '12', '--comment', 'c', '--delete-branch']],
    [['pr', 'close', '12', '--delete-branch', 'c']],
    [['pr', 'close', 'fix/x', '--comment', 'c']],
  ])('refuses gh %j', args => {
    expect(() => { assertGitHub(args) }).toThrow(BatchError)
  })

  it('admits listing, viewing and a squash merge at a full head commit', () => {
    expect(() => { assertGitHub(['pr', 'list', '--head', 'fix/x', '--state', 'open', '--json', 'number']) }).not.toThrow()
    expect(() => { assertGitHub(['pr', 'merge', '12', '--squash', '--match-head-commit', HEAD, '--subject', 's', '--body', 'b']) }).not.toThrow()
  })

  it('admits opening a pull request from a landing branch with labels, closing one with a comment, and a merge with a merge commit', () => {
    expect(() => { assertGitHub(['pr', 'create', '--base', 'main', '--head', 'land/20261110-120000', '--title', 't', '--body', 'b']) }).not.toThrow()
    expect(() => { assertGitHub(['pr', 'create', '--base', 'main', '--head', 'land/20261110-120000', '--title', 't', '--body', 'b', '--label', 'security', '--label', 'good first issue']) }).not.toThrow()
    expect(() => { assertGitHub(['pr', 'close', '12', '--comment', 'Landed by #13.']) }).not.toThrow()
    expect(() => { assertGitHub(['pr', 'merge', '13', '--merge', '--match-head-commit', HEAD, '--subject', 's (#13)', '--body', 'b']) }).not.toThrow()
  })

  it.each([
    ['main', HEAD, {}, /not a landing branch/],
    ['fix/x', HEAD, {}, /not a landing branch/],
    ['land/1/x', HEAD, {}, /not a landing branch/],
    ['land/..', HEAD, {}, /not a landing branch/],
    ['land/-x', HEAD, {}, /not a landing branch/],
    ['land/1', 'HEAD', {}, /full commit id/],
    ['land/1', HEAD, { LEFTHOOK: '0' }, /LEFTHOOK/],
    ['land/1', HEAD, { DELORUN_PUSH_SKIP: 'tests' }, /DELORUN_PUSH_SKIP/],
  ] as const)('refuses to push the landing branch %j', (branch, commit, env, message) => {
    expect(() => { assertLandingPush('origin', branch, 'main', commit, env) }).toThrow(message)
  })

  it('refuses a landing branch named as the trunk, and a remote that is not a plain name', () => {
    expect(() => { assertLandingPush('origin', 'land/1', 'land/1', HEAD, {}) }).toThrow(/is the trunk/)
    expect(() => { assertLandingPush('--receive-pack=x', 'land/1', 'main', HEAD, {}) }).toThrow(/not a plain remote name/)
  })

  it('pushes one commit to a landing branch without force, with the hook in its default tier', () => {
    const seen: { command: string, args: readonly string[], env: NodeJS.ProcessEnv }[] = []
    const exec: Exec = (command, args, options) => {
      seen.push({ command, args, env: options.env })
      return { status: 0, stdout: '', stderr: '' }
    }
    const ports = processPorts(exec, '/repo', { DELORUN_TIER: 'merge', DELORUN_PUSH_SKIP: 'tests', HOME: '/h' })
    ports.pushLanding({ remote: 'origin', trunk: 'main', branch: 'land/20261110-120000', commit: HEAD })
    expect(seen).toEqual([{ command: 'git', args: ['push', 'origin', `${HEAD}:refs/heads/land/20261110-120000`], env: { HOME: '/h' } }])
    expect(() => ports.pushLanding({ remote: 'origin', trunk: 'main', branch: 'main', commit: HEAD })).toThrow(BatchError)
    expect(() => ports.pushLanding({ remote: 'origin', trunk: 'main', branch: 'fix/x', commit: HEAD })).toThrow(BatchError)
    expect(seen).toHaveLength(1)
  })
})

describe('spawnExec', () => {
  it('captures both streams, or shows standard output and keeps standard error', () => {
    const env = { PATH: process.env['PATH'] ?? '' }
    expect(spawnExec('git', ['--version'], { cwd: process.cwd(), env, output: 'capture' }).stdout).toMatch(/^git version/)
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const shown = spawnExec('git', ['--no-such-option'], { cwd: process.cwd(), env, output: 'show' })
    expect(shown.stdout).toBe('')
    expect(shown.stderr).toContain('no-such-option')
    expect(write).toHaveBeenCalledWith(shown.stderr)
    write.mockRestore()
  })

  it('throws when the program cannot start', () => {
    expect(() => spawnExec('delorun-no-such-program', [], { cwd: process.cwd(), env: {}, output: 'capture' })).toThrow(/ENOENT/)
  })
})
