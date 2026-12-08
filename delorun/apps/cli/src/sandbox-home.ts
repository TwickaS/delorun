/**
 * `delorun` inside a Delorun chat sandbox. bubblewrap mounts an empty read-only tmpfs over the protected home there, with
 * only C1's read exemptions bound into it, so the folder shows mode 0755 although its real mode is 0700, and every
 * record, lock and socket a command reads is missing. Run there, a command that needs the home used to stop on the
 * `HOME_MODE` check and advise `chmod 700` on a folder that is already private, fail on a read-only file system when it
 * created the home's tree, or worse, read the missing lock and report that Delorun is not running while it ran the chat.
 *
 * So inside the sandbox ({@link insideBwrapSandbox}) every command that needs the home is refused before it reads
 * anything, saying where to run it; the commands that never touch the home ({@link runsWithoutHome}) run as anywhere
 * else. Outside bubblewrap, a `HOME_MODE` refusal raised while the launcher's marker is set is replaced by the same
 * honest message ({@link sandboxHomeFailure}).
 *
 * @module @delorun/cli/sandbox-home
 */
import { HomeLayoutError, insideBwrapSandbox, SANDBOX_VIEW_ENV } from '@delorun/home'
import { CliError, EXIT } from './exit.ts'

/** What a command that needs the home tells the person when the chat sandbox hides it. */
export const SANDBOX_HOME_MESSAGE = 'Delorun\'s folder is hidden inside the chat sandbox, so this command cannot use it here. Run this command in the studio\'s terminal outside the sandbox, or from a chat with full access. The folder itself is fine; do not change its permissions.'

/**
 * Whether a failure is the home-mode refusal a chat sandbox's fake mode bits cause: a `HOME_MODE` refusal that
 * carries the `chmod` fix (the mode-bits case; a symbolic link or another user's folder carries none), raised while
 * Delorun's own launcher marker is set.
 * @param error - the failure.
 * @param env - the environment that may carry the launcher's marker.
 * @returns true for a mode-bits refusal inside a Delorun chat sandbox.
 */
export function isSandboxHomeMode(error: unknown, env: Readonly<Record<string, string | undefined>>): error is HomeLayoutError {
  return error instanceof HomeLayoutError && error.code === 'HOME_MODE' && error.fix !== undefined && env[SANDBOX_VIEW_ENV] === '1'
}

/**
 * Replace a sandbox-caused home-mode refusal with the honest one.
 * @param error - the failure a command raised.
 * @param env - the environment that may carry the launcher's marker.
 * @returns {@link SANDBOX_HOME_MESSAGE} as a failure for a sandbox-caused refusal; `error` itself otherwise.
 */
export function sandboxHomeFailure(error: unknown, env: Readonly<Record<string, string | undefined>>): unknown {
  return isSandboxHomeMode(error, env) ? new CliError(EXIT.failed, SANDBOX_HOME_MESSAGE) : error
}

/**
 * Whether a command line runs without the Delorun home: `delorun plugin new` and `delorun plugin check` write and read
 * only the folder they are given. `--help`, `help` and `--version` never reach this check.
 * @param argv - the arguments after `delorun`, the command first.
 * @returns true for a command that needs no home.
 */
export function runsWithoutHome(argv: readonly string[]): boolean {
  const [command, subcommand] = argv
  return command === 'plugin' && (subcommand === 'new' || subcommand === 'check')
}

/**
 * The refusal of a command that needs the home, when it runs inside a Delorun chat sandbox.
 * @param argv - the arguments after `delorun`, the command first.
 * @param env - the environment that may carry the launcher's marker.
 * @param readComm - reads the name of process 1; `/proc/1/comm` by default.
 * @returns {@link SANDBOX_HOME_MESSAGE} as a failure that names the command, or undefined when the command may run.
 */
export function sandboxCommandRefusal(argv: readonly string[], env: Readonly<Record<string, string | undefined>>, readComm?: () => string): CliError | undefined {
  if (runsWithoutHome(argv) || !insideBwrapSandbox(readComm, env)) return undefined
  const command = argv[0] === undefined || argv[0].startsWith('-') ? 'delorun' : `delorun ${argv[0]}`
  return new CliError(EXIT.failed, `${command}: ${SANDBOX_HOME_MESSAGE}`)
}
