/**
 * The run folder on a rootless Docker engine. A rootless engine maps container uid 0 to the caller and every other
 * container uid and gid to a subordinate id, so the plugin container's user (the caller's numeric uid and gid) is a
 * stranger on the host and cannot write the run folder mounted at `/out`. {@link handOverOut} gives the folder to the
 * plugin's group before the plugin container starts, and {@link handBackOut} returns everything in it to the caller once
 * no container of the run is left. On a rootful engine both do nothing, since the container user is then the caller.
 *
 * The hand-over changes the group, never the owner. The host goes on writing in the folder while the plugin runs (the
 * observers' stage marks and report, the run log, the command log, the card), and a folder owned by the plugin's uid
 * would refuse those writes; the group gives the plugin write access without taking the host's away. The hand-over also
 * clears every "other" bit, so no one else can read or write the folder. A file the host reads back from the plugin must
 * exist, made by the host, before the hand-over: a plugin may create its own files with no group or other bits.
 *
 * Both steps run in a short-lived helper container of the run's own image (`--pull never`), with no network, every
 * capability dropped but what the step needs (`CHOWN`; the hand-back also `DAC_READ_SEARCH`, to enter folders the plugin
 * closed), no new privileges, and the folder as its only mount; as container uid 0 it acts as the caller. `chgrp` and
 * `chown` run with `-R -h` and without `-H` or `-L`, so a symbolic link the plugin planted changes only itself, and
 * `chmod -R` ignores the links it meets. Nothing outside the folder is reachable: the helper mounts nothing else, and a
 * hard link into the mount from the container's own files fails across filesystems.
 *
 * A marker beside the folder, `<outDir>.handed-over.json`, in the host-owned parent the plugin never sees, records a
 * hand-over and the process that made it until its hand-back ends, so {@link handBackStale} returns a folder whose run
 * stopped before its hand-back, and leaves alone a folder whose process still runs (another run on the same root).
 *
 * @module @delorun/tools/compat-bench/out-folder
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { engineIsRootless } from '../docker-engine.ts'
import { BENCH_LABEL, docker as realDocker, type DockerResult } from './docker.ts'

/** The suffix of the marker file beside a handed-over folder. */
export const HANDED_OVER_SUFFIX = '.handed-over.json'

/** A run folder and what its hand-over needs. */
export interface OutFolder {
  /** The host folder mounted at `/out`. */
  readonly outDir: string
  /** The run's image, present on this computer; the helper container runs it. */
  readonly image: string
  /** The run's id: every container of the run carries `delorun.bench.run=<runId>`. */
  readonly runId: string
  /** The plugin container's numeric group, which the folder is handed to. */
  readonly group: number
}

/** What the hand-over runs, replaceable in tests. */
export interface OutFolderDeps {
  /** Runs `docker <args>` to its end; a failing command resolves with its code. */
  readonly docker?: (args: readonly string[]) => Promise<DockerResult>
  /** Whether the engine is rootless; asks `docker info` when absent. */
  readonly rootless?: () => boolean
}

/** What a marker records: the folder and the process that handed it over. */
interface Marker extends OutFolder {
  /** The process that wrote the marker, or {@link NO_PROCESS} once a hand-back failed. */
  readonly pid: number
}

/**
 * The pid a marker records once its hand-back failed: no process holds it any more, so a later sweep retries it, even
 * one by the same long-lived process, whose own pid would read as running. `process.kill` would take 0 for this
 * process's group, so {@link running} reads it as not running.
 */
const NO_PROCESS = 0

/**
 * Write a marker whole: to a temporary name, then renamed into place, so a reader never sees half of one.
 * @param marker - the marker's path.
 * @param recorded - what it records.
 */
function writeMarker(marker: string, recorded: Readonly<Record<string, unknown>>): void {
  writeFileSync(`${marker}.${String(process.pid)}.tmp`, `${JSON.stringify(recorded)}\n`, { mode: 0o600 })
  renameSync(`${marker}.${String(process.pid)}.tmp`, marker)
}

/**
 * Record that no process holds a marker any more, after its hand-back failed. A marker that cannot be read is left as
 * it is, for the sweep to log.
 * @param marker - the marker's path.
 */
