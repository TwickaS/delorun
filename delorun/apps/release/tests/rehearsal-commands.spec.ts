/**
 * How the update rehearsal runs a person's commands: a command that cannot start answers as a failure naming the cause,
 * in its result and its log, instead of an unhandled child-process error that ends the rehearsal and hides the failure it
 * was reporting. A command that starts answers with its status and output, as before.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runCommand, runOnTerminal } from '../scripts/rehearsal-commands.ts'

const folders: string[] = []

/**
 * A scratch folder with an empty `bin`, for a `PATH` on which no command is found.
 * @returns the folder, its log file and the empty `bin`.
 */
function scratch(): { logFile: string, emptyBin: string } {
  const folder = mkdtempSync(join(tmpdir(), 'rehearsal-commands-'))
  folders.push(folder)
  return { logFile: join(folder, 'rehearsal.log'), emptyBin: folder }
}

afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true })
})

describe('rehearsal commands', () => {
  it('rehearsal-missing-command-fails: a command not on PATH answers as a failure naming it, and the run goes on', async () => {
    const { logFile, emptyBin } = scratch()
    const finished = await runCommand('delorun', ['stop'], { env: { PATH: emptyBin }, logFile })
    expect(finished.status).toBeNull()
    expect(finished.stderr).toMatch(/^delorun could not start: spawn delorun ENOENT$/u)
    expect(readFileSync(logFile, 'utf8')).toBe(`$ delorun stop\n[not started] ${finished.stderr}\n`)
  })

  it('rehearsal-command-runs: a command that starts answers with its status and output, logged', async () => {
    const { logFile } = scratch()
    const finished = await runCommand(process.execPath, ['-e', 'process.stdout.write("out"); process.stderr.write("err"); process.exit(3)'], { env: {}, logFile })
    expect(finished).toEqual({ status: 3, stdout: 'out', stderr: 'err' })
    expect(readFileSync(logFile, 'utf8')).toContain('[3]\nouterr\n')
  })

  it('rehearsal-missing-terminal-fails: a terminal whose script command is not on PATH answers as a failure naming it', async () => {
    const { logFile, emptyBin } = scratch()
    const finished = await runOnTerminal('delorun', ['setup'], [], { env: { PATH: emptyBin }, logFile })
    expect(finished.status).toBeNull()
    expect(finished.stderr).toBe('script could not start for \'delorun\' \'setup\': spawn script ENOENT')
    expect(readFileSync(logFile, 'utf8')).toContain('[not started] script could not start')
  })
})
