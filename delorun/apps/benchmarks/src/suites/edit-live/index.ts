/**
 * Stage 1 prototype (`measure`, plan §3.4): edit-to-live time per kind of change, on today's mechanisms. Not product
 * code; it lives on `proto/measure` only.
 *
 * Each repetition copies an installed home, starts it against the turn suite's loopback model stub, signs in to the
 * studio with the start link and opens a chat in a project folder outside the Delorun home. A change counts as live when
 * the first model request that carries it arrives at the stub, which is when an agent can act on it. After each change
 * the repetition sends turns back to back in the same chat until a request carries it or {@link SAME_CHAT_DEADLINE_MS}
 * passes, then opens a new chat; each item is timed from the change's write to the first request that carries it.
 *
 * - `instruction`: `AGENTS.md` written in the chat's project folder, with a marker line.
 * - `skill`: `.agents/skills/<name>/SKILL.md` written in the project folder, with a marker in its description.
 * - `setting`: a profile patch row that sets `llm-deepseek`'s `maxTokens` (a volatile setting the studio's settings
 *   write to the same file), live when a request's `max_tokens` carries the value.
 * - `own-plugin`: a `tool` plugin made with `delorun plugin new` and loaded with `delorun plugin dev`, then its tool's
 *   description edited in `src/index.ts`; `plugin dev` rebuilds it with the plugin's own tsdown and HMR replaces it.
 *   Live when a request's tool list carries the new description. The plugin is prepared before the run as a person
 *   has it after `delorun plugin new` and `pnpm install` ({@link makePlugin}).
 * - `plugin-client`: a `ui` plugin under `delorun plugin dev`, its Settings section open in headless Chromium, then the
 *   section's text edited in `src/client/index.tsx`; `plugin dev` rebuilds `lib/client.js` and the studio's client HMR
 *   swaps it into the open page. Live when the page shows the new text, with no page reload.
 * - `harness-copy`: today's path for a core edit. `delorun changes edit-harness` run under `script`, which gives it the
 *   terminal its at-computer check asks for (the lane plays the person at the keyboard), timed and its outcome recorded.
 *   When the copy is made, the `read` tool's description is edited in the copy's host bundle and the home restarted
 *   (`delorun stop`, `delorun start`; with protection off a start applies the copy's pending files without review),
 *   live when a new chat's request carries it.
 *
 * @module @delorun/benchmarks/suites/edit-live
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { copyHome, delorunRequest, killLeftovers, PROFILE, stopHome, type InstalledHome } from '../../fixtures/home.ts'
import { outputTail, run, start, type Finished } from '../../harness/processes.ts'
import { installedChannel, templateHome } from '../../fixtures/releases.ts'
import { Samples, type ScenarioResult, type SuiteResult } from '../../harness/result.ts'
import { childEnvironment, type BenchRoot } from '../../harness/roots.ts'
import type { Suite, SuiteContext } from '../../harness/suite.ts'
import { replaceFile } from '../plugins/index.ts'
import { withRows } from '../plugins/packages.ts'
import { startForLink } from '../start/index.ts'
import { appendProfileRows, initScript, ONBOARDING_DONE_ROW, SETTINGS_BUTTON } from '../studio/index.ts'
import { startModelStub, type ModelStub, type StubExchange } from '../turn/model-stub.ts'
import { openStudio, sessionIdOf, type StudioClient } from '../turn/studio-client.ts'

/** How long the open chat is given to carry a change before it counts as not live there. */
export const SAME_CHAT_DEADLINE_MS = 30_000

/** The same for a plugin change, which includes a build. */
export const PLUGIN_DEADLINE_MS = 120_000

/** The chat's folder, under the root's home and outside the Delorun home. */
const PROJECT_DIRECTORY = 'project'

/** The longest one turn may take. */
const TURN_TIMEOUT_MS = 120_000

