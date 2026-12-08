/**
 * A restart keeps chats: two chats with answers and a studio page open on the first, `delorun stop` and
 * `delorun start`, and both are listed with their history. The page stays open across the restart: it reconnects by
 * itself, with no reload, lists both chats, shows the first chat's history, and shows the first chat's next answer as
 * it arrives on the new Host, which only a page that reconnected can see.
 *
 * @module @delorun/shake/scenarios/restart-keeps-chats
 */
import assert from 'node:assert/strict'
import type { Page } from 'playwright'
import { pinStudioPort } from '../src/fixtures/home.ts'
import { scenario, text } from '../src/scenario.ts'

/** How long the page has to show something: to boot, or to reconnect after the restart and catch up. */
const PAGE_TIMEOUT_MS = 60_000

/**
 * A chat's row in the studio's list of chats.
 * @param page - the studio page.
 * @param sessionId - the chat.
 * @returns the row's locator.
 */
const chatRow = (page: Page, sessionId: string) => page.locator(`[data-sidebar-row="${sessionId}"]`)

/**
 * The text of an answer, as the open chat shows it.
 * @param page - the studio page.
 * @param answer - the answer's whole text.
 * @returns the locator of the paragraphs that hold exactly that text.
 */
const answerShown = (page: Page, answer: string) => page.getByRole('paragraph').filter({ hasText: new RegExp(`^${answer.replaceAll('.', '\\.')}$`, 'u') })

export default scenario({
  id: 'restart-keeps-chats',
  title: 'A restart keeps chats, with the studio page open',
  sets: ['pr', 'nightly'],
  prompts: 0,
  model: [text('The first ', 'answer.'), text('The second answer.'), text('The third answer.')],
  async run({ home, studio, restart, step, page: openPage }) {
    step('two chats with answers')
    const first = await studio.chat('Start the first chat.')
    const second = await studio.chat('Start the second chat.')
    step('the studio page lists both chats and shows the first')
    const page = await openPage()
    const errors: string[] = []
    let navigations = 0
    page.on('pageerror', error => { errors.push(error.message) })
    // A new home opens on the first-run setup, over the chats; the person leaves it for later.
    await page.getByText('Complete setup later', { exact: true }).click({ timeout: PAGE_TIMEOUT_MS })
    await chatRow(page, first).waitFor({ state: 'visible', timeout: PAGE_TIMEOUT_MS })
    await chatRow(page, second).waitFor({ state: 'visible', timeout: PAGE_TIMEOUT_MS })
    await chatRow(page, first).click()
    await answerShown(page, 'The first answer.').first().waitFor({ timeout: PAGE_TIMEOUT_MS })
    page.on('framenavigated', frame => { if (frame === page.mainFrame()) navigations++ })
    step('restart, with the page left open')
    // The shake's homes take a port the system assigns; a person's keeps one, which the open page reconnects to.
    const port = Number(new URL(page.url()).port)
    await restart(() => { pinStudioPort(home.root, port) })
    step('both chats are listed')
    const listed = await studio.chats()
    assert.ok(listed.includes(first) && listed.includes(second), `the studio lists ${JSON.stringify(listed)} after the restart, not both chats`)
    step('both histories are kept')
    assert.match(await studio.history(first), /The first answer\./u)
    assert.match(await studio.history(second), /The second answer\./u)
    step('the first chat continues, and the open page shows its answer')
    await studio.send(first, 'Continue the first chat.')
    assert.match(await studio.history(first), /The third answer\./u)
    await answerShown(page, 'The third answer.').first().waitFor({ timeout: PAGE_TIMEOUT_MS })
    step('the open page still lists both chats and shows the first chat\'s history')
    await chatRow(page, first).waitFor({ state: 'visible', timeout: PAGE_TIMEOUT_MS })
    await chatRow(page, second).waitFor({ state: 'visible', timeout: PAGE_TIMEOUT_MS })
    await answerShown(page, 'The first answer.').first().waitFor({ timeout: PAGE_TIMEOUT_MS })
    assert.equal(navigations, 0, 'the page reloaded across the restart instead of reconnecting')
    assert.deepEqual(errors, [], 'the studio page reported an error across the restart')
  },
})
