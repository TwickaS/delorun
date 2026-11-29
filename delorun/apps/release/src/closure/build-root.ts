/**
 * The directory `build-closure` exports a commit's tree to and stages each platform in. A reproducible build uses the
 * fixed root `closure.json` names, because bundlers embed absolute paths and every builder must embed the same ones;
 * one build at a time holds it through a lock file beside it, `<root>.lock`, which records the holder's process id and
 * is created exclusively and whole, linked from a temporary file, so a second build on the computer refuses instead of
 * removing the first one's tree. A build from existing artifacts already embeds the worktree's paths and is local only,
 * so it takes a fresh directory `<root>-<suffix>` of its own, whose marker records the holder's process id, and any
 * number run side by side. A claimed root is released, its lock or its own directory removed, when the build ends; a
 * build killed by a signal leaves the lock, and the next build's refusal names the process and whether it still runs.
 *
 * @module @delorun/release/closure/build-root
 */
import { randomBytes } from 'node:crypto'
import { closeSync, constants, existsSync, fstatSync, linkSync, openSync, readSync, rmSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

/** The marker that identifies a build root `build-closure` created, so it never removes another directory. */
export const BUILD_ROOT_MARKER = '.delorun-release-build-root'

/** How a build claims its root: the shared fixed root under a lock, or a fresh directory of its own. */
export type BuildRootKind = 'fixed' | 'unique'

/** A build root this process holds. */
export interface ClaimedBuildRoot {
  /** The directory, empty but for {@link BUILD_ROOT_MARKER}, which names this process in a unique root. */
  readonly path: string
  /** Gives the root up: removes the lock of a fixed root, or the whole directory of a unique one. */
  readonly release: () => Promise<void>
}

/** The fixed root is held by another build, or by a build that ended without giving it up. */
export class BuildRootBusyError extends Error {
  /** The lock file. */
  readonly lock: string
  /** The process id the lock records, or `undefined` when the file names none. */
  readonly holder: number | undefined
  /** Whether that process still runs. */
  readonly running: boolean

  /**
   * @param lock - the lock file.
   * @param holder - the process id the lock records, or `undefined` when the file names none.
   * @param running - whether that process still runs.
   */
  constructor(lock: string, holder: number | undefined, running: boolean) {
    super(running
      ? runningHolderMessage(lock, holder!)
      : `${lock} names ${holder === undefined ? 'no process' : `process ${String(holder)}, which has ended`}; if no build-closure runs on this computer, remove the lock and run again`)
    this.name = 'BuildRootBusyError'
    this.lock = lock
    this.holder = holder
    this.running = running
  }
}

/**
 * The refusal for a lock whose recorded process runs: usually another build, but a process id is reused, so the
 * process may be unrelated to a build that ended without giving the root up.
 * @param lock - the lock file.
 * @param holder - the process id it records.
 * @returns the message.
 */
export function runningHolderMessage(lock: string, holder: number): string {
  return `${lock} names process ${String(holder)}, which runs: another build holds the build root. If \`ps -p ${String(holder)} -o args=\` shows no build-closure, the id belongs to an unrelated process since a build ended without giving the root up; remove the lock and run again`
}

/**
 * Whether a process runs.
 * @param pid - its id.
 * @returns true when it exists, even when this user may not signal it.
 */
export function processRuns(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // ESRCH means no such process; EPERM means it exists under another user.
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** What reading a lock or a marker found. */
export type RecordRead =
  | { readonly state: 'absent' }
  | { readonly state: 'irregular' }
  | { readonly state: 'file', readonly text: string }

/** The most a lock or marker file holds that is read: a process id and a newline fit many times over. */
const RECORD_READ_LIMIT = 64

/**
 * Read a lock or a marker: a regular file, never through a link, of which at most 64 bytes are read. It is opened
 * without blocking and checked after it is opened, so a FIFO or a link put in its place cannot hang or redirect the
 * reader.
 * @param path - the file.
 * @returns its text; `absent` when nothing is there; `irregular` for a link, a directory, a FIFO or any other file that
 *   is not a regular file.
 * @throws Error when the file exists and cannot be opened or read for another reason.
 */
export function readRecord(path: string): RecordRead {
  let fd: number
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return { state: 'absent' }
    // ELOOP: the path is a link; ENXIO: a socket.
    if (code === 'ELOOP' || code === 'ENXIO') return { state: 'irregular' }
    throw error
  }
  try {
    if (!fstatSync(fd).isFile()) return { state: 'irregular' }
    const bytes = Buffer.alloc(RECORD_READ_LIMIT)
    return { state: 'file', text: bytes.subarray(0, readSync(fd, bytes, 0, bytes.length, 0)).toString('utf8') }
  } finally {
    closeSync(fd)
  }
}

/**
 * The process a lock or a marker records.
 * @param text - the file's text.
 * @returns the process id, or undefined when the text names none.
 */
export function recordedProcess(text: string): number | undefined {
  const pid = Number.parseInt(text, 10)
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined
}

/**
 * Create a lock or a marker that records this process, atomically: the id is written to a temporary file beside it,
 * which is then linked to the path, so the path either does not exist or holds the whole id, never an empty file.
 * @param path - the file to create.
 * @throws Error with the code `EEXIST` when the path exists; the temporary file is removed either way.
 */
export function createRecord(path: string): void {
  const temporary = `${path}.${String(process.pid)}.${randomBytes(4).toString('hex')}.tmp`
  writeFileSync(temporary, `${String(process.pid)}\n`, { flag: 'wx', mode: 0o644 })
  try {
    linkSync(temporary, path)
  } finally {
    rmSync(temporary, { force: true })
  }
}

/**
 * Empty a root this command created, or create it.
 * @param root - the directory.
 * @throws Error when the directory exists without {@link BUILD_ROOT_MARKER} as a regular file.
 */
async function freshRoot(root: string): Promise<void> {
  if (existsSync(root)) {
    if (readRecord(join(root, BUILD_ROOT_MARKER)).state !== 'file') throw new Error(`${root} exists and was not created by build-closure; remove it by hand`)
    await rm(root, { recursive: true, force: true })
  }
  await mkdir(root, { recursive: true, mode: 0o755 })
  await writeFile(join(root, BUILD_ROOT_MARKER), '')
}

/**
 * Claim a build root for one build.
 * @param root - the fixed root `closure.json` names.
 * @param kind - `fixed` for a reproducible build, `unique` for a build from existing artifacts.
 * @returns the claimed directory and the function that gives it up.
 * @throws BuildRootBusyError when another build holds the fixed root, or its lock outlived its build.
 * @throws Error when the lock is not a regular file, or the fixed root exists without {@link BUILD_ROOT_MARKER}.
 */
export async function claimBuildRoot(root: string, kind: BuildRootKind): Promise<ClaimedBuildRoot> {
  await mkdir(dirname(root), { recursive: true })
  if (kind === 'unique') {
    const path = await mkdtemp(`${root}-`)
    createRecord(join(path, BUILD_ROOT_MARKER))
    return { path, release: () => rm(path, { recursive: true, force: true }) }
  }
  const lock = `${root}.lock`
  try {
    createRecord(lock)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    const found = readRecord(lock)
    if (found.state === 'absent') throw new Error(`${lock} was given up while this build claimed the root; run again`)
    if (found.state === 'irregular') throw new Error(`${lock} is not a regular file, so no build wrote it; remove it by hand`)
    const holder = recordedProcess(found.text)
    throw new BuildRootBusyError(lock, holder, holder !== undefined && processRuns(holder))
  }
  try {
    await freshRoot(root)
  } catch (error) {
    await rm(lock, { force: true })
    throw error
  }
  return { path: root, release: () => rm(lock, { force: true }) }
}
