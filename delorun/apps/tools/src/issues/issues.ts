/**
 * Task issues: it validates a tasks file and prints each issue body (`--dry-run`), creates the issues that the tasks
 * describe and locks them (`--create`), creates and updates the labels of `.github/labels.yml` (`--sync-labels`),
 * proves that an issue is a genuine task (`--verify`), claims a task (`--claim`), and releases lapsed claims
 * (`--release-stale`).
 *
 * Run from the repository root:
 *
 * - `node_modules/.bin/tsx delorun/apps/tools/src/issues/issues.ts --input <tasks.json> --dry-run`
 * - `node_modules/.bin/tsx delorun/apps/tools/src/issues/issues.ts --input <tasks.json> --create --repo <owner/name>`
 * - `node_modules/.bin/tsx delorun/apps/tools/src/issues/issues.ts --sync-labels --repo <owner/name>`
 * - `node_modules/.bin/tsx delorun/apps/tools/src/issues/issues.ts --verify <number> --repo <owner/name>`
 * - `node_modules/.bin/tsx delorun/apps/tools/src/issues/issues.ts --claim <number> --repo <owner/name>`
 * - `node_modules/.bin/tsx delorun/apps/tools/src/issues/issues.ts --release-stale --repo <owner/name>`
 *
 * A problem with the input prints one line to standard error and exits 1 before any GitHub call. `--create` and
 * `--sync-labels` refuse unless the signed-in gh user holds maintain or admin permission on the repository. For each
 * task, `--create` creates and locks its issue, or, when an issue already carries the task's title, locks that issue if
 * it is unlocked and skips it if it is locked. It stops at the first failed call, so a rerun completes an interrupted
 * run. `--verify` only reads; it prints one line per failure and exits 1 when there is any.
 *
 * @module @delorun/tools/issues/issues
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { git, repositoryRoot } from '../git.ts'
import { claimComment, claimLapsed, claimants, currentClaim, TRUNK, UNRECORDABLE_BRANCH } from './claims.ts'
import {
  assignClaim,
  branchActivity,
  claimFacts,
  claimedIssues,
  commentOnIssue,
  createIssue,
  issueAssignees,
  issueListing,
  issueLocked,
  lockIssue,
  maintainerRefusal,
  removeClaim,
  signedInLogin,
  syncLabel,
  taskFacts,
  unassign,
  type IssueSummary,
} from './gh.ts'
import { CLAIMED_LABEL, LABELS_PATH, parseLabels, type LabelDefinition } from './labels.ts'
import { referenceContext, type ReferenceContext } from './references.ts'
import { parseSettings, SETTINGS_PATH, type IssueSettings } from './settings.ts'
import { parseTasks, renderBody, taskErrors, type Task, type TaskContext } from './task.ts'
import { verifyFailures } from './verify.ts'

const USAGE = [
  'usage: issues.ts --input <tasks.json> --dry-run',
  '       issues.ts --input <tasks.json> --create --repo <owner/name>',
  '       issues.ts --sync-labels --repo <owner/name>',
  '       issues.ts --verify <number> --repo <owner/name>',
  '       issues.ts --claim <number> --repo <owner/name>',
  '       issues.ts --release-stale --repo <owner/name>',
].join('\n')

/** A command line that names no valid mode or repeats an option the mode does not take. */
class UsageError extends Error {}

/** The work a run performs, with its arguments checked. */
type Mode =
  | { readonly kind: 'dry-run'; readonly input: string }
  | { readonly kind: 'create'; readonly input: string; readonly repository: string }
  | { readonly kind: 'sync-labels'; readonly repository: string }
  | { readonly kind: 'verify'; readonly number: number; readonly repository: string }
  | { readonly kind: 'claim'; readonly number: number; readonly repository: string }
  | { readonly kind: 'release-stale'; readonly repository: string }

/** The options a command line may give. */
interface Options {
  readonly input?: string
  readonly repo?: string
  readonly 'dry-run'?: boolean
  readonly create?: boolean
  readonly 'sync-labels'?: boolean
  readonly verify?: string
  readonly claim?: string
  readonly 'release-stale'?: boolean
}

