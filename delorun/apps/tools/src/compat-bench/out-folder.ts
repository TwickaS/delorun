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
 * hand-over until its hand-back ends, so {@link handBackStale} returns a folder whose run stopped before its hand-back.
 *
 * @module @delorun/tools/compat-bench/out-folder
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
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
  writeFileSync(markerPath(folder.outDir), `${JSON.stringify({ outDir: folder.outDir, image: folder.image, runId: folder.runId, group: folder.group })}\n`, { mode: 0o600 })
  const result = await (deps.docker ?? realDocker)(helperArgs(folder, ['CHOWN'], ['sh', '-c', `chgrp -R -h ${String(folder.group)} /out && chmod -R g+rwX,o-rwx /out`]))
  if (result.code !== 0) throw new Error(`handing ${folder.outDir} to the plugin's group failed: ${result.stderr.trim()}`)
  return true
}

/**
 * Return everything in a handed-over folder to the caller, once no container of the run is left.
 * @param folder - the folder.
 * @param deps - the docker command; the engine is not asked, since the marker records the hand-over.
 * @returns true when it was handed back; false when it was never handed over or the folder is gone.
 * @throws Error when a container of the run still exists or the helper container fails; the marker then stays.
 */
export async function handBackOut(folder: OutFolder, deps: OutFolderDeps = {}): Promise<boolean> {
  if (!existsSync(markerPath(folder.outDir))) return false
  // `docker run --volume` would create a missing folder; a folder already removed has nothing to hand back.
  if (!existsSync(folder.outDir)) {
    rmSync(markerPath(folder.outDir), { force: true })
    return false
  }
  const run = deps.docker ?? realDocker
  const left = await run(['ps', '--all', '--quiet', '--filter', `label=delorun.bench.run=${folder.runId}`])
  if (left.code !== 0) throw new Error(`listing the containers of run ${folder.runId} failed: ${left.stderr.trim()}`)
  if (left.stdout.trim() !== '') throw new Error(`a container of run ${folder.runId} still exists, so ${folder.outDir} stays with the plugin's group`)
  const result = await run(helperArgs(folder, ['CHOWN', 'DAC_READ_SEARCH'], ['chown', '-R', '-h', '0:0', '/out']))
  if (result.code !== 0) throw new Error(`handing ${folder.outDir} back failed: ${result.stderr.trim()}`)
  rmSync(markerPath(folder.outDir), { force: true })
  return true
}

/**
 * Hand back every folder under `root` (and one level of folders below it) whose marker is left and whose run has no
 * container left: a run that stopped before its hand-back.
 * @param root - the folder holding run folders, or folders of run folders.
 * @param deps - the docker command.
 * @returns the folders handed back; a folder whose run still has a container stays as it is.
 */
export async function handBackStale(root: string, deps: OutFolderDeps = {}): Promise<string[]> {
  const handed: string[] = []
  const folders = existsSync(root) ? [root, ...readdirSync(root).map(name => join(root, name)).filter(path => statSync(path).isDirectory())] : []
  for (const folder of folders) {
    for (const name of readdirSync(folder).filter(each => each.endsWith(HANDED_OVER_SUFFIX))) {
      const marker = join(folder, name)
      const outDir = marker.slice(0, -HANDED_OVER_SUFFIX.length)
      const recorded = JSON.parse(readFileSync(marker, 'utf8')) as Partial<OutFolder>
      // The marker may name only the folder beside it.
      if (recorded.outDir !== outDir || dirname(outDir) !== folder || typeof recorded.image !== 'string' || typeof recorded.runId !== 'string' || typeof recorded.group !== 'number') throw new Error(`${marker} does not describe the folder beside it`)
      const left = await (deps.docker ?? realDocker)(['ps', '--all', '--quiet', '--filter', `label=delorun.bench.run=${recorded.runId}`])
      if (left.code !== 0 || left.stdout.trim() !== '') continue
      if (await handBackOut({ outDir, image: recorded.image, runId: recorded.runId, group: recorded.group }, deps)) handed.push(outDir)
    }
  }
  return handed
}
