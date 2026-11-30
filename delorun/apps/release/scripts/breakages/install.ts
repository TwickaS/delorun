/**
 * Install a release built from this tree into a throwaway home for the breakages prototype (stage 1, plan §3.5):
 * signs the closure that `build-closure.ts` left in `--closure` with throwaway keys and a stand-in release log, both
 * made in this process and written under `--work`, into a channel directory there; serves the channel on loopback,
 * builds the launcher for it, and runs the launcher's `delorun setup` into `<work>/home/.delorun` with the studio on
 * `--studio-port`. It writes `<work>/home.json`, which the fault scripts read. Nothing here reads a production key or
 * anything outside `--work` but the tree itself, and the servers stop when the install ends.
 *
 * `tsx delorun/apps/release/scripts/breakages/install.ts --closure <dir> --version <v> --work <dir> [--studio-port 20200] [--channel-port 20201]`
 *
 * @module breakages/install
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { repositoryRoot } from '@delorun/tools/src/git.ts'
import { keyFile, serveLog, trust } from '../../tests/local/support.ts'
import { serveChannel } from '../local-channel.ts'
import { smokeEnvironment } from '../installed-smoke.ts'
import { HOME_FILE, MODEL_KEY, MODEL_KEY_VARIABLE, MODEL_PORT, type BreakageHomeRecord } from './home.ts'

/**
 * The setup answers: the installed smoke's (no reach, no stock import, protection as setup leaves it, no update check),
 * with DeepSeek's provider pointed at the stand-in model on loopback.
 * @param studioPort - the studio's port.
 * @returns the answers document.
 */
export function setupAnswers(studioPort: number): string {
  return `${JSON.stringify({
    schemaVersion: 5,
    useCase: 'local',
    modelProvider: { id: 'deepseek-official', credential: { source: 'environment', name: MODEL_KEY_VARIABLE }, baseURL: `http://127.0.0.1:${String(MODEL_PORT)}/v1`, model: null },
    prompts: 'safer',
    background: true,
    profile: { name: null, port: studioPort },
    reach: { option: 'none', identityFactor: null },
    importStockHome: false,
    protectChanges: false,
    updateCheck: false,
  })}\n`
}

/** Run a command to its end with its output on this process's; throws on a status other than 0. */
async function run(executable: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const status = await new Promise<number | null>((settle, fail) => {
    const child = spawn(executable, [...args], { cwd, env, stdio: 'inherit' })
    child.on('error', fail)
    child.on('close', settle)
  })
  if (status !== 0) throw new Error(`${executable} ${args.slice(0, 3).join(' ')} exited ${String(status)}`)
}

/**
 * Sign, serve, build the launcher and set the home up.
 * @param options - the closure directory, its version, the work directory and the ports.
 * @returns the home record written to `<work>/home.json`.
 */
export async function installHome(options: { readonly closure: string, readonly version: string, readonly work: string, readonly studioPort: number, readonly channelPort: number }): Promise<BreakageHomeRecord> {
  const repository = repositoryRoot(process.cwd())
  const work = resolve(options.work)
  if (existsSync(join(work, HOME_FILE))) throw new Error(`${work} already holds a home; remove the directory first`)
  mkdirSync(work, { recursive: true, mode: 0o700 })
  const cleanups: (() => void | Promise<void>)[] = []
  try {
    const trusted = trust()
    const log = await serveLog({ onTestFinished: fn => void cleanups.push(fn) }, trusted)
    const keys = join(work, 'keys')
    mkdirSync(keys, { mode: 0o700 })
    const targets = keyFile(keys, 'targets.pem', trusted.keys.targets)
    const timestamp = keyFile(keys, 'timestamp.pem', trusted.keys.timestamp)
    const root = join(work, '1.root.json')
    writeFileSync(root, trusted.root)
    const channel = join(work, 'channel')
    // The signing command runs in another process: the stand-in log answers from this one's event loop.
    await run(join(repository, 'node_modules/.bin/tsx'), [
      'delorun/apps/release/src/local-release.ts', '--version', options.version, '--summary', `breakages ${options.version}`,
      '--out', channel, '--root', root, '--targets-key', targets, '--timestamp-key', timestamp, '--state', join(work, 'timestamp-state.json'),
      '--log-submit', log.endpoints.submit, '--log-checkpoint', log.endpoints.checkpoint, '--log-tiles', log.endpoints.tiles,
      '--log-poll-seconds', '1', '--closures-from', resolve(options.closure), '--allow-builder-paths',
    ], repository)
    const { server } = await serveChannel({ channel, port: options.channelPort, host: '127.0.0.1', log: () => {} })
    cleanups.push(() => new Promise<void>(settle => { server.close(() => settle()) }))
    const origin = `http://127.0.0.1:${String(options.channelPort)}`
    const paths = { home: join(work, 'home'), delorun: join(work, 'home', '.delorun'), tmp: join(work, 'tmp'), npm: join(work, 'npm-cache') }
    for (const directory of [paths.home, paths.tmp, paths.npm]) mkdirSync(directory, { recursive: true, mode: 0o700 })
    const environment = smokeEnvironment(paths)
    const roots = readdirSync(join(channel, 'root')).filter(name => name.endsWith('.root.json')).sort().map(name => join(channel, 'root', name))
    const launcherDirectory = join(work, 'launcher')
    await run(join(repository, 'node_modules/.bin/tsx'), ['delorun/apps/npm-launcher/src/build.ts', ...roots.flatMap(file => ['--root', file]), '--out', launcherDirectory,
      '--channel-origin', origin, '--log-origin', log.origin, '--package-version', options.version], repository, environment)
    const launcher = join(launcherDirectory, `delorun-${options.version}.tgz`)
    const answers = join(work, 'setup-answers.json')
    writeFileSync(answers, setupAnswers(options.studioPort))
    const record: BreakageHomeRecord = { version: options.version, launcher, paths, studioPort: options.studioPort, profile: 'default' }
    writeFileSync(join(work, HOME_FILE), `${JSON.stringify(record, undefined, 2)}\n`)
    await run(join(process.execPath, '..', 'npx'), ['--yes', `--package=${launcher}`, '--', 'delorun', 'setup', '--config', answers], paths.home, { ...environment, [MODEL_KEY_VARIABLE]: MODEL_KEY })
    return record
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanup()
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({
    options: {
      closure: { type: 'string' }, version: { type: 'string' }, work: { type: 'string' },
      'studio-port': { type: 'string', default: '20200' }, 'channel-port': { type: 'string', default: '20201' },
    },
    strict: true,
  })
  if (values.closure === undefined || values.version === undefined || values.work === undefined) {
    console.error('usage: install.ts --closure <dir> --version <v> --work <dir> [--studio-port <n>] [--channel-port <n>]')
    process.exitCode = 2
  } else {
    const record = await installHome({ closure: values.closure, version: values.version, work: values.work, studioPort: Number(values['studio-port']), channelPort: Number(values['channel-port']) })
    console.log(`breakages: installed ${record.version} into ${record.paths.delorun}`)
  }
}