/** What `--create` does for one task, decided before any write. */
type Step =
  | { readonly kind: 'create'; readonly task: Task; readonly index: number }
  | { readonly kind: 'existing'; readonly task: Task; readonly issue: IssueSummary }

/**
 * The repository argument, which must name `owner/name`.
 * @param repo - the value of `--repo`, if the option was given.
 * @returns the repository.
 * @throws UsageError when the option is missing or malformed.
 */
function repositoryOf(repo: string | undefined): string {
  if (repo === undefined) throw new UsageError('this mode needs --repo <owner/name>')
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(repo)) throw new UsageError(`--repo expects owner/name, not "${repo}"`)
  return repo
}

/**
 * The issue number an option names.
 * @param option - the option's name, for the message.
 * @param value - the option's value.
 * @returns the number.
 * @throws UsageError when the value is not a positive whole number.
 */
function issueNumberOf(option: string, value: string): number {
  if (!/^[1-9]\d*$/u.test(value)) throw new UsageError(`${option} expects an issue number, not "${value}"`)
  return Number(value)
}

/**
 * The mode a command line selects.
 * @param values - the parsed options.
 * @returns the mode, with its input file, issue number and repository.
 * @throws UsageError when zero or several modes are selected, or an option the mode does not take is given.
 */
function modeOf(values: Options): Mode {
  const flags = {
    '--dry-run': values['dry-run'] === true,
    '--create': values.create === true,
    '--sync-labels': values['sync-labels'] === true,
    '--verify': values.verify !== undefined,
    '--claim': values.claim !== undefined,
    '--release-stale': values['release-stale'] === true,
  }
  const selected = Object.entries(flags).filter(([, on]) => on).map(([flag]) => flag)
  const [mode] = selected
  if (selected.length !== 1 || mode === undefined) throw new UsageError('choose exactly one mode: --dry-run, --create, --sync-labels, --verify, --claim or --release-stale')
  if (mode !== '--dry-run' && mode !== '--create' && values.input !== undefined) throw new UsageError(`${mode} takes no --input`)
  switch (mode) {
    case '--sync-labels':
      return { kind: 'sync-labels', repository: repositoryOf(values.repo) }
    case '--release-stale':
      return { kind: 'release-stale', repository: repositoryOf(values.repo) }
    case '--verify':
      return { kind: 'verify', number: issueNumberOf(mode, values.verify ?? ''), repository: repositoryOf(values.repo) }
    case '--claim':
      return { kind: 'claim', number: issueNumberOf(mode, values.claim ?? ''), repository: repositoryOf(values.repo) }
    default:
      break
  }
  if (values.input === undefined) throw new UsageError(`${mode} needs --input <tasks.json>`)
  if (mode === '--create') return { kind: 'create', input: values.input, repository: repositoryOf(values.repo) }
  if (values.repo !== undefined) throw new UsageError('--dry-run takes no --repo')
  return { kind: 'dry-run', input: values.input }
}

/**
 * The paths the repository tracks, which the task references resolve against.
 * @param root - the repository root.
 * @returns the tracked paths, as `git ls-files` lists them.
 */
function trackedPaths(root: string): string[] {
  return git(root, ['ls-files', '-z']).split('\0').filter(path => path !== '')
}

/**
 * The test for a directory in the working tree, tracked or not, under the repository root.
 * @param root - the repository root.
 * @returns a function that reports whether a repository-relative directory exists as a directory.
 */
function workingTreeDirectories(root: string): (directory: string) => boolean {
  return directory => existsSync(join(root, directory)) && statSync(join(root, directory)).isDirectory()
}

/**
 * Print the problems to standard error, and the outcome that the run did not reach.
 * @param errors - one message per problem.
 * @param outcome - what did not happen, such as "no issue was created".
 * @returns the exit status, 1.
 */
function reportProblems(errors: readonly string[], outcome: string): number {
  for (const error of errors) console.error(`issues: ${error}`)
  console.error(`issues: ${String(errors.length)} problem(s); ${outcome}`)
  return 1
}

