/**
 * Cuts the next nightly in one command: checks the version against the nightly channel folder, checks the tree, builds
 * the runtime closure, signs and logs the release into the nightly channel with `local-release.ts`, and verifies the
 * channel as a client does. See "Cutting a nightly" in `delorun/apps/release/README.md`.
 *
 * `tsx delorun/apps/release/scripts/cut-nightly.ts --version 1.0.0-nightly.<n> --channel <dir> --state <signer state file> --keys <dir>
 * --root <root file>... --commit <sha> [--notes <file>] [--summary <text>] [--work <dir>] [--closures-from <dir>]
 * [--artifacts build] [--platform <platform>]... [--log-submit <url> --log-checkpoint <url> --log-tiles <url>]
 * [--log-poll-seconds <n>] [--first] [--dry-run]`
 *
 * `tsx delorun/apps/release/scripts/cut-nightly.ts --reverify --version 1.0.0-nightly.<n> --channel <dir> --state <signer
 * state file> --root <root file>...`
 *
 * A nightly is `1.0.0-nightly.<n>`, with `<n>` from 1, rising by one and never used twice, because a signed version is
 * never signed again. The command reads the highest `<n>` from the channel folder's release directories, from the
 * release its `timestamp.json` names and from the release the timestamp signer's `--state` last signed, and refuses
 * any `--version` but the next: a repeat, a gap, a first nightly that is not `.1`, and every version that is not a
 * nightly, a preview or a release candidate included. It refuses a channel folder that holds or serves anything but
 * nightlies, and one whose `root/` holds a root file that is not one of the `--root` files, so the nightly channel is
 * a folder of its own, signed under its own root. A number whose release directory, timestamp and signer state are all
 * gone is not remembered here; the release log keeps every entry, so a number signed twice is visible publicly. The
 * channel is not a third channel name: a launcher built with `npm-launcher/src/build.ts --root <nightly root>
 * --channel-origin <nightly origin>` fetches only from that origin and trusts only that root.
 *
 * The nightly's root, keys and state must never be a preview's, a release candidate's or production's. Before anything
 * runs, the command refuses a `--state` that does not read or whose last timestamp names a release that is not a
 * nightly; a `--state` that has signed nothing (it does not exist yet, or records no timestamp) unless `--first` says
 * this is the first nightly, and `--first` when the state has signed a release or the channel folder holds one; a
 * `--root` file whose bytes have the SHA-256 of the release root file that production launchers pin (`RELEASE_ROOT` of
 * `@delorun/release-formats/sign/pinned-roots`, once the key ceremony sets it), of preview root 2, which 0.1.0 preview
 * launchers pin (`PREVIEW_ROOTS`), or of a production root in `delorun/release/production-keys.json` (the registry
 * `local-release.ts` reads); a `--root` file that lists, in a role, in its `keys` or in its `logEntryKeys`, any of the
 * six key ids of the release root or of root 2 (`RELEASE_ROOT.keyids`, `PREVIEW_ROOT_KEY_IDS`: the root, active
 * targets, timestamp and catalogue keys, the targets key as an Ed25519 log-entry key, and the ECDSA P-256 log-entry
 * key); and a `--keys` `targets.pem`, `timestamp.pem` or `log-entry-ecdsa.pem` whose key id is one of them. An Ed25519
 * log-entry key is matched by its DER id and by its raw key's id, so a role key listed as a log-entry key is found, and
 * a `log-entry-ecdsa.pem` that holds no EC key is refused. A copy of either root written with other whitespace, and a
 * later root that keeps any of its keys, are refused by the key ids; a later root that replaces every one of them is
 * not recognised.
 *
 * `--commit` must be `HEAD`, with clean tracked files, and an ancestor of `origin/main`: a nightly starts from a commit
 * on `main`, with no release pull request, no changelog entry and no tag. `--notes` is a plain-text notes file that the
 * manifest signs as `notes`, as `local-release.ts --notes` takes it; without it the manifest has none.
 *
 * `--root`, `--keys`, `--state`, `--work`, `--closures-from`, `--artifacts`, `--platform` and the log endpoints are
 * `cut-rc.ts`'s flags, except that `--artifacts` takes only `build`, its default, and `--artifacts existing` and
 * `--allow-builder-paths` are refused: every nightly is written to the public log, a release there names none of the
 * building user's paths, and a closure built from the worktree's artifacts names the worktree's. The closure is built
 * from the checked commit's exported tree. After its own closure build, the command writes
 * `closure-<version>.built.json` beside `<work>/closure-<version>`, naming the version, the checked commit and the
 * name, length and SHA-256 of every file in that directory; `--closures-from` is accepted only for that directory, with
 * that stamp naming this version and the checked commit, and files that match it exactly, and otherwise refused at the
 * tree check, before the log is asked anything. The stamp guards against a mistake, such as a closure of another commit
 * or a hand-edited file, not against someone who can write the work directory. Before anything is built, `probe-log.ts`
 * asks the log which entry key types it accepts.
 *
 * Before signing, the command writes `<state>.unverified.json` beside `--state` ({@link markUnverified}), whole or not
 * at all, naming the version, the commit and the notes' SHA-256. It removes the record when the verify step passes, or
 * when signing failed and left the channel's release directory and timestamp as they were; a cut that stops or is
 * killed anywhere else leaves it. While it exists, every cut refuses before its first step and the
 * nightly job's publish refuses rather than report nothing new, so a nightly the channel serves without having passed
 * its verify step is never passed over in silence. `--reverify` runs that verify step again for the version the record
 * names, the notes against the recorded digest, and removes the record when it passes; it signs, logs and builds
 * nothing.
 *
 * A cut and `--reverify` hold `<state>.lock` beside `--state` ({@link stateLockPath}) from before their first refusal
 * to their end, and the nightly job's publish holds it while it re-signs the timestamp, so a cut run by hand beside the
 * nightly timers refuses while another cut, `--reverify` or publish uses the same signer state, and two runs never sign
 * the same next nightly. A lock whose process has ended is removed by the next run. `--dry-run` takes no lock.
 *
 * The command never tags, pushes, serves the channel or touches an installed home. It exits 0 when the nightly is in
 * the channel, 1 when a step failed or refused, and 2 for a wrong command line. `--dry-run` runs the refusals that come
 * before the first step and, when none refuses, prints the plan; it runs no command and writes nothing.
 *
 * @module cut-nightly
 */
import { createHash, createPrivateKey } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { RUNTIME_PLATFORMS, type FileRef, type RootMetadata, type RuntimePlatform } from '@delorun/contract-release-manifest'
import { RELEASE_ROOT, type PinnedRoot } from '@delorun/release-formats/sign/pinned-roots'
import { parseStrictJson } from '@delorun/release-formats/sign/json'
import { readEnvelope } from '@delorun/release-formats/sign/schemas'
import { repositoryRoot } from '@delorun/tools/src/git.ts'
import { z } from 'zod'
import { readRecipe } from '../src/closure/config.ts'
import { PRODUCTION_KEYS_PATH } from '../src/local/production-keys.ts'
import { holdRunLock } from '../src/local/run-lock.ts'
import { outputRefs } from '../src/rebuild/record.ts'
import { productionKeys, productionRoots, refusedKeyIn, refusedRootIn, SIGNING_KEY_FILES, type RefusedKey, type RefusedRoot } from '../src/sign/refused-keys.ts'
import { readTimestampState } from '../src/sign/timestamp.ts'
import { clearStaleStages, closureDirectory, localReleaseArgs, probeArgs, PUBLIC_LOG, releasedVersions, runLogged, took, verifyChannel, type CutDeps, type RunResult, type VerifiedChannel } from './cut-rc.ts'

