/**
 * The nightly job's two phases on throwaway keys, a stand-in log and a scratch nightly channel. The build phase picks
 * the newest commit whose checks passed, writes the notes, builds and smokes the closure and hands it off without
 * contacting the log; the publish phase checks the hand-off and runs the real cut, which signs and logs into the
 * channel. A new commit produces the next nightly with its notes and flags, nothing new only re-signs the timestamp,
 * every refusal of a release hand-off re-signs a due timestamp and signs nothing new, a hand-off that is not what the
 * build wrote is refused, and a failed isolation check stops either phase before it signs.
 *
 * Git, GitHub's check runs and labels, the closure build and the installed smoke are stood in: git answers from a
 * scripted history of `main`, the stand-in build writes a fixture closure where `build-closure.ts` would, and the smoke
 * is recorded. The cut runs in this process with the same stand-in git, and runs the real `local-release.ts` and log
 * probe against the stand-in log. The build account and the signer are one user here, so the build's closed signer
 * directory and the signer's key directory are two scratch directories.
 */
import { execFile } from 'node:child_process'
import { createHash, createPrivateKey } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, type TestContext } from 'vitest'
import { builderNeedles, currentBuilder } from '@delorun/release-formats/gate/home-paths'
import { publicKeyEntry } from '@delorun/release-formats/sign/envelope'
import { readEnvelope } from '@delorun/release-formats/sign/schemas'
import { createRecord } from '../../src/closure/build-root.ts'
import { cutNightly, nightlyRefusedKeys, nightlyRefusedRoots, parseNightlyArgs, type NightlyDeps, type RefusedKey } from '../../scripts/cut-nightly.ts'
import type { RunResult } from '../../scripts/cut-rc.ts'
import { resignChannel } from '../../scripts/local-channel.ts'
import { buildPhase, EXIT_INSTALL, HANDOFF_FILE, handoffText, NOTES_FILE, parseNightlyJobArgs, publishPhase, readHandoff, RESIGN_DUE_SECONDS, type BuildRequest, type Handoff, type JobDeps, type PublishRequest } from '../../scripts/nightly.ts'
import type { AccountView } from '../../scripts/runner-isolation.ts'
import { REPO, scratch } from '../support.ts'
import { closedSigner, signerView } from './job-views.ts'
import { readRecord, recordPath, reverify, writeRecord } from './nightly-record.ts'
import { fixtureClosure, keyFile, serveLog, trust, type Trust } from './support.ts'

/** Whether this process's Node path, which the fixture closure names, holds the building user's home or user name. */
const FIXTURE_NAMES_BUILDER = builderNeedles(currentBuilder()).some(needle => Buffer.from(process.execPath).includes(needle.bytes))

/** A path the security-core list holds, under its "Sign-in and device approval" entry. */
const SECURITY_CORE_FILE = 'delorun/packages/home-auth/src/session.ts'

const LOCKFILE = 'lockfileVersion: \'9.0\'\n\npackages:\n\n  semver@7.8.5:\n    resolution: {integrity: sha512-x}\n'

/** One commit of the scripted `main`. */
interface Commit {
  readonly sha: string
  readonly subject: string
  /** The files it changed; none by default. */
  readonly files?: readonly string[]
  /** The lockfile after it; the parent's by default. */
  readonly lockfile?: string
}

/**
 * A commit of the scripted `main`.
 * @param sha - a real commit of this repository, because the signing step resolves it and reads its ledger.
 * @param subject - its subject line.
 * @param change - what it changed.
 * @returns the commit.
 */
function commit(sha: string, subject: string, change: Omit<Commit, 'sha' | 'subject'> = {}): Commit {
  return { sha, subject, ...change }
}

/** What a phase is given besides its request. */
interface PhaseOptions {
  /** The view the isolation check sees; the one that passes by default. */
  readonly view?: AccountView
  /** The installed smoke's exit status; 0 by default. */
  readonly smoke?: number
  /** Shake's exit status, the scenarios its report lists and its other fields; 0 and one passing scenario by default. */
  readonly shake?: { readonly status: number, readonly scenarios: readonly unknown[], readonly report?: Record<string, unknown> }
  /** Flags added to the command line. */
  readonly extra?: readonly string[]
  /** Seconds the phase's clock runs ahead of this process's; 0 by default. */
  readonly later?: number
  /** The key ids publish refuses to sign with; the real list by default. */
  readonly refusedKeys?: readonly RefusedKey[]
  /** The exit status a cut that published reports instead of 0, as a cut that published and then failed its verify step would. */
  readonly cutExit?: number
  /** Runs once the cut's signing step put the nightly in the channel, before its verify step. */
  readonly cutAfterSign?: () => void
}

/** A scratch nightly channel, a scripted `main`, and the two phases of the job over them. */
interface Job {
  readonly channel: string
  readonly keys: string
  readonly handoff: string
  readonly buildWork: string
  /** The scratch folder of shake's derived releases. */
  readonly shakeReleases: string
  readonly publishWork: string
  readonly trusted: Trust
  /** The build account's view, which passes the runner check unless a case changes it. */
  readonly builderView: (overrides?: Partial<AccountView>) => AccountView
  readonly log: { readonly submit: string, readonly checkpoint: string, readonly tiles: string }
  /** Four real commits of this repository, `HEAD` and its first-parent ancestors, oldest first, for the scripted `main`. */
  readonly commits: readonly string[]
  /** The scripted `main`, oldest first; a case pushes to it. */
  readonly history: Commit[]
  /** The pull requests that carry the `security` label. */
  readonly labelled: Set<number>
  /** Every line the phases printed. */
  readonly lines: string[]
  /** Every command a phase ran, as `[phase, script, ...args]`; the cut's own commands are in `cutRan`. */
  readonly ran: string[][]
  /** The scripts the cut ran, by the end of their path. */
  readonly cutRan: string[]
  /** How many times the timestamp was re-signed. */
  resigned: number
  /** Answers git gives, by subcommand, in place of the scripted ones; a case sets and clears them. */
  readonly gitAnswers: Map<string, RunResult>
  /** The lockfile each phase's clone was installed from; the first commit's at the start. */
  readonly installed: { build: string, publish: string }
  build(options?: PhaseOptions): Promise<number>
  publish(options?: PhaseOptions): Promise<number>
}

/**
 * Make a scratch nightly channel with a test nightly root and keys, and a scripted `main` holding one commit.
 * @param test - the running test.
 * @returns the job.
 */
