/**
 * Install trust: what the launcher and `delorun` do with a release they cannot vouch for. With the release log silent a
 * fresh install warns and records the release unchecked; with the log contradicting it the install is refused and
 * nothing is installed. A release whose archive was changed after signing is refused on a fresh install and on update,
 * with the installed runtimes unchanged. `delorun verify` passes on the installed release, then names a runtime file
 * changed in place. It folds the journey's steps 2, 9a, 9b and 10 in.
 *
 * @module @delorun/shake/scenarios/install-trust
 */
import assert from 'node:assert/strict'
import { chmodSync, existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runtimeDirectory } from '../src/fixtures/home.ts'
import type { Finished } from '../src/harness/processes.ts'
import { scenario } from '../src/scenario.ts'
import { INSTALLED_VERSION, TAMPERED_FILE } from '../src/trust.ts'

/**
 * A command's output, both streams, as one text.
 * @param finished - the command.
 * @returns its lines, joined.
 */
function output(finished: Finished): string {
  return finished.lines.map(line => line.text).join('\n')
}

/**
 * The checklist a launcher install prints on standard error, without the durations and the percentage lines, whose
 * number depends on the sizes and the speed of the machine.
 * @param finished - the install.
 * @returns the lines.
 */
function installChecklist(finished: Finished): string[] {
  return finished.lines.filter(line => line.stream === 'stderr' && line.text !== '' && !line.text.startsWith('npm '))
    .map(line => line.text).filter(text => !/^ {2}\d+%/u.test(text)).map(text => text.replace(/ {2}\d+(\.\d)?s$| {2}\d+m \d{2}s$/u, ''))
}

/**
 * Every entry under a directory: each file with its size and modification time, each link with its target, and each
 * folder, so a refused update can be shown to have changed nothing.
 * @param directory - the directory; an absent one has no entries.
 * @returns one line per entry, sorted.
 */
function files(directory: string): string[] {
  if (!existsSync(directory)) return []
  const lines: string[] = []
  const walk = (folder: string, prefix: string): void => {
    for (const name of readdirSync(folder).sort()) {
      const path = join(folder, name)
      const stat = lstatSync(path)
      if (stat.isDirectory()) {
        lines.push(`${prefix}${name}/`)
        walk(path, `${prefix}${name}/`)
      } else if (stat.isSymbolicLink()) lines.push(`${prefix}${name} -> ${readlinkSync(path)}`)
      else lines.push(`${prefix}${name} ${String(stat.size)} ${String(stat.mtimeMs)}`)
    }
  }
  walk(directory, '')
  return lines
}

export default scenario({
  id: 'install-trust',
  title: 'An install and an update refuse a release they cannot vouch for, and verify names a changed file',
  sets: ['nightly'],
  prompts: 0,
  model: [],
  async run({ home, delorun, freshInstall, trust, step }) {
    step('journey 2: with the log silent a fresh install warns and records the release unchecked')
    trust.logMode('silent')
    const silent = await freshInstall('silent-home')
    assert.equal(silent.finished.code, 0, output(silent.finished))
    const checklist = installChecklist(silent.finished)
    assert.ok(checklist.some(line => /^! Release log not checked \(.+\)$/u.test(line)), `the install did not say the release log was not checked:\n${checklist.join('\n')}`)
    assert.ok(checklist.includes(`  Warning: Release ${INSTALLED_VERSION} has not been checked against the release log; Delorun checks it at the next connection.`), checklist.join('\n'))
    assert.ok(checklist.includes(`✔ Installed release ${INSTALLED_VERSION}`), checklist.join('\n'))
    const record = JSON.parse(readFileSync(join(silent.home, 'trust/release-log.json'), 'utf8')) as { releases?: Record<string, { state?: string }> }
    assert.equal(record.releases?.[INSTALLED_VERSION]?.state, 'unchecked')

    step('journey 2: with the log contradicting the release a fresh install is refused, and nothing is installed')
    trust.logMode('contradict')
    const contradicted = await freshInstall('contradicted-home')
    assert.equal(contradicted.finished.code, 1, output(contradicted.finished))
    assert.match(output(contradicted.finished), /because its release-log check failed/u)
    assert.deepEqual(contradicted.finished.lines.filter(line => line.stream === 'stdout'), [], 'the refused install printed to standard output')
    assert.deepEqual(files(join(contradicted.home, 'runtimes')), [], 'the refused install left runtime files')
    assert.equal(existsSync(join(contradicted.home, 'trust/release-log.json')), false, 'the refused install recorded the release')
    trust.logMode('agree')

    step('journey 9a: a fresh install of a release with one byte changed inside its archive is refused, and nothing is installed')
    const tampered = await trust.serveTampered()
    const refused = await freshInstall('tampered-home')
    assert.equal(refused.finished.code, 1, output(refused.finished))
    assert.match(output(refused.finished), /data-formats\.json|did not verify/u)
    assert.deepEqual(files(join(refused.home, 'runtimes')), [], 'the refused install left runtime files')

    step('journey 9b: the update check names that release, and an update to it is refused with the runtimes unchanged')
    const runtimes = join(home.root.delorunHome, 'runtimes')
    const before = files(runtimes)
    const check = await delorun(['update', '--check'])
    assert.equal(check.code, 0, output(check))
    assert.match(output(check), new RegExp(`Delorun ${tampered.replaceAll('.', '\\.')} is available`, 'u'))
    for (const args of [['update', '--report'], ['update', '--yes']]) {
      const update = await delorun(args)
      assert.equal(update.code, 1, `delorun ${args.join(' ')}:\n${output(update)}`)
      assert.match(output(update), /data-formats\.json|did not verify|INSTALL_VERIFY_FAILED/u, `delorun ${args.join(' ')}`)
    }
    assert.deepEqual(files(runtimes), before, 'the refused update changed the runtimes')

    step('journey 10: delorun verify passes on the installed release')
    const passed = await delorun(['verify'])
    assert.equal(passed.code, 0, output(passed))
    assert.match(output(passed), /^passed +runtime-files +all \d+ files of runtime \S+ match the signed file list$/mu)

    step('journey 10: delorun verify names a runtime file changed in place')
    const runtime = runtimeDirectory(home.root, INSTALLED_VERSION)
    // Resolved through links, so a runtime folder that were a link into the run's template would show here.
    assert.ok(runtime.startsWith(`${home.root.path}/`), `the installed runtime ${runtime} is outside the scenario's root`)
    const target = join(runtime, TAMPERED_FILE)
    const original = readFileSync(target, 'utf8')
    const modes = { runtime: statSync(runtime).mode & 0o7777, target: statSync(target).mode & 0o7777 }
    // The scenario's runtimes are hard links into the run's template, so the file is replaced, not written through.
    const replace = (text: string): void => {
      writeFileSync(`${target}.shake`, text, { mode: modes.target })
      renameSync(`${target}.shake`, target)
    }
    chmodSync(runtime, modes.runtime | 0o200)
    try {
      replace(`${original.trimEnd()} \n`)
      const changed = await delorun(['verify'])
      assert.notEqual(changed.code, 0, output(changed))
      assert.match(output(changed), new RegExp(TAMPERED_FILE.replace('.', '\\.'), 'u'))
    } finally {
      try {
        replace(original)
      } finally {
        chmodSync(runtime, modes.runtime)
      }
    }
  },
})