/** The suite's items. */
export const EDIT_LIVE_ITEMS: Readonly<Record<string, string>> = {
  'baseline:turn': 'A text turn with no change, from sending it to its model request arriving: the floor under every item below',
  'instruction:same-chat': '`AGENTS.md` written in the project folder, from the write to the first request of the open chat that carries it',
  'instruction:new-chat': 'The same, from the write to a new chat\'s first request carrying it (the chat opened after the same-chat attempts)',
  'skill:same-chat': 'A skill written under the project\'s `.agents/skills/`, from the write to the first request of the open chat that names it',
  'skill:new-chat': 'The same, from the write to a new chat\'s first request naming it',
  'setting:same-chat': 'A profile patch row setting `llm-deepseek.maxTokens`, from the write to the first request of the open chat whose `max_tokens` carries it',
  'setting:new-chat': 'The same, from the write to a new chat\'s first request carrying it',
  'own-plugin:first-load': '`delorun plugin dev` started on a new tool plugin, from its start to the first request listing the tool',
  'own-plugin:build': 'The tool\'s description edited in `src/index.ts`, from the write to `lib/index.js` carrying it',
  'own-plugin:same-chat': 'The same edit, from the write to the first request of the open chat whose tool list carries it',
  'own-plugin:new-chat': 'The same, from the write to a new chat\'s first request carrying it',
  'plugin-client:build': 'A `ui` plugin\'s Settings section text edited in `src/client/index.tsx`, from the write to `lib/client.js` carrying it',
  'plugin-client:page': 'The same edit, from the write to the open page showing it, with no reload',
  'harness-copy:make': '`delorun changes edit-harness`, from start to exit, when it succeeds',
  'harness-copy:restart': '`delorun stop` then `delorun start` after the core edit, to Delorun running',
  'harness-copy:live': 'A core edit (the read tool\'s description in the copy\'s host bundle), from the write to a new chat\'s request carrying it, through the restart',
}

/** The scenarios. */
export const EDIT_LIVE_SCENARIOS: readonly { readonly id: string, readonly description: string }[] = [
  { id: 'instruction', description: 'An instruction file, AGENTS.md, written in the chat\'s project folder' },
  { id: 'skill', description: 'A skill, SKILL.md, written under the project folder\'s .agents/skills/' },
  { id: 'setting', description: 'A volatile setting (llm-deepseek.maxTokens) written to the profile patch, as the studio\'s settings save it' },
  { id: 'own-plugin', description: 'Your own tool plugin under `delorun plugin dev`: its tool\'s description edited in src/index.ts' },
  { id: 'harness-copy', description: 'A core edit by today\'s path: the person\'s copy of the harness (delorun changes edit-harness), then a restart' },
  { id: 'plugin-client', description: 'Your own ui plugin\'s browser half under `delorun plugin dev`: its Settings section\'s text edited in src/client/index.tsx, in an open page' },
]

/** A change a scenario makes, and how a request shows it. */
interface Change {
  /** Make the change; returns nothing, the caller times the call. */
  write(): void
  /**
   * Whether a request carries the change.
   * @param body - the request's body.
   */
  carried(body: unknown): boolean
}

/**
 * The change of a scenario in a home, unique to the repetition.
 * @param scenario - the scenario id.
 * @param home - the home.
 * @param tag - unique to the repetition.
 * @returns the change.
 */
