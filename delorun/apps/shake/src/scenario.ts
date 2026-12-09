/**
 * What a shake scenario is: one module under `scenarios/` that names the sets it belongs to, the exact number of times
 * the harness may wait on the person's decision, the model's script, and the steps it runs against an installed home.
 * Adding one is a file and a line in `scenarios/index.ts`.
 *
 * @module @delorun/shake/scenario
 */
import type { Finished } from './harness/processes.ts'
import type { Page } from 'playwright'
import type { InstalledHome } from './fixtures/home.ts'
import type { PendingMark } from './pending.ts'
import type { Person } from './person/person.ts'
import type { TerminalRun } from './person/terminal.ts'
import type { ModelStub, ScriptedReply } from './standins/model.ts'
import type { ShakeStudio } from './studio.ts'
import type { ShakeTrust } from './trust.ts'

/** The sets a scenario can belong to. `pr` runs on every pull request, `nightly` on each nightly, `release` at a cut. */
export const SHAKE_SETS = ['pr', 'nightly', 'release'] as const

/** One of {@link SHAKE_SETS}. */
export type ShakeSet = (typeof SHAKE_SETS)[number]

/** A fresh install: how the launcher finished, and the Delorun home it installed into. */
export interface FreshInstall {
  /** How the launcher finished. */
  readonly finished: Finished
  /** The Delorun home it installed into. */
  readonly home: string
}

/** What a scenario's steps get. */
export interface ScenarioContext {
  /** The installed home, a copy of the run's template. */
  readonly home: InstalledHome
  /** The folder holding the installed release's pack archives and packs file, as its build made them. */
  readonly packs: string
  /** The launcher's npm package (`delorun-<version>.tgz`) the run's launcher build packed, which a person installs with npm. */
  readonly launcherPackage: string
  /**
   * Run a program as the person runs it in a shell: in the scenario's home folder, with the home's environment, whose
   * `PATH` leads to the harness's Node and the `npm` beside it, and with variables set over it.
   * @param program - the program, found on the environment's `PATH` or given by its path.
   * @param args - its arguments.
   * @param timeoutMs - the deadline.
   * @param env - variables set over the home's environment.
   * @returns how it finished.
   */
  command(program: string, args: readonly string[], timeoutMs?: number, env?: Readonly<Record<string, string>>): Promise<Finished>
  /**
   * Run `delorun <args>` through the installed launcher.
   * @param args - the arguments.
   * @param timeoutMs - the deadline.
   * @param env - variables set over the home's environment, such as a `PATH` that leads somewhere else first.
   * @returns how it finished.
   */
  delorun(args: readonly string[], timeoutMs?: number, env?: Readonly<Record<string, string>>): Promise<Finished>
  /**
   * Run `delorun <args>` on a terminal, as a person types it; the person answers each question it asks there. A command
   * run with {@link ScenarioContext.delorun} has no terminal, so it never asks.
   * @param args - the arguments.
   * @param timeoutMs - the deadline.
   * @param env - variables set over the home's environment, such as `DELORUN_HOME` naming another home of the root.
   * @returns how it ended and what it printed.
   */
  terminal(args: readonly string[], timeoutMs?: number, env?: Readonly<Record<string, string>>): Promise<TerminalRun>
  /**
   * The person, the only one who answers when Delorun waits on a decision. Declare each ask the scenario meets with
   * `person.expect(kind, match)` and its answer, and confirm a studio action with `person.confirm(text)`; every ask
   * counts toward the scenario's `prompts`.
   */
  readonly person: Person
  /**
   * Restart Delorun as a person does: `delorun stop`, `delorun start`, and sign the studio client in again.
   * @param whileStopped - changes a person makes to the home while Delorun is stopped, such as editing the profile.
   */
  restart(whileStopped?: () => Promise<void> | void): Promise<void>
  /**
   * Run an action that starts another Host, such as `delorun update` with its switch and its rollback: the person stops
   * watching the studio first, since the studio's stream ends with the Host, and the studio client and the person sign
   * in again with fresh links afterwards, to the Host that runs then, whether the action passed or failed.
   * @param action - the action.
   * @returns what the action returned.
   */
  whileHostRestarts<T>(action: () => Promise<T>): Promise<T>
  /**
   * Install the channel's current release into a new Delorun home in the scenario's root, as the launcher's first run on
   * a computer that has none: `delorun --version` with `DELORUN_HOME` set to `<home>/<name>`.
   * @param name - the new home's folder name.
   * @returns how it finished, and the new home's path.
   */
  freshInstall(name: string): Promise<FreshInstall>
  /** The run's release log and channel; the harness puts both back after the scenario. */
  readonly trust: ShakeTrust
  /** The signed-in studio. */
  readonly studio: ShakeStudio
  /**
   * A headless Chromium page signed in to the studio, opened on the first call; later calls return the same page.
   * @returns the page.
   */
  page(): Promise<Page>
  /**
   * A headless Chromium page at a link of the scenario's choosing, such as another home's sign-in link; each call opens a
   * new browser, which the harness closes after the scenario.
   * @param link - the link.
   * @returns the page.
   */
  pageAt(link: string): Promise<Page>
  /** The stand-in model: its script and what it saw. */
  readonly model: ModelStub
  /**
   * Name the step that runs next; a failure reports the last step named.
   * @param name - the step.
   */
  step(name: string): void
  /**
   * Record a step a later stage builds: the report lists it and the scenario does not fail on it.
   * @param mark - the step's mark in `src/pending.ts`.
   */
  pending(mark: PendingMark): void
  /**
   * Write a progress line.
   * @param text - the line.
   */
  log(text: string): void
}

