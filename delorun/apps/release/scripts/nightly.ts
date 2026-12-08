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
 * success, as GitHub's public API reports the commit's check runs (`<name>@<app id>` counts only the runs that GitHub App
 * reported); when the newest commits report no check run at all, it refuses and says so. When the channel's latest nightly was built at
 * that commit or after it, the hand-off says nothing is new; when that nightly's commit is not an ancestor of it, the
 * build refuses. Otherwise it writes the release notes ({@link renderNotes}), checks the commit out (the clone's
 * tracked files must be unmodified), runs `pnpm install --frozen-lockfile` when the clone was not installed from the
 * commit's lockfile (this account holds no key, so the install's scripts may run), builds and stamps the closure as the cut does (`buildNightlyClosure`), and runs
 * `local-smoke.ts` on it: throwaway keys, a stand-in log on loopback and a scratch channel, with the latest nightly's
 * closure from the last hand-off when it holds that one. Then it runs shake's nightly set on the closure's linux-x64 build
 * (`delorun/apps/shake`), when the closure carries one, and a failing scenario stops the hand-off as a failing smoke does,
 * named with its step. Only then does it replace the hand-off folder whole:
 * `handoff.json`, `notes.txt`, `closure-<version>/` and its stamp. It takes no log setting, contacts no release log and
 * writes nothing to the channel. `--dry-run` stops before the checkout and prints the version, the commit and the
 * notes, or that nothing is new; it writes nothing, not even the lock.
 *
 * **publish** runs as the signer. It refuses unless the signer check (`runner-isolation.ts --expect-signer`) passes over
 * the `--signer-dir` directories, and unless `--work` is this account's own directory, which no other account can write
 * or enter, under directories no other account can write ({@link workRefusal}). It opens the hand-off folder once and
 * reads every file of it through that descriptor ({@link openHandoff}, {@link copyHandoff}), so a build account that
 * swaps a directory for a link changes nothing publish reads. When the hand-off says nothing is new, or the channel's
 * latest nightly is already the hand-off's commit, it signs nothing new. Otherwise it refuses a hand-off whose version is
 * not the channel's next nightly or whose previous nightly is not the channel's latest; copies the closure, its stamp
 * and the notes into `--work`, regular files only, within their size limits, 0600 in a closure directory made 0700; and
 * refuses the copies unless the stamp names this version and the commit and lists exactly the copied files. It fetches
 * `origin` and refuses a commit that is not on `main` or does not descend from the latest nightly. Publish never
 * installs, because an install runs third-party scripts: when its clone was not installed from the commit's lockfile
 * (pnpm's exact copy in `node_modules/.pnpm/lock.yaml`), it names the owner's step and exits {@link EXIT_INSTALL}.
 * Otherwise it checks the commit out, runs the cut's start refusal, and runs `cut-nightly.ts` on the copied closure
 * with the log flags exactly as given, which signs, logs, publishes and verifies. The log flags have no default, so the
 * cut's own default never applies through this command. Publishing signs the closure the build account built: the
 * stamp check catches a hand-off of another commit or version, not a build account that lies.
 *
 * While the cut's record of a nightly whose verify step has not passed exists beside `--state` (`<state>.unverified.json`,
 * written by `cut-nightly.ts` before it signs and removed once the verify step passes), publish refuses before it opens
 * the hand-off, naming that nightly and `cut-nightly.ts --reverify`, and never reports nothing new. Like every refusal,
 * it still re-signs a due timestamp, so the channel does not expire while the owner looks.
 *
 * Whenever publish signs nothing new, because nothing is new or because it refused after the signer check and the lock,
 * it re-signs the channel's timestamp (`resignChannel`, with `--keys`'s `timestamp.pem`) once the timestamp is
 * {@link RESIGN_DUE_SECONDS} old, in one place ({@link keepTimestamp}), so no refusal lets the channel expire.
 *
 * Each phase holds a lock file in its own work directory, and removes a lock whose process has ended. The two phases
 * run as two accounts with no directory both may write, so they hold two locks, and two are safe: the build replaces
 * the hand-off folder by renaming a finished one into place, and publish reads one folder through one descriptor, so a
 * publish beside a build copies one whole hand-off, or finds none or a half-removed one and refuses, re-signing when due.
 * Exit codes: 0 done (the hand-off written, the nightly published, the timestamp re-signed or not yet due, or the plan
 * printed), 1 refused or failed, 2 a wrong command line, {@link EXIT_INSTALL} the signer's clone needs an install.
 *
 * @module nightly
 */
