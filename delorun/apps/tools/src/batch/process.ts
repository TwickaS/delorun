/**
 * The batch tool's processes. Every git, check-runner and push invocation passes through {@link assertGated}, which
 * refuses the arguments and variables that would let a commit reach the trunk without the merge tier: a forced push, a
 * skipped or reconfigured hook, a skipped check or the agent tier. Three narrower doors serve the landing of pull requests:
 * {@link assertLanePush} admits one form of push only, a lease-guarded replacement of a lane branch that is not the trunk;
 * {@link assertLandingPush} admits an unforced push of a landing branch, `land/<id>`; and {@link assertGitHub} admits only
 * listing and viewing pull requests, opening one from a landing branch, closing one with a comment, and merging one at a
 * stated head commit with a stated subject and body.
 *
 * @module @delorun/tools/batch/process
 */
import { spawnSync } from 'node:child_process'
import { BatchError } from './errors.ts'

/** The outcome of one process. */
export interface ProcessRun {
  /** The exit status, or null when the process ended by a signal. */
  readonly status: number | null
  /** Standard output; empty when it was shown on the terminal. */
  readonly stdout: string
  /** Standard error, always captured. */
  readonly stderr: string
}

/** How a process's output is handled: `capture` keeps both streams; `show` prints standard output and keeps standard error. */
export type Output = 'capture' | 'show'

/** Where and how one process runs. */
export interface ExecOptions {
  /** The working directory. */
  readonly cwd: string
  /** The whole environment of the process. */
  readonly env: NodeJS.ProcessEnv
  /** What happens to its output. */
  readonly output: Output
}

/** Starts one process and waits for it. */
export type Exec = (command: string, args: readonly string[], options: ExecOptions) => ProcessRun

/** The check runner, started through tsx from the repository root. */
export const TSX = 'node_modules/.bin/tsx'
/** The check runner's entry, relative to the repository root. */
export const RUN_CHECKS = 'delorun/apps/tools/src/run-checks.ts'
/** The translation pairing tool, which re-records a pair's record (`--write`) and checks it. */
export const PAIRING = 'scripts/verify-translation-pairing.ts'

/** A full commit id. */
const SHA = /^[0-9a-f]{40,64}$/
/** A branch name the landing passes to git and GitHub: no option and no refspec syntax. */
const BRANCH = /^[\w.][\w./-]*$/
/** A landing branch, `land/<batch id>`: one segment after the prefix, no option and no refspec syntax. */
export const LANDING_BRANCH = /^land\/\w[\w.-]*$/
/** The fields a pull request listing or view asks for. */
const JSON_FIELDS = /^[a-zA-Z]+(?:,[a-zA-Z]+)*$/

/** Arguments that force a push or skip its hook, whatever the process. */
const FORBIDDEN = new Set(['--force', '-f', '--no-verify', '--force-if-includes'])
/** The tiers lighter than the merge tier, which no batch process may ask for. */
const LIGHTER_TIERS = ['agent', 'lane'] as const
/** The variables that lower the tier or disable the hook; {@link childEnvironment} removes them from every child. */
const OVERRIDES = ['DELORUN_PUSH_SKIP', 'DELORUN_TIER', 'LEFTHOOK', 'LEFTHOOK_EXCLUDE', 'LEFTHOOK_BIN']
/** The values of `LEFTHOOK` that keep the hook enabled. */
const LEFTHOOK_ON = ['1', 'true']

/**
 * The first variable that skips checks or disables, replaces or reconfigures the pre-push hook: `DELORUN_PUSH_SKIP`,
 * `LEFTHOOK` set to anything but `1` or `true`, `LEFTHOOK_EXCLUDE`, `LEFTHOOK_BIN`, or any `GIT_CONFIG*` variable.
 * @param env - the environment.
 * @returns the variable's name, or undefined when there is none.
 */
export function bypassVariable(env: NodeJS.ProcessEnv): string | undefined {
  const lefthook = env['LEFTHOOK']
  if (lefthook !== undefined && !LEFTHOOK_ON.includes(lefthook)) return 'LEFTHOOK'
  return Object.keys(env).find(name => name === 'DELORUN_PUSH_SKIP' || name === 'LEFTHOOK_EXCLUDE' || name === 'LEFTHOOK_BIN' || name.startsWith('GIT_CONFIG'))
}

