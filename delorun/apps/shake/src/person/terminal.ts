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
  return pendingPrompt(output)?.text
}

/**
 * The question a terminal's output ends with, and whether clack drew it.
 * @param output - the output since the last answer.
 * @returns the question, or undefined when the output does not end with one.
 */
function pendingPrompt(output: string): { readonly text: string; readonly redraw: boolean } | undefined {
  const text = output.replace(CONTROL, '')
  const lines = text.split('\n')
  const last = lines.at(-1) ?? ''
  if (/\[y\/N\] ?$/u.test(last) || /: $/u.test(last)) return { text: last.trim(), redraw: false }
  // clack draws an active prompt as `◆  <message>` (`▲` after a refused value) and redraws it as `◇` once submitted or
  // `■` once cancelled, so a question is pending only when an active mark comes after the last closing one.
  const active = Math.max(text.lastIndexOf('◆'), text.lastIndexOf('▲'))
  // `◆` may be a redraw while the prompt takes typed keys; `▲` is drawn only when the prompt refused the value, so it
  // asks again even with the same words.
  if (active !== -1 && active > Math.max(text.lastIndexOf('◇'), text.lastIndexOf('■'))) return { text: text.slice(active + 1).split('\n')[0]!.trim(), redraw: text[active] === '◆' }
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

/** The size of the terminal a command runs on, as a person's window might be. */
export const TERMINAL_SIZE = { columns: 120, rows: 40 } as const

/**
 * Run a command on a pseudo-terminal, the person answering each question it asks.
 * @param person - the person.
 * @param command - the program and its arguments.
 * @param options - its working folder and environment, and the longest it may take.
 * @returns how it ended.
 */
export async function runOnTerminal(person: Person, command: readonly string[], options: { readonly cwd?: string; readonly env?: NodeJS.ProcessEnv; readonly timeoutMs: number }): Promise<TerminalRun> {
  // `script` opens its terminal at 0 columns, where clack wraps each prompt's text onto the lines below its mark.
  const sized = `stty cols ${String(TERMINAL_SIZE.columns)} rows ${String(TERMINAL_SIZE.rows)} 2>/dev/null; ${command.map(quoted).join(' ')}`
  const child = spawn(scriptProgram(), ['--quiet', '--return', '--flush', '--command', sized, '/dev/null'], {
    cwd: options.cwd,
    env: options.env ?? process.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let output = ''
  let unread = ''
  let settle: NodeJS.Timeout | undefined
  // A clack prompt redraws itself while it takes the typed keys; until it closes, a redraw is the same question.
  let closing: string | undefined
  const onData = (chunk: string): void => {
    output += chunk
    unread += chunk
    clearTimeout(settle)
    settle = setTimeout(() => {
      if (closing !== undefined && /[◇■]/u.test(unread)) closing = undefined
      const prompt = pendingPrompt(unread)
      if (prompt === undefined || (prompt.redraw && prompt.text === closing)) return
      unread = ''
      closing = prompt.text
      child.stdin.write(keysOf(person.ask({ kind: 'terminal', text: prompt.text })))
    }, SETTLE_MS)
  }
  // Decoded as a stream, so a character split across two reads (clack's marks are three bytes) stays whole.
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', onData)
  child.stderr.on('data', onData)
  // A command that ends while an answer is being typed closes its input; the write's error is not the scenario's.
  child.stdin.on('error', () => {})
  const timer = setTimeout(() => {
    person.fail(`${command.join(' ')} did not end within ${String(options.timeoutMs)} ms; its output ended with: ${JSON.stringify(output.replace(CONTROL, '').slice(-400))}`)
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
