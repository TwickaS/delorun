/**
 * The nightly path on throwaway keys, a stand-in log and fixture closures: `cut-nightly.ts` signs `1.0.0-nightly.1` and
 * `.2` into a scratch nightly channel under a test nightly root, refuses a repeat, a gap, a channel that holds a preview
 * or serves another root and a commit that is not on `main`; and a launcher built with that root and the channel's
 * origin installs `.1` into a scratch home, which then updates to `.2` through the updater's own channel, store and
 * root anchor. A launcher with production roots and a launcher built with another root both refuse the nightly.
 *
 * Git and the closure build are stood in: the stand-in build writes a fixture closure where `build-closure.ts` would,
 * and the cut stamps it as its own; signing runs the real `local-release.ts`, and a cut whose signing failed signs its
 * stamped closure again with `--closures-from`. The update runs the release
 * channel `delorun update` opens (`homeReleaseChannel`), the launcher's root anchor and the home's runtime store; the
 * home process, the update report and the health check around them are not started, because the fixture runtime only
 * prints its version.
 */
import { execFile, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, type TestContext } from 'vitest'
import { builderNeedles, currentBuilder } from '@delorun/release-formats/gate/home-paths'
import { tilesTransport } from '@delorun/release-verify/transport'
import { HomeRuntimeStore, parseRuntimeVersion, RuntimeStore, type UpdateInstallEvent } from '@delorun/runtime-store'
import { homeReleaseChannel } from '../../../cli/src/update/channel.ts'
import { launcherAnchor } from '../../../cli/src/update/trusted-root.ts'
import { Downloader, isInstallError, LauncherChannel, readChannelRecord } from '../../../install/src/index.ts'
import { buildLauncher } from '../../../npm-launcher/src/build.ts'
import { channelPlan } from '../../../npm-launcher/src/platform.ts'
import { ROOTS_DIRECTORY } from '../../../npm-launcher/src/root.ts'
import { cutNightly, nightlyRefusedKeys, nightlyRefusedRoots, parseNightlyArgs, type NightlyDeps } from '../../scripts/cut-nightly.ts'
import { verifyChannel, type RunResult } from '../../scripts/cut-rc.ts'
import { rootFile } from '../sign/fixture.ts'
import { REPO, scratch } from '../support.ts'
import { readRecord, recordMode, recordPath, reverify, writeRecord } from './nightly-record.ts'
import { fixtureClosure, keyFile, serveChannel, serveLog, trust, type Trust } from './support.ts'

const NOTES = 'Merged since nightly 1:\n- The studio opens faster.\n'

/** Whether this process's Node path, which the fixture closure names, holds the building user's home or user name. */
const FIXTURE_NAMES_BUILDER = builderNeedles(currentBuilder()).some(needle => Buffer.from(process.execPath).includes(needle.bytes))

/** The variable a launcher names its shipped roots in, as contract C1's launch protocol defines it. */
const LAUNCHER_ROOTS_ENV = 'DELORUN_LAUNCHER_ROOTS'

/** What a cut is given besides its version. */
interface CutOptions {
  /** Text added to the fixture runtime's entry file, so two nightlies differ. */
  readonly entry?: string
  /** A notes file's content; none without it. */
  readonly notes?: string
  /** The root files, the cutter's own nightly root by default. */
  readonly roots?: readonly string[]
  /** The exit status `git merge-base --is-ancestor` answers with; 0 by default, a commit on `main`. */
  readonly onMain?: number
  /** What `git rev-parse HEAD` answers; the commit by default. */
  readonly head?: string
  /** What `git status --porcelain` answers; nothing by default, a clean tree. */
  readonly dirty?: string
  /** A script whose run is stood in by a failure, named by the end of its path. */
  readonly failing?: string
  /** Run just before the signing step starts; a throw stands in for a cut killed while it signs. */
  readonly beforeSign?: () => void
  /** Run after the signing step has written the nightly into the channel, before the cut verifies it. */
  readonly afterSign?: () => void
  /** The exit status the signing step answers with after it ran and wrote the channel, as one whose log wait timed out would. */
  readonly signStatus?: number
  /** Flags added to the command line. */
  readonly extra?: readonly string[]
}

/** A scratch nightly channel with a test nightly root and keys, and a `cut` that signs one fixture nightly into it. */
interface Cutter {
  readonly directory: string
  readonly channel: string
  readonly keys: string
  readonly root: string
  readonly trusted: Trust
  /** The stand-in log's origin, where a launcher reads the log's checkpoint and tiles. */
  readonly logOrigin: string
  readonly lines: string[]
  /** The commands the cut ran, as `<command> <first argument>`. */
  readonly ran: string[]
  /** The arguments of every `git` command the cut ran. */
  readonly git: string[][]
  /** The arguments of every closure build the cut ran. */
  readonly builds: string[][]
  /** The commit the cuts name, this checkout's `HEAD`. */
  readonly head: string
  cut(version: string, options?: CutOptions): Promise<number>
}

