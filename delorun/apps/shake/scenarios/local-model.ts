/**
 * A local model with no key: in a browser the person opens Settings → Models, adds a custom model API with the key
 * left blank (OpenAI Chat Completions, the stand-in model's address rather than the port onboarding probes, one model),
 * and the card writes a route with no key reference and the keyless placeholder header. Chosen as the default model, it
 * answers a turn: it calls `read` on a file inside the chat's workspace, which asks nothing, gets the file's text back,
 * and streams its answer. Every request carried the placeholder `Authorization` header, which the stand-in records only
 * as present, the tool's result came back, and the answer is in the chat once.
 *
 * @module @delorun/shake/scenarios/local-model
 */
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from 'playwright'
import { scenario, text, toolCall } from '../src/scenario.ts'
import { STUB_MODELS } from '../src/standins/model.ts'
import { PROJECT_DIRECTORY } from '../src/studio.ts'

/** The route the person declares, and the model it serves. */
const ROUTE = 'local'
const MODEL = STUB_MODELS[0]!

/** The workspace file the model reads, and what it holds. */
const NOTES = 'notes.md'
const NOTES_TEXT = 'The notes say the local model works.'

/** The answer, streamed in pieces. */
const ANSWER = ['Your notes ', 'say the local ', 'model works.'] as const

/**
 * A settings namespace from `settings/describe`.
 * @param value - the describe value.
 * @param match - whether an entry is the one sought.
 * @returns its name, value and revision.
 */
function namespace(value: unknown, match: (entry: Readonly<Record<string, unknown>>) => boolean): { readonly ns: string, readonly value: unknown, readonly revision: number | undefined } {
  const namespaces = typeof value === 'object' && value !== null && 'namespaces' in value && Array.isArray(value.namespaces) ? value.namespaces as readonly Record<string, unknown>[] : []
  const found = namespaces.find(match)
  if (found === undefined) throw new Error(`settings/describe lists no such namespace among ${namespaces.map(entry => String(entry.ns)).join(', ')}`)
  return { ns: String(found.ns), value: found.value, revision: typeof found.revision === 'number' ? found.revision : undefined }
}

/**
 * In the studio, add a custom model API with the key left blank, as a person does: leave the first-run guide for later,
 * open Settings from the foot of the sidebar, then Models, Add model provider and Custom model API.
 * @param page - the studio page.
 * @param baseURL - the endpoint's base URL.
 */
async function addCustomModel(page: Page, baseURL: string): Promise<void> {
  // Setup is not finished in this home, so the first-run guide opens over the studio, its first step carrying Delorun's
  // preview notice; it may open after the sidebar is drawn. The person leaves setup for later, and acknowledges the
  // notice wherever it shows on its own, until nothing covers the page for two seconds.
  const welcome = page.getByRole('dialog', { name: 'Welcome' })
  await welcome.waitFor({ timeout: 60_000 })
  await welcome.getByRole('button', { name: 'Complete setup later', exact: true }).click()
  const notice = page.getByRole('dialog', { name: 'Preview', exact: true })
  for (let quiet = 0, deadline = Date.now() + 60_000; quiet < 8; await page.waitForTimeout(250)) {
    if (Date.now() > deadline) throw new Error('the first-run guide or the preview notice kept covering the studio')
    if (await welcome.isVisible()) await welcome.getByRole('button', { name: 'Complete setup later', exact: true }).click()
    else if (await notice.isVisible()) await notice.getByRole('button', { name: 'Continue', exact: true }).click()
    else { quiet += 1; continue }
    quiet = 0
  }
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  // Settings groups its pages; Models is in the Agent group.
  await page.getByLabel('Agent').getByRole('button', { name: 'Models', exact: true }).click()
  const add = page.getByRole('button', { name: 'Add model provider' })
  await add.waitFor({ timeout: 30_000 })
  await add.click()
  await page.getByRole('tab', { name: 'Custom model API' }).click()
  const custom = page.getByRole('tabpanel', { name: 'Custom model API' })
  await custom.getByLabel('Provider ID').fill(ROUTE)
  await custom.getByLabel('Display name').fill('Local model')
  await custom.getByLabel('Base URL').fill(baseURL)
  await custom.getByRole('button', { name: 'Add model', exact: true }).click()
  await custom.getByLabel('Model ID 1').fill(MODEL)
  await custom.getByRole('button', { name: 'Create provider', exact: true }).click()
  await page.getByText('Local model', { exact: true }).first().waitFor({ timeout: 30_000 })
}

