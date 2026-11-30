/**
 * The throwaway home the breakages prototype plants faults in, as `install.ts` left it: running `delorun` through the
 * launcher a person runs (`npx --package=<launcher> -- delorun`) with the home's own environment, asking the studio's
 * health route, and reading what Delorun recorded after a start.
 *
 * @module breakages/home
 */
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { smokeEnvironment, stopLeftover } from '../installed-smoke.ts'

/** The stand-in model's port; the fault scripts that need a model serve one there. */
export const MODEL_PORT = 20203

/** The variable the profile's provider reads the model key from (setup records the name, not the key). */
export const MODEL_KEY_VARIABLE = 'DEEPSEEK_API_KEY'

/**
 * A placeholder model key in DeepSeek's format, so the doctor's format check passes as it does for a key the provider has
 * since revoked: no provider knows it, and only the stand-in model is ever asked.
 */
export const MODEL_KEY = 'sk-breakages-placeholder-0000000000'

/**
 * The model variables of every command: the placeholder key, and DeepSeek's provider pointed at the stand-in (setup takes
 * a base URL for the openai-compatible provider only; the shipped DeepSeek adapter reads `DEEPSEEK_BASE_URL`, as the turn
 * benchmark and the journey spec use it).
 */
export const MODEL_ENVIRONMENT: Readonly<Record<string, string>> = {
  [MODEL_KEY_VARIABLE]: MODEL_KEY,
  DEEPSEEK_BASE_URL: `http://127.0.0.1:${String(MODEL_PORT)}`,
}

/** The record `install.ts` writes in the work directory. */
export const HOME_FILE = 'home.json'

/** What `install.ts` records about the home. */
export interface BreakageHomeRecord {
  readonly version: string
  /** The launcher package every command runs through. */
  readonly launcher: string
  /** `HOME`, `DELORUN_HOME`, `TMPDIR` and the npm cache of every command. */
  readonly paths: { readonly home: string, readonly delorun: string, readonly tmp: string, readonly npm: string }
  readonly studioPort: number
  readonly profile: string
}

/** A home ready for commands. */
export interface BreakageHome extends BreakageHomeRecord {
  /** The work directory that holds the home, the channel and the keys. */
  readonly work: string
  /** Where fault scripts keep what `undo` restores. */
  readonly stash: string
}

/**
 * Open the home in a work directory.
 * @param work - the directory `install.ts --work` named.
 * @returns the home.
 */
export function openHome(work: string): BreakageHome {
  const record = JSON.parse(readFileSync(join(work, HOME_FILE), 'utf8')) as BreakageHomeRecord
  return { ...record, work, stash: join(work, 'stash') }
}

/** The profile directory, `profiles/<profile>/` under the home. */
export function profileDirectory(home: BreakageHome): string {
  return join(home.paths.delorun, 'profiles', home.profile)
}

/** How a command ended. */
export interface Finished {
  readonly status: number | null
  readonly signal: NodeJS.Signals | null
  readonly stdout: string
  /** Standard output and standard error as they came. */
  readonly output: string
  readonly milliseconds: number
}

/** Options for one command. */
export interface CommandOptions {
  readonly timeoutMs?: number
  /** Programs and arguments the command runs under, such as a namespace wrapper. */
  readonly prefix?: readonly string[]
  /** Variables added to the home's environment. */
  readonly env?: NodeJS.ProcessEnv
}

/**
 * The environment of every command: the home's folders and {@link MODEL_ENVIRONMENT}, and nothing of this process's but
 * `USER` and the system `PATH`.
 * @param home - the home.
 * @returns the environment.
 */
export function homeEnvironment(home: BreakageHome): NodeJS.ProcessEnv {
  return { ...smokeEnvironment(home.paths), ...MODEL_ENVIRONMENT }
}

/**
 * Run a program to its end with the home's environment.
 * @param home - the home.
 * @param executable - the program.
 * @param args - its arguments.
 * @param options - the time limit, a wrapper and extra variables.
 * @returns how it ended.
 */
