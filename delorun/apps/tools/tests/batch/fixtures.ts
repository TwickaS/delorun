/**
 * Fixtures for the batch specs: a temporary bare remote with a clone that serves as the integrator worktree, lane
 * branches, a stand-in check runner that fails chosen checks for chosen file contents, and a stand-in pre-push hook that
 * runs the same rules before a real push to the bare remote, a stand-in translation pairing tool, and a stand-in GitHub
 * whose pull requests merge in the bare remote. No real check runner, pairing tool, remote or GitHub is involved.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { REPORT_PATH } from '../../src/batch/logs.ts'
import type { PlanSource } from '../../src/batch/plan-source.ts'
import { PAIRING, processPorts, spawnExec, TSX, type Exec, type ProcessRun } from '../../src/batch/process.ts'
import { nodeFiles, type Files } from '../../src/batch/state.ts'
import type { BatchDeps } from '../../src/batch/batch.ts'

const temporary: string[] = []

/**
 * A fresh temporary directory, removed by {@link cleanUp}.
 * @param prefix - the directory name's prefix.
 * @returns the directory.
 */
export function tempDir(prefix: string): string {
  // Memory-backed where the host has it: the specs' many small git writes stall on a busy disk.
  const dir = mkdtempSync(join(existsSync('/dev/shm') ? '/dev/shm' : tmpdir(), prefix))
  temporary.push(dir)
  return dir
}

/** Remove every temporary directory the fixtures made. */
export function cleanUp(): void {
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true })
}

/**
 * The environment the fixtures' git runs in: no repository variables, no system or user configuration, no runner overrides.
 * @returns a new environment.
 */
export function gitEnv(): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_') && !name.startsWith('DELORUN_')))
  return { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
}

/**
 * Run git in a directory.
 * @param cwd - the directory.
 * @param args - git's arguments.
 * @param env - extra variables, such as an author.
 * @returns standard output.
 */
export function git(cwd: string, args: readonly string[], env: NodeJS.ProcessEnv = {}): string {
  return execFileSync('git', [...args], { cwd, env: { ...gitEnv(), ...env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 })
}

/** One commit of a lane. */
export interface CommitSpec {
  readonly files: Readonly<Record<string, string>>
  readonly message: string
  readonly author?: string
}

/** A bare remote and an integrator clone on `main`. */
export interface Sandbox {
  readonly remote: string
  readonly root: string
  /**
   * Write files in the integrator clone.
   * @param files - contents by repository-relative path.
   */
  write(files: Readonly<Record<string, string>>): void
  /**
   * Create a lane branch from a start point, one commit per entry.
   * @param name - the branch.
   * @param commits - the commits.
   * @param from - the start point.
   * @returns the lane's tip.
   */
  lane(name: string, commits: readonly CommitSpec[], from?: string): string
  /**
   * Move the remote trunk from a second clone, as another integrator would.
   * @param files - the files the commit writes.
   * @returns the new trunk commit.
   */
  moveTrunk(files: Readonly<Record<string, string>>): string
  /**
   * The remote trunk's commit.
   * @returns its id.
   */
  trunk(): string
}

/**
 * The `git clone` options that give a clone an identity, no hooks and no signing.
 * @param hooks - an empty hooks directory.
 * @returns the options.
 */
function cloneConfig(hooks: string): string[] {
  return ['-c', 'user.name=Integrator', '-c', 'user.email=integrator@example.com', '-c', `core.hooksPath=${hooks}`, '-c', 'commit.gpgsign=false']
}

/**
 * A bare remote whose `main` holds two Delorun apps and a shared file, and an integrator clone on `main`.
 * @returns the sandbox.
 */
export function makeSandbox(): Sandbox {
  const base = tempDir('delorun-batch-')
  const remote = join(base, 'remote.git')
  const root = join(base, 'integrator')
  const hooks = join(base, 'hooks')
  mkdirSync(hooks)
  git(base, ['init', '-q', '--bare', '-b', 'main', remote])
  git(base, ['clone', '-q', ...cloneConfig(hooks), remote, root])
  git(root, ['checkout', '-q', '-b', 'main'])
  // The installer's hooks directory, which the batch requires core.hooksPath to name.
  mkdirSync(join(root, '.git', 'dsh-hooks'))
  git(root, ['config', 'core.hooksPath', join(root, '.git', 'dsh-hooks')])
  const write = (dir: string, files: Readonly<Record<string, string>>): void => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true })
      writeFileSync(join(dir, path), text)
    }
  }
  write(root, { '.gitignore': 'node_modules/\n', 'delorun/apps/a/src/a.ts': 'a\n', 'delorun/apps/b/src/b.ts': 'b\n', 'shared.txt': 'one\ntwo\nthree\n' })
  git(root, ['add', '-A'])
  git(root, ['commit', '-q', '-m', 'chore: the trunk'])
  git(root, ['push', '-q', 'origin', 'main'])
  let others = 0
  return {
    remote,
    root,
    write: files => { write(root, files) },
    lane: (name, commits, from = 'origin/main') => {
      git(root, ['checkout', '-q', '-b', name, from])
      for (const commit of commits) {
        write(root, commit.files)
        git(root, ['add', '-A'])
        const author = commit.author ?? 'Lane Author'
        git(root, ['commit', '-q', '-m', commit.message], { GIT_AUTHOR_NAME: author, GIT_AUTHOR_EMAIL: 'lane@example.com', GIT_AUTHOR_DATE: '2026-01-02T03:04:05Z' })
      }
      const tip = git(root, ['rev-parse', 'HEAD']).trim()
      git(root, ['checkout', '-q', 'main'])
      return tip
    },
    moveTrunk: files => {
      others += 1
      const other = join(base, `other-${String(others)}`)
      git(base, ['clone', '-q', ...cloneConfig(hooks), '-b', 'main', remote, other])
      write(other, files)
      git(other, ['add', '-A'])
      git(other, ['commit', '-q', '-m', 'chore: elsewhere'])
      git(other, ['push', '-q', 'origin', 'main'])
      return git(other, ['rev-parse', 'HEAD']).trim()
    },
    trunk: () => git(remote, ['rev-parse', 'main']).trim(),
  }
}

