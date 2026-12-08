/**
 * An update a person decides on, its rollback, and the data copy that makes the rollback whole: the journey's steps 4a,
 * 4, 5, 7 and 8 on an install. Release 0.5.0 runs with a chat and the plugin fixture that runs on Delorun 0.5 only.
 *
 * With no git on `PATH`, `delorun update --report` stops before it fetches anything and names what to install, while
 * the update check, which reads only the channel's signed files, still answers. Release 0.6.1 raises the chat-states
 * storage unit to a version 0.5.0 refuses: `delorun update --yes` does not confirm a report that disables the plugin,
 * and on a terminal the report names the plugin and the data change, the person applies it and takes the copy. A second
 * chat runs under 0.6.1; `delorun recover rollback` puts the copy back, sets the second chat aside, and 0.5.0 runs with
 * the first chat and the plugin active again.
 *
 * The same update without the copy runs, after which the rollback refuses to go back on the data, and `--profile-only`
 * goes back on the profile alone. The journey's step 6, an update whose Host fails its health check, is
 * `update-rolls-back`'s.
 *
 * @module @delorun/shake/scenarios/update-rollback
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { packFixture } from '../src/fixtures/packages.ts'
import { PROFILE } from '../src/fixtures/home.ts'
import type { Finished } from '../src/harness/processes.ts'
import { scenario, text, type ScenarioContext } from '../src/scenario.ts'
import type { PluginRow } from '../src/studio.ts'
import { INSTALLED_VERSION, MIGRATED_VERSION } from '../src/trust.ts'

/** How long an update or a rollback may take: fetching, verifying and unpacking, then starting a Host and checking it. */
const UPDATE_TIMEOUT_MS = 600_000

/** The plugin fixture whose engines range is Delorun 0.5 only. */
const ENGINES = { folder: 'engines-plugin', name: 'delorun-journey-engines-fixture', row: 'journey-engines-fixture', range: '>=0.5.0 <0.6.0' } as const

/**
 * A command's output, both streams, as one text.
 * @param finished - the command.
 * @returns its lines, joined.
 */