/**
 * Make a scratch nightly channel.
 * @param test - the running test.
 * @returns the cutter.
 */
async function cutter(test: TestContext): Promise<Cutter> {
  const directory = scratch(test)
  // An installed runtime is read-only (contract C1), so a home is made writable again before the directory is removed.
  test.onTestFinished(() => { execFileSync('chmod', ['-R', 'u+rwX', directory], { timeout: 30_000 }) })
  const trusted = trust()
  const log = await serveLog(test, trusted)
  const keys = join(directory, 'keys')
  mkdirSync(keys, { mode: 0o700 })
  keyFile(keys, 'targets.pem', trusted.keys.targets)
  keyFile(keys, 'timestamp.pem', trusted.keys.timestamp)
  const root = join(keys, '1.root.json')
  writeFileSync(root, trusted.root)
  const channel = join(directory, 'channel')
  const lines: string[] = []
  const ran: string[] = []
  const git: string[][] = []
  const builds: string[][] = []
  const head = await new Promise<string>((done, failed) => execFile('git', ['rev-parse', 'HEAD'], { cwd: REPO }, (error, stdout) => error === null ? done(stdout.trim()) : failed(error)))

  const cut = async (version: string, options: CutOptions = {}): Promise<number> => {
    const notes = join(directory, `notes-${version}.txt`)
    if (options.notes !== undefined) writeFileSync(notes, options.notes)
    const request = parseNightlyArgs([
      '--version', version, '--channel', channel, '--state', join(keys, 'state.json'), '--keys', keys, ...(options.roots ?? [root]).flatMap(path => ['--root', path]),
      // The signer state exists once a signing has written it; until then each cut is the first nightly's.
      ...existsSync(join(keys, 'state.json')) ? [] : ['--first'],
      '--commit', head, '--work', join(directory, 'work'), ...options.notes === undefined ? [] : ['--notes', notes],
      '--log-submit', log.endpoints.submit, '--log-checkpoint', log.endpoints.checkpoint, '--log-tiles', log.endpoints.tiles, '--log-poll-seconds', '0', ...options.extra ?? [],
    ])
    const deps: NightlyDeps = {
      repository: REPO,
      say: line => lines.push(line),
      now: () => Date.now(),
      // The fixed build root is this machine's, so a spec clears nothing there.
      clearStages: () => [],
      refusedRoots: () => nightlyRefusedRoots(REPO),
      refusedKeys: nightlyRefusedKeys,
      run: (command, args, logFile) => new Promise<RunResult>((done) => {
        appendFileSync(logFile, `$ ${command} ${args.join(' ')}\n`)
        ran.push(`${command === 'git' ? 'git' : 'tsx'} ${args[0] ?? ''}`)
        if (command === 'git') {
          git.push([...args])
          if (args[0] === 'merge-base') done({ status: options.onMain ?? 0, stdout: '' })
          else if (args[0] === 'status') done({ status: 0, stdout: options.dirty ?? '' })
          else done({ status: 0, stdout: `${args[1] === 'HEAD' ? options.head ?? head : head}\n` })
          return
        }
        if (options.failing !== undefined && args[0]?.endsWith(options.failing) === true) {
          done({ status: 1, stdout: '' })
          return
        }
        if (args[0]?.endsWith('build-closure.ts') === true) {
          builds.push([...args])
          const out = args[args.indexOf('--out') + 1]!
          mkdirSync(out, { recursive: true })
          fixtureClosure(test, version, { entrySuffix: options.entry ?? '' })(out).then(() => done({ status: 0, stdout: '' }), (error: unknown) => {
            appendFileSync(logFile, `the stand-in closure build failed: ${String(error)}\n`)
            done({ status: 1, stdout: '' })
          })
          return
        }
        // The fixture closure's Node launcher names this process's Node. Where that lies under the building user's home,
        // the stand-in adds --allow-builder-paths, which the nightly command itself never passes.
        const signs = args[0]?.endsWith('local-release.ts') === true
        const signing = signs && FIXTURE_NAMES_BUILDER ? [...args, '--allow-builder-paths'] : args
        if (signs) options.beforeSign?.()
        execFile(command, [...signing], { cwd: REPO, env: { ...process.env, CI: '' } }, (error, stdout, stderr) => {
          appendFileSync(logFile, stdout + stderr)
          if (error === null && signs) options.afterSign?.()
          done({ status: error === null ? signs ? options.signStatus ?? 0 : 0 : typeof error.code === 'number' ? error.code : null, stdout })
        })
      }),
    }
    return (await cutNightly(request, deps)).code
  }
  return { directory, channel, keys, root, trusted, logOrigin: log.origin, lines, ran, git, builds, head, cut }
}