/** A check the stand-in runner knows: it fails when `fails` says so for the worktree's files. */
export interface Rule {
  readonly check: string
  /**
   * Whether the check fails.
   * @param read - reads a worktree file; undefined when it does not exist.
   * @returns true to fail.
   */
  readonly fails: (read: (path: string) => string | undefined) => boolean
  /** The log a failure writes, or a function that writes it from the worktree's state. */
  readonly log?: string | (() => string)
  /**
   * The directory the failing spec lives in, or the paths that select it. A run reaches it only when its explicit paths,
   * or else its changed paths, fall under one; a run that does not reports the check passed while it selects other
   * Delorun apps' specs, and leaves the check out when it selects none, as the runner's selection does. The full gate, a
   * run with neither, reaches it.
   */
  readonly scope?: string | readonly string[]
  /**
   * Why the full gate declines the check, as the web lane declines its whole inventory above its cap; absent when the
   * full gate runs it.
   */
  readonly declinedWhole?: string
}

/** One process the batch started. */
export interface Call {
  readonly command: string
  readonly args: readonly string[]
  readonly env: NodeJS.ProcessEnv
}

/** The stand-in process starter and what it saw. */
export interface Fake {
  readonly exec: Exec
  readonly calls: Call[]
  /** The check runner's arguments, one entry per run. */
  readonly runs: (readonly string[])[]
  /** How many pushes reached the stand-in hook. */
  pushes: number
  /** The records the stand-in runner left, by the commit it ran on. */
  readonly records: Map<string, { readonly tier: string, readonly head: string }>
}

/**
 * The stand-in pairing tool's record of a pair: a hash of each language's text.
 * @param english - `<name>.md`'s text.
 * @param chinese - `<name>.zh.md`'s text.
 * @returns the record's text.
 */
export function pairRecord(english: string, chinese: string): string {
  const hash = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 16)
  return `en: ${hash(english)}\nzh: ${hash(chinese)}\n`
}

/** One pull request of the stand-in GitHub. */
export interface FakePull {
  readonly number: number
  readonly branch: string
  state: 'OPEN' | 'MERGED' | 'CLOSED'
  /** The branch it targets; `main` when not given. */
  readonly base?: string
  /** Its labels. */
  labels?: string[]
  /** The title and body it was opened with by `gh pr create`. */
  readonly title?: string
  readonly body?: string
  /** The comments it was closed with. */
  comments?: string[]
}

