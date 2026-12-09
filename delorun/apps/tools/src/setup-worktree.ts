/**
 * One-command setup for a Delorun checkout or worktree: the local hooks file, the install of every pnpm root the
 * licence gate reads (the root workspace, the documentation site, the product website and the release channel's
 * deploy tooling), the hooks, the merge drivers of the divergence ledger and the
 * translation pairing records, and the Node check, which refuses a Node other than the release `.nvmrc` pins or a later one
 * of its major. Each step is safe to repeat. Run from the worktree's
 * root after `git worktree add`: `node delorun/apps/tools/src/setup-worktree.ts`, or with tsx once
 * dependencies exist. It changes only git-ignored files and this clone's git configuration.
 *
 * @module @delorun/tools/setup-worktree
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { LOCKFILE_ROOTS } from './checks/gates/lockfile-roots.ts'

/** The git-ignored file that merges Delorun's hooks over upstream's. */
export const LEFTHOOK_LOCAL = 'lefthook-local.yml'

/** The content of {@link LEFTHOOK_LOCAL}. */
export const LEFTHOOK_LOCAL_CONTENT = 'extends:\n  - delorun/lefthook.yml\n'

/** The merge driver git uses for `delorun/upstream-patches.json` (`.gitattributes` names it `delorun-ledger`). */
export const LEDGER_DRIVER = 'node_modules/.bin/tsx delorun/apps/tools/src/ledger-merge.ts %O %A %B'

/** The merge driver git uses for the translation pairing records, `*.i18n.yaml` (`.gitattributes` names it `delorun-i18n-record`). */
export const I18N_RECORD_DRIVER = 'node_modules/.bin/tsx delorun/apps/tools/src/i18n-record-merge.ts %O %A %B %P'

/** A Node release as `.nvmrc` or `process.version` names it: a major alone, or a major, minor and patch. */
export type NodeRelease = readonly [major: number, minor?: number, patch?: number]

/**
 * Read a Node version such as `24`, `24.22.0` or `v24.22.0`.
 * @param text - the version.
 * @returns its numbers, or undefined when it is not one.
 */
export function parseNodeRelease(text: string): NodeRelease | undefined {
  const match = /^v?(\d+)(?:\.(\d+)\.(\d+))?$/u.exec(text.trim())
  if (match === null) return undefined
  const [major, minor, patch] = [match[1], match[2], match[3]].map(part => part === undefined ? undefined : Number(part))
  return minor === undefined || patch === undefined ? [major!] : [major!, minor, patch]
}

/**
 * The Node release the repository pins in `.nvmrc`.
 * @param root - the repository root.
 * @returns the pinned release, or undefined when `.nvmrc` is absent or names no version.
 */
export function pinnedNode(root: string): NodeRelease | undefined {
  const path = join(root, '.nvmrc')
  return existsSync(path) ? parseNodeRelease(readFileSync(path, 'utf8')) : undefined
}

/**
 * Why the running Node cannot set up or check this repository: another major than the pinned one, or an earlier release
 * of that major than the pinned release. Earlier releases of the same major differ in ways the checks rely on: before
 * 24.22, `zstdDecompressSync` reads only the first frame of a session log written as concatenated frames (#506).
 * @param version - the running version, such as `process.version`.
 * @param pinned - the pinned release.
 * @returns the reason, or undefined when the running Node is the pinned release or a later one of its major, or nothing is pinned.
 */
export function nodeProblem(version: string, pinned: NodeRelease | undefined): string | undefined {
  const running = parseNodeRelease(version)
  if (pinned === undefined || running === undefined) return undefined
  const named = pinned.join('.')
  const fix = `install it and put it first on the PATH (\`nvm install\` reads .nvmrc), then run again`
  if (running[0] !== pinned[0]) return `Node ${version} is running and the repository pins Node ${named} (.nvmrc); ${fix}`
  if (pinned.length === 1 || running.length === 1) return undefined
  const earlier = running[1]! < pinned[1]! || (running[1] === pinned[1] && running[2]! < pinned[2]!)
  if (!earlier) return undefined
  return `Node ${version} is running and the repository pins Node ${named} or a later ${String(pinned[0])}.x (.nvmrc): an earlier release differs in ways the checks rely on, such as zstdDecompressSync reading only the first frame of a session log (#506); ${fix}`
}

/** How a step's program ended, as `spawnSync` reports it. */
export interface StepResult {
  readonly status: number | null
  readonly signal?: NodeJS.Signals | null
  readonly error?: Error
}

/**
 * The pnpm `package.json`'s `packageManager` pins.
 * @param root - the worktree's root.
 * @returns the pin, such as `pnpm@11.28.5`, or undefined when none is readable.
 */
export function pinnedPnpm(root: string): string | undefined {
  try {
    const pin: unknown = Reflect.get(Object(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))), 'packageManager')
    return typeof pin === 'string' && pin.startsWith('pnpm@') ? pin.split('+')[0] : undefined
  } catch {
    return undefined
  }
}

