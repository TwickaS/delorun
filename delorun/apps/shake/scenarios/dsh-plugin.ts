/**
 * A stock DeepSeek Harness plugin installs and runs: `deep-view` 0.1.2, unmodified, served by the stand-in npm
 * registry, is added with `delorun plugin add deep-view --registry=<stand-in>` while Delorun runs. Its row activates and
 * the Host offers its `show_view` tool, which the model calls and which returns the tool's own text. The studio page
 * loads the plugin's client half with no page error, and after a restart the tool still runs.
 *
 * The scenario declares that the install asks the person nothing (`prompts: 0`); counting the prompts a run meets is
 * #309's. Today the package runs no install script, so no build is refused and asked about, and the install check's
 * findings are printed as warnings, not questions.
 *
 * @module @delorun/shake/scenarios/dsh-plugin
 */
import assert from 'node:assert/strict'
import type { ConsoleMessage, Page } from 'playwright'
import { PROFILE } from '../src/fixtures/home.ts'
import { REGISTRY_PACKAGES } from '../src/fixtures/registry-packages.ts'
import { scenario, text, toolCall } from '../src/scenario.ts'
import type { ModelStub } from '../src/standins/model.ts'
import type { PluginRow, ShakeStudio } from '../src/studio.ts'
import { startRegistry, tarballPath, type StandInRegistry } from '../src/standins/registry.ts'

/** The plugin. */
const PLUGIN = REGISTRY_PACKAGES.find(({ name }) => name === 'deep-view')!

/** The plugin's tool. */
const TOOL = 'show_view'

/** What the tool returns for a view that waits for no answer, in the plugin's own words. */
const SHOWN = 'The view is on screen.'

/** The view the model draws: one metric, which waits for no answer. */
const VIEW = { title: 'Shake', view: { type: 'metric', label: 'Plugins installed', value: 1 }, await_reply: false }

/** How long the reloaded page has to boot: to load every client half, audit them and mount the studio. */
const BOOT_TIMEOUT_MS = 60_000

/** The boot page the studio shows until it mounts; it leaves when the application takes the mount point. */
const BOOT_PAGE = '[data-dsh-boot]'

/**
 * The one request beyond the vendored closure the install makes: pnpm's update notifier asks the registry for its own
 * latest version at each run (`checkForUpdates`), and since the stand-in has no `pnpm`, it asks again at the next step.
 * The answer changes nothing the install does.
 */
const PNPM_UPDATE_CHECK = 'GET /pnpm'

/** How long the Host's profile watcher has, after the install, to start the plugin's row. */
const ACTIVATION_TIMEOUT_MS = 60_000

/** How often the scenario asks for the row's phase meanwhile. */
const ACTIVATION_POLL_MS = 500

/** The deadline of the install. */
const INSTALL_TIMEOUT_MS = 300_000

/**
 * The requests the stand-in answered with anything but 200, other than pnpm's check for a newer version of itself.
 * @param registry - the stand-in.
 * @returns each as its method and path.
 */
function unexpectedMisses(registry: StandInRegistry): readonly string[] {
  return registry.misses().map(({ method, path }) => `${method} ${path}`).filter(request => request !== PNPM_UPDATE_CHECK)
}

/**
 * Wait for the plugin's row to be active in the Host, as the studio's plugin manager lists it.
 * @param studio - the studio.
 * @param after - what the row starts after, for the message: the install or the restart.
 * @returns the row.
 * @throws AssertionError when the row failed, or is not active by the deadline; Error when the studio never listed its rows.
 */
async function activeRow(studio: ShakeStudio, after: string): Promise<PluginRow> {
  const deadline = Date.now() + ACTIVATION_TIMEOUT_MS
  let row: PluginRow | undefined
  let unanswered: unknown
  for (;;) {
    try {
      row = (await studio.rows()).find(({ moduleName }) => moduleName === PLUGIN.name)
      unanswered = undefined
    } catch (error) {
      // A Host that has just started may not answer yet; the deadline decides.
      unanswered = error
    }
    if (row?.fiberPhase === 'active') return row
    assert.notEqual(row?.fiberPhase, 'failed', `the plugin's row failed to start: ${String(row?.diagnostic)}`)
    if (Date.now() >= deadline) break
    await new Promise(resolve => setTimeout(resolve, ACTIVATION_POLL_MS))
  }
  if (unanswered !== undefined) throw new Error(`the studio did not list its plugin rows ${String(ACTIVATION_TIMEOUT_MS / 1000)} seconds after ${after}`, { cause: unanswered })
  assert.fail(`the plugin's row is not active ${String(ACTIVATION_TIMEOUT_MS / 1000)} seconds after ${after}: ${row === undefined ? 'the Host holds no row for it' : JSON.stringify(row)}`)
}

/**
 * Check that a scripted call of the tool was offered, ran and returned the tool's text.
 * @param model - the stand-in model.
 * @param id - the call's id.
 * @throws AssertionError when the Host did not offer the tool, or the call's result is missing, failed or not the tool's.
 */
