/**
 * A person's first chat on a new computer: the launcher installs the channel's release into an empty home with no
 * setup answers file, setup runs without questions, and Delorun starts. A local model server listens where Ollama does,
 * `127.0.0.1:11434`, played by the stand-in model on the OpenAI-compatible wire with no key. The studio opens on the
 * first-run guide, which finds the server; the person adds it, starts a chat, picks its model in the composer and sends
 * a message. The answer streams in, and after a reload the chat is still there. The install verified the release
 * against the release log, every row of the default profile is active, the page raised no error, and the model saw
 * exactly one turn, keyless, on Chat Completions.
 *
 * The scenario's own home stays as the harness made it; the new home runs beside it on its own port.
 *
 * @module @delorun/shake/scenarios/first-chat
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Locator, Page } from 'playwright'
import { signInLink } from '../src/fixtures/home.ts'
import { expectSuccess, type Finished } from '../src/harness/processes.ts'
import { scenario } from '../src/scenario.ts'
import { startModelStub } from '../src/standins/model.ts'
import { connectStudio } from '../src/studio.ts'
import { INSTALLED_VERSION } from '../src/trust.ts'

/** Where Ollama listens, and so where the first-run guide looks for it. */
const OLLAMA_PORT = 11434

/** The model the local server lists, which the person picks. */
const LOCAL_MODEL = 'qwen3:8b'

/** The person's first message, and the answer the local model streams back. */
const MESSAGE = 'Hello from my new computer.'
const ANSWER = ['Hello! ', 'I am running ', 'on your computer.'] as const

/** How long the page has to show something. */
const PAGE_TIMEOUT_MS = 60_000

/**
 * The lines a finished command printed.
 * @param finished - the command.
 * @returns its output.
 */
function output(finished: Finished): string {
  return finished.lines.map(line => line.text).join('\n')
}

/**
 * Wait for a locator to show, or fail with what the page shows instead.
 * @param page - the page.
 * @param locator - what should show.
 * @param what - what it is, for the failure.
 * @returns the locator's first match.
 */
async function see(page: Page, locator: Locator, what: string): Promise<Locator> {
  try {
    await locator.first().waitFor({ state: 'visible', timeout: PAGE_TIMEOUT_MS })
    return locator.first()
  } catch (error) {
    const shown = await page.locator('body').innerText({ timeout: 5_000 }).catch(() => '(the page text could not be read)')
    throw new Error(`${what} did not show (${error instanceof Error ? error.message.split('\n')[0]! : String(error)}); the page shows:\n${shown.slice(0, 3000)}`)
  }
}

/**
 * Pick the local model in the composer's model picker, whose name is "Select model" whatever it holds.
 * @param page - the studio page, on a chat.
 */
async function pickLocalModel(page: Page): Promise<void> {
  const picker = await see(page, page.getByRole('button', { name: /^Select model/u }), 'the model picker')
  if (!(await picker.innerText()).includes(LOCAL_MODEL)) {
    await picker.click()
    await (await see(page, page.getByRole('menuitemradio', { name: new RegExp(LOCAL_MODEL, 'u') }), 'the local model in the model menu')).click()
  }
  await see(page, page.getByRole('button', { name: /^Select model/u }).filter({ hasText: LOCAL_MODEL }), 'the local model chosen in the picker')
}

/**
 * Type the message into the composer and send it. The editor may still be settling after the guide closed and drop
 * what is typed, so it types until the composer holds the message.
 * @param page - the studio page, on a chat.
 */
async function send(page: Page): Promise<void> {
  const composer = await see(page, page.locator('[data-composer-input][contenteditable="true"]'), 'an editable chat composer')
  const holding = composer.filter({ hasText: MESSAGE })
  for (let attempt = 1; await holding.count() === 0; attempt++) {
    if (attempt > 3) throw new Error(`the composer did not take the message after 3 tries; it holds ${JSON.stringify(await composer.innerText())}`)
    await composer.click()
    await page.keyboard.press('ControlOrMeta+A')
    await page.keyboard.type(MESSAGE)
    await holding.waitFor({ timeout: 5_000 }).catch(() => undefined)
  }
  await page.keyboard.press('Enter')
  await see(page, page.locator('[data-composer-input]').filter({ hasNotText: MESSAGE }), 'the composer emptied by sending')
}

