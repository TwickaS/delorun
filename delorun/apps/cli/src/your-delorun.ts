/**
 * What a chat learns about the Delorun that runs it: the "Your Delorun" runtime-context section. The home process reads
 * the facts once, before the Host boots, and the section states them in every chat: the kind of run (an installed
 * release, a release with the person's approved changes to Delorun itself, or a source checkout), the home, the profile,
 * the version and commit, where it runs from, and how a change to it takes effect. A chat that asked "which Delorun am
 * I?" used to guess from the processes and folders it could see, and a checkout was offered the copy and `delorun changes`
 * workflow that only an installed release has.
 *
 * The facts come from where this process's own files lie ({@link runtimeOfFile}), never from a variable a chat or a
 * `.env` file can set. The section is part of the runtime context, not the cached system prompt, so a home or checkout
 * path never changes the prompt. With Delorun's wording off (C16 switch `model_prompt`), the section is empty, as
 * upstream has none.
 *
 * @module @delorun/cli/your-delorun
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import { harnessCopyDirectory } from '@delorun/changes'
import { DELORUN_HOME_ENTRIES } from '@delorun/contract-home-layout'
import { profileDirectory } from './profile.ts'
import { runningDelorunCommand } from './running-delorun.ts'
import type { RunningRuntime } from './update/runtime.ts'

/** The runtime-context section's name. */
export const YOUR_DELORUN_CONTEXT = 'delorun:your-delorun'

/** How Delorun runs. */
export type RunKind =
  /** An installed release, run from its signed installation under `runtimes/<version>/`. */
  | 'release'
  /** An installed release with the person's approved changes to Delorun itself, run from a composed tree under `changes/harness/`. */
  | 'release-with-changes'
  /** A source checkout: a git work tree the person built themselves. */
  | 'checkout'
  /** Source files outside the runtime store that are not a git work tree, such as an unpacked archive. */
  | 'source'

/** The facts the section states. */
export interface YourDelorun {
  readonly kind: RunKind
  /** The Delorun home. */
  readonly home: string
  /** The CLI profile's name. */
  readonly profile: string
  /** The profile's directory. */
  readonly profileDirectory: string
  /** The release version, or the source's package version. */
  readonly version: string
  /** The commit: the release manifest's tagged source, or the checkout's `HEAD`; absent when it cannot be read. */
  readonly commit?: string
  /** The checkout's branch; absent on a detached `HEAD` and outside a checkout. */
  readonly branch?: string
  /** Where it runs from: the signed installation, the composed tree, or the source root. */
  readonly runsFrom: string
  /** The person's copy of Delorun, when an installed release has one. */
  readonly copy?: string
  /** This Delorun's own `delorun` command, first on the `PATH` a chat's commands inherit, when the start put it there. */
  readonly command?: string
}

/** What reading the facts needs from outside this module; tests replace it. */
export interface YourDelorunProbes {
  /** Whether a path exists. */
  readonly exists: (path: string) => boolean
  /** A file's text, or undefined when it cannot be read. */
  readonly readText: (path: string) => string | undefined
  /** A git command's trimmed output in a directory, or undefined when it fails. */
  readonly git: (directory: string, args: readonly string[]) => string | undefined
  /** This Delorun's own `delorun` command, which the start puts first on `PATH`, or undefined when it puts none there. */
  readonly ownCommand: () => string | undefined
}

/** How long one git command may take before the section goes without its answer. */
const GIT_TIMEOUT_MS = 5_000

/** The probes of a real start. */
export const PROCESS_PROBES: YourDelorunProbes = {
  exists: existsSync,
  ownCommand: () => runningDelorunCommand(),
  readText: (path) => {
    try {
      return readFileSync(path, 'utf8')
    } catch (_unreadable) {
      // A missing or unreadable file leaves its fact out of the section.
      return undefined
    }
  },
  git: (directory, args) => {
    try {
      const output = execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8', timeout: GIT_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
      return output === '' ? undefined : output
    } catch (_failed) {
      // No git, not a work tree, or a detached HEAD for symbolic-ref: the section leaves the fact out.
      return undefined
    }
  },
}

