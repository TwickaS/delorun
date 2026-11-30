/**
 * Stage 2 `sandbox` groundwork (proto/sandbox-copyback, never main): copying a sandboxed build's output back out, under
 * L388 ("copying the output back follows no planted link").
 *
 * The build ran confined; the copy-back runs unconfined, with the person's access, so everything the build left is
 * hostile input to it. A build that plants `dist/key -> ~/.ssh/id_ed25519` and gets it followed has its secret copied
 * into `built/`, which the installed harness then serves or reads. A planted directory link can make the walk copy a
 * whole folder outside the copy. So the copy-back:
 *
 * - refuses a source root that is, or sits under, a symbolic link (the root is checked component by component);
 * - never follows a link while walking (`lstat` only), and opens each file with `O_NOFOLLOW`, checking that the open
 *   file is the inode `lstat` saw;
 * - copies a symbolic link as a link only when its target is relative and stays inside the root, first lexically while
 *   walking, then by the kernel's own resolution in the finished destination (a chain such as `a/esc -> b/up/../..`
 *   with `b/up -> ../..` passes the lexical test and fails the real one); a dangling link is refused, since nothing can
 *   say where it would lead;
 * - refuses FIFOs, sockets and device files;
 * - copies file content into new files (a hard link in the source becomes an independent file, so nothing written to
 *   the copy ever reaches the source's other links), with the mode reduced to 0644 or 0755 (no setuid, setgid or
 *   sticky bit), and no owner, extended attribute or time carried over;
 * - stops at a file and byte limit, so a build cannot fill the disk through it;
 * - writes into a fresh folder beside the destination and renames it into place only when everything passed, so a
 *   refusal leaves no partial output.
 *
 * Precondition, not checked here: no process of the build is alive. A live build process could swap a checked folder
 * for a link between the check and the open of a file beneath it; the inode check catches a swapped file, not a swapped
 * parent. bwrap guarantees it with its pid namespace (`--die-with-parent`, `--unshare-pid`); a Landlock-only build has
 * no pid namespace and needs its launcher to reap every descendant first.
 *
 * Not covered: the build can still choose what the output contains; reads through hard links the build made are
 * prevented by the build sandbox (a confined build cannot link a file it cannot see or is not granted), not here.
 */
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readlinkSync, readSync, realpathSync, renameSync, rmSync, symlinkSync, writeSync } from 'node:fs'
import type { Stats } from 'node:fs'
import { isAbsolute, join, posix, resolve, sep } from 'node:path'
import { randomBytes } from 'node:crypto'

/** Why a copy-back refused: one code per kind of planted or unsafe entry. */
export type CopyBackRefusal =
  | 'ROOT_NOT_DIRECTORY'
  | 'ROOT_UNDER_LINK'
  | 'DESTINATION_EXISTS'
  | 'LINK_ABSOLUTE'
  | 'LINK_OUTSIDE'
  | 'LINK_DANGLING'
  | 'SPECIAL_FILE'
  | 'CHANGED_DURING_COPY'
  | 'TOO_LARGE'

/** A refusal: the copy-back stopped and left nothing at the destination. */
export class CopyBackRefused extends Error {
  /** Which rule refused. */
  readonly code: CopyBackRefusal
  /** The path inside the source root that caused the refusal ('.' for the root). */
  readonly path: string
  constructor(code: CopyBackRefusal, path: string, detail?: string) {
    super(`copy-back refused ${path}: ${code}${detail === undefined ? '' : ` (${detail})`}`)
    this.name = 'CopyBackRefused'
    this.code = code
    this.path = path
  }
}

/** Where to copy from and to, and the limits. */
export interface CopyBackOptions {
  /** The build's output folder inside the work copy. */
  from: string
  /** The folder to create; it must not exist, and its parent must. */
  to: string
  /** At most this many entries (files, folders and links); default 200,000. */
  maxEntries?: number
  /** At most this many bytes of file content; default 4 GiB. */
  maxBytes?: number
}

/** What a successful copy-back copied. */
export interface CopyBackReport {
  /** Regular files, copied as new files. */
  files: number
  /** Folders below the root. */
  directories: number
  /** Symbolic links, each staying inside the output. */
  links: number
  /** Bytes of file content. */
  bytes: number
}

const CHUNK = 1 << 20

/**
 * Copy a sandboxed build's output to `to`, following no link; throws CopyBackRefused and leaves nothing on refusal.
 *
 * @param options - the output folder, the destination to create, and the entry and byte limits
 * @returns what was copied: files, folders, links and bytes of content
 */
