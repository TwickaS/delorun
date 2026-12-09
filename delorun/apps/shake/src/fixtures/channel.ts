/**
 * The local release channel of one benchmark run: throwaway keys and a root over them, shaped as release root 3 is
 * (version 3, signed by its own root key alone, so it starts a chain of its own; the ECDSA P-256 log-entry key listed
 * first and the targets key second, as `key-ceremony.ts draft` lists them), the release tooling's stand-in
 * release log served on loopback (the journey's, which a shake scenario switches to silent or contradicting), one
 * loopback origin that serves whichever channel directory a suite selects, the
 * launcher built for that origin and that log (`build.ts`), and the signing of releases into channel directories with
 * `local-release.ts`. The keys, the root and the log live only as long as the run; nothing is published.
 *
 * A channel folder given with `--channel`, such as a release cut's, is served instead as it is, with a launcher built
 * for the run's origin and the root's own release log, which is outside the run's network; an older release in it is
 * installed from a snapshot whose timestamp names it, signed with the channel's timestamp key.
 *
 * @module @delorun/shake/fixtures/channel
 */
import { generateKeyPairSync, type KeyObject } from 'node:crypto'
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { cp } from 'node:fs/promises'
import { join } from 'node:path'
import { compareReleases } from '@delorun/release/installed-smoke/previous-release'
import { writeSnapshot } from '@delorun/release/installed-smoke/snapshot'
import { serveReleaseLog, type LogMode } from '@delorun/release/tests/closures/servers'
import { keyFile, serveChannel, trust, type CleanupScope, type Trust } from '@delorun/release/tests/local/support'
import { listedEntryKey, rootFile } from '@delorun/release/tests/sign/fixture'
import { expectSuccess, run } from '../harness/processes.ts'
import type { ClosureDirectory } from './closure.ts'

/** A run's channel. */
export interface LocalChannel {
  /** The channel's loopback origin. */
  readonly origin: string
  /** The stand-in log's loopback origin. */
  readonly logOrigin: string
  /** The launcher's entry file, `dist/bin.js` of the package built for this channel. */
  readonly launcher: string
  /** The launcher's npm package, as its build packed it (`delorun-<version>.tgz`): what a person installs with npm. */
  readonly launcherPackage: string
  /**
   * Sign releases, in order, into a new channel directory, which then names the last of them. A second call with the
   * same name returns the first call's directory, so suites share a channel.
   * @param name - the directory's name.
   * @param releases - the closures, oldest first.
   * @param after - an earlier channel directory to start from, whose releases and signer state are copied.
   * @returns the channel directory.
   */
  publish(name: string, releases: readonly ClosureDirectory[], after?: string): Promise<string>
  /**
   * Serve a channel directory from the channel's origin.
   * @param directory - the directory {@link LocalChannel.publish} returned.
   */
  serve(directory: string): void
  /**
   * How the log answers the launcher's reads from now on: `agree` as the log the releases were submitted to, `silent`
   * as an unreachable log, `contradict` as a fork signed with the same key that never held the releases. Signing always
   * reaches the agreeing log.
   * @param mode - the mode.
   */
  logMode(mode: LogMode): void
}

/** The npm package version of the run's launcher. */
const LAUNCHER_VERSION = '0.0.1-bench'

/** The version of the run's root, the first and only root its launcher ships. */
export const RUN_ROOT_VERSION = 3

/** The entry key type of the run's ECDSA P-256 log-entry key, as `--log-entry-key` names it. */
const ECDSA_ENTRY = 'PKIX_ECDSA_P256_SHA_256'

/**
 * The run's root over throwaway keys, in the shape of release root 3: version {@link RUN_ROOT_VERSION}, signed by its
 * own root key alone, the ECDSA P-256 log-entry key listed first and the targets key, as the Ed25519ph log-entry key,
 * second, with the stand-in log and witness.
 * @param trusted - the keys, the stand-in log and its witness.
 * @param logEntry - the ECDSA P-256 log-entry key.
 * @returns the root file's bytes.
 */
