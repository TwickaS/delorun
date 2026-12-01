import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { KEPT_LINE_START } from '../src/changes/retry.ts'
import { startFailure, STUDIO_PORT_TAKEN } from '../src/start.ts'

let directory: string

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'delorun-start-failure-'))
})

afterEach(() => {
  rmSync(directory, { recursive: true, force: true })
})

/**
 * @param source - whose words the record holds: Delorun's own, or output it captured.
 * @param msg - the words.
 * @returns one stored line of the home log.
 */
function record(source: 'delorun' | 'captured', msg: string): string {
  return JSON.stringify({ ts: '2026-12-01T00:00:00.000Z', level: 'warn', surface: 'home', pid: 1, logger: 'home', source, msg })
}

function logWith(text: string): string {
  const log = join(directory, 'home.log')
  writeFileSync(log, `${text}\n`)
  return log
}

describe('startFailure', () => {
  it('names the build commands when the log says a built lib/ file is missing', () => {
    const report = startFailure('default', 'Delorun stopped with exit code 1 before it was running', logWith("Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/src/lib/typert.host.js' imported from /src/x.js"))
    expect(report).toContain('pnpm run build:artifacts')
  })

  it('names the busy studio port only when the start\'s own check found it taken (#266)', () => {
    const busy = "Another program is using the studio's port. Choose another port with delorun setup profile --profile work, or set the port to 0 in the profile so Delorun picks a free one."
    expect(startFailure('work', 'Delorun stopped with exit code 1 before it was running', logWith(record('delorun', `${STUDIO_PORT_TAKEN} 3080`)))).toContain(busy)
    // A change whose plugin listens on a port of its own fails with the same code, and is no busy studio port.
    expect(startFailure('work', 'Delorun stopped with exit code 1 before it was running', logWith('Error: listen EADDRINUSE: address already in use 127.0.0.1:20201'))).not.toContain('studio\'s port')
    // Output a plugin writes is captured into the log, and is not Delorun's own record.
    expect(startFailure('work', 'Delorun stopped with exit code 1 before it was running', logWith(record('captured', `${STUDIO_PORT_TAKEN} 3080`)))).not.toContain('studio\'s port')
  })

  it('names the change a start kept, from Delorun\'s own record in the log (#266)', () => {
    const kept = `${KEPT_LINE_START}plug (c0123456789), since a disk Delorun writes to is full, which no change causes. If the change is the cause, leave it out: delorun changes undo c0123456789.`
    const report = startFailure('default', 'Delorun stopped with exit code 1 before it was running', logWith(`${record('delorun', kept)}\n${record('captured', `${KEPT_LINE_START}other (c9999999999)`)}`))
    expect(report).toContain(`${kept}\n`)
    expect(report).not.toContain('other (c9999999999)')
    expect(startFailure('default', 'Delorun stopped with exit code 1 before it was running', logWith(record('delorun', 'something else went wrong')))).not.toContain(KEPT_LINE_START)
  })

  it('adds no build hint for another failure', () => {
    const report = startFailure('default', 'Delorun stopped with exit code 1 before it was running', logWith('something else went wrong'))
    expect(report).not.toContain('build:artifacts')
    expect(report).toContain('Run delorun logs to see why')
  })
})
