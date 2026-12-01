/**
 * Whether the process a profile's home lock names is that home's home process (#269, Fable's review P1). `checkHolder`
 * proves only that the record's process id, start identity and pid namespace match a live process. Anything that can
 * write the home can rewrite the record to name another process, copying its start identity from `/proc/<pid>/stat`,
 * which any process can read. A signal must therefore rest on evidence from outside the record too:
 *
 * - the start identity, as `checkHolder` reads it;
 * - the process runs as the checking user (real and effective user id, `program.ts`);
 * - its argument vector runs an entry file under the release the record names: `<home>/runtimes/<runtime>/`, or a
 *   composed tree of that release, `<home>/changes/harness/<runtime>/run/<64 hex>/` (the harness hand-off), or the
 *   checking command's own entry file, which is how a source checkout's `delorun` starts its home process;
 * - where the system reports the executable the kernel runs (Linux's `/proc/<pid>/exe`), it lies under the same
 *   release roots, as the store's Node does, or is the checking command's own Node (`process.execPath` by default). A
 *   person's `tail`, `vim` or `rsync` of a release file names that file in its arguments but runs another executable.
 *
 * Anything else is `unconfirmed`, and no caller signals an unconfirmed holder. A process can rewrite its own argument
 * vector but not another's, so a rewritten record cannot make an unrelated process pass.
 *
 * The checking command's own entry matches whatever home the process runs for: from one source checkout, a record in
 * one home rewritten to name the home process of another home started from the same checkout is confirmed. That is a
 * process of the same user, running the same code, and only a source checkout starts one this way; reading another
 * process's environment to tell the homes apart is more than the check needs.
 *
 * What the check does not tell apart: the command words and the profile. A home process starts as `delorun`,
 * `delorun start`, `delorun start --foreground` or `delorun recover rollback`, and the launcher passes the profile in
 * `DELORUN_PROFILE`, not in the arguments, so neither is required. A record rewritten to name another `delorun` process
 * of the same home and release, such as another profile's home process or a `delorun logs` in a terminal, passes, and
 * such a process can get `SIGTERM`. That is a Delorun command the record's writer could end itself, as it runs as the
 * same user. A process that the writer started itself to look like Delorun can pass too, and signalling it ends only
 * the writer's own process.
 *
 * What a check cannot close: the process can exit between the check and the signal, and a new process can take its id.
 * Without a pidfd, which Node does not offer, that window stays. It is bounded by the few system calls between the
 * check and `kill`, and by the kernel handing out process ids in order, so the id would have to wrap around the whole
 * pid space in that time.
 *
 * @module @delorun/home/home-process-check
 */
import { isAbsolute, join, normalize, relative, sep } from 'node:path'
import { realpathSync } from 'node:fs'
import { DELORUN_HOME_ENTRIES, RUNTIME_VERSION_MAX_LENGTH, RUNTIME_VERSION_PATTERN } from '@delorun/contract-home-layout'
import { checkHolder, SYSTEM_PROCESS_TABLE, type HolderCheck, type ProcessHolder, type ProcessTable } from './holder.ts'

/** What a home process of the home runs, as the checking command knows it. */
export interface HomeProcessExpectation {
  /** The resolved Delorun home. */
  readonly home: string
  /**
   * The checking command's own entry file, which a home process started from the same place also runs: a source
   * checkout's `delorun`. Absent for the launcher, whose home processes run only from the store.
   */
  readonly ownEntry?: string
  /**
   * The checking command's own Node, which a home process it started from a source checkout runs; `process.execPath`
   * by default.
   */
  readonly ownExecutable?: string
}

const VERSION = new RegExp(RUNTIME_VERSION_PATTERN, 'u')
const COMPOSED_RUN = /^[0-9a-f]{64}$/u

/**
 * Whether a text is a runtime version: contract C1's pattern and length.
 * @param text - the text.
 * @returns `true` for a version.
 */
export function isRuntimeVersionText(text: string): boolean {
  return text.length <= RUNTIME_VERSION_MAX_LENGTH && VERSION.test(text)
}