export function runRoot(trusted: Trust, logEntry: KeyObject): Buffer {
  return rootFile(trusted.keys, {
    version: RUN_ROOT_VERSION,
    log: { origin: trusted.log.origin, vkey: trusted.log.vkey },
    witnesses: { keys: [{ name: trusted.witness.name, vkey: trusted.witness.vkey }], threshold: 1 },
    logEntryKeys: [listedEntryKey(ECDSA_ENTRY, logEntry), listedEntryKey('PKIX_ED25519_PH', trusted.keys.targets)],
  }).bytes
}

/** Where the harness's own tools are. */
export interface ChannelTools {
  /** The repository root. */
  readonly repository: string
  /** A directory for the keys, the root, the launcher and the channel directories. */
  readonly directory: string
  /** Registers the servers' shutdown. */
  readonly scope: CleanupScope
}

/**
 * Run one of the release tooling's commands with `tsx`.
 * @param repository - the repository root.
 * @param entry - the command's file below the repository root.
 * @param args - its arguments.
 * @param what - what it does, for a failure.
 */
async function tool(repository: string, entry: string, args: readonly string[], what: string): Promise<void> {
  const finished = await run({ command: join(repository, 'node_modules/.bin/tsx'), args: [join(repository, entry), ...args], env: { ...process.env, CI: '', GITHUB_ACTIONS: '' }, cwd: repository, timeoutMs: 900_000 })
  expectSuccess(finished, what)
}

/**
 * Create the run's channel: keys, root, servers and launcher.
 * @param tools - the repository, the working directory and the cleanup scope.
 * @returns the channel.
 */
export async function createChannel(tools: ChannelTools): Promise<LocalChannel> {
  const { repository, directory, scope } = tools
  mkdirSync(directory, { recursive: true })
  const trusted = trust()
  const logEntry = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey
  const log = await serveReleaseLog(trusted)
  scope.onTestFinished(() => log.close())
  let served = join(directory, 'nothing-served')
  const origin = await serveChannel(scope, () => served)
  const rootPath = join(directory, `${String(RUN_ROOT_VERSION)}.root.json`)
  writeFileSync(rootPath, runRoot(trusted, logEntry))
  const targetsKey = keyFile(directory, 'targets.pem', trusted.keys.targets)
  const timestampKey = keyFile(directory, 'timestamp.pem', trusted.keys.timestamp)
  const logEntryKey = keyFile(directory, 'log-entry-ecdsa.pem', logEntry)
  const published = new Map<string, Promise<string>>()
  const launcherOut = join(directory, 'launcher')
  await tool(repository, 'delorun/apps/npm-launcher/src/build.ts', ['--root', rootPath, '--out', launcherOut, '--channel-origin', origin, '--log-origin', log.origin, '--package-version', LAUNCHER_VERSION], 'the launcher build')
  return {
    origin,
    logOrigin: log.origin,
    launcher: join(launcherOut, 'package', 'dist', 'bin.js'),
    launcherPackage: join(launcherOut, `delorun-${LAUNCHER_VERSION}.tgz`),
    publish(name, releases, after) {
      const existing = published.get(name)
      if (existing !== undefined) return existing
      const signing = sign(name, releases, after)
      published.set(name, signing)
      return signing
    },
    serve(channelDirectory) {
      served = channelDirectory
    },
    logMode(mode) {
      log.mode = mode
    },
  }

  /**
   * Sign releases into a new channel directory.
   * @param name - the directory's name.
   * @param releases - the closures, oldest first.
   * @param after - the channel directory to start from.
   * @returns the channel directory.
   */
  async function sign(name: string, releases: readonly ClosureDirectory[], after: string | undefined): Promise<string> {
    const channel = join(directory, 'channels', name)
    const state = `${channel}.state.json`
    mkdirSync(join(directory, 'channels'), { recursive: true })
    if (after !== undefined) {
      // Awaited copies: a channel holds whole release archives, and a synchronous copy would block the event loop
      // long enough for a studio's WebSocket in this process to miss the gateway's heartbeat.
      await cp(after, channel, { recursive: true })
      await cp(`${after}.state.json`, state)
    }
    for (const release of releases) {
      await tool(repository, 'delorun/apps/release/src/local-release.ts', [
        '--version', release.version, '--summary', `Benchmark release ${release.version}`, '--out', channel, '--root', rootPath,
        '--targets-key', targetsKey, '--timestamp-key', timestampKey, '--log-entry-key', `${ECDSA_ENTRY}=${logEntryKey}`, '--state', state,
        '--log-submit', log.endpoints.submit, '--log-checkpoint', log.endpoints.checkpoint, '--log-tiles', log.endpoints.tiles,
        '--log-poll-seconds', '0', '--closures-from', release.directory, '--allow-builder-paths',
      ], `signing release ${release.version}`)
    }
    return channel
  }
}

