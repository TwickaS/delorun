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
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { delorunEnvironment, PROFILE } from '../src/fixtures/home.ts'
import { packFixture } from '../src/fixtures/packages.ts'
import { run, type Finished } from '../src/harness/processes.ts'
import { scenario } from '../src/scenario.ts'
import type { PluginRow } from '../src/studio.ts'

/** The plugin whose engines range runs on this release only. */
const ENGINES = { folder: 'engines-plugin', name: 'delorun-journey-engines-fixture', row: 'journey-engines-fixture' } as const

/** The bundle the person adds and turns off again. */
const EXTRA = { folder: 'extra-bundle', name: 'delorun-journey-extra-fixture', row: 'journey-extra-fixture' } as const

/** The shipped preset the person turns off. */
const DISABLED_PRESET = 'preset-cordis'

/** The person's own preset's row. */
const OWN_PRESET = 'preset-journey'

/**
 * A command's output, both streams, as one text.
 * @param finished - the command.
 * @returns its lines, joined.
 */
function output(finished: Finished): string {
  return finished.lines.map(line => line.text).join('\n')
}

/**
 * A row's id without its owner's prefix.
 * @param row - the row.
 * @returns the id, such as `preset-cordis`.
 */
function rowId(row: Pick<PluginRow, 'entryId'>): string {
  return row.entryId.split(':').at(-1) ?? row.entryId
}

/**
 * The rows the profile enables that are not active, each with its module and diagnostic.
 * @param rows - the rows.
 * @returns one line per such row.
 */
function inactive(rows: readonly PluginRow[]): string[] {
  return rows.filter(row => row.enabled && row.fiberPhase !== 'active')
    .map(row => `${row.entryId} (${row.moduleName}): ${String(row.fiberPhase)}${row.diagnostic === undefined ? '' : ` — ${row.diagnostic}`}`)
}

/**
 * Throw unless every customisation loaded: nothing enabled is inactive, the person's rows are active, and the rows they
 * turned off are off or gone.
 * @param rows - the rows after a start.
 * @param engines - whether the engines plugin is still added.
 */
function assertCustomised(rows: readonly PluginRow[], engines: boolean): void {
  const find = (id: string): PluginRow | undefined => rows.find(row => rowId(row) === id)
  assert.deepEqual(inactive(rows), [], 'rows the profile enables are not active')
  if (engines) assert.equal(find(ENGINES.row)?.fiberPhase, 'active', `${ENGINES.row} is not active`)
  else assert.equal(find(ENGINES.row), undefined, `${ENGINES.row} is still listed after its plugin was removed`)
  assert.equal(find(EXTRA.row), undefined, `${EXTRA.row} is listed although its bundle was turned off`)
  assert.equal(find(DISABLED_PRESET)?.enabled, false, `${DISABLED_PRESET} is not turned off`)
  assert.equal(find(OWN_PRESET)?.fiberPhase, 'active', `${OWN_PRESET} is not active`)
  assert.equal(find('delorun-theme')?.fiberPhase, 'active', 'delorun-theme is not active')
}

export default scenario({
  id: 'plugins-survive',
  title: 'Plugins, presets and the theme a person adds load after restarts, a skill file stays, and a removed plugin stays removed',
  sets: ['nightly'],
  prompts: 0,
  model: [],
  async run({ home, delorun, restart, studio, step }) {
    const profile = join(home.root.delorunHome, 'profiles', PROFILE)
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
    await restart(async () => {
      await plugin(['add', `file:${extra}`])
      const manifestPath = join(profile, 'package.json')
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { dsh?: { profile?: { bundles?: string[] } } }
      const bundles = manifest.dsh?.profile?.bundles
      assert.ok(manifest.dsh?.profile !== undefined && Array.isArray(bundles), `the profile's package.json lists no bundles: ${JSON.stringify(manifest.dsh)}`)
      assert.ok(bundles.includes(EXTRA.name), `the profile's bundles do not name ${EXTRA.name} after its add`)
      manifest.dsh.profile.bundles = bundles.filter(bundle => bundle !== EXTRA.name)
      writeFileSync(manifestPath, `${JSON.stringify(manifest, undefined, 2)}\n`)
      appendFileSync(join(profile, 'cordis.patch.yml'), [
        '',
        '# The person turned a row off.',
        `- id: ${DISABLED_PRESET}`,
        '  disabled: true',
        '',
        '# The person\'s look: the Ocean palette.',
        '- id: delorun-theme',
        '  config:',
        '    studioAdditions: true',
        '    palette: ocean',
        '',
        '# The person\'s own preset.',
        '- insert:',
        `    - id: ${OWN_PRESET}`,
        '      name: \'@deepseek-ai/dsh-agent-preset\'',
        '      config:',
        '        id: journey',
        '        plugins: []',
        '',
      ].join('\n'))
      const skill = join(home.root.delorunHome, 'skills', 'journey-notes')
      mkdirSync(skill, { recursive: true })
      writeFileSync(join(skill, 'SKILL.md'), '---\nname: journey-notes\ndescription: Notes the shake keeps about the release it tests.\n---\n\nKeep notes short.\n')
    })
    assertCustomised(await studio.rows(), true)

    step('every customisation loads again after a plain restart, and the skill file stays')
    await restart()
    assertCustomised(await studio.rows(), true)
    assert.ok(readFileSync(join(home.root.delorunHome, 'skills', 'journey-notes', 'SKILL.md'), 'utf8').includes('name: journey-notes'), 'the skill file is gone after the restart')

    step('a plugin removed again is gone after the next restart, and the other customisations stay')
    await restart(() => plugin(['remove', ENGINES.name]))
    assertCustomised(await studio.rows(), false)
  },
})