/**
 * Print each task's title, labels, milestone and issue body, separated by a blank line.
 * @param tasks - the validated tasks, in file order.
 * @param context - the tree's files and directories, which link the body's references.
 */
function printBodies(tasks: readonly Task[], context: ReferenceContext): void {
  for (const task of tasks) {
    console.log(`== ${task.title} ==`)
    console.log(`labels: ${task.labels.join(', ')}`)
    console.log(`milestone: ${task.milestone}`)
    console.log('')
    console.log(renderBody(task, context))
  }
}

/**
 * Decide, for each task, whether `--create` creates its issue or finds an issue with its title. The decisions come
 * before any write, so a title that two issues share stops the run before it changes anything.
 * @param tasks - the validated tasks, in file order.
 * @param listing - the repository's issues.
 * @returns one step per task.
 * @throws Error when two issues carry the title of one task.
 */
function planSteps(tasks: readonly Task[], listing: readonly IssueSummary[]): Step[] {
  return tasks.map((task, index): Step => {
    const matches = listing.filter(issue => issue.title === task.title)
    if (matches.length > 1) {
      const numbers = matches.map(issue => `#${String(issue.number)}`).join(' and ')
      throw new Error(`"${task.title}" is the title of issues ${numbers}; the run cannot tell which one is the task`)
    }
    const [issue] = matches
    return issue === undefined ? { kind: 'create', task, index } : { kind: 'existing', task, issue }
  })
}

/**
 * Create the issues of the tasks that have none, lock each one, and lock the existing issues that are unlocked.
 * @param repository - the repository as `owner/name`.
 * @param tasks - the validated tasks, in file order.
 * @param context - the tree's files and directories, which link the bodies' references.
 * @returns the exit status: 0 when every task is handled; a failed call throws instead.
 * @throws Error when the signed-in user may not file tasks, when two issues share a task's title, or when a `gh` call fails.
 */
