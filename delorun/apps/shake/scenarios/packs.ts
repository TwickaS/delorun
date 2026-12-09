/**
 * The release's packs: every pack the release offers this computer is added through the studio's own route, as its
 * packs page adds them. The installs end, each pack's bundle is installed and enabled, and each row its patch inserts
 * is loaded; after `delorun stop` and `delorun start`, twice, they still are. Neither the installs nor a start writes a
 * home-log line that says a pack, a plugin or a protection did not load (`@delorun/release/installed-smoke/home-log`).
 *
 * A pack whose signed variant pins external npm packages (the Claude Code and Codex packs) downloads them from
 * `registry.npmjs.org` and nowhere else, which the run's loopback-only network cannot reach: its install must end
 * refused as `offline`, as a person's does without a connection, and the other packs install and load beside it.
 *
 * @module @delorun/shake/scenarios/packs
 */
import assert from 'node:assert/strict'
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { readEnvelope } from '@delorun/release-formats/sign/schemas'
import { logProblems } from '@delorun/release/installed-smoke/home-log'
import { installsState, loadProblems } from '@delorun/release/installed-smoke/packs'
import { BundleList, PacksResult, PacksSnapshot, PluginList, readAnswer } from '@delorun/release/installed-smoke/wire'
import { PROFILE, type InstalledHome } from '../src/fixtures/home.ts'
import { scenario } from '../src/scenario.ts'
import type { ShakeStudio } from '../src/studio.ts'

/** How long the installs of every pack may take. */
const INSTALLS_MS = 600_000

/** How long the load check asks again while the Host's reload after the installs, or a start, settles. */
const SETTLE_MS = 90_000

/** How often the install list and the plugin manager are asked. */
const POLL_MS = 2000

/**
 * Call a packs route: `list` answers the snapshot, `enqueue` a result that holds it.
 * @param studio - the signed-in studio.
 * @param route - the route.
 * @param body - its body.
 * @returns the snapshot.
 */
async function packsRoute(studio: ShakeStudio, route: 'list' | 'enqueue', body: Readonly<Record<string, unknown>>): Promise<PacksSnapshot> {
  const answer = await studio.post(`/api/delorunPacks.${route}`, body)
  assert.equal(answer.status, 200, `delorunPacks.${route} answered HTTP ${String(answer.status)}: ${JSON.stringify(answer.body).slice(0, 500)}`)
  if (route === 'list') return readAnswer(PacksSnapshot, answer.body, `delorunPacks.${route}`)
  const result = readAnswer(PacksResult, answer.body, `delorunPacks.${route}`)
  if (!result.ok) assert.fail(`delorunPacks.${route} refused: ${result.error.code}: ${result.error.message}`)
  return result.value
}

/**
 * The home log of the scenario's home.
 * @param home - the installed home.
 * @returns the log file's path.
 */
const homeLog = (home: InstalledHome): string => join(home.root.delorunHome, 'logs', `home-${PROFILE}`, 'home.log')

/**
 * The home log's length now, where the next start's lines begin.
 * @param home - the installed home.
 * @returns the length in bytes.
 */
const logOffset = (home: InstalledHome): number => (existsSync(homeLog(home)) ? statSync(homeLog(home)).size : 0)

/**
 * Check what the home log gained since an offset: no line that says a pack, a plugin or a protection did not load, but
 * the one line each pack that downloads from the npm registry writes when its install finds no connection.
 * @param home - the installed home.
 * @param offset - where the lines to check begin.
 * @param what - what wrote them, for the failure.
 * @param offline - the packs whose install is expected to find no connection.
 */
function checkLog(home: InstalledHome, offset: number, what: string, offline: ReadonlySet<string> = new Set()): void {
  const length = logOffset(home) - offset
  if (length <= 0) return
  const bytes = Buffer.alloc(length)
  const file = openSync(homeLog(home), 'r')
  try {
    readSync(file, bytes, 0, length, offset)
  } finally {
    closeSync(file)
  }
  const expected = (problem: string): boolean => [...offline].some(name => problem.startsWith(`a pack install failed: packs: installing ${name} failed: `) && problem.includes(' needs a connection: '))
  const problems = logProblems(bytes.toString('utf8')).filter(problem => !expected(problem))
  assert.deepEqual(problems, [], `the home log after ${what} says something did not load`)
}