/** A nightly version; group 1 is its number. The core is fixed: nightlies lead to 1.0.0. */
const NIGHTLY = /^1\.0\.0-nightly\.([1-9]\d*)$/u

/** The branch a nightly's commit lies on. */
const NIGHTLY_BRANCH = 'origin/main'

/**
 * The number of a nightly version.
 * @param version - a version, without a leading `v`.
 * @returns `<n>` of `1.0.0-nightly.<n>`, or undefined for any other version.
 */
export function nightlyNumber(version: string): number | undefined {
  const match = NIGHTLY.exec(version)
  if (match === null) return undefined
  const number = Number(match[1])
  return Number.isSafeInteger(number) ? number : undefined
}

/**
 * The nightly that follows the ones a channel folder holds.
 * @param released - the versions the channel folder holds, without the leading `v`.
 * @returns the next version: `1.0.0-nightly.1` for an empty channel, and one above the highest number otherwise.
 * @throws {Error} when the channel holds a version that is not a nightly.
 */
export function nextNightly(released: readonly string[]): string {
  let highest = 0
  for (const version of released) {
    const number = nightlyNumber(version)
    if (number === undefined) throw new Error(`the channel holds ${version}, which is not a nightly; the nightly channel is a folder of its own, with its own root and origin`)
    highest = Math.max(highest, number)
  }
  return `1.0.0-nightly.${String(highest + 1)}`
}

/**
 * Why a version cannot be the next nightly of a channel.
 * @param version - the version asked for.
 * @param released - the versions the channel folder holds, without the leading `v`.
 * @returns the refusal, or undefined when the version is the next nightly.
 */
export function nightlyRefusal(version: string, released: readonly string[]): string | undefined {
  const number = nightlyNumber(version)
  if (number === undefined) return `${version} is not a nightly such as 1.0.0-nightly.3`
  let next: string
  try {
    next = nextNightly(released)
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
  if (version === next) return undefined
  if (released.includes(version)) return `the channel already holds ${version}; a signed version is never signed again, and the next nightly is ${next}`
  const expected = nightlyNumber(next)!
  if (number < expected) return `${version} is below the channel's newest nightly; nightly numbers only rise, and the next nightly is ${next}`
  return expected === 1
    ? `the channel holds no nightly, so the first is ${next}, not ${version}`
    : `the channel's newest nightly is 1.0.0-nightly.${String(expected - 1)}, so the next is ${next}, not ${version}; nightly numbers rise by one`
}

/** What the command needs. */
export interface NightlyRequest {
  /** The nightly's version, `1.0.0-nightly.<n>`. */
  readonly version: string
  /** The nightly's number `<n>`. */
  readonly number: number
  /** The nightly channel directory `local-release.ts` writes. */
  readonly channel: string
  /** The timestamp signer's state file. */
  readonly state: string
  /** The directory holding `targets.pem` and `timestamp.pem`. */
  readonly keys: string
  /** The signed nightly root files, oldest first: the chain a client walks. */
  readonly roots: readonly string[]
  /** The commit to release. */
  readonly commit: string
  /** The notes file the manifest signs; undefined for a nightly without notes. */
  readonly notes: string | undefined
  /** The release's one-line summary. */
  readonly summary: string
  /** The directory for the closure, cache and log. */
  readonly work: string
  /** Closure files to sign instead of building. */
  readonly closuresFrom: string | undefined
  /** The platforms to carry. */
  readonly platforms: readonly RuntimePlatform[]
  /** The release log endpoints. */
  readonly log: { readonly submit: string, readonly checkpoint: string, readonly tiles: string }
  /** Seconds between checkpoint polls. */
  readonly logPollSeconds: string
  /** Whether this is the first nightly, signed with a `--state` that has signed nothing yet. */
  readonly first: boolean
  /** Run the refusals and print the plan, and run nothing else. */
  readonly dryRun: boolean
}

/**
 * Parse the command line.
 * @param argv - the arguments after the script.
 * @returns the request.
 * @throws Error naming the first wrong or missing flag; a `--version` that is not a nightly, `--artifacts existing` and
 *   `--allow-builder-paths` are three.
 */
export function parseNightlyArgs(argv: readonly string[]): NightlyRequest {
  const { values } = parseArgs({
    args: [...argv],
    strict: true,
    options: {
      'version': { type: 'string' },
      'channel': { type: 'string' },
      'state': { type: 'string' },
      'keys': { type: 'string' },
      'root': { type: 'string', multiple: true },
      'commit': { type: 'string' },
      'notes': { type: 'string' },
      'summary': { type: 'string' },
      'work': { type: 'string' },
      'closures-from': { type: 'string' },
      'artifacts': { type: 'string', default: 'build' },
      'platform': { type: 'string', multiple: true },
      'log-submit': { type: 'string', default: PUBLIC_LOG.submit },
      'log-checkpoint': { type: 'string', default: PUBLIC_LOG.checkpoint },
      'log-tiles': { type: 'string', default: PUBLIC_LOG.tiles },
      'log-poll-seconds': { type: 'string', default: '30' },
      'allow-builder-paths': { type: 'boolean', default: false },
      'first': { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
    },
  })
  if (values['allow-builder-paths']) throw new Error('--allow-builder-paths is not taken by a nightly: every nightly is written to the public log, and a release there names none of the building user\'s paths')
  const required = (name: 'version' | 'channel' | 'state' | 'keys' | 'commit'): string => {
    const value = values[name]
    if (value === undefined || value === '') throw new Error(`pass --${name}`)
    return value
  }
  const roots = values.root ?? []
  if (roots.length === 0 || roots.some(root => root === '')) throw new Error('pass --root')
  const version = required('version')
  const number = nightlyNumber(version)
  if (number === undefined) throw new Error(`--version ${version} is not a nightly such as 1.0.0-nightly.3; previews and release candidates are cut with cut-rc.ts into their own channel`)
  if (values.artifacts === 'existing') throw new Error('--artifacts existing is not taken by a nightly: a closure built from the worktree\'s artifacts names the worktree\'s paths, which a release in the public log may not; leave --artifacts out, and the cut builds the closure from the checked commit\'s exported tree')
  if (values.artifacts !== 'build') throw new Error(`--artifacts is build, not ${values.artifacts}`)
  const platforms = [...new Set(values.platform ?? ['linux-x64'])].map((platform) => {
    const known = RUNTIME_PLATFORMS.find(candidate => candidate === platform)
    if (known === undefined) throw new Error(`--platform ${platform} is not one of ${RUNTIME_PLATFORMS.join(', ')}`)
    return known
  })
  const channel = resolve(required('channel'))
  return {
    version,
    number,
    channel,
    state: resolve(required('state')),
    keys: resolve(required('keys')),
    roots: roots.map(root => resolve(root)),
    commit: required('commit'),
    notes: values.notes === undefined ? undefined : resolve(values.notes),
    summary: values.summary ?? `Nightly ${String(number)}.`,
    work: resolve(values.work ?? dirname(channel)),
    closuresFrom: values['closures-from'] === undefined ? undefined : resolve(values['closures-from']),
    platforms,
    log: { submit: values['log-submit'], checkpoint: values['log-checkpoint'], tiles: values['log-tiles'] },
    logPollSeconds: values['log-poll-seconds'],
    first: values.first,
    dryRun: values['dry-run'],
  }
}

/** One step of the plan. */
export interface NightlyStep {
  /** A short name, stable for specs. */
  readonly id: 'tree' | 'probe' | 'clear-stages' | 'closure' | 'sign' | 'verify'
  /** What the step does, for the log. */
  readonly title: string
  /** The commands it runs, as printable lines; key files appear by path only. */
  readonly commands: readonly string[]
}

/**
 * The arguments of the closure build for `tsx`.
 * @param request - the request.
 * @returns the arguments of `build-closure.ts`.
 */
function buildArgs(request: Pick<NightlyRequest, 'version' | 'commit' | 'work' | 'platforms' | 'closuresFrom'>): string[] {
  return ['delorun/apps/release/src/build-closure.ts', '--version', request.version, '--commit', request.commit, '--out', closureDirectory(request), '--cache', join(request.work, 'cache'), '--artifacts', 'build', ...request.platforms.flatMap(platform => ['--platform', platform])]
}

/**
 * The arguments of the signing step for `tsx`.
 * @param request - the request.
 * @returns the arguments of `local-release.ts`.
 */
export function nightlyReleaseArgs(request: NightlyRequest): string[] {
  return localReleaseArgs({ ...request, highlights: request.notes, allowBuilderPaths: false })
}

/** The closure stamp's `schema` value. */
export const CLOSURE_STAMP_SCHEMA = 'delorun.nightly-closure-stamp/1'

/** The largest closure stamp the reader accepts, in bytes. */
const CLOSURE_STAMP_LIMIT = 1024 * 1024

const ClosureStampSchema = z.strictObject({
  schema: z.literal(CLOSURE_STAMP_SCHEMA),
  version: z.string().min(1),
  commit: z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u),
  files: z.array(z.strictObject({ name: z.string().min(1), length: z.number().int().min(0), sha256: z.string().regex(/^[0-9a-f]{64}$/u) })),
})

/** What the stamp beside a closure this command built records. */
export interface ClosureStamp {
  /** The nightly the closure was built for. */
  readonly version: string
  /** The checked commit it was built at. */
  readonly commit: string
  /** Every file in the closure directory, by name, length and SHA-256, in `outputRefs` order. */
  readonly files: readonly { readonly name: string, readonly length: number, readonly sha256: string }[]
}

/**
 * The closure directory this command builds into: `closure-<version>` in the work directory, whatever `--closures-from`
 * names.
 * @param request - the request.
 * @returns the directory.
 */
export function builtClosureDirectory(request: Pick<NightlyRequest, 'work' | 'version'>): string {
  return closureDirectory({ work: request.work, version: request.version, closuresFrom: undefined })
}

/**
 * The stamp file of the closure this command builds, beside the closure directory and not in it, so the stamp is not
 * one of the files it lists.
 * @param request - the request.
 * @returns `closure-<version>.built.json` in the work directory.
 */
export function closureStampPath(request: Pick<NightlyRequest, 'work' | 'version'>): string {
  return join(request.work, `closure-${request.version}.built.json`)
}

/**
 * The text of a closure stamp.
 * @param stamp - what it records.
 * @returns the JSON text, with a trailing newline.
 */
export function closureStampText(stamp: ClosureStamp): string {
  return `${JSON.stringify({ schema: CLOSURE_STAMP_SCHEMA, version: stamp.version, commit: stamp.commit, files: stamp.files.map(file => ({ name: file.name, length: file.length, sha256: file.sha256 })) }, undefined, 2)}\n`
}

/**
 * Read a closure stamp.
 * @param bytes - the stamp file's bytes.
 * @returns what it records.
 * @throws Error when the file exceeds 1 MiB, is not strict JSON or does not match the stamp schema.
 */
export function readClosureStamp(bytes: Uint8Array): ClosureStamp {
  const parsed = ClosureStampSchema.safeParse(parseStrictJson(bytes, CLOSURE_STAMP_LIMIT))
  if (!parsed.success) throw new Error(z.prettifyError(parsed.error).replaceAll('\n', '; '))
  return parsed.data
}

/** The schema of the record a cut keeps while a nightly it put in the channel has not passed its verify step. */
export const UNVERIFIED_SCHEMA = 'delorun.nightly-unverified/1'

const UNVERIFIED_LIMIT = 64 * 1024

const UnverifiedSchema = z.strictObject({
  schema: z.literal(UNVERIFIED_SCHEMA),
  version: z.string().min(1),
  commit: z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u),
  notesSha256: z.string().regex(/^[0-9a-f]{64}$/u).nullable(),
  at: z.string().min(1),
})