export function runIn(home: BreakageHome, executable: string, args: readonly string[], options: CommandOptions = {}): Promise<Finished> {
  const began = Date.now()
  const [program, ...rest] = [...options.prefix ?? [], executable, ...args]
  return new Promise((settle) => {
    const child = spawn(program!, rest, { cwd: home.paths.home, env: { ...homeEnvironment(home), ...options.env }, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let output = ''
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); output += chunk.toString() })
    child.stderr.on('data', (chunk: Buffer) => { output += chunk.toString() })
    const timer = setTimeout(() => child.kill('SIGTERM'), options.timeoutMs ?? 300_000)
    child.on('error', (error) => { clearTimeout(timer); settle({ status: null, signal: null, stdout, output: `${output}${error.message}`, milliseconds: Date.now() - began }) })
    child.on('close', (status, signal) => { clearTimeout(timer); settle({ status, signal, stdout, output, milliseconds: Date.now() - began }) })
  })
}

/**
 * Run `delorun` through the launcher, as the person's command does.
 * @param home - the home.
 * @param args - the command's arguments.
 * @param options - the time limit, a wrapper and extra variables.
 * @returns how it ended.
 */
export function delorun(home: BreakageHome, args: readonly string[], options: CommandOptions = {}): Promise<Finished> {
  return runIn(home, join(dirname(process.execPath), 'npx'), ['--yes', `--package=${home.launcher}`, '--', 'delorun', ...args], options)
}

/**
 * Ask the studio's health route.
 * @param home - the home.
 * @returns the HTTP status, or the connection error's code.
 */
export async function health(home: BreakageHome): Promise<string> {
  try {
    const response = await fetch(`http://127.0.0.1:${String(home.studioPort)}/delorun/health`, { signal: AbortSignal.timeout(5000) })
    return `HTTP ${String(response.status)}`
  } catch (error) {
    const cause = (error as { cause?: { code?: string } }).cause
    return cause?.code ?? (error instanceof Error ? error.message : String(error))
  }
}

/**
 * Whether a health reading is a healthy answer: the route answers 204 with no body.
 * @param reading - what {@link health} returned.
 * @returns whether it is a 2xx status.
 */
export function healthy(reading: string): boolean {
  return /^HTTP 2\d\d$/u.test(reading)
}

/**
 * Stop the home: `delorun stop`, then the home process by its confirmed pid if it is still there.
 * @param home - the home.
 * @returns the stop command's result.
 */
export async function stopHome(home: BreakageHome): Promise<Finished> {
  const stopped = await delorun(home, ['stop'], { timeoutMs: 120_000 })
  stopLeftover(home.paths.delorun, () => {})
  return stopped
}

/** The last lines of a text. */
export function tail(text: string, lines = 25): string {
  return text.trimEnd().split('\n').slice(-lines).join('\n')
}

/** What Delorun recorded after a start, read through its own commands and files. */
export interface Recorded {
  readonly status: string
  readonly health: string
  readonly safeMode: boolean
  readonly changes: string
  readonly recover: string
  readonly doctor: string
  readonly logs: string
}

/**
 * Read what Delorun recorded: `status`, the health route, the safe-mode marker, `changes list`, `recover status`, `doctor`
 * and the last lines of `logs`.
 * @param home - the home.
 * @returns the readings, each cut to its last lines.
 */
export async function recorded(home: BreakageHome): Promise<Recorded> {
  const [status, changes, recover, doctor] = [
    await delorun(home, ['status'], { timeoutMs: 60_000 }),
    await delorun(home, ['changes', 'list'], { timeoutMs: 60_000 }),
    await delorun(home, ['recover', 'status'], { timeoutMs: 60_000 }),
    await delorun(home, ['doctor', '--port', String(home.studioPort)], { timeoutMs: 120_000 }),
  ]
  const logs = await delorun(home, ['logs', '-n', '20'], { timeoutMs: 60_000 })
  return {
    status: `exit ${String(status.status)}: ${tail(status.output, 6)}`,
    health: await health(home),
    safeMode: existsSync(join(home.paths.delorun, 'run', home.profile, 'safe-mode.json')),
    changes: `exit ${String(changes.status)}: ${tail(changes.output, 15)}`,
    recover: `exit ${String(recover.status)}: ${tail(recover.output, 15)}`,
    doctor: `exit ${String(doctor.status)}: ${tail(doctor.output, 30)}`,
    logs: `exit ${String(logs.status)}: ${tail(logs.output, 20)}`,
  }
}