/** The stand-in GitHub: pull requests over the sandbox's bare remote, and what was asked of it. */
export interface FakeGitHub {
  readonly pulls: FakePull[]
  /** The arguments of each `gh pr merge`. */
  readonly merges: (readonly string[])[]
  /** Answer `UNKNOWN` to this many `gh pr view` calls first, as GitHub does while it computes. */
  unknown?: number
  /** Runs before each `gh pr view`, such as another integrator moving the trunk. */
  readonly beforeView?: () => void
  /** Runs before each `gh pr list`, such as a lane pushing after the batch started. */
  readonly beforeList?: () => void
  /** Throw once after a merge is made, as an interruption before the batch records it would. */
  interruptAfterMerge?: boolean
  /** Make the squash commit, then fail the call, once, as GitHub's API sometimes does. */
  failAfterMerge?: boolean
  /** Fail every merge call without merging. */
  readonly refuseMerge?: boolean
  /** Leave a merged pull request open, as GitHub did when it failed a merge call it had made. */
  readonly leaveOpen?: boolean
  /** Heads GitHub reports conflicting and will not merge, whatever git's merge of them gives. */
  readonly conflictingAt?: readonly string[]
  /** Runs at each `gh pr merge` before GitHub merges, such as another merge landing in the same moment. */
  readonly beforeMerge?: () => void
  /** Leave out the labels of the pull requests `gh pr create` opens, as a failed label request would. */
  readonly dropLabels?: boolean
  /** Throw at the n-th `gh pr close` (1-based) before closing, once, as an interruption would. */
  interruptAtClose?: number
}

/**
 * Run git in the bare remote without throwing.
 * @param remote - the bare remote.
 * @param args - git's arguments.
 * @returns the outcome.
 */
function inRemote(remote: string, args: readonly string[]): { status: number | null, stdout: string } {
  const run = spawnSync('git', [...args], { cwd: remote, env: gitEnv(), encoding: 'utf8', timeout: 30_000 })
  return { status: run.status, stdout: run.stdout }
}

/**
 * Answer one `gh` command from the stand-in GitHub. A pull request's head is its branch in the remote; it merges when
 * `git merge-tree` merges its head into `main`, and a squash merge commits that tree on `main` with the given subject and body.
 * @param github - the stand-in.
 * @param remote - the bare remote.
 * @param args - the arguments after `gh`.
 * @returns the outcome.
 */
