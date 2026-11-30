/**
 * The unattended nightly job, in two phases that two accounts run, so the build and the smoke never run beside the key:
 *
 * `tsx delorun/apps/release/scripts/nightly.ts build --channel <dir> --work <dir> --handoff <dir> --signer-dir <dir>...
 * --repository <owner/name> --required-check <name>... [--platform <platform>]... [--dry-run]`
 *
 * `tsx delorun/apps/release/scripts/nightly.ts publish --handoff <dir> --channel <dir> --root <file>... --keys <dir>
 * --state <file> --work <dir> --signer-dir <dir>... --log-submit <url> --log-checkpoint <url> --log-tiles <url>
 * [--log-poll-seconds <n>] [--first]`
 *
 * **build** runs under an account that holds no key. It refuses unless `runner-isolation.ts`'s runner check passes for
 * that account over the `--signer-dir` directories. It fetches `origin` and picks the newest of the last
 * {@link COMMITS_SEARCHED} first-parent commits of `origin/main` on which every `--required-check` completed with
 * success, as GitHub's public API reports the commit's check runs; when none of the newest commits reports a check run
 * at all, it refuses and says that check runs need GitHub Actions on. When the channel's latest nightly was built at
 * that commit or after it, the hand-off says nothing is new; when that nightly's commit is not an ancestor of it, the
 * build refuses. Otherwise it writes the release notes ({@link renderNotes}), checks the commit out (the clone's
 * tracked files must be unmodified), runs `pnpm install --frozen-lockfile` when the clone was not installed from the
 * commit's lockfile (this account holds no key, so the install's scripts may run), builds and stamps the closure as the cut does (`buildNightlyClosure`), and runs
 * `local-smoke.ts` on it: throwaway keys, a stand-in log on loopback and a scratch channel, with the latest nightly's
 * closure from the last hand-off when it holds that one. Only then does it replace the hand-off folder whole:
 * `handoff.json`, `notes.txt`, `closure-<version>/` and its stamp. It takes no log setting, contacts no release log and
 * writes nothing to the channel. `--dry-run` stops before the checkout and prints the version, the commit and the
 * notes, or that nothing is new; it writes nothing, not even the lock.
 *
 * **publish** runs as the signer. It refuses unless the signer check (`runner-isolation.ts --expect-signer`) passes over
 * the `--signer-dir` directories. When the hand-off says nothing is new, or the channel's latest nightly is already the
 * hand-off's commit, it only re-signs the channel's timestamp (`resignChannel`, with `--keys`'s `timestamp.pem`), once
 * the timestamp is {@link RESIGN_DUE_SECONDS} old.
 * Otherwise it refuses a hand-off whose version is not the channel's next nightly or whose previous nightly is not the
 * channel's latest; copies the closure, its stamp and the notes into `--work`, regular files only and never through a
 * link, and refuses the copies unless the stamp names this version and the commit and lists exactly the copied files;
 * fetches `origin` and refuses a commit that is not on `main` or does not descend from the latest nightly; checks the
 * commit out, unless its clone was not installed from the commit's lockfile (pnpm's exact copy in
 * `node_modules/.pnpm/lock.yaml`): publish never installs, because an install runs third-party scripts, so it then re-signs
 * the timestamp when due, names the owner's step and exits {@link EXIT_INSTALL}. It runs the cut's start refusal; then
 * runs `cut-nightly.ts` on the copied closure with the log flags exactly
 * as given, which signs, logs, publishes and verifies. The log flags have no default, so the cut's own default never
 * applies through this command. Publishing signs the closure the build account built: the stamp check catches a
 * hand-off of another commit or version, not a build account that lies.
 *
 * Each phase holds a lock file in its work directory, and removes a lock whose process has ended. Exit codes: 0 done
 * (the hand-off written, the nightly published, the timestamp re-signed or not yet due, or the plan printed), 1 refused or
 * failed, 2 a wrong command line, {@link EXIT_INSTALL} the signer's clone needs an install.
 *
 * @module nightly
 */
