/**
 * The nightly job's two phases on throwaway keys, a stand-in log and a scratch nightly channel. The build phase picks
 * the newest commit whose checks passed, writes the notes, builds and smokes the closure and hands it off without
 * contacting the log; the publish phase checks the hand-off and runs the real cut, which signs and logs into the
 * channel. A new commit produces the next nightly with its notes and flags, nothing new only re-signs the timestamp, a
 * hand-off whose stamp names another commit is refused, and a failed isolation check stops either phase before it signs.
 *
 * Git, GitHub's check runs and labels, the closure build and the installed smoke are stood in: git answers from a
 * scripted history of `main`, the stand-in build writes a fixture closure where `build-closure.ts` would, and the smoke
 * is recorded. The cut runs in this process with the same stand-in git, and runs the real `local-release.ts` and log
 * probe against the stand-in log. The build account and the signer are one user here, so the build's closed signer
 * directory and the signer's key directory are two scratch directories.
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, type TestContext } from 'vitest'
import { builderNeedles, currentBuilder } from '@delorun/release-formats/gate/home-paths'
import { readEnvelope } from '@delorun/release-formats/sign/schemas'
import { cutNightly, nightlyRefusedKeys, nightlyRefusedRoots, parseNightlyArgs, type NightlyDeps } from '../../scripts/cut-nightly.ts'
import type { RunResult } from '../../scripts/cut-rc.ts'
import { resignChannel } from '../../scripts/local-channel.ts'
import { buildPhase, EXIT_INSTALL, HANDOFF_FILE, NOTES_FILE, parseNightlyJobArgs, publishPhase, readHandoff, RESIGN_DUE_SECONDS, type BuildRequest, type JobDeps, type PublishRequest } from '../../scripts/nightly.ts'
import type { AccountView } from '../../scripts/runner-isolation.ts'
import { REPO, scratch } from '../support.ts'
import { closedSigner, signerView } from './job-views.ts'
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
  /** Flags added to the command line. */
  readonly extra?: readonly string[]
  /** Seconds the phase's clock runs ahead of this process's; 0 by default. */
  readonly later?: number
}

/** A scratch nightly channel, a scripted `main`, and the two phases of the job over them. */
interface Job {
  readonly channel: string
  readonly keys: string
  readonly handoff: string
  readonly buildWork: string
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
  // The scripted history follows real first-parent ancestry, so `local-release.ts` can resolve each commit it signs.
  const commits = (await new Promise<string>((done, failed) => execFile('git', ['rev-list', '--first-parent', '--max-count=4', 'HEAD'], { cwd: REPO }, (error, stdout) => error === null ? done(stdout) : failed(error)))).trim().split('\n').reverse()
  expect(commits, 'four first-parent commits of HEAD; the spec needs a clone with that much history').toHaveLength(4)
  const history: Commit[] = [commit(commits[0]!, 'feat: the first change (#300)')]
  const labelled = new Set<number>()
  const [lines, ran, cutRan] = [[] as string[], [] as string[][], [] as string[]]
  const index = (revision: string): number => history.findIndex(entry => entry.sha === (revision === 'origin/main' ? history.at(-1)!.sha : revision))
  const lockfileAt = (at: number): string => history.slice(0, at + 1).reverse().find(entry => entry.lockfile !== undefined)?.lockfile ?? LOCKFILE
  const answer = (stdout: string, status = 0): RunResult => ({ status, stdout })

  // Git as the job's clone answers it, from the scripted history.
  const git = async (args: readonly string[]): Promise<RunResult> => {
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
      done({ status: error === null ? 0 : typeof error.code === 'number' ? error.code : null, stdout })
    })
  })

  const checkedOut = { build: history[0]!.sha, publish: history[0]!.sha }
  const deps = (phase: 'build' | 'publish', view: AccountView, smoke: number, later: number): JobDeps => ({
    repository: REPO,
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
        return answer('', (await cutNightly(parseNightlyArgs(args.slice(1)), cutDeps)).code)
      }
      return answer('', 127)
    },
    view: () => view,
    checkRuns: async () => [{ id: 1, name: 'gates', status: 'completed', conclusion: 'success' }],
    labelled: async () => labelled,
    clearStages: () => [],
    refusedRoots: () => nightlyRefusedRoots(REPO),
    refusedKeys: nightlyRefusedKeys,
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
    installed: { build: LOCKFILE, publish: LOCKFILE },
    build: (options = {}) => {
      const request = parseNightlyJobArgs(['build', '--channel', channel, '--work', buildWork, '--handoff', handoff, '--signer-dir', closed.keys, '--repository', 'example/delorun', '--required-check', 'gates', ...options.extra ?? []]) as BuildRequest
      return buildPhase(request, deps('build', options.view ?? closed.view(), options.smoke ?? 0, options.later ?? 0))
    },
    publish: (options = {}) => {
      const request = parseNightlyJobArgs([
        'publish', '--handoff', handoff, '--channel', channel, '--root', root, '--keys', keys, '--state', join(keys, 'state.json'), '--work', publishWork, '--signer-dir', keys,
        '--log-submit', log.submit, '--log-checkpoint', log.checkpoint, '--log-tiles', log.tiles, '--log-poll-seconds', '0',
        ...existsSync(join(keys, 'state.json')) ? [] : ['--first'], ...options.extra ?? [],
      ]) as PublishRequest
      return publishPhase(request, deps('publish', options.view ?? signerView(keys), 0, options.later ?? 0))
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
    expect(scripts(run, 'build')).toEqual(['checkout', 'build-closure.ts', 'local-smoke.ts'])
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
    expect(since('build')).toEqual(['checkout', 'pnpm', 'build-closure.ts', 'local-smoke.ts'])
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

  it('hands nothing off when the installed smoke fails, and keeps the last hand-off', async (test) => {
    const run = await job(test)
    expect(await run.build({ smoke: 1 })).toBe(1)
    expect(run.lines.join('\n')).toContain('the installed smoke of 1.0.0-nightly.1 failed, so nothing is handed off')
    expect(existsSync(run.handoff)).toBe(false)
    expect(existsSync(`${run.handoff}.partial`)).toBe(false)
    expect(await run.publish()).toBe(1)
    expect(run.lines.join('\n')).toContain(`${join(run.handoff, HANDOFF_FILE)}`)
    expect(run.trusted.log.submitted).toEqual([])
  })
})
