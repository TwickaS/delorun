/**
 * One-command setup for a Delorun checkout or worktree: the local hooks file, the install of every pnpm root the
 * licence gate reads (the root workspace, the documentation site, the product website and the release channel's
 * deploy tooling), the hooks, the merge drivers of the divergence ledger and the
 * translation pairing records, and the Node major check. Each step is safe to repeat. Run from the worktree's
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

/**
 * The Node major the repository pins in `.nvmrc`.
 * @param root - the repository root.
 * @returns the pinned major, or undefined when `.nvmrc` is absent or not a number.
 */
export function pinnedNodeMajor(root: string): number | undefined {
  const path = join(root, '.nvmrc')
  if (!existsSync(path)) return undefined
  const major = Number.parseInt(readFileSync(path, 'utf8').trim().replace(/^v/, ''), 10)
  return Number.isNaN(major) ? undefined : major
}

/**
 * A warning when the running Node major differs from the pinned one.
 * @param version - the running version, such as `process.version`.
 * @param pinned - the pinned major.
 * @returns the warning, or undefined when they match or nothing is pinned.
 */
export function nodeWarning(version: string, pinned: number | undefined): string | undefined {
  if (pinned === undefined) return undefined
  const running = Number.parseInt(version.replace(/^v/, ''), 10)
  if (running === pinned) return undefined
  return `setup-worktree: Node ${version} is running and the repository pins Node ${String(pinned)} (.nvmrc); run \`nvm use\` before checks, or results differ from the reference host`
}

/**
 * Run one setup step and stop the setup when it fails.
 * @param root - the directory to run in.
 * @param command - the program.
 * @param args - its arguments.
 */
function step(root: string, command: string, args: readonly string[]): void {
  console.log(`setup-worktree: ${command} ${args.join(' ')}`)
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit' })
  if (result.status !== 0) throw new Error(`setup-worktree: \`${command} ${args.join(' ')}\` exited with ${String(result.status)}`)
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
  const warning = nodeWarning(process.version, pinnedNodeMajor(root))
  if (warning !== undefined) console.warn(warning)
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