import { execFile } from 'node:child_process'
import { createPrivateKey } from 'node:crypto'
import { closeSync, constants, createReadStream, createWriteStream, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { isValidNotes, RELEASE_FILE_SIZE_LIMITS, RUNTIME_PLATFORMS, TIMESTAMP_RESIGN_INTERVAL_SECONDS, type RuntimePlatform } from '@delorun/contract-release-manifest'
import { publicKeyEntry } from '@delorun/release-formats/sign/envelope'
import { parseStrictJson } from '@delorun/release-formats/sign/json'
import { readEnvelope } from '@delorun/release-formats/sign/schemas'
import { repositoryRoot } from '@delorun/tools/src/git.ts'
import { holdersOf, parseList, SECURITY_CORE_LIST } from '@delorun/tools/src/security-core.ts'
import { z } from 'zod'
import { readRecipe } from '../src/closure/config.ts'
import { createRecord, processRuns, readRecord, recordedProcess } from '../src/closure/build-root.ts'
import { releaseDirectory } from '../src/local/release.ts'
import { buildNightlyClosure, builtClosureDirectory, closuresFromRefusal, closureStampPath, knownVersions, nextNightly, nightlyNumber, nightlyRefusedKeys, nightlyRefusedRoots, parseNightlyArgs, startRefusal, type RefusedKey, type RefusedRoot } from './cut-nightly.ts'
import { clearStaleStages, runLogged, type RunResult } from './cut-rc.ts'
import { resignChannel, type ResignRequest } from './local-channel.ts'
import { checkRunner, checkSigner, systemView, type AccountView, type Report } from './runner-isolation.ts'

/** How many first-parent commits of `origin/main` the build looks through, newest first, for one whose checks passed. */
export const COMMITS_SEARCHED = 50

/** The branch a nightly is built from, as the job's clone tracks it. */
const MAIN = 'origin/main'

/**
 * Publish's exit code when the signer's clone was installed from another lockfile than the commit's: it signs nothing
 * new, re-signs the timestamp when due and names the owner's step, so a schedule reports a failure, not a quiet night.
 */
export const EXIT_INSTALL = 3

/** A phase's exit code: 0 done, 1 refused or failed, {@link EXIT_INSTALL} the signer's clone needs an install. */
export type JobExit = 0 | 1 | typeof EXIT_INSTALL

/**
 * How old the channel's timestamp must be before publish re-signs it: half the contract's re-signing interval, so a
 * nightly schedule re-signs once a night and a second run the same night does not.
 */
export const RESIGN_DUE_SECONDS = TIMESTAMP_RESIGN_INTERVAL_SECONDS / 2

/** Where pnpm keeps an exact copy of the lockfile a clone's dependencies were installed from. */
const INSTALLED_LOCKFILE = 'node_modules/.pnpm/lock.yaml'

/** The schema of `handoff.json`. */
export const HANDOFF_SCHEMA = 'delorun.nightly-handoff/1'

/** The hand-off's record, in the hand-off folder. */
export const HANDOFF_FILE = 'handoff.json'

/** The release notes, in the hand-off folder. */
export const NOTES_FILE = 'notes.txt'

/** The largest `handoff.json` the publish phase reads, in bytes. */
const HANDOFF_LIMIT = 64 * 1024

/** The pull request label that flags a change. */
export const SECURITY_LABEL = 'security'

/** How many new dependency names a flag line names before it counts the rest. */
const NAMED_DEPENDENCIES = 10

const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u

const HandoffSchema = z.strictObject({
  schema: z.literal(HANDOFF_SCHEMA),
  kind: z.enum(['release', 'nothing-new']),
  version: z.string().refine(version => nightlyNumber(version) !== undefined, 'a nightly version such as 1.0.0-nightly.3'),
  commit: z.string().regex(COMMIT),
  previous: z.strictObject({ version: z.string(), commit: z.string().regex(COMMIT) }).nullable(),
  platforms: z.array(z.enum(RUNTIME_PLATFORMS)).min(1),
})

/** What the build phase hands the publish phase. */
export interface Handoff {
  /** `release` when a closure was built for a new nightly; `nothing-new` when the channel's latest nightly stands. */
  readonly kind: 'release' | 'nothing-new'
  /** The new nightly, or the channel's latest when nothing is new. */
  readonly version: string
  /** The commit the closure was built at, or the latest nightly's commit when nothing is new. */
  readonly commit: string
  /** The channel's latest nightly when the build ran; null for the first nightly. */
  readonly previous: { readonly version: string, readonly commit: string } | null
  /** The platforms the closure carries. */
  readonly platforms: readonly RuntimePlatform[]
}

/** The build phase's request. */
export interface BuildRequest {
  readonly phase: 'build'
  /** The nightly channel folder, read only. */
  readonly channel: string
  /** The build's work directory: the closure build's cache, the smoke's scratch directory, the logs and the lock. */
  readonly work: string
  /** The hand-off folder, replaced whole when a build passes its smoke. */
  readonly handoff: string
  /** The signer's directories, which this account must not reach. */
  readonly signerDirectories: readonly string[]
  /** The GitHub repository whose check runs and labels are read, as `owner/name`. */
  readonly repository: string
  /** The check runs that must have completed with success on the commit. */
  readonly requiredChecks: readonly string[]
  /** The platforms the closure carries. */
  readonly platforms: readonly RuntimePlatform[]
  /** Print the plan without building. */
  readonly dryRun: boolean
}

/** The publish phase's request. */
export interface PublishRequest {
  readonly phase: 'publish'
  /** The hand-off folder the build phase wrote. */
  readonly handoff: string
  /** The nightly channel folder. */
  readonly channel: string
  /** The nightly root chain, oldest first. */
  readonly roots: readonly string[]
  /** The nightly key directory: `targets.pem`, `timestamp.pem` and an optional `log-entry-ecdsa.pem`. */
  readonly keys: string
  /** The timestamp signer's state file. */
  readonly state: string
  /** The publish phase's work directory, owned by the signer: the copied closure, the cut's log and the lock. */
  readonly work: string
  /** The signer's directories, which must be this account's own. */
  readonly signerDirectories: readonly string[]
  /** The release log's endpoints, exactly as given. */
  readonly log: { readonly submit: string, readonly checkpoint: string, readonly tiles: string }
  /** Seconds between the log's checkpoint polls, passed on only when given. */
  readonly logPollSeconds: string | undefined
  /** This is the first nightly the signer state signs. */
  readonly first: boolean
}

/** Either phase's request. */
export type NightlyJobRequest = BuildRequest | PublishRequest

/**
 * Parse the command line.
 * @param argv - the arguments after the script: the phase, then its flags.
 * @returns the request.
 * @throws Error naming the phase or the first wrong or missing flag; a flag of the other phase is unknown.
 */
export function parseNightlyJobArgs(argv: readonly string[]): NightlyJobRequest {
  const [phase, ...rest] = argv
  const required = (values: Record<string, unknown>, name: string): string => {
    const value = values[name]
    if (typeof value !== 'string' || value === '') throw new Error(`pass --${name}`)
    return value
  }
  const some = (values: Record<string, unknown>, name: string): string[] => {
    const value = values[name]
    if (!Array.isArray(value) || value.length === 0 || value.some(item => item === '')) throw new Error(`pass --${name} at least once`)
    return value.map(String)
  }
  if (phase === 'build') {
    const { values } = parseArgs({
      args: rest,
      strict: true,
      options: {
        'channel': { type: 'string' },
        'work': { type: 'string' },
        'handoff': { type: 'string' },
        'signer-dir': { type: 'string', multiple: true },
        'repository': { type: 'string' },
        'required-check': { type: 'string', multiple: true },
        'platform': { type: 'string', multiple: true },
        'dry-run': { type: 'boolean', default: false },
      },
    })
    const repository = required(values, 'repository')
    if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/u.test(repository)) throw new Error(`--repository is owner/name, not ${repository}`)
    const platforms = [...new Set(values.platform ?? ['linux-x64'])].map((platform) => {
      if (!(RUNTIME_PLATFORMS as readonly string[]).includes(platform)) throw new Error(`--platform ${platform} is not a runtime platform`)
      return platform as RuntimePlatform
    })
    return {
      phase,
      channel: resolve(required(values, 'channel')),
      work: resolve(required(values, 'work')),
      handoff: resolve(required(values, 'handoff')),
      signerDirectories: some(values, 'signer-dir').map(directory => resolve(directory)),
      repository,
      requiredChecks: some(values, 'required-check'),
      platforms,
      dryRun: values['dry-run'],
    }
  }
  if (phase === 'publish') {
    const { values } = parseArgs({
      args: rest,
      strict: true,
      options: {
        'handoff': { type: 'string' },
        'channel': { type: 'string' },
        'root': { type: 'string', multiple: true },
        'keys': { type: 'string' },
        'state': { type: 'string' },
        'work': { type: 'string' },
        'signer-dir': { type: 'string', multiple: true },
        'log-submit': { type: 'string' },
        'log-checkpoint': { type: 'string' },
        'log-tiles': { type: 'string' },
        'log-poll-seconds': { type: 'string' },
        'first': { type: 'boolean', default: false },
      },
    })
    const log = { submit: required(values, 'log-submit'), checkpoint: required(values, 'log-checkpoint'), tiles: required(values, 'log-tiles') }
    return {
      phase,
      handoff: resolve(required(values, 'handoff')),
      channel: resolve(required(values, 'channel')),
      roots: some(values, 'root').map(path => resolve(path)),
      keys: resolve(required(values, 'keys')),
      state: resolve(required(values, 'state')),
      work: resolve(required(values, 'work')),
      signerDirectories: some(values, 'signer-dir').map(directory => resolve(directory)),
      log,
      logPollSeconds: values['log-poll-seconds'],
      first: values.first,
    }
  }
  throw new Error(`name the phase first: build or publish, not ${phase === undefined ? 'nothing' : JSON.stringify(phase)}`)
}

/** One check run GitHub reports for a commit. */
export interface CheckRun {
  /** GitHub's id; a later run of the same check has a larger one. */
  readonly id: number
  readonly name: string
  /** `queued`, `in_progress` or `completed`. */
  readonly status: string
  /** `success`, `failure` and so on once completed; null before. */
  readonly conclusion: string | null
}

/**
 * Whether every required check passed on a commit: the latest run of each named check completed with success.
 * @param runs - the commit's check runs.
 * @param required - the names that must have passed.
 * @returns the names that did not pass; empty when all did.
 */