import { execFile } from 'node:child_process'
import { createPrivateKey } from 'node:crypto'
import { chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { isValidNotes, RELEASE_FILE_SIZE_LIMITS, RUNTIME_PLATFORMS, TIMESTAMP_RESIGN_INTERVAL_SECONDS, type RuntimePlatform } from '@delorun/contract-release-manifest'
import { MAX_ARCHIVE_BYTES } from '@delorun/release-formats/archive/entry'
import { publicKeyEntry } from '@delorun/release-formats/sign/envelope'
import { parseStrictJson } from '@delorun/release-formats/sign/json'
import { readEnvelope } from '@delorun/release-formats/sign/schemas'
import { repositoryRoot } from '@delorun/tools/src/git.ts'
import { holdersOf, parseList, SECURITY_CORE_LIST } from '@delorun/tools/src/security-core.ts'
import { z } from 'zod'
import { readRecipe } from '../src/closure/config.ts'
import { createRecord, processRuns, readRecord, recordedProcess } from '../src/closure/build-root.ts'
import { releaseDirectory } from '../src/local/release.ts'
import { buildNightlyClosure, builtClosureDirectory, closuresFromRefusal, closureStampPath, knownVersions, nextNightly, nightlyNumber, nightlyRefusedKeys, nightlyRefusedRoots, parseNightlyArgs, readUnverified, startRefusal, unreadableRecordRefusal, unverifiedRefusal, type RefusedKey, type RefusedRoot } from './cut-nightly.ts'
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

/** Where Linux lists a process's open descriptors: a path through `<this>/<fd>/` resolves inside that open directory. */
const OPEN_DESCRIPTORS = '/proc/self/fd'

/** The most files a hand-off's closure directory may hold: each platform's archive and file list, and the packs. */
export const CLOSURE_ENTRIES_LIMIT = 256

/** The most bytes the files of a hand-off's closure may hold together; each file holds at most the largest archive a release publishes. */
export const CLOSURE_TOTAL_LIMIT = 8 * MAX_ARCHIVE_BYTES

/** The largest closure stamp publish copies, in bytes. */
const STAMP_LIMIT = 1024 * 1024

/** The bytes publish copies at a time. */
const COPY_CHUNK = 1024 * 1024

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
  readonly requiredChecks: readonly RequiredCheck[]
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
      requiredChecks: some(values, 'required-check').map(parseRequiredCheck),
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
  /** The id of the GitHub App that reported it, when GitHub names one. */
  readonly app?: number
}

/** A check that must have passed on the commit. */
export interface RequiredCheck {
  /** The check run's name. */
  readonly name: string
  /** The id of the GitHub App whose run counts; a run of any app with the name counts when undefined. */
  readonly app: number | undefined
}

/**
 * Parse a `--required-check`: `<name>`, or `<name>@<app id>` to count only the runs that GitHub App reported, so another
 * app with permission to write check runs cannot pass the check by posting a run of the same name.
 * @param text - the flag's value.
 * @returns the check.
 */
export function parseRequiredCheck(text: string): RequiredCheck {
  const match = /^(.+)@(\d+)$/u.exec(text)
  return match === null ? { name: text, app: undefined } : { name: match[1]!, app: Number(match[2]) }
}

/**
 * A required check as the command line names it.
 * @param check - the check.
 * @returns `<name>` or `<name>@<app id>`.
 */
function checkLabel(check: RequiredCheck): string {
  return check.app === undefined ? check.name : `${check.name}@${String(check.app)}`
}

/**
 * Whether every required check passed on a commit: the latest run of each check, by its name and its app when one is
 * named, completed with success.
 * @param runs - the commit's check runs.
 * @param required - the checks that must have passed.
 * @returns the checks that did not pass, as the command line names them; empty when all did.
 */
export function unpassedChecks(runs: readonly CheckRun[], required: readonly RequiredCheck[]): string[] {
  return required.filter((check) => {
    const latest = runs.filter(run => run.name === check.name && (check.app === undefined || run.app === check.app)).sort((a, b) => b.id - a.id)[0]
    return latest === undefined || latest.status !== 'completed' || latest.conclusion !== 'success'
  }).map(checkLabel)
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
 * Read a hand-off folder's record by its path, as the build reads its own last hand-off.
 * @param handoff - the hand-off folder.
 * @returns the record.
 * @throws Error when `handoff.json` is missing, larger than 64 KiB, not strict JSON or not a hand-off.
 */
export function readHandoff(handoff: string): Handoff {
  return handoffRecord(readRegularFile(join(handoff, HANDOFF_FILE), HANDOFF_LIMIT), join(handoff, HANDOFF_FILE))
}

/**
 * Parse a hand-off record.
 * @param bytes - the bytes of `handoff.json`.
 * @param shown - its path, for messages.
 * @returns the record.
 * @throws Error when it is not strict JSON or not a hand-off.
 */
function handoffRecord(bytes: Buffer, shown: string): Handoff {
  const parsed = HandoffSchema.safeParse(parseStrictJson(bytes, HANDOFF_LIMIT))
  if (!parsed.success) throw new Error(`${shown} is not a nightly hand-off: ${z.prettifyError(parsed.error).replaceAll('\n', '; ')}`)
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
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') throw new Error(`${path} is a link, not a regular file`)
    throw error
  }
  if (!fstatSync(fd).isFile()) {
    closeSync(fd)
    throw new Error(`${path} is not a regular file`)
  }
  return fd
}