/** A channel folder given with `--channel`, served from the run's origin. */
export interface CutChannel {
  /** The channel's loopback origin. */
  readonly origin: string
  /** The launcher's entry file, built for that origin and the newest root's own release log. */
  readonly launcher: string
  /** The launcher's npm package, packed beside it. */
  readonly launcherPackage: string
  /** The channel folder. */
  readonly live: string
  /** The release it names: the newest in `releases/download`. */
  readonly current: string
  /** The newest release root in its `root/` folder. */
  readonly root: number
  /**
   * Serve a channel directory from the channel's origin.
   * @param directory - the folder, or a snapshot of it.
   */
  serve(directory: string): void
  /**
   * Write a snapshot of the folder whose timestamp names an older release, for installing that release.
   * @param release - the older release.
   * @returns the snapshot's directory.
   */
  snapshot(release: string): Promise<string>
}

/**
 * The releases a channel folder holds, oldest first.
 * @param channel - the folder, with `releases/download/v<version>/` for each release.
 * @returns their versions.
 */
export function channelReleases(channel: string): string[] {
  return readdirSync(join(channel, 'releases', 'download')).filter(name => name.startsWith('v')).map(name => name.slice(1)).sort(compareReleases)
}

/**
 * Serve a channel folder given with `--channel`, and build the launcher for it.
 * @param tools - the repository, the working directory and the cleanup scope.
 * @param live - the channel folder.
 * @param keys - the folder holding the channel's `timestamp.pem`.
 * @returns the channel.
 * @throws {Error} when the folder holds no release or no root.
 */
export async function serveCutChannel(tools: ChannelTools, live: string, keys: string): Promise<CutChannel> {
  const { repository, directory, scope } = tools
  mkdirSync(directory, { recursive: true })
  const current = channelReleases(live).at(-1)
  if (current === undefined) throw new Error(`${live} holds no release under releases/download`)
  const roots = readdirSync(join(live, 'root')).map(name => /^(\d+)\.root\.json$/u.exec(name)).filter(match => match !== null).map(match => ({ file: join(live, 'root', match[0]), version: Number(match[1]) })).sort((a, b) => a.version - b.version)
  if (roots.length === 0) throw new Error(`${live} holds no root under root/`)
  let served = live
  const origin = await serveChannel(scope, () => served)
  const launcherOut = join(directory, 'launcher')
  await tool(repository, 'delorun/apps/npm-launcher/src/build.ts', [...roots.flatMap(root => ['--root', root.file]), '--out', launcherOut, '--channel-origin', origin, '--package-version', current], 'the launcher build')
  return {
    origin,
    launcher: join(launcherOut, 'package', 'dist', 'bin.js'),
    launcherPackage: join(launcherOut, `delorun-${current}.tgz`),
    live,
    current,
    root: Math.max(...roots.map(root => root.version)),
    serve(channelDirectory) {
      served = channelDirectory
    },
    async snapshot(release) {
      const target = join(directory, `snapshot-${release}`)
      await writeSnapshot({ channel: live, directory: target, release, timestampKey: join(keys, 'timestamp.pem'), now: Math.floor(Date.now() / 1000) })
      return target
    },
  }
}