export function unpassedChecks(runs: readonly CheckRun[], required: readonly string[]): string[] {
  return required.filter((name) => {
    const latest = runs.filter(run => run.name === name).sort((a, b) => b.id - a.id)[0]
    return latest === undefined || latest.status !== 'completed' || latest.conclusion !== 'success'
  })
}

/**
 * The pull request a commit on `main` merged: a squash merge's subject ends in `(#<n>)`, a merge commit's starts with
 * `Merge pull request #<n>`.
 * @param subject - the commit's subject line.
 * @returns the number, or undefined for a commit no pull request merged.
 */
export function pullRequestNumber(subject: string): number | undefined {
  const match = /\(#(\d+)\)$/u.exec(subject) ?? /^Merge pull request #(\d+)\b/u.exec(subject)
  return match === null ? undefined : Number(match[1])
}

/**
 * The package names a pnpm lockfile resolves, from the keys of its `packages:` section (`name@version`, a scoped name
 * keeping its leading `@`).
 * @param text - the lockfile.
 * @returns the names, without versions; the workspace's own packages are not among them.
 */
export function lockfilePackages(text: string): Set<string> {
  const names = new Set<string>()
  let inPackages = false
  for (const line of text.split('\n')) {
    if (/^\S/u.test(line)) {
      inPackages = line === 'packages:'
      continue
    }
    if (!inPackages) continue
    const key = /^ {2}'?((?:@[^@/'\s]+\/)?[^@'\s]+)@[^'\s]*'?:$/u.exec(line)
    if (key !== null) names.add(key[1]!)
  }
  return names
}

/** Why a change is flagged in the notes. */
export interface ChangeFlags {
  /** The security-core entries whose paths the change touched. */
  readonly securityCore: readonly string[]
  /** Third-party packages the lockfile resolves after the change and did not before. */
  readonly newDependencies: readonly string[]
  /** Whether the pull request carries the `security` label. */
  readonly securityLabel: boolean
}

/** One first-parent commit merged since the previous nightly. */
export interface MergedChange {
  readonly commit: string
  readonly subject: string
  /** The pull request it merged, when one did. */
  readonly number: number | undefined
  readonly flags: ChangeFlags
}

/** What the notes describe. */
export interface NotesInput {
  readonly version: string
  readonly commit: string
  /** The channel's latest nightly; undefined for the first nightly. */
  readonly previous: { readonly version: string, readonly commit: string } | undefined
  /** The changes since the previous nightly, oldest first. */
  readonly changes: readonly MergedChange[]
}

/**
 * Keep a commit subject to what release notes may carry: control, format, separator and lone-surrogate characters are
 * replaced with `?`.
 * @param text - the subject.
 * @returns the text the notes show.
 */
function plain(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, '?')
}

/**
 * The flag lines of a change, each starting with `  ! `.
 * @param flags - the change's flags.
 * @returns the lines; empty for a change without a flag.
 */
export function flagLines(flags: ChangeFlags): string[] {
  const lines: string[] = []
  if (flags.securityCore.length > 0) lines.push(`  ! security core: ${flags.securityCore.join(', ')}`)
  if (flags.newDependencies.length > 0) {
    const named = flags.newDependencies.slice(0, NAMED_DEPENDENCIES)
    const more = flags.newDependencies.length - named.length
    lines.push(`  ! new third-party dependencies: ${named.join(', ')}${more > 0 ? ` and ${String(more)} more` : ''}`)
  }
  if (flags.securityLabel) lines.push(`  ! labelled ${SECURITY_LABEL}`)
  return lines
}

/**
 * The release notes of a nightly: a heading line, then one line per change since the previous nightly, oldest first,
 * as `#<n> <subject>` (or the commit's first 12 characters for a commit no pull request merged), each followed by its
 * flag lines. Changes that do not fit in the notes' size limit are counted in a last line instead.
 * @param input - the nightly and its changes.
 * @returns the notes, valid as a release's notes file.
 */
export function renderNotes(input: NotesInput): string {
  const head = [`Delorun ${input.version}, built at ${input.commit}.`]
  if (input.previous === undefined) {
    head.push('The first nightly: there is no earlier nightly to list changes since.')
    return `${head.join('\n')}\n`
  }
  const flagged = input.changes.filter(change => flagLines(change.flags).length > 0).length
  head.push(`Merged since ${input.previous.version} (${input.previous.commit.slice(0, 12)}): ${String(input.changes.length)} ${input.changes.length === 1 ? 'change' : 'changes'}, ${String(flagged)} flagged.`, '')
  if (input.changes.length === 0) head.push('No change: the nightly rebuilds the same commit.')
  const limit = RELEASE_FILE_SIZE_LIMITS.notes - 256
  let text = `${head.join('\n')}\n`
  for (const [index, change] of input.changes.entries()) {
    const label = change.number === undefined ? change.commit.slice(0, 12) : `#${String(change.number)}`
    const block = `${[`- ${label} ${plain(change.subject)}`, ...flagLines(change.flags).map(plain)].join('\n')}\n`
    if (Buffer.byteLength(text + block) > limit) {
      text += `- and ${String(input.changes.length - index)} more; git log --first-parent ${input.previous.commit.slice(0, 12)}..${input.commit.slice(0, 12)} lists them all\n`
      break
    }
    text += block
  }
  return text
}

/**
 * The channel's latest nightly and the commit its signed manifest names.
 * @param channel - the channel folder.
 * @returns the version and commit; undefined for a channel without a nightly.
 * @throws Error when the channel holds a version that is not a nightly, or the latest nightly's manifest does not read.
 */
export function latestNightly(channel: string): { readonly version: string, readonly commit: string } | undefined {
  const versions = knownVersions(channel)
  if (versions.length === 0) return undefined
  const version = `1.0.0-nightly.${String(nightlyNumber(nextNightly(versions))! - 1)}`
  const manifest = join(releaseDirectory(channel, version), `delorun-${version}.manifest.json`)
  return { version, commit: readEnvelope('manifest', readFileSync(manifest)).signed.source.commit }
}

/**
 * Read a hand-off folder's record.
 * @param handoff - the hand-off folder.
 * @returns the record.
 * @throws Error when `handoff.json` is missing, larger than 64 KiB, not strict JSON or not a hand-off.
 */
export function readHandoff(handoff: string): Handoff {
  const parsed = HandoffSchema.safeParse(parseStrictJson(readRegularFile(join(handoff, HANDOFF_FILE), HANDOFF_LIMIT), HANDOFF_LIMIT))
  if (!parsed.success) throw new Error(`${join(handoff, HANDOFF_FILE)} is not a nightly hand-off: ${z.prettifyError(parsed.error).replaceAll('\n', '; ')}`)
  const { kind, version, commit, previous, platforms } = parsed.data
  return { kind, version, commit, previous, platforms }
}

/**
 * The text of a hand-off record.
 * @param handoff - the record.
 * @returns the JSON text, with a trailing newline.
 */
export function handoffText(handoff: Handoff): string {
  return `${JSON.stringify({ schema: HANDOFF_SCHEMA, kind: handoff.kind, version: handoff.version, commit: handoff.commit, previous: handoff.previous, platforms: handoff.platforms }, undefined, 2)}\n`
}

/**
 * Read a regular file without following a link at its path.
 * @param path - the file.
 * @param limit - the most bytes it may hold.
 * @returns its bytes.
 * @throws Error when it is a link, not a regular file, or larger than the limit.
 */