/** A full commit id. */
const COMMIT = /^[0-9a-f]{40}$/u

/**
 * The tagged commit a stored release's manifest names. The runtime store verified the manifest when it installed the
 * release; the section only reports it, so it reads the stored file without verifying it again.
 * @param home - the Delorun home.
 * @param version - the release version.
 * @param probes - the file reader.
 * @returns the 40-hex commit, or undefined when the manifest cannot be read or names none.
 */
function releaseCommit(home: string, version: string, probes: YourDelorunProbes): string | undefined {
  const text = probes.readText(join(home, DELORUN_HOME_ENTRIES.runtimes, `delorun-${version}.manifest.json`))
  if (text === undefined) return undefined
  try {
    const commit: unknown = (JSON.parse(text) as { signed?: { source?: { commit?: unknown } } }).signed?.source?.commit
    return typeof commit === 'string' && COMMIT.test(commit) ? commit : undefined
  } catch (_malformed) {
    // A manifest that does not parse names no commit.
    return undefined
  }
}

/**
 * The source root of a run outside the runtime store: four directories above this package's `src/`.
 * @param file - a file of this package's `src/`.
 * @returns the root.
 */
export function sourceRootOf(file: string): string {
  return resolve(dirname(file), '..', '..', '..', '..')
}

/**
 * Read the facts of this run.
 * @param home - the resolved Delorun home.
 * @param profile - the CLI profile.
 * @param runtime - the runtime this process runs ({@link runtimeOfFile}).
 * @param file - a file of this package's `src/`, which places a run outside the store.
 * @param probes - the file and git readers; a real start's by default.
 * @returns the facts.
 */
export function yourDelorunOf(home: string, profile: string, runtime: RunningRuntime, file: string, probes: YourDelorunProbes = PROCESS_PROBES): YourDelorun {
  const command = probes.ownCommand()
  const common = { home, profile, profileDirectory: profileDirectory(home, profile), version: String(runtime.version), ...command === undefined ? {} : { command } }
  if (runtime.store) {
    const copy = harnessCopyDirectory(home, runtime.version)
    const commit = releaseCommit(home, runtime.version, probes)
    return {
      ...common,
      kind: runtime.composed === undefined ? 'release' : 'release-with-changes',
      runsFrom: runtime.composed ?? join(home, DELORUN_HOME_ENTRIES.runtimes, runtime.version),
      ...commit === undefined ? {} : { commit },
      ...probes.exists(copy) ? { copy } : {},
    }
  }
  const root = sourceRootOf(file)
  if (!probes.exists(join(root, '.git'))) return { ...common, kind: 'source', runsFrom: root }
  const commit = probes.git(root, ['rev-parse', 'HEAD'])
  const branch = probes.git(root, ['symbolic-ref', '--short', '-q', 'HEAD'])
  return {
    ...common,
    kind: 'checkout',
    runsFrom: root,
    ...commit !== undefined && COMMIT.test(commit) ? { commit } : {},
    ...branch === undefined ? {} : { branch },
  }
}

/** The version as a person reads it: a source tree's `0.0.0` is no release. */
function versionText(facts: YourDelorun): string {
  const commit = facts.commit === undefined ? '' : `, commit ${facts.commit.slice(0, 12)}`
  return `version ${facts.version}${commit}`
}

/** The sentence that names the home and the profile. */
function homeText(facts: YourDelorun): string {
  const home = `Its home is ${JSON.stringify(facts.home)}, and its profile ${JSON.stringify(facts.profile)} is at ${JSON.stringify(facts.profileDirectory)}; the profile's cordis.patch.yml holds its settings.`
  return facts.command === undefined
    ? home
    : `${home} The \`delorun\` command this chat's commands run is this Delorun's own, ${JSON.stringify(facts.command)}, with this home and profile, whatever other delorun is installed on the computer.`
}