/** A hand-off folder publish has opened: every file it reads from the folder is opened through this descriptor. */
export interface OpenedHandoff {
  /** The folder's descriptor. */
  readonly fd: number
  /** The folder's path, for messages. */
  readonly path: string
  /** Its `handoff.json`, read through the descriptor. */
  readonly record: Handoff
}

/** A regular file of a hand-off, open, and its size when it was opened. */
export interface OpenedFile {
  readonly fd: number
  readonly size: number
}

/** The signer's copies of a release hand-off, in its work directory. */
export interface HandoffCopies {
  /** The closure directory, made 0700. */
  readonly closure: string
  /** The closure's stamp. */
  readonly stamp: string
  /** The release notes. */
  readonly notes: string
}

/**
 * The path of an entry inside an open directory, which resolves in that directory whatever its path now names.
 * @param directory - the directory's descriptor.
 * @param name - the entry's name, which holds no `/`.
 * @returns the path.
 */
function inside(directory: number, name: string): string {
  return `${OPEN_DESCRIPTORS}/${String(directory)}/${name}`
}

/**
 * Open a directory of the hand-off without following a link at it, and check what was opened: the path still names
 * it, it is not the signer's own, and not every account may write it.
 * @param path - the directory: an absolute path, or an entry inside an open directory ({@link inside}).
 * @param shown - its path, for messages.
 * @param signer - the signer's account number, as the signer check knows it.
 * @returns the open descriptor.
 * @throws Error when it is missing, a link, not a directory, replaced while it was opened, the signer's own or
 *   writable by every account.
 */
function openHandoffDirectory(path: string, shown: string, signer: number): number {
  let fd: number
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') throw new Error(`${shown} does not exist`)
    if (code === 'ELOOP' || code === 'ENOTDIR') throw new Error(`${shown} is a link or not a directory; a hand-off is a directory of regular files`)
    throw new Error(`${shown} cannot be opened (${code ?? message(error)})`)
  }
  try {
    const [opened, named] = [fstatSync(fd), lstatSync(path)]
    if (opened.dev !== named.dev || opened.ino !== named.ino) throw new Error(`${shown} was replaced while it was opened`)
    // A link in a parent could lead the path into the signer's own files; the build account writes every hand-off.
    if (opened.uid === signer) throw new Error(`${shown} belongs to this account; a hand-off is the build account's, never the signer's own`)
    if ((opened.mode & 0o002) !== 0) throw new Error(`${shown} is writable by every account`)
    return fd
  } catch (error) {
    closeSync(fd)
    throw error
  }
}

/**
 * Open a regular file of the hand-off inside an open directory, without following a link at it or blocking on a FIFO.
 * Exported for its spec.
 * @param directory - the directory's descriptor.
 * @param name - the file's name in it.
 * @param shown - the file's path, for messages.
 * @param limit - the most bytes it may hold.
 * @param signer - the signer's account number; a hand-off file is never the signer's own, as a hard link to one would be.
 * @returns the descriptor and the file's size.
 * @throws Error when it is missing, a link, not a regular file, the signer's own or larger than the limit.
 */