function answerGitHub(github: FakeGitHub, remote: string, args: readonly string[]): ProcessRun {
  const ok = (value: unknown): ProcessRun => ({ status: 0, stdout: JSON.stringify(value), stderr: '' })
  const head = (pull: FakePull): string => inRemote(remote, ['rev-parse', `refs/heads/${pull.branch}`]).stdout.trim()
  const merged = (commit: string): { status: number | null, tree: string } => {
    if (github.conflictingAt?.includes(commit) === true) return { status: 1, tree: '' }
    const run = inRemote(remote, ['merge-tree', '--write-tree', 'main', commit])
    return { status: run.status, tree: run.stdout.split('\n')[0] ?? '' }
  }
  const value = (flag: string): string => args[args.indexOf(flag) + 1] ?? ''
  const pull = github.pulls.find(candidate => String(candidate.number) === args[2])
  if (args[1] === 'list') {
    github.beforeList?.()
    const branch = value('--head')
    return ok(github.pulls.filter(each => each.branch === branch && each.state === 'OPEN').map(each => ({ number: each.number, headRefName: each.branch, headRefOid: head(each), baseRefName: each.base ?? 'main', labels: (each.labels ?? []).map(name => ({ name })) })))
  }
  if (args[1] === 'create') {
    const branch = value('--head')
    if (inRemote(remote, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).status !== 0) return { status: 1, stdout: '', stderr: `pull request create failed: head ${branch} not found` }
    const number = Math.max(100, ...github.pulls.map(each => each.number)) + 1
    const labels = args.flatMap((arg, index) => arg === '--label' ? [args[index + 1] ?? ''] : [])
    github.pulls.push({ number, branch, state: 'OPEN', base: value('--base'), title: value('--title'), body: value('--body'), labels: github.dropLabels === true ? [] : labels })
    return { status: 0, stdout: `https://github.example/o/r/pull/${String(number)}\n`, stderr: '' }
  }
  if (pull === undefined) return { status: 1, stdout: '', stderr: `no pull request ${args[2] ?? ''}` }
  if (args[1] === 'close') {
    if (github.interruptAtClose !== undefined) {
      github.interruptAtClose -= 1
      if (github.interruptAtClose === 0) {
        delete github.interruptAtClose
        throw new Error('interrupted')
      }
    }
    pull.state = 'CLOSED'
    pull.comments = [...pull.comments ?? [], value('--comment')]
    return { status: 0, stdout: '', stderr: '' }
  }
  if (args[1] === 'view') {
    github.beforeView?.()
    const unknown = (github.unknown ?? 0) > 0
    if (unknown) github.unknown = (github.unknown ?? 0) - 1
    return ok({ state: pull.state, headRefOid: head(pull), mergeable: unknown ? 'UNKNOWN' : merged(head(pull)).status === 0 ? 'MERGEABLE' : 'CONFLICTING' })
  }
  github.merges.push([...args])
  github.beforeMerge?.()
  const at = value('--match-head-commit')
  if (at !== head(pull)) return { status: 1, stdout: '', stderr: 'GraphQL: Head branch was modified. Review and try the merge again.' }
  if (github.refuseMerge === true) return { status: 1, stdout: '', stderr: 'GraphQL: Base branch was modified. Review and try the merge again.' }
  const result = merged(at)
  if (result.status !== 0) return { status: 1, stdout: '', stderr: 'GraphQL: Pull Request is not mergeable' }
  const message = `${args[args.indexOf('--subject') + 1] ?? ''}\n\n${args[args.indexOf('--body') + 1] ?? ''}`
  // A squash commit has the trunk as its one parent; a merge commit has the head as its second.
  const parents = args.includes('--merge') ? ['-p', 'main', '-p', at] : ['-p', 'main']
  const commit = execFileSync('git', ['commit-tree', result.tree, ...parents, '-m', message], { cwd: remote, env: { ...gitEnv(), GIT_AUTHOR_NAME: 'GitHub', GIT_AUTHOR_EMAIL: 'noreply@github.com', GIT_COMMITTER_NAME: 'GitHub', GIT_COMMITTER_EMAIL: 'noreply@github.com' }, encoding: 'utf8', timeout: 30_000 }).trim()
  inRemote(remote, ['update-ref', 'refs/heads/main', commit])
  if (github.leaveOpen !== true) pull.state = 'MERGED'
  if (github.failAfterMerge === true) {
    github.failAfterMerge = false
    return { status: 1, stdout: '', stderr: 'GraphQL: Something went wrong while executing your query.' }
  }
  if (github.interruptAfterMerge === true) {
    github.interruptAfterMerge = false
    throw new Error('interrupted')
  }
  return { status: 0, stdout: '', stderr: '' }
}

/**
 * Answer the stand-in pairing tool: `--write <file>` writes a pair's record from its two documents, and `<file>` checks it.
 * @param root - the integrator worktree.
 * @param args - the tool's arguments.
 * @param fails - whether a check fails whatever the record holds.
 * @returns the outcome.
 */
function answerPairing(root: string, args: readonly string[], fails: boolean): ProcessRun {
  const file = args.at(-1) ?? ''
  const name = file.replace(/(\.zh)?\.md$|\.i18n\.yaml$/, '')
  const read = (path: string): string => existsSync(join(root, path)) ? readFileSync(join(root, path), 'utf8') : ''
  const record = pairRecord(read(`${name}.md`), read(`${name}.zh.md`))
  if (args[0] === '--write') {
    writeFileSync(join(root, `${name}.i18n.yaml`), record)
    return { status: 0, stdout: '', stderr: '' }
  }
  return fails || read(`${name}.i18n.yaml`) !== record ? { status: 1, stdout: '', stderr: `${name}.i18n.yaml: out of sync` } : { status: 0, stdout: '', stderr: '' }
}