/**
 * A nightly the channel may serve whose verify step has not passed: the cut writes this before it signs, so a cut that
 * stops anywhere between signing and a passed verify step, a crash included, leaves it behind.
 */
export interface UnverifiedNightly {
  /** The nightly. */
  readonly version: string
  /** The commit it was cut at. */
  readonly commit: string
  /** The SHA-256 of the notes the cut was given, or `null` for a nightly without notes. */
  readonly notesSha256: string | null
  /** When the cut began signing it, RFC 3339 UTC. */
  readonly at: string
}

/**
 * Where the record of an unverified nightly is kept: beside the timestamp signer's state, which the nightly's signer owns
 * and which every cut and every nightly publish is given.
 * @param state - the timestamp signer's state file.
 * @returns the record's path.
 */
export function unverifiedPath(state: string): string {
  return `${state}.unverified.json`
}

/**
 * The signer state's lock: beside the timestamp signer's state, which every cut, every `--reverify` and every nightly
 * publish is given, whatever work directory each uses. A cut and `--reverify` hold it from before their first refusal
 * until they end, and the nightly publish holds it while it re-signs the timestamp, so two runs never sign or check the
 * same next nightly at once.
 * @param state - the timestamp signer's state file.
 * @returns the lock's path.
 */
export function stateLockPath(state: string): string {
  return `${state}.lock`
}

/** What to do when the signer state's lock is held. */
export const STATE_LOCK_NEXT = 'wait for the other cut, --reverify or nightly publish to end, then run again; a lock whose process has ended is removed by the next run'

/**
 * Hold the signer state's lock ({@link stateLockPath}).
 * @param state - the timestamp signer's state file.
 * @returns the function that gives the lock up.
 * @throws Error when another run that still runs holds it, when it is not a regular file, or when the state's folder
 *   does not exist.
 */
export function holdStateLock(state: string): () => void {
  try {
    return holdRunLock(stateLockPath(state), { holds: 'another cut, --reverify or nightly publish holds the signer state', started: 'another cut, --reverify or nightly publish started' })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`the folder of --state, ${dirname(state)}, does not exist`)
    throw error
  }
}

/**
 * The nightly the channel serves whose verify step has not passed, as its cut recorded it.
 * @param state - the timestamp signer's state file.
 * @returns the record, or `undefined` when none is kept.
 * @throws Error when the record exists but does not read.
 */
export function readUnverified(state: string): UnverifiedNightly | undefined {
  const path = unverifiedPath(state)
  if (!existsSync(path)) return undefined
  const parsed = UnverifiedSchema.safeParse(parseStrictJson(readFileSync(path), UNVERIFIED_LIMIT))
  if (!parsed.success) throw new Error(z.prettifyError(parsed.error).replaceAll('\n', '; '))
  const { schema: _schema, ...record } = parsed.data
  return record
}

/**
 * Record a nightly about to be signed into the channel, readable by this account alone. The record is written whole or
 * not at all: to a temporary file that is synced and then renamed over the record, with its directory synced after.
 * @param state - the timestamp signer's state file.
 * @param record - the nightly.
 */