/**
 * Refuse a process whose arguments or environment would let a commit reach the trunk without the merge tier: a forced push
 * (`--force`, `-f`, `--force-with-lease`, `--force-if-includes`, or a refspec starting with `+`), a skipped hook
 * (`--no-verify`), skipped checks (`--skip`, `--skip=...` except `git cherry-pick --skip`, `DELORUN_PUSH_SKIP`), a tier lighter than the merge tier
 * (`--tier agent|lane`, `--tier=agent|lane`, `DELORUN_TIER=agent|lane`), a reconfigured hook (`-c core.hooksPath=...`,
 * `--config-env`), or a variable from {@link bypassVariable}.
 * @param args - the process's arguments.
 * @param env - the process's environment.
 * @throws BatchError with code `forbidden-argument` naming the offending argument or variable.
 */
export function assertGated(args: readonly string[], env: NodeJS.ProcessEnv): void {
  const refuse = (what: string): never => {
    throw new BatchError('forbidden-argument', `refusing to start a process with ${what}: nothing reaches the trunk except through the merge tier`)
  }
  args.forEach((arg, index) => {
    if (FORBIDDEN.has(arg) || arg.startsWith('--force-with-lease')) refuse(arg)
    if (arg.startsWith('+')) refuse(`the forced refspec ${arg}`)
    if ((arg === '--skip' || arg.startsWith('--skip=')) && args[0] !== 'cherry-pick') refuse('--skip')
    const lower = arg.toLowerCase()
    const next = (args[index + 1] ?? '').toLowerCase()
    if (lower.startsWith('--config-env') || (lower === '-c' && (next.includes('core.hookspath') || next.includes('--config-env'))) || (lower.startsWith('-c') && lower.includes('core.hookspath'))) refuse(`the git configuration override ${arg}`)
    for (const tier of LIGHTER_TIERS) if (arg === `--tier=${tier}` || (arg === '--tier' && args[index + 1] === tier)) refuse(`--tier ${tier}`)
  })
  const bypass = bypassVariable(env)
  if (bypass !== undefined) refuse(bypass)
  for (const tier of LIGHTER_TIERS) if (env['DELORUN_TIER'] === tier) refuse(`DELORUN_TIER=${tier}`)
}

/**
 * The environment the batch's processes inherit: the integrator's, without the variables that skip checks, choose the
 * tier or disable the hook (`DELORUN_PUSH_SKIP`, `DELORUN_TIER`, `LEFTHOOK*`, `GIT_CONFIG*`).
 * @param env - the integrator's environment.
 * @returns a new environment.
 */
export function childEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !OVERRIDES.includes(name) && !name.startsWith('GIT_CONFIG')))
}

/**
 * Refuse a lane push other than a lease-guarded replacement of one lane branch, never the trunk.
 * @param remote - the remote.
 * @param branch - the lane branch.
 * @param trunk - the trunk, which this push may not name.
 * @param commit - the commit the branch is to point at.
 * @param expected - the commit the remote branch must still point at.
 * @param env - the push's environment.
 * @throws BatchError with code `forbidden-argument`.
 */
export function assertLanePush(remote: string, branch: string, trunk: string, commit: string, expected: string, env: NodeJS.ProcessEnv): void {
  const refuse = (what: string): never => {
    throw new BatchError('forbidden-argument', `refusing to push a lane branch: ${what}`)
  }
  if (!BRANCH.test(remote)) refuse(`${remote} is not a plain remote name`)
  if (!BRANCH.test(branch) || branch.includes('..')) refuse(`${branch} is not a plain branch name`)
  if (branch === trunk) refuse(`${branch} is the trunk, which only the merge of a pull request moves`)
  if (!SHA.test(commit) || !SHA.test(expected)) refuse('the commit and the lease must be full commit ids')
  const bypass = bypassVariable(env)
  if (bypass !== undefined) refuse(bypass)
}

/**
 * Refuse a landing push other than an unforced push of one commit to a landing branch, `land/<id>`, never the trunk.
 * @param remote - the remote.
 * @param branch - the landing branch.
 * @param trunk - the trunk, which this push may not name.
 * @param commit - the commit the branch is to point at.
 * @param env - the push's environment.
 * @throws BatchError with code `forbidden-argument`.
 */