async function job(test: TestContext): Promise<Job> {
  const directory = scratch(test, 'delorun-nightly-job-')
  const trusted = trust()
  const served = await serveLog(test, trusted)
  const keys = join(directory, 'keys')
  mkdirSync(keys, { mode: 0o700 })
  keyFile(keys, 'targets.pem', trusted.keys.targets)
  keyFile(keys, 'timestamp.pem', trusted.keys.timestamp)
  const root = join(keys, '1.root.json')
  writeFileSync(root, trusted.root)
  const closed = closedSigner(test, directory)
  const [channel, handoff, buildWork, publishWork] = ['channel', 'handoff', 'build-work', 'publish-work'].map(name => join(directory, name)) as [string, string, string, string]
  // Shake's derived releases, which the build removes around each shake run; a scratch folder, not the clone's cache.
  const shakeReleases = join(directory, 'shake-releases')
  // The scripted history follows real first-parent ancestry, so `local-release.ts` can resolve each commit it signs.
  const commits = (await new Promise<string>((done, failed) => execFile('git', ['rev-list', '--first-parent', '--max-count=4', 'HEAD'], { cwd: REPO }, (error, stdout) => error === null ? done(stdout) : failed(error)))).trim().split('\n').reverse()
  expect(commits, 'four first-parent commits of HEAD; the spec needs a clone with that much history').toHaveLength(4)
  const history: Commit[] = [commit(commits[0]!, 'feat: the first change (#300)')]
  const labelled = new Set<number>()
  const [lines, ran, cutRan] = [[] as string[], [] as string[][], [] as string[]]
  const index = (revision: string): number => history.findIndex(entry => entry.sha === (revision === 'origin/main' ? history.at(-1)!.sha : revision))
  const lockfileAt = (at: number): string => history.slice(0, at + 1).reverse().find(entry => entry.lockfile !== undefined)?.lockfile ?? LOCKFILE
  const answer = (stdout: string, status = 0): RunResult => ({ status, stdout })

  const gitAnswers = new Map<string, RunResult>()
  // Git as the job's clone answers it, from the scripted history.
  const git = async (args: readonly string[]): Promise<RunResult> => {
    const given = gitAnswers.get(args[0]!)
    if (given !== undefined) return given
    if (args[0] === 'rev-list') return answer(`${history.map(entry => entry.sha).reverse().join('\n')}\n`)
    if (args[0] === 'merge-base') {
      const [ancestor, descendant] = [index(args[2]!), index(args[3]!)]
      return answer('', ancestor >= 0 && descendant >= 0 && ancestor <= descendant ? 0 : 1)
    }
    if (args[0] === 'log') {
      const [from, to] = args.at(-1)!.split('..') as [string, string]
      return answer(history.slice(index(from) + 1, index(to) + 1).map(entry => `${entry.sha}\t${entry.subject}\n`).join(''))
    }
    if (args[0] === 'diff') return answer((history[index(args.at(-1)!)]!.files ?? []).map(file => `${file}\n`).join(''))
    if (args[0] === 'show' && args[1] === '--no-patch') return answer('2026-11-29T00:00:00+00:00\n')
    if (args[0] === 'show') {
      const [revision, path] = args[1]!.split(':') as [string, string]
      const at = revision.endsWith('^1') ? index(revision.slice(0, -2)) - 1 : index(revision)
      if (path === 'delorun/security-core.yml') return answer(readFileSync(join(REPO, path), 'utf8'))
      if (path === 'pnpm-lock.yaml') return answer(lockfileAt(at))
      return answer('', 128)
    }
    // fetch, status, checkout and the cut's rev-parse of the commit it was given
    return answer(args[0] === 'rev-parse' ? `${args[1]!}\n` : '')
  }

  // The cut's own commands: git stood in, the closure build refused, and the signing and log probe run for real.
  // The publish phase running now sets it from its options.
  let cutAfterSign: (() => void) | undefined
  const cutRun = (command: string, args: readonly string[], logFile: string): Promise<RunResult> => new Promise((done) => {
    appendFileSync(logFile, `$ ${command} ${args.join(' ')}\n`)
    if (command === 'git') {
      void git(args).then(done)
      return
    }
    cutRan.push(args[0]!.split('/').at(-1)!)
    if (args[0]!.endsWith('build-closure.ts')) {
      done({ status: 1, stdout: '' })
      return
    }
    const signing = args[0]!.endsWith('local-release.ts') && FIXTURE_NAMES_BUILDER ? [...args, '--allow-builder-paths'] : args
    execFile(command, [...signing], { cwd: REPO, env: { ...process.env, CI: '' } }, (error, stdout, stderr) => {
      appendFileSync(logFile, stdout + stderr)
      if (error === null && args[0]!.endsWith('local-release.ts')) cutAfterSign?.()
      done({ status: error === null ? 0 : typeof error.code === 'number' ? error.code : null, stdout })
    })
  })

  const checkedOut = { build: history[0]!.sha, publish: history[0]!.sha }
  const passingShake: NonNullable<PhaseOptions['shake']> = { status: 0, scenarios: [{ id: 'restart-keeps-chats', outcome: 'passed' }] }
  const deps = (phase: 'build' | 'publish', view: AccountView, smoke: number, later: number, refusedKeys: () => readonly RefusedKey[] = nightlyRefusedKeys, cutExit?: number, shake: NonNullable<PhaseOptions['shake']> = passingShake): JobDeps => ({
    repository: REPO,
    shakeReleases,
    // A checkout is recorded among the phase's commands, so a case sees what ran before and after it.
    git: (args) => {
      if (args[0] === 'checkout') {
        checkedOut[phase] = args.at(-1)!
        ran.push([phase, 'checkout', args.at(-1)!])
      }
      return git(args)
    },
    run: async (command, args, logFile) => {
      appendFileSync(logFile, `$ ${command} ${args.join(' ')}\n`)
      if (command === 'pnpm') {
        ran.push([phase, 'pnpm', ...args])
        state.installed[phase] = lockfileAt(index(checkedOut[phase]))
        return answer('')
      }
      const script = args[0]!.split('/').at(-1)!
      ran.push([phase, script, ...args.slice(1)])
      const flag = (name: string): string => args[args.indexOf(name) + 1]!
      if (script === 'build-closure.ts') {
        mkdirSync(flag('--out'), { recursive: true })
        await fixtureClosure(test, flag('--version'), { entrySuffix: `// ${flag('--commit')}\n` })(flag('--out'))
        return answer('')
      }
      if (script === 'local-smoke.ts') return answer('', smoke)
      // Shake writes its report where it is told, then exits with its status.
      if (script === 'run.ts' && args[0] === 'delorun/apps/shake/src/run.ts') {
        // Shake derives a release from the closure it was given, and keeps a commit's own base closure beside it.
        mkdirSync(join(shakeReleases, 'from-0123456789abcdef'), { recursive: true })
        mkdirSync(join(shakeReleases, 'a'.repeat(40)), { recursive: true })
        writeFileSync(flag('--report'), JSON.stringify({ schema: 1, ...shake.report, scenarios: shake.scenarios }))
        return answer('', shake.status)
      }
      if (script === 'cut-nightly.ts') {
        // The commit the cut checks out is the one it was given: HEAD answers it.
        const checked = flag('--commit')
        const cutDeps: NightlyDeps = {
          repository: REPO,
          say: line => lines.push(`cut: ${line}`),
          now: () => Date.now(),
          clearStages: () => [],
          refusedRoots: () => nightlyRefusedRoots(REPO),
          refusedKeys: nightlyRefusedKeys,
          run: (cutCommand, cutArgs, cutLog) => cutCommand === 'git' && cutArgs[0] === 'rev-parse' ? Promise.resolve(answer(`${checked}\n`)) : cutRun(cutCommand, cutArgs, cutLog),
        }
        const { code } = await cutNightly(parseNightlyArgs(args.slice(1)), cutDeps)
        return answer('', code === 0 && cutExit !== undefined ? cutExit : code)
      }
      return answer('', 127)
    },
    view: () => view,
    checkRuns: async () => [{ id: 1, name: 'gates', status: 'completed', conclusion: 'success' }],
    labelled: async () => labelled,
    clearStages: () => [],
    refusedRoots: () => nightlyRefusedRoots(REPO),
    refusedKeys,
    installedLockfile: () => Buffer.from(state.installed[phase]),
    resign: (request) => {
      state.resigned++
      return resignChannel(request)
    },
    say: line => lines.push(line),
    now: () => Date.now() + later * 1000,
  })

  const log = { submit: served.endpoints.submit, checkpoint: served.endpoints.checkpoint, tiles: served.endpoints.tiles }
  const state: Job = {
    channel,
    keys,
    handoff,
    buildWork,
    shakeReleases,
    publishWork,
    trusted,
    commits,
    builderView: closed.view,
    log,
    history,
    labelled,
    lines,
    ran,
    cutRan,
    resigned: 0,
    gitAnswers,
    installed: { build: LOCKFILE, publish: LOCKFILE },
    build: (options = {}) => {
      const request = parseNightlyJobArgs(['build', '--channel', channel, '--work', buildWork, '--handoff', handoff, '--signer-dir', closed.keys, '--repository', 'example/delorun', '--required-check', 'gates', ...options.extra ?? []]) as BuildRequest
      return buildPhase(request, deps('build', options.view ?? closed.view(), options.smoke ?? 0, options.later ?? 0, undefined, undefined, options.shake))
    },
    publish: (options = {}) => {
      cutAfterSign = options.cutAfterSign
      const request = parseNightlyJobArgs([
        'publish', '--handoff', handoff, '--channel', channel, '--root', root, '--keys', keys, '--state', join(keys, 'state.json'), '--work', publishWork, '--signer-dir', keys,
        '--log-submit', log.submit, '--log-checkpoint', log.checkpoint, '--log-tiles', log.tiles, '--log-poll-seconds', '0',
        ...existsSync(join(keys, 'state.json')) ? [] : ['--first'], ...options.extra ?? [],
      ]) as PublishRequest
      return publishPhase(request, deps('publish', options.view ?? signerView(keys), 0, options.later ?? 0, options.refusedKeys === undefined ? undefined : () => options.refusedKeys!, options.cutExit))
    },
  }
  return state
}