export function markUnverified(state: string, record: UnverifiedNightly): void {
  const path = unverifiedPath(state)
  const temporary = `${path}.tmp`
  rmSync(temporary, { force: true })
  const file = openSync(temporary, 'wx', 0o600)
  try {
    writeFileSync(file, `${JSON.stringify({ schema: UNVERIFIED_SCHEMA, ...record }, undefined, 2)}\n`)
    fsyncSync(file)
  } finally {
    closeSync(file)
  }
  renameSync(temporary, path)
  const directory = openSync(dirname(path), 'r')
  try {
    fsyncSync(directory)
  } finally {
    closeSync(directory)
  }
}

/**
 * Remove the record once the nightly it names passed its verify step.
 * @param state - the timestamp signer's state file.
 */
export function clearUnverified(state: string): void {
  rmSync(unverifiedPath(state), { force: true })
}

/**
 * Why a cut or a nightly publish stops while the channel serves a nightly whose verify step did not pass, and the step
 * that verifies it again.
 * @param record - the unverified nightly.
 * @param request - the channel, the signer state and the root chain.
 * @param request.channel - the channel folder.
 * @param request.state - the timestamp signer's state file.
 * @param request.roots - the nightly root chain, oldest first.
 * @returns the refusal.
 */
export function unverifiedRefusal(record: UnverifiedNightly, request: { readonly channel: string, readonly state: string, readonly roots: readonly string[] }): StartRefusal {
  return {
    reason: `${record.version} at ${record.commit} has not passed its verify step since a cut began signing it at ${record.at}, so no later nightly is cut or reported as nothing new`,
    next: `run its verify step again: tsx delorun/apps/release/scripts/cut-nightly.ts --reverify --version ${record.version} --channel ${request.channel} --state ${request.state}${request.roots.map(root => ` --root ${root}`).join('')}; while it fails, do not serve the channel, and inspect it and the log`,
  }
}

/**
 * Why a cut, a nightly publish or `--reverify` stops when the record of a nightly not verified does not read. Nothing
 * deletes such a record: the owner does, after checking the channel by hand.
 * @param state - the timestamp signer's state file.
 * @param error - why it does not read.
 * @returns the refusal.
 */
export function unreadableRecordRefusal(state: string, error: unknown): StartRefusal {
  const path = unverifiedPath(state)
  return {
    reason: `the record of a nightly not yet verified, ${path}, does not read (${error instanceof Error ? error.message : String(error)})`,
    next: `check the channel by hand: whether its latest nightly verifies, and whether a cut stopped while signing one; then the owner may delete ${path}, which no command deletes`,
  }
}

/** What building a nightly's closure reads of its request: the commit is the one already checked. */
export type NightlyClosureRequest = Pick<NightlyRequest, 'version' | 'commit' | 'work' | 'platforms'>

/**
 * Build a nightly's closure at a checked commit and stamp it: the closure directory and any earlier stamp are removed,
 * so only the files this build writes are stamped, then `build-closure.ts` builds `closure-<version>` in the work
 * directory from the commit's exported tree and the stamp is written beside it. The cut runs it as its closure step;
 * `nightly.ts build` runs it with no signing after it.
 * @param request - the request, with the checked commit.
 * @param run - runs a command, its output going to the log file.
 * @param tsx - the `tsx` executable.
 * @param logFile - the log file, which the reasons name.
 * @returns undefined when the closure and its stamp are written; otherwise why not and what to do next.
 */
export async function buildNightlyClosure(request: NightlyClosureRequest, run: (executable: string, args: readonly string[]) => Promise<RunResult>, tsx: string, logFile: string): Promise<StartRefusal | undefined> {
  const [directory, stamp] = [builtClosureDirectory(request), closureStampPath(request)]
  rmSync(stamp, { force: true })
  rmSync(directory, { recursive: true, force: true })
  const built = await run(tsx, buildArgs({ ...request, closuresFrom: undefined }))
  if (built.status !== 0) return { reason: 'the closure build failed', next: `read ${logFile}; after a fix run again (the build starts clean)` }
  try {
    writeFileSync(stamp, closureStampText({ version: request.version, commit: request.commit, files: await outputRefs(directory) }))
  } catch (error) {
    return { reason: `the closure was built, but ${stamp} could not be written (${error instanceof Error ? error.message : String(error)})`, next: `read ${logFile}; run again without --closures-from` }
  }
  return undefined
}

/**
 * Why a `--closures-from` directory is not a closure this command built for this nightly at the checked commit.
 * @param request - the request.
 * @param commit - the checked commit, as the tree check resolved it.
 * @returns the refusal, or undefined without `--closures-from` and when the directory is this command's closure
 *   directory, its stamp names this version and the commit, and its files are exactly the stamp's, by name, length
 *   and SHA-256.
 */
export async function closuresFromRefusal(request: Pick<NightlyRequest, 'closuresFrom' | 'work' | 'version'>, commit: string): Promise<string | undefined> {
  if (request.closuresFrom === undefined) return undefined
  const own = builtClosureDirectory(request)
  if (request.closuresFrom !== own) return `--closures-from ${request.closuresFrom} is not ${own}, the directory this command builds the closure into; a nightly signs only a closure this command built at the checked commit`
  const path = closureStampPath(request)
  if (!existsSync(path)) return `${path} does not exist, so nothing records that this command built ${own} at ${commit}`
  let stamp: ClosureStamp
  try {
    stamp = readClosureStamp(readFileSync(path))
  } catch (error) {
    return `${path} does not read as a closure stamp (${error instanceof Error ? error.message : String(error)})`
  }
  if (stamp.version !== request.version) return `${path} records a closure of ${stamp.version}, not of ${request.version}`
  if (stamp.commit !== commit) return `${own} was built at ${stamp.commit}, not at the checked commit ${commit}`
  let found: FileRef[]
  try {
    found = await outputRefs(own)
  } catch (error) {
    return `${own} cannot be read (${error instanceof Error ? error.message : String(error)})`
  }
  const problems: string[] = []
  for (const file of stamp.files) {
    const present = found.find(candidate => candidate.name === file.name)
    if (present === undefined) problems.push(`${file.name} is missing`)
    else if (present.length !== file.length || present.sha256 !== file.sha256) problems.push(`${file.name} has changed`)
  }
  for (const file of found) if (!stamp.files.some(listed => listed.name === file.name)) problems.push(`${file.name} is not in the stamp`)
  return problems.length === 0 ? undefined : `${own} is not the closure this command built at ${commit}: ${problems.join('; ')}`
}

/**
 * The plan for a request.
 * @param request - the request.
 * @returns the steps in order; the clearing and building steps only without `--closures-from`.
 */
export function nightlySteps(request: NightlyRequest): NightlyStep[] {
  const tsx = 'node_modules/.bin/tsx'
  const stampCheck = request.closuresFrom === undefined ? [] : [`check that ${request.closuresFrom} is ${builtClosureDirectory(request)} and holds exactly the files ${closureStampPath(request)} records for ${request.version} at the checked commit`]
  return [
    { id: 'tree', title: `check a clean tracked tree at ${request.commit}, a commit on ${NIGHTLY_BRANCH}`, commands: [`git rev-parse --verify ${request.commit}^{commit}`, 'git rev-parse HEAD', 'git status --porcelain --untracked-files=no', `git merge-base --is-ancestor ${request.commit} ${NIGHTLY_BRANCH}`, ...stampCheck] },
    { id: 'probe', title: `ask ${request.log.submit} which entry key types it accepts`, commands: [`${tsx} ${probeArgs(request).join(' ')}`] },
    ...request.closuresFrom === undefined
      ? [
          { id: 'clear-stages', title: 'clear stale closure build stages', commands: ['remove stale build stages beside the build root, and a build-root lock whose process no longer runs'] } as const,
          { id: 'closure', title: 'build the runtime closure', commands: [`remove ${builtClosureDirectory(request)} and ${closureStampPath(request)}`, `${tsx} ${buildArgs(request).join(' ')}`, `write ${closureStampPath(request)}`] } as const,
        ]
      : [],
    { id: 'sign', title: `sign, log and publish ${request.version} into ${request.channel}`, commands: [`${tsx} ${nightlyReleaseArgs(request).join(' ')}`] },
    { id: 'verify', title: 'verify the channel as a client does', commands: ['timestamp, root chain, manifest, notes and every other nightly in the channel'] },
  ]
}