export default scenario({
  id: 'first-chat',
  title: 'A fresh install finds a local model in the first-run guide and answers the first chat',
  sets: ['pr'],
  prompts: 0,
  model: [],
  async run({ delorun, freshInstall, pageAt, step, log }) {
    step('a local model server listens where Ollama does, keyless')
    const local = await startModelStub({ port: OLLAMA_PORT, models: [LOCAL_MODEL] })
    const newHome = { DELORUN_HOME: '' }
    try {
      step('the launcher installs into an empty home, with no setup answers file')
      const installed = await freshInstall('new-computer')
      assert.equal(installed.finished.code, 0, output(installed.finished))
      const record = JSON.parse(readFileSync(join(installed.home, 'trust/release-log.json'), 'utf8')) as { releases?: Record<string, { state?: string }> }
      assert.equal(record.releases?.[INSTALLED_VERSION]?.state, 'verified', 'the install did not verify the release against the release log')
      // No model key on the new computer: the first-run guide finds only the local server.
      newHome.DELORUN_HOME = installed.home
      const env = { DELORUN_HOME: installed.home, DEEPSEEK_API_KEY: '' }

      step('setup runs without a terminal, so it asks nothing; then Delorun starts')
      expectSuccess(await delorun(['setup'], 900_000, env), 'the first `delorun setup` on the new home')
      expectSuccess(await delorun(['start'], 300_000, env), '`delorun start` on the new home')
      // A sign-in link is good for one sign-in, so the studio client and the page each take their own.
      const freshLink = async (): Promise<string> => {
        const opened = expectSuccess(await delorun(['open', '--print'], 120_000, env), '`delorun open --print` on the new home')
        const link = signInLink(opened.lines.filter(line => line.stream === 'stdout').map(line => line.text))
        assert.ok(link !== undefined, `\`delorun open --print\` printed no link:\n${output(opened)}`)
        return link
      }

      step('every row of the default profile is active')
      const client = await connectStudio(await freshLink(), installed.home)
      try {
        const rows = await client.studio.rows()
        const inactive = rows.filter(row => row.enabled && row.fiberPhase !== 'active').map(row => `${row.entryId} (${row.moduleName}): ${String(row.fiberPhase)}${row.diagnostic === undefined ? '' : `, ${row.diagnostic}`}`)
        assert.deepEqual(inactive, [], `rows that are on but not active:\n${inactive.join('\n')}`)
      } finally {
        client.close()
      }

      step('the studio opens on the first-run guide, which finds the local server; the person adds it')
      const page = await pageAt(await freshLink())
      const errors: string[] = []
      page.on('pageerror', (error) => { errors.push(error.message) })
      const guide = page.getByRole('dialog')
      await see(page, guide.getByText('Step 1 of 3'), 'the first-run guide\'s first step')
      await (await see(page, guide.getByRole('button', { name: 'Continue', exact: true }), 'the welcome\'s Continue')).click()
      await see(page, guide.getByText(`Found at http://127.0.0.1:${String(OLLAMA_PORT)}/v1 · 1 models`), 'the local model server')
      await (await see(page, guide.getByRole('button', { name: 'Add Ollama' }), 'the Add Ollama button')).click()
      await (await see(page, guide.getByRole('button', { name: 'Add it', exact: true }), 'the confirmation')).click()
      await see(page, guide.getByText('Added'), 'the added mark')
      await (await see(page, guide.getByRole('button', { name: /^Continue( without a key)?$/u }), 'the models step\'s Continue')).click()

      step('the guide ends with Start a chat; the person picks the local model and sends a message')
      await see(page, guide.getByText('Step 3 of 3'), 'the ready step')
      await (await see(page, guide.getByRole('button', { name: 'Start a chat', exact: true }), 'the Start a chat button')).click()
      await guide.first().waitFor({ state: 'hidden', timeout: PAGE_TIMEOUT_MS })
      local.script([{ kind: 'text', chunks: ANSWER }])
      await pickLocalModel(page)
      await send(page)

      step('the answer streams in')
      const answer = ANSWER.join('')
      await see(page, page.getByText(answer), 'the streamed answer')

      step('after a reload the chat is there')
      await page.reload()
      await see(page, page.getByText(answer), 'the answer after a reload')
      await see(page, page.getByText(MESSAGE), 'the message after a reload')

      step('the page raised no error, and the local model saw one keyless Chat Completions turn')
      assert.deepEqual(errors, [], `the page raised errors:\n${errors.join('\n')}`)
      const turns = local.exchanges.filter(exchange => exchange.turn)
      // The route onboarding declares carries a placeholder Authorization header, since pi-ai refuses a call with neither a
      // key nor a header; the stand-in keeps no value, and the person gave no key anywhere.
      assert.deepEqual(turns.map(exchange => [exchange.wire, exchange.details.model, exchange.overrun, exchange.authorization]), [['chat-completions', LOCAL_MODEL, false, true]], `the local model's turn requests: ${JSON.stringify(turns.map(({ wire, path, details, overrun, authorization }) => ({ wire, path, model: details.model, overrun, authorization })))}`)
      assert.equal(local.unscripted, 0)
    } finally {
      if (newHome.DELORUN_HOME !== '') {
        const stopped = await delorun(['stop', '--now'], 120_000, newHome).catch((error: unknown) => error)
        if (stopped instanceof Error) log(`stopping the new home failed: ${stopped.message}`)
      }
      await local.close()
    }
  },
})
