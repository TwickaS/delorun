/**
 * Cuts the next nightly in one command: checks the version against the nightly channel folder, checks the tree, builds
 * the runtime closure, signs and logs the release into the nightly channel with `local-release.ts`, and verifies the
 * channel as a client does. See "Cutting a nightly" in `delorun/apps/release/README.md`.
 *
 * `tsx delorun/apps/release/scripts/cut-nightly.ts --version 1.0.0-nightly.<n> --channel <dir> --state <signer state file> --keys <dir>
 * --root <root file>... --commit <sha> [--notes <file>] [--summary <text>] [--work <dir>] [--closures-from <dir>]
 * [--artifacts build|existing] [--platform <platform>]... [--log-submit <url> --log-checkpoint <url> --log-tiles <url>]
 * [--log-poll-seconds <n>] [--allow-builder-paths] [--dry-run]`
 *
 * A nightly is `1.0.0-nightly.<n>`, with `<n>` from 1, rising by one and never used twice, because a signed version is
 * never signed again. The command reads the highest `<n>` in the channel folder, from its release directories and
 * from the release its `timestamp.json` names, and refuses any `--version` but the next: a repeat, a gap, a first
 * nightly that is not `.1`, and every version that is not a nightly, a preview or a release candidate included. It
 * refuses a channel folder that holds or serves anything but nightlies, and one whose `root/` holds a root file that
 * is not one of the `--root` files, so the nightly channel is a folder of its own, signed under its own root. A number
 * whose release directory and timestamp are both gone is not remembered here; the timestamp signer's state then
 * refuses a lower version, and the release log keeps every entry. The channel is not a third channel name: a launcher built with `npm-launcher/src/build.ts --root
 * <nightly root> --channel-origin <nightly origin>` fetches only from that origin and trusts only that root.
 *
 * `--commit` must be `HEAD`, with clean tracked files, and an ancestor of `origin/main`: a nightly starts from a commit
 * on `main`, with no release pull request, no changelog entry and no tag. `--notes` is a plain-text notes file that the
 * manifest signs as `notes`, as `local-release.ts --notes` takes it; without it the manifest has none.
 *
 * `--root`, `--keys`, `--state`, `--work`, `--closures-from`, `--artifacts`, `--platform`, the log endpoints and
 * `--allow-builder-paths` are `cut-rc.ts`'s, except that `--artifacts` is `build` by default, because every nightly is
 * written to the public log. Before anything is built, `probe-log.ts` asks the log which entry key types it accepts.
 *
 * The command never tags, pushes, serves the channel or touches an installed home. It exits 0 when the nightly is in
 * the channel, 1 when a step failed or refused, and 2 for a wrong command line. `--dry-run` prints the plan and runs
 * nothing.
 *
 * @module cut-nightly
 */
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { RUNTIME_PLATFORMS, type RuntimePlatform } from '@delorun/contract-release-manifest'
import { readEnvelope } from '@delorun/release-formats/sign/schemas'
import { repositoryRoot } from '@delorun/tools/src/git.ts'
import { readRecipe } from '../src/closure/config.ts'
import { clearStaleStages, closureDirectory, localReleaseArgs, probeArgs, PUBLIC_LOG, releasedVersions, runLogged, took, verifyChannel, type CutDeps, type VerifiedChannel } from './cut-rc.ts'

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
  /** `build-closure.ts`'s artifact source. */
  readonly artifacts: 'build' | 'existing'
  /** Whether signing may take closure files that name the building user's paths (`--allow-builder-paths`). */
  readonly allowBuilderPaths: boolean
  /** The platforms to carry. */
  readonly platforms: readonly RuntimePlatform[]
  /** The release log endpoints. */
  readonly log: { readonly submit: string, readonly checkpoint: string, readonly tiles: string }
  /** Seconds between checkpoint polls. */
  readonly logPollSeconds: string
  /** Print the plan and run nothing. */
  readonly dryRun: boolean
}