export function openEntry(directory: number, name: string, shown: string, limit: number, signer: number): OpenedFile {
  let fd: number
  try {
    fd = openSync(inside(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ELOOP') throw new Error(`${shown} is a link; a hand-off holds regular files only`)
    throw new Error(`${shown} cannot be opened (${code ?? message(error)}); a hand-off holds regular files only`)
  }
  const stat = fstatSync(fd)
  const problem = !stat.isFile()
    ? 'is not a regular file; a hand-off holds regular files only'
    : stat.uid === signer
      ? 'belongs to this account; a hand-off file is the build account\'s, never the signer\'s own'
      : stat.size > limit ? `holds ${String(stat.size)} bytes, more than ${String(limit)}` : undefined
  if (problem !== undefined) {
    closeSync(fd)
    throw new Error(`${shown} ${problem}`)
  }
  return { fd, size: stat.size }
}

/**
 * Read an open file, at most the bytes it had when it was opened, and close it.
 * @param file - the open file.
 * @returns its bytes.
 */
function readOpened(file: OpenedFile): Buffer {
  try {
    const bytes = Buffer.alloc(file.size)
    let done = 0
    while (done < file.size) {
      const read = readSync(file.fd, bytes, done, file.size - done, done)
      if (read === 0) break
      done += read
    }
    return bytes.subarray(0, done)
  } finally {
    closeSync(file.fd)
  }
}

/**
 * Copy an open file into a new file made 0600, at most the bytes it had when it was opened, and close it. A file that
 * grows or shrinks meanwhile is copied short or cut, and the stamp check refuses the copy.
 * @param file - the open file.
 * @param to - the new file; it must not exist.
 */
function copyOpened(file: OpenedFile, to: string): void {
  try {
    const output = openSync(to, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
    try {
      const buffer = Buffer.allocUnsafe(Math.max(1, Math.min(COPY_CHUNK, file.size)))
      let done = 0
      while (done < file.size) {
        const read = readSync(file.fd, buffer, 0, Math.min(buffer.length, file.size - done), done)
        if (read === 0) break
        for (let written = 0; written < read;) written += writeSync(output, buffer, written, read - written)
        done += read
      }
    } finally {
      closeSync(output)
    }
  } finally {
    closeSync(file.fd)
  }
}

/**
 * Open a hand-off folder once and read its record through that descriptor.
 * @param path - the hand-off folder.
 * @param signer - the signer's account number; the folder may not be its own.
 * @returns the open folder and its record; the caller closes `fd`.
 * @throws Error when the folder or its record breaks a rule of {@link openHandoffDirectory} or {@link openEntry}, or the
 *   record is not a hand-off, or this system has no `/proc/self/fd`.
 */
export function openHandoff(path: string, signer: number): OpenedHandoff {
  if (!existsSync(OPEN_DESCRIPTORS)) throw new Error(`${OPEN_DESCRIPTORS} is missing; publish reads the hand-off through a directory descriptor, which needs Linux`)
  const fd = openHandoffDirectory(path, path, signer)
  try {
    return { fd, path, record: handoffRecord(readOpened(openEntry(fd, HANDOFF_FILE, join(path, HANDOFF_FILE), HANDOFF_LIMIT, signer)), join(path, HANDOFF_FILE)) }
  } catch (error) {
    closeSync(fd)
    throw error
  }
}

/**
 * Copy a release hand-off's closure, stamp and notes into the signer's work directory. Every file is opened through the
 * descriptor of the hand-off folder, or of its closure directory opened through that one, never by its path, so a
 * build account that swaps a directory for a link while the copy runs changes nothing that is read. Regular files only:
 * each closure file at most {@link MAX_ARCHIVE_BYTES}, the closure at most {@link CLOSURE_ENTRIES_LIMIT} files and
 * {@link CLOSURE_TOTAL_LIMIT} bytes, the stamp at most 1 MiB and the notes within their limit. The copies are made
 * 0600, the closure's in a directory made 0700; the stamp check then decides whether they are the build's closure.
 * @param opened - the open hand-off.
 * @param work - the publish phase's work directory, which {@link workRefusal} accepted.
 * @param signer - the signer's account number; no directory or file of the hand-off may be its own.
 * @param afterEach - called with each file's name once it is copied; the denial spec swaps a directory there.
 * @returns the copies.
 * @throws Error naming the first file or directory that breaks a rule.
 */
export function copyHandoff(opened: OpenedHandoff, work: string, signer: number, afterEach: (name: string) => void = () => undefined): HandoffCopies {
  const { version } = opened.record
  const copies: HandoffCopies = { closure: builtClosureDirectory({ work, version }), stamp: closureStampPath({ work, version }), notes: join(work, `notes-${version}.txt`) }
  for (const path of [copies.closure, copies.stamp, copies.notes]) rmSync(path, { recursive: true, force: true })
  const closureName = basename(builtClosureDirectory({ work: opened.path, version }))
  const shownClosure = join(opened.path, closureName)
  const closure = openHandoffDirectory(inside(opened.fd, closureName), shownClosure, signer)
  try {
    const names = readdirSync(inside(closure, '.')).sort()
    if (names.length > CLOSURE_ENTRIES_LIMIT) throw new Error(`${shownClosure} holds ${String(names.length)} entries, more than ${String(CLOSURE_ENTRIES_LIMIT)}`)
    // Sizes first, so a closure over its limits is refused before a byte is written; the copy checks them again.
    const tooLarge = (total: number): Error => new Error(`${shownClosure} holds ${String(total)} bytes or more, more than ${String(CLOSURE_TOTAL_LIMIT)}`)
    let total = 0
    for (const name of names) {
      const file = openEntry(closure, name, join(shownClosure, name), MAX_ARCHIVE_BYTES, signer)
      closeSync(file.fd)
      total += file.size
    }
    if (total > CLOSURE_TOTAL_LIMIT) throw tooLarge(total)
    mkdirSync(copies.closure, { mode: 0o700 })
    total = 0
    for (const name of names) {
      const file = openEntry(closure, name, join(shownClosure, name), MAX_ARCHIVE_BYTES, signer)
      total += file.size
      if (total > CLOSURE_TOTAL_LIMIT) {
        closeSync(file.fd)
        throw tooLarge(total)
      }
      copyOpened(file, join(copies.closure, name))
      afterEach(name)
    }
  } finally {
    closeSync(closure)
  }
  const stampName = basename(closureStampPath({ work: opened.path, version }))
  copyOpened(openEntry(opened.fd, stampName, join(opened.path, stampName), STAMP_LIMIT, signer), copies.stamp)
  afterEach(stampName)
  copyOpened(openEntry(opened.fd, NOTES_FILE, join(opened.path, NOTES_FILE), RELEASE_FILE_SIZE_LIMITS.notes, signer), copies.notes)
  afterEach(NOTES_FILE)
  return copies
}

/**
 * Why publish's work directory cannot hold the hand-off's copy, which must stay where only this account can read or
 * change it: the work directory must be this account's own, a directory and not a link, and no other account may write
 * or enter it. Every directory above it must be this account's or root's and writable by no other account, except a
 * root-owned directory with the sticky bit, such as `/tmp`, in which no account can move another's entry.
 * @param work - the work directory, an absolute path.
 * @param uid - this process's account number, which a real run's signer check names too.
 * @returns the reason, or undefined when the directory is safe.
 */
export function workRefusal(work: string, uid: number): string | undefined {
  for (let path = work; ; path = dirname(path)) {
    let stat
    try {
      stat = lstatSync(path)
    } catch (error) {
      return `${path} cannot be read (${message(error)})`
    }
    const mode = (stat.mode & 0o7777).toString(8)
    if (!stat.isDirectory()) return `${path} is ${stat.isSymbolicLink() ? 'a link' : 'not a directory'}; --work and every directory above it must be directories, not links`
    if (path === work) {
      if (stat.uid !== uid) return `${work} belongs to account ${String(stat.uid)}, not to this account`
      if ((stat.mode & 0o033) !== 0) return `${work} has mode ${mode}, so another account can write or enter it`
    } else if (stat.uid !== uid && stat.uid !== 0) {
      return `${path}, above --work, belongs to account ${String(stat.uid)}, which could replace --work`
    } else if ((stat.mode & 0o022) !== 0 && !(stat.uid === 0 && (stat.mode & 0o1000) !== 0)) {
      return `${path}, above --work, has mode ${mode}, so another account could replace --work`
    }
    if (dirname(path) === path) return undefined
  }
}


/** The changes, refusals and other facts a phase answers to. */
export interface JobDeps {
  /** The job's clone of the repository: the tools run from it and `git` runs in it. */
  readonly repository: string
  /**
   * Where shake keeps the releases it derives from a closure given with `--closure`: `.cache/delorun-shake/closures`
   * under the clone. Absent counts as that folder.
   */
  readonly shakeReleases?: string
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
 * What the build's nothing-new lines add. The build account cannot read the signer's record of a nightly not verified,
 * which sits beside the signer state, and is kept from it on purpose, so the build says where that answer is.
 */
const UNVERIFIED_NOTE = 'unless the latest nightly is recorded as not verified beside the signer state: the publish phase then refuses, and its lines say so'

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

/** How many of the newest commits of `main` may report no check run at all before the build stops looking. */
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
  const checks = request.requiredChecks.map(checkLabel).join(', ')
  const actionsOff = (count: number): string => `no check runs on the last ${String(count)} commits of main, so none passed ${checks}; GitHub Actions makes check runs, and switching it on is the owner's`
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
        say(`nightly build: nothing new: ${commit} is the newest commit that passed its checks, and ${latest.version} was built at ${latest.commit}; a run would hand off nothing new, and the publish phase would only re-sign the timestamp, once it is due, ${UNVERIFIED_NOTE}`)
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
    say(`nightly build: a run would check out ${commit}, build and stamp the closure, run the installed smoke on it with throwaway keys and a stand-in log, ${request.platforms.includes(SHAKE_PLATFORM) ? 'run shake\'s nightly set on its linux-x64 build' : `skip shake, which needs a ${SHAKE_PLATFORM} build`}, and write the hand-off to ${request.handoff}; a dry run builds, signs and logs nothing`)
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
  if (request.platforms.includes(SHAKE_PLATFORM)) {
    const shakeReport = join(request.work, `shake-${version}.json`)
    const shakeLog = join(request.work, `shake-${version}.log`)
    rmSync(shakeReport, { force: true })
    say(`nightly build: shake's nightly set on ${version}`)
    removeDerivedShakeReleases(shakeReleasesOf(deps))
    const shaken = await deps.run(tsx, [SHAKE_COMMAND, '--set', 'nightly', '--closure', builtClosureDirectory(into), '--report', shakeReport], shakeLog)
    removeDerivedShakeReleases(shakeReleasesOf(deps))
    if (shaken.status !== 0) {
      rmSync(partial, { recursive: true, force: true })
      for (const line of failedScenarios(shakeReport)) say(`nightly build: shake: ${line}`)
      return refuse(`shake's nightly set failed on ${version}, so nothing is handed off`, `read ${shakeReport} and ${shakeLog}`)
    }
  } else {
    say(`nightly build: shake skipped: it installs the ${SHAKE_PLATFORM} build, and this closure carries ${request.platforms.join(', ')}`)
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

/** The shake command the build phase runs on the closure, from the clone's root. */
const SHAKE_COMMAND = 'delorun/apps/shake/src/run.ts'

/** The platform whose build shake installs. */
const SHAKE_PLATFORM: RuntimePlatform = 'linux-x64'

/**
 * Where shake keeps the release it derives from a closure given with `--closure`, under the clone: one directory per
 * closure, `from-<the file list's hash>`, which no later nightly reuses, since each builds a new closure.
 */
const SHAKE_DERIVED_RELEASES = ['.cache', 'delorun-shake', 'closures'] as const

/**
 * The folder of shake's derived releases a phase cleans.
 * @param deps - the phase's facts.
 * @returns the folder.
 */
function shakeReleasesOf(deps: Pick<JobDeps, 'repository' | 'shakeReleases'>): string {
  return deps.shakeReleases ?? join(deps.repository, ...SHAKE_DERIVED_RELEASES)
}

/** The longest failure text the build prints for one scenario; shake's report holds the whole of it. */
const SHAKE_MESSAGE_LIMIT = 300

/**
 * Remove the releases shake derived from earlier closures given with `--closure`, so the unattended clone does not
 * grow by one release each night. The base closures shake builds for a commit of its own are left alone.
 * @param directory - the folder of shake's derived releases.
 */
function removeDerivedShakeReleases(directory: string): void {
  if (!existsSync(directory)) return
  for (const name of readdirSync(directory)) if (name.startsWith('from-')) rmSync(join(directory, name), { recursive: true, force: true })
}

/**
 * A report's text as one short printable line.
 * @param text - text shake's report holds.
 * @returns its first line, with control characters replaced and cut to {@link SHAKE_MESSAGE_LIMIT}.
 */
function shortText(text: string): string {
  const line = plain(text.split('\n')[0] ?? '')
  return line.length > SHAKE_MESSAGE_LIMIT ? `${line.slice(0, SHAKE_MESSAGE_LIMIT)}…` : line
}

/**
 * The parts of shake's report the build phase names: how the run ended, the harness step that stopped it, and each
 * scenario's id with, when it failed, its step and message.
 */
const ShakeReportSchema = z.object({
  status: z.string().optional(),
  error: z.object({ step: z.string(), message: z.string() }).optional(),
  scenarios: z.array(z.object({
    id: z.string(),
    outcome: z.string(),
    failure: z.object({ step: z.string(), message: z.string() }).optional(),
  })),
})

/**
 * What stopped a shake run, for the build's lines: the harness step when shake itself failed or was interrupted, and
 * each failing scenario with the step it failed in.
 * @param path - the report shake wrote.
 * @returns one line per failure, or one line saying the report could not be read.
 */
export function failedScenarios(path: string): string[] {
  let report: z.infer<typeof ShakeReportSchema>
  try {
    report = ShakeReportSchema.parse(JSON.parse(readFileSync(path, 'utf8')))
  } catch (error) {
    return [`no report to read at ${path} (${shortText(message(error))})`]
  }
  const lines: string[] = []
  if (report.error !== undefined) lines.push(`the harness stopped at step "${shortText(report.error.step)}": ${shortText(report.error.message)}`)
  else if (report.status === 'interrupted') lines.push('the run was interrupted')
  for (const scenario of report.scenarios.filter(each => each.outcome !== 'passed')) {
    lines.push(scenario.failure === undefined
      ? `${shortText(scenario.id)} failed`
      : `${shortText(scenario.id)} failed at step "${shortText(scenario.failure.step)}": ${shortText(scenario.failure.message)}`)
  }
  return lines.length === 0 ? ['no scenario failed and the report names no harness error; read the log'] : lines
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
  deps.say(`nightly build: nothing new since ${latest.version} at ${latest.commit}; the hand-off asks the publish phase only to re-sign the timestamp, once it is due, ${UNVERIFIED_NOTE}`)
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
  const view = deps.view()
  if (!isolated(checkSigner(request.signerDirectories, view), deps.say)) {
    return refuse('the signer\'s directories are not this account\'s own, as the signer check needs them', 'fix each finding above, then run again')
  }
  try {
    mkdirSync(request.work, { recursive: true, mode: 0o700 })
  } catch (error) {
    return refuse(`--work cannot be made (${message(error)})`, 'check --work')
  }
  const unsafe = workRefusal(request.work, process.getuid?.() ?? -1)
  if (unsafe !== undefined) return refuse(unsafe, 'make --work a 0700 directory of this account, under directories that only this account or root can write')
  return locked(request.work, 'nightly-publish.lock', refuse, () => publishLocked(request, view.account.uid, deps, refuse))
}

/** What became of a hand-off publish did not sign: refused, nothing new, or refused until the owner installs at a commit. */
type Unpublished = 1 | 'nothing-new' | { readonly install: string }

/**
 * The publish phase, its lock held.
 * @param request - the request.
 * @param signer - the signer's account number, as the signer check knows it.
 * @param deps - what it runs through.
 * @param refuse - prints a refusal.
 * @returns the exit code.
 */
async function publishLocked(request: PublishRequest, signer: number, deps: JobDeps, refuse: Refuse): Promise<JobExit> {
  let latest: { readonly version: string, readonly commit: string } | undefined
  let next: string
  try {
    latest = latestNightly(request.channel)
    next = nextNightly(knownVersions(request.channel))
  } catch (error) {
    return refuse(`the channel's latest nightly does not read (${message(error)})`, 'check --channel')
  }
  // A nightly the channel serves whose verify step did not pass would otherwise read as the latest, and the run as
  // nothing new: it refuses instead, re-signing the timestamp when due as every refusal does.
  let unverified: ReturnType<typeof readUnverified>
  try {
    unverified = readUnverified(request.state)
  } catch (error) {
    const refused = unreadableRecordRefusal(request.state, error)
    return keepTimestamp(request, latest, refuse(refused.reason, refused.next), deps, refuse)
  }
  if (unverified !== undefined) {
    const refused = unverifiedRefusal(unverified, request)
    return keepTimestamp(request, latest, refuse(refused.reason, refused.next), deps, refuse)
  }
  const outcome = await publishHandoff(request, signer, latest, next, deps, refuse)
  return outcome === 0 ? 0 : keepTimestamp(request, latest, outcome, deps, refuse)
}

/**
 * Open the hand-off, check its record against the channel and copy a release into the work directory.
 * @param request - the publish phase's request.
 * @param signer - the signer's account number.
 * @param latest - the channel's latest nightly.
 * @param next - the channel's next nightly.
 * @param refuse - prints a refusal.
 * @returns the record and the copies, `nothing-new`, or 1 when refused.
 */
function takeHandoff(request: PublishRequest, signer: number, latest: { readonly version: string, readonly commit: string } | undefined, next: string, refuse: Refuse): { readonly handoff: Handoff, readonly copies: HandoffCopies } | 1 | 'nothing-new' {
  let opened: OpenedHandoff
  try {
    opened = openHandoff(request.handoff, signer)
  } catch (error) {
    return refuse(message(error), 'run the build phase again, and check --handoff')
  }
  try {
    const handoff = opened.record
    if (handoff.kind === 'nothing-new' || latest?.commit === handoff.commit) {
      if (latest?.commit === handoff.commit) return 'nothing-new'
      return refuse(`the hand-off says nothing is new after ${handoff.version} at ${handoff.commit}, but the channel's latest nightly is ${latest === undefined ? 'none' : `${latest.version} at ${latest.commit}`}`, 'run the build phase again')
    }
    const after = handoff.previous ?? undefined
    if (after?.version !== latest?.version || after?.commit !== latest?.commit) {
      return refuse(`the hand-off was built after ${after === undefined ? 'no nightly' : `${after.version} at ${after.commit}`}, but the channel's latest nightly is ${latest === undefined ? 'none' : `${latest.version} at ${latest.commit}`}`, 'run the build phase again')
    }
    if (handoff.version !== next) return refuse(`the hand-off is ${handoff.version}, but the channel's next nightly is ${next}`, 'run the build phase again')
    // The build account wrote the hand-off, so the signer checks and signs its own copy, which that account cannot change.
    try {
      return { handoff, copies: copyHandoff(opened, request.work, signer) }
    } catch (error) {
      return refuse(`the hand-off cannot be copied (${message(error)})`, 'run the build phase again')
    }
  } finally {
    closeSync(opened.fd)
  }
}

/**
 * Check and sign the hand-off's release.
 * @param request - the publish phase's request.
 * @param signer - the signer's account number.
 * @param latest - the channel's latest nightly.
 * @param next - the channel's next nightly.
 * @param deps - what it runs through.
 * @param refuse - prints a refusal.
 * @returns 0 when published, or what became of the hand-off otherwise.
 */
async function publishHandoff(request: PublishRequest, signer: number, latest: { readonly version: string, readonly commit: string } | undefined, next: string, deps: JobDeps, refuse: Refuse): Promise<0 | Unpublished> {
  const { say } = deps
  const taken = takeHandoff(request, signer, latest, next, refuse)
  if (taken === 1 || taken === 'nothing-new') return taken
  const { handoff, copies } = taken
  const notBuilt = await closuresFromRefusal({ closuresFrom: copies.closure, work: request.work, version: handoff.version }, handoff.commit)
  if (notBuilt !== undefined) return refuse(notBuilt, 'run the build phase again')
  // The stamp check proved the copies the build's closure; the cut copies them into the served channel with their mode,
  // so they become readable there. Their directory stays 0700.
  for (const name of readdirSync(copies.closure)) chmodSync(join(copies.closure, name), 0o644)
  if (!isValidNotes(readFileSync(copies.notes))) return refuse(`${join(request.handoff, NOTES_FILE)} is not valid release notes`, 'run the build phase again')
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
  if (!sameLockfile(installed, wanted.stdout)) {
    say(`nightly publish: refused: ${installed === undefined ? `the signer's clone has no ${INSTALLED_LOCKFILE}` : `the signer's clone was installed from another lockfile than ${handoff.commit}'s`}, and publish never installs beside the key, so it signs nothing new`)
    return { install: handoff.commit }
  }
  const dirty = await deps.git(['status', '--porcelain', '--untracked-files=no'])
  if (dirty.status !== 0 || dirty.stdout.trim() !== '') return refuse(`the clone's tracked files are modified:\n${dirty.stdout.trim()}`, 'keep the job\'s clone for the job alone, revert the changes, then run again')
  const checkout = await deps.git(['checkout', '--quiet', '--detach', handoff.commit])
  if (checkout.status !== 0) return refuse(`git checkout ${handoff.commit} failed: ${checkout.stdout.trim()}`, 'check the clone')
  const cutArgs = [
    '--version', handoff.version, '--channel', request.channel, '--state', request.state, '--keys', request.keys,
    ...request.roots.flatMap(root => ['--root', root]), '--commit', handoff.commit, '--notes', copies.notes, '--work', request.work,
    '--closures-from', copies.closure, ...handoff.platforms.flatMap(platform => ['--platform', platform]),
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
  rmSync(copies.closure, { recursive: true, force: true })
  say(`nightly publish: published ${handoff.version}`)
  return 0
}

/**
 * The one place a publish that signed nothing new ends, whatever stopped it: the served timestamp is re-signed when it is
 * due, so no refusal lets the channel expire while the timestamp key is at hand. The first nightly has no timestamp to
 * re-sign, and a run in which the channel's latest nightly changed, a cut that published and then stopped, re-signs
 * nothing.
 * @param request - the publish phase's request.
 * @param latest - the channel's latest nightly when the run started.
 * @param outcome - what became of the hand-off.
 * @param deps - what it runs through.
 * @param refuse - prints a refusal.
 * @returns 0 when nothing was new, {@link EXIT_INSTALL} when the owner must install, and 1 for any other refusal or a
 *   refused re-signing.
 */
async function keepTimestamp(request: PublishRequest, latest: { readonly version: string, readonly commit: string } | undefined, outcome: Unpublished, deps: JobDeps, refuse: Refuse): Promise<JobExit> {
  const { say } = deps
  const code = outcome === 'nothing-new' ? 0 : outcome === 1 ? 1 : EXIT_INSTALL
  const owner = (): JobExit => {
    if (typeof outcome === 'object') say(`nightly publish: owner: in the signer's clone, run git checkout --detach ${outcome.install} && pnpm install --frozen-lockfile (with its scripts), then run publish again`)
    return code
  }
  if (latest === undefined) return owner()
  const now = latestOrNone(request.channel)
  if (now?.version !== latest.version || now.commit !== latest.commit) {
    say(`nightly publish: the channel's latest nightly is no longer ${latest.version} at ${latest.commit}, so this run re-signs nothing`)
    return owner()
  }
  const result = await resignIfDue(request, deps, refuse)
  if (result === 1) return 1
  say(outcome === 'nothing-new' ? `nightly publish: nothing new since ${latest.version}; ${resignedText(result)}` : `nightly publish: ${resignedText(result)}`)
  return owner()
}

/**
 * The channel's latest nightly, or undefined when it does not read.
 * @param channel - the channel folder.
 * @returns the latest nightly, or undefined.
 */
function latestOrNone(channel: string): { readonly version: string, readonly commit: string } | undefined {
  try {
    return latestNightly(channel)
  } catch {
    // A channel that no longer reads is not the channel the run started with.
    return undefined
  }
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

const CheckRunsAnswer = z.object({ check_runs: z.array(z.object({ id: z.number(), name: z.string(), status: z.string(), conclusion: z.string().nullable(), app: z.object({ id: z.number() }).nullish() })) })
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
    checkRuns: async (name, commit) => CheckRunsAnswer.parse(await github(`repos/${name}/commits/${commit}/check-runs?per_page=${String(PAGE)}`)).check_runs.map(run => ({ id: run.id, name: run.name, status: run.status, conclusion: run.conclusion, ...run.app == null ? {} : { app: run.app.id } })),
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