function output(finished: Finished): string {
  return finished.lines.map(line => line.text).join('\n')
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
 * The version of the runtime that runs now, as `delorun status --json` gives it.
 * @param delorun - runs `delorun`.
 * @returns the version.
 */
async function running(delorun: ScenarioContext['delorun']): Promise<string | undefined> {
  const status = await delorun(['status', '--json'])
  const json = status.lines.filter(line => line.stream === 'stdout').map(line => line.text).join('\n')
  const answer = JSON.parse(json) as { ok?: boolean, status?: { runtime?: { running?: string } } }
  return answer.ok === true ? answer.status?.runtime?.running : undefined
}

/**
 * The rows the profile enables that are not active, other than the ones named.
 * @param rows - the rows.
 * @param allowed - the row ids that may be inactive.
 * @returns one line per such row.
 */
function inactive(rows: readonly PluginRow[], allowed: readonly string[] = []): string[] {
  return rows.filter(row => row.enabled && row.fiberPhase !== 'active' && !allowed.includes(row.entryId.split(':').at(-1) ?? ''))
    .map(row => `${row.entryId} (${row.moduleName}): ${String(row.fiberPhase)}${row.diagnostic === undefined ? '' : ` — ${row.diagnostic}`}`)
}

/**
 * The entries of a folder, or none when it is missing.
 * @param directory - the folder.
 * @returns their names, sorted.
 */
function entries(directory: string): string[] {
  return existsSync(directory) ? readdirSync(directory).sort() : []
}

/**
 * The files below a folder whose path holds the text.
 * @param directory - the folder.
 * @param name - the text, such as a chat's id.
 * @returns their paths.
 */
function filesNamed(directory: string, name: string): string[] {
  if (!existsSync(directory)) return []
  return readdirSync(directory, { recursive: true, encoding: 'utf8' }).filter(path => path.includes(name))
}

export default scenario({
  id: 'update-rollback',
  title: 'An update the person decides on goes back with its rollback, and the data copy decides whether the data goes back too',
  sets: ['nightly'],
  prompts: 3,
  model: [text('The first answer.'), text('The second answer.')],
  async run({ home, delorun, terminal, restart, whileHostRestarts, studio, trust, person, step }) {
    const delorunHome = home.root.delorunHome
    const runtimes = join(delorunHome, 'runtimes')

    step(`a chat with an answer and the plugin for Delorun 0.5 under ${INSTALLED_VERSION}`)
    assert.equal(await running(delorun), INSTALLED_VERSION)
    const first = await studio.chat('Start a chat before the update.')
    assert.match(await studio.history(first), /The first answer\./u)
    const engines = await packFixture(home.root, ENGINES.folder)
    await restart(async () => {
      const added = await delorun(['plugin', '--profile', PROFILE, 'add', `file:${engines}`])
      assert.equal(added.code, 0, `delorun plugin add:\n${output(added)}`)
    })
    assert.equal((await studio.rows()).find(row => row.entryId.endsWith(ENGINES.row))?.fiberPhase, 'active', `${ENGINES.row} is not active`)

    step('journey 4a: with no git on PATH, delorun update stops before it fetches anything, and the update check still answers')
    // A PATH of links to the tools allowed: the Node that runs Delorun, and no git.
    const tools = join(home.root.tmp, 'no-git-tools')
    mkdirSync(tools, { recursive: true })
    symlinkSync(process.execPath, join(tools, 'node'))
    const noGit = { PATH: tools }
    const before = entries(runtimes)
    const refused = await delorun(['update', '--report'], undefined, noGit)
    assert.equal(refused.code, 1, output(refused))
    assert.match(output(refused), /git cannot run here: no git command is on PATH\. Install git, then run delorun update again\. Nothing was fetched or changed\./u)
    const checked = await delorun(['update', '--check'], undefined, noGit)
    assert.equal(checked.code, 0, output(checked))
    assert.match(output(checked), new RegExp(`Up to date · ${literal(INSTALLED_VERSION)}`, 'u'))
    assert.deepEqual(entries(runtimes), before, 'runtimes/ changed while git could not run')

    step(`journey 4: --yes does not confirm an update to ${MIGRATED_VERSION} that disables the plugin, and nothing changes`)
    await trust.serveMigrated()
    const unconfirmed = await delorun(['update', '--yes'], UPDATE_TIMEOUT_MS)
    assert.equal(unconfirmed.code, 1, output(unconfirmed))
    assert.match(output(unconfirmed), /--yes does not confirm it/u)
    assert.equal(await running(delorun), INSTALLED_VERSION)

    step(`journey 4 and 7: on a terminal the report names the plugin and the data change, and the person applies it with the copy`)
    person.expect('terminal', new RegExp(`Apply the update to Delorun ${literal(MIGRATED_VERSION)}`, 'u')).allow()
    person.expect('terminal', /Take a copy first\?/u).allow()
    const updated = await whileHostRestarts(() => terminal(['update'], UPDATE_TIMEOUT_MS))
    assert.equal(updated.code, 0, updated.output)
    assert.ok(updated.output.includes(`${ENGINES.name} requires Delorun ${ENGINES.range}; the update installs Delorun ${MIGRATED_VERSION}.`), `the report does not name the plugin:\n${updated.output}`)
    assert.ok(updated.output.includes(`Delorun ${MIGRATED_VERSION} keeps chat data in a format Delorun ${INSTALLED_VERSION} may not read.`), `the report does not name the data change:\n${updated.output}`)
    assert.ok(updated.output.includes(`Delorun ${MIGRATED_VERSION} runs now. The chat data from before is copied in data-copies/${MIGRATED_VERSION}.`), updated.output)
    assert.equal(await running(delorun), MIGRATED_VERSION)
    assert.deepEqual(inactive(await studio.rows(), [ENGINES.row]), [], `rows the profile enables are not active under ${MIGRATED_VERSION}`)

    step(`a second chat under ${MIGRATED_VERSION}`)
    const second = await studio.chat('Start a chat after the update.')
    assert.match(await studio.history(second), /The second answer\./u)

    step(`journey 5 and 7: delorun recover rollback puts the copy back, sets the second chat aside, and ${INSTALLED_VERSION} runs with the first chat and the plugin`)
    const rolled = await whileHostRestarts(() => delorun(['recover', 'rollback'], UPDATE_TIMEOUT_MS))
    assert.equal(rolled.code, 0, output(rolled))
    assert.match(output(rolled), /set aside/u)
    assert.equal(await running(delorun), INSTALLED_VERSION)
    assert.deepEqual(inactive(await studio.rows()), [], `rows the profile enables are not active after the rollback to ${INSTALLED_VERSION}`)
    const chats = await studio.chats()
    assert.ok(chats.includes(first), 'the studio does not list the first chat after the rollback')
    assert.match(await studio.history(first), /The first answer\./u)
    assert.ok(!chats.includes(second), 'the studio still lists the chat the rollback set aside')
    assert.notDeepEqual(filesNamed(join(delorunHome, 'data-set-aside'), second), [], 'the second chat is not under data-set-aside/')
    const status = await delorun(['recover', 'status'])
    assert.equal(status.code, 0, output(status))
    assert.match(output(status), new RegExp(literal(MIGRATED_VERSION), 'u'))

    step('journey 8: the same update without the copy runs, the rollback refuses to go back on the data, and --profile-only goes back on the profile alone')
    person.expect('terminal', new RegExp(`Apply the update to Delorun ${literal(MIGRATED_VERSION)}`, 'u')).allow()
    const uncopied = await whileHostRestarts(() => terminal(['update', '--no-data-copy'], UPDATE_TIMEOUT_MS))
    assert.equal(uncopied.code, 0, uncopied.output)
    assert.ok(uncopied.output.includes('Continuing without the copy.'), uncopied.output)
    assert.equal(await running(delorun), MIGRATED_VERSION)
    // The rollback starts switching before it finds no copy, so the Host restarts on the same release.
    const noCopy = await whileHostRestarts(() => delorun(['recover', 'rollback'], UPDATE_TIMEOUT_MS))
    assert.equal(noCopy.code, 1, output(noCopy))
    assert.match(output(noCopy), /ROLLBACK_NEEDS_DATA_COPY/u)
    const profileOnly = await whileHostRestarts(() => delorun(['recover', 'rollback', '--profile-only'], UPDATE_TIMEOUT_MS))
    assert.equal(profileOnly.code, 0, output(profileOnly))
    assert.equal(await running(delorun), MIGRATED_VERSION)
  },
})