/**
 * Parse the command line.
 * @param argv - the arguments after the script.
 * @returns the request.
 * @throws Error naming the first wrong or missing flag; a `--version` that is not a nightly is one.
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
      'dry-run': { type: 'boolean', default: false },
    },
  })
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
  if (values.artifacts !== 'build' && values.artifacts !== 'existing') throw new Error(`--artifacts is build or existing, not ${values.artifacts}`)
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
    artifacts: values.artifacts,
    allowBuilderPaths: values['allow-builder-paths'],
    platforms,
    log: { submit: values['log-submit'], checkpoint: values['log-checkpoint'], tiles: values['log-tiles'] },
    logPollSeconds: values['log-poll-seconds'],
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
function buildArgs(request: NightlyRequest): string[] {
  return ['delorun/apps/release/src/build-closure.ts', '--version', request.version, '--commit', request.commit, '--out', closureDirectory(request), '--cache', join(request.work, 'cache'), '--artifacts', request.artifacts, ...request.platforms.flatMap(platform => ['--platform', platform])]
}

/**
 * The arguments of the signing step for `tsx`.
 * @param request - the request.
 * @returns the arguments of `local-release.ts`.
 */
export function nightlyReleaseArgs(request: NightlyRequest): string[] {
  return localReleaseArgs({ ...request, highlights: request.notes })
}

/**
 * The plan for a request.
 * @param request - the request.
 * @returns the steps in order; the clearing and building steps only without `--closures-from`.
 */