/** A finished child process. */
interface Finished {
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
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
 * Run a built launcher's `bin` with Node, in an environment that holds only a path and the Delorun home, without
 * blocking this process, because the servers the launcher talks to run in it.
 * @param launcher - the staged launcher package.
 * @param home - the Delorun home the run installs into.
 * @param args - the arguments after the command name.
 * @returns the run's status and output.
 */
function launch(launcher: string, home: string, args: readonly string[]): Promise<Finished> {
  return new Promise((done) => {
    execFile(process.execPath, [join(launcher, 'dist', 'bin.js'), ...args], { encoding: 'utf8', timeout: 120_000, env: { PATH: process.env.PATH ?? '', DELORUN_HOME: home } }, (error, stdout, stderr) => {
      done({ status: error === null ? 0 : typeof error.code === 'number' ? error.code : null, stdout, stderr })
    })
  })
}

const now = (): number => Math.floor(Date.now() / 1000)

describe('cutting nightlies', () => {
  it('signs, logs and verifies .1 and .2 under the nightly root, keeps .1 offered, and signs notes only when given', async (test) => {
    const { channel, directory, lines, ran, git, builds, head, cut } = await cutter(test)
    expect(await cut('1.0.0-nightly.1')).toBe(0)
    expect(git.find(args => args[0] === 'merge-base')).toEqual(['merge-base', '--is-ancestor', head, 'origin/main'])
    const first = verifyChannel(channel, '1.0.0-nightly.1', now())
    expect(first).toMatchObject({ release: '1.0.0-nightly.1', notes: undefined, others: [] })

    expect(await cut('1.0.0-nightly.2', { entry: '\n// nightly 2\n', notes: NOTES })).toBe(0)
    const second = verifyChannel(channel, '1.0.0-nightly.2', now())
    expect(second.notes?.toString()).toBe(NOTES)
    expect(second.others).toEqual(['1.0.0-nightly.1'])
    expect(second.timestampVersion).toBeGreaterThan(first.timestampVersion)

    // No changelog, notes assembly, tag or smoke: git checks, the log probe, the closure build and the signing, twice.
    const once = ['git rev-parse', 'git rev-parse', 'git status', 'git merge-base', 'tsx delorun/apps/release/scripts/probe-log.ts', 'tsx delorun/apps/release/src/build-closure.ts', 'tsx delorun/apps/release/src/local-release.ts']
    expect(ran).toEqual([...once, ...once])
    // The closure is built at the commit the tree check resolved, into the directory the cut stamps and signs from.
    expect(builds.map(args => args.slice(args.indexOf('--commit'), args.indexOf('--commit') + 4))).toEqual([
      ['--commit', head, '--out', join(directory, 'work', 'closure-1.0.0-nightly.1')],
      ['--commit', head, '--out', join(directory, 'work', 'closure-1.0.0-nightly.2')],
    ])
    expect(existsSync(join(directory, 'work', 'closure-1.0.0-nightly.2.built.json'))).toBe(true)
    expect(lines.join('\n')).toContain('Not done by this command:')
    expect(lines.join('\n')).not.toContain('git tag')
    expect(readFileSync(join(directory, 'work', 'cut-nightly-1.0.0-nightly.2.log'), 'utf8')).not.toContain('PRIVATE KEY')
    const manifest = JSON.parse(readFileSync(join(channel, 'releases', 'download', 'v1.0.0-nightly.2', 'delorun-1.0.0-nightly.2.manifest.json'), 'utf8')) as { signed: { version: string, channel: string, summary: string } }
    expect(manifest.signed).toMatchObject({ version: '1.0.0-nightly.2', channel: 'stable', summary: 'Nightly 2.' })
  }, 120_000)

  it('refuses a repeat and a gap from the channel folder, before any command runs', async (test) => {
    const { channel, lines, ran, cut } = await cutter(test)
    expect(await cut('1.0.0-nightly.2')).toBe(1)
    expect(lines.join('\n')).toContain('the channel holds no nightly, so the first is 1.0.0-nightly.1, not 1.0.0-nightly.2')
    expect(await cut('1.0.0-nightly.1')).toBe(0)
    const after = ran.length
    expect(await cut('1.0.0-nightly.1', { entry: '\n// signed again\n' })).toBe(1)
    expect(lines.join('\n')).toContain('the channel already holds 1.0.0-nightly.1; a signed version is never signed again')
    expect(await cut('1.0.0-nightly.3')).toBe(1)
    expect(lines.join('\n')).toContain('the channel\'s newest nightly is 1.0.0-nightly.1, so the next is 1.0.0-nightly.2, not 1.0.0-nightly.3')
    expect(ran).toHaveLength(after)
    expect(verifyChannel(channel, '1.0.0-nightly.1', now()).others).toEqual([])
  }, 120_000)

  it('refuses a channel folder that holds a preview, and one that serves another root', async (test) => {
    const { channel, directory, lines, ran, cut } = await cutter(test)
    mkdirSync(join(channel, 'releases', 'download', 'v0.1.0-preview.4'), { recursive: true })
    expect(await cut('1.0.0-nightly.1')).toBe(1)
    expect(lines.join('\n')).toContain('the channel holds 0.1.0-preview.4, which is not a nightly')
    rmSync(join(channel, 'releases', 'download', 'v0.1.0-preview.4'), { recursive: true })

    expect(await cut('1.0.0-nightly.1')).toBe(0)
    const before = ran.length
    const other = join(directory, 'other.root.json')
    writeFileSync(other, trust().root)
    expect(await cut('1.0.0-nightly.2', { roots: [other] })).toBe(1)
    expect(lines.join('\n')).toContain('the channel serves root/1.root.json, which is none of the --root files; the nightly channel is signed under its own root chain only')
    expect(ran).toHaveLength(before)
    expect(existsSync(join(channel, 'releases', 'download', 'v1.0.0-nightly.2'))).toBe(false)
  }, 120_000)

  it('refuses a commit that is not on origin/main, before the log is asked anything', async (test) => {
    const { channel, lines, ran, cut } = await cutter(test)
    expect(await cut('1.0.0-nightly.1', { onMain: 1 })).toBe(1)
    expect(lines.join('\n')).toContain('is not on origin/main; a nightly is cut from a commit on main')
    expect(ran).toEqual(['git rev-parse', 'git rev-parse', 'git status', 'git merge-base'])
    expect(existsSync(join(channel, 'releases'))).toBe(false)
  })

  it('refuses a checkout whose HEAD is not the commit, and one with modified tracked files', async (test) => {
    const { channel, lines, ran, cut } = await cutter(test)
    expect(await cut('1.0.0-nightly.1', { head: 'c'.repeat(40) })).toBe(1)
    expect(lines.join('\n')).toContain(`HEAD (${'c'.repeat(40)}) is not `)
    expect(await cut('1.0.0-nightly.1', { dirty: ' M delorun/apps/cli/src/bin.ts' })).toBe(1)
    expect(lines.join('\n')).toContain('tracked files are modified:\nM delorun/apps/cli/src/bin.ts')
    expect(ran.filter(step => step.startsWith('tsx'))).toEqual([])
    expect(existsSync(join(channel, 'releases'))).toBe(false)
  })

  it('stops when the log accepts no entry key type, and when signing fails, leaving the channel as it was', async (test) => {
    const { channel, directory, lines, ran, cut } = await cutter(test)
    expect(await cut('1.0.0-nightly.1', { failing: 'probe-log.ts' })).toBe(1)
    expect(lines.join('\n')).toContain('the log accepts none of the entry key types the root lists')
    expect(ran.at(-1)).toBe('tsx delorun/apps/release/scripts/probe-log.ts')
    expect(await cut('1.0.0-nightly.1', { failing: 'local-release.ts' })).toBe(1)
    expect(lines.join('\n')).toContain('signing or logging failed; the channel still serves what it served')
    expect(existsSync(join(channel, 'timestamp.json'))).toBe(false)
    // A signing that left the channel as it was takes back the record it began with.
    expect(existsSync(recordPath(join(directory, 'keys', 'state.json')))).toBe(false)
  }, 120_000)

  it('signs the closure it built and stamped with --closures-from after its signing failed, and builds nothing again', async (test) => {
    const { channel, directory, lines, ran, builds, cut } = await cutter(test)
    expect(await cut('1.0.0-nightly.1', { failing: 'local-release.ts' })).toBe(1)
    const closure = join(directory, 'work', 'closure-1.0.0-nightly.1')
    expect(lines.join('\n')).toContain(`with --closures-from ${closure}, which signs the closure this command built and stamped`)
    expect(builds).toHaveLength(1)
    const before = ran.length
    expect(await cut('1.0.0-nightly.1', { extra: ['--closures-from', closure] })).toBe(0)
    expect(ran.slice(before)).toEqual(['git rev-parse', 'git rev-parse', 'git status', 'git merge-base', 'tsx delorun/apps/release/scripts/probe-log.ts', 'tsx delorun/apps/release/src/local-release.ts'])
    expect(builds).toHaveLength(1)
    expect(verifyChannel(channel, '1.0.0-nightly.1', now())).toMatchObject({ release: '1.0.0-nightly.1', others: [] })
  }, 120_000)

  it('fails its own verification when the manifest does not sign the notes given, records the nightly as not verified, and cuts no later one', async (test) => {
    const { channel, directory, lines, cut } = await cutter(test)
    const [state, root] = [join(directory, 'keys', 'state.json'), join(directory, 'keys', '1.root.json')]
    // The notes change after the cut read them and before the signing reads them, so the manifest signs other notes.
    expect(await cut('1.0.0-nightly.1', { notes: NOTES, beforeSign: () => writeFileSync(join(directory, 'notes-1.0.0-nightly.1.txt'), 'Other notes.\n') })).toBe(1)
    expect(lines.join('\n')).toContain('the manifest does not sign the notes this nightly was given, and nothing else; 1.0.0-nightly.1 is already in the channel folder')
    expect(readRecord(state)).toMatchObject({ version: '1.0.0-nightly.1', notesSha256: createHash('sha256').update(NOTES).digest('hex') })
    // The channel serves .1, so the next cut would find it the latest and pass over it: it stops before its first step.
    lines.length = 0
    expect(await cut('1.0.0-nightly.2', { entry: '\n// nightly 2\n' })).toBe(1)
    expect(lines[0]).toMatch(/^cut-nightly: stopped before the first step: 1\.0\.0-nightly\.1 at [0-9a-f]{40} has not passed its verify step since a cut began signing it/u)
    expect(lines[1]).toContain(`cut-nightly.ts --reverify --version 1.0.0-nightly.1 --channel ${channel} --state ${state} --root ${root}`)
    expect(released(channel)).toEqual(['1.0.0-nightly.1'])
    // Its verify step run again fails the same way, and the record stays.
    const again = await reverify({ version: '1.0.0-nightly.1', channel, state, roots: [root] })
    expect(again.code).toBe(1)
    expect(again.lines[0]).toBe('cut-nightly: stopped: the manifest does not sign the notes this nightly was given, and nothing else; 1.0.0-nightly.1 stays recorded as not verified')
    expect(existsSync(recordPath(state))).toBe(true)
  }, 120_000)

  it('writes its record whole before it signs, so a cut killed while signing leaves it, and only the owner removes it then', async (test) => {
    const { channel, directory, lines, cut } = await cutter(test)
    const [state, root] = [join(directory, 'keys', 'state.json'), join(directory, 'keys', '1.root.json')]
    let seen: ReturnType<typeof readRecord>
    let mode = 0
    expect(await cut('1.0.0-nightly.1', { notes: NOTES, beforeSign: () => { seen = readRecord(state); mode = recordMode(state) } }), lines.join('\n')).toBe(0)
    expect(seen).toMatchObject({ schema: 'delorun.nightly-unverified/1', version: '1.0.0-nightly.1', notesSha256: createHash('sha256').update(NOTES).digest('hex') })
    expect(mode).toBe(0o600)
    expect(readdirSync(join(directory, 'keys')).filter(name => name.includes('unverified'))).toEqual([])
    // A cut that dies after writing the record and before the signing finishes leaves the record behind.
    await expect(cut('1.0.0-nightly.2', { entry: '\n// nightly 2\n', beforeSign: () => { throw new Error('killed') } })).rejects.toThrow('killed')
    expect(readRecord(state)).toMatchObject({ version: '1.0.0-nightly.2' })
    lines.length = 0
    expect(await cut('1.0.0-nightly.2', { entry: '\n// nightly 2\n' })).toBe(1)
    expect(lines[0]).toMatch(/^cut-nightly: stopped before the first step: 1\.0\.0-nightly\.2 at [0-9a-f]{40} has not passed its verify step/u)
    // The channel never got .2, so its verify step cannot pass; the refusal says the owner may remove the record by hand.
    const again = await reverify({ version: '1.0.0-nightly.2', channel, state, roots: [root] })
    expect(again.code).toBe(1)
    expect(again.lines[1]).toBe(`cut-nightly: next: do not serve the channel; inspect it and the log. If the channel holds no 1.0.0-nightly.2 at all, a cut stopped before its signing put it there: check the channel by hand, and then the owner may delete ${recordPath(state)}`)
    expect(existsSync(recordPath(state))).toBe(true)
    rmSync(recordPath(state))
    expect(await cut('1.0.0-nightly.2', { entry: '\n// nightly 2\n' }), lines.join('\n')).toBe(0)
  }, 180_000)

  it('keeps its record when the signing failed after it changed the channel, and --reverify removes it once the nightly verifies', async (test) => {
    const { channel, directory, lines, cut } = await cutter(test)
    const [state, root] = [join(directory, 'keys', 'state.json'), join(directory, 'keys', '1.root.json')]
    expect(await cut('1.0.0-nightly.1', { signStatus: 1 })).toBe(1)
    expect(lines.join('\n')).toContain(`signing or logging failed after the channel changed, so 1.0.0-nightly.1 may be in the channel folder; it is recorded as not verified in ${recordPath(state)}`)
    expect(readRecord(state)).toMatchObject({ version: '1.0.0-nightly.1' })
    lines.length = 0
    expect(await cut('1.0.0-nightly.2', { entry: '\n// nightly 2\n' })).toBe(1)
    expect(lines[0]).toMatch(/^cut-nightly: stopped before the first step: 1\.0\.0-nightly\.1 at [0-9a-f]{40} has not passed its verify step/u)
    const again = await reverify({ version: '1.0.0-nightly.1', channel, state, roots: [root] })
    expect(again.code, again.lines.join('\n')).toBe(0)
    expect(readRecord(state)).toBeUndefined()
    expect(await cut('1.0.0-nightly.2', { entry: '\n// nightly 2\n' }), lines.join('\n')).toBe(0)
  }, 180_000)

  it('refuses while its record does not read, says the owner may delete it after checking the channel, and never deletes it', async (test) => {
    const { channel, directory, lines, cut } = await cutter(test)
    const [state, root] = [join(directory, 'keys', 'state.json'), join(directory, 'keys', '1.root.json')]
    writeFileSync(recordPath(state), '{"schema":"delorun.nightly-unverified/1","version":')
    const next = `check the channel by hand: whether its latest nightly verifies, and whether a cut stopped while signing one; then the owner may delete ${recordPath(state)}, which no command deletes`
    expect(await cut('1.0.0-nightly.1')).toBe(1)
    expect(lines[0]).toContain(`cut-nightly: stopped before the first step: the record of a nightly not yet verified, ${recordPath(state)}, does not read (`)
    expect(lines[1]).toBe(`cut-nightly: next: ${next}`)
    const again = await reverify({ version: '1.0.0-nightly.1', channel, state, roots: [root] })
    expect(again.code).toBe(1)
    expect(again.lines[1]).toBe(`cut-nightly: next: ${next}`)
    expect(readFileSync(recordPath(state), 'utf8')).toBe('{"schema":"delorun.nightly-unverified/1","version":')
    expect(released(channel)).toEqual([])
  }, 120_000)

  it('records a nightly whose verify step found the nightly before it gone, and --reverify removes the record once the channel is whole again', async (test) => {
    const { channel, directory, lines, cut } = await cutter(test)
    const [state, root] = [join(directory, 'keys', 'state.json'), join(directory, 'keys', '1.root.json')]
    const first = join(channel, 'releases', 'download', 'v1.0.0-nightly.1')
    const kept = join(directory, 'nightly-1-kept')
    expect(await cut('1.0.0-nightly.1'), lines.join('\n')).toBe(0)
    expect(existsSync(recordPath(state))).toBe(false)
    expect(await cut('1.0.0-nightly.2', { entry: '\n// nightly 2\n', afterSign: () => renameSync(first, kept) })).toBe(1)
    expect(lines.join('\n')).toContain('1.0.0-nightly.1 is no longer in the channel; 1.0.0-nightly.2 is already in the channel folder, recorded as not verified')
    expect(readRecord(state)).toMatchObject({ version: '1.0.0-nightly.2', notesSha256: null })
    const again = (version: string): ReturnType<typeof reverify> => reverify({ version, channel, state, roots: [root] })
    let run = await again('1.0.0-nightly.1')
    expect([run.code, run.lines[0]]).toEqual([1, `cut-nightly: stopped: ${recordPath(state)} records 1.0.0-nightly.2, not 1.0.0-nightly.1`])
    run = await again('1.0.0-nightly.2')
    expect([run.code, run.lines[0]]).toEqual([1, 'cut-nightly: stopped: 1.0.0-nightly.1 is no longer in the channel; 1.0.0-nightly.2 stays recorded as not verified'])
    renameSync(kept, first)
    // With the channel whole, a record naming another commit than the one the manifest signs still does not pass.
    const recorded = readRecord(state)!
    const other = 'f'.repeat(40)
    writeRecord(state, { version: '1.0.0-nightly.2', commit: other })
    run = await again('1.0.0-nightly.2')
    expect([run.code, run.lines[0]]).toEqual([1, `cut-nightly: stopped: the manifest signs commit ${recorded.commit}, not ${other}, the commit the cut checked; 1.0.0-nightly.2 stays recorded as not verified`])
    writeRecord(state, { version: '1.0.0-nightly.2', commit: recorded.commit })
    run = await again('1.0.0-nightly.2')
    expect(run.code, run.lines.join('\n')).toBe(0)
    expect(run.lines.at(-1)).toMatch(/^cut-nightly: 1\.0\.0-nightly\.2 at [0-9a-f]{40} verified \(timestamp \d+; also in the channel: 1\.0\.0-nightly\.1\); .* removed$/u)
    expect(readRecord(state)).toBeUndefined()
    run = await again('1.0.0-nightly.2')
    expect([run.code, run.lines[0]]).toEqual([1, `cut-nightly: stopped: no nightly is recorded as not verified beside ${state}`])
    expect(await cut('1.0.0-nightly.3', { entry: '\n// nightly 3\n' }), lines.join('\n')).toBe(0)
    expect(released(channel)).toEqual(['1.0.0-nightly.1', '1.0.0-nightly.2', '1.0.0-nightly.3'])
  }, 180_000)

  it('refuses a number the timestamp still names after its release directory is gone', async (test) => {
    const { channel, lines, ran, cut } = await cutter(test)
    expect(await cut('1.0.0-nightly.1')).toBe(0)
    expect(await cut('1.0.0-nightly.2', { entry: '\n// nightly 2\n' })).toBe(0)
    rmSync(join(channel, 'releases', 'download', 'v1.0.0-nightly.2'), { recursive: true })
    const before = ran.length
    expect(await cut('1.0.0-nightly.2', { entry: '\n// signed again\n' })).toBe(1)
    expect(lines.join('\n')).toContain('the channel already holds 1.0.0-nightly.2; a signed version is never signed again, and the next nightly is 1.0.0-nightly.3')
    writeFileSync(join(channel, 'timestamp.json'), '{}\n')
    expect(await cut('1.0.0-nightly.2', { entry: '\n// signed again\n' })).toBe(1)
    expect(lines.join('\n')).toContain('the channel\'s timestamp.json does not read')
    expect(ran).toHaveLength(before)
  }, 120_000)

  it('cuts after a root rotation with the whole chain, and still refuses a chain that leaves out a served root', async (test) => {
    const { channel, keys, root, trusted, lines, cut } = await cutter(test)
    expect(await cut('1.0.0-nightly.1')).toBe(0)
    const second = join(keys, '2.root.json')
    // Root 2 keeps root 1's log and witness: only the version moves, as a rotation that adds no log would.
    writeFileSync(second, rootFile(trusted.keys, { version: 2, log: { origin: trusted.log.origin, vkey: trusted.log.vkey }, witnesses: { keys: [{ name: trusted.witness.name, vkey: trusted.witness.vkey }], threshold: 1 } }).bytes)
    expect(await cut('1.0.0-nightly.2', { entry: '\n// nightly 2\n', roots: [root, second] })).toBe(0)
    expect(verifyChannel(channel, '1.0.0-nightly.2', now(), [root, second]).others).toEqual(['1.0.0-nightly.1'])
    expect(await cut('1.0.0-nightly.3', { entry: '\n// nightly 3\n', roots: [second] })).toBe(1)
    expect(lines.join('\n')).toContain('the channel serves root/1.root.json, which is none of the --root files')
  }, 120_000)
})

describe('a launcher built for the nightly root and origin', () => {
  it('installs 1.0.0-nightly.1 into a scratch home and updates it to .2 from the nightly origin alone', async (test) => {
    const made = await cutter(test)
    expect(await made.cut('1.0.0-nightly.1')).toBe(0)
    const origin = await serveChannel(test, made.channel)
    const built = await buildLauncher({ roots: [made.root], out: join(made.directory, 'launcher'), constants: { channelOrigin: origin, logOrigin: made.logOrigin }, version: '0.0.1-nightly-spec' })
    const home = join(made.directory, 'home')

    const installed = await launch(built.directory, home, ['--version'])
    expect(installed.stderr).toContain('✔ Found release 1.0.0-nightly.1 on the stable channel')
    expect(installed.stderr).toContain('✔ Release log checked')
    expect(installed.stdout).toBe('Delorun 1.0.0-nightly.1\n')
    expect(installed.status).toBe(0)
    // The home records where its launcher was built to fetch from, and an update reads nothing else.
    expect(await readChannelRecord(home)).toEqual({ channelOrigin: origin, logOrigin: made.logOrigin })

    expect(await made.cut('1.0.0-nightly.2', { entry: '\n// nightly 2\n', notes: NOTES })).toBe(0)
    // A start does not update: the launcher starts the installed release and never asks the channel.
    expect((await launch(built.directory, home, ['--version'])).stdout).toBe('Delorun 1.0.0-nightly.1\n')

    const [from, to] = [parseRuntimeVersion('1.0.0-nightly.1')!, parseRuntimeVersion('1.0.0-nightly.2')!]
    const store = new RuntimeStore({ home, platform: 'linux-x64', logger: { error: () => undefined, warn: () => undefined, info: () => undefined, debug: () => undefined } })
    const anchor = launcherAnchor(home, { [LAUNCHER_ROOTS_ENV]: join(built.directory, ROOTS_DIRECTORY) })
    const updater = new HomeRuntimeStore({
      store,
      profile: 'default',
      root: anchor.root,
      fullCheckDays: 7,
      openChannel: async report => homeReleaseChannel(home, 'linux-x64', 'stable', await anchor.shipped(), report),
      report: { build: async version => ({ report: { for: version }, health: { disabledPlugins: [], namedRows: [] }, dataDiffers: false }) },
    })
    const steps: UpdateInstallEvent[] = []
    const prepared = await updater.prepare(undefined, () => undefined, (event) => { steps.push(event) })
    expect(prepared.version).toBe(to)
    expect(steps).toContainEqual({ step: 'resolved', channel: 'stable', version: to })
    expect(steps).toContainEqual({ step: 'installed', version: to })
    expect(await store.pointers()).toMatchObject({ current: from })
    await updater.switchTo(from, to)
    expect(await store.pointers()).toMatchObject({ current: to })

    const updated = await launch(built.directory, home, ['--version'])
    expect(updated.stdout).toBe('Delorun 1.0.0-nightly.2\n')
    expect(updated.status).toBe(0)
    const logState = JSON.parse(readFileSync(join(home, 'trust', 'release-log.json'), 'utf8')) as { releases: Record<string, { state: string }> }
    expect(logState.releases['1.0.0-nightly.2']?.state).toBe('verified')
  }, 240_000)

  it('is the only launcher that installs a nightly: production roots refuse it, and so does a launcher built with another root', async (test) => {
    const made = await cutter(test)
    expect(await made.cut('1.0.0-nightly.1')).toBe(0)
    const origin = await serveChannel(test, made.channel)
    const plan = channelPlan({ channelOrigin: origin, logOrigin: made.logOrigin })
    const rootBytes = readFileSync(made.root)

    // A production launcher's rule, given every advantage: the nightly root stands in for the pinned release root.
    const productionHome = join(made.directory, 'production-home')
    mkdirSync(productionHome)
    const production = new LauncherChannel({
      home: productionHome,
      platform: 'linux-x64',
      roots: [rootBytes],
      channel: 'stable',
      productionRoot: true,
      pinnedRoots: [createHash('sha256').update(rootBytes).digest('hex')],
      log: () => tilesTransport({ fetch: globalThis.fetch.bind(globalThis), checkpoint: `${made.logOrigin}/checkpoint`, tiles: made.logOrigin }),
      source: plan.source,
      downloader: new Downloader({ hosts: plan.rule }),
    })
    const refusal: unknown = await production.resolve().then(() => undefined, (error: unknown) => error)
    expect(isInstallError(refusal, 'INSTALL_VERIFY_FAILED'), String(refusal)).toBe(true)
    expect(String(refusal)).toContain('the production channel installs such a release only while it is a 0.x or 1.x release, not a nightly')
    expect(existsSync(join(productionHome, 'runtimes'))).toBe(false)

    // A launcher that trusts another root, built for the same origin, verifies nothing the nightly key signed.
    const otherRoot = join(made.directory, 'other.root.json')
    writeFileSync(otherRoot, trust().root)
    const other = await buildLauncher({ roots: [otherRoot], out: join(made.directory, 'other-launcher'), constants: { channelOrigin: origin, logOrigin: made.logOrigin }, version: '0.0.1-nightly-spec' })
    const otherHome = join(made.directory, 'other-home')
    const refused = await launch(other.directory, otherHome, ['--version'])
    expect(refused.status).toBe(1)
    expect(refused.stdout).toBe('')
    expect(refused.stderr).toContain('Delorun refused release timestamp.json, which did not verify. Nothing was installed.')
    expect(refused.stderr).toContain('timestamp has 0 valid signatures from its role\'s keys')
    expect(readdirSync(join(otherHome, 'runtimes'))).toEqual([])
  }, 240_000)
})