export function copyBack(options: CopyBackOptions): CopyBackReport {
  const from = resolve(options.from)
  const to = resolve(options.to)
  const maxEntries = options.maxEntries ?? 200_000
  const maxBytes = options.maxBytes ?? 4 * 1024 ** 3
  checkRoot(from)
  if (lstatExists(to)) throw new CopyBackRefused('DESTINATION_EXISTS', '.', to)
  const staging = `${to}.partial-${randomBytes(6).toString('hex')}`
  mkdirSync(staging, { mode: 0o700 })
  const report: CopyBackReport = { files: 0, directories: 0, links: 0, bytes: 0 }
  const links: string[] = []
  const buffer = Buffer.allocUnsafe(CHUNK)
  try {
    const walk = (relative: string): void => {
      const source = relative === '.' ? from : join(from, relative)
      for (const name of readdirSync(source).sort()) {
        const childRelative = relative === '.' ? name : posix.join(relative, name)
        const childSource = join(from, childRelative)
        const childTarget = join(staging, childRelative)
        if (report.files + report.directories + report.links >= maxEntries) throw new CopyBackRefused('TOO_LARGE', childRelative, `more than ${maxEntries} entries`)
        const stat = lstatSync(childSource)
        if (stat.isSymbolicLink()) {
          const target = readlinkSync(childSource)
          if (isAbsolute(target)) throw new CopyBackRefused('LINK_ABSOLUTE', childRelative, target)
          const lexical = posix.normalize(posix.join(posix.dirname(childRelative), target))
          if (lexical === '..' || lexical.startsWith('../')) throw new CopyBackRefused('LINK_OUTSIDE', childRelative, target)
          symlinkSync(target, childTarget)
          links.push(childRelative)
          report.links++
        } else if (stat.isDirectory()) {
          mkdirSync(childTarget, { mode: 0o755 })
          report.directories++
          walk(childRelative)
          chmodSync(childTarget, 0o755)
        } else if (stat.isFile()) {
          report.bytes += copyFile(childSource, childTarget, stat, childRelative, buffer, maxBytes - report.bytes)
          report.files++
        } else {
          throw new CopyBackRefused('SPECIAL_FILE', childRelative, kind(stat))
        }
      }
    }
    walk('.')
    // The lexical test above cannot see a chain of links with `..` in it; the kernel's resolution in the finished copy,
    // which nothing else writes to, is the authority. `realpathSync.native` is realpath(3); the JavaScript
    // `realpathSync` normalises `..` in a link's target lexically, which is the very mistake this check exists to catch.
    const stagingReal = realpathSync.native(staging)
    for (const link of links) {
      let real: string
      try {
        real = realpathSync.native(join(staging, link))
      } catch {
        throw new CopyBackRefused('LINK_DANGLING', link, readlinkSync(join(staging, link)))
      }
      if (real !== stagingReal && !real.startsWith(stagingReal + sep)) throw new CopyBackRefused('LINK_OUTSIDE', link, readlinkSync(join(staging, link)))
    }
    chmodSync(staging, 0o755)
    renameSync(staging, to)
    return report
  } catch (error) {
    rmSync(staging, { recursive: true, force: true })
    throw error
  }
}

/** The source root must be a real folder reached through no link at all. */
function checkRoot(from: string): void {
  let stat: Stats
  try {
    stat = lstatSync(from)
  } catch {
    throw new CopyBackRefused('ROOT_NOT_DIRECTORY', '.', from)
  }
  if (stat.isSymbolicLink()) throw new CopyBackRefused('ROOT_UNDER_LINK', '.', from)
  if (!stat.isDirectory()) throw new CopyBackRefused('ROOT_NOT_DIRECTORY', '.', from)
  const real = realpathSync.native(from)
  if (real !== from) throw new CopyBackRefused('ROOT_UNDER_LINK', '.', `${from} resolves to ${real}`)
}

function copyFile(source: string, target: string, seen: Stats, relative: string, buffer: Buffer, budget: number): number {
  // O_NONBLOCK: a FIFO swapped in after the lstat must not hang the open; the inode check then refuses it.
  const input = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const opened = fstatSync(input)
    if (!opened.isFile() || opened.ino !== seen.ino || opened.dev !== seen.dev) throw new CopyBackRefused('CHANGED_DURING_COPY', relative)
    if (opened.size > budget) throw new CopyBackRefused('TOO_LARGE', relative, 'over the byte limit')
    const mode = (opened.mode & 0o111) !== 0 ? 0o755 : 0o644
    const output = openSync(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode)
    let total = 0
    try {
      for (;;) {
        const read = readSync(input, buffer, 0, CHUNK, null)
        if (read === 0) break
        total += read
        if (total > budget) throw new CopyBackRefused('TOO_LARGE', relative, 'over the byte limit')
        let written = 0
        while (written < read) written += writeSync(output, buffer, written, read - written)
      }
    } finally {
      closeSync(output)
    }
    chmodSync(target, mode)
    return total
  } finally {
    closeSync(input)
  }
}

function kind(stat: Stats): string {
  if (stat.isFIFO()) return 'fifo'
  if (stat.isSocket()) return 'socket'
  if (stat.isCharacterDevice()) return 'character device'
  if (stat.isBlockDevice()) return 'block device'
  return 'unknown'
}

function lstatExists(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}