/** Options of the stand-in runner. */
export interface FakeOptions {
  /** Throw from the n-th check-runner run (1-based), as an interruption would stop the batch. */
  readonly interruptAt?: number
  /** Fail every push before the hook writes a report, with this standard error. */
  readonly pushError?: string
  /** Leave no report behind a failing check-runner run. */
  readonly noReport?: boolean
  /** Report these checks declined, with their reasons. */
  readonly declined?: readonly { readonly check: string, readonly reason: string | null }[]
  /** Runs before each push reaches the stand-in hook, such as another integrator moving the trunk. */
  readonly beforePush?: () => void
  /**
   * The tree-pass record the stand-in runner leaves behind a passing full change run: `merge` (default) records the merge
   * tier for HEAD, `agent` the agent tier, `other` the merge tier for another commit, `none` nothing.
   */
  readonly record?: 'merge' | 'agent' | 'other' | 'none'
  /** Throw after this git invocation ran, as an interruption in the middle of a step would. */
  readonly interruptAfterGit?: (args: readonly string[]) => boolean
  /** The stand-in GitHub and the bare remote it serves; without it every `gh` command fails. */
  readonly github?: { readonly fake: FakeGitHub, readonly remote: string }
  /** Fail every check of the stand-in pairing tool. */
  readonly pairingFails?: boolean
  /** Variables every process gets after the sandbox's own, such as an integrator's `GIT_AUTHOR_NAME`. */
  readonly variables?: NodeJS.ProcessEnv
}

/**
 * A process starter that runs git for real and stands in for the check runner and the pre-push hook.
 * @param root - the integrator worktree.
 * @param rules - the checks and when they fail.
 * @param options - interruptions and failures to simulate.
 * @returns the starter and its record.
 */
export function fakeExec(root: string, rules: readonly Rule[], options: FakeOptions = {}): Fake {
  const read = (path: string): string | undefined => existsSync(join(root, path)) ? readFileSync(join(root, path), 'utf8') : undefined
  const evaluate = (ids: readonly string[], args: readonly string[]): number => {
    const explicit: string[] = []
    for (let index = 0; index < args.length; index += 1) {
      const arg = args[index] ?? ''
      if (['--only', '--base', '--tier'].includes(arg)) index += 1
      else if (!arg.startsWith('--')) explicit.push(relative(root, arg))
    }
    const base = args.includes('--base') ? args[args.indexOf('--base') + 1] : undefined
    // A run with neither a base nor paths is the full gate: each named check runs over the whole tree, whatever changed.
    const full = base === undefined && explicit.length === 0
    const paths = explicit.length > 0 ? explicit : base === undefined ? [] : git(root, ['diff', '--name-only', base, 'HEAD']).split('\n').filter(path => path.length > 0)
    const selectsApps = paths.some(path => path.startsWith('delorun/apps/'))
    const underScope = (rule: Rule): boolean => {
      if (rule.scope === undefined) return true
      const entries = typeof rule.scope === 'string' ? [rule.scope] : rule.scope
      return paths.some(path => entries.some(entry => path.startsWith(entry)))
    }
    const chosen = rules.filter(rule => (ids.length === 0 || ids.includes(rule.check)) && (full || selectsApps || underScope(rule)))
    const logDir = join(root, 'node_modules/.cache/delorun-checks/logs')
    mkdirSync(logDir, { recursive: true })
    const checks = chosen.map(rule => {
      if (full && rule.declinedWhole !== undefined) return { check: rule.check, status: 'declined', reason: rule.declinedWhole, logPath: null }
      const reached = full || underScope(rule)
      const failed = reached && rule.fails(read)
      const logPath = `node_modules/.cache/delorun-checks/logs/${rule.check}.log`
      const log = typeof rule.log === 'function' ? rule.log() : rule.log
      writeFileSync(join(root, logPath), failed ? log ?? `Error: ${rule.check} failed\n` : 'ok\n')
      return { check: rule.check, status: failed ? 'failed' : 'passed', reason: failed ? 'exit 1' : null, logPath }
    })
    const declined = (options.declined ?? []).map(({ check, reason }) => ({ check, status: 'declined', reason, logPath: null }))
    const failed = checks.some(check => check.status !== 'passed') || declined.length > 0
    if (!(failed && options.noReport === true)) writeFileSync(join(root, REPORT_PATH), JSON.stringify({ checks: [...checks, ...declined] }))
    return failed ? 1 : 0
  }
  const fake: Fake = {
    calls: [],
    runs: [],
    pushes: 0,
    records: new Map(),
    exec: (command, args, execOptions): ProcessRun => {
      fake.calls.push({ command, args: [...args], env: { ...execOptions.env } })
      if (command === TSX && args[0] === PAIRING) return answerPairing(root, args.slice(1), options.pairingFails === true)
      if (command === 'gh') return options.github === undefined ? { status: 1, stdout: '', stderr: 'gh: not signed in' } : answerGitHub(options.github.fake, options.github.remote, args)
      if (command === TSX) {
        fake.runs.push(args.slice(1))
        if (fake.runs.length === options.interruptAt) throw new Error('interrupted')
        const at = args.indexOf('--only')
        const status = evaluate(at < 0 ? [] : (args[at + 1] ?? '').split(','), args.slice(1))
        const kind = options.record ?? 'merge'
        if (status === 0 && at < 0 && kind !== 'none') {
          const head = git(root, ['rev-parse', 'HEAD']).trim()
          fake.records.set(head, { tier: kind === 'agent' ? 'agent' : 'merge', head: kind === 'other' ? 'f'.repeat(40) : head })
        }
        return { status, stdout: '', stderr: '' }
      }
      if (command === 'git' && args[0] === 'push') {
        fake.pushes += 1
        options.beforePush?.()
        if (options.pushError !== undefined) return { status: 1, stdout: '', stderr: options.pushError }
      }
      const run = spawnExec(command, args, { ...execOptions, env: { ...execOptions.env, ...gitEnv(), ...options.variables }, output: 'capture' })
      if (command === 'git' && options.interruptAfterGit?.(args) === true) throw new Error('interrupted')
      return run
    },
  }
  return fake
}