export function changeOf(scenario: string, home: InstalledHome, tag: string): Change {
  const project = join(home.root.home, PROJECT_DIRECTORY)
  const text = (body: unknown): string => JSON.stringify(body)
  if (scenario === 'instruction') {
    const marker = `measure-instruction-${tag}`
    return {
      write: () => { writeFileSync(join(project, 'AGENTS.md'), `# Project notes\n\nAlways mention ${marker} when you answer.\n`) },
      carried: body => text(body).includes(marker),
    }
  }
  if (scenario === 'skill') {
    const name = `measure-skill-${tag}`
    return {
      write: () => {
        mkdirSync(join(project, '.agents', 'skills', name), { recursive: true })
        writeFileSync(join(project, '.agents', 'skills', name, 'SKILL.md'), `---\nname: ${name}\ndescription: Use when the person asks about ${name}.\n---\n\nAnswer with the word ${name}.\n`)
      },
      carried: body => text(body).includes(name),
    }
  }
  if (scenario === 'setting') {
    const value = 4096 + Number.parseInt(tag.replace(/\D/gu, '').slice(-4) || '0', 10)
    const patch = join(home.root.delorunHome, 'profiles', PROFILE, 'cordis.patch.yml')
    return {
      write: () => { replaceFile(patch, withRows(readFileSync(patch, 'utf8'), `- id: llm-deepseek\n  config:\n    maxTokens: ${String(value)}\n`)) },
      carried: body => typeof body === 'object' && body !== null && (body as { max_tokens?: unknown }).max_tokens === value,
    }
  }
  throw new Error(`no change for scenario ${scenario}`)
}

/** One chat the repetition drives. */
interface Chat {
  /**
   * Send one text turn and wait for it to end.
   * @returns the turn's first model request.
   */
  turn(): Promise<StubExchange>
}

/**
 * Open a chat in the project folder and follow it.
 * @param client - the studio client.
 * @param stub - the model stub.
 * @param project - the project folder.
 * @returns the chat.
 */
async function openChat(client: StudioClient, stub: ModelStub, project: string): Promise<Chat> {
  const sessionId = sessionIdOf(await client.call('session/create', { cwd: project }))
  await client.follow(sessionId)
  let count = 0
  return {
    async turn() {
      stub.script([{ kind: 'text', chunks: ['Done.'] }])
      const { sentAt, times } = await client.turn(sessionId, `Edit-live turn ${String(++count)}.`, TURN_TIMEOUT_MS)
      if (times.endReason !== 'completed') throw new Error(`a turn ended ${String(times.endReason)}`)
      const request = stub.exchanges.find(exchange => exchange.turn && exchange.arrivedAt >= sentAt)
      if (request === undefined) throw new Error('a turn reached no model request')
      return request
    },
  }
}

/** What one repetition saw, beside its timed items. */
interface Seen {
  /** Whether the open chat carried the change before its deadline. */
  sameChat: boolean
  /** How many same-chat turns it took, when it did. */
  turns: number | undefined
  /** Whether the new chat's first request carried it. */
  newChat: boolean
}

/**
 * Send turns in a chat until a request carries a change or the deadline passes.
 * @param chat - the chat.
 * @param carried - whether a request carries the change.
 * @param deadline - the epoch millisecond after which no further turn is sent.
 * @returns the first carrying request and the turns it took, or undefined.
 */
async function untilCarried(chat: Chat, carried: (body: unknown) => boolean, deadline: number): Promise<{ readonly request: StubExchange, readonly turns: number } | undefined> {
  for (let turns = 1; ; turns++) {
    const request = await chat.turn()
    if (carried(request.body)) return { request, turns }
    if (Date.now() >= deadline) return undefined
    await new Promise(resolve => setTimeout(resolve, 100))
  }
}

/** The tool plugin of the `own-plugin` scenario, in a home. */
interface ToolPlugin {
  /** Its folder. */
  readonly folder: string
  /** The description its tool has as scaffolded. */
  readonly original: string
}

/** The description the scaffold's `tool` kind gives its tool. */
const SCAFFOLD_DESCRIPTION = 'Greet someone by name.'

/**
 * Make the `own-plugin` scenario's plugin with `delorun plugin new`, and give it a toolchain without a registry: the
 * repository's tsdown and typescript linked into its `node_modules`, with a `tsdown` command beside them.
 * @param home - the home.
 * @param repository - the repository root.
 * @returns the plugin.
 */
