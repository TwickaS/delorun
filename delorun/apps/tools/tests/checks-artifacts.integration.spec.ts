/**
 * The runner against this checkout: a build stamp that does not name HEAD plans `build:artifacts` before the journey, and a
 * run that skips that build stops before it asks for slots, which its plan says. The runs read a git directory of the
 * spec's own, whose HEAD is a commit no build stamp can name, so the result does not depend on what this worktree last built.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { closureHostProblem } from '../src/checks/closure.ts'
import { REPO } from './gates/support.ts'

/**
 * A git directory of the spec's own over this checkout's files: it borrows the clone's objects, and its HEAD is a new
 * commit of the tracked files as they stand, which only it has, with the index read from it.
 * @param dir - an empty temporary directory.
 * @returns the variables that point git at it, and its HEAD.
 */
function ownGitDir(dir: string): { env: NodeJS.ProcessEnv, head: string } {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')))
  const git = (args: readonly string[], env: NodeJS.ProcessEnv = clean): string => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: REPO, env, encoding: 'utf8', timeout: 60_000 }).trim()
  const common = git(['rev-parse', '--path-format=absolute', '--git-common-dir'])
  const base = git(['rev-parse', 'HEAD'])
  const gitDir = join(dir, 'git')
  git(['init', '-q', '--bare', gitDir])
  writeFileSync(join(gitDir, 'objects', 'info', 'alternates'), `${join(common, 'objects')}\n`)
  const env = { ...clean, GIT_DIR: gitDir, GIT_WORK_TREE: REPO }
  git(['config', 'core.bare', 'false'], env)
  // HEAD is the checkout's tracked files as they stand, so no tracked file differs from it even before a commit.
  git(['read-tree', base], env)
  git(['add', '-u'], env)
  const head = git(['commit-tree', git(['write-tree'], env), '-p', base, '-m', 'a HEAD no build stamp names'], env)
  git(['update-ref', 'HEAD', head], env)
  // `read-tree` leaves the index without file times; one refresh records them, so each run's status does not hash every file.
  spawnSync('git', ['update-index', '-q', '--refresh'], { cwd: REPO, env, timeout: 60_000 })
  git(['update-ref', 'refs/remotes/origin/main', head], env)
  return { env: { GIT_DIR: gitDir, GIT_WORK_TREE: REPO }, head }
}

/** A run's limit; the integration project's own 60 s per test is raised above it. */
const RUN_MS = 120_000
/**
 * The limit of the run the refusal should stop. If the refusal ever broke, that run would ask for slots and start the
 * closure lane, whose build refuses this git directory's stale stamp at once; the limit bounds even that.
 */
const REFUSED_RUN_MS = 45_000
/** Why the closure lane cannot run on this host, which declines it, so a run of it is not refused; undefined on linux-x64. */
const CLOSURE_OFF_HOST = closureHostProblem(process.platform, process.arch)

describe('a build stamp that does not name HEAD', () => {
  let dir = ''
  let own: { env: NodeJS.ProcessEnv, head: string } = { env: {}, head: '' }
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'delorun-stamp-git-'))
    own = ownGitDir(dir)
  }, RUN_MS)
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  /**
   * Runs the runner over the spec's git directory.
   * @param args - the runner's arguments.
   * @returns the exit status and both output streams.
   */
  const runner = (args: readonly string[], timeout = RUN_MS): { status: number | null, stdout: string, stderr: string } => {
    const run = spawnSync('node_modules/.bin/tsx', ['delorun/apps/tools/src/run-checks.ts', ...args], { cwd: REPO, encoding: 'utf8', timeout, env: { ...process.env, ...own.env } })
    return { status: run.status, stdout: run.stdout, stderr: run.stderr }
  }

  it('plans build:artifacts before the journey, naming the stamp', () => {
    const run = runner(['--plan', '--only', 'journey'])
    expect(run.status, run.stderr).toBe(0)
    expect(run.stdout).toMatch(/\n {2}journey \(after [^)]*build:artifacts/)
    expect(run.stdout).toMatch(new RegExp(`\\n {2}build:artifacts: .*(the build stamp names [0-9a-f]{40}, not HEAD ${own.head}|no build stamp)`))
    expect(run.stdout).not.toContain('stops before it starts')
  }, RUN_MS + 30_000)

  // Off linux-x64 the host declines the closure lane, so there is nothing for the refusal to stop.
  it.skipIf(CLOSURE_OFF_HOST !== undefined)('stops a run that skips the build before it asks for slots, and says so in its plan', () => {
    const plan = runner(['--plan', '--only', 'tests:closure', '--skip', 'build:artifacts'])
    expect(plan.status, plan.stderr).toBe(0)
    expect(plan.stdout).toContain(`a run of this plan stops before it starts: tests:closure builds a release from this worktree's artifacts`)
    const run = runner(['--no-cache', '--no-scope', '--only', 'tests:closure', '--skip', 'build:artifacts'], REFUSED_RUN_MS)
    expect(run.status).not.toBe(0)
    expect(run.stderr).toContain(`build:artifacts is skipped), so run \`pnpm run build:artifacts\` at ${own.head} first`)
    expect(`${run.stdout}${run.stderr}`).not.toMatch(/waiting for|granted \d+ of/)
  }, RUN_MS + REFUSED_RUN_MS + 30_000)
})