export function assertLandingPush(remote: string, branch: string, trunk: string, commit: string, env: NodeJS.ProcessEnv): void {
  const refuse = (what: string): never => {
    throw new BatchError('forbidden-argument', `refusing to push a landing branch: ${what}`)
  }
  if (!BRANCH.test(remote)) refuse(`${remote} is not a plain remote name`)
  if (!LANDING_BRANCH.test(branch) || branch.includes('..')) refuse(`${branch} is not a landing branch, land/<batch id>`)
  if (branch === trunk) refuse(`${branch} is the trunk, which only the merge of a pull request moves`)
  if (!SHA.test(commit)) refuse('the commit must be a full commit id')
  const bypass = bypassVariable(env)
  if (bypass !== undefined) refuse(bypass)
}

/**
 * Whether the arguments after a command are `--label <name>` pairs, each name non-empty.
 * @param rest - the arguments.
 * @returns true when they are.
 */
function labelPairs(rest: readonly string[]): boolean {
  return rest.length % 2 === 0 && rest.every((arg, index) => index % 2 === 0 ? arg === '--label' : arg.trim().length > 0)
}

/**
 * Refuse a GitHub command other than these forms: listing a branch's open pull requests, viewing one, opening one from a
 * landing branch (`pr create --base <trunk> --head land/<id> --title <title> --body <body> [--label <name>]...`), closing one
 * with a comment (`pr close <number> --comment <text>`), and merging one at a stated full head commit with a stated subject
 * and body, by squash or with a merge commit (`pr merge <number> --squash|--merge --match-head-commit <commit> --subject
 * <subject> --body <body>`). Only the landing merges with `--merge`, and only a pull request it found by its landing branch.
 * @param args - the arguments after `gh`.
 * @throws BatchError with code `forbidden-argument`.
 */
export function assertGitHub(args: readonly string[]): void {
  const [group, command, target = '', ...rest] = args
  const number = /^[1-9]\d*$/.test(target)
  const shaped = group === 'pr' && (
    (command === 'list' && args.length === 8 && args[2] === '--head' && BRANCH.test(args[3] ?? '') && args[4] === '--state' && args[5] === 'open' && args[6] === '--json' && JSON_FIELDS.test(args[7] ?? ''))
    || (command === 'view' && number && rest.length === 2 && rest[0] === '--json' && JSON_FIELDS.test(rest[1] ?? ''))
    || (command === 'merge' && number && rest.length === 7 && (rest[0] === '--squash' || rest[0] === '--merge') && rest[1] === '--match-head-commit' && SHA.test(rest[2] ?? '') && rest[3] === '--subject' && rest[5] === '--body')
    || (command === 'create' && args.length >= 10 && args[2] === '--base' && BRANCH.test(args[3] ?? '') && args[4] === '--head' && LANDING_BRANCH.test(args[5] ?? '') && !(args[5] ?? '').includes('..') && args[6] === '--title' && args[8] === '--body' && labelPairs(args.slice(10)))
    || (command === 'close' && number && rest.length === 2 && rest[0] === '--comment' && (rest[1] ?? '').trim().length > 0))
  if (!shaped) throw new BatchError('forbidden-argument', `refusing to run gh ${args.join(' ')}: the landing only lists a branch's open pull requests, views one, opens one from a landing branch, closes one with a comment, and merges one at a full head commit with a subject and a body`)
}

/**
 * The processes the batch starts, each in the repository root: git, the check runner, the push and the pairing tool through
 * {@link assertGated}, and the landing's lane push, landing push and GitHub commands through {@link assertLanePush},
 * {@link assertLandingPush} (and {@link assertGated}) and {@link assertGitHub}.
 */
