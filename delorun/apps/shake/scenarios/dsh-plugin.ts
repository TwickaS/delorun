/**
 * A stock DeepSeek Harness plugin installs and runs: `deep-view` 0.1.2, unmodified, served by the stand-in npm
 * registry, is added with `delorun plugin add deep-view --registry=<stand-in>` while Delorun runs. Its row activates and
 * the Host offers its `show_view` tool, which the model calls and which returns the tool's own text. The studio page
 * loads the plugin's client half with no page error, and after a restart the tool still runs.
 *
 * At the end one installed file of the plugin is changed in place. `delorun verify` then reports the plugin's install
 * record as a mismatch and names the file on its bill line and in its warning, the trust record it writes counts that
 * one file and names it, and the studio's trust check, which its plugin installs section and overview show, reports the
 * plugin as changed and names the file (fault 12 of the stage 2 fault round). Before the change both report a match, so
 * neither assertion holds by default.
 *
 * The scenario declares that the install asks the person nothing (`prompts: 0`); counting the prompts a run meets is
 * #309's. Today the package runs no install script, so no build is refused and asked about, and the install check's
 * findings are printed as warnings, not questions.
 *
 * @module @delorun/shake/scenarios/dsh-plugin
 */
import assert from 'node:assert/strict'
import { chmodSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { ConsoleMessage, Page } from 'playwright'
import { PROFILE, type InstalledHome } from '../src/fixtures/home.ts'
import type { Finished } from '../src/harness/processes.ts'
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

/** The trust check the studio's plugin installs section and overview read. */
const TRUST_CHECK_PATH = '/api/delorunTrust.check'

/**
 * A field of a JSON value.
 * @param value - the value.
 * @param key - the field.
 * @returns the field, or undefined when the value is not an object.
 */
function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined
}

/**
 * A command's output as one text.
 * @param finished - the finished command.
 * @returns its lines.
 */
function outputOf(finished: Finished): string {
  return finished.lines.map(({ text: line }) => line).join('\n')
}

/**
 * The profile's directory in the scenario's home.
 * @param home - the installed home.
 * @returns the directory.
 */
const profileDir = (home: InstalledHome): string => join(home.root.delorunHome, 'profiles', PROFILE)

/**
 * One file of the plugin's own package, as its install record names it.
 * @param home - the installed home.
 * @returns the file's path under the profile, as the check reports it, and its path on disk.
 */
function recordedFile(home: InstalledHome): { readonly reported: string, readonly path: string } {
  const recordFile = join(profileDir(home), 'delorun-plugin-installs', 'records', `${PLUGIN.name}.json`)
  const packages: unknown = field(JSON.parse(readFileSync(recordFile, 'utf8')), 'packages')
  assert.ok(Array.isArray(packages) && packages.length > 0, `the install record ${recordFile} names no package`)
  // The record lists the plugin first, then its closure.
  const own: unknown = packages[0]
  const dir = field(own, 'dir')
  const files = field(own, 'files')
  assert.ok(typeof dir === 'string' && typeof files === 'object' && files !== null, `the install record ${recordFile} names no files of ${PLUGIN.name}`)
  const file = Object.keys(files).filter(name => name !== 'package.json').sort()[0]
  assert.ok(file !== undefined, `the install record names no file of ${PLUGIN.name} besides its manifest`)
  return { reported: `${dir}/${file}`, path: join(profileDir(home), ...dir.split('/'), ...file.split('/')) }
}

/**
 * Change one file in place. The installed files are hard links into the run's package store, so the file is
 * replaced, not written through.
 * @param path - the file.
 */
function changeInPlace(path: string): void {
  const folder = dirname(path)
  const modes = { folder: statSync(folder).mode & 0o7777, file: statSync(path).mode & 0o7777 }
  chmodSync(folder, modes.folder | 0o200)
  try {
    writeFileSync(`${path}.shake`, `${readFileSync(path, 'utf8')}\n// changed by shake\n`, { mode: modes.file })
    renameSync(`${path}.shake`, path)
  } finally {
    chmodSync(folder, modes.folder)
  }
}