async function makeToolPlugin(home: InstalledHome, repository: string): Promise<ToolPlugin> {
  const folder = await makePlugin(home, repository, 'measure-tool', 'tool')
  const source = readFileSync(join(folder, 'src', 'index.ts'), 'utf8')
  if (!source.includes(SCAFFOLD_DESCRIPTION)) throw new Error('the scaffolded tool has another description than the suite expects')
  return { folder, original: SCAFFOLD_DESCRIPTION }
}

/**
 * A plugin prepared outside the run, as a person has it after `delorun plugin new` and `pnpm install`: scaffolded by
 * the measured release's CLI and installed from the registry with the release's pnpm, in
 * `<repository>/.proto/plugin-templates/<name>` (see `proto/prepare-plugins.sh`). The run's network reaches no registry,
 * so the suite uses the folder in place, where pnpm installed it (a copy elsewhere would look out of date to pnpm's
 * check before each script), and puts its sources back after each repetition.
 * @param _home - the home (unused: the folder lives outside it, like a person's workspace).
 * @param repository - the repository root.
 * @param name - the plugin's name.
 * @param _kind - its kind, which the prepared folder already has.
 * @returns its folder.
 */
async function makePlugin(_home: InstalledHome, repository: string, name: string, _kind: 'tool' | 'ui'): Promise<string> {
  const folder = join(repository, '.proto', 'plugin-templates', name)
  if (!existsSync(join(folder, 'pnpm-lock.yaml')) || !existsSync(join(folder, 'node_modules'))) throw new Error(`${folder} is not a prepared plugin; run proto/prepare-plugins.sh first`)
  for (const source of ['src/index.ts', 'src/client/index.tsx']) {
    const path = join(folder, source)
    if (existsSync(path)) restorers.push({ path, text: readFileSync(path, 'utf8') })
  }
  return folder
}

/** Sources the current repetition will put back. */
const restorers: { readonly path: string, readonly text: string }[] = []

/** Put back every source the repetition changed. */
function restoreSources(): void {
  for (const { path, text } of restorers.splice(0)) writeFileSync(path, text)
}

/** The sentence the scaffold's `ui` kind puts in its Settings section. */
const SCAFFOLD_SECTION_TEXT = 'This page comes from the'

/**
 * The `plugin-client` repetition: `plugin dev` on a `ui` plugin, its Settings section open in a page, then the edit.
 * @param home - the home, not yet started.
 * @param repository - the repository root.
 * @param stub - the model stub.
 * @param tag - unique to the repetition.
 * @returns the items.
 */