/** One scenario. */
export interface Scenario {
  /** Kebab-case, unique; the name `--set` selects it by. */
  readonly id: string
  /** One line: what it proves. */
  readonly title: string
  /** The sets it belongs to. */
  readonly sets: readonly ShakeSet[]
  /** The exact number of times the harness waits on the person's decision. */
  readonly prompts: number
  /**
   * The release the scenario's home runs when it starts: the one the channel names (`current`, the default), or one an
   * update can start from (`previous`). The run's own channel installs `INSTALLED_VERSION` (`trust.ts`) for both, and its
   * `serveUpdated` signs a newer one; a channel folder given with `--channel` installs its newest release for
   * `current`, and for `previous` the release `--previous` names or the newest older one, and a scenario that installs
   * `previous` is left out, with a warning in the report, when the channel holds none.
   */
  readonly installs?: 'current' | 'previous'
  /** The model's replies to the scenario's turns, in order. */
  readonly model: readonly ScriptedReply[]
  /**
   * The steps.
   * @param context - what the steps get.
   */
  run(context: ScenarioContext): Promise<void>
}

const ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u

/**
 * Declare a scenario, checking its fields.
 * @param declared - the scenario.
 * @returns it, unchanged.
 * @throws {Error} when the id is not kebab-case, it names no set, or its prompt count is not a whole number.
 */
export function scenario(declared: Scenario): Scenario {
  if (!ID.test(declared.id)) throw new Error(`scenario id ${JSON.stringify(declared.id)} is not kebab-case`)
  if (declared.sets.length === 0) throw new Error(`scenario ${declared.id} names no set`)
  if (!Number.isSafeInteger(declared.prompts) || declared.prompts < 0) throw new Error(`scenario ${declared.id}: prompts must be a whole number`)
  return declared
}

/**
 * A text reply of the model.
 * @param chunks - the streamed pieces of the answer.
 * @returns the reply.
 */
export function text(...chunks: readonly string[]): ScriptedReply {
  if (chunks.length === 0) throw new Error('a text reply needs at least one chunk')
  return { kind: 'text', chunks }
}

/**
 * A tool call of the model.
 * @param id - the call's id, unique in the scenario, by which a scenario finds the call's result.
 * @param name - the tool, as the model calls it.
 * @param input - the call's arguments.
 * @returns the reply.
 */
export function toolCall(id: string, name: string, input: Readonly<Record<string, unknown>>): ScriptedReply {
  return { kind: 'tool', id, name, input: JSON.stringify(input) }
}
