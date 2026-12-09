/**
 * The customisations a person makes to the default profile, shared by the scenarios that carry them through a restart
 * (`plugins-survive`) and through an update and its rollback (`update-rollback`): a bundle added from a file and turned
 * off again, a shipped preset turned off, the theme set, a preset of their own and a skill file. The engines plugin,
 * which each scenario adds in its own way, is the customisation an update can disable.
 *
 * The digests and the store's stats are read without blocking: a runtime store holds tens of thousands of files, and a
 * synchronous walk would stall the event loop that keeps the studio's WebSocket alive.
 *
 * @module @delorun/shake/src/fixtures/customise
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { appendFile, lstat, mkdir, readdir, readFile, readlink, writeFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import type { PluginRow } from '../studio.ts'
import { PROFILE } from './home.ts'

/** The plugin whose engines range runs on Delorun 0.5 only. */
export const ENGINES = { folder: 'engines-plugin', name: 'delorun-journey-engines-fixture', row: 'journey-engines-fixture', range: '>=0.5.0 <0.6.0' } as const

/** The bundle the person adds and turns off again. */
export const EXTRA = { folder: 'extra-bundle', name: 'delorun-journey-extra-fixture', row: 'journey-extra-fixture' } as const

/** The shipped preset the person turns off. */
export const DISABLED_PRESET = 'preset-cordis'

/** The person's own preset's row. */
export const OWN_PRESET = 'preset-journey'

/**
 * A row's id without its owner's prefix.
 * @param row - the row.
 * @returns the id, such as `preset-cordis`.
 */
export function rowId(row: Pick<PluginRow, 'entryId'>): string {
  return row.entryId.split(':').at(-1) ?? row.entryId
}

/**
 * The rows the profile enables that are not active, other than the ones named, each with its module and diagnostic.
 * @param rows - the rows.
 * @param allowed - the row ids that may be inactive.
 * @returns one line per such row.
 */
export function inactive(rows: readonly PluginRow[], allowed: readonly string[] = []): string[] {
  return rows.filter(row => row.enabled && row.fiberPhase !== 'active' && !allowed.includes(rowId(row)))
    .map(row => `${row.entryId} (${row.moduleName}): ${String(row.fiberPhase)}${row.diagnostic === undefined ? '' : ` — ${row.diagnostic}`}`)
}

/**
 * Make the customisations, with Delorun stopped: add the bundle and turn it off again in the profile's manifest, turn
 * the preset off, set the theme, insert the person's own preset, and write the skill file.
 * @param delorunHome - the Delorun home.
 * @param plugin - runs `delorun plugin --profile <profile> <args>` and throws unless it passes.
 * @param extra - the bundle's packed file.
 */