/**
 * Print the commands that follow a cut and are not this command's.
 * @param request - the request.
 * @param say - prints one line.
 */
function printHandOff(request: NightlyRequest, say: (line: string) => void): void {
  say('Not done by this command:')
  say(`  serve ${request.channel} at the nightly origin, and keep its timestamp signed before it expires`)
  say(`  a launcher follows the nightly channel only when built for it: npm-launcher/src/build.ts ${request.roots.map(root => `--root ${root}`).join(' ')} --channel-origin <nightly origin> --out <dir>`)
}

/**
 * Print the plan.
 * @param request - the request.
 * @param say - prints one line.
 */
export function printNightlyPlan(request: NightlyRequest, say: (line: string) => void): void {
  say(`cut-nightly plan for ${request.version} at ${request.commit} (nothing runs)`)
  nightlySteps(request).forEach((step, index, all) => {
    say(`[${String(index + 1)}/${String(all.length)}] ${step.title}`)
    for (const command of step.commands) say(`      ${command}`)
  })
  printHandOff(request, say)
}

/**
 * The versions a nightly channel folder knows: each release directory's, and the release its timestamp names, which
 * stays known when its directory has been removed.
 * @param channel - the channel directory.
 * @returns the versions, without the leading `v`, each once.
 * @throws {Error} when `timestamp.json` exists and does not read as a timestamp.
 */
export function knownVersions(channel: string): string[] {
  const path = join(channel, 'timestamp.json')
  const served = existsSync(path) ? [String(readEnvelope('timestamp', readFileSync(path)).signed.channels.stable.release)] : []
  return [...new Set([...releasedVersions(channel), ...served])]
}

/**
 * Why a channel folder's roots are not the nightly's own: a root file it serves that is not one of the `--root` files.
 * @param channel - the channel directory.
 * @param roots - the `--root` files.
 * @returns the refusal, or undefined when every root file the channel serves is a `--root` file, byte for byte.
 */
function foreignRoot(channel: string, roots: readonly string[]): string | undefined {
  const directory = join(channel, 'root')
  if (!existsSync(directory)) return undefined
  const given = roots.map(root => readFileSync(root))
  // The names a channel serves roots under, as `verifyChannel` reads them.
  for (const name of readdirSync(directory).filter(entry => /^\d+\.root\.json$/u.test(entry)).sort()) {
    const served = readFileSync(join(directory, name))
    if (!given.some(bytes => bytes.equals(served))) return `the channel serves root/${name}, which is none of the --root files; the nightly channel is signed under its own root chain only`
  }
  return undefined
}

/**
 * The release the timestamp signer's state last signed, as its last timestamp's `stable` channel names it.
 * @param state - the state file.
 * @returns the release, or undefined when the file does not exist or records no timestamp yet.
 * @throws {Error} when the file exists and does not read as a state, or its last timestamp does not read.
 */
export function stateRelease(state: string): string | undefined {
  if (!existsSync(state)) return undefined
  const { timestamp } = readTimestampState(readFileSync(state))
  if (timestamp === null) return undefined
  return String(readEnvelope('timestamp', Buffer.from(timestamp.file, 'base64')).signed.channels.stable.release)
}

export type { RefusedKey, RefusedRoot } from '../src/sign/refused-keys.ts'

/**
 * The root files a nightly refuses, as {@link productionRoots} names them: the pinned release root once the key ceremony
 * sets it, preview root 2, and each production root `delorun/release/production-keys.json` lists.
 * @param repository - the repository root.
 * @param release - the pinned release root; `RELEASE_ROOT` unless a spec supplies its own.
 * @returns the refused digests: the release root's first when it is set, then preview root 2's.
 * @throws {Error} when the registry cannot be read, as `readProductionKeysFile` throws.
 */
export function nightlyRefusedRoots(repository: string, release: PinnedRoot = RELEASE_ROOT): RefusedRoot[] {
  return productionRoots(repository, release)
}

/**
 * Why a `--root` file is not one a nightly is signed under: its digest is a refused root's.
 * @param roots - the `--root` files, each with the SHA-256 of its bytes.
 * @param refused - the refused digests, as {@link nightlyRefusedRoots} returns them.
 * @returns the refusal naming the first refused file, or undefined when none is refused.
 */
export function refusedRootProblem(roots: readonly { readonly path: string, readonly sha256: string }[], refused: readonly RefusedRoot[]): string | undefined {
  const found = refusedRootIn(roots, refused)
  return found === undefined ? undefined : `${found.path} is ${found.what} (SHA-256 ${found.sha256}); a nightly is signed under the nightly's own root only`
}

/**
 * The keys a nightly refuses, as {@link productionKeys} names them: every key the release root lists, once the key
 * ceremony sets it, and every key preview root 2 lists.
 * @param release - the pinned release root; `RELEASE_ROOT` unless a spec supplies its own.
 * @returns the refused key ids, the release root's first when it is set.
 */
export function nightlyRefusedKeys(release: PinnedRoot = RELEASE_ROOT): RefusedKey[] {
  return productionKeys(release)
}

/**
 * Why the `--root` files or the `--keys` keys are not ones a nightly is signed with: a root lists a refused key, in a
 * role, in its `keys` or in its `logEntryKeys`, or a signing key is one.
 * @param roots - the `--root` files, each read as root metadata without verifying it.
 * @param keys - the `--keys` signing key files, each with its key id.
 * @param refused - the refused key ids, as {@link nightlyRefusedKeys} returns them.
 * @returns the refusal, or undefined when no refused key appears.
 */
export function refusedKeyProblem(roots: readonly { readonly path: string, readonly metadata: RootMetadata }[], keys: readonly { readonly path: string, readonly keyid: string }[], refused: readonly RefusedKey[]): string | undefined {
  const found = refusedKeyIn(roots, keys, refused)
  if (found === undefined) return undefined
  return found.where === undefined
    ? `${found.path} is ${found.what} (key id ${found.keyid}); a nightly is signed with the nightly's own keys only`
    : `${found.path} lists ${found.what} (key id ${found.keyid}) in ${found.where}; a nightly is signed under the nightly's own root and keys only`
}

/**
 * What the command runs through, so a spec can stand in for git, the closure build, the log and the clearing of stale
 * closure build stages.
 */
export type NightlyDeps = Pick<CutDeps, 'repository' | 'run' | 'say' | 'now'> & {
  /** Remove stale closure build stages beside the fixed build root, as `clearStaleStages` does, and return the paths removed. */
  readonly clearStages: () => readonly string[]
  /** The root digests a nightly refuses, as {@link nightlyRefusedRoots} reads them; throws when they cannot be read. */
  readonly refusedRoots: () => readonly RefusedRoot[]
  /** The key ids a nightly refuses, as {@link nightlyRefusedKeys} returns them. */
  readonly refusedKeys: () => readonly RefusedKey[]
}