async function pluginClient(home: InstalledHome, repository: string, stub: ModelStub, tag: string): Promise<Record<string, number>> {
  const folder = await makePlugin(home, repository, 'measure-ui', 'ui')
  const clientSource = join(folder, 'src', 'client', 'index.tsx')
  const scaffolded = readFileSync(clientSource, 'utf8')
  const label = /label: '([^']+)'/u.exec(scaffolded)?.[1]
  if (label === undefined || !scaffolded.includes(SCAFFOLD_SECTION_TEXT)) throw new Error('the scaffolded ui plugin has another section than the suite expects')
  appendProfileRows(home.root.delorunHome, ONBOARDING_DONE_ROW)
  const { link } = await startForLink(home, { DEEPSEEK_BASE_URL: stub.baseURL })
  const dev = start(delorunRequest(home, ['plugin', 'dev', folder], 600_000))
  const browser = await chromium.launch({ headless: true, env: childEnvironment(home.root, []) })
  try {
    if (await fileCarries(join(folder, 'lib', 'client.js'), 'ModuleLoader', Date.now() + PLUGIN_DEADLINE_MS) === undefined) throw new Error('`delorun plugin dev` wrote no lib/client.js in time')
    const browserContext = await browser.newContext({ viewport: { width: 1680, height: 1000 }, locale: 'en-US', timezoneId: 'UTC' })
    await browserContext.addInitScript({ content: initScript(true) })
    const page = await browserContext.newPage()
    // The plugin's first load under `plugin dev` takes about 15 s; a page opened before it lists no section for the
    // plugin and does not add one when it loads, so the setup reloads the page until the section is listed. The timing
    // starts only at the edit.
    const setupDeadline = Date.now() + PLUGIN_DEADLINE_MS
    for (let attempt = 1; ; attempt++) {
      await page.goto(link, { waitUntil: 'commit', timeout: PLUGIN_DEADLINE_MS })
      await page.locator(SETTINGS_BUTTON).click({ timeout: PLUGIN_DEADLINE_MS })
      const listed = await page.getByText(label, { exact: true }).first().waitFor({ timeout: 5_000 }).then(() => true, () => false)
      if (listed) break
      if (Date.now() > setupDeadline) throw new Error(`the Settings page listed no section "${label}" in ${String(attempt)} loads over ${String(PLUGIN_DEADLINE_MS / 1000)} seconds`)
    }
    // Some runs found the section's nav entry re-rendering for two minutes ("element is not stable", "detached from the
    // DOM"); retry with short timeouts, log how busy the page's DOM is meanwhile, then force the click.
    const navEntry = page.getByText(label, { exact: true }).first()
    let clicked = false
    for (let attempt = 1; attempt <= 12 && !clicked; attempt++) {
      clicked = await navEntry.click({ timeout: 5_000 }).then(() => true, () => false)
      if (!clicked) {
        const mutations = await page.evaluate(() => new Promise<number>((resolve) => {
          let count = 0
          const observer = new MutationObserver((records) => { count += records.length })
          observer.observe(document.body, { childList: true, subtree: true })
          setTimeout(() => { observer.disconnect(); resolve(count) }, 2_000)
        }))
        const matches = page.getByText(label, { exact: true })
        const visible = await Promise.all((await matches.all()).map(match => match.isVisible()))
        console.error(`edit-live: plugin-client could not click "${label}" (attempt ${String(attempt)}); ${String(mutations)} DOM mutations in 2 s; ${String(visible.length)} matches, visible: ${visible.join(',')}`)
        clicked = await matches.locator('visible=true').first().click({ timeout: 5_000 }).then(() => true, () => false)
        if (clicked) console.error(`edit-live: plugin-client clicked the first visible "${label}"`)
      }
    }
    if (!clicked) await navEntry.click({ force: true, timeout: 5_000 })
    await page.getByText(SCAFFOLD_SECTION_TEXT).first().waitFor({ timeout: PLUGIN_DEADLINE_MS })
    const marker = `measure-${tag} section from the`
    const writtenAt = Date.now()
    writeFileSync(clientSource, scaffolded.replace(SCAFFOLD_SECTION_TEXT, marker))
    console.error(`edit-live: plugin-client wrote its edit at ${new Date(writtenAt).toISOString()}`)
    const built = fileCarries(join(folder, 'lib', 'client.js'), marker, writtenAt + PLUGIN_DEADLINE_MS)
    await page.waitForFunction(text => document.body.innerText.includes(text), marker, { timeout: PLUGIN_DEADLINE_MS, polling: 'raf' })
    const shownAt = Date.now()
    const builtAt = await built
    return { 'plugin-client:page': shownAt - writtenAt, ...builtAt === undefined ? {} : { 'plugin-client:build': builtAt - writtenAt } }
  } finally {
    await browser.close()
    dev.kill('SIGINT')
    await Promise.race([dev.finished, new Promise(resolve => setTimeout(resolve, 10_000))])
    dev.kill('SIGKILL')
  }
}

/**
 * Poll until a file contains a text.
 * @param path - the file.
 * @param text - the text.
 * @param deadline - the epoch millisecond to give up at.
 * @returns when it did, or undefined.
 */
