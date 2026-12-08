/**
 * An update keeps the chats, and an update whose Host fails its health check goes back by itself. Under the run's root,
 * shaped as release root 3, release 0.5.0 is installed with a chat; `delorun update --yes` goes to 0.5.1, which runs
 * with the chat listed, its history kept, and continuing. Release 0.5.2 lacks the studio's index, so its Host never
 * answers the health check: the same update command names the failed criterion, and 0.5.1 runs again with the chat,
 * which continues once more. A turn that runs while an update applies is the update pause's own scenario.
 *
 * @module @delorun/shake/scenarios/update-rolls-back
 */
import assert from 'node:assert/strict'
import type { Finished } from '../src/harness/processes.ts'
import { scenario, text, type ScenarioContext } from '../src/scenario.ts'
import { INSTALLED_VERSION, UNHEALTHY_VERSION, UPDATED_VERSION } from '../src/trust.ts'

/** How long an update may take: fetching, verifying and unpacking the release, then starting its Host and checking it. */
const UPDATE_TIMEOUT_MS = 600_000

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

export default scenario({
  id: 'update-rolls-back',
  title: 'An update keeps the chats, and an update that fails its health check goes back by itself',
  sets: ['nightly', 'release'],
  prompts: 0,
  model: [text('The first answer.'), text('The second answer.'), text('The third answer.')],
  async run({ delorun, whileHostRestarts, studio, trust, step }) {
    step(`a chat with an answer under ${INSTALLED_VERSION}`)
    assert.equal(await running(delorun), INSTALLED_VERSION)
    const chat = await studio.chat('Start a chat before the update.')
    assert.match(await studio.history(chat), /The first answer\./u)

    step(`delorun update --yes goes to ${UPDATED_VERSION}`)
    const updated = await trust.serveUpdated()
    const check = await delorun(['update', '--check'])
    assert.equal(check.code, 0, output(check))
    assert.match(output(check), new RegExp(`Delorun ${literal(updated)} is available`, 'u'))
    const update = await whileHostRestarts(() => delorun(['update', '--yes'], UPDATE_TIMEOUT_MS))
    assert.equal(update.code, 0, output(update))
    assert.match(output(update), new RegExp(`^Delorun ${literal(updated)} runs now\\.`, 'mu'))
    assert.equal(await running(delorun), updated)

    step(`the chat is listed, kept and continues under ${UPDATED_VERSION}`)
    assert.ok((await studio.chats()).includes(chat), `the studio does not list the chat after the update to ${updated}`)
    assert.match(await studio.history(chat), /The first answer\./u)
    await studio.send(chat, 'Continue the chat after the update.')
    assert.match(await studio.history(chat), /The second answer\./u)

    step(`an update to ${UNHEALTHY_VERSION}, whose Host fails its health check, goes back to ${UPDATED_VERSION} by itself`)
    const unhealthy = await trust.serveUnhealthy()
    const failed = await whileHostRestarts(() => delorun(['update', '--yes'], UPDATE_TIMEOUT_MS))
    assert.equal(failed.code, 1, output(failed))
    assert.match(output(failed), new RegExp(`Delorun ${literal(unhealthy)} failed its health check \\(H2-host-ready\\); Delorun ${literal(updated)} runs again`, 'u'))
    assert.equal(await running(delorun), updated)

    step(`the chat is listed, kept and continues under ${UPDATED_VERSION} again`)
    assert.ok((await studio.chats()).includes(chat), 'the studio does not list the chat after the rollback')
    assert.match(await studio.history(chat), /The second answer\./u)
    await studio.send(chat, 'Continue the chat after the rollback.')
    assert.match(await studio.history(chat), /The third answer\./u)
  },
})
