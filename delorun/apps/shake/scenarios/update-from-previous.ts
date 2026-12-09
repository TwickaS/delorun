/**
 * An update from the previous release keeps what the person added: the home starts at the previous release, adds the
 * packs it offers, makes a chat, and `delorun update --data-copy`, run on a terminal as a person runs it, goes to the
 * release the channel names once the person agrees. The new release runs, every pack added before still loads, the
 * successor's first boot closed each pack's change (applied by the update exactly for the packs whose signed files
 * differ between the two releases, and none waiting for review), the chat is listed with its history, and the home log
 * of the update is clean.
 *
 * On the run's own channel the update goes from release 0.5.0 to 0.5.1; at a release cut (`--channel`) from the
 * channel's previous release to the cut. There the cut's release log is outside the run's network, so the update's
 * report says its log check did not complete; `--yes` would not confirm that, and the person's answer on the terminal
 * does, as a person's does when the log cannot be reached. Either way the update asks exactly once. The packs that
 * download from the npm registry are refused as `offline` before the update (see the `packs` scenario) and are not
 * carried.
 *
 * @module @delorun/shake/scenarios/update-from-previous
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { updateChangeProblems } from '@delorun/release/installed-smoke/changes-log'
import { channelSource, packsChangedBetween } from '@delorun/release/installed-smoke/offered-packs'
import { PROFILE } from '../src/fixtures/home.ts'
import { checkLog, installPacks, loaded, logOffset, packsRoute, registryPacks } from '../src/packs.ts'
import { scenario, text, type ScenarioContext } from '../src/scenario.ts'

/** How long an update may take: fetching, verifying and unpacking the release and its packs, then starting its Host. */
const UPDATE_TIMEOUT_MS = 900_000

/**
 * The version of the runtime that runs now, as `delorun status --json` gives it.
 * @param delorun - runs `delorun`.
 * @returns the version.
 */
async function running(delorun: ScenarioContext['delorun']): Promise<string | undefined> {
  const status = await delorun(['status', '--json'])
  const answer = JSON.parse(status.lines.filter(line => line.stream === 'stdout').map(line => line.text).join('\n')) as { ok?: boolean, status?: { runtime?: { running?: string } } }
  return answer.ok === true ? answer.status?.runtime?.running : undefined
}

export default scenario({
  id: 'update-from-previous',
  title: 'An update from the previous release keeps its packs, closes their changes and keeps the chat',
  sets: ['nightly', 'release'],
  installs: 'previous',
  prompts: 1,
  model: [text('The answer before the update.')],
  async run({ home, delorun, terminal, whileHostRestarts, studio, trust, person, step, log }) {
    step('the previous release runs')
    const from = await running(delorun)
    assert.ok(from !== undefined, 'delorun status names no running release')
    step(`${from} adds the packs it offers`)
    const offered = await packsRoute(studio, 'list', {})
    assert.ok(offered.supported, `the studio supports no packs: ${String(offered.reason)}`)
    assert.equal(offered.release, from)
    const registry = registryPacks(home, from)
    const packs = offered.packs.map(pack => pack.name).sort()
    const local = packs.filter(name => !registry.has(name))
    assert.notEqual(local.length, 0, `every pack ${from} offers needs the npm registry`)
    await installPacks({ studio, whileHostRestarts }, local, new Set())
    await loaded(studio, local)
    log(`${from} runs with ${String(local.length)} packs: ${local.join(', ')}`)
    step(`a chat under ${from}`)
    const chat = await studio.chat('Start a chat before the update.')
    assert.match(await studio.history(chat), /The answer before the update\./u)

    const to = await trust.serveUpdated()
    step(`delorun update --data-copy goes from ${from} to ${to} once the person agrees`)
    assert.notEqual(to, from, 'the channel names the release the home already runs')
    const updateOffset = logOffset(home)
    person.expect('terminal', `Apply the update to Delorun ${to}?`).allow()
    const update = await whileHostRestarts(() => terminal(['update', '--data-copy'], UPDATE_TIMEOUT_MS))
    assert.equal(update.code, 0, update.output)
    if (!trust.logReachable) assert.ok(update.output.includes('could not be reached'), `the report does not say the release log could not be reached:\n${update.output}`)
    assert.equal(await running(delorun), to)

    step(`every pack added under ${from} loads under ${to}`)
    await loaded(studio, local)
    checkLog(home, updateOffset, `the update from ${from}`)
    step('the chat is listed with its history')
    assert.ok((await studio.chats()).includes(chat), `the studio does not list the chat made under ${from}`)
    assert.match(await studio.history(chat), /The answer before the update\./u)
    step('the update closed each pack\'s change')
    const changed = await packsChangedBetween(channelSource(trust.origin), from, to, 'linux-x64', Math.floor(Date.now() / 1000))
    log(`signed files differ between ${from} and ${to} for: ${changed.size === 0 ? 'no pack' : [...changed].join(', ')}`)
    const changes = join(home.root.delorunHome, 'changes', 'profiles', PROFILE, 'log.json')
    assert.ok(existsSync(changes), `no change log at ${changes}`)
    assert.deepEqual(updateChangeProblems(readFileSync(changes, 'utf8'), local, changed), [], 'the update did not close the packs\' changes')
  },
})