/**
 * The home's path, and its real path when that differs, so an argument vector written with either is recognised.
 * @param home - the resolved home.
 * @returns one or two paths.
 */
function homePaths(home: string): string[] {
  const paths = [normalize(home)]
  try {
    const real = realpathSync.native(home)
    if (real !== paths[0]) paths.push(real)
  } catch (_unresolvable) {
    // The lexical path alone.
  }
  return paths
}

/**
 * Whether an absolute, normalised path is an entry file of the release: under its runtime directory or one of its
 * composed trees.
 * @param path - the path.
 * @param homes - the home's paths.
 * @param runtime - the release the record names, already checked as a version.
 * @returns `true` when the path lies under one of them.
 */
function releaseEntry(path: string, homes: readonly string[], runtime: string): boolean {
  for (const home of homes) {
    if (path.startsWith(`${join(home, DELORUN_HOME_ENTRIES.runtimes, runtime)}${sep}`)) return true
    const composed = relative(join(home, DELORUN_HOME_ENTRIES.changes, 'harness', runtime, 'run'), path).split(sep)
    if (composed.length > 1 && COMPOSED_RUN.test(composed[0]!)) return true
  }
  return false
}

/**
 * Whether an executable the kernel reports is one a home process of the release runs: under the release's roots, or the
 * checking command's own Node.
 * @param executable - the resolved executable.
 * @param expected - the home and the checking command's own Node.
 * @param runtime - the release the record names.
 * @returns `true` when it is.
 */
export function runsReleaseExecutable(executable: string, expected: HomeProcessExpectation, runtime: string): boolean {
  if (!isRuntimeVersionText(runtime) || !isAbsolute(executable)) return false
  const path = normalize(executable)
  return path === normalize(expected.ownExecutable ?? process.execPath) || releaseEntry(path, homePaths(expected.home), runtime)
}

/**
 * Whether an argument vector runs Delorun from the release a record names, in the home.
 * @param argv - the live process's argument vector, the executable first.
 * @param expected - the home and the checking command's own entry.
 * @param runtime - the release the record names.
 * @returns `true` when an argument after the executable is an absolute entry file under the release, one of its
 *   composed trees, or the checking command's own entry.
 */
export function runsDelorunRelease(argv: readonly string[], expected: HomeProcessExpectation, runtime: string): boolean {
  if (!isRuntimeVersionText(runtime)) return false
  const homes = homePaths(expected.home)
  const own = expected.ownEntry !== undefined && isAbsolute(expected.ownEntry) ? normalize(expected.ownEntry) : undefined
  for (let at = 1; at < argv.length; at++) {
    const argument = argv[at]!
    if (!isAbsolute(argument)) continue
    const path = normalize(argument)
    if (path === own || releaseEntry(path, homes, runtime)) return true
  }
  return false
}

/**
 * Check a home lock's holder with evidence from inside and outside its record: {@link checkHolder}'s start identity and
 * pid namespace, then the user the live process runs as and what it runs. Only `confirmed` permits a signal.
 * @param holder - the lock record's process fields and the release it names.
 * @param expected - the home and the checking command's own entry.
 * @param table - the processes; the operating system's by default.
 * @returns `checkHolder`'s outcome, with `confirmed` narrowed to a process that runs Delorun from the recorded release.
 */
export function checkHomeProcess(holder: ProcessHolder & { readonly runtime: string }, expected: HomeProcessExpectation, table: ProcessTable = SYSTEM_PROCESS_TABLE): HolderCheck {
  const check = checkHolder(holder, table)
  if (check.kind !== 'confirmed') return check
  const program = table.program?.(holder.pid)
  const uid = table.userId?.()
  if (program === undefined || uid === undefined) return { kind: 'unconfirmed', reason: 'program-unreadable' }
  if (program.uid !== uid) return { kind: 'unconfirmed', reason: 'other-user' }
  if (!runsDelorunRelease(program.argv, expected, holder.runtime)) return { kind: 'unconfirmed', reason: 'not-a-home-process' }
  if (program.executable !== undefined && !runsReleaseExecutable(program.executable, expected, holder.runtime)) return { kind: 'unconfirmed', reason: 'not-a-home-process' }
  return check
}