/** Why a cut stops before its first step, and what to do next. */
export interface StartRefusal {
  /** The refusal. */
  readonly reason: string
  /** What to check or run instead. */
  readonly next: string
}

/**
 * The refusals that come before a cut's first step: the signer state, the version rule, `--first`, the key and root
 * files, the refused roots and keys, the notes file and the channel's served roots. They read files and write nothing,
 * so `--dry-run` runs them too.
 * @param request - the request.
 * @param deps - where the refused roots and keys come from.
 * @returns the first refusal, or undefined when the cut may start.
 */
export function startRefusal(request: NightlyRequest, deps: Pick<NightlyDeps, 'refusedRoots' | 'refusedKeys'>): StartRefusal | undefined {
  const refuse = (reason: string, next: string): StartRefusal => ({ reason, next })
  let signedLast: string | undefined
  try {
    signedLast = stateRelease(request.state)
  } catch (error) {
    return refuse(`the timestamp signer's state ${request.state} does not read (${error instanceof Error ? error.message : String(error)}), so the release it last signed cannot be told`, 'check --state')
  }
  if (signedLast !== undefined && nightlyNumber(signedLast) === undefined) {
    return refuse(`the timestamp signer's state ${request.state} last signed ${signedLast}, which is not a nightly; the nightly's root, keys and state are never a preview's or a release candidate's`, 'pass the nightly signer\'s own --state, --keys and --root')
  }
  let unverified: UnverifiedNightly | undefined
  try {
    unverified = readUnverified(request.state)
  } catch (error) {
    return unreadableRecordRefusal(request.state, error)
  }
  if (unverified !== undefined) return unverifiedRefusal(unverified, request)
  let inFolder: string[]
  try {
    inFolder = knownVersions(request.channel)
  } catch (error) {
    return refuse(`the channel's timestamp.json does not read (${error instanceof Error ? error.message : String(error)}), so the newest nightly cannot be told`, 'check --channel')
  }
  const known = signedLast === undefined ? inFolder : [...new Set([...inFolder, signedLast])]
  const refusal = nightlyRefusal(request.version, known)
  if (refusal !== undefined) {
    const fromState = signedLast !== undefined && !inFolder.includes(signedLast) ? `; ${signedLast} is the release the timestamp signer's state ${request.state} last signed` : ''
    return refuse(`${refusal}${fromState}`, 'check --version, --channel and --state')
  }
  if (signedLast === undefined && !request.first) {
    return refuse(`the timestamp signer's state ${request.state} ${existsSync(request.state) ? 'records no timestamp yet' : 'does not exist'}, so it has signed nothing`, 'pass --first for the first nightly; every later nightly passes the state the earlier ones wrote')
  }
  if (request.first && signedLast !== undefined) return refuse(`--first is for the first nightly, but the timestamp signer's state ${request.state} last signed ${signedLast}`, 'leave --first out')
  if (request.first && inFolder.length > 0) return refuse(`--first is for the first nightly, but the channel folder holds ${inFolder.join(', ')}`, 'pass the state the earlier nightlies wrote, and leave --first out')
  for (const key of ['targets.pem', 'timestamp.pem']) if (!existsSync(join(request.keys, key))) return refuse(`${join(request.keys, key)} does not exist`, 'check --keys')
  for (const root of request.roots) if (!existsSync(root)) return refuse(`${root} does not exist`, 'check --root')
  let refusedRoots: readonly RefusedRoot[]
  try {
    refusedRoots = deps.refusedRoots()
  } catch (error) {
    return refuse(`the roots a nightly refuses cannot be read (${error instanceof Error ? error.message : String(error)})`, `restore ${PRODUCTION_KEYS_PATH} from the checkout`)
  }
  let rootDigests: Array<{ readonly path: string, readonly sha256: string }>
  try {
    rootDigests = request.roots.map(path => ({ path, sha256: createHash('sha256').update(readFileSync(path)).digest('hex') }))
  } catch (error) {
    return refuse(`a --root file does not read (${error instanceof Error ? error.message : String(error)})`, 'check --root')
  }
  const refusedRoot = refusedRootProblem(rootDigests, refusedRoots)
  if (refusedRoot !== undefined) return refuse(refusedRoot, 'pass the nightly root chain as --root, with the nightly\'s own --keys and --state')
  let rootFiles: Array<{ readonly path: string, readonly metadata: RootMetadata }>
  try {
    rootFiles = request.roots.map(path => ({ path, metadata: readEnvelope('root', readFileSync(path)).signed }))
  } catch (error) {
    return refuse(`a --root file does not read as a root (${error instanceof Error ? error.message : String(error)})`, 'check --root')
  }
  const keyFiles: Array<{ readonly path: string, readonly keyid: string }> = []
  for (const file of SIGNING_KEY_FILES) {
    const path = join(request.keys, file.name)
    if (!file.required && !existsSync(path)) continue
    try {
      keyFiles.push({ path, keyid: file.keyid(createPrivateKey(readFileSync(path))) })
    } catch (error) {
      return refuse(`${path} does not read as a signing key of its kind (${error instanceof Error ? error.message : String(error)})`, 'check --keys')
    }
  }
  const refusedKey = refusedKeyProblem(rootFiles, keyFiles, deps.refusedKeys())
  if (refusedKey !== undefined) return refuse(refusedKey, 'pass the nightly root chain as --root, with the nightly\'s own --keys and --state')
  if (request.notes !== undefined && !existsSync(request.notes)) return refuse(`${request.notes} does not exist`, 'check --notes')
  const foreign = foreignRoot(request.channel, request.roots)
  if (foreign !== undefined) return refuse(foreign, 'check --channel and --root; after a rotation pass the whole chain, oldest first')
  return undefined
}

/** How a finished cut ended. */
export interface NightlyOutcome {
  /** 0 done, 1 a step failed or refused. */
  readonly code: 0 | 1
  /** What the channel's verification found; present when it ran. */
  readonly verified?: VerifiedChannel
}

/**
 * Cut one nightly, holding the signer state's lock ({@link stateLockPath}) from before the first refusal to the end, so
 * a second cut, `--reverify` or nightly publish on the same state refuses while this one runs.
 * @param request - the request.
 * @param deps - what the command runs through.
 * @returns how it ended.
 */
export async function cutNightly(request: NightlyRequest, deps: NightlyDeps): Promise<NightlyOutcome> {
  let release: () => void
  try {
    release = holdStateLock(request.state)
  } catch (error) {
    deps.say(`cut-nightly: stopped before the first step: ${error instanceof Error ? error.message : String(error)}`)
    deps.say(`cut-nightly: next: ${STATE_LOCK_NEXT}`)
    return { code: 1 }
  }
  try {
    return await cutNightlyLocked(request, deps)
  } finally {
    release()
  }
}

/**
 * {@link cutNightly} with the signer state's lock held.
 * @param request - the cut.
 * @param deps - what it runs through.
 * @returns the outcome.
 */
