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
import { checkLog, installPacks, loaded, logOffset, packsRoute, registryPacks } from '../src/packs.ts'
import { scenario } from '../src/scenario.ts'

export default scenario({
  id: 'packs',
  title: 'Every pack the release offers installs, loads, and loads again after two restarts',
  sets: ['nightly', 'release'],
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
    await installPacks({ studio, whileHostRestarts }, packs, registry)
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
