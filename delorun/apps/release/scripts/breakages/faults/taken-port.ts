/**
 * A taken port: another program listens on the studio's port when Delorun starts. `plant` starts a detached Node
 * listener on `127.0.0.1:<studio port>` that answers nothing and records its pid; `undo` stops that pid, after checking
 * the process is the listener this fault started.
 *
 * @module breakages/faults/taken-port
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { join } from 'node:path'
import type { Fault } from '../fault.ts'
import type { BreakageHome } from '../home.ts'

const ID = 'taken-port'
/** The argument that marks the listener's command line, so `undo` stops only its own process. */
const MARKER = 'delorun-breakages-taken-port'

function pidFile(home: BreakageHome): string {
  return join(home.stash, `${ID}.pid`)
}

function listening(port: number): Promise<boolean> {
  return new Promise((settle) => {
    const socket = connect({ port, host: '127.0.0.1' })
    socket.once('connect', () => { socket.destroy(); settle(true) })
    socket.once('error', () => settle(false))
  })
}

function ownListener(pid: number): boolean {
  try {
    return readFileSync(`/proc/${String(pid)}/cmdline`, 'utf8').split('\0').includes(MARKER)
  } catch {
    // ENOENT: the process has ended.
    return false
  }
}

export const takenPort: Fault = {
  id: ID,
  summary: 'another program listens on the studio port when Delorun starts',
  async plant(home) {
    mkdirSync(home.stash, { recursive: true, mode: 0o700 })
    const script = `require('node:net').createServer(socket => socket.destroy()).listen(${String(home.studioPort)}, '127.0.0.1')`
    const child = spawn(process.execPath, ['-e', script, MARKER], { detached: true, stdio: 'ignore' })
    child.unref()
    writeFileSync(pidFile(home), String(child.pid))
    for (let tries = 0; tries < 50 && !await listening(home.studioPort); tries++) await new Promise(wait => setTimeout(wait, 100))
  },
  async check(home) {
    const pid = existsSync(pidFile(home)) ? Number(readFileSync(pidFile(home), 'utf8')) : undefined
    const ours = pid !== undefined && ownListener(pid)
    return { present: ours && await listening(home.studioPort), detail: ours ? `listener ${String(pid)} holds port ${String(home.studioPort)}` : 'no listener of this fault' }
  },
  async undo(home) {
    if (!existsSync(pidFile(home))) return
    const pid = Number(readFileSync(pidFile(home), 'utf8'))
    if (ownListener(pid)) process.kill(pid, 'SIGTERM')
    for (let tries = 0; tries < 50 && ownListener(pid); tries++) await new Promise(wait => setTimeout(wait, 100))
    rmSync(pidFile(home))
  },
}
