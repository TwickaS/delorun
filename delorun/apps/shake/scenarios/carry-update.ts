/**
 * An update carries a person's changes: under the installed release the person sets the studio's palette, adds a plugin
 * of their own from a file and, in the harness's writable copy, rewrites one comment of Delorun's own bundle patch, which
 * the next start applies without review because protection is off. The update to the next release, which leaves that
 * file as it was, carries all three: the palette, the plugin's row and the edit, which the new runtime's composed tree
 * runs. The release after it rewrites the comment on the line before the person's, so the edit conflicts: `delorun update --yes`
 * names the conflict, says the new release's file would run with the person's kept beside it, and does not go ahead,
 * since only the person confirms that. At a terminal the person confirms it: the release runs its own file, the
 * person's stays beside it as `<file>.mine` in the new runtime's writable copy, and the palette and plugin still run.
 *
 * @module @delorun/shake/scenarios/carry-update
 */
import assert from 'node:assert/strict'
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CARRY_FILE, NEIGHBOUR_LINE, PERSON_LINE, rewriteComment } from '../src/fixtures/closure.ts'
import { PROFILE } from '../src/fixtures/home.ts'
import { packFixture } from '../src/fixtures/packages.ts'
import type { Finished } from '../src/harness/processes.ts'
import { scenario, type ScenarioContext } from '../src/scenario.ts'
import type { PluginRow } from '../src/studio.ts'
import { INSTALLED_VERSION } from '../src/trust.ts'

/** How long an update may take: fetching, verifying and unpacking the release, then starting its Host and checking it. */
const UPDATE_TIMEOUT_MS = 600_000

/** The plugin of the person's own, a fixture bundle with one row. */
const PLUGIN = { folder: 'extra-bundle', row: 'journey-extra-fixture' } as const

/** The palette the person sets. */
const PALETTE = 'ocean'

/** The comment the person's edit puts on line {@link PERSON_LINE} of {@link CARRY_FILE}. */
const PERSON_COMMENT = 'The person rewrote this comment.'

/**
 * A command's output, both streams, as one text.
 * @param finished - the command.
 * @returns its lines, joined.
 */
function output(finished: Finished): string {
  return finished.lines.map(line => line.text).join('\n')
}

/**
 * The version of the runtime that runs now, as `delorun status --json` gives it.
 * @param delorun - runs `delorun`.
 * @returns the version.
 */
async function running(delorun: ScenarioContext['delorun']): Promise<string | undefined> {
  const status = await delorun(['status', '--json'])
  const text = status.lines.filter(line => line.stream === 'stdout').map(line => line.text).join('\n')
  const answer = JSON.parse(text) as { ok?: boolean, status?: { runtime?: { running?: string } } }
  return answer.ok === true ? answer.status?.runtime?.running : undefined
}

/**
 * A version as a pattern.
 * @param version - the version.
 * @returns its text with each dot escaped.
 */
function literal(version: string): string {
  return version.replaceAll('.', '\\.')
}

/**
 * Whether a row runs in the Host.
 * @param rows - the Host's rows.
 * @param id - the row's id, without its `bundle:` prefix.
 * @returns true when it is on and active.
 */
function runs(rows: readonly PluginRow[], id: string): boolean {
  return rows.some(row => row.entryId.slice(row.entryId.lastIndexOf(':') + 1) === id && row.enabled && row.fiberPhase === 'active')
}