function releaseMarker(marker: string): void {
  let recorded: unknown
  try {
    recorded = JSON.parse(readFileSync(marker, 'utf8'))
  } catch {
    return
  }
  if (typeof recorded === 'object' && recorded !== null && !Array.isArray(recorded)) writeMarker(marker, { ...recorded as Record<string, unknown>, pid: NO_PROCESS })
}

/**
 * The marker path of a folder.
 * @param outDir - the folder.
 * @returns `<outDir>.handed-over.json`.
 */
export function markerPath(outDir: string): string {
  return `${outDir}${HANDED_OVER_SUFFIX}`
}

/**
 * Whether the engine on `PATH` is rootless.
 * @returns true when `docker info` lists `name=rootless`.
 * @throws Error when the engine does not answer.
 */
function askEngine(): boolean {
  return engineIsRootless((args) => {
    const result = spawnSync('docker', [...args], { encoding: 'utf8', timeout: 120_000 })
    return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? (result.error?.message ?? '') }
  })
}

/**
 * The `docker run` arguments of a helper container that runs one command on the folder.
 * @param folder - the folder.
 * @param capabilities - the capabilities added back after dropping all.
 * @param command - the command.
 * @returns the arguments after `docker`.
 */
export function helperArgs(folder: OutFolder, capabilities: readonly string[], command: readonly string[]): string[] {
  return [
    'run', '--rm', '--pull', 'never', '--network', 'none',
    '--label', BENCH_LABEL, '--label', 'delorun.bench.role=out-folder',
    '--cap-drop', 'ALL', ...capabilities.flatMap(capability => ['--cap-add', capability]),
    '--security-opt', 'no-new-privileges', '--user', '0:0',
    '--volume', `${folder.outDir}:/out`,
    // The command replaces the image's entrypoint, so nothing of the image runs with the added capabilities.
    '--entrypoint', command[0] ?? '', folder.image, ...command.slice(1),
  ]
}

/**
 * Hand the folder to the plugin's group, before the plugin container starts: its group becomes `folder.group`, the
 * group may read and write it and enter its folders, and no "other" bit is left.
 * @param folder - the folder; every folder the plugin writes into must already exist in it.
 * @param deps - the docker command and the engine check.
 * @returns true when it was handed over; false on a rootful engine, where nothing changes.
 * @throws Error when the helper container fails; the marker then stays, for the hand-back.
 */
export async function handOverOut(folder: OutFolder, deps: OutFolderDeps = {}): Promise<boolean> {
  if (!(deps.rootless ?? askEngine)()) return false
  if (!Number.isInteger(folder.group) || folder.group < 0) throw new Error(`the plugin group ${String(folder.group)} is not a numeric group`)
  // Written whole and renamed into place before the helper starts, so a marker that cannot be read was never followed by a hand-over.
  const marker = markerPath(folder.outDir)
  const recorded: Marker = { outDir: folder.outDir, image: folder.image, runId: folder.runId, group: folder.group, pid: process.pid }
  writeMarker(marker, recorded)
  const result = await (deps.docker ?? realDocker)(helperArgs(folder, ['CHOWN'], ['sh', '-c', `chgrp -R -h ${String(folder.group)} /out && chmod -R g+rwX,o-rwx /out`]))
  if (result.code !== 0) throw new Error(`handing ${folder.outDir} to the plugin's group failed: ${result.stderr.trim()}`)
  return true
}

/**
 * Return everything in a handed-over folder to the caller, once no container of the run is left.
 * @param folder - the folder.
 * @param deps - the docker command; the engine is not asked, since the marker records the hand-over.
 * @returns true when it was handed back; false when it was never handed over or the folder is gone.
 * @throws Error when a container of the run still exists or the helper container fails; the marker then stays, released
 * to {@link NO_PROCESS} so that a later sweep retries it.
 */