/**
 * The versions a channel folder holds.
 * @param channel - the channel folder.
 * @returns them, without the leading `v`, in name order.
 */
function released(channel: string): string[] {
  const directory = join(channel, 'releases', 'download')
  return existsSync(directory) ? readdirSync(directory).map(name => name.slice(1)).sort() : []
}

/**
 * The version of a channel's timestamp.
 * @param channel - the channel folder.
 * @returns the version.
 */
function timestampVersion(channel: string): number {
  return readEnvelope('timestamp', readFileSync(join(channel, 'timestamp.json'))).signed.version
}

/**
 * The scripts a phase ran.
 * @param run - the job.
 * @param phase - the phase.
 * @returns each script's file name, in order.
 */
function scripts(run: Job, phase: 'build' | 'publish'): string[] {
  return run.ran.filter(entry => entry[0] === phase).map(entry => entry[1]!)
}

/**
 * Rewrite a hand-off's record, as the build account could.
 * @param run - the job.
 * @param change - the fields to change.
 */
function rewriteRecord(run: Job, change: Partial<Handoff>): void {
  writeFileSync(join(run.handoff, HANDOFF_FILE), handoffText({ ...readHandoff(run.handoff), ...change }))
}

/**
 * The files under a directory that hold some bytes.
 * @param directory - the directory.
 * @param bytes - the bytes.
 * @returns their paths.
 */
function holding(directory: string, bytes: Buffer): string[] {
  return existsSync(directory) ? readdirSync(directory, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name)).filter(path => readFileSync(path).includes(bytes)) : []
}

/**
 * Make a FIFO.
 * @param path - where.
 * @returns when it is made.
 */
function fifo(path: string): Promise<void> {
  return new Promise((done, failed) => execFile('mkfifo', [path], { timeout: 10_000 }, error => error === null ? done() : failed(error)))
}