/**
 * The plugin's install record state in \`delorun verify\`'s bill of materials.
 * @param verified - the verify run.
 * @returns \`match\`, \`mismatch\`, \`unrecorded\` or \`unknown\`.
 */
function verifiedMatch(verified: Finished): string {
  const said = outputOf(verified)
  const line = said.split('\n').find(each => each.startsWith(`    ${PLUGIN.name} `))
  const match = line === undefined ? null : /, install record (\w+)/u.exec(line)
  assert.ok(match !== null, `delorun verify printed no line for ${PLUGIN.name}:\n${said}`)
  return match[1]!
}

/**
 * The plugin's entry in the profile's trust record, which \`delorun verify\` writes.
 * @param home - the installed home.
 * @returns its state, how many files changed and which.
 */
function trustRecord(home: InstalledHome): { readonly state: unknown, readonly changedCount: unknown, readonly changedFiles: unknown } {
  const file = join(profileDir(home), 'delorun-plugin-installs', 'trust.json')
  const plugins: unknown = field(JSON.parse(readFileSync(file, 'utf8')), 'plugins')
  const entry: unknown = Array.isArray(plugins) ? plugins.find(each => field(each, 'name') === PLUGIN.name) : undefined
  assert.ok(entry !== undefined, `the trust record ${file} has no entry for ${PLUGIN.name}`)
  return { state: field(entry, 'state'), changedCount: field(entry, 'changedCount'), changedFiles: field(entry, 'changedFiles') }
}

/**
 * The plugin's install record state as the studio's trust check reports it.
 * @param studio - the studio.
 * @returns the bill entry's \`match\`, \`changedCount\` and \`changedFiles\`, which the studio's plugin item shows.
 */
async function studioMatch(studio: ShakeStudio): Promise<{ readonly match: unknown, readonly changedCount: unknown, readonly changedFiles: unknown }> {
  const answer = await studio.post(TRUST_CHECK_PATH, {})
  assert.equal(answer.status, 200, `${TRUST_CHECK_PATH} answered HTTP ${String(answer.status)}: ${JSON.stringify(answer.body).slice(0, 500)}`)
  const entries: unknown = field(field(field(answer.body, 'bill'), 'plugins'), 'entries')
  const entry: unknown = Array.isArray(entries) ? entries.find(each => field(each, 'name') === PLUGIN.name) : undefined
  assert.ok(entry !== undefined, `${TRUST_CHECK_PATH}'s bill lists no ${PLUGIN.name}: ${JSON.stringify(answer.body).slice(0, 500)}`)
  return { match: field(entry, 'match'), changedCount: field(entry, 'changedCount'), changedFiles: field(entry, 'changedFiles') }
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
  async run({ home, delorun, studio, restart, page, model, step }) {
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
      step('delorun verify and the studio\'s trust check find the plugin as installed')
      assert.equal(verifiedMatch(await delorun(['verify', '--offline'])), 'match')
      assert.equal(trustRecord(home).state, 'unchanged')
      assert.deepEqual(await studioMatch(studio), { match: 'match', changedCount: 0, changedFiles: [] })
      step('one installed file of the plugin changes: delorun verify names the plugin changed and the file')
      const changed = recordedFile(home)
      changeInPlace(changed.path)
      const verified = await delorun(['verify', '--offline'])
      assert.equal(verifiedMatch(verified), 'mismatch', `delorun verify did not report ${PLUGIN.name} changed:\n${outputOf(verified)}`)
      assert.ok(outputOf(verified).includes(`1 file of the plugin ${PLUGIN.name} in the profile ${PROFILE} changed since it was installed, such as ${changed.reported}`), `delorun verify did not name ${changed.reported}:\n${outputOf(verified)}`)
      assert.ok(outputOf(verified).includes(`install record mismatch; 1 file changed since the install: ${changed.reported}`), `delorun verify's bill did not name ${changed.reported}:\n${outputOf(verified)}`)
      assert.deepEqual(trustRecord(home), { state: 'changed', changedCount: 1, changedFiles: [changed.reported] })
      step('the studio\'s trust check reports the plugin changed and names the file')
      assert.deepEqual(await studioMatch(studio), { match: 'mismatch', changedCount: 1, changedFiles: [changed.reported] })
    } finally {
      await registry.close()
    }
  },
})