export interface Ports {
  /**
   * Run git with both streams captured.
   * @param args - git's arguments.
   * @returns the outcome.
   */
  readonly git: (args: readonly string[]) => ProcessRun
  /**
   * Run the check runner with its output on the terminal.
   * @param args - the runner's arguments.
   * @returns its exit status; 1 when it ended by a signal.
   */
  readonly checks: (args: readonly string[]) => number
  /**
   * Push one refspec with the repository's pre-push hook, in the merge tier (`DELORUN_TIER=merge`).
   * @param remote - the remote.
   * @param refspec - `<source>:<destination>`.
   * @returns the outcome; standard error holds git's rejection lines.
   */
  readonly push: (remote: string, refspec: string) => ProcessRun
  /**
   * Replace a lane branch on the remote with one commit, only while the remote branch still points at the expected commit;
   * the pre-push hook runs in its default tier for a branch that is not the trunk.
   * @param push - the remote, the trunk it may not name, the branch, the new commit and the expected one.
   * @returns the outcome.
   */
  readonly pushLane: (push: { readonly remote: string, readonly trunk: string, readonly branch: string, readonly commit: string, readonly expected: string }) => ProcessRun
  /**
   * Push one commit to a landing branch, `land/<id>`, without force: the remote refuses it when the branch exists and the
   * commit does not descend from it. The pre-push hook runs in its default tier for a branch that is not the trunk.
   * @param push - the remote, the trunk it may not name, the landing branch and the commit.
   * @returns the outcome.
   */
  readonly pushLanding: (push: { readonly remote: string, readonly trunk: string, readonly branch: string, readonly commit: string }) => ProcessRun
  /**
   * Run the translation pairing tool with both streams captured.
   * @param args - its arguments.
   * @returns the outcome.
   */
  readonly pairing: (args: readonly string[]) => ProcessRun
  /**
   * Run a pull request command of GitHub's command line with both streams captured.
   * @param args - the arguments after `gh`.
   * @returns the outcome.
   */
  readonly gh: (args: readonly string[]) => ProcessRun
}

/**
 * The batch's process ports over one process starter.
 * @param exec - starts a process; {@link spawnExec} in use.
 * @param root - the repository root every process runs in.
 * @param env - the integrator's environment, which {@link childEnvironment} filters.
 * @returns the ports.
 */
export function processPorts(exec: Exec, root: string, env: NodeJS.ProcessEnv): Ports {
  const inherited = childEnvironment(env)
  const gated: Exec = (command, args, options) => {
    assertGated(args, options.env)
    return exec(command, args, options)
  }
  return {
    git: args => gated('git', args, { cwd: root, env: inherited, output: 'capture' }),
    checks: args => gated(TSX, [RUN_CHECKS, ...args], { cwd: root, env: inherited, output: 'show' }).status ?? 1,
    push: (remote, refspec) => gated('git', ['push', remote, refspec], { cwd: root, env: { ...inherited, DELORUN_TIER: 'merge' }, output: 'show' }),
    pushLane: ({ remote, trunk, branch, commit, expected }) => {
      assertLanePush(remote, branch, trunk, commit, expected, inherited)
      return exec('git', ['push', `--force-with-lease=refs/heads/${branch}:${expected}`, remote, `${commit}:refs/heads/${branch}`], { cwd: root, env: inherited, output: 'show' })
    },
    pushLanding: ({ remote, trunk, branch, commit }) => {
      assertLandingPush(remote, branch, trunk, commit, inherited)
      return gated('git', ['push', remote, `${commit}:refs/heads/${branch}`], { cwd: root, env: inherited, output: 'show' })
    },
    pairing: args => gated(TSX, [PAIRING, ...args], { cwd: root, env: inherited, output: 'capture' }),
    gh: (args) => {
      assertGitHub(args)
      return exec('gh', args, { cwd: root, env: inherited, output: 'capture' })
    },
  }
}

/** The output buffer of a captured process; a whole-range listing can be large. */
const MAX_BUFFER = 256 * 1024 * 1024

/**
 * Start a process with `spawnSync`. A shown process prints its standard output on the terminal and its captured standard
 * error after it ends.
 * @param command - the program.
 * @param args - its arguments.
 * @param options - where and how it runs.
 * @returns the outcome.
 * @throws Error when the program cannot be started.
 */
export const spawnExec: Exec = (command, args, options) => {
  const result = spawnSync(command, [...args], {
    cwd: options.cwd,
    env: options.env,
    encoding: 'utf8',
    maxBuffer: MAX_BUFFER,
    stdio: options.output === 'show' ? ['ignore', 'inherit', 'pipe'] : 'pipe',
  })
  if (result.error !== undefined) throw result.error
  if (options.output === 'capture') return { status: result.status, stdout: result.stdout, stderr: result.stderr }
  // The shown stream is inherited, so spawnSync returns no standard output for it.
  process.stderr.write(result.stderr)
  return { status: result.status, stdout: '', stderr: result.stderr }
}