/** How a restart happens, which is always the person's step. */
const RESTART_PERSON = 'Restarting is the person\'s step, because it interrupts every running chat, this one included'

/**
 * The section's text.
 * @param facts - the facts of this run.
 * @returns the text, one paragraph.
 */
export function yourDelorunText(facts: YourDelorun): string {
  const lines = ['Your Delorun, the one that runs this studio and this chat:']
  switch (facts.kind) {
    case 'release':
    case 'release-with-changes': {
      lines.push(facts.kind === 'release'
        ? `an installed release, ${versionText(facts)}, run from its signed installation ${JSON.stringify(facts.runsFrom)}.`
        : `an installed release, ${versionText(facts)}, with the person's approved changes to Delorun itself, run from ${JSON.stringify(facts.runsFrom)}.`)
      lines.push(homeText(facts))
      lines.push('The installed release is signed and never edited. Make or change plugins with the delorun-plugin-authoring skill; change Delorun\'s own files only in the person\'s copy of Delorun, with the delorun-harness-copy skill.')
      lines.push(facts.copy === undefined
        ? 'The person has no copy of Delorun yet.'
        : `The person's copy of Delorun is ${JSON.stringify(facts.copy)}: a file saved there becomes a change the person reviews in Settings, Changes, and an applied change runs from the next restart.`)
      lines.push('`delorun update` moves it to a newer release.')
      lines.push(`${RESTART_PERSON}: Restart now in Settings, Changes, or \`delorun stop\` and then \`delorun start\` in a terminal.`)
      break
    }
    case 'checkout':
    case 'source': {
      const where = facts.kind === 'checkout'
        ? `a source checkout the person built, ${JSON.stringify(facts.runsFrom)}${facts.branch === undefined ? '' : ` on branch ${facts.branch}`}${facts.commit === undefined ? '' : ` at commit ${facts.commit.slice(0, 12)}`}`
        : `source files the person built, ${JSON.stringify(facts.runsFrom)}, not a git checkout`
      lines.push(`${where}. It is not an installed release: this source tree is the Delorun that runs, so a change to its files changes this Delorun once it is rebuilt and restarted.`)
      lines.push(homeText(facts))
      lines.push('Installed releases\' tools do not apply here: `delorun update` does not update it, and there is no copy of Delorun to edit or review in Changes; Delorun\'s own files change in this source tree itself. Plugins still work as on a release.')
      lines.push(`Rebuild in ${JSON.stringify(facts.runsFrom)} with \`pnpm run build:artifacts\` and then \`pnpm --filter "./delorun/packages/**" run build\`.`)
      lines.push(`${RESTART_PERSON}: they stop it and start it again from the source tree, with \`pnpm --filter @delorun/cli run delorun stop\` and then \`pnpm --filter @delorun/cli run delorun start\`.`)
      break
    }
    default:
      assertNever(facts.kind)
  }
  return lines.join(' ')
}

/**
 * Register the section on the Host's root context for as long as it runs. The text is fixed for the Host's life,
 * because the facts are; with Delorun's wording off it is empty.
 * @param root - the Host's root context, before the Loader mounts its first row.
 * @param facts - the facts of this run.
 */
export function provideYourDelorun(root: Context, facts: YourDelorun): void {
  const text = yourDelorunText(facts)
  root.inject(['systemPrompt'], (ctx) => {
    ctx.systemPrompt.context({
      name: YOUR_DELORUN_CONTEXT,
      // After the checkout and the studio address, which upstream's harness context states.
      order: ctx.systemPrompt.getContextOrder('WEB_SURFACE') + 5,
      interpolate: false,
      text: () => ctx.systemPrompt.delorunWording ? text : '',
    })
  })
}
