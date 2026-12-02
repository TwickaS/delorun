/**
 * The runner against the repository it runs in: a range base that names no commit stops a run before any check
 * starts, one that does is accepted, a plan prints whatever the base, and without the variable the run pins the commit
 * `origin/main` names when it starts.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { writeReport } from '../src/run-checks.ts'
import { REPO } from './gates/support.ts'

/**
 * Runs the runner on the range gates with the environment's range base.
 * @param args - the runner's arguments before the `--only` selection.
 * @param rangeBase - the value of `DELORUN_RANGE_BASE`, or undefined to leave it unset.
 * @param extra - further variables, such as a git directory of the spec's own.
 * @returns the exit status and both output streams.
 */
function runner(args: readonly string[], rangeBase: string | undefined, extra: NodeJS.ProcessEnv = {}): { status: number | null, stdout: string, stderr: string } {
  const { DELORUN_RANGE_BASE: _set, ...rest } = process.env
  const run = spawnSync('node_modules/.bin/tsx', ['delorun/apps/tools/src/run-checks.ts', ...args, '--only', 'gates:dco,gates:commits'], {
    cwd: REPO,
    encoding: 'utf8',
    timeout: 120_000,
    env: { ...rangeBase === undefined ? rest : { ...rest, DELORUN_RANGE_BASE: rangeBase }, ...extra },
  })
  return { status: run.status, stdout: run.stdout, stderr: run.stderr }
}

/**
 * A git directory of the spec's own over this checkout's files: it borrows the clone's objects, has HEAD's commit and
 * index, and an `origin/main` at a commit only it has, so a fetch in the shared clone cannot move the base the spec reads.
 * @param dir - an empty temporary directory.
 * @returns the variables that point git at it, and the commit its `origin/main` names.
 */
function ownGitDir(dir: string): { env: NodeJS.ProcessEnv, originMain: string } {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')))
  const git = (args: readonly string[], env: NodeJS.ProcessEnv = clean): string => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: REPO, env, encoding: 'utf8', timeout: 60_000 }).trim()
  const objects = git(['rev-parse', '--path-format=absolute', '--git-common-dir'])
  const head = git(['rev-parse', 'HEAD'])
  const gitDir = join(dir, 'git')
  git(['init', '-q', '--bare', gitDir])
  writeFileSync(join(gitDir, 'objects', 'info', 'alternates'), `${join(objects, 'objects')}\n`)
  const env = { ...clean, GIT_DIR: gitDir, GIT_WORK_TREE: REPO }
  git(['config', 'core.bare', 'false'], env)
  git(['update-ref', 'HEAD', head], env)
  git(['read-tree', 'HEAD'], env)
  const originMain = git(['commit-tree', `${head}^{tree}`, '-p', head, '-m', 'origin/main of this spec only'], env)
  git(['update-ref', 'refs/remotes/origin/main', originMain], env)
  return { env: { GIT_DIR: gitDir, GIT_WORK_TREE: REPO }, originMain }
}

describe('DELORUN_RANGE_BASE', () => {
  it('refuses a run whose base is not a commit, naming the ref, before any check starts', () => {
    const run = runner(['--no-cache'], 'does-not-exist')
    expect(run.status).not.toBe(0)
    expect(run.stderr).toContain('the range base does-not-exist is not a commit in this clone; fetch it, or set DELORUN_RANGE_BASE to a commit')
    expect(run.stdout).not.toContain('gates:dco')
  })

  it('prints the plan whatever the base, since a plan runs nothing', () => {
    const run = runner(['--plan'], 'does-not-exist')
    expect(run.status).toBe(0)
    expect(run.stdout).toMatch(/dco\.ts --base does-not-exist/)
  })

  it('plans the range gates once the base is a commit, and puts the base into their commands', () => {
    const run = runner(['--plan'], 'HEAD')
    expect(run.status).toBe(0)
    expect(run.stdout).toMatch(/dco\.ts --base HEAD/)
  })

  it('without the variable, puts the commit origin/main names at the start into their commands, so a fetch during the run moves nothing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'delorun-range-git-'))
    try {
      const own = ownGitDir(dir)
      const run = runner(['--plan'], undefined, own.env)
      expect(run.status).toBe(0)
      expect(run.stdout).toContain(`dco.ts --base ${own.originMain}`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('measures a branch push from the origin/main it read at the start, though a fetch moves origin/main before the plan', () => {
    const dir = mkdtempSync(join(tmpdir(), 'delorun-range-trunk-'))
    try {
      const own = ownGitDir(dir)
      // Variables a git hook exports would point the runner at another repository, so the spec passes none of them on.
      const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_') && name !== 'DELORUN_RANGE_BASE' && name !== 'DELORUN_FULL_GATE'))
      const gitEnv = { ...clean, ...own.env }
      const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO, env: gitEnv, encoding: 'utf8', timeout: 60_000 }).trim()
      const parent = execFileSync('git', ['rev-parse', 'HEAD^'], { cwd: REPO, env: gitEnv, encoding: 'utf8', timeout: 60_000 }).trim()
      // A stand-in git that answers as git does and, right after the run first resolves origin/main, moves it to HEAD's
      // parent, as another worktree's fetch would. Measured from the moved ref, the push would start at HEAD's parent,
      // so the spec needs a HEAD with a parent (the workflows fetch full history). It also names this checkout as the
      // clone's main worktree, so the shared checkout guard reads this checkout and not whichever one owns the clone.
      const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8', timeout: 10_000 }).trim()
      const bin = join(dir, 'bin')
      mkdirSync(bin)
      writeFileSync(join(bin, 'git'), [
        '#!/bin/sh',
        'if [ "$*" = "worktree list --porcelain" ]; then',
        `  printf 'worktree %s\\n' "${REPO}"`,
        '  exit 0',
        'fi',
        `"${realGit}" "$@"`,
        'status=$?',
        `if [ "$*" = "rev-parse --verify -q origin/main^{commit}" ] && [ ! -e "${join(dir, 'moved')}" ]; then`,
        `  : > "${join(dir, 'moved')}"`,
        `  "${realGit}" update-ref refs/remotes/origin/main ${parent}`,
        'fi',
        'exit $status',
        '',
      ].join('\n'), { mode: 0o755 })
      const run = spawnSync('node_modules/.bin/tsx', ['delorun/apps/tools/src/run-checks.ts', '--pre-push', '--plan', '--only', 'gates:dco,gates:commits'], {
        cwd: REPO,
        encoding: 'utf8',
        timeout: 120_000,
        input: `refs/heads/feature ${head} refs/heads/feature ${'0'.repeat(40)}\n`,
        env: { ...clean, ...own.env, PATH: `${bin}:${process.env['PATH'] ?? ''}` },
      })
      expect(run.status, run.stderr).toBe(0)
      expect(existsSync(join(dir, 'moved')), 'the stand-in moved origin/main').toBe(true)
      expect(run.stdout).toContain(`what changed since ${head.slice(0, 10)} for this push`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('is recorded in the run\'s report, so the base a run used can be read after it', () => {
    const root = mkdtempSync(join(tmpdir(), 'delorun-range-report-'))
    try {
      mkdirSync(join(root, 'node_modules/.cache/delorun-checks'), { recursive: true })
      writeReport(root, [], undefined, {}, 'a'.repeat(40))
      expect(JSON.parse(readFileSync(join(root, 'node_modules/.cache/delorun-checks/report.json'), 'utf8'))).toMatchObject({ rangeBase: 'a'.repeat(40), checks: [] })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