export default scenario({
  id: 'carry-update',
  title: 'An update carries a setting, a plugin of the person\'s own and an edit of Delorun itself, and keeps a conflicting edit beside the new file',
  sets: ['nightly'],
  prompts: 1,
  model: [],
  async run({ home, delorun, terminal, person, restart, whileHostRestarts, studio, trust, step }) {
    const harness = join(home.root.delorunHome, 'changes', 'harness')
    const runtimes = (): string[] => existsSync(harness) ? readdirSync(harness, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name) : []
    // What the composed trees of a runtime hold for the file: each tree is named by the digest of what it composes.
    const composed = (runtime: string): string[] => {
      const trees = join(harness, runtime, 'run')
      return existsSync(trees) ? readdirSync(trees).map(tree => join(trees, tree, CARRY_FILE)).filter(existsSync).map(file => readFileSync(file, 'utf8')) : []
    }
    const holdsEdit = (text: string): boolean => text.split('\n')[PERSON_LINE] === `# ${PERSON_COMMENT}`
    const kept = async (when: string): Promise<void> => {
      const rows = await studio.rows()
      assert.ok(runs(rows, PLUGIN.row), `${when}, the Host does not run the person's plugin`)
      assert.ok(readFileSync(join(home.root.delorunHome, 'profiles', PROFILE, 'cordis.patch.yml'), 'utf8').includes(`palette: ${PALETTE}`), `${when}, the profile lost the palette`)
      assert.ok(runs(rows, 'delorun-theme'), `${when}, the theme row does not run`)
    }

    step(`under ${INSTALLED_VERSION} the person sets the palette and adds a plugin of their own while Delorun is stopped`)
    assert.equal(await running(delorun), INSTALLED_VERSION)
    const packed = await packFixture(home.root, PLUGIN.folder)
    await restart(async () => {
      const added = await delorun(['plugin', '--profile', PROFILE, 'add', `file:${packed}`])
      assert.equal(added.code, 0, `delorun plugin add:\n${output(added)}`)
      appendFileSync(join(home.root.delorunHome, 'profiles', PROFILE, 'cordis.patch.yml'), [
        '', '# The person\'s look.', '- id: delorun-theme', '  config:', '    studioAdditions: true', `    palette: ${PALETTE}`, '',
      ].join('\n'))
    })
    await kept('after the start')

    step('the person rewrites one comment of Delorun\'s bundle patch in the harness\'s writable copy, and the next start applies it')
    const made = await terminal(['changes', 'edit-harness'])
    assert.equal(made.code, 0, `delorun changes edit-harness exited ${String(made.code)}:\n${made.output}`)
    const [installedRuntime] = runtimes()
    assert.ok(installedRuntime !== undefined && runtimes().length === 1, `the harness folder holds ${JSON.stringify(runtimes())}`)
    const copy = join(harness, installedRuntime, 'copy', CARRY_FILE)
    writeFileSync(copy, rewriteComment(readFileSync(copy, 'utf8'), PERSON_LINE, PERSON_COMMENT))
    await restart()
    const listed = await delorun(['changes', 'list'])
    assert.match(output(listed), new RegExp(`changed without review|${CARRY_FILE.replaceAll('.', '\\.')}`, 'u'), `the changes list does not name the edit:\n${output(listed)}`)
    assert.ok(composed(installedRuntime).some(holdsEdit), `no composed tree of ${installedRuntime} holds the edit`)

    step('the update to the next release, which leaves the file as it was, carries the palette, the plugin and the edit')
    const updated = await trust.serveUpdated()
    const update = await whileHostRestarts(() => delorun(['update', '--yes'], UPDATE_TIMEOUT_MS))
    assert.equal(update.code, 0, output(update))
    assert.match(output(update), new RegExp(`^Delorun ${literal(updated)} runs now\\.`, 'mu'))
    assert.equal(await running(delorun), updated)
    await kept(`after the update to ${updated}`)
    const updatedRuntime = runtimes().find(runtime => runtime !== installedRuntime && composed(runtime).length > 0)
    assert.ok(updatedRuntime !== undefined, `no runtime but ${installedRuntime} has a composed tree: ${JSON.stringify(runtimes())}`)
    assert.ok(composed(updatedRuntime).some(holdsEdit), `the composed tree of ${updatedRuntime} does not hold the person's edit`)

    step('the update to the release that rewrites the comment before the person\'s names the conflict and does not go ahead')
    const neighbour = await trust.serveNeighbour()
    const conflicting = await whileHostRestarts(() => delorun(['update', '--yes'], UPDATE_TIMEOUT_MS))
    const said = output(conflicting)
    assert.notEqual(conflicting.code, 0, `the update with a conflicting edit went ahead without the person:\n${said}`)
    assert.match(said, new RegExp(`conflicts with Delorun ${literal(neighbour)}'s file`, 'u'))
    assert.match(said, new RegExp(`${CARRY_FILE.replaceAll('.', '\\.')}\\.mine`, 'u'))
    assert.equal(await running(delorun), updated)
    await kept(`after the refused update to ${neighbour}`)

    step(`at a terminal the person confirms the update to ${neighbour}: its file runs, and the person's is kept beside it`)
    person.expect('terminal', new RegExp(`^Apply the update to Delorun ${literal(neighbour)}\\?`, 'u')).allow()
    const confirmed = await whileHostRestarts(() => terminal(['update'], UPDATE_TIMEOUT_MS))
    assert.equal(confirmed.code, 0, confirmed.output)
    assert.match(confirmed.output, new RegExp(`conflicts with Delorun ${literal(neighbour)}'s file`, 'u'))
    assert.match(confirmed.output, new RegExp(`Delorun ${literal(neighbour)} runs now\\.`, 'u'))
    assert.equal(await running(delorun), neighbour)
    await kept(`after the confirmed update to ${neighbour}`)
    const mine = join(harness, neighbour, 'copy', `${CARRY_FILE}.mine`)
    assert.ok(existsSync(mine), `the person's file is not kept beside ${neighbour}'s as ${CARRY_FILE}.mine`)
    assert.ok(holdsEdit(readFileSync(mine, 'utf8')), `${CARRY_FILE}.mine does not hold the person's edit`)
    assert.ok(!composed(neighbour).some(holdsEdit), `a composed tree of ${neighbour} runs the person's conflicting edit`)
    const theirs = `# Delorun ${neighbour} rewrote this comment.`
    assert.ok(composed(neighbour).every(text => text.split('\n')[NEIGHBOUR_LINE] === theirs), `a composed tree of ${neighbour} does not run its release's file`)
  },
})