export async function handBackOut(folder: OutFolder, deps: OutFolderDeps = {}): Promise<boolean> {
  const marker = markerPath(folder.outDir)
  if (!existsSync(marker)) return false
  // `docker run --volume` would create a missing folder; a folder already removed has nothing to hand back.
  if (!existsSync(folder.outDir)) {
    rmSync(marker, { force: true })
    return false
  }
  const run = deps.docker ?? realDocker
  try {
    const left = await run(['ps', '--all', '--quiet', '--filter', `label=delorun.bench.run=${folder.runId}`])
    if (left.code !== 0) throw new Error(`listing the containers of run ${folder.runId} failed: ${left.stderr.trim()}`)
    if (left.stdout.trim() !== '') throw new Error(`a container of run ${folder.runId} still exists, so ${folder.outDir} stays with the plugin's group`)
    const result = await run(helperArgs(folder, ['CHOWN', 'DAC_READ_SEARCH'], ['chown', '-R', '-h', '0:0', '/out']))
    if (result.code !== 0) throw new Error(`handing ${folder.outDir} back failed: ${result.stderr.trim()}`)
  } catch (error) {
    releaseMarker(marker)
    throw error
  }
  rmSync(marker, { force: true })
  return true
}

/**
 * Whether a process runs.
 * @param pid - the process id; {@link NO_PROCESS} or any other id below 1 names no process.
 * @returns true when it runs, as any user; a reused id reads as running, which only delays a hand-back.
 */
function running(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM: the process runs as another user; ESRCH: no such process.
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * Read a marker, or say why it cannot be used.
 * @param marker - the marker's path.
 * @param folder - the folder holding it.
 * @returns the marker, or the reason, which names it and how to clear it.
 */
function readMarker(marker: string, folder: string): Marker | string {
  const outDir = marker.slice(0, -HANDED_OVER_SUFFIX.length)
  let recorded: Partial<Marker>
  try {
    recorded = JSON.parse(readFileSync(marker, 'utf8')) as Partial<Marker>
  } catch (error) {
    return `${marker} cannot be read (${error instanceof Error ? error.message : String(error)}). A marker is written whole before its hand-over starts, so no hand-over followed this one: delete it.`
  }
  // The marker may name only the folder beside it.
  if (recorded.outDir !== outDir || dirname(outDir) !== folder || typeof recorded.image !== 'string' || typeof recorded.runId !== 'string' || typeof recorded.group !== 'number' || typeof recorded.pid !== 'number') {
    return `${marker} does not describe the folder beside it, so it is left alone: check ${outDir}, then delete the marker.`
  }
  return { outDir, image: recorded.image, runId: recorded.runId, group: recorded.group, pid: recorded.pid }
}

/**
 * Hand back every folder under `root` (and one level of folders below it) whose marker is left, whose process has
 * ended and whose run has no container left: a run that stopped before its hand-back. A marker that cannot be used, or
 * a hand-back that fails, is logged and skipped, so it never stops the run that sweeps.
 * @param request - `root` holds run folders, or folders of run folders; `image` is the sweeping run's image, used when
 * a marker's image is no longer on this computer; `log` receives each skipped marker and failed hand-back.
 * @param deps - the docker command.
 * @returns the folders handed back.
 */
export async function handBackStale(request: { readonly root: string, readonly image: string, readonly log: (line: string) => void }, deps: OutFolderDeps = {}): Promise<string[]> {
  const run = deps.docker ?? realDocker
  const handed: string[] = []
  const { root } = request
  const folders = existsSync(root) ? [root, ...readdirSync(root).map(name => join(root, name)).filter(path => statSync(path).isDirectory())] : []
  for (const folder of folders) {
    for (const name of readdirSync(folder).filter(each => each.endsWith(HANDED_OVER_SUFFIX))) {
      const marker = readMarker(join(folder, name), folder)
      if (typeof marker === 'string') {
        request.log(marker)
        continue
      }
      if (running(marker.pid)) continue
      const left = await run(['ps', '--all', '--quiet', '--filter', `label=delorun.bench.run=${marker.runId}`])
      if (left.code !== 0 || left.stdout.trim() !== '') continue
      let image = marker.image
      if ((await run(['image', 'inspect', '--format', '{{.Id}}', image])).code !== 0) {
        request.log(`the image ${image} that handed ${marker.outDir} over is gone; ${request.image} hands it back`)
        image = request.image
      }
      try {
        if (await handBackOut({ outDir: marker.outDir, image, runId: marker.runId, group: marker.group }, deps)) handed.push(marker.outDir)
      } catch (error) {
        request.log(`${marker.outDir} was not handed back, so a later run tries again: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }
  return handed
}
