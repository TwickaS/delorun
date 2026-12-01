/**
 * The person's `terminal` channel: a CLI command run on a pseudo-terminal (util-linux `script`), since Delorun's
 * terminal questions are asked only when standard input and output are both a terminal. When the command's output
 * stops while its last line reads as a question, the person is asked it, and the answer is typed: `y` or `n` for a
 * yes-or-no question, or the expectation's value and Enter.
 *
 * The questions, by the helpers that ask them in `delorun/apps/cli/src`:
 * - `askOnTerminal` and each `confirmed()`: a line ending in `[y/N] `;
 * - `@clack/prompts` (`confirm`, `text`, `select`): an active prompt, marked `◆`;
 * - the import's typed fingerprint and `unverified`, and the device code: a line ending in `: `.
 *
 * @module @delorun/shake/person/terminal
 */
import { spawn } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import { delimiter, join } from 'node:path'
import { type Decision, type Person } from './person.ts'

/** How long the output must stay still before its last line is read as a question. */
export const SETTLE_MS = 150

/** Text the terminal shows that is not the question: colour and cursor sequences, and the carriage returns of a redraw. */
// oxlint-disable-next-line no-control-regex -- the sequences start with ESC.
const CONTROL = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007]*\u0007|\u001b[()][A-Z0-9]|\r/gu

/**
 * The question a terminal's output ends with.
 * @param output - the output since the last answer.
 * @returns the question's line, or undefined when the output does not end with one.
 */
export function pendingQuestion(output: string): string | undefined {
  const text = output.replace(CONTROL, '')
  const lines = text.split('\n')
  const last = lines.at(-1) ?? ''
  if (/\[y\/N\] ?$/u.test(last) || /: $/u.test(last)) return last.trim()
  // clack draws an active prompt as `◆  <message>` (`▲` after a refused value) and redraws it as `◇` once submitted or
  // `■` once cancelled, so a question is pending only when an active mark comes after the last closing one.
  const active = Math.max(text.lastIndexOf('◆'), text.lastIndexOf('▲'))
  if (active !== -1 && active > Math.max(text.lastIndexOf('◇'), text.lastIndexOf('■'))) return text.slice(active + 1).split('\n')[0]!.trim()
  return undefined
}

/**
 * What to type for a decision.
 * @param decision - the person's decision.
 * @returns the keys, Enter included.
 */
export function keysOf(decision: Decision): string {
  if (decision.kind === 'allow') return 'y\r'
  if (decision.kind === 'deny') return 'n\r'
  return `${String(decision.value)}\r`
}

/**
 * Quote one word for `sh`.
 * @param word - the word.
 * @returns the word in single quotes.
 */
function quoted(word: string): string {
  return `'${word.replaceAll("'", "'\\''")}'`
}

/**
 * Where util-linux `script` is, found on this process's own `PATH`: the command's environment may be built from
 * nothing, as a scenario's is.
 * @returns its path.
 * @throws {Error} when it is not installed.
 */
export function scriptProgram(): string {
  for (const directory of (process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    try {
      accessSync(join(directory, 'script'), constants.X_OK)
      return join(directory, 'script')
    } catch {
      // Not in this directory.
    }
  }
  throw new Error('the terminal channel needs util-linux script, which is not on PATH')
}

/** How a command run on the terminal ended. */
export interface TerminalRun {
  readonly code: number | null
  /** Everything it printed, control sequences removed. */
  readonly output: string
}

/**
 * Run a command on a pseudo-terminal, the person answering each question it asks.
 * @param person - the person.
 * @param command - the program and its arguments.
 * @param options - its working folder and environment, and the longest it may take.
 * @returns how it ended.
 */
export async function runOnTerminal(person: Person, command: readonly string[], options: { readonly cwd?: string; readonly env?: NodeJS.ProcessEnv; readonly timeoutMs: number }): Promise<TerminalRun> {
  const child = spawn(scriptProgram(), ['--quiet', '--return', '--flush', '--command', command.map(quoted).join(' '), '/dev/null'], {
    cwd: options.cwd,
    env: options.env ?? process.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let output = ''
  let unread = ''
  let settle: NodeJS.Timeout | undefined
  const onData = (chunk: Buffer): void => {
    output += chunk.toString('utf8')
    unread += chunk.toString('utf8')
    clearTimeout(settle)
    settle = setTimeout(() => {
      const question = pendingQuestion(unread)
      if (question === undefined) return
      unread = ''
      child.stdin.write(keysOf(person.ask({ kind: 'terminal', text: question })))
    }, SETTLE_MS)
  }
  child.stdout.on('data', onData)
  child.stderr.on('data', onData)
  const timer = setTimeout(() => {
    person.fail(`${command.join(' ')} did not end within ${String(options.timeoutMs)} ms`)
    child.kill('SIGKILL')
  }, options.timeoutMs)
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', resolve)
  }).finally(() => {
    clearTimeout(timer)
    clearTimeout(settle)
  })
  return { code, output: output.replace(CONTROL, '') }
}