async function cutNightlyLocked(request: NightlyRequest, deps: NightlyDeps): Promise<NightlyOutcome> {
  const { say } = deps
  const steps = nightlySteps(request)
  const tsx = join(deps.repository, 'node_modules/.bin/tsx')
  let stepNumber = 0
  function failed(reason: string, next: string): NightlyOutcome {
    say(`cut-nightly: stopped${stepNumber === 0 ? ' before the first step' : ` at step ${String(stepNumber)}`}: ${reason}`)
    say(`cut-nightly: next: ${next}`)
    return { code: 1 }
  }

  const refused = startRefusal(request, deps)
  if (refused !== undefined) return failed(refused.reason, refused.next)

  mkdirSync(request.work, { recursive: true })
  const logFile = join(request.work, `cut-nightly-${request.version}.log`)
  const command = (executable: string, args: readonly string[]): ReturnType<NightlyDeps['run']> => deps.run(executable, args, logFile)
  const begin = (id: NightlyStep['id']): number => {
    stepNumber = steps.findIndex(step => step.id === id) + 1
    say(`[${String(stepNumber)}/${String(steps.length)}] ${steps[stepNumber - 1]!.title} ...`)
    return deps.now()
  }
  const done = (started: number, note = ''): void => say(`[${String(stepNumber)}/${String(steps.length)}] done in ${took(deps.now() - started)}${note}`)
  say(`cut-nightly ${request.version}: log in ${logFile}`)

  let started = begin('tree')
  const resolved = (await command('git', ['rev-parse', '--verify', `${request.commit}^{commit}`])).stdout.trim()
  const head = (await command('git', ['rev-parse', 'HEAD'])).stdout.trim()
  if (resolved === '' || resolved !== head) return failed(`HEAD (${head}) is not ${request.commit}`, `check out ${request.commit} (detached) in a worktree and run again`)
  const dirty = (await command('git', ['status', '--porcelain', '--untracked-files=no'])).stdout.trim()
  if (dirty !== '') return failed(`tracked files are modified:\n${dirty}`, 'commit or revert them, then run again')
  const onBranch = await command('git', ['merge-base', '--is-ancestor', resolved, NIGHTLY_BRANCH])
  if (onBranch.status !== 0) return failed(`${request.commit} is not on ${NIGHTLY_BRANCH}; a nightly is cut from a commit on main`, 'git fetch origin main, check out a commit of it, and run again')
  // The build and the signing take the commit that was checked, so a branch name that moves meanwhile changes nothing.
  const checked = { ...request, commit: resolved }
  const notBuiltHere = await closuresFromRefusal(request, resolved)
  if (notBuiltHere !== undefined) return failed(notBuiltHere, `run again without --closures-from, which builds the closure at ${resolved}`)
  done(started)

  started = begin('probe')
  const probed = await command(tsx, probeArgs(request))
  for (const line of probed.stdout.trim().split('\n').filter(answer => answer.startsWith('probe-log:'))) say(`      ${line}`)
  if (probed.status !== 0) return failed('the log accepts none of the entry key types the root lists, so the nightly could not be logged', `read ${logFile}`)
  done(started)

  if (request.closuresFrom === undefined) {
    started = begin('clear-stages')
    try {
      const removed = deps.clearStages()
      done(started, removed.length === 0 ? ' (none)' : ` (${String(removed.length)} removed)`)
    } catch (error) {
      return failed(error instanceof Error ? error.message : String(error), 'wait for that build or stop it yourself, then run again')
    }
    started = begin('closure')
    const unbuilt = await buildNightlyClosure(checked, command, tsx, logFile)
    if (unbuilt !== undefined) return failed(unbuilt.reason, unbuilt.next)
    done(started)
  }

  started = begin('sign')
  // From before the signing until the verify step passes, the record says that the nightly may be in the channel
  // without having verified, to every later cut and nightly publish, which would otherwise find it the channel's latest
  // and report nothing new. Written first, it survives a cut that stops or is killed at any point after.
  const record = unverifiedPath(request.state)
  let notesSha256: string | null
  try {
    notesSha256 = request.notes === undefined ? null : sha256(readFileSync(request.notes))
  } catch (error) {
    return failed(`${request.notes ?? ''} does not read (${error instanceof Error ? error.message : String(error)}); nothing was signed, and the channel still serves what it served`, 'check --notes')
  }
  const before = channelState(request.channel, request.version)
  try {
    markUnverified(request.state, { version: request.version, commit: resolved, notesSha256, at: new Date(deps.now()).toISOString() })
  } catch (error) {
    return failed(`the record that ${request.version} is not verified yet could not be written to ${record} (${error instanceof Error ? error.message : String(error)}); nothing was signed, and the channel still serves what it served`, `make ${dirname(record)} writable, then run again`)
  }
  const signed = await command(tsx, nightlyReleaseArgs(checked))
  if (signed.status !== 0) {
    const logged = `read ${logFile}. If the entry reached the log (a checkpoint wait timed out), run log-release.ts with the same endpoints rather than submitting again`
    if (!sameChannel(before, channelState(request.channel, request.version))) {
      return failed(`signing or logging failed after the channel changed, so ${request.version} may be in the channel folder; it is recorded as not verified in ${record}`, `${logged}; then run cut-nightly.ts --reverify --version ${request.version}, and do not serve the channel until it passes`)
    }
    try {
      clearUnverified(request.state)
    } catch (error) {
      return failed(`signing or logging failed and the channel still serves what it served, but ${record} could not be removed (${error instanceof Error ? error.message : String(error)})`, `check the channel by hand: once it holds no ${request.version}, the owner may delete ${record}`)
    }
    return failed('signing or logging failed; the channel still serves what it served', `${logged}; otherwise run again at ${resolved} with --closures-from ${builtClosureDirectory(request)}, which signs the closure this command built and stamped`)
  }
  done(started)

  started = begin('verify')
  let verified: VerifiedChannel
  try {
    verified = verifyNightly(request, deps.now(), { commit: resolved, notesSha256 })
  } catch (error) {
    return failed(`${error instanceof Error ? error.message : String(error)}; ${request.version} is already in the channel folder, recorded as not verified in ${record}`, 'do not serve the channel; inspect it and the log, then run cut-nightly.ts --reverify')
  }
  try {
    clearUnverified(request.state)
  } catch (error) {
    return failed(`${request.version} verified, but ${record} could not be removed (${error instanceof Error ? error.message : String(error)})`, `run cut-nightly.ts --reverify --version ${request.version}, which removes it once the nightly verifies`)
  }
  done(started, ` (timestamp ${String(verified.timestampVersion)}${verified.notes === undefined ? ', no notes' : ', signed notes'}; also in the channel: ${verified.others.join(', ') || 'nothing'})`)
  printHandOff(request, say)
  return { code: 0, verified }
}

/**
 * The SHA-256 of some bytes, in hex.
 * @param bytes - the bytes.
 * @returns the digest.
 */
function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** What a signing changes in the channel folder: the nightly's release directory and the served timestamp. */
interface ChannelState {
  /** Whether the nightly's release directory exists. */
  readonly release: boolean
  /** The SHA-256 of `timestamp.json`, or `null` when there is none. */
  readonly timestamp: string | null
}

/**
 * Read what a signing changes in the channel folder.
 * @param channel - the channel folder.
 * @param version - the nightly being signed.
 * @returns the state; a timestamp that cannot be read counts as one that changed.
 */
function channelState(channel: string, version: string): ChannelState {
  const timestamp = join(channel, 'timestamp.json')
  let digest: string | null
  try {
    digest = existsSync(timestamp) ? sha256(readFileSync(timestamp)) : null
  } catch {
    digest = 'unreadable'
  }
  return { release: existsSync(join(channel, 'releases', 'download', `v${version}`)), timestamp: digest }
}

/**
 * Whether a signing left the channel folder as it was.
 * @param before - the state before it.
 * @param after - the state after it.
 * @returns true when neither the release directory nor the timestamp changed.
 */
function sameChannel(before: ChannelState, after: ChannelState): boolean {
  return before.timestamp !== 'unreadable' && after.timestamp !== 'unreadable' && before.release === after.release && before.timestamp === after.timestamp
}

