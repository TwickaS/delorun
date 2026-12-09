/**
 * How the update rehearsal (`rehearsal.ts`) runs the commands a person types: without blocking its own process, whose
 * servers the commands talk to, and with every command's status and output in the run's log. A command that cannot
 * start, such as `delorun` before anything installed it, answers as a failure naming the cause; it never ends the
 * rehearsal with an unhandled error that hides the failure the rehearsal was reporting.
 *
 * @module rehearsal-commands
 */
import { spawn } from 'node:child_process'
import { appendFileSync } from 'node:fs'

/** A command's end. */
export interface Finished {
  /** Its exit status; `null` when a signal ended it or it never started. */
  readonly status: number | null
  /** Its standard output. */
  readonly stdout: string
  /** Its standard error, and the reason it could not start when it could not. */
  readonly stderr: string
}

/** Where a command runs. */
export interface CommandPlace {
  /** The command's whole environment. */
  readonly env: Readonly<Record<string, string | undefined>>
  /** The folder it runs in; this process's own when left out. */
  readonly cwd?: string
  /** The run's log, which gets the command, its status and its output. */
  readonly logFile: string
  /** The limit in milliseconds, after which the command is killed. */
  readonly timeout?: number
}

/** The default limit of one command. */
const COMMAND_TIMEOUT_MILLISECONDS = 240_000

/**
 * Run a command and collect its output.
 * @param command - the executable.
 * @param args - its arguments.
 * @param place - its environment, the log and the limit.
 * @returns the status and output; a command that could not start has status `null` and the reason in `stderr`.
 */
export function runCommand(command: string, args: readonly string[], place: CommandPlace): Promise<Finished> {
  return new Promise((done) => {
    const child = spawn(command, [...args], { env: { ...place.env }, cwd: place.cwd, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString() })
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
    const timer = setTimeout(() => child.kill('SIGKILL'), place.timeout ?? COMMAND_TIMEOUT_MILLISECONDS)
    // A child that cannot start emits 'error' and then 'close'; the first one settles the result and the log.
    let settled = false
    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const reason = `${command} could not start: ${error.message}`
      appendFileSync(place.logFile, `$ ${command} ${args.join(' ')}\n[not started] ${reason}\n`)
      done({ status: null, stdout, stderr: `${stderr}${reason}` })
    })
    child.on('close', (status) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      appendFileSync(place.logFile, `$ ${command} ${args.join(' ')}\n[${String(status)}]\n${stdout}${stderr}\n`)
      done({ status, stdout, stderr })
    })
  })
}

/**
 * Run a command on a terminal, as a person types it, and answer its prompts.
 * @param command - the executable.
 * @param args - its arguments.
 * @param answers - when the output, without escapes, spaces and rules, matches `when`, send `send` as typed, once.
 * @param place - its environment, the log and the limit.
 * @returns the status and the terminal output; a terminal that could not start has status `null` and the reason in
 *   `stderr`.
 */
export function runOnTerminal(command: string, args: readonly string[], answers: readonly { when: RegExp, send: string }[], place: CommandPlace): Promise<Finished> {
  return new Promise((done) => {
    const quoted = [command, ...args].map(part => `'${part.replaceAll('\'', '\'\\\'\'')}'`).join(' ')
    const child = spawn('script', ['-qfec', quoted, '/dev/null'], { env: { ...place.env }, stdio: ['pipe', 'pipe', 'pipe'] })
    let out = ''
    const sent = new Set<number>()
    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString()
      // A prompt that redraws one character at a time is matched on its text without escapes, spaces and rules.
      const squashed = out.replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '').replace(/[\s│◆○●└]/gu, '')
      answers.forEach((answer, index) => {
        if (!sent.has(index) && answer.when.test(squashed)) {
          sent.add(index)
          child.stdin.write(answer.send)
        }
      })
    })
    const timer = setTimeout(() => child.kill('SIGKILL'), place.timeout ?? COMMAND_TIMEOUT_MILLISECONDS)
    let settled = false
    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const reason = `script could not start for ${quoted}: ${error.message}`
      appendFileSync(place.logFile, `$ (terminal) ${quoted}\n[not started] ${reason}\n`)
      done({ status: null, stdout: out.replaceAll('\r', ''), stderr: reason })
    })
    child.on('close', (status) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      appendFileSync(place.logFile, `$ (terminal) ${quoted}\n[${String(status)}]\n${out}\n`)
      done({ status, stdout: out.replaceAll('\r', ''), stderr: '' })
    })
  })
}