function createTasks(repository: string, tasks: readonly Task[], context: ReferenceContext): number {
  const refusal = maintainerRefusal(repository)
  if (refusal !== undefined) throw new Error(refusal)
  const steps = planSteps(tasks, issueListing(repository))
  const directory = mkdtempSync(join(tmpdir(), 'delorun-tasks-'))
  try {
    for (const step of steps) {
      if (step.kind === 'existing') {
        const { issue, task } = step
        if (issueLocked(repository, issue.number)) {
          console.log(`skipped: "${task.title}" already exists as #${String(issue.number)} and is locked`)
        } else {
          lockIssue(repository, issue.number)
          console.log(`locked: #${String(issue.number)} "${task.title}" already existed`)
        }
        continue
      }
      const bodyFile = join(directory, `task-${String(step.index)}.md`)
      writeFileSync(bodyFile, renderBody(step.task, context))
      const created = createIssue(repository, { title: step.task.title, labels: step.task.labels, milestone: step.task.milestone, bodyFile })
      console.log(`created: #${String(created)} "${step.task.title}"`)
      lockIssue(repository, created)
      console.log(`locked: #${String(created)}`)
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
  return 0
}

/**
 * Create or update each label of the label file.
 * @param repository - the repository as `owner/name`.
 * @param labels - the validated label entries.
 * @returns the exit status: 0 when every label is synced; a failed call throws instead.
 * @throws Error when the signed-in user may not sync labels, or when a `gh` call fails.
 */
function syncLabels(repository: string, labels: readonly LabelDefinition[]): number {
  const refusal = maintainerRefusal(repository)
  if (refusal !== undefined) throw new Error(refusal)
  for (const label of labels) {
    syncLabel(repository, label)
    console.log(`synced: ${label.name}`)
  }
  return 0
}

/**
 * Prove that an issue is a genuine task, reading only.
 * @param repository - the repository as `owner/name`.
 * @param number - the issue number.
 * @param settings - the tool's settings, which name the owner.
 * @returns the exit status: 0 when the issue is a genuine task, 1 after one line per failure.
 * @throws Error when a `gh` call fails.
 */
function verifyTask(repository: string, number: number, settings: IssueSettings): number {
  const failures = verifyFailures(taskFacts(repository, number), settings)
  if (failures.length > 0) return reportProblems(failures, `#${String(number)} is not a verified task`)
  console.log(`verified: #${String(number)} is a task opened by a maintainer, marked by the owner, unedited since, open and locked`)
  return 0
}

/**
 * The branch checked out in the working tree, which a claim names.
 * @param root - the repository root.
 * @returns the branch name.
 * @throws Error when the head is detached or on `main`, because a claim names a work branch, or when the branch name holds
 * a double quote or white space, which the claim comment cannot record.
 */
function workBranch(root: string): string {
  const branch = git(root, ['rev-parse', '--abbrev-ref', 'HEAD']).trim()
  if (branch === 'HEAD') throw new Error('the working tree has a detached head; check out the branch the task is worked on before claiming it')
  if (branch === TRUNK) throw new Error('the working tree is on main; check out the branch the task is worked on before claiming it')
  if (UNRECORDABLE_BRANCH.test(branch)) throw new Error(`the branch name ${JSON.stringify(branch)} holds a double quote or white space, which a claim comment cannot record; rename the branch before claiming`)
  return branch
}

/**
 * Claim a verified task. It refuses a task already claimed or assigned, assigns the signed-in user, adds `claimed` and
 * comments the branch name, then reads the claim back: when another claim ran at the same time and won (the first
 * claim comment by the account that added `claimed` last), it removes its own assignment and fails.
 * @param repository - the repository as `owner/name`.
 * @param number - the issue number.
 * @param root - the repository root, whose checked-out branch the claim names.
 * @param settings - the tool's settings, which name the owner.
 * @returns the exit status: 0 when the task is claimed, 1 when it is not a verified task.
 * @throws Error when the task is already claimed or assigned, the branch cannot be named, another claim won, or a `gh`
 * call fails.
 */
function claimTask(repository: string, number: number, root: string, settings: IssueSettings): number {
  const where = `#${String(number)}`
  const branch = workBranch(root)
  const facts = taskFacts(repository, number)
  const failures = verifyFailures(facts, settings)
  if (failures.length > 0) return reportProblems(failures, `${where} was not claimed`)
  if (facts.labels.includes(CLAIMED_LABEL)) throw new Error(`${where} is already claimed; a claim lapses after ${String(settings.claimLapseHours)} hours with no pull request and no push`)
  const assigned = issueAssignees(repository, number)
  if (assigned.length > 0) throw new Error(`${where} is already assigned to ${assigned.join(', ')}; a task is claimed only while nobody is assigned`)
  const login = signedInLogin()
  assignClaim(repository, number, login)
  commentOnIssue(repository, number, claimComment(branch, login))
  const claim = currentClaim(claimFacts(repository, number))
  if (claim?.author.toLowerCase() !== login.toLowerCase()) {
    unassign(repository, number, login)
    const winner = claim === undefined ? 'no claim could be confirmed' : `${claim.author} claimed it at the same time`
    throw new Error(`${where} was not claimed: ${winner}, so the assignment of ${login} was removed`)
  }
  console.log(`claimed: ${where} by ${login} on branch ${branch}`)
  return 0
}

/**
 * Remove each lapsed claim: the `claimed` label and the claimant's assignment, with a comment saying why. A failed `gh`
 * call on one task is reported and the run goes on to the next.
 * @param repository - the repository as `owner/name`.
 * @param settings - the tool's settings, which give the lapse period.
 * @returns the exit status: 0 when every claimed task is handled, 1 when any of them failed.
 * @throws Error when the claimed tasks cannot be listed.
 */
function releaseStaleClaims(repository: string, settings: IssueSettings): number {
  const now = Date.now()
  const errors: string[] = []
  for (const number of claimedIssues(repository)) {
    try {
      releaseIfStale(repository, number, settings, now)
    } catch (error) {
      errors.push(`#${String(number)}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return errors.length === 0 ? 0 : reportProblems(errors, 'some claims were not checked')
}

/**
 * Check one claimed task and remove its claim when it has lapsed.
 * @param repository - the repository as `owner/name`.
 * @param number - the issue number.
 * @param settings - the tool's settings, which give the lapse period.
 * @param now - the current time, in milliseconds since the epoch.
 * @throws Error when a `gh` call fails.
 */
function releaseIfStale(repository: string, number: number, settings: IssueSettings, now: number): void {
  const facts = claimFacts(repository, number)
  const claim = currentClaim(facts)
  const branch = claim === undefined ? undefined : branchActivity(repository, claim.branch)
  if (!claimLapsed(facts, branch, now, settings.claimLapseHours)) {
    console.log(`kept: #${String(number)}`)
    return
  }
  const logins = claimants(facts)
  removeClaim(repository, number, logins)
  const where = claim === undefined ? '' : ` to \`${claim.branch}\``
  const who = logins.length === 0 ? '' : ` by ${logins.join(', ')}`
  commentOnIssue(repository, number, `The claim${who} lapsed: no pull request and no push${where} for ${String(settings.claimLapseHours)} hours.\n`)
  console.log(`released: #${String(number)}`)
}

/**
 * Run one command line.
 * @param argv - the arguments after the script name.
 * @param cwd - the directory the run starts in, inside the repository.
 * @returns the exit status.
 * @throws UsageError for a malformed command line, and Error for a failed check or call; {@link main} reports both.
 */
function run(argv: readonly string[], cwd: string): number {
  const { values } = parseArgs({
    args: [...argv],
    strict: true,
    allowPositionals: false,
    options: {
      input: { type: 'string' },
      repo: { type: 'string' },
      'dry-run': { type: 'boolean' },
      create: { type: 'boolean' },
      'sync-labels': { type: 'boolean' },
      verify: { type: 'string' },
      claim: { type: 'string' },
      'release-stale': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  if (values.help === true) {
    console.log(USAGE)
    return 0
  }
  const mode = modeOf(values)
  const root = repositoryRoot(cwd)
  if (mode.kind === 'verify' || mode.kind === 'claim' || mode.kind === 'release-stale') {
    const settings = parseSettings(readFileSync(join(root, SETTINGS_PATH), 'utf8'))
    if (mode.kind === 'verify') return verifyTask(mode.repository, mode.number, settings)
    if (mode.kind === 'claim') return claimTask(mode.repository, mode.number, root, settings)
    return releaseStaleClaims(mode.repository, settings)
  }
  const labelFile = parseLabels(readFileSync(join(root, LABELS_PATH), 'utf8'))
  if (labelFile.errors.length > 0) return reportProblems(labelFile.errors, 'no label was synced')
  if (mode.kind === 'sync-labels') return syncLabels(mode.repository, labelFile.labels)

  const taskFile = parseTasks(readFileSync(resolve(cwd, mode.input), 'utf8'))
  const outcome = mode.kind === 'create' ? 'no issue was created' : 'no body was printed'
  const context: TaskContext = {
    ...referenceContext(trackedPaths(root), workingTreeDirectories(root)),
    labels: new Set(labelFile.labels.map(label => label.name)),
  }
  const errors = taskFile.errors.length > 0 ? taskFile.errors : taskErrors(taskFile.tasks, context)
  if (errors.length > 0) return reportProblems(errors, outcome)
  if (mode.kind === 'dry-run') {
    printBodies(taskFile.tasks, context)
    return 0
  }
  return createTasks(mode.repository, taskFile.tasks, context)
}

/**
 * The command-line entry point: run one command line and report any failure on standard error.
 * @param argv - the arguments after the script name.
 * @param cwd - the directory the run starts in.
 * @returns the exit status: 0 on success, 1 on any problem or failed call.
 */
export function main(argv: readonly string[], cwd: string): number {
  try {
    return run(argv, cwd)
  } catch (error) {
    console.error(`issues: ${error instanceof Error ? error.message : String(error)}`)
    if (error instanceof UsageError) console.error(USAGE)
    return 1
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exitCode = main(process.argv.slice(2), process.cwd())
