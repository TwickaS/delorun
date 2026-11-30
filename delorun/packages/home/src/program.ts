/**
 * What a live process runs, as the operating system reports it: the user it runs as and its argument vector. This is
 * evidence from outside any record a process writes, so it can tell a home process from another process that a
 * rewritten lock record names (#269). A process can rewrite its own argument vector but not another's.
 * - **Linux.** The real and effective user ids from `/proc/<pid>/status` (both must be equal for the reading to count),
 *   and the argument vector from `/proc/<pid>/cmdline`, split at its NUL bytes.
 * - **macOS.** `ps -o uid=,args=`, read with `LC_ALL=C`. `ps` joins the arguments with spaces, so the vector is split at
 *   whitespace: an argument that holds a space, such as a home path with one, does not survive, and a check that needs
 *   it then fails closed.
 * - **Elsewhere.** Nothing is read.
 * @module @delorun/home/program
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

/** A live process's user and argument vector. */
export interface ProcessProgram {
  /** The user id it runs as. */
  readonly uid: number
  /** Its argument vector, the executable first. */
  readonly argv: readonly string[]
}

/**
 * Read a Linux process's user and argument vector from `/proc`.
 * @param pid - the process id.
 * @returns the program, or `undefined` when either file cannot be read or the real and effective user ids differ.
 */
export function linuxProcessProgram(pid: number): ProcessProgram | undefined {
  try {
    const status = readFileSync(`/proc/${String(pid)}/status`, 'utf8')
    const ids = /^Uid:\s+(\d+)\s+(\d+)/mu.exec(status)
    if (ids === null || ids[1] !== ids[2]) return undefined
    const cmdline = readFileSync(`/proc/${String(pid)}/cmdline`, 'utf8')
    const argv = cmdline.split('\0')
    if (argv.at(-1) === '') argv.pop()
    return argv.length === 0 ? undefined : { uid: Number(ids[1]), argv }
  } catch (_unreadable) {
    return undefined
  }
}

/**
 * Parse `ps -o uid=,args=`'s line for one process.
 * @param text - what `ps` printed.
 * @returns the program, or `undefined` when the line does not read.
 */
export function parsePsProgram(text: string): ProcessProgram | undefined {
  const match = /^\s*(\d+)\s+(\S.*?)\s*$/u.exec(text)
  if (match === null) return undefined
  return { uid: Number(match[1]), argv: match[2]!.split(/\s+/u) }
}

/**
 * Read a macOS process's user and argument vector with `ps`.
 * @param pid - the process id.
 * @returns the program, or `undefined` when `ps` fails or prints nothing that reads.
 */
export function darwinProcessProgram(pid: number): ProcessProgram | undefined {
  try {
    return parsePsProgram(execFileSync('/bin/ps', ['-o', 'uid=,args=', '-p', String(pid)], { encoding: 'utf8', env: { LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000 }))
  } catch (_failed) {
    // `ps` exits with status 1 for a process that does not exist; any failure reads as unknown.
    return undefined
  }
}

/**
 * Read a live process's user and argument vector on this operating system.
 * @param pid - the process id.
 * @returns the program, or `undefined` where it cannot be read.
 */
export function readProcessProgram(pid: number): ProcessProgram | undefined {
  if (process.platform === 'linux') return linuxProcessProgram(pid)
  if (process.platform === 'darwin') return darwinProcessProgram(pid)
  return undefined
}
