/**
 * An external agent's seat runs a stand-in for upstream's Codex program, relays its one approval to the person, and ends
 * its turn. The person adds upstream's Codex pack from a file, with the stand-in as Codex's program
 * (`src/fixtures/codex-pack.ts`), and turns on live agents (`delorun preview on externalAgents.liveAgents`) while Delorun is
 * stopped. In a chat the model hands a task to Codex, and the person agrees to start Codex, which runs as its own
 * program outside Delorun's sandbox. The seat starts the program and opens a thread, and the program asks to run a
 * command. The question reaches the person as an approval, the person allows it, and the program receives
 * the decision. Its closing message reports the decision and the names in its environment, which hold no key of the
 * person's, and the lead chat hears the seat's result. A second hand-off, in a folder where the stand-in refuses to start,
 * shows in the studio page as a notice in that seat's chat: Codex failed while starting and how its process ended,
 * never the program's own words (#39, #529).
 *
 * @module @delorun/shake/scenarios/agent-seat
 */
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from 'playwright'
import { codexStandInPack } from '../src/fixtures/codex-pack.ts'
import { PROFILE } from '../src/fixtures/home.ts'
import { PROJECT_DIRECTORY } from '../src/studio.ts'
import type { Finished } from '../src/harness/processes.ts'
import { scenario, text, toolCall, type ScenarioContext } from '../src/scenario.ts'

/** The text before the report in the stand-in's closing message (`src/standins/codex-app-server.mjs`). */
const REPORT_MARK = 'codex stand-in report:'

/** The file that makes the stand-in fail to open a thread in its folder, its words then and its exit code (`src/standins/codex-app-server.mjs`). */
const FAIL_TO_START = '.codex-stand-in-fails-to-start'
const FAILURE_WORDS = 'codex stand-in: refusing to start here'
const FAILURE_CODE = 3

/** The notice a failed start leaves in the seat's chat. */
const FAILED_START = `Codex failed while starting; its process exited with code ${String(FAILURE_CODE)}.`

/** The lead model's closing words once the second seat's failure arrives. */
const LEAD_FAILED = 'Codex could not start.'

/** How long the page has to boot and to show a chat. */
const PAGE_TIMEOUT_MS = 60_000

/** The preview flag the seats register their routes under. */
const LIVE_AGENTS = 'externalAgents.liveAgents'

/** An environment name that would carry a key, token, password or secret. */
const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD/iu

/** The lead model's closing words once the seat's result arrives. */
const LEAD_DONE = 'Codex reported back.'

/** How long the seat may take to open and finish its turn. */
const SEAT_TIMEOUT_MS = 180_000

/**
 * A command's output, both streams, as one text.
 * @param finished - the command.
 * @returns its lines, joined.
 */
function output(finished: Finished): string {
  return finished.lines.map(line => line.text).join('\n')
}

/**
 * Wait until a check returns a value, for at most {@link SEAT_TIMEOUT_MS}.
 * @param what - what is waited for, for the failure.
 * @param check - the check, `undefined` while it does not hold.
 * @returns the value.
 */
async function waitFor<T>(what: string, check: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + SEAT_TIMEOUT_MS
  for (;;) {
    const value = await check()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error(`waited ${String(SEAT_TIMEOUT_MS / 1000)} s for ${what}`)
    await new Promise(done => setTimeout(done, 500))
  }
}

/**
 * Open a seat's chat as a person does: the lead chat from the list of chats, then the seat from the lead's subagents.
 * @param page - the studio page.
 * @param lead - the chat that handed the task to the seat.
 * @param description - the hand-off's description, which names the seat among the lead's subagents.
 */
async function openSeat(page: Page, lead: string, description: string): Promise<void> {
  // A new home opens on the first-run setup, over the chats; the person leaves it for later.
  await page.getByText('Complete setup later', { exact: true }).click({ timeout: PAGE_TIMEOUT_MS })
  await page.locator(`[data-sidebar-row="${lead}"]`).click({ timeout: PAGE_TIMEOUT_MS })
  await page.getByRole('button', { name: /\d+ subagents?/u }).click({ timeout: PAGE_TIMEOUT_MS })
  await page.getByRole('treeitem', { name: new RegExp(description, 'u') }).press('Enter', { timeout: PAGE_TIMEOUT_MS })
}

/**
 * The stand-in's report in a chat's history, once it is there.
 * @param studio - the studio.
 * @param chat - the seat's chat.
 * @param lead - the chat that handed the task to the seat, through which its chat is read.
 * @returns the decision it received and its environment's names, or `undefined` before the report.
 */