/**
 * The stand-in selection: the gates for every change, `tests:fork` over the Delorun apps a change touches, and
 * `typecheck:delorun:<app>` per app.
 */
export const fakePlan: PlanSource = {
  select: paths => {
    const apps = [...new Set(paths.flatMap(path => /^delorun\/apps\/[^/]+/.exec(path)?.[0] ?? []))]
    return [
      { id: 'gates:dco' },
      { id: 'gates:commits' },
      ...apps.length === 0 ? [] : [{ id: 'tests:fork', scope: apps.map(app => `${app}/`) }],
      ...apps.map(app => ({ id: `typecheck:delorun:${app.split('/').at(-1) ?? ''}` })),
      ...paths.includes('shared.txt') ? [{ id: 'shared' }] : [],
    ]
  },
  packageOf: path => /^delorun\/apps\/[^/]+/.exec(path)?.[0],
}

/**
 * The file port with the hook files the installer would leave: the hooks directory's `pre-push`, `lefthook-local.yml` and
 * the lefthook binary.
 * @param root - the integrator worktree.
 * @returns the port.
 */
export function hookFiles(root: string): Files {
  return {
    ...nodeFiles,
    read: path => {
      if (path === join(root, '.git', 'dsh-hooks', 'pre-push')) return '#!/bin/sh\nlefthook run pre-push\n'
      if (path === join(root, 'lefthook-local.yml')) return 'extends:\n  - delorun/lefthook.yml\n'
      return nodeFiles.read(path)
    },
    exists: path => path === join(root, 'node_modules', '.bin', 'lefthook') || nodeFiles.exists(path),
  }
}

/**
 * The batch's side effects over a sandbox and a stand-in starter.
 * @param root - the integrator worktree.
 * @param fake - the stand-in starter.
 * @param said - collects the progress lines.
 * @param second - the second of the clock's first reading.
 * @returns the side effects.
 */
export function depsFor(root: string, fake: Fake, said: string[] = [], second = 0): BatchDeps {
  let seconds = second
  return {
    root,
    env: { PATH: process.env['PATH'] ?? '' },
    ports: processPorts(fake.exec, root, gitEnv()),
    files: hookFiles(root),
    planSource: () => fakePlan,
    mergeRecord: commit => fake.records.get(commit),
    now: () => new Date(Date.UTC(2026, 10, 10, 12, 0, seconds++)),
    wait: () => undefined,
    say: line => { said.push(line) },
  }
}

/**
 * The directory a batch's state and reports live in.
 * @param root - the integrator worktree.
 * @param id - the batch id.
 * @returns the directory.
 */
export function batchDirOf(root: string, id: string): string {
  return join(root, '.git', 'delorun-batch', id)
}