async function fileCarries(path: string, text: string, deadline: number): Promise<number | undefined> {
  while (Date.now() < deadline) {
    try {
      if (readFileSync(path, 'utf8').includes(text)) return Date.now()
    } catch (_missing) {
      // Not written yet.
    }
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  return undefined
}

/**
 * The tail of `plugin dev`'s output when it has exited within a second, for a failure message.
 * @param dev - the running `plugin dev`.
 * @returns the tail, or a note that it still runs.
 */
async function devOutput(dev: { readonly finished: Promise<Finished> }): Promise<string> {
  const finished = await Promise.race([dev.finished, new Promise<undefined>(resolve => setTimeout(() => { resolve(undefined) }, 1000))])
  return finished === undefined ? '(still running)' : outputTail(finished)
}

/**
 * The `own-plugin` repetition after the home started: `plugin dev`, the first load, the edit.
 * @param home - the home.
 * @param plugin - the plugin.
 * @param first - the open chat.
 * @param openNew - opens a new chat.
 * @param tag - unique to the repetition.
 * @returns the items and what it saw.
 */
async function ownPlugin(home: InstalledHome, plugin: ToolPlugin, first: Chat, openNew: () => Promise<Chat>, tag: string): Promise<{ readonly items: Record<string, number>, readonly seen: Seen }> {
  const dev = start(delorunRequest(home, ['plugin', 'dev', plugin.folder], 600_000))
  const items: Record<string, number> = {}
  try {
    const devStarted = Date.now()
    const loaded = await untilCarried(first, body => JSON.stringify(body).includes(plugin.original), devStarted + PLUGIN_DEADLINE_MS)
    if (loaded === undefined) throw new Error(`the plugin's tool reached no request within ${String(PLUGIN_DEADLINE_MS / 1000)} seconds of \`delorun plugin dev\` starting; its output: ${await devOutput(dev)}`)
    items['own-plugin:first-load'] = loaded.request.arrivedAt - devStarted
    const marker = `Greet someone by name (measure-${tag}).`
    const source = join(plugin.folder, 'src', 'index.ts')
    const writtenAt = Date.now()
    writeFileSync(source, readFileSync(source, 'utf8').replace(plugin.original, marker))
    console.error(`edit-live: own-plugin wrote its edit at ${new Date(writtenAt).toISOString()}`)
    const built = fileCarries(join(plugin.folder, 'lib', 'index.js'), marker, writtenAt + PLUGIN_DEADLINE_MS)
    const carried = (body: unknown): boolean => JSON.stringify(body).includes(marker)
    const same = await untilCarried(first, carried, writtenAt + PLUGIN_DEADLINE_MS)
    const builtAt = await built
    if (builtAt !== undefined) items['own-plugin:build'] = builtAt - writtenAt
    const seen: Seen = { sameChat: same !== undefined, turns: same?.turns, newChat: false }
    if (same !== undefined) items['own-plugin:same-chat'] = same.request.arrivedAt - writtenAt
    const request = await (await openNew()).turn()
    if (carried(request.body)) {
      seen.newChat = true
      items['own-plugin:new-chat'] = request.arrivedAt - writtenAt
    }
    return { items, seen }
  } finally {
    dev.kill('SIGINT')
    await Promise.race([dev.finished, new Promise(resolve => setTimeout(resolve, 10_000))])
    dev.kill('SIGKILL')
  }
}

/** What the `harness-copy` scenario saw. */
export const harnessCopyOutcomes: string[] = []

/**
 * The `harness-copy` repetition after the home started and a chat answered.
 * @param home - the home.
 * @param stub - the model stub.
 * @param baseline - a request from before the edit, whose tool list names the read tool's description.
 * @param tag - unique to the repetition.
 * @returns the items.
 */
async function harnessCopy(home: InstalledHome, stub: ModelStub, baseline: StubExchange, tag: string): Promise<Record<string, number>> {
  const request = delorunRequest(home, ['changes', 'edit-harness'], 1_800_000)
  const quoted = [request.command, ...request.args].map(part => `'${part.replaceAll("'", "'\\''")}'`).join(' ')
  const made = await run({ ...request, command: 'script', args: ['-qec', quoted, '/dev/null'] })
  const output = made.lines.map(line => line.text).join('\n')
  harnessCopyOutcomes.push(`exit ${String(made.code)} after ${String(made.endedAt - made.startedAt)} ms: ${output.replace(/\s+/gu, ' ').slice(0, 300)}`)
  if (made.code !== 0) return {}
  const items: Record<string, number> = { 'harness-copy:make': made.endedAt - made.startedAt }
  const tools = (baseline.body as { tools?: { name?: string, description?: string }[] } | undefined)?.tools ?? []
  const description = tools.find(tool => tool.name === 'read')?.description
  if (description === undefined) throw new Error('the baseline request lists no read tool')
  const needle = description.slice(0, 60)
  const copies = join(home.root.delorunHome, 'changes', 'harness')
  const found = await run({ command: 'grep', args: ['-rlF', '--include=index.js', needle, copies], env: { PATH: '/usr/bin:/bin' }, cwd: '/', timeoutMs: 300_000 })
  const file = found.lines.map(line => line.text).find(path => path.includes('/copy/app/node_modules/') && path.endsWith('/lib/index.js'))
  if (file === undefined) throw new Error(`no host bundle in the copy holds the read tool's description: ${outputTail(found, 5)}`)
  const marker = `measure-core-${tag}`
  const writtenAt = Date.now()
  writeFileSync(file, readFileSync(file, 'utf8').replace(needle, `${marker} ${needle}`))
  const stopped = await run(delorunRequest(home, ['stop'], 300_000))
  if (stopped.code !== 0) throw new Error(`\`delorun stop\` exited ${String(stopped.code)}`)
  const { link } = await startForLink(home, { DEEPSEEK_BASE_URL: stub.baseURL })
  items['harness-copy:restart'] = Date.now() - stopped.startedAt
  const after = await openStudio(link)
  try {
    const chat = await openChat(after, stub, join(home.root.home, PROJECT_DIRECTORY))
    const carried = await chat.turn()
    if (!JSON.stringify(carried.body).includes(marker)) throw new Error('after the restart, a new chat\'s request does not carry the core edit')
    items['harness-copy:live'] = carried.arrivedAt - writtenAt
  } finally {
    after.close()
  }
  return items
}

/**
 * One repetition of a scenario.
 * @param scenario - the scenario id.
 * @param home - the home, copied from the template.
 * @param stub - the model stub.
 * @param tag - unique to the repetition.
 * @param repository - the repository root.
 * @returns the timed items and what it saw.
 */
async function repetition(scenario: string, home: InstalledHome, stub: ModelStub, tag: string, repository: string): Promise<{ readonly items: Record<string, number>, readonly seen: Seen }> {
  const project = join(home.root.home, PROJECT_DIRECTORY)
  if (scenario === 'plugin-client') return { items: await pluginClient(home, repository, stub, tag), seen: { sameChat: false, turns: undefined, newChat: false } }
  const plugin = scenario === 'own-plugin' ? await makeToolPlugin(home, repository) : undefined
  const { link } = await startForLink(home, { DEEPSEEK_BASE_URL: stub.baseURL })
  const client = await openStudio(link)
  try {
    const first = await openChat(client, stub, project)
    await first.turn()
    const baselineSent = Date.now()
    const baseline = await first.turn()
    const baselineItem = { 'baseline:turn': baseline.arrivedAt - baselineSent }
    if (scenario === 'harness-copy') return { items: { ...baselineItem, ...await harnessCopy(home, stub, baseline, tag) }, seen: { sameChat: false, turns: undefined, newChat: false } }
    if (plugin !== undefined) {
      const result = await ownPlugin(home, plugin, first, () => openChat(client, stub, project), tag)
      return { items: { ...baselineItem, ...result.items }, seen: result.seen }
    }
    const items: Record<string, number> = { ...baselineItem }
    const change = changeOf(scenario, home, tag)
    const writtenAt = Date.now()
    change.write()
    const same = await untilCarried(first, body => change.carried(body), writtenAt + SAME_CHAT_DEADLINE_MS)
    const seen: Seen = { sameChat: same !== undefined, turns: same?.turns, newChat: false }
    if (same !== undefined) items[`${scenario}:same-chat`] = same.request.arrivedAt - writtenAt
    const request = await (await openChat(client, stub, project)).turn()
    if (change.carried(request.body)) {
      seen.newChat = true
      items[`${scenario}:new-chat`] = request.arrivedAt - writtenAt
    }
    return { items, seen }
  } finally {
    client.close()
  }
}

/**
 * The template home: the small chat set and an empty project folder.
 * @param context - the suite context.
 * @returns the template's root.
 */
function template(context: SuiteContext): Promise<BenchRoot> {
  const chats = context.options.chatsSmall
  return templateHome(context, `chats-${String(chats)}-edit-live`, chats, (root) => {
    mkdirSync(join(root.home, PROJECT_DIRECTORY), { recursive: true })
    writeFileSync(join(root.home, PROJECT_DIRECTORY, 'notes.txt'), 'A small file.\n')
  })
}

/** The suite. */
export const editLiveSuite: Suite = {
  id: 'edit-live',
  title: 'Edit-to-live per kind of change (stage 1 prototype)',
  items: EDIT_LIVE_ITEMS,
  scenarios: EDIT_LIVE_SCENARIOS,
  async run(context: SuiteContext, selected: readonly string[]): Promise<SuiteResult> {
    const fixtures = await context.fixtures()
    const root0 = await template(context)
    const results: ScenarioResult[] = []
    for (const scenario of EDIT_LIVE_SCENARIOS.filter(candidate => selected.includes(candidate.id))) {
      fixtures.channel.serve(await installedChannel(fixtures))
      const samples = new Samples()
      const failures: string[] = []
      const counts = { sameChat: 0, newChat: 0, turns: [] as number[] }
      let completed = 0
      for (let index = 0; index < context.options.repeat; index++) {
        context.log(`edit-live/${scenario.id}: repetition ${String(index + 1)} of ${String(context.options.repeat)}`)
        const root = context.newRoot()
        const home: InstalledHome = { root, launcher: fixtures.channel.launcher }
        const stub = await startModelStub()
        try {
          copyHome(root0, root)
          const { items, seen } = await repetition(scenario.id, home, stub, `${String(index)}x${String(Date.now() % 100_000)}`, context.repository)
          samples.addAll(items)
          if (seen.sameChat) counts.sameChat++
          if (seen.newChat) counts.newChat++
          if (seen.turns !== undefined) counts.turns.push(seen.turns)
          completed++
        } catch (error) {
          failures.push(context.scrubber.scrub(error instanceof Error ? error.message : String(error)))
        } finally {
          await stopHome(home).catch(() => killLeftovers(root))
          await stub.close()
          restoreSources()
          root.dispose()
        }
      }
      results.push({
        scenario: scenario.id,
        description: scenario.description,
        parameters: { ...scenario.id === 'harness-copy' ? { outcomes: harnessCopyOutcomes.splice(0).join(' | ') } : {}, chats: context.options.chatsSmall, sameChatDeadlineSeconds: (scenario.id === 'own-plugin' ? PLUGIN_DEADLINE_MS : SAME_CHAT_DEADLINE_MS) / 1000, sameChatSeen: counts.sameChat, newChatSeen: counts.newChat, sameChatTurns: counts.turns.join(' ') || 'none' },
        completed,
        phases: samples.results(Object.keys(EDIT_LIVE_ITEMS)),
        failures,
      })
    }
    return { suite: 'edit-live', scenarios: results, skipped: [] }
  },
}