function readRegularFile(path: string, limit: number): Buffer {
  const fd = openRegular(path)
  try {
    const size = fstatSync(fd).size
    if (size > limit) throw new Error(`${path} holds ${String(size)} bytes, more than ${String(limit)}`)
    return readFileSync(fd)
  } finally {
    closeSync(fd)
  }
}

/**
 * Open a regular file for reading without following a link at its path or blocking on a FIFO.
 * @param path - the file.
 * @returns the open descriptor.
 * @throws Error when it is a link or not a regular file.
 */
function openRegular(path: string): number {
  let fd: number
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') throw new Error(`${path} is a link; a hand-off holds regular files only`)
    throw error
  }
  if (!fstatSync(fd).isFile()) {
    closeSync(fd)
    throw new Error(`${path} is not a regular file; a hand-off holds regular files only`)
  }
  return fd
}

/**
 * Copy a closure directory, which holds regular files only, refusing a link or anything else in it and never following
 * one, so a hand-off written by another account cannot make the signer copy a file of its own.
 * @param source - the closure directory to copy.
 * @param target - the new directory; it must not exist.
 * @throws Error naming the first entry that is not a regular file.
 */
async function copyClosure(source: string, target: string): Promise<void> {
  if (!lstatSync(source).isDirectory()) throw new Error(`${source} is not a directory`)
  mkdirSync(target, { mode: 0o755 })
  for (const entry of readdirSync(source)) await copyRegularFile(join(source, entry), join(target, entry))
}

/**
 * Copy one regular file, refusing a link or any other kind of file at the source.
 * @param from - the source file.
 * @param to - the new file; it must not exist.
 */
async function copyRegularFile(from: string, to: string): Promise<void> {
  const fd = openRegular(from)
  await pipeline(createReadStream('', { fd }), createWriteStream(to, { flags: 'wx', mode: 0o644 }))
}


/** The changes, refusals and other facts a phase answers to. */
export interface JobDeps {
  /** The job's clone of the repository: the tools run from it and `git` runs in it. */
  readonly repository: string
  /** Runs `git` in the clone; nothing is logged. */
  readonly git: (args: readonly string[]) => Promise<RunResult>
  /** Runs a command in the clone, its output appended to the log file. */
  readonly run: (executable: string, args: readonly string[], logFile: string) => Promise<RunResult>
  /** The account the command runs under, for the isolation check. */
  readonly view: () => AccountView
  /** The check runs GitHub reports for a commit of a repository. */
  readonly checkRuns: (repository: string, commit: string) => Promise<readonly CheckRun[]>
  /** The numbers of a repository's issues and pull requests that carry a label and were updated after a time. */
  readonly labelled: (repository: string, label: string, since: string) => Promise<ReadonlySet<number>>
  /** Clears stale closure build stages, as the cut does before it builds. */
  readonly clearStages: () => readonly string[]
  /** The root files a nightly is never signed under. */
  readonly refusedRoots: () => readonly RefusedRoot[]
  /** The key ids a nightly is never signed with. */
  readonly refusedKeys: () => readonly RefusedKey[]
  /** The bytes of `node_modules/.pnpm/lock.yaml` in the clone, pnpm's copy of the lockfile it installed from; undefined when it cannot be read. */
  readonly installedLockfile: () => Buffer | undefined
  /** Re-signs a channel's timestamp. */
  readonly resign: (request: ResignRequest) => Promise<{ readonly version: number, readonly expires: string }>
  readonly say: (line: string) => void
  /** Milliseconds since the epoch. */
  readonly now: () => number
}

/** Prints a refusal and its next step, and gives the exit code. */
type Refuse = (reason: string, next: string) => 1

/**
 * The refusal printer of a phase.
 * @param phase - the phase, which each line names.
 * @param say - prints one line.
 * @returns the printer.
 */
function refuser(phase: 'build' | 'publish', say: (line: string) => void): Refuse {
  return (reason, next) => {
    say(`nightly ${phase}: refused: ${reason}`)
    say(`nightly ${phase}: next: ${next}`)
    return 1
  }
}

/**
 * The message of a thrown value.
 * @param error - what was thrown.
 * @returns its message.
 */
function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Hold a phase's lock in its work directory: a file that records this process, created whole. A lock whose process has
 * ended is removed and taken again once.
 * @param path - the lock file.
 * @returns the function that gives the lock up.
 * @throws Error when another process that runs holds the lock, or the lock is not a regular file.
 */
function holdLock(path: string): () => void {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      createRecord(path)
      return () => { rmSync(path, { force: true }) }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    const found = readRecord(path)
    if (found.state === 'irregular') throw new Error(`${path} is not a regular file; remove it by hand`)
    const holder = found.state === 'file' ? recordedProcess(found.text) : undefined
    if (holder !== undefined && processRuns(holder)) throw new Error(`${path} names process ${String(holder)}, which runs: another run of this phase holds the work directory`)
    rmSync(path, { force: true })
  }
  throw new Error(`${path} was taken again while a stale lock was removed; another run of this phase started`)
}

/**
 * Take a phase's lock, run the phase and give the lock up.
 * @param work - the work directory, made when missing.
 * @param name - the lock file's name.
 * @param refuse - prints a refusal.
 * @param body - the phase.
 * @returns the phase's exit code, or 1 when the lock is held.
 */
async function locked<T extends JobExit>(work: string, name: string, refuse: Refuse, body: () => Promise<T>): Promise<T | 1> {
  let release: () => void
  try {
    mkdirSync(work, { recursive: true, mode: 0o700 })
    release = holdLock(join(work, name))
  } catch (error) {
    return refuse(message(error), 'wait for the other run, or remove a lock no run holds')
  }
  try {
    return await body()
  } finally {
    release()
  }
}

/**
 * Print an isolation check's findings.
 * @param report - the check's report.
 * @param say - prints one line.
 * @returns whether the check passed.
 */
function isolated(report: Report, say: (line: string) => void): boolean {
  for (const finding of report.findings) say(`nightly: isolation: ${finding.text}`)
  return report.findings.length === 0
}

/** How many of the newest commits of `main` may report no check run at all before the build says Actions is off. */
const SILENT_COMMITS = 5

/**
 * The newest commit of `main` on which every required check passed.
 * @param request - the build's request.
 * @param deps - git and the check runs.
 * @returns the commit, or why there is none.
 */
async function pickCommit(request: BuildRequest, deps: JobDeps): Promise<{ readonly commit: string } | { readonly reason: string }> {
  const listed = await deps.git(['rev-list', '--first-parent', `--max-count=${String(COMMITS_SEARCHED)}`, MAIN])
  const candidates = listed.stdout.split('\n').filter(line => COMMIT.test(line))
  if (listed.status !== 0 || candidates.length === 0) return { reason: `${MAIN} lists no commit` }
  const checks = request.requiredChecks.join(', ')
  const actionsOff = (count: number): string => `GitHub reports no check run for the newest ${String(count)} commits of main, so none passed ${checks}; check runs need GitHub Actions on, which is the owner's to switch on`
  let reported = false
  let silent = 0
  for (const commit of candidates) {
    let runs: readonly CheckRun[]
    try {
      runs = await deps.checkRuns(request.repository, commit)
    } catch (error) {
      return { reason: `GitHub's check runs for ${commit} could not be read (${message(error)})` }
    }
    if (runs.length > 0) reported = true
    else if (!reported && ++silent === SILENT_COMMITS) return { reason: actionsOff(silent) }
    if (unpassedChecks(runs, request.requiredChecks).length === 0) return { commit }
  }
  return { reason: reported ? `none of the newest ${String(candidates.length)} commits of main passed ${checks}` : actionsOff(candidates.length) }
}