function assertToolRan(model: ModelStub, id: string): void {
  const exchanges = model.exchanges
  const calling = exchanges.findIndex(({ reply }) => reply?.kind === 'tool' && reply.id === id)
  assert.ok(calling >= 0, `the model was never asked for the turn that calls ${TOOL} (${id})`)
  const offered = exchanges[calling]!.details.tools
  assert.ok(offered.includes(TOOL), `the Host did not offer ${TOOL}: its row is not active. It offered ${JSON.stringify(offered)}`)
  const back = exchanges.slice(calling + 1).find(({ toolResults }) => toolResults.some(result => result.id === id))
  assert.ok(back !== undefined, `no request carried the result of ${TOOL} (${id}) back to the model`)
  assert.equal(back.toolResults.find(result => result.id === id)!.isError, false, `the Host reported ${TOOL} (${id}) as failed`)
  assert.equal(back.details.results.find(result => result.id === id)?.text, SHOWN, `${TOOL} (${id}) did not return the plugin's own text`)
}

/**
 * Reload the page and check that it loads the plugin's client half, as the studio's combined plugin scripts carry it,
 * and that the half starts: the web boot audits every client entry once the loader settles and before the studio
 * mounts, and names an entry that did not activate in a console warning (an optional entry) or error (a required one),
 * not as a page error. So the page is watched until its boot page leaves, and fails on a page error, on that audit
 * naming any entry, or on a console error or warning whose first line names the plugin.
 * @param page - the studio page.
 * @throws AssertionError when the client half is not served, the page does not boot, or something on it failed.
 */
async function assertClientStarts(page: Page): Promise<void> {
  const problems: string[] = []
  const onError = (error: Error): void => { problems.push(`page error: ${error.message}`) }
  const onConsole = (message: ConsoleMessage): void => {
    // Only a message's first line says what it is about: a stack trace below it names the combined plugin script,
    // whose URL lists every plugin, and the audit lists the entries it names on the lines after it.
    const [line = ''] = message.text().split('\n')
    if ((message.type() === 'warning' || message.type() === 'error') && (/did not activate/u.test(line) || line.includes(PLUGIN.name))) problems.push(`console ${message.type()}: ${message.text()}`)
  }
  page.on('pageerror', onError)
  page.on('console', onConsole)
  try {
    const carries = (url: string): boolean => {
      const { pathname, search } = new URL(url)
      return pathname.startsWith('/plugins/') && /(^|[/?,])deep-view\/client\.js([,&]|$)/u.test(decodeURIComponent(pathname + search))
    }
    const loaded = page.waitForResponse(response => carries(response.url()), { timeout: BOOT_TIMEOUT_MS })
    await page.reload()
    const response = await loaded
    assert.ok(response.ok(), `the studio answered ${response.url()} with ${String(response.status())}`)
    await page.locator(BOOT_PAGE).waitFor({ state: 'detached', timeout: BOOT_TIMEOUT_MS })
  } finally {
    page.off('pageerror', onError)
    page.off('console', onConsole)
  }
  assert.deepEqual(problems, [], 'the studio page reported a problem while it started the plugin\'s client half')
}

export default scenario({
  id: 'dsh-plugin',
  title: 'A stock DeepSeek Harness plugin installs from a registry, runs in a chat and survives a restart',
  sets: ['pr', 'nightly'],
  prompts: 0,
  model: [
    toolCall('show-before-restart', TOOL, VIEW), text('The view is drawn.'),
    toolCall('show-after-restart', TOOL, VIEW), text('The view is drawn again.'),
  ],
  async run({ delorun, studio, restart, page, model, step }) {
    step('the stand-in registry starts')
    const registry = await startRegistry([PLUGIN])
    try {
      step('delorun plugin add installs the plugin from the stand-in registry')
      const added = await delorun(['plugin', '--profile', PROFILE, 'add', PLUGIN.name, `--registry=${registry.url}`], INSTALL_TIMEOUT_MS)
      const output = added.lines.map(({ text: line }) => line).join('\n')
      assert.equal(added.code, 0, `delorun plugin add exited ${String(added.code)}:\n${output}`)
      assert.ok(registry.requests.some(({ method, path, status }) => method === 'GET' && path === tarballPath(PLUGIN) && status === 200), `pnpm never fetched the tarball from the stand-in:\n${output}`)
      assert.deepEqual(unexpectedMisses(registry), [], 'pnpm asked the stand-in for something beyond the vendored closure')
      step('the plugin\'s row activates')
      assert.equal((await activeRow(studio, 'the install')).enabled, true)
      step('the model calls the plugin\'s tool in a chat')
      await studio.chat('Show the shake view.')
      assertToolRan(model, 'show-before-restart')
      step('the studio page loads and starts the plugin\'s client half with no error')
      await assertClientStarts(await page())
      const before = registry.requests.length
      step('restart')
      await restart()
      step('the plugin\'s row is active after the restart')
      assert.equal((await activeRow(studio, 'the restart')).enabled, true)
      step('the tool still runs after the restart')
      await studio.chat('Show the shake view again.')
      assertToolRan(model, 'show-after-restart')
      assert.deepEqual(registry.requests.slice(before), [], 'the restart or the chat after it asked the stand-in for something')
    } finally {
      await registry.close()
    }
  },
})