/**
 * The text of each assistant message in a chat's history.
 * @param history - the chat's history, as the studio's `history` returns it.
 * @returns each assistant message's text blocks, joined.
 */
function assistantTexts(history: string): string[] {
  type Message = { readonly content?: readonly { readonly type: string; readonly text?: string }[] }
  type Entry = { readonly event?: { readonly type?: string; readonly data?: { readonly message?: Message } } }
  const { records } = JSON.parse(history) as { records: readonly Entry[] }
  return records.flatMap(({ event }) => event?.type === 'assistant/message'
    ? [(event.data?.message?.content ?? []).flatMap(block => block.type === 'text' && block.text !== undefined ? [block.text] : []).join('')]
    : [])
}

export default scenario({
  id: 'local-model',
  title: 'A keyless OpenAI-compatible model declared in Settings answers a turn with a tool call and a streamed answer',
  sets: ['pr'],
  prompts: 0,
  model: [],
  async run({ home, studio, model, page: openPage, step }) {
    const notes = join(home.root.home, PROJECT_DIRECTORY, NOTES)

    step('in Settings → Models the person adds a custom model API with the key left blank')
    const page = await openPage()
    try {
      await addCustomModel(page, model.openAIBaseURL)
    } catch (error) {
      throw new Error(`${error instanceof Error ? error.message : String(error)}; the page shows:\n${(await page.locator('body').ariaSnapshot()).slice(0, 12_000)}`)
    }
    const declared = namespace(await studio.remote('settings/describe', {}), entry => entry.ns === 'llm-pi-ai')
    const route = (declared.value as { providers?: Record<string, Record<string, unknown>> }).providers?.[ROUTE]
    // The card starts on OpenAI Chat Completions; with the key left blank it writes no key reference.
    assert.ok(route !== undefined && route.api === 'openai-completions' && route.apiKeyEnv === undefined, `the card wrote ${JSON.stringify(route)}`)

    step('and makes it the default model')
    const chosen = namespace(await studio.remote('settings/describe', {}), (entry) => {
      const current = entry.value
      return typeof current === 'object' && current !== null && 'provider' in current && 'model' in current && String(entry.ns).includes('default-model')
    })
    await studio.remote('settings/update', { ns: chosen.ns, patch: { provider: ROUTE, model: MODEL }, expectedRevision: chosen.revision })

    step('a chat asks about a file in its workspace; the model reads it and streams its answer')
    writeFileSync(notes, `${NOTES_TEXT}\n`)
    model.script([toolCall('local-read', 'read', { file_path: notes }), text(...ANSWER)])
    const chat = await studio.chat('What do my notes say?')

    step('both requests reached the model on Chat Completions with the placeholder header, and the tool result came back')
    const turns = model.exchanges.filter(exchange => exchange.turn)
    assert.deepEqual(turns.map(exchange => [exchange.wire, exchange.details.model, exchange.authorization]), [['chat-completions', MODEL, true], ['chat-completions', MODEL, true]], `the turn requests: ${JSON.stringify(turns.map(({ wire, path, details, authorization }) => ({ wire, path, model: details.model, authorization })))}`)
    const back = turns[1]!.details.results.find(result => result.id === 'local-read')
    assert.ok(back !== undefined, 'the second request did not carry the read call\'s result back')
    assert.equal(turns[1]!.toolResults.find(result => result.id === 'local-read')?.isError, false, `the read failed: ${back.text}`)
    assert.match(back.text, new RegExp(NOTES_TEXT.replaceAll('.', '\\.'), 'u'), `the read returned ${JSON.stringify(back.text)}`)

    step('the answer is in the chat once')
    // An assistant message keeps the record of its stream beside its content, so the answer is counted by message.
    const history = await studio.history(chat)
    const answer = ANSWER.join('')
    const answers = assistantTexts(history).filter(said => said === answer).length
    assert.equal(answers, 1, `the chat holds the answer in ${String(answers)} messages:\n${history}`)
  },
})