/**
 * The changes on `main` between two commits, first parent only, oldest first, with their flags.
 * @param from - the previous nightly's commit.
 * @param to - the new nightly's commit.
 * @param request - the build's request, for the repository whose labels are read.
 * @param deps - git and the labels.
 * @returns the changes.
 * @throws Error when the security-core list at `to` does not read, or git or GitHub fails.
 */
async function changesBetween(from: string, to: string, request: BuildRequest, deps: JobDeps): Promise<MergedChange[]> {
  const show = async (args: readonly string[]): Promise<string> => {
    const answer = await deps.git(args)
    if (answer.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${answer.stdout.trim()}`)
    return answer.stdout
  }
  const parsed = parseList(await show(['show', `${to}:${SECURITY_CORE_LIST}`]))
  if (parsed.list === undefined || parsed.errors.length > 0) {
    throw new Error(`${SECURITY_CORE_LIST} at ${to} does not read as the security-core list (${parsed.errors.join('; ')}), so no change could be flagged`)
  }
  const list = parsed.list
  const merged = (await show(['log', '--first-parent', '--reverse', '--format=%H%x09%s', `${from}..${to}`])).split('\n').filter(line => line !== '').map((line) => {
    const [commit, ...subject] = line.split('\t')
    return { commit: commit!, subject: subject.join('\t'), number: pullRequestNumber(subject.join('\t')) }
  })
  // A pull request merged after the previous nightly was updated after its commit, so one listing finds every label.
  const labelled = merged.some(change => change.number !== undefined)
    ? await deps.labelled(request.repository, SECURITY_LABEL, (await show(['show', '--no-patch', '--format=%cI', from])).trim())
    : new Set<number>()
  const changes: MergedChange[] = []
  for (const change of merged) {
    const files = (await show(['diff', '--name-only', `${change.commit}^1`, change.commit])).split('\n').filter(file => file !== '')
    const securityCore = [...new Set(files.flatMap(file => holdersOf(list, file).securityCore))].sort()
    let newDependencies: string[] = []
    if (files.includes('pnpm-lock.yaml')) {
      const before = lockfilePackages(await show(['show', `${change.commit}^1:pnpm-lock.yaml`]))
      newDependencies = [...lockfilePackages(await show(['show', `${change.commit}:pnpm-lock.yaml`]))].filter(name => !before.has(name)).sort()
    }
    changes.push({ ...change, flags: { securityCore, newDependencies, securityLabel: change.number !== undefined && labelled.has(change.number) } })
  }
  return changes
}

/**
 * The build phase.
 * @param request - the request.
 * @param deps - what it runs through.
 * @returns 0 when the hand-off is written or the plan printed, 1 when it refused or failed.
 */
export async function buildPhase(request: BuildRequest, deps: JobDeps): Promise<0 | 1> {
  const refuse = refuser('build', deps.say)
  if (!isolated(checkRunner(request.signerDirectories, deps.view()), deps.say)) {
    return refuse('this account reaches the signer\'s files or can become another account, so a build here could reach the nightly key', 'fix each finding above, then run again')
  }
  // A dry run writes nothing, not even the lock.
  return request.dryRun ? buildLocked(request, deps, refuse) : locked(request.work, 'nightly-build.lock', refuse, () => buildLocked(request, deps, refuse))
}

/**
 * The build phase, its lock held.
 * @param request - the request.
 * @param deps - what it runs through.
 * @param refuse - prints a refusal.
 * @returns the exit code.
 */
async function buildLocked(request: BuildRequest, deps: JobDeps, refuse: Refuse): Promise<0 | 1> {
  const { say } = deps
  const fetched = await deps.git(['fetch', '--quiet', 'origin', `+refs/heads/main:refs/remotes/${MAIN}`])
  if (fetched.status !== 0) return refuse(`git fetch origin main failed: ${fetched.stdout.trim()}`, 'check the clone\'s origin and the network, then run again')
  const picked = await pickCommit(request, deps)
  if ('reason' in picked) return refuse(picked.reason, 'wait for main to pass its required checks, then run again')
  const { commit } = picked
  let latest: { readonly version: string, readonly commit: string } | undefined
  let version: string
  try {
    latest = latestNightly(request.channel)
    version = nextNightly(knownVersions(request.channel))
  } catch (error) {
    return refuse(`the channel's latest nightly does not read (${message(error)})`, 'check --channel')
  }
  if (latest !== undefined) {
    if (latest.commit === commit || (await deps.git(['merge-base', '--is-ancestor', commit, latest.commit])).status === 0) {
      if (request.dryRun) {
        say(`nightly build: nothing new: ${commit} is the newest commit that passed its checks, and ${latest.version} was built at ${latest.commit}; a run would hand off nothing new, and the publish phase would only re-sign the timestamp, once it is due`)
        return 0
      }
      return writeNothingNew(request, latest, deps, refuse)
    }
    if ((await deps.git(['merge-base', '--is-ancestor', latest.commit, commit])).status !== 0) {
      return refuse(`the channel's latest nightly, ${latest.version}, was built at ${latest.commit}, which is not an ancestor of ${commit} on main`, 'check that --channel is the nightly channel and the clone is of the repository the nightlies are built from')
    }
  }
  let notes: string
  try {
    notes = renderNotes({ version, commit, previous: latest, changes: latest === undefined ? [] : await changesBetween(latest.commit, commit, request, deps) })
  } catch (error) {
    return refuse(message(error), 'fix the cause, then run again')
  }
  if (!isValidNotes(Buffer.from(notes))) return refuse('the notes are not valid release notes', 'report this; the notes are cut to fit and plain')
  say(`nightly build: ${version} at ${commit}${latest === undefined ? ', the first nightly' : `, after ${latest.version} at ${latest.commit}`}`)
  if (request.dryRun) {
    say('nightly build: the notes:')
    for (const line of notes.trimEnd().split('\n')) say(`  ${line}`)
    say(`nightly build: a run would check out ${commit}, build and stamp the closure, run the installed smoke on it with throwaway keys and a stand-in log, and write the hand-off to ${request.handoff}; a dry run builds, signs and logs nothing`)
    return 0
  }
  const partial = `${request.handoff}.partial`
  try {
    mkdirSync(dirname(request.handoff), { recursive: true })
    // The closure is built in the work directory and renamed into the hand-off, which a rename cannot do across file systems.
    if (statSync(request.work).dev !== statSync(dirname(request.handoff)).dev) return refuse(`--work ${request.work} and --handoff ${request.handoff} are on different file systems`, 'put them on one file system')
  } catch (error) {
    return refuse(message(error), 'check --work and --handoff')
  }
  const logFile = join(request.work, `nightly-build-${version}.log`)
  say(`nightly build: log in ${logFile}`)
  const dirty = await deps.git(['status', '--porcelain', '--untracked-files=no'])
  if (dirty.status !== 0 || dirty.stdout.trim() !== '') return refuse(`the clone's tracked files are modified:\n${dirty.stdout.trim()}`, 'keep the job\'s clone for the job alone, revert the changes, then run again')
  const checkout = await deps.git(['checkout', '--quiet', '--detach', commit])
  if (checkout.status !== 0) return refuse(`git checkout ${commit} failed: ${checkout.stdout.trim()}`, 'check the clone')
  // The tooling runs from the clone, so its dependencies must be the commit's; this account holds no key, so the install's scripts may run.
  const wanted = await deps.git(['show', `${commit}:pnpm-lock.yaml`])
  if (wanted.status !== 0) return refuse(`git show ${commit}:pnpm-lock.yaml failed`, 'check the clone')
  if (!sameLockfile(deps.installedLockfile(), wanted.stdout)) {
    say(`nightly build: the clone's dependencies were not installed from ${commit}'s lockfile; running pnpm install --frozen-lockfile`)
    const installed = await deps.run('pnpm', ['install', '--frozen-lockfile'], logFile)
    if (installed.status !== 0) return refuse(`pnpm install --frozen-lockfile failed at ${commit}`, `read ${logFile}`)
    if (!sameLockfile(deps.installedLockfile(), wanted.stdout)) return refuse(`after pnpm install, ${INSTALLED_LOCKFILE} is still not ${commit}'s lockfile`, `read ${logFile}`)
  }
  try {
    const removed = deps.clearStages()
    if (removed.length > 0) say(`nightly build: removed ${String(removed.length)} stale closure build stages`)
  } catch (error) {
    return refuse(message(error), 'wait for that build or stop it yourself, then run again')
  }
  const tsx = join(deps.repository, 'node_modules/.bin/tsx')
  const unbuilt = await buildNightlyClosure({ version, commit, work: request.work, platforms: request.platforms }, (executable, args) => deps.run(executable, args, logFile), tsx, logFile)
  if (unbuilt !== undefined) return refuse(unbuilt.reason, unbuilt.next)
  const into = { work: partial, version }
  const smokeLog = join(request.work, `installed-smoke-${version}.log`)
  try {
    rmSync(partial, { recursive: true, force: true })
    mkdirSync(partial, { mode: 0o755 })
    renameSync(builtClosureDirectory({ work: request.work, version }), builtClosureDirectory(into))
    renameSync(closureStampPath({ work: request.work, version }), closureStampPath(into))
    rmSync(join(request.work, 'smoke'), { recursive: true, force: true })
  } catch (error) {
    return refuse(`the closure could not be moved into ${partial} (${message(error)})`, 'check --work and --handoff')
  }
  const previous = previousClosure(request.handoff, latest)
  say(`nightly build: installed smoke of ${version}${previous === undefined ? '' : `, updating from ${previous.version}`}`)
  const smoked = await deps.run(tsx, [
    'delorun/apps/release/scripts/local-smoke.ts', '--closure', builtClosureDirectory(into), '--version', version,
    ...previous === undefined ? [] : ['--previous-closure', previous.directory, '--previous-version', previous.version],
    '--work', join(request.work, 'smoke'), '--log', smokeLog,
  ], logFile)
  if (smoked.status !== 0) {
    rmSync(partial, { recursive: true, force: true })
    return refuse(`the installed smoke of ${version} failed, so nothing is handed off`, `read ${smokeLog} and ${logFile}`)
  }
  try {
    writeFileSync(join(partial, NOTES_FILE), notes, { mode: 0o644 })
    writeFileSync(join(partial, HANDOFF_FILE), handoffText({ kind: 'release', version, commit, previous: latest ?? null, platforms: request.platforms }), { mode: 0o644 })
    replaceFolder(partial, request.handoff)
  } catch (error) {
    return refuse(`the hand-off could not be written (${message(error)})`, 'check --handoff, then run again')
  }
  say(`nightly build: handed off ${version} at ${commit} in ${request.handoff}; the publish phase signs it`)
  return 0
}

/**
 * The latest nightly's closure from the last hand-off, which the smoke updates from.
 * @param handoff - the hand-off folder.
 * @param latest - the channel's latest nightly.
 * @returns its closure directory and version, or undefined when the last hand-off does not hold that nightly's closure.
 */
function previousClosure(handoff: string, latest: { readonly version: string } | undefined): { readonly directory: string, readonly version: string } | undefined {
  if (latest === undefined) return undefined
  try {
    const last = readHandoff(handoff)
    const directory = builtClosureDirectory({ work: handoff, version: last.version })
    return last.version === latest.version && existsSync(directory) ? { directory, version: last.version } : undefined
  } catch {
    // No readable hand-off: the smoke runs without the update step.
    return undefined
  }
}

/**
 * Replace a folder with a finished one: the old folder is renamed aside, the new one renamed into place, the old one removed.
 * @param finished - the finished folder.
 * @param target - the folder it replaces.
 */
function replaceFolder(finished: string, target: string): void {
  const aside = `${target}.old`
  rmSync(aside, { recursive: true, force: true })
  if (existsSync(target)) renameSync(target, aside)
  renameSync(finished, target)
  rmSync(aside, { recursive: true, force: true })
}

/**
 * Write the hand-off that says nothing is new. The last hand-off's closure of the latest nightly is carried along, so the
 * next build's smoke can still update from it.
 * @param request - the build's request.
 * @param latest - the channel's latest nightly.
 * @param deps - what it runs through.
 * @param refuse - prints a refusal.
 * @returns the exit code.
 */
function writeNothingNew(request: BuildRequest, latest: { readonly version: string, readonly commit: string }, deps: JobDeps, refuse: Refuse): 0 | 1 {
  const partial = `${request.handoff}.partial`
  try {
    rmSync(partial, { recursive: true, force: true })
    mkdirSync(partial, { recursive: true, mode: 0o755 })
    const previous = previousClosure(request.handoff, latest)
    if (previous !== undefined) {
      const [stamp, into] = [closureStampPath({ work: request.handoff, version: previous.version }), { work: partial, version: previous.version }]
      renameSync(previous.directory, builtClosureDirectory(into))
      if (existsSync(stamp)) renameSync(stamp, closureStampPath(into))
    }
    writeFileSync(join(partial, HANDOFF_FILE), handoffText({ kind: 'nothing-new', version: latest.version, commit: latest.commit, previous: latest, platforms: request.platforms }), { mode: 0o644 })
    replaceFolder(partial, request.handoff)
  } catch (error) {
    return refuse(`the hand-off could not be written (${message(error)})`, 'check --handoff, then run again')
  }
  deps.say(`nightly build: nothing new since ${latest.version} at ${latest.commit}; the hand-off asks the publish phase only to re-sign the timestamp, once it is due`)
  return 0
}

/**
 * The publish phase.
 * @param request - the request.
 * @param deps - what it runs through.
 * @returns 0 when the nightly is published or the timestamp re-signed or not yet due, 1 when it refused or failed, and
 *   {@link EXIT_INSTALL} when the signer's clone needs an install first.
 */
export async function publishPhase(request: PublishRequest, deps: JobDeps): Promise<JobExit> {
  const refuse = refuser('publish', deps.say)
  if (!isolated(checkSigner(request.signerDirectories, deps.view()), deps.say)) {
    return refuse('the signer\'s directories are not this account\'s own, as the signer check needs them', 'fix each finding above, then run again')
  }
  return locked(request.work, 'nightly-publish.lock', refuse, () => publishLocked(request, deps, refuse))
}

/**
 * The publish phase, its lock held.
 * @param request - the request.
 * @param deps - what it runs through.
 * @param refuse - prints a refusal.
 * @returns the exit code.
 */
async function publishLocked(request: PublishRequest, deps: JobDeps, refuse: Refuse): Promise<JobExit> {
  const { say } = deps
  let handoff: Handoff
  let latest: { readonly version: string, readonly commit: string } | undefined
  let next: string
  try {
    handoff = readHandoff(request.handoff)
    latest = latestNightly(request.channel)
    next = nextNightly(knownVersions(request.channel))
  } catch (error) {
    return refuse(message(error), 'run the build phase, and check --handoff and --channel')
  }
  if (handoff.kind === 'nothing-new' || latest?.commit === handoff.commit) {
    if (latest?.commit !== handoff.commit) {
      return refuse(`the hand-off says nothing is new after ${handoff.version} at ${handoff.commit}, but the channel's latest nightly is ${latest === undefined ? 'none' : `${latest.version} at ${latest.commit}`}`, 'run the build phase again')
    }
    return resignOnly(request, latest, deps, refuse)
  }
  const after = handoff.previous ?? undefined
  if (after?.version !== latest?.version || after?.commit !== latest?.commit) {
    return refuse(`the hand-off was built after ${after === undefined ? 'no nightly' : `${after.version} at ${after.commit}`}, but the channel's latest nightly is ${latest === undefined ? 'none' : `${latest.version} at ${latest.commit}`}`, 'run the build phase again')
  }
  if (handoff.version !== next) return refuse(`the hand-off is ${handoff.version}, but the channel's next nightly is ${next}`, 'run the build phase again')
  // The build account wrote the hand-off, so the signer checks and signs its own copy, which that account cannot change.
  const copy = { work: request.work, version: handoff.version }
  const [closure, stamp, notes] = [builtClosureDirectory(copy), closureStampPath(copy), join(request.work, `notes-${handoff.version}.txt`)]
  try {
    for (const path of [closure, stamp, notes]) rmSync(path, { recursive: true, force: true })
    await copyClosure(builtClosureDirectory({ work: request.handoff, version: handoff.version }), closure)
    await copyRegularFile(closureStampPath({ work: request.handoff, version: handoff.version }), stamp)
    await copyRegularFile(join(request.handoff, NOTES_FILE), notes)
  } catch (error) {
    return refuse(`the hand-off cannot be copied (${message(error)})`, 'run the build phase again')
  }
  const notBuilt = await closuresFromRefusal({ closuresFrom: closure, work: request.work, version: handoff.version }, handoff.commit)
  if (notBuilt !== undefined) return refuse(notBuilt, 'run the build phase again')
  if (!isValidNotes(readFileSync(notes))) return refuse(`${join(request.handoff, NOTES_FILE)} is not valid release notes`, 'run the build phase again')
  const fetched = await deps.git(['fetch', '--quiet', 'origin', `+refs/heads/main:refs/remotes/${MAIN}`])
  if (fetched.status !== 0) return refuse(`git fetch origin main failed: ${fetched.stdout.trim()}`, 'check the clone\'s origin and the network, then run again')
  if ((await deps.git(['merge-base', '--is-ancestor', handoff.commit, MAIN])).status !== 0) return refuse(`${handoff.commit} is not on main`, 'run the build phase again')
  if (latest !== undefined && (await deps.git(['merge-base', '--is-ancestor', latest.commit, handoff.commit])).status !== 0) {
    return refuse(`the channel's latest nightly, ${latest.version}, was built at ${latest.commit}, which is not an ancestor of ${handoff.commit}`, 'run the build phase again')
  }
  // Publish never installs: an install runs third-party scripts, which never run beside the key.
  const wanted = await deps.git(['show', `${handoff.commit}:pnpm-lock.yaml`])
  if (wanted.status !== 0) return refuse(`git show ${handoff.commit}:pnpm-lock.yaml failed`, 'check the clone')
  const installed = deps.installedLockfile()
  if (!sameLockfile(installed, wanted.stdout)) return needsInstall(request, handoff.commit, latest, installed === undefined, deps)
  const dirty = await deps.git(['status', '--porcelain', '--untracked-files=no'])
  if (dirty.status !== 0 || dirty.stdout.trim() !== '') return refuse(`the clone's tracked files are modified:\n${dirty.stdout.trim()}`, 'keep the job\'s clone for the job alone, revert the changes, then run again')
  const checkout = await deps.git(['checkout', '--quiet', '--detach', handoff.commit])
  if (checkout.status !== 0) return refuse(`git checkout ${handoff.commit} failed: ${checkout.stdout.trim()}`, 'check the clone')
  const cutArgs = [
    '--version', handoff.version, '--channel', request.channel, '--state', request.state, '--keys', request.keys,
    ...request.roots.flatMap(root => ['--root', root]), '--commit', handoff.commit, '--notes', notes, '--work', request.work,
    '--closures-from', closure, ...handoff.platforms.flatMap(platform => ['--platform', platform]),
    '--log-submit', request.log.submit, '--log-checkpoint', request.log.checkpoint, '--log-tiles', request.log.tiles,
    ...request.logPollSeconds === undefined ? [] : ['--log-poll-seconds', request.logPollSeconds], ...request.first ? ['--first'] : [],
  ]
  try {
    const refused = startRefusal(parseNightlyArgs(cutArgs), deps)
    if (refused !== undefined) return refuse(refused.reason, refused.next)
  } catch (error) {
    return refuse(message(error), 'check the command line')
  }
  const logFile = join(request.work, `nightly-publish-${handoff.version}.log`)
  say(`nightly publish: signing ${handoff.version} at ${handoff.commit}; log in ${logFile}`)
  const cut = await deps.run(join(deps.repository, 'node_modules/.bin/tsx'), ['delorun/apps/release/scripts/cut-nightly.ts', ...cutArgs], logFile)
  for (const line of cut.stdout.trim().split('\n').filter(entry => entry !== '')) say(`  ${line}`)
  if (cut.status !== 0) return refuse(`cut-nightly.ts stopped (exit ${String(cut.status)})`, `read its lines above and ${logFile}`)
  rmSync(closure, { recursive: true, force: true })
  say(`nightly publish: published ${handoff.version}`)
  return 0
}

/**
 * Whether a clone's dependencies were installed from a lockfile.
 * @param installed - pnpm's copy of the lockfile the clone installed from, or undefined.
 * @param wanted - the lockfile's text.
 * @returns whether the two are byte for byte the same.
 */
function sameLockfile(installed: Buffer | undefined, wanted: string): boolean {
  return installed !== undefined && installed.equals(Buffer.from(wanted))
}

/**
 * A number of seconds as hours, for a line.
 * @param seconds - the seconds.
 * @returns the hours, to one decimal.
 */
function hours(seconds: number): string {
  return `${(seconds / 3600).toFixed(1)} h`
}

/**
 * Re-sign the channel's timestamp with the key directory's timestamp key, once it is {@link RESIGN_DUE_SECONDS} old.
 * @param request - the publish phase's request.
 * @param deps - what it runs through.
 * @param refuse - prints a refusal.
 * @returns the new timestamp's version and expiry, or the age of a timestamp not yet due; 1 when it was refused.
 */
async function resignIfDue(request: PublishRequest, deps: JobDeps, refuse: Refuse): Promise<{ readonly version: number, readonly expires: string } | { readonly age: number } | 1> {
  const path = join(request.keys, 'timestamp.pem')
  try {
    const now = Math.floor(deps.now() / 1000)
    const served = readEnvelope('timestamp', readFileSync(join(request.channel, 'timestamp.json'))).signed
    const age = now - Math.floor(Date.parse(served.issued) / 1000)
    if (age < RESIGN_DUE_SECONDS) return { age }
    const key = createPrivateKey(readRegularFile(path, 64 * 1024))
    const { keyid } = publicKeyEntry(key)
    const refused = deps.refusedKeys().find(entry => entry.keyid === keyid)
    if (refused !== undefined) return refuse(`${path} is ${refused.what} (key id ${keyid}); a nightly is signed with the nightly's own keys only`, 'pass the nightly\'s own --keys')
    return await deps.resign({ channel: request.channel, state: request.state, key, now })
  } catch (error) {
    return refuse(`the timestamp could not be re-signed (${message(error)})`, 'check --channel, --state and --keys')
  }
}

/**
 * The line that says what re-signing did.
 * @param result - what {@link resignIfDue} returned.
 * @returns the line's end.
 */
function resignedText(result: { readonly version: number, readonly expires: string } | { readonly age: number }): string {
  return 'age' in result
    ? `the timestamp is ${hours(result.age)} old, not yet due for re-signing (at ${hours(RESIGN_DUE_SECONDS)})`
    : `re-signed the timestamp (version ${String(result.version)}, expires ${result.expires})`
}

/**
 * Nothing is new: re-sign the channel's timestamp when it is due.
 * @param request - the publish phase's request.
 * @param latest - the channel's latest nightly.
 * @param deps - what it runs through.
 * @param refuse - prints a refusal.
 * @returns the exit code.
 */
async function resignOnly(request: PublishRequest, latest: { readonly version: string }, deps: JobDeps, refuse: Refuse): Promise<JobExit> {
  const result = await resignIfDue(request, deps, refuse)
  if (result === 1) return 1
  deps.say(`nightly publish: nothing new since ${latest.version}; ${resignedText(result)}`)
  return 0
}

/**
 * The signer's clone was not installed from the commit's lockfile: sign nothing new, re-sign the timestamp when it is
 * due, and name the owner's step.
 * @param request - the publish phase's request.
 * @param commit - the hand-off's commit.
 * @param latest - the channel's latest nightly; undefined before the first, when there is no timestamp to re-sign.
 * @param missing - whether the clone has no installed lockfile at all.
 * @param deps - what it runs through.
 * @returns {@link EXIT_INSTALL}, or 1 when the re-signing was refused.
 */
async function needsInstall(request: PublishRequest, commit: string, latest: { readonly version: string } | undefined, missing: boolean, deps: JobDeps): Promise<JobExit> {
  const { say } = deps
  say(`nightly publish: refused: ${missing ? `the signer's clone has no ${INSTALLED_LOCKFILE}` : `the signer's clone was installed from another lockfile than ${commit}'s`}, and publish never installs beside the key, so it signs nothing new`)
  if (latest === undefined) say('nightly publish: the channel holds no nightly yet, so there is no timestamp to re-sign')
  else {
    const result = await resignIfDue(request, deps, refuser('publish', say))
    if (result === 1) return 1
    say(`nightly publish: ${resignedText(result)}`)
  }
  say(`nightly publish: owner: in the signer's clone, run git checkout --detach ${commit} && pnpm install --frozen-lockfile (with its scripts), then run publish again`)
  return EXIT_INSTALL
}

const CheckRunsAnswer = z.object({ check_runs: z.array(z.object({ id: z.number(), name: z.string(), status: z.string(), conclusion: z.string().nullable() })) })
const IssuesAnswer = z.array(z.object({ number: z.number() }))

/** How many issues GitHub's API lists in one page at most. */
const PAGE = 100

/**
 * Read a GitHub REST API path, unauthenticated: the repository is public and the job holds no GitHub token.
 * @param path - the path after `https://api.github.com/`.
 * @returns the parsed JSON answer.
 * @throws Error when GitHub answers with a status other than 200 or does not answer within 30 seconds.
 */
async function github(path: string): Promise<unknown> {
  const response = await fetch(`https://api.github.com/${path}`, {
    headers: { 'accept': 'application/vnd.github+json', 'user-agent': 'delorun-nightly', 'x-github-api-version': '2022-11-28' },
    signal: AbortSignal.timeout(30_000),
  })
  if (response.status !== 200) throw new Error(`GitHub answered ${String(response.status)} for ${path}`)
  return response.json()
}

/**
 * The dependencies of a real run.
 * @param repository - the job's clone.
 * @returns them.
 */
export function systemDeps(repository: string): JobDeps {
  return {
    repository,
    git: args => new Promise((done) => {
      execFile('git', [...args], { cwd: repository, encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, timeout: 600_000 }, (error, stdout, stderr) => {
        done({ status: error === null ? 0 : typeof error.code === 'number' ? error.code : 1, stdout: error === null ? stdout : `${stdout}${stderr}` })
      })
    }),
    run: (executable, args, logFile) => runLogged(executable, args, logFile, repository),
    view: systemView,
    checkRuns: async (name, commit) => CheckRunsAnswer.parse(await github(`repos/${name}/commits/${commit}/check-runs?per_page=${String(PAGE)}`)).check_runs,
    labelled: async (name, label, since) => {
      const numbers = new Set<number>()
      for (let page = 1; page <= 10; page++) {
        const issues = IssuesAnswer.parse(await github(`repos/${name}/issues?labels=${encodeURIComponent(label)}&state=all&since=${encodeURIComponent(since)}&per_page=${String(PAGE)}&page=${String(page)}`))
        for (const issue of issues) numbers.add(issue.number)
        if (issues.length < PAGE) return numbers
      }
      throw new Error(`more than ${String(10 * PAGE)} issues labelled ${label} were updated since ${since}`)
    },
    clearStages: () => clearStaleStages(readRecipe().closure.buildRoot),
    refusedRoots: () => nightlyRefusedRoots(repository),
    refusedKeys: nightlyRefusedKeys,
    installedLockfile: () => {
      try {
        return readRegularFile(join(repository, INSTALLED_LOCKFILE), 256 * 1024 * 1024)
      } catch {
        // No readable copy: the clone counts as not installed from any lockfile.
        return undefined
      }
    },
    resign: resignChannel,
    say: line => console.log(line),
    now: () => Date.now(),
  }
}

/**
 * Run the command.
 * @param argv - the arguments after the script.
 * @param deps - what it runs through, the real ones by default.
 * @returns the exit code: 0 done, 1 refused or failed, 2 a wrong command line, {@link EXIT_INSTALL} the signer's clone needs an install.
 */
export async function main(argv: readonly string[], deps: () => JobDeps = () => systemDeps(repositoryRoot(process.cwd()))): Promise<number> {
  let request: NightlyJobRequest
  try {
    request = parseNightlyJobArgs(argv)
  } catch (error) {
    console.error(`nightly: ${message(error)}`)
    return 2
  }
  return request.phase === 'build' ? buildPhase(request, deps()) : publishPhase(request, deps())
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2))
}