async function standInReport(studio: ScenarioContext['studio'], chat: string, lead: string): Promise<{ decision: string, environment: string[] } | undefined> {
  const history = await studio.history(chat, lead)
  if (!history.includes(REPORT_MARK)) return undefined
  const found = new RegExp(`${REPORT_MARK} decision=(\\S+) environment=([A-Za-z0-9_,]*)`, 'u').exec(history)
  if (found === null) throw new Error(`the stand-in's report does not parse: ${history.slice(history.indexOf(REPORT_MARK), history.indexOf(REPORT_MARK) + 400)}`)
  return { decision: found[1]!, environment: found[2]!.split(',').filter(name => name !== '') }
}

export default scenario({
  id: 'agent-seat',
  title: 'A seat runs a stand-in for Codex\'s program, relays its approval to the person and ends its turn',
  sets: ['pr', 'nightly'],
  prompts: 3,
  model: [
    toolCall('hand-off', 'codex', { description: 'make a file', prompt: 'Make a file named made-by-the-stand-in.txt in this folder.' }),
    text('Codex is on it.'),
    text(LEAD_DONE),
    toolCall('hand-off-2', 'codex', { description: 'tidy the folder', prompt: 'Tidy this folder.' }),
    text('Codex is starting.'),
    text(LEAD_FAILED),
  ],
  async run({ home, packs, delorun, restart, studio, person, step, page: openPage }) {
    step('the person adds the Codex pack, with the stand-in as Codex\'s program, and turns on live agents')
    const pack = await codexStandInPack(home.root, packs)
    await restart(async () => {
      const added = await delorun(['plugin', '--profile', PROFILE, 'add', `file:${pack}`])
      assert.equal(added.code, 0, `delorun plugin add:\n${output(added)}`)
      const on = await delorun(['preview', 'on', LIVE_AGENTS])
      assert.equal(on.code, 0, `delorun preview on:\n${output(on)}`)
    })
    const rows = await studio.rows()
    for (const module of ['@deepseek-ai/dsh-subagent-codex', '@delorun/agent-codex']) {
      const row = rows.find(candidate => candidate.moduleName === module)
      assert.equal(row?.fiberPhase, 'active', `${module} is not active: ${JSON.stringify(row)}`)
    }

    step('the model hands a task to Codex; the person agrees to start it, and allows the command it asks to run')
    // Starting the seat asks first: Codex runs as its own program, outside Delorun's sandbox.
    person.expect('approval', /^codex: Start Codex in .*\? Codex runs as its own program, outside Delorun's sandbox/u).allow()
    person.expect('approval', /^codex\.shell: Codex says: touch made-by-the-stand-in\.txt$/u).allow()
    const before = new Set(await studio.chats())
    const lead = await studio.chat('Ask Codex to make a file in this folder.')
    const seat = await waitFor('the seat\'s chat', async () => (await studio.chats()).find(chat => chat !== lead && !before.has(chat)))

    step('the program receives the decision and ends its turn, with no key of the person\'s in its environment')
    const report = await waitFor('the stand-in\'s report in the seat\'s chat', () => standInReport(studio, seat, lead))
    assert.equal(report.decision, 'accept', 'the program did not receive the person\'s decision to allow the command')
    const keyed = report.environment.filter(name => SECRET_NAME.test(name) || name.startsWith('DELORUN_') || name === 'NODE_OPTIONS')
    assert.deepEqual(keyed, [], `the program's environment names what it must not get: ${keyed.join(', ')}`)

    step('the lead chat hears the seat\'s result')
    await waitFor('the lead model\'s reply to the seat\'s result', async () => (await studio.history(lead)).includes(LEAD_DONE) ? true : undefined)

    step('a second hand-off, where Codex fails to start, shows the failure in the seat\'s chat and not the program\'s words')
    writeFileSync(join(home.root.home, PROJECT_DIRECTORY, FAIL_TO_START), '')
    person.expect('approval', /^codex: Start Codex in .*\? Codex runs as its own program, outside Delorun's sandbox/u).allow()
    const known = new Set(await studio.chats())
    const second = await studio.chat('Ask Codex to tidy this folder.')
    await waitFor('the second seat\'s chat', async () => (await studio.chats()).find(chat => chat !== second && !known.has(chat)))
    await waitFor('the lead model\'s reply to the failed start', async () => (await studio.history(second)).includes(LEAD_FAILED) ? true : undefined)
    const page = await openPage()
    await openSeat(page, second, 'tidy the folder')
    const notice = page.locator('[data-seat-notice="program-failed"]')
    await notice.waitFor({ state: 'visible', timeout: PAGE_TIMEOUT_MS })
    assert.equal(await notice.textContent(), FAILED_START)
    assert.equal(await page.getByText(FAILURE_WORDS).count(), 0, 'the seat\'s chat shows the program\'s own words')
  },
})