/**
 * Verify a nightly the channel serves as a client does, with the checks the cut adds: the manifest signs the commit the
 * cut checked and exactly the notes the nightly was given, and the nightly before it is still in the channel.
 * @param request - the channel, the nightly and the root chain.
 * @param now - the time, in milliseconds.
 * @param expected - what the cut recorded before signing.
 * @param expected.commit - the commit the cut checked.
 * @param expected.notesSha256 - the SHA-256 of the notes the nightly was given, or `null` for none.
 * @returns what the channel's verification found.
 * @throws Error naming the first check that failed.
 */
function verifyNightly(request: Pick<NightlyRequest, 'channel' | 'version' | 'number' | 'roots'>, now: number, expected: Pick<UnverifiedNightly, 'commit' | 'notesSha256'>): VerifiedChannel {
  const { notesSha256 } = expected
  const verified = verifyChannel(request.channel, request.version, Math.floor(now / 1000), request.roots)
  if (verified.commit !== expected.commit) throw new Error(`the manifest signs commit ${verified.commit}, not ${expected.commit}, the commit the cut checked`)
  if ((verified.notes === undefined ? null : sha256(verified.notes)) !== notesSha256) throw new Error('the manifest does not sign the notes this nightly was given, and nothing else')
  const previous = `1.0.0-nightly.${String(request.number - 1)}`
  if (request.number > 1 && !verified.others.includes(previous)) throw new Error(`${previous} is no longer in the channel`)
  return verified
}

/** What `--reverify` takes: the nightly whose verify step did not pass, the channel, the signer state and the roots. */
export type ReverifyRequest = Pick<NightlyRequest, 'version' | 'number' | 'channel' | 'state' | 'roots'>

/**
 * Parse `--reverify --version <v> --channel <dir> --state <file> --root <file>...`.
 * @param argv - the arguments after the script.
 * @returns the request.
 * @throws Error naming the first wrong or missing flag.
 */
export function parseReverifyArgs(argv: readonly string[]): ReverifyRequest {
  const { values } = parseArgs({
    args: [...argv],
    strict: true,
    options: { 'reverify': { type: 'boolean' }, 'version': { type: 'string' }, 'channel': { type: 'string' }, 'state': { type: 'string' }, 'root': { type: 'string', multiple: true } },
  })
  const required = (name: 'version' | 'channel' | 'state'): string => {
    const value = values[name]
    if (value === undefined || value === '') throw new Error(`pass --${name}`)
    return value
  }
  const roots = values.root ?? []
  if (roots.length === 0 || roots.some(root => root === '')) throw new Error('pass --root')
  const version = required('version')
  const number = nightlyNumber(version)
  if (number === undefined) throw new Error(`--version ${version} is not a nightly such as 1.0.0-nightly.3`)
  return { version, number, channel: resolve(required('channel')), state: resolve(required('state')), roots: roots.map(root => resolve(root)) }
}

/**
 * Run the verify step again for the nightly the signer state records as not verified, and remove the record once it
 * passes. It signs, logs and builds nothing, and reads only the channel folder, the root files and the record. It holds
 * the signer state's lock ({@link stateLockPath}) while it runs, so it never removes the record of a cut that runs.
 * @param request - the request.
 * @param deps - where it prints and the clock.
 * @returns 0 when the nightly verified and the record is gone, 1 when it refused or the nightly still fails.
 */
export function reverifyNightly(request: ReverifyRequest, deps: Pick<NightlyDeps, 'say' | 'now'>): 0 | 1 {
  let release: () => void
  try {
    release = holdStateLock(request.state)
  } catch (error) {
    deps.say(`cut-nightly: stopped: ${error instanceof Error ? error.message : String(error)}`)
    deps.say(`cut-nightly: next: ${STATE_LOCK_NEXT}`)
    return 1
  }
  try {
    return reverifyNightlyLocked(request, deps)
  } finally {
    release()
  }
}

/**
 * {@link reverifyNightly} with the signer state's lock held.
 * @param request - the nightly to verify again.
 * @param deps - what it runs through.
 * @returns 0 when verified and the record removed, 1 otherwise.
 */
function reverifyNightlyLocked(request: ReverifyRequest, deps: Pick<NightlyDeps, 'say' | 'now'>): 0 | 1 {
  const stopped = (reason: string, next: string): 1 => {
    deps.say(`cut-nightly: stopped: ${reason}`)
    deps.say(`cut-nightly: next: ${next}`)
    return 1
  }
  let record: UnverifiedNightly | undefined
  try {
    record = readUnverified(request.state)
  } catch (error) {
    const refused = unreadableRecordRefusal(request.state, error)
    return stopped(refused.reason, refused.next)
  }
  if (record === undefined) return stopped(`no nightly is recorded as not verified beside ${request.state}`, 'check --state; a cut whose verify step passed leaves no record')
  if (record.version !== request.version) return stopped(`${unverifiedPath(request.state)} records ${record.version}, not ${request.version}`, `pass --version ${record.version}`)
  let verified: VerifiedChannel
  try {
    verified = verifyNightly(request, deps.now(), record)
  } catch (error) {
    return stopped(`${error instanceof Error ? error.message : String(error)}; ${request.version} stays recorded as not verified`, `do not serve the channel; inspect it and the log. If the channel holds no ${request.version} at all, a cut stopped before its signing put it there: check the channel by hand, and then the owner may delete ${unverifiedPath(request.state)}`)
  }
  try {
    clearUnverified(request.state)
  } catch (error) {
    return stopped(`${request.version} verified, but ${unverifiedPath(request.state)} could not be removed (${error instanceof Error ? error.message : String(error)})`, 'remove it once you have checked it names this nightly')
  }
  deps.say(`cut-nightly: ${request.version} at ${record.commit} verified (timestamp ${String(verified.timestampVersion)}; also in the channel: ${verified.others.join(', ') || 'nothing'}); ${unverifiedPath(request.state)} removed`)
  return 0
}

/**
 * Run the command.
 * @param argv - the arguments after the script.
 * @returns the exit code: 0 done (with `--dry-run`, the plan printed), 1 a step failed or refused, 2 a wrong command line.
 */
export async function main(argv: readonly string[]): Promise<number> {
  if (argv.includes('--reverify')) {
    let reverify: ReverifyRequest
    try {
      reverify = parseReverifyArgs(argv)
    } catch (error) {
      console.error(`cut-nightly: ${error instanceof Error ? error.message : String(error)}`)
      return 2
    }
    return reverifyNightly(reverify, { say: line => console.log(line), now: () => Date.now() })
  }
  let request: NightlyRequest
  try {
    request = parseNightlyArgs(argv)
  } catch (error) {
    console.error(`cut-nightly: ${error instanceof Error ? error.message : String(error)}`)
    return 2
  }
  const repository = repositoryRoot(process.cwd())
  const refusedRoots = (): RefusedRoot[] => nightlyRefusedRoots(repository)
  if (request.dryRun) {
    const refused = startRefusal(request, { refusedRoots, refusedKeys: nightlyRefusedKeys })
    if (refused !== undefined) {
      console.log(`cut-nightly: refused before the first step: ${refused.reason}`)
      console.log(`cut-nightly: next: ${refused.next}`)
      return 1
    }
    printNightlyPlan(request, line => console.log(line))
    return 0
  }
  const outcome = await cutNightly(request, {
    repository,
    run: (command, args, logFile) => runLogged(command, args, logFile, repository),
    say: line => console.log(line),
    now: () => Date.now(),
    clearStages: () => clearStaleStages(readRecipe().closure.buildRoot),
    refusedRoots,
    refusedKeys: nightlyRefusedKeys,
  })
  return outcome.code
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2))
}
