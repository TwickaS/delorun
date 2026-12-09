/**
 * Plugins survive a restart: a person adds two plugins from files, turns one of them off again, turns off a shipped
 * preset, sets the theme, adds a preset of their own and writes a skill file, and after `delorun stop` and
 * `delorun start` every customisation loads and nothing they enabled is left inactive; a plugin removed again is gone
 * after the next restart, and the rest stays. `delorun plugin` runs with a `pnpm` first on its `PATH` that refuses to
 * run, as on a computer that has only Delorun, so it must use the one its release carries. It folds the journey's steps
 * 3a and 3 in.
 *
 * @module @delorun/shake/scenarios/plugins-survive
 */
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { assertCustomised, customiseProfile, DISABLED_PRESET, ENGINES, EXTRA, rowId } from '../src/fixtures/customise.ts'
import { delorunEnvironment, PROFILE } from '../src/fixtures/home.ts'
import { packFixture } from '../src/fixtures/packages.ts'
import { run, type Finished } from '../src/harness/processes.ts'
import { scenario } from '../src/scenario.ts'

/**
 * A command's output, both streams, as one text.
 * @param finished - the command.
 * @returns its lines, joined.
 */
function output(finished: Finished): string {
  return finished.lines.map(line => line.text).join('\n')
}

export default scenario({
  id: 'plugins-survive',
  title: 'Plugins, presets and the theme a person adds load after restarts, a skill file stays, and a removed plugin stays removed',
  sets: ['nightly'],
  prompts: 0,
  model: [],
  async run({ home, delorun, restart, studio, step }) {
    // The machine running the shake may have a pnpm of its own; the person's computer has none. A pnpm that refuses
    // comes first on PATH, so `delorun plugin` passes only with the pnpm its release carries.
    const refusing = join(home.root.tmp, 'no-pnpm')
    mkdirSync(refusing, { recursive: true })
    writeFileSync(join(refusing, 'pnpm'), '#!/bin/sh\necho "a pnpm on PATH ran; delorun plugin must run the one its release carries" >&2\nexit 97\n', { mode: 0o755 })
    const environment = delorunEnvironment(home.root)
    const noPnpm = { PATH: `${refusing}:${environment.PATH ?? ''}` }
    // The control: on that PATH the shell finds the refusing pnpm, so a pass below cannot come from another one.
    const found = await run({ command: '/bin/sh', args: ['-c', 'command -v pnpm'], env: { ...environment, ...noPnpm }, cwd: home.root.home, timeoutMs: 30_000 })
    assert.equal(found.lines.map(line => line.text).join('\n'), join(refusing, 'pnpm'), 'the refusing pnpm is not the first on the plugin commands\' PATH')
    const plugin = async (args: readonly string[]): Promise<void> => {
      // Upstream's `dsh plugin`, which `delorun plugin` runs unchanged, takes the profile by name.
      const finished = await delorun(['plugin', '--profile', PROFILE, ...args], undefined, noPnpm)
      assert.equal(finished.code, 0, `delorun plugin ${args.join(' ')}:\n${output(finished)}`)
    }

    step('journey 3: the shipped preset to turn off is active')
    assert.equal((await studio.rows()).find(row => rowId(row) === DISABLED_PRESET)?.fiberPhase, 'active', `the default profile has no active ${DISABLED_PRESET} row to turn off`)

    step('journey 3a: delorun plugin adds a plugin from a file while Delorun runs')
    const engines = await packFixture(home.root, ENGINES.folder)
    const extra = await packFixture(home.root, EXTRA.folder)
    await plugin(['add', `file:${engines}`])

    step('journey 3: the profile is customised while Delorun is stopped, and every customisation loads after the start')
    await restart(() => customiseProfile(home.root.delorunHome, plugin, extra))
    assertCustomised(await studio.rows(), 'active')

    step('every customisation loads again after a plain restart, and the skill file stays')
    await restart()
    assertCustomised(await studio.rows(), 'active')
    assert.ok(readFileSync(join(home.root.delorunHome, 'skills', 'journey-notes', 'SKILL.md'), 'utf8').includes('name: journey-notes'), 'the skill file is gone after the restart')

    step('a plugin removed again is gone after the next restart, and the other customisations stay')
    await restart(() => plugin(['remove', ENGINES.name]))
    assertCustomised(await studio.rows(), 'removed')
  },
})
