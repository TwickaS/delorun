/**
 * A Delorun home installed in a throwaway root the way a person installs one: the run's launcher installs the channel's
 * current release and runs `delorun setup --yes`. The profile then gets one patch row that moves the studio's web
 * server to a port the system assigns, as the closure boot spec does, because the default port belongs to whichever
 * Host already runs on the machine. Commands run through the launcher, which checks the installed runtime before each
 * start, as a person's `delorun` does.
 *
 * @module @delorun/shake/fixtures/home
 */
import { execFileSync } from 'node:child_process'
import { appendFileSync, chmodSync, copyFileSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { childEnvironment, type BenchRoot } from '../harness/roots.ts'
import { expectSuccess, run, start, type Finished, type ProcessRequest, type Running } from '../harness/processes.ts'

/** A placeholder model key: setup asks for one, and no benchmark sends a request to a model. */
export const PLACEHOLDER_KEY = 'sk-benchmark-placeholder-never-sent'

/** The profile every suite uses. */
export const PROFILE = 'default'

/** A home in a root, with the launcher that serves it. */
export interface InstalledHome {
  /** The root. */
  readonly root: BenchRoot
  /** The launcher's entry file. */
  readonly launcher: string
}

/**
 * The folder of a root's stand-in executables, such as a `tailscale`: first on the `PATH` of every `delorun` command in
 * the root, so the Delorun they start finds them too. Nothing creates it; a scenario that needs a stand-in does.
 * @param root - the root.
 * @returns `<root>/bin`.
 */
export function standinBin(root: BenchRoot): string {
  return join(root.path, 'bin')
}

/**
 * The checklist a launcher install prints on standard error, without npm's own lines, the durations and the percentage
 * lines, whose number depends on the sizes and the speed of the machine.
 * @param finished - the install.
 * @returns the lines.
 */
export function installChecklist(finished: Pick<Finished, 'lines'>): string[] {
  return finished.lines.filter(line => line.stream === 'stderr' && line.text !== '' && !line.text.startsWith('npm '))
    .map(line => line.text).filter(text => !/^ {2}\d+%/u.test(text)).map(text => text.replace(/ {2}\d+(\.\d)?s$| {2}\d+m \d{2}s$/u, ''))
}

/**
 * The environment of a `delorun` command in a root.
 * @param root - the root.
 * @returns the environment, with the root's stand-in folder and then the harness's Node first on `PATH`.
 */
export function delorunEnvironment(root: BenchRoot): NodeJS.ProcessEnv {
  return childEnvironment(root, [standinBin(root), dirname(process.execPath)], { DEEPSEEK_API_KEY: PLACEHOLDER_KEY })
}

/**
 * The request that runs `delorun <args>` through the launcher.
 * @param home - the home.
 * @param args - the arguments for `delorun`.
 * @param timeoutMs - the deadline.
 * @param extra - other request fields.
 * @returns the request.
 */
export function delorunRequest(home: InstalledHome, args: readonly string[], timeoutMs: number, extra: Partial<ProcessRequest> = {}): ProcessRequest {
  return { command: process.execPath, args: [home.launcher, ...args], env: delorunEnvironment(home.root), cwd: home.root.home, timeoutMs, ...extra }
}

/**
 * Run `delorun <args>` through the launcher.
 * @param home - the home.
 * @param args - the arguments.
 * @param timeoutMs - the deadline.
 * @param env - variables set over the home's environment, such as a `PATH` that leads somewhere else first.
 * @returns how it finished.
 */
export async function delorun(home: InstalledHome, args: readonly string[], timeoutMs = 300_000, env: Readonly<Record<string, string>> = {}): Promise<Finished> {
  return run(delorunRequest(home, args, timeoutMs, { env: { ...delorunEnvironment(home.root), ...env } }))
}

/**
 * The installed runtime directory of a version.
 * @param root - the root.
 * @param version - the version.
 * @returns `<home>/.delorun/runtimes/<version>`, resolved.
 */
export function runtimeDirectory(root: BenchRoot, version: string): string {
  return realpathSync(join(root.delorunHome, 'runtimes', version))
}

/**
 * Move the profile's studio to a system-assigned port: a `webserver` patch row with the installed web app bundle's own
 * configuration and `port: 0`. Like setup's own studio row (`studioRow` of `@delorun/setup-apply`), it holds plain
 * values only: the bundle's `host` expression becomes `127.0.0.1`, which it evaluates to here, and its `tls`
 * expression, unset here, is left out. A `!!js` expression in the profile would not survive a command that rewrites
 * the patch, such as `delorun reach on`, which writes it back as plain text.
 * @param root - the root.
 * @param version - the installed version whose web app bundle declares the row.
 * @throws {Error} when the bundle has no `webserver` row with one port setting, or holds an expression this row
 *   cannot state as a value.
 */
export function patchStudioPort(root: BenchRoot, version: string): void {
  const bundle = readFileSync(join(runtimeDirectory(root, version), 'app/node_modules/@deepseek-ai/dsh-web-app/cordis.patch.yml'), 'utf8').split('\n')
  const indent = (line: string): number => line.length - line.trimStart().length
  const row = bundle.findIndex(line => line.trim() === '- id: webserver')
  const config = bundle.findIndex((line, index) => index > row && line.trim() === 'config:')
  const block: string[] = []
  for (const line of bundle.slice(config + 1)) {
    if (line.trim() === '' || indent(line) <= indent(bundle[config]!)) break
    block.push(line.slice(indent(bundle[config]!) + 2))
  }
  if (row < 0 || config < 0 || block.filter(line => line.startsWith('port:')).length !== 1) throw new Error('the web app bundle has no webserver row with one port setting')
  const values = block.filter(line => !line.startsWith('tls:')).map(line => line.startsWith('port:') ? 'port: 0' : line.startsWith('host:') ? "host: '127.0.0.1'" : line)
  const expression = values.find(line => line.includes('!!js'))
  if (expression !== undefined) throw new Error(`the web app bundle's webserver row holds an expression the profile row cannot state as a value: ${expression}`)
  appendFileSync(join(root.delorunHome, 'profiles', PROFILE, 'cordis.patch.yml'), ['- id: webserver', '  config:', ...values.map(line => `    ${line}`), ''].join('\n'))
}

/**
 * Keep the profile's studio on the port it bound, as a person's install keeps its own: the `webserver` patch row
 * {@link patchStudioPort} added names that port instead of `port: 0`, so the next start listens where an open page
 * reconnects. Run it while Delorun is stopped.
 * @param root - the root.
 * @param port - the port the studio listens on now.
 * @throws {Error} when the profile has no such row.
 */
export function pinStudioPort(root: BenchRoot, port: number): void {
  const file = join(root.delorunHome, 'profiles', PROFILE, 'cordis.patch.yml')
  const patch = readFileSync(file, 'utf8')
  const pinned = patch.replace(/^ {4}port: 0$/mu, `    port: ${String(port)}`)
  if (pinned === patch) throw new Error('the profile has no webserver row on a system-assigned port')
  writeFileSync(file, pinned)
}

/**
 * Install the channel's current release into a root's home and set the CLI profile up.
 * @param root - the root.
 * @param launcher - the launcher's entry file.
 * @param version - the version the channel names.
 * @returns the home, and how the install and setup finished.
 * @throws {Error} when the launcher or setup fails.
 */
export async function installHome(root: BenchRoot, launcher: string, version: string): Promise<{ readonly home: InstalledHome, readonly setup: Finished }> {
  const home = { root, launcher }
  const setup = expectSuccess(await delorun(home, ['setup', '--yes'], 900_000), 'the launcher install and setup')
  patchStudioPort(root, version)
  return { home, setup }
}

/**
 * Copy an installed home into another root, keeping modes, links and times. The installed runtimes' files are hard
 * links to the template's, not copies: they are read-only (contract C1), the store replaces its records and pointers by
 * rename and removes a runtime by unlinking it, so neither home changes the other's, and a repetition writes no
 * runtime it did not install itself.
 * @param from - the template root.
 * @param to - the new root.
 */
export function copyHome(from: BenchRoot, to: BenchRoot): void {
  for (const entry of readdirSync(from.home)) if (entry !== '.delorun') execFileSync('cp', ['-a', join(from.home, entry), to.home])
  const source = join(from.home, '.delorun')
  const target = join(to.home, '.delorun')
  mkdirSync(target)
  chmodSync(target, statSync(source).mode & 0o7777)
  for (const entry of readdirSync(source)) execFileSync('cp', [entry === 'runtimes' ? '-al' : '-a', join(source, entry), target])
}

/**
 * Start the home process for a root with a driver module run by an installed runtime's Node from that runtime's modules:
 * the driver is copied into `<root>/driver/`, whose `node_modules` links to the runtime's `app/node_modules`.
 * @param home - the home.
 * @param version - the installed version whose Node and modules run the driver.
 * @param driver - the driver module's file.
 * @param args - its arguments.
 * @param timeoutMs - the deadline for the whole process.
 * @returns the running driver.
 */
export function startDriver(home: InstalledHome, version: string, driver: string, args: readonly string[], timeoutMs: number): Running {
  const runtime = runtimeDirectory(home.root, version)
  const directory = join(home.root.path, `driver-${version}`)
  mkdirSync(directory, { recursive: true })
  const file = join(directory, 'driver.mjs')
  copyFileSync(driver, file)
  try {
    symlinkSync(join(runtime, 'app', 'node_modules'), join(directory, 'node_modules'))
  } catch (_exists) {
    // A second start in the same root reuses the link.
  }
  return start({
    command: join(runtime, 'node', 'bin', 'node'),
    args: [file, ...args],
    // The launcher sets DELORUN_LAUNCHER_ROOTS for the runtime it starts; the driver gets the same roots.
    env: { ...delorunEnvironment(home.root), DSH_HOME: home.root.delorunHome, DELORUN_HOME: home.root.delorunHome, DELORUN_PROFILE: PROFILE, DELORUN_LAUNCHER_ROOTS: join(dirname(dirname(home.launcher)), 'roots') },
    cwd: home.root.home,
    timeoutMs,
  })
}

/**
 * Stop the home process of a root, and kill every process that still runs from the root.
 * @param home - the home.
 */
export async function stopHome(home: InstalledHome): Promise<void> {
  await delorun(home, ['stop', '--now'], 120_000)
  await killLeftovers(home.root)
}

/**
 * Kill every process whose command line names the root.
 * @param root - the root.
 */
export async function killLeftovers(root: BenchRoot): Promise<void> {
  const found = await run({ command: 'pgrep', args: ['-f', root.path], env: { PATH: '/usr/bin:/bin' }, cwd: '/', timeoutMs: 10_000 })
  for (const line of found.lines) {
    const pid = Number(line.text.trim())
    if (!Number.isSafeInteger(pid) || pid === process.pid) continue
    try {
      process.kill(pid, 'SIGKILL')
    } catch (_gone) {
      // ESRCH: it ended between the listing and the kill.
    }
  }
}

/** Delorun started, with a fresh sign-in link to its studio. */
export interface LinkedStart {
  /** The sign-in link `delorun open --print` printed. */
  readonly link: string
  /** When the start command started. */
  readonly startedAt: number
}

/**
 * The sign-in link in `delorun open --print`'s output.
 * @param lines - the output's lines.
 * @returns the link, or `undefined`.
 */
export function signInLink(lines: readonly string[]): string | undefined {
  for (const line of lines) {
    const match = /(http:\/\/127\.0\.0\.1:\d+\/\S*)/u.exec(line)
    if (match !== null) return match[1]
  }
  return undefined
}

/**
 * Start Delorun with `delorun start`, then ask it for a sign-in link with `delorun open --print`, as a person does on a
 * computer whose browser the harness does not drive. No browser opens.
 * @param home - the home.
 * @param env - variables added to the start command's environment.
 * @returns the link and when the start began.
 * @throws {Error} when either command fails or prints no link.
 */
export async function startForLink(home: InstalledHome, env: NodeJS.ProcessEnv = {}): Promise<LinkedStart> {
  const request = delorunRequest(home, ['start'], 300_000)
  const started = expectSuccess(await run({ ...request, env: { ...request.env, ...env } }), '`delorun start`')
  return { link: await freshLink(home), startedAt: started.startedAt }
}

/**
 * A fresh sign-in link to the running studio, from `delorun open --print`.
 * @param home - the home.
 * @returns the link.
 * @throws {Error} when the command fails or prints no link.
 */
export async function freshLink(home: InstalledHome): Promise<string> {
  const opened = expectSuccess(await run(delorunRequest(home, ['open', '--print'], 120_000)), '`delorun open --print`')
  const link = signInLink(opened.lines.filter(line => line.stream === 'stdout').map(line => line.text))
  if (link === undefined) throw new Error(`\`delorun open --print\` printed no link:\n${opened.lines.map(line => line.text).join('\n')}`)
  return link
}
