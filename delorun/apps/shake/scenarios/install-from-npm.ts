/**
 * Install from npm: the launcher package installs a release as a person does. `npm exec --offline --package=<the
 * launcher's package>` runs `delorun --version` into a new Delorun home, and its checklist says the release was found
 * on the channel, its signature and the release log were checked, and the download matches its signed hash, before it
 * installs and starts it. `npm install --global` from the same file then puts a `delorun` command on the person's
 * `PATH`, and that command is the package's and runs the release just installed, with nothing downloaded again. It
 * folds the install half of the journey's step 1 in.
 *
 * @module @delorun/shake/scenarios/install-from-npm
 */
import assert from 'node:assert/strict'
import { readFileSync, realpathSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { closureFileNames } from '@delorun/release/closure/tree'
import { RUN_ROOT_VERSION } from '../src/fixtures/channel.ts'
import { BENCH_PLATFORM } from '../src/fixtures/closure.ts'
import { delorunEnvironment, installChecklist } from '../src/fixtures/home.ts'
import type { Finished } from '../src/harness/processes.ts'
import { scenario } from '../src/scenario.ts'
import { INSTALLED_VERSION } from '../src/trust.ts'

/** The longest an install that downloads and unpacks a release may take. */
const INSTALL_TIMEOUT_MS = 900_000

/**
 * A command's output, both streams, as one text.
 * @param finished - the command.
 * @returns its lines, joined.
 */
function output(finished: Finished): string {
  return finished.lines.map(line => line.text).join('\n')
}

/**
 * What a command printed on standard output.
 * @param finished - the command.
 * @returns its lines, joined.
 */
function stdout(finished: Finished): string {
  return finished.lines.filter(line => line.stream === 'stdout').map(line => line.text).join('\n')
}

/**
 * A checklist line with the download's size and speed and the unpacked file count, which depend on the release and the
 * machine, put as placeholders.
 * @param line - the line.
 * @returns the line, or its placeholder.
 */
function sized(line: string): string {
  if (/^✔ Downloaded \d+(\.\d)? (kB|MB)( at \d+(\.\d)? (kB|MB)\/s average)?$/u.test(line)) return '✔ Downloaded <size>'
  return /^✔ Unpacked the runtime \([\d,]+ files\)$/u.test(line) ? '✔ Unpacked the runtime (<files>)' : line
}

export default scenario({
  id: 'install-from-npm',
  title: 'npm exec installs a release from the launcher package with its signature, log and hash checked, and npm install --global puts that launcher on PATH',
  sets: ['nightly', 'release'],
  prompts: 0,
  model: [],
  async run({ home, command, launcherPackage, step }) {
    // A Delorun home of its own, so the install is a first one, as on a computer that has none.
    const delorunHome = join(home.root.home, 'npm-home')
    const prefix = join(home.root.home, '.local')
    const env = { DELORUN_HOME: delorunHome }

    step('npm exec installs the release from the launcher package')
    const first = await command('npm', ['exec', '--yes', '--offline', `--package=${launcherPackage}`, '--', 'delorun', '--version'], INSTALL_TIMEOUT_MS, env)
    assert.equal(first.code, 0, output(first))
    assert.deepEqual(installChecklist(first).map(sized), [
      `✔ Found release ${INSTALLED_VERSION} on the stable channel`,
      `✔ Signature checked (release root ${String(RUN_ROOT_VERSION)})`,
      '✔ Release log checked',
      `Downloading ${closureFileNames(INSTALLED_VERSION, BENCH_PLATFORM).archive}…`,
      '✔ Downloaded <size>',
      '✔ Download matches its signed hash',
      'Unpacking the runtime…',
      '✔ Unpacked the runtime (<files>)',
      `✔ Installed release ${INSTALLED_VERSION}`,
      '✔ Starting Delorun',
    ], output(first))
    assert.match(stdout(first), new RegExp(`^Delorun ${INSTALLED_VERSION.replaceAll('.', '\\.')}\\nDSH \\d+\\.\\d+\\.\\d+`, 'u'))
    const record = JSON.parse(readFileSync(join(delorunHome, 'trust/release-log.json'), 'utf8')) as { releases?: Record<string, { state?: string }> }
    assert.equal(record.releases?.[INSTALLED_VERSION]?.state, 'verified', 'the install did not record the release as checked against the log')

    step('npm install --global puts the same launcher on PATH')
    const global = await command('npm', ['install', '--global', '--offline', '--prefix', prefix, launcherPackage], INSTALL_TIMEOUT_MS, env)
    assert.equal(global.code, 0, output(global))
    // The person's PATH leads to npm's global commands first, as setup's offer to install the command leaves it.
    const path = { ...env, PATH: `${join(prefix, 'bin')}${delimiter}${delorunEnvironment(home.root).PATH ?? ''}` }
    const found = await command('sh', ['-c', 'command -v delorun'], undefined, path)
    assert.equal(stdout(found), join(prefix, 'bin', 'delorun'), output(found))
    assert.equal(realpathSync(join(prefix, 'bin', 'delorun')), realpathSync(join(prefix, 'lib', 'node_modules', 'delorun', 'dist', 'bin.js')), 'the global delorun command is not the launcher package\'s')

    step('the global delorun runs the installed release')
    const again = await command('delorun', ['--version'], undefined, path)
    assert.equal(again.code, 0, output(again))
    assert.match(stdout(again), new RegExp(`^Delorun ${INSTALLED_VERSION.replaceAll('.', '\\.')}\\n`, 'u'))
    // The release is installed already, so the command finds it and downloads nothing.
    assert.ok(!installChecklist(again).some(line => line.startsWith('Downloading ')), output(again))
  },
})