/**
 * The packs of the installed release whose Linux x64 variant (the run's only platform) pins external npm packages, from the packs file
 * the install verified and keeps beside the runtime.
 * @param home - the installed home.
 * @param release - the installed release.
 * @returns their names.
 */
function registryPacks(home: InstalledHome, release: string): ReadonlySet<string> {
  const { signed } = readEnvelope('packs', readFileSync(join(home.root.delorunHome, 'runtimes', `delorun-${release}.packs.json`)))
  // The schema builds its platform keys at run time, so its type names `any` alone; the platform's is found by key.
  const variant = (pack: (typeof signed.packs)[number]) => Object.entries(pack.variants).find(([platform]) => platform === 'linux-x64')?.[1] ?? pack.variants.any
  return new Set(signed.packs.filter(pack => (variant(pack)?.external.length ?? 0) !== 0).map(pack => pack.name))
}

/**
 * Wait until every pack's bundle and rows are loaded, asking again while the Host settles.
 * @param studio - the signed-in studio.
 * @param packs - the pack names.
 */
async function loaded(studio: ShakeStudio, packs: readonly string[]): Promise<void> {
  const until = Date.now() + SETTLE_MS
  for (;;) {
    let problems: string[]
    try {
      const bundles = readAnswer(BundleList, await studio.remote('pluginManager/listBundles', {}), 'pluginManager/listBundles')
      problems = loadProblems(packs, bundles, readAnswer(PluginList, await studio.remote('pluginManager/listPlugins', {}), 'pluginManager/listPlugins'))
    } catch (error) {
      problems = [`the plugin manager did not answer: ${error instanceof Error ? error.message : String(error)}`]
    }
    if (problems.length === 0) return
    if (Date.now() + POLL_MS > until) assert.fail(`${String(problems.length)} pack problem(s):\n${problems.join('\n')}`)
    await new Promise(wait => setTimeout(wait, POLL_MS))
  }
}

export default scenario({
  id: 'packs',
  title: 'Every pack the release offers installs, loads, and loads again after two restarts',
  sets: ['nightly'],
  prompts: 0,
  model: [],
  async run({ home, studio, restart, whileHostRestarts, step, log }) {
    step('the studio offers the release\'s packs')
    const offered = await packsRoute(studio, 'list', {})
    assert.ok(offered.supported, `the studio supports no packs: ${String(offered.reason)}`)
    const packs = offered.packs.map(pack => pack.name).sort()
    assert.notEqual(packs.length, 0, 'the release offers no packs')
    log(`the release offers ${String(packs.length)} packs: ${packs.join(', ')}`)
    assert.ok(offered.release !== undefined, 'the packs list names no installed release')
    const registry = registryPacks(home, offered.release)
    const local = packs.filter(name => !registry.has(name))
    assert.notEqual(local.length, 0, 'every pack the release offers needs the npm registry')
    step('add every pack and wait for the installs')
    const installed = logOffset(home)
    // The installs end with one reload of the Host, so the person stops watching for them and signs in again after.
    await whileHostRestarts(async () => {
      await packsRoute(studio, 'enqueue', { names: packs })
      const until = Date.now() + INSTALLS_MS
      for (;;) {
        let queue
        try {
          queue = (await packsRoute(studio, 'list', {})).queue
        } catch (error) {
          // The Host answers nothing for a moment while it reloads.
          if (Date.now() + POLL_MS > until) throw error
          await new Promise(wait => setTimeout(wait, POLL_MS))
          continue
        }
        const installs = installsState(packs, queue)
        if (installs.kind === 'ended') {
          const ended = installs.items.map(item => `${item.key}: ${item.state}${item.failure === undefined ? '' : ` (${item.failure.code})`}`).sort()
          assert.deepEqual(ended, [...registry].sort().map(name => `${name}: failed (offline)`), 'the packs that need no download did not all install, or one that downloads from the npm registry was not refused as offline')
          return
        }
        assert.ok(Date.now() + POLL_MS < until, `the installs did not finish: ${installs.items.map(item => `${item.key} ${item.state}`).join(', ')}`)
        await new Promise(wait => setTimeout(wait, POLL_MS))
      }
    })
    step('every pack is loaded')
    await loaded(studio, local)
    checkLog(home, installed, 'the installs', registry)
    for (const round of [1, 2]) {
      step(`restart ${String(round)}: every pack is loaded and the home log is clean`)
      const started = logOffset(home)
      await restart()
      await loaded(studio, local)
      checkLog(home, started, `restart ${String(round)}`)
    }
  },
})