export async function customiseProfile(delorunHome: string, plugin: (args: readonly string[]) => Promise<void>, extra: string): Promise<void> {
  const profile = join(delorunHome, 'profiles', PROFILE)
  await plugin(['add', `file:${extra}`])
  const manifestPath = join(profile, 'package.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as { dsh?: { profile?: { bundles?: string[] } } }
  const bundles = manifest.dsh?.profile?.bundles
  assert.ok(manifest.dsh?.profile !== undefined && Array.isArray(bundles), `the profile's package.json lists no bundles: ${JSON.stringify(manifest.dsh)}`)
  assert.ok(bundles.includes(EXTRA.name), `the profile's bundles do not name ${EXTRA.name} after its add`)
  manifest.dsh.profile.bundles = bundles.filter(bundle => bundle !== EXTRA.name)
  await writeFile(manifestPath, `${JSON.stringify(manifest, undefined, 2)}\n`)
  await appendFile(join(profile, 'cordis.patch.yml'), [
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
  // The skill's path is written out where it is used, so the home tree's check (contract C1) can read which entry it reaches.
  await mkdir(join(delorunHome, 'skills', 'journey-notes'), { recursive: true })
  await writeFile(join(delorunHome, 'skills', 'journey-notes', 'SKILL.md'), '---\nname: journey-notes\ndescription: Notes the shake keeps about the release it tests.\n---\n\nKeep notes short.\n')
}

/**
 * Throw unless every customisation loaded: nothing enabled is inactive, the person's rows are active, and the rows they
 * turned off are off or gone.
 * @param rows - the rows after a start.
 * @param engines - `active` when the engines plugin is added and runs, `refused` when it is added but the running
 *   release is outside its engines range, so the update may have turned it off or left it inactive, and `removed` when it
 *   was removed again.
 */
export function assertCustomised(rows: readonly PluginRow[], engines: 'active' | 'refused' | 'removed'): void {
  const find = (id: string): PluginRow | undefined => rows.find(row => rowId(row) === id)
  assert.deepEqual(inactive(rows, engines === 'refused' ? [ENGINES.row] : []), [], 'rows the profile enables are not active')
  if (engines === 'active') assert.equal(find(ENGINES.row)?.fiberPhase, 'active', `${ENGINES.row} is not active`)
  else if (engines === 'removed') assert.equal(find(ENGINES.row), undefined, `${ENGINES.row} is still listed after its plugin was removed`)
  assert.equal(find(EXTRA.row), undefined, `${EXTRA.row} is listed although its bundle was turned off`)
  assert.equal(find(DISABLED_PRESET)?.enabled, false, `${DISABLED_PRESET} is not turned off`)
  assert.equal(find(OWN_PRESET)?.fiberPhase, 'active', `${OWN_PRESET} is not active`)
  assert.equal(find('delorun-theme')?.fiberPhase, 'active', 'delorun-theme is not active')
}

/**
 * Every file below the paths, keyed by its path relative to the base, with a describer's value; a link is described by
 * its target. A path that does not exist is left out.
 * @param base - the folder keys are relative to.
 * @param paths - files or folders below it.
 * @param describe - the value for one regular file.
 * @returns path to value.
 */
async function walk(base: string, paths: readonly string[], describe: (file: string) => Promise<string>): Promise<Record<string, string>> {
  const found: Record<string, string> = {}
  const visit = async (path: string): Promise<void> => {
    const stat = await lstat(path)
    if (stat.isSymbolicLink()) found[relative(base, path)] = `-> ${await readlink(path)}`
    else if (stat.isDirectory()) for (const entry of await readdir(path)) await visit(join(path, entry))
    else found[relative(base, path)] = await describe(path)
  }
  for (const path of paths) if (existsSync(path)) await visit(path)
  return found
}

/**
 * The content of every customised file: the profile's manifest and patch, the skill and the two plugins' installed
 * packages. A restore may rewrite them, so their content is what has to survive.
 * @param delorunHome - the Delorun home.
 * @returns path to SHA-256.
 */
export async function customisationDigests(delorunHome: string): Promise<Record<string, string>> {
  const profile = join(delorunHome, 'profiles', PROFILE)
  const paths = [join(profile, 'package.json'), join(profile, 'cordis.patch.yml'), join(delorunHome, 'skills', 'journey-notes'), join(profile, 'node_modules', ENGINES.name), join(profile, 'node_modules', EXTRA.name)]
  return await walk(delorunHome, paths, async file => createHash('sha256').update(await readFile(file)).digest('hex'))
}

/**
 * Every file of a folder with its size and modification time: the runtime store, which is too large to hash within a
 * prompt's wait.
 * @param directory - the folder.
 * @returns path to size and time.
 */
export async function fileStats(directory: string): Promise<Record<string, string>> {
  return await walk(directory, [directory], async (file) => {
    const stat = await lstat(file)
    return `${String(stat.size)} ${String(stat.mtimeMs)}`
  })
}

/**
 * The entries of a record that a later one changed or dropped: a store may gain a staged runtime, but nothing in it may
 * change.
 * @param before - the earlier record.
 * @param after - the later record.
 * @returns one line per entry that differs.
 */
export function changedSince(before: Readonly<Record<string, string>>, after: Readonly<Record<string, string>>): string[] {
  return Object.entries(before).filter(([path, value]) => after[path] !== value).map(([path, value]) => `${path}: ${value} -> ${after[path] ?? 'gone'}`)
}
