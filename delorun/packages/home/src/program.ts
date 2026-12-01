/**
 * What a live process runs, as the operating system reports it: the user it runs as and its argument vector. This is
 * evidence from outside any record a process writes, so it can tell a home process from another process that a
 * rewritten lock record names (#269). A process can rewrite its own argument vector but not another's.
 * - **Linux.** The real and effective user ids from `/proc/<pid>/status` (both must be equal for the reading to count),
 *   the argument vector from `/proc/<pid>/cmdline`, split at its NUL bytes, and the executable the kernel runs, from
 *   the `/proc/<pid>/exe` link, which the process cannot change.
 * - **macOS.** `ps -ww -o uid=,args=`, read with `LC_ALL=C`; `-ww` keeps `ps` from cutting the line at its terminal
 *   width, which it takes as 79 columns when no output is a terminal. `ps` joins the arguments with spaces, so the vector
 *   is split at whitespace: an argument that holds a space, such as a home path with one, does not survive, and a check
 *   that needs it then fails closed. No executable is read.
 * - **Elsewhere.** Nothing is read.
 * @module @delorun/home/program
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, readlinkSync } from 'node:fs'

/** A live process's user and argument vector. */
export interface ProcessProgram {
  /** The user id it runs as. */
  readonly uid: number
  /** Its argument vector, the executable first. */
  readonly argv: readonly string[]
  /** The executable the kernel runs, resolved, where the system reports it: Linux's `/proc/<pid>/exe`. */
  readonly executable?: string
}

/**
 * Read a Linux process's user and argument vector from `/proc`.
 * @param pid - the process id.
 * @returns the program, or `undefined` when a file or the executable's link cannot be read, or the real and effective
 *   user ids differ.
 */
export function linuxProcessProgram(pid: number): ProcessProgram | undefined {
  try {
    const status = readFileSync(`/proc/${String(pid)}/status`, 'utf8')
    const ids = /^Uid:\s+(\d+)\s+(\d+)/mu.exec(status)
    if (ids === null || ids[1] !== ids[2]) return undefined
    const cmdline = readFileSync(`/proc/${String(pid)}/cmdline`, 'utf8')
    const argv = cmdline.split('\0')
    if (argv.at(-1) === '') argv.pop()
    const executable = readlinkSync(`/proc/${String(pid)}/exe`)
    return argv.length === 0 ? undefined : { uid: Number(ids[1]), argv, executable }
  } catch (_unreadable) {
    return undefined
  }
}

/**
 * Parse `ps -ww -o uid=,args=`'s line for one process.
 * @param text - what `ps` printed.
 * @returns the program, or `undefined` when the line does not read.
 */
export function parsePsProgram(text: string): ProcessProgram | undefined {
  const match = /^\s*(\d+)\s+(\S.*?)\s*$/u.exec(text)
  if (match === null) return undefined
  return { uid: Number(match[1]), argv: match[2]!.split(/\s+/u) }
}

/**
 * Read a macOS process's user and argument vector with `ps -ww`.
 * @param pid - the process id.
 * @returns the program, or `undefined` when `ps` fails or prints nothing that reads.
 */
export function darwinProcessProgram(pid: number): ProcessProgram | undefined {
  try {
    return parsePsProgram(execFileSync('/bin/ps', ['-ww', '-o', 'uid=,args=', '-p', String(pid)], { encoding: 'utf8', env: { LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000 }))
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
