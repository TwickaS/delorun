/**
 * The `delorun` a chat runs is the Delorun that runs the chat. A person may have several on one computer: an installed
 * release, an older npm launcher in `~/.local/bin`, a source checkout they built. Before this, a chat's commands found
 * whichever `delorun` came first on the person's `PATH`, which could be another install with another home.
 *
 * So the start puts this Delorun's own command, `bin/delorun` in the CLI's package, first on the home process's `PATH`,
 * which the Host and every command a chat runs inherit. The command runs this Delorun's entry with the Node that runs
 * Delorun. On Windows `PATH` is left as it is: the command is a POSIX shell script.
 */
import { accessSync, constants } from 'node:fs'
import { delimiter } from 'node:path'
import { fileURLToPath } from 'node:url'

/** The folder that holds this Delorun's own `delorun` command. */
export const RUNNING_DELORUN_DIRECTORY = fileURLToPath(new URL('../bin', import.meta.url))

/**
 * This Delorun's own `delorun` command, when the start puts it first on `PATH` ({@link pathWithRunningDelorun}).
 * @param directory - the folder of the command; {@link RUNNING_DELORUN_DIRECTORY} by default.
 * @param platform - the operating system; this process's by default.
 * @param executable - whether the folder's `delorun` can run; checked on disk by default.
 * @returns its path, or undefined on Windows or when the command is missing or not executable.
 */
export function runningDelorunCommand(directory: string = RUNNING_DELORUN_DIRECTORY, platform: NodeJS.Platform = process.platform, executable: (file: string) => boolean = canExecute): string | undefined {
  const command = `${directory}/delorun`
  return platform === 'win32' || !executable(command) ? undefined : command
}

/**
 * Whether a `PATH` folder is an installed Delorun's own command folder, `…/node_modules/@delorun/cli/bin`, which only a
 * Delorun start puts on `PATH`: another release's, which an update's successor inherits from the home process of the
 * release it left (#490), is never the Delorun that runs the chat.
 * @param entry - the folder.
 * @returns true for such a folder, with `/` or `\\` between its names.
 */
function isReleaseCommandFolder(entry: string): boolean {
  return /[/\\]node_modules[/\\]@delorun[/\\]cli[/\\]bin[/\\]?$/u.test(entry)
}

/**
 * A `PATH` whose first folder holds this Delorun's `delorun`, with any other occurrence of that folder, and any other
 * installed release's command folder ({@link isReleaseCommandFolder}), removed.
 * @param path - the `PATH` the process has.
 * @param directory - the folder of the command; {@link RUNNING_DELORUN_DIRECTORY} by default.
 * @param platform - the operating system; this process's by default.
 * @param executable - whether the folder's `delorun` can run; checked on disk by default.
 * @returns the new `PATH`, or the one given on Windows or when the command is missing or not executable.
 */
export function pathWithRunningDelorun(path: string | undefined, directory: string = RUNNING_DELORUN_DIRECTORY, platform: NodeJS.Platform = process.platform, executable: (file: string) => boolean = canExecute): string | undefined {
  if (runningDelorunCommand(directory, platform, executable) === undefined) return path
  const rest = (path ?? '').split(delimiter).filter(entry => entry !== '' && entry !== directory && !isReleaseCommandFolder(entry))
  return [directory, ...rest].join(delimiter)
}

/**
 * Whether a file exists and this process may execute it.
 * @param file - the file.
 * @returns true when it can run.
 */
function canExecute(file: string): boolean {
  try {
    accessSync(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}