/**
 * Why a setup step failed, naming a program that could not start and, for pnpm, how to get it without root.
 * @param command - the program.
 * @param args - its arguments.
 * @param result - how it ended.
 * @param pnpm - the pnpm `packageManager` pins, for the advice.
 * @returns the message, or undefined when the step succeeded.
 */
export function stepFailure(command: string, args: readonly string[], result: StepResult, pnpm?: string): string | undefined {
  const line = `\`${[command, ...args].join(' ')}\``
  const code: unknown = result.error === undefined ? undefined : Reflect.get(result.error, 'code')
  if (code === 'ENOENT') {
    const missing = `setup-worktree: ${command} is not installed or not on the PATH, so ${line} could not start.`
    if (command !== 'pnpm') return missing
    return `${missing} Get the pnpm package.json pins${pnpm === undefined ? '' : ` (${pnpm})`} without root: run \`corepack enable pnpm --install-directory ~/.local/bin\`, put ~/.local/bin first on the PATH, and run the setup again.`
  }
  if (result.error !== undefined) return `setup-worktree: ${line} could not start: ${result.error.message}`
  if (result.signal !== undefined && result.signal !== null) return `setup-worktree: ${line} was stopped by ${result.signal}`
  return result.status === 0 ? undefined : `setup-worktree: ${line} exited with ${String(result.status)}`
}

/**
 * Run one setup step and stop the setup when it fails.
 * @param root - the directory to run in.
 * @param command - the program.
 * @param args - its arguments.
 * @param spawn - how the program runs, `spawnSync` outside the specs.
 * @throws Error naming the step and why it failed.
 */
export function step(root: string, command: string, args: readonly string[], spawn: (command: string, args: readonly string[]) => StepResult = (program, given) => spawnSync(program, given, { cwd: root, stdio: 'inherit' })): void {
  console.log(`setup-worktree: ${command} ${args.join(' ')}`)
  const failure = stepFailure(command, args, spawn(command, args), pinnedPnpm(root))
  if (failure !== undefined) throw new Error(failure)
}

/**
 * Write {@link LEFTHOOK_LOCAL} when it does not exist; an existing file is kept, since it may hold the person's own hooks.
 * @param root - the worktree's root.
 * @returns whether the file was written.
 * @throws Error when an existing file does not extend `delorun/lefthook.yml`, so the installed pre-push hook would refuse.
 */
export function writeHooksFile(root: string): boolean {
  const hooksFile = join(root, LEFTHOOK_LOCAL)
  if (!existsSync(hooksFile)) {
    writeFileSync(hooksFile, LEFTHOOK_LOCAL_CONTENT)
    return true
  }
  if (!/^[^#\n]*delorun\/lefthook\.yml/m.test(readFileSync(hooksFile, 'utf8'))) {
    throw new Error(`setup-worktree: ${hooksFile} does not extend delorun/lefthook.yml, so Delorun's hooks would not run and the pre-push hook refuses; add \`- delorun/lefthook.yml\` under its \`extends:\` and run the setup again`)
  }
  return false
}

/**
 * The install of each separate pnpm root present in a checkout: every root the licence gate reads besides the root
 * workspace, each with its own lockfile. The `docs-site` and `website-site` checks need theirs too.
 * @param root - the worktree's root.
 * @returns the pnpm arguments of each install, run from `root`.
 */
export function separateRootInstalls(root: string): string[][] {
  return LOCKFILE_ROOTS.filter(dir => dir !== '.' && existsSync(join(root, dir, 'package.json')))
    .map(dir => ['--dir', dir, 'install', '--frozen-lockfile'])
}

/**
 * The commands the setup runs from the worktree's root, in order: the root install, each separate root's install, the
 * hooks, and the two merge drivers.
 * @param root - the worktree's root.
 * @returns each command as the program and its arguments.
 */
export function setupSteps(root: string): (readonly [string, string[]])[] {
  return [
    ['pnpm', ['install', '--frozen-lockfile']],
    ...separateRootInstalls(root).map(args => ['pnpm', args] as const),
    ['node', ['scripts/install-lefthook.mjs']],
    ['git', ['config', 'merge.delorun-ledger.driver', LEDGER_DRIVER]],
    ['git', ['config', 'merge.delorun-i18n-record.driver', I18N_RECORD_DRIVER]],
  ]
}

/**
 * Set up the worktree at `root`.
 * @param root - the worktree's root.
 */
export function setupWorktree(root: string): void {
  const problem = nodeProblem(process.version, pinnedNode(root))
  if (problem !== undefined) throw new Error(`setup-worktree: ${problem}`)
  writeHooksFile(root)
  for (const [command, args] of setupSteps(root)) step(root, command, args)
  console.log('setup-worktree: done: hooks file, the install of every pnpm root, hooks, and the ledger and translation-record merge drivers are in place; `pnpm check` runs the checks a change reaches')
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    setupWorktree(process.cwd())
  } catch (error) {
    // The step names the failed command; print it and fail the setup.
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