describe.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('the nightly job', () => {
  it('hands off and publishes the first nightly, then the next with its notes and flags, then only re-signs when nothing is new', async (test) => {
    const run = await job(test)
    const [first] = run.history as [Commit]
    /** The scripts a phase ran from this point on. */
    const from = (): ((phase: 'build' | 'publish') => string[]) => {
      const mark = run.ran.length
      return phase => run.ran.slice(mark).filter(entry => entry[0] === phase).map(entry => entry[1]!)
    }

    // The first nightly: built and smoked with no previous release, handed off, and nothing logged or published.
    expect(await run.build(), run.lines.join('\n')).toBe(0)
    expect(readHandoff(run.handoff)).toEqual({ kind: 'release', version: '1.0.0-nightly.1', commit: first.sha, previous: null, platforms: ['linux-x64'] })
    expect(readFileSync(join(run.handoff, NOTES_FILE), 'utf8')).toBe(`Delorun 1.0.0-nightly.1, built at ${first.sha}.\nThe first nightly: there is no earlier nightly to list changes since.\n`)
    expect(scripts(run, 'build')).toEqual(['checkout', 'build-closure.ts', 'local-smoke.ts', 'run.ts'])
    // The closure is built and stamped at the full commit id, as the cut builds it at its resolved commit.
    expect(first.sha).toMatch(/^[0-9a-f]{40}$/u)
    const built = run.ran.find(entry => entry[1] === 'build-closure.ts')!
    expect(built[built.indexOf('--commit') + 1]).toBe(first.sha)
    expect(JSON.parse(readFileSync(join(run.handoff, 'closure-1.0.0-nightly.1.built.json'), 'utf8'))).toMatchObject({ version: '1.0.0-nightly.1', commit: first.sha })
    expect(run.ran.find(entry => entry[1] === 'local-smoke.ts')).not.toContain('--previous-closure')
    expect(run.trusted.log.submitted).toEqual([])
    expect(existsSync(run.channel)).toBe(false)

    // Publishing checks out the commit and runs the cut alone, with the log flags exactly as given; it builds and smokes nothing.
    expect(await run.publish(), run.lines.join('\n')).toBe(0)
    expect(scripts(run, 'publish')).toEqual(['checkout', 'cut-nightly.ts'])
    const cutArgs = run.ran.find(entry => entry[1] === 'cut-nightly.ts')!
    for (const [flag, value] of [['--log-submit', run.log.submit], ['--log-checkpoint', run.log.checkpoint], ['--log-tiles', run.log.tiles]] as const) {
      expect(cutArgs.filter(arg => arg === flag)).toHaveLength(1)
      expect(cutArgs[cutArgs.indexOf(flag) + 1]).toBe(value)
    }
    expect(cutArgs).toContain('--closures-from')
    expect(run.cutRan).not.toContain('build-closure.ts')
    expect(released(run.channel)).toEqual(['1.0.0-nightly.1'])
    expect(run.trusted.log.submitted.length).toBeGreaterThan(0)

    // Two merges: one plain, one touching the security core, adding a dependency and labelled security.
    const plain = commit(run.commits[1]!, 'docs: a clearer page (#301)', { files: ['docs/page.md'] })
    const lockfile = `${LOCKFILE}\n  left-pad@1.3.0:\n    resolution: {integrity: sha512-y}\n`
    const flagged = commit(run.commits[2]!, 'feat: sign-in (#302)', { files: [SECURITY_CORE_FILE, 'pnpm-lock.yaml'], lockfile })
    run.history.push(plain, flagged)
    run.labelled.add(302)
    const expectedNotes = [
      `Delorun 1.0.0-nightly.2, built at ${flagged.sha}.`,
      `Merged since 1.0.0-nightly.1 (${first.sha.slice(0, 12)}): 2 changes, 1 flagged.`,
      '',
      '- #301 docs: a clearer page (#301)',
      '- #302 feat: sign-in (#302)',
      '  ! security core: Sign-in and device approval',
      '  ! new third-party dependencies: left-pad',
      '  ! labelled security',
      '',
    ].join('\n')

    // A dry run prints the version, the commit and the notes, and builds, signs, logs and writes nothing.
    const [handoffBefore, logBefore, ranBefore, linesBefore] = [readFileSync(join(run.handoff, HANDOFF_FILE)), run.trusted.log.submitted.length, run.ran.length, run.lines.length]
    expect(await run.build({ extra: ['--dry-run'] })).toBe(0)
    const printed = run.lines.slice(linesBefore).join('\n')
    expect(printed).toContain(`nightly build: 1.0.0-nightly.2 at ${flagged.sha}, after 1.0.0-nightly.1 at ${first.sha}`)
    expect(printed).toContain(expectedNotes.trimEnd().split('\n').map(line => `  ${line}`).join('\n'))
    expect(run.ran.length).toBe(ranBefore)
    expect(readFileSync(join(run.handoff, HANDOFF_FILE))).toEqual(handoffBefore)
    expect(run.trusted.log.submitted.length).toBe(logBefore)
    expect(released(run.channel)).toEqual(['1.0.0-nightly.1'])

    // The next nightly: the build installs the changed lockfile after the checkout, its smoke updates from the last
    // hand-off's closure, and its notes carry the flags.
    let since = from()
    expect(await run.build(), run.lines.join('\n')).toBe(0)
    expect(since('build')).toEqual(['checkout', 'pnpm', 'build-closure.ts', 'local-smoke.ts', 'run.ts'])
    expect(run.ran.find(entry => entry[1] === 'pnpm')).toEqual(['build', 'pnpm', 'install', '--frozen-lockfile'])
    expect(readHandoff(run.handoff)).toEqual({ kind: 'release', version: '1.0.0-nightly.2', commit: flagged.sha, previous: { version: '1.0.0-nightly.1', commit: first.sha }, platforms: ['linux-x64'] })
    expect(readFileSync(join(run.handoff, NOTES_FILE), 'utf8')).toBe(expectedNotes)
    const smoke = run.ran.filter(entry => entry[1] === 'local-smoke.ts').at(-1)!
    expect(smoke[smoke.indexOf('--previous-version') + 1]).toBe('1.0.0-nightly.1')
    expect(smoke[smoke.indexOf('--previous-closure') + 1]).toBe(join(run.handoff, 'closure-1.0.0-nightly.1'))
    expect(run.trusted.log.submitted.length).toBe(logBefore)

    // The signer's clone was installed from the old lockfile: publish signs nothing new and never installs. The
    // timestamp, signed moments ago, is not yet due, and the exit code says the owner has a step to take.
    since = from()
    const linesAtRefusal = run.lines.length
    expect(await run.publish()).toBe(EXIT_INSTALL)
    expect(since('publish')).toEqual([])
    expect(run.lines.slice(linesAtRefusal)).toEqual([
      `nightly publish: refused: the signer's clone was installed from another lockfile than ${flagged.sha}'s, and publish never installs beside the key, so it signs nothing new`,
      expect.stringMatching(new RegExp(String.raw`^nightly publish: the timestamp is \d+\.\d h old, not yet due for re-signing \(at ${(RESIGN_DUE_SECONDS / 3600).toFixed(1).replace('.', String.raw`\.`)} h\)$`, 'u')),
      `nightly publish: owner: in the signer's clone, run git checkout --detach ${flagged.sha} && pnpm install --frozen-lockfile (with its scripts), then run publish again`,
    ])
    expect(run.resigned).toBe(0)
    expect(released(run.channel)).toEqual(['1.0.0-nightly.1'])
    expect(run.trusted.log.submitted.length).toBe(logBefore)

    // Once the owner has installed the commit's lockfile in the signer's clone, publish signs the next nightly.
    run.installed.publish = lockfile
    since = from()
    expect(await run.publish(), run.lines.join('\n')).toBe(0)
    expect(since('publish')).toEqual(['checkout', 'cut-nightly.ts'])
    expect(released(run.channel)).toEqual(['1.0.0-nightly.1', '1.0.0-nightly.2'])
    const releaseDirectory = join(run.channel, 'releases', 'download', 'v1.0.0-nightly.2')
    expect(readFileSync(join(releaseDirectory, 'delorun-1.0.0-nightly.2.notes.txt'), 'utf8')).toBe(expectedNotes)
    expect(readEnvelope('manifest', readFileSync(join(releaseDirectory, 'delorun-1.0.0-nightly.2.manifest.json'))).signed.source.commit).toBe(flagged.sha)
    // The signer copied the closure 0600; the channel serves it readable once the stamp check passed.
    expect(statSync(join(releaseDirectory, 'delorun-1.0.0-nightly.2-linux-x64.tar.gz')).mode & 0o777).toBe(0o644)
    expect(existsSync(join(run.publishWork, 'closure-1.0.0-nightly.2'))).toBe(false)

    // Nothing new: the build hands off nothing new, and the publish only re-signs the timestamp once it is due.
    const [timestamp, logAfter] = [timestampVersion(run.channel), run.trusted.log.submitted.length]
    since = from()
    expect(await run.build(), run.lines.join('\n')).toBe(0)
    expect(readHandoff(run.handoff)).toMatchObject({ kind: 'nothing-new', version: '1.0.0-nightly.2', commit: flagged.sha })
    expect(existsSync(join(run.handoff, 'closure-1.0.0-nightly.2')), 'the closure the next smoke updates from is carried along').toBe(true)
    expect(await run.publish({ later: 13 * 3600 }), run.lines.join('\n')).toBe(0)
    expect(run.lines.at(-1)).toMatch(/^nightly publish: nothing new since 1\.0\.0-nightly\.2; re-signed the timestamp \(version \d+, expires /u)
    expect(await run.publish({ later: 13 * 3600 }), run.lines.join('\n')).toBe(0)
    expect(run.lines.at(-1)).toMatch(/^nightly publish: nothing new since 1\.0\.0-nightly\.2; the timestamp is \d+\.\d h old, not yet due for re-signing/u)
    expect(since('build')).toEqual([])
    expect(since('publish')).toEqual([])
    expect(run.resigned).toBe(1)
    expect(timestampVersion(run.channel)).toBe(timestamp + 1)
    expect(released(run.channel)).toEqual(['1.0.0-nightly.1', '1.0.0-nightly.2'])
    expect(run.trusted.log.submitted.length).toBe(logAfter)

    // A lockfile change the signer's clone has not installed, with the timestamp due: publish re-signs it, signs
    // nothing new and exits with the install code.
    const later = commit(run.commits[3]!, 'feat: another dependency (#303)', { files: ['pnpm-lock.yaml'], lockfile: `${lockfile}\n  is-odd@3.0.1:\n    resolution: {integrity: sha512-z}\n` })
    run.history.push(later)
    expect(await run.build(), run.lines.join('\n')).toBe(0)
    expect(readHandoff(run.handoff)).toMatchObject({ kind: 'release', version: '1.0.0-nightly.3', commit: later.sha })
    since = from()
    expect(await run.publish({ later: 26 * 3600 })).toBe(EXIT_INSTALL)
    expect(since('publish')).toEqual([])
    expect(run.lines.at(-2)).toMatch(/^nightly publish: re-signed the timestamp \(version \d+, expires /u)
    expect(run.lines.at(-1)).toBe(`nightly publish: owner: in the signer's clone, run git checkout --detach ${later.sha} && pnpm install --frozen-lockfile (with its scripts), then run publish again`)
    expect(run.resigned).toBe(2)
    expect(timestampVersion(run.channel)).toBe(timestamp + 2)
    expect(released(run.channel)).toEqual(['1.0.0-nightly.1', '1.0.0-nightly.2'])
    expect(run.trusted.log.submitted.length).toBe(logAfter)
  })

  it('refuses a hand-off whose stamp or record names another commit, and signs and logs nothing', async (test) => {
    const run = await job(test)
    const [first] = run.history as [Commit]
    // Any other commit id: the refusal comes before anything resolves it.
    const other = createHash('sha1').update('another commit').digest('hex')
    expect(await run.build(), run.lines.join('\n')).toBe(0)
    const [stamp, record] = [join(run.handoff, 'closure-1.0.0-nightly.1.built.json'), join(run.handoff, HANDOFF_FILE)]
    const [stampText, recordText] = [readFileSync(stamp, 'utf8'), readFileSync(record, 'utf8')]

    writeFileSync(stamp, stampText.replace(first.sha, other))
    expect(await run.publish()).toBe(1)
    expect(run.lines.join('\n')).toContain(`was built at ${other}, not at the checked commit ${first.sha}`)

    writeFileSync(stamp, stampText)
    writeFileSync(record, recordText.replace(first.sha, other))
    expect(await run.publish()).toBe(1)
    expect(run.lines.join('\n')).toContain(`was built at ${first.sha}, not at the checked commit ${other}`)

    expect(scripts(run, 'publish')).toEqual([])
    expect(run.trusted.log.submitted).toEqual([])
    expect(existsSync(run.channel)).toBe(false)
  })

  it('stops before signing when the isolation check fails, in either phase', async (test) => {
    const run = await job(test)
    expect(await run.build({ view: run.builderView({ sudo: () => 'rights' }) })).toBe(1)
    expect(run.lines.join('\n')).toContain('nightly build: refused: this account reaches the signer\'s files')
    expect(run.ran).toEqual([])
    expect(existsSync(run.handoff)).toBe(false)

    expect(await run.build(), run.lines.join('\n')).toBe(0)
    expect(await run.publish({ view: signerView(run.keys, { ownerOf: () => 0 }) })).toBe(1)
    expect(run.lines.join('\n')).toContain('nightly publish: refused: the signer\'s directories are not this account\'s own')
    expect(scripts(run, 'publish')).toEqual([])
    expect(run.resigned).toBe(0)
    expect(run.trusted.log.submitted).toEqual([])
    expect(existsSync(run.channel)).toBe(false)
  })

  it('shake-nightly: runs shake\'s nightly set on the built closure after the smoke, and hands nothing off when a scenario fails, naming it and its step', async (test) => {
    const run = await job(test)
    const failing = { status: 1, scenarios: [
      { id: 'restart-keeps-chats', outcome: 'failed', failure: { step: 'list the chats after the restart', message: 'Expected 2 chats\nreceived 1' } },
      { id: 'other', outcome: 'passed' },
    ] }
    expect(await run.build({ shake: failing })).toBe(1)
    const shake = run.ran.find(entry => entry[1] === 'run.ts')!
    expect(shake.slice(2, 6)).toEqual(['--set', 'nightly', '--closure', join(`${run.handoff}.partial`, 'closure-1.0.0-nightly.1')])
    const text = run.lines.join('\n')
    expect(text).toContain('nightly build: shake: restart-keeps-chats failed at step "list the chats after the restart": Expected 2 chats')
    expect(text).not.toContain('other failed')
    expect(text).toContain('shake\'s nightly set failed on 1.0.0-nightly.1, so nothing is handed off')
    expect(existsSync(run.handoff)).toBe(false)
    expect(existsSync(`${run.handoff}.partial`)).toBe(false)
    // The release shake derived from this closure is removed; a commit's own base closure is not.
    expect(readdirSync(run.shakeReleases)).toEqual(['a'.repeat(40)])
  })

  it('shake-nightly-harness: names the harness step that stopped shake, its text made printable and short, and hands nothing off', async (test) => {
    const run = await job(test)
    const long = `channel \u001b[2J${'x'.repeat(400)}\nsecond line`
    expect(await run.build({ shake: { status: 2, scenarios: [], report: { status: 'error', error: { step: 'sign the release into the local channel', message: long } } } })).toBe(1)
    const line = run.lines.find(each => each.startsWith('nightly build: shake: the harness stopped at step "sign the release into the local channel": channel ?[2J'))
    expect(line).toBeDefined()
    expect(line).not.toContain('\u001b')
    expect(line).not.toContain('second line')
    expect(line!.endsWith('…')).toBe(true)
    expect(run.lines.join('\n')).toContain('shake\'s nightly set failed on 1.0.0-nightly.1, so nothing is handed off')
    expect(existsSync(run.handoff)).toBe(false)
  })

  it('shake-nightly-skip: skips shake with one line when the closure carries no linux-x64 build, and still hands off', async (test) => {
    const run = await job(test)
    expect(await run.build({ extra: ['--platform', 'darwin-arm64'] })).toBe(0)
    expect(scripts(run, 'build')).not.toContain('run.ts')
    expect(run.lines).toContain('nightly build: shake skipped: it installs the linux-x64 build, and this closure carries darwin-arm64')
    expect(readHandoff(run.handoff).platforms).toEqual(['darwin-arm64'])
  })

  it('hands nothing off when the installed smoke fails, and keeps the last hand-off', async (test) => {
    const run = await job(test)
    expect(await run.build({ smoke: 1 })).toBe(1)
    expect(run.lines.join('\n')).toContain('the installed smoke of 1.0.0-nightly.1 failed, so nothing is handed off')
    expect(existsSync(run.handoff)).toBe(false)
    expect(existsSync(`${run.handoff}.partial`)).toBe(false)
    expect(await run.publish()).toBe(1)
    expect(run.lines.join('\n')).toContain(`nightly publish: refused: ${run.handoff} does not exist`)
    expect(run.trusted.log.submitted).toEqual([])
  })

  it('re-signs a due timestamp on every refusal of a release hand-off, and signs nothing new', async (test) => {
    const run = await job(test)
    const [first] = run.history as [Commit]
    expect(await run.build(), run.lines.join('\n')).toBe(0)
    expect(await run.publish(), run.lines.join('\n')).toBe(0)
    const next = commit(run.commits[1]!, 'docs: a clearer page (#301)', { files: ['docs/page.md'] })
    run.history.push(next)
    expect(await run.build(), run.lines.join('\n')).toBe(0)
    expect(readHandoff(run.handoff)).toMatchObject({ kind: 'release', version: '1.0.0-nightly.2', commit: next.sha })
    const [record, stamp, closure] = [join(run.handoff, HANDOFF_FILE), join(run.handoff, 'closure-1.0.0-nightly.2.built.json'), join(run.handoff, 'closure-1.0.0-nightly.2')]
    const [recordText, archive] = [readFileSync(record), join(closure, 'delorun-1.0.0-nightly.2-linux-x64.tar.gz')]
    const archiveBytes = readFileSync(archive)
    const [timestamp, logBefore] = [timestampVersion(run.channel), run.trusted.log.submitted.length]
    const dead = 'http://127.0.0.1:1/api/v2/'
    const other = createHash('sha1').update('another commit').digest('hex')

    // Each case breaks one thing, publishes 13 hours after the last re-signing, and puts the thing back.
    const cases: { readonly what: string, readonly reason: string, readonly cut?: true, readonly extra?: readonly string[], readonly change: () => void | Promise<void>, readonly undo: () => void }[] = [
      { what: 'the release log is out', reason: 'nightly publish: refused: cut-nightly.ts stopped (exit 1)', cut: true, extra: ['--log-submit', `${dead}log/entries`, '--log-checkpoint', `${dead}checkpoint`, '--log-tiles', dead], change: () => undefined, undo: () => undefined },
      { what: 'git fetch fails', reason: 'nightly publish: refused: git fetch origin main failed: fatal: unable to access origin', change: () => run.gitAnswers.set('fetch', { status: 128, stdout: 'fatal: unable to access origin\n' }), undo: () => run.gitAnswers.clear() },
      { what: 'the signer\'s clone is modified', reason: 'nightly publish: refused: the clone\'s tracked files are modified', change: () => run.gitAnswers.set('status', { status: 0, stdout: ' M package.json\n' }), undo: () => run.gitAnswers.clear() },
      { what: 'the commit left main', reason: `nightly publish: refused: ${next.sha} is not on main`, change: () => void run.history.pop(), undo: () => void run.history.push(next) },
      { what: 'the latest nightly is not an ancestor of the commit', reason: `nightly publish: refused: the channel's latest nightly, 1.0.0-nightly.1, was built at ${first.sha}, which is not an ancestor of ${next.sha}`, change: () => void run.history.reverse(), undo: () => void run.history.reverse() },
      { what: 'the record is not a hand-off', reason: `nightly publish: refused: ${record} is not a nightly hand-off`, change: () => writeFileSync(record, '{"schema":"delorun.nightly-handoff/1"}\n'), undo: () => writeFileSync(record, recordText) },
      { what: 'the version is not the channel\'s next', reason: 'nightly publish: refused: the hand-off is 1.0.0-nightly.3, but the channel\'s next nightly is 1.0.0-nightly.2', change: () => rewriteRecord(run, { version: '1.0.0-nightly.3' }), undo: () => writeFileSync(record, recordText) },
      { what: 'the previous nightly is not the channel\'s latest', reason: `nightly publish: refused: the hand-off was built after 1.0.0-nightly.1 at ${other}, but the channel's latest nightly is 1.0.0-nightly.1 at ${first.sha}`, change: () => rewriteRecord(run, { previous: { version: '1.0.0-nightly.1', commit: other } }), undo: () => writeFileSync(record, recordText) },
      { what: 'nothing new names another commit than the latest nightly\'s', reason: `nightly publish: refused: the hand-off says nothing is new after 1.0.0-nightly.1 at ${other}, but the channel's latest nightly is 1.0.0-nightly.1 at ${first.sha}`, change: () => rewriteRecord(run, { kind: 'nothing-new', version: '1.0.0-nightly.1', commit: other }), undo: () => writeFileSync(record, recordText) },
      { what: 'the closure holds a file the stamp does not list', reason: 'extra.txt is not in the stamp', change: () => writeFileSync(join(closure, 'extra.txt'), 'more\n'), undo: () => rmSync(join(closure, 'extra.txt')) },
      { what: 'the closure lacks a file the stamp lists', reason: 'delorun-1.0.0-nightly.2-linux-x64.tar.gz is missing', change: () => rmSync(archive), undo: () => writeFileSync(archive, archiveBytes) },
      { what: 'the closure holds a FIFO', reason: 'pipe is not a regular file; a hand-off holds regular files only', change: () => fifo(join(closure, 'pipe')), undo: () => rmSync(join(closure, 'pipe')) },
      { what: 'the stamp is gone', reason: `${stamp} cannot be opened (ENOENT)`, change: () => rmSync(stamp), undo: () => undefined },
      { what: 'a nightly the channel serves did not pass its verify step', reason: `nightly publish: refused: 1.0.0-nightly.1 at ${first.sha} has not passed its verify step since a cut began signing it`, change: () => writeRecord(join(run.keys, 'state.json'), { version: '1.0.0-nightly.1', commit: first.sha }), undo: () => rmSync(recordPath(join(run.keys, 'state.json'))) },
      { what: 'the record of a nightly not verified does not read', reason: `nightly publish: refused: the record of a nightly not yet verified, ${recordPath(join(run.keys, 'state.json'))}, does not read`, change: () => writeFileSync(recordPath(join(run.keys, 'state.json')), '{"schema":"delorun.nightly-unverified/1"}\n'), undo: () => rmSync(recordPath(join(run.keys, 'state.json'))) },
    ]
    for (const [index, entry] of cases.entries()) {
      await entry.change()
      const [linesBefore, ranBefore] = [run.lines.length, run.ran.length]
      expect(await run.publish({ later: (index + 1) * 13 * 3600, ...entry.extra === undefined ? {} : { extra: entry.extra } }), `${entry.what}:\n${run.lines.slice(linesBefore).join('\n')}`).toBe(1)
      const printed = run.lines.slice(linesBefore)
      expect(printed.join('\n'), entry.what).toContain(entry.reason)
      expect(printed.at(-1), entry.what).toMatch(/^nightly publish: re-signed the timestamp \(version \d+, expires /u)
      expect(run.resigned, entry.what).toBe(index + 1)
      expect(timestampVersion(run.channel), entry.what).toBe(timestamp + index + 1)
      expect(run.ran.slice(ranBefore).filter(ran => ran[1] === 'cut-nightly.ts'), entry.what).toHaveLength(entry.cut === true ? 1 : 0)
      entry.undo()
    }
    expect(released(run.channel)).toEqual(['1.0.0-nightly.1'])
    expect(run.trusted.log.submitted.length).toBe(logBefore)
  })

  it('re-signs nothing after a cut that published and then stopped, because the channel\'s latest nightly changed', async (test) => {
    const run = await job(test)
    const [first] = run.history as [Commit]
    expect(await run.build(), run.lines.join('\n')).toBe(0)
    expect(await run.publish(), run.lines.join('\n')).toBe(0)
    run.history.push(commit(run.commits[1]!, 'docs: a clearer page (#301)', { files: ['docs/page.md'] }))
    expect(await run.build(), run.lines.join('\n')).toBe(0)
    const linesBefore = run.lines.length
    // The timestamp would be due 13 hours on, had the cut not just signed a new one with the release.
    expect(await run.publish({ later: 13 * 3600, cutExit: 1 })).toBe(1)
    expect(released(run.channel)).toEqual(['1.0.0-nightly.1', '1.0.0-nightly.2'])
    expect(run.lines.slice(linesBefore).slice(-3)).toEqual([
      'nightly publish: refused: cut-nightly.ts stopped (exit 1)',
      expect.stringMatching(/^nightly publish: next: read its lines above and /u),
      `nightly publish: the channel's latest nightly is no longer 1.0.0-nightly.1 at ${first.sha}, so this run re-signs nothing`,
    ])
    expect(run.resigned).toBe(0)
  })

  it('refuses, never reports nothing new, while the channel serves a nightly whose verify step did not pass, until it is verified again', async (test) => {
    const run = await job(test)
    const state = join(run.keys, 'state.json')
    const roots = ['--root', join(run.keys, '1.root.json')]
    expect(await run.build(), run.lines.join('\n')).toBe(0)
    expect(await run.publish(), run.lines.join('\n')).toBe(0)
    const second = commit(run.commits[1]!, 'docs: a clearer page (#301)', { files: ['docs/page.md'] })
    run.history.push(second)
    expect(await run.build(), run.lines.join('\n')).toBe(0)
    // The cut signs .2 into the channel, then its verify step finds .1 gone.
    const first = join(run.channel, 'releases', 'download', 'v1.0.0-nightly.1')
    const kept = join(run.keys, '..', 'nightly-1-kept')
    expect(await run.publish({ cutAfterSign: () => renameSync(first, kept) })).toBe(1)
    expect(run.lines.join('\n')).toContain('1.0.0-nightly.1 is no longer in the channel; 1.0.0-nightly.2 is already in the channel folder, recorded as not verified')
    expect(readRecord(state)).toMatchObject({ version: '1.0.0-nightly.2', commit: second.sha })
    renameSync(kept, first)
    // The build cannot read the record beside the signer state, so its nothing-new line says where the answer is.
    expect(await run.build(), run.lines.join('\n')).toBe(0)
    expect(run.lines.at(-1)).toMatch(/^nightly build: nothing new since 1\.0\.0-nightly\.2 at [0-9a-f]{40}; .*, unless the latest nightly is recorded as not verified beside the signer state: the publish phase then refuses, and its lines say so$/u)

    // The channel's latest nightly is now the hand-off's commit, which once read as nothing new. The refusal goes on to
    // the timestamp, as every refusal does; the case above shows it re-signs one that is due.
    const ranBefore = run.ran.length
    let linesBefore = run.lines.length
    expect(await run.publish()).toBe(1)
    expect(run.ran.slice(ranBefore)).toEqual([])
    expect(run.lines.slice(linesBefore)).toEqual([
      `nightly publish: refused: 1.0.0-nightly.2 at ${second.sha} has not passed its verify step since a cut began signing it at ${readRecord(state)!.at}, so no later nightly is cut or reported as nothing new`,
      `nightly publish: next: run its verify step again: tsx delorun/apps/release/scripts/cut-nightly.ts --reverify --version 1.0.0-nightly.2 --channel ${run.channel} --state ${state} ${roots.join(' ')}; while it fails, do not serve the channel, and inspect it and the log`,
      expect.stringMatching(/^nightly publish: the timestamp is \d+\.\d h old, not yet due for re-signing/u),
    ])
    expect(run.resigned).toBe(0)
    expect(released(run.channel)).toEqual(['1.0.0-nightly.1', '1.0.0-nightly.2'])

    // A later commit's hand-off is refused the same way, and no cut runs.
    run.history.push(commit(run.commits[2]!, 'fix: a smaller fix (#302)', { files: ['delorun/apps/cli/src/start.ts'] }))
    expect(await run.build(), run.lines.join('\n')).toBe(0)
    linesBefore = run.lines.length
    expect(await run.publish()).toBe(1)
    expect(run.lines[linesBefore]).toMatch(/^nightly publish: refused: 1\.0\.0-nightly\.2 at [0-9a-f]{40} has not passed its verify step/u)
    expect(run.cutRan.filter(script => script === 'local-release.ts')).toHaveLength(2)

    // Verified again, the record is gone, and the next publish cuts .3.
    const again = await reverify({ version: '1.0.0-nightly.2', channel: run.channel, state, roots: [join(run.keys, '1.root.json')] })
    expect(again.code, again.lines.join('\n')).toBe(0)
    expect(existsSync(recordPath(state))).toBe(false)
    expect(await run.publish(), run.lines.join('\n')).toBe(0)
    expect(released(run.channel)).toEqual(['1.0.0-nightly.1', '1.0.0-nightly.2', '1.0.0-nightly.3'])
  })

  it('refuses to re-sign with a refused key, and re-signs nothing', async (test) => {
    const run = await job(test)
    expect(await run.build(), run.lines.join('\n')).toBe(0)
    expect(await run.publish(), run.lines.join('\n')).toBe(0)
    expect(await run.build(), run.lines.join('\n')).toBe(0)
    expect(readHandoff(run.handoff)).toMatchObject({ kind: 'nothing-new' })
    const timestamp = timestampVersion(run.channel)
    const { keyid } = publicKeyEntry(createPrivateKey(readFileSync(join(run.keys, 'timestamp.pem'))))
    expect(await run.publish({ later: 13 * 3600, refusedKeys: [{ keyid, what: 'a timestamp key of root 2' }] })).toBe(1)
    expect(run.lines.join('\n')).toContain(`nightly publish: refused: ${join(run.keys, 'timestamp.pem')} is a timestamp key of root 2 (key id ${keyid}); a nightly is signed with the nightly's own keys only`)
    expect(run.resigned).toBe(0)
    expect(timestampVersion(run.channel)).toBe(timestamp)
  })

  it('refuses while another publish holds the lock, and touches nothing', async (test) => {
    const run = await job(test)
    expect(await run.build(), run.lines.join('\n')).toBe(0)
    mkdirSync(run.publishWork, { mode: 0o700 })
    const lock = join(run.publishWork, 'nightly-publish.lock')
    createRecord(lock)
    expect(await run.publish()).toBe(1)
    expect(run.lines.join('\n')).toContain(`nightly publish: refused: ${lock} names process ${String(process.pid)}, which runs: another run of this phase holds the work directory`)
    expect(readdirSync(run.publishWork)).toEqual(['nightly-publish.lock'])
    expect(scripts(run, 'publish')).toEqual([])
    expect(existsSync(run.channel)).toBe(false)
  })

  it('refuses to re-sign while a cut run by hand holds the signer state\'s lock, and re-signs once it is free', async (test) => {
    const run = await job(test)
    expect(await run.build(), run.lines.join('\n')).toBe(0)
    expect(await run.publish(), run.lines.join('\n')).toBe(0)
    expect(await run.build(), run.lines.join('\n')).toBe(0)
    expect(readHandoff(run.handoff)).toMatchObject({ kind: 'nothing-new' })
    // A cut by hand holds the lock beside --state: its own work directory is not publish's, its signer state is.
    const lock = `${join(run.keys, 'state.json')}.lock`
    createRecord(lock)
    const timestamp = timestampVersion(run.channel)
    const before = run.lines.length
    expect(await run.publish({ later: 13 * 3600 }), run.lines.join('\n')).toBe(1)
    expect(run.lines.slice(before).join('\n')).toContain(`nightly publish: refused: ${lock} names process ${String(process.pid)}, which runs: another cut, --reverify or nightly publish holds the signer state, so this run re-signs nothing`)
    expect(run.resigned).toBe(0)
    expect(timestampVersion(run.channel)).toBe(timestamp)
    expect(readFileSync(lock, 'utf8')).toBe(`${String(process.pid)}\n`)
    rmSync(lock)
    expect(await run.publish({ later: 13 * 3600 }), run.lines.join('\n')).toBe(0)
    expect(run.resigned).toBe(1)
    expect(timestampVersion(run.channel)).toBe(timestamp + 1)
    expect(existsSync(lock)).toBe(false)
  })

  it('refuses a build whose commit does not descend from the latest nightly', async (test) => {
    const run = await job(test)
    const [first] = run.history as [Commit]
    expect(await run.build(), run.lines.join('\n')).toBe(0)
    expect(await run.publish(), run.lines.join('\n')).toBe(0)
    const rewritten = commit(run.commits[1]!, 'feat: a history without the first nightly (#304)')
    run.history.splice(0, run.history.length, rewritten)
    const handoffBefore = readFileSync(join(run.handoff, HANDOFF_FILE))
    expect(await run.build()).toBe(1)
    expect(run.lines.join('\n')).toContain(`nightly build: refused: the channel's latest nightly, 1.0.0-nightly.1, was built at ${first.sha}, which is not an ancestor of ${rewritten.sha} on main`)
    expect(scripts(run, 'build')).toEqual(['checkout', 'build-closure.ts', 'local-smoke.ts', 'run.ts'])
    expect(readFileSync(join(run.handoff, HANDOFF_FILE))).toEqual(handoffBefore)
  })

  it('copies no key into the signer\'s work directory, whatever the hand-off links to', async (test) => {
    const run = await job(test)
    expect(await run.build(), run.lines.join('\n')).toBe(0)
    const closure = join(run.handoff, 'closure-1.0.0-nightly.1')
    const key = readFileSync(join(run.keys, 'targets.pem'))
    for (const name of readdirSync(closure)) {
      rmSync(join(closure, name))
      symlinkSync(join(run.keys, 'targets.pem'), join(closure, name))
    }
    expect(await run.publish()).toBe(1)
    expect(run.lines.join('\n')).toContain('is a link; a hand-off holds regular files only')
    expect(holding(run.publishWork, key)).toEqual([])
    expect(scripts(run, 'publish')).toEqual([])
  })
})