export function nightlySteps(request: NightlyRequest): NightlyStep[] {
  const tsx = 'node_modules/.bin/tsx'
  return [
    { id: 'tree', title: `check a clean tracked tree at ${request.commit}, a commit on ${NIGHTLY_BRANCH}`, commands: [`git rev-parse --verify ${request.commit}^{commit}`, 'git rev-parse HEAD', 'git status --porcelain --untracked-files=no', `git merge-base --is-ancestor ${request.commit} ${NIGHTLY_BRANCH}`] },
    { id: 'probe', title: `ask ${request.log.submit} which entry key types it accepts`, commands: [`${tsx} ${probeArgs(request).join(' ')}`] },
    ...request.closuresFrom === undefined
      ? [
          { id: 'clear-stages', title: 'clear stale closure build stages', commands: ['remove stale build stages beside the build root, and a build-root lock whose process no longer runs'] } as const,
          { id: 'closure', title: 'build the runtime closure', commands: [`${tsx} ${buildArgs(request).join(' ')}`] } as const,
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

/** What the command runs through, so a spec can stand in for git, the closure build and the log. */
export type NightlyDeps = Pick<CutDeps, 'repository' | 'run' | 'say' | 'now'>

/** How a finished cut ended. */
export interface NightlyOutcome {
  /** 0 done, 1 a step failed or refused. */
  readonly code: 0 | 1
  /** What the channel's verification found; present when it ran. */
  readonly verified?: VerifiedChannel
}

/**
 * Cut one nightly.
 * @param request - the request.
 * @param deps - what the command runs through.
 * @returns how it ended.
 */
export async function cutNightly(request: NightlyRequest, deps: NightlyDeps): Promise<NightlyOutcome> {
  const { say } = deps
  const steps = nightlySteps(request)
  const tsx = join(deps.repository, 'node_modules/.bin/tsx')
  let stepNumber = 0
  function failed(reason: string, next: string): NightlyOutcome {
    say(`cut-nightly: stopped${stepNumber === 0 ? ' before the first step' : ` at step ${String(stepNumber)}`}: ${reason}`)
    say(`cut-nightly: next: ${next}`)
    return { code: 1 }
  }

  let known: string[]
  try {
    known = knownVersions(request.channel)
  } catch (error) {
    return failed(`the channel's timestamp.json does not read (${error instanceof Error ? error.message : String(error)}), so the newest nightly cannot be told`, 'check --channel')
  }
  const refusal = nightlyRefusal(request.version, known)
  if (refusal !== undefined) return failed(refusal, 'check --version and --channel')
  for (const key of ['targets.pem', 'timestamp.pem']) if (!existsSync(join(request.keys, key))) return failed(`${join(request.keys, key)} does not exist`, 'check --keys')
  for (const root of request.roots) if (!existsSync(root)) return failed(`${root} does not exist`, 'check --root')
  if (request.notes !== undefined && !existsSync(request.notes)) return failed(`${request.notes} does not exist`, 'check --notes')
  const foreign = foreignRoot(request.channel, request.roots)
  if (foreign !== undefined) return failed(foreign, 'check --channel and --root; after a rotation pass the whole chain, oldest first')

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
  done(started)

  started = begin('probe')
  const probed = await command(tsx, probeArgs(request))
  for (const line of probed.stdout.trim().split('\n').filter(answer => answer.startsWith('probe-log:'))) say(`      ${line}`)
  if (probed.status !== 0) return failed('the log accepts none of the entry key types the root lists, so the nightly could not be logged', `read ${logFile}`)
  done(started)

  if (request.closuresFrom === undefined) {
    started = begin('clear-stages')
    try {
      const removed = clearStaleStages(readRecipe().closure.buildRoot)
      done(started, removed.length === 0 ? ' (none)' : ` (${String(removed.length)} removed)`)
    } catch (error) {
      return failed(error instanceof Error ? error.message : String(error), 'wait for that build or stop it yourself, then run again')
    }
    started = begin('closure')
    const built = await command(tsx, buildArgs(checked))
    if (built.status !== 0) return failed('the closure build failed', `read ${logFile}; after a fix run again (the build starts clean)`)
    done(started)
  }

  started = begin('sign')
  const signed = await command(tsx, nightlyReleaseArgs(checked))
  if (signed.status !== 0) {
    return failed('signing or logging failed; the channel still serves what it served', `read ${logFile}. If the entry reached the log (a checkpoint wait timed out), run log-release.ts with the same endpoints rather than submitting again; otherwise run again with --closures-from ${closureDirectory(request)}`)
  }
  done(started)

  started = begin('verify')
  let verified: VerifiedChannel
  try {
    verified = verifyChannel(request.channel, request.version, Math.floor(deps.now() / 1000), request.roots)
    if (request.notes === undefined ? verified.notes !== undefined : verified.notes?.equals(readFileSync(request.notes)) !== true) throw new Error('the manifest does not sign the notes this nightly was given, and nothing else')
    const previous = `1.0.0-nightly.${String(request.number - 1)}`
    if (request.number > 1 && !verified.others.includes(previous)) throw new Error(`${previous} is no longer in the channel`)
  } catch (error) {
    return failed(`${error instanceof Error ? error.message : String(error)}; ${request.version} is already in the channel folder`, 'do not serve the channel; inspect it and the log')
  }
  done(started, ` (timestamp ${String(verified.timestampVersion)}${verified.notes === undefined ? ', no notes' : ', signed notes'}; also in the channel: ${verified.others.join(', ') || 'nothing'})`)
  printHandOff(request, say)
  return { code: 0, verified }
}

/**
 * Run the command.
 * @param argv - the arguments after the script.
 * @returns the exit code: 0 done, 1 a step failed or refused, 2 a wrong command line.
 */
export async function main(argv: readonly string[]): Promise<number> {
  let request: NightlyRequest
  try {
    request = parseNightlyArgs(argv)
  } catch (error) {
    console.error(`cut-nightly: ${error instanceof Error ? error.message : String(error)}`)
    return 2
  }
  if (request.dryRun) {
    printNightlyPlan(request, line => console.log(line))
    return 0
  }
  const repository = repositoryRoot(process.cwd())
  const outcome = await cutNightly(request, {
    repository,
    run: (command, args, logFile) => runLogged(command, args, logFile, repository),
    say: line => console.log(line),
    now: () => Date.now(),
  })
  return outcome.code
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2))
}
