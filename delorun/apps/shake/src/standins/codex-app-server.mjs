#!/usr/bin/env node
/**
 * A stand-in for upstream's Codex program as a seat runs it: `codex app-server --stdio`, newline-delimited JSON-RPC on
 * standard input and output, in the shapes Codex 0.153.4 sends (`delorun/packages/agent-codex/tests/recorded.ts`). It is
 * the `codex` bin of the stand-in `@openai/codex` package the shake test bundles into the Codex pack it adds.
 *
 * It answers the requests a seat makes while it opens a thread, signed in and with one model. Each turn asks to run one
 * command and waits for the decision; then it ends with one agent message that reports, after {@link REPORT_MARK}, the
 * decision it received and the names in its environment, never their values (`decision=accept environment=HOME,PATH`),
 * and the turn completes. It runs nothing: the command is never executed. Opening a thread in a folder that holds
 * {@link FAIL_TO_START} fails the program's start instead: it writes {@link FAILURE_WORDS} to standard error and exits
 * with {@link FAILURE_CODE} before it answers. Plain JavaScript, because Node does not strip types from a file under
 * `node_modules`.
 *
 * @module @delorun/shake/standins/codex-app-server
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

/** The version the stand-in package carries: the one the seat's driver has tested. */
const VERSION = '0.153.4'

/** The model the stand-in offers. */
const MODEL = 'gpt-stand-in'

/** The text before the report in the turn's agent message. */
export const REPORT_MARK = 'codex stand-in report:'

/** A file whose presence in the thread's folder makes opening the thread fail. */
export const FAIL_TO_START = '.codex-stand-in-fails-to-start'

/** The exit code of a failed start. */
export const FAILURE_CODE = 3

/** What a failed start writes to standard error: the program's own words, which the chat never shows. */
export const FAILURE_WORDS = 'codex stand-in: refusing to start here'

/** The command each turn asks to run. */
const COMMAND = 'touch made-by-the-stand-in.txt'

const THREAD = 'thread-stand-in'
/** The run folder the thread was opened in. */
let threadCwd = ''
let turns = 0
let nextRequest = 1000
/** @type {Map<number, (frame: Record<string, unknown>) => void>} */
const waiting = new Map()

/**
 * Write one frame.
 * @param {Record<string, unknown>} frame - the frame.
 */
function send(frame) {
  process.stdout.write(`${JSON.stringify(frame)}\n`)
}

/**
 * Send a server request and wait for the client's answer.
 * @param {string} method - the method.
 * @param {Record<string, unknown>} params - its parameters.
 * @returns {Promise<Record<string, unknown>>} the answer frame.
 */
function ask(method, params) {
  const id = nextRequest++
  const answered = new Promise(resolve => { waiting.set(id, resolve) })
  send({ id, method, params })
  return answered
}

/**
 * A turn object as Codex sends it.
 * @param {string} id - the turn's id.
 * @param {string} status - `inProgress` or `completed`.
 * @returns {Record<string, unknown>} the turn.
 */
function turnObject(id, status) {
  return { id, items: [], itemsView: 'notLoaded', status, error: null, startedAt: null, completedAt: null, durationMs: null }
}

/**
 * The command item as `item/started` and `item/completed` carry it.
 * @param {string} id - the item's id.
 * @param {string} cwd - the run folder.
 * @param {string} status - `inProgress`, `completed` or `declined`.
 * @returns {Record<string, unknown>} the item.
 */
function commandItem(id, cwd, status) {
  return {
    type: 'commandExecution', id, pluginId: null, scriptPath: null, command: COMMAND, cwd, processId: null, source: 'agent', status,
    commandActions: [{ type: 'unknown', command: COMMAND }], aggregatedOutput: null, exitCode: status === 'completed' ? 0 : null, durationMs: null,
  }
}

/**
 * Run one turn: ask to run the command, take the decision, report and complete.
 * @param {string} turnId - the turn's id.
 * @param {string} cwd - the run folder.
 */
async function runTurn(turnId, cwd) {
  send({ method: 'turn/started', params: { threadId: THREAD, turn: turnObject(turnId, 'inProgress') } })
  const itemId = `exec-${turnId}`
  send({ method: 'item/started', params: { item: commandItem(itemId, cwd, 'inProgress'), threadId: THREAD, turnId, startedAtMs: Date.now() } })
  const answer = await ask('item/commandExecution/requestApproval', {
    kind: 'command', threadId: THREAD, turnId, itemId, startedAtMs: Date.now(), environmentId: 'local', command: COMMAND, cwd,
    commandActions: [{ type: 'unknown', command: COMMAND }], proposedExecpolicyAmendment: null, availableDecisions: ['accept', 'cancel'],
  })
  const result = typeof answer.result === 'object' && answer.result !== null ? answer.result : {}
  const decision = 'decision' in result ? result.decision : null
  const accepted = decision === 'accept'
  send({ method: 'item/completed', params: { item: commandItem(itemId, cwd, accepted ? 'completed' : 'declined'), threadId: THREAD, turnId, startedAtMs: Date.now() } })
  const text = `${REPORT_MARK} decision=${String(decision)} environment=${Object.keys(process.env).sort().join(',')}`
  send({ method: 'item/completed', params: { item: { type: 'agentMessage', id: `msg-${turnId}`, text, phase: null }, threadId: THREAD, turnId, startedAtMs: Date.now() } })
  send({ method: 'turn/completed', params: { threadId: THREAD, turn: turnObject(turnId, 'completed') } })
}

/**
 * Answer one request from the client.
 * @param {string} method - the method.
 * @param {Record<string, unknown>} params - its parameters.
 * @returns {{ result: unknown } | { error: { code: number, message: string } }} the answer.
 */
function answer(method, params) {
  switch (method) {
    case 'initialize':
      return { result: { userAgent: `delorun/${VERSION} (stand-in)`, codexHome: '', platformFamily: 'unix', platformOs: 'linux' } }
    case 'account/read':
      return { result: { account: { type: 'chatgpt', email: 'stand-in@example.invalid', planType: 'free' }, requiresOpenaiAuth: true } }
    case 'account/rateLimits/read': {
      const limits = {
        limitId: 'codex', limitName: null, primary: { usedPercent: 1, windowDurationMins: 43200, resetsAt: 1797520635 }, secondary: null,
        credits: { hasCredits: false, unlimited: false, balance: null }, individualLimit: null, spendControlReached: null, planType: 'free', rateLimitReachedType: null,
      }
      return { result: { rateLimits: limits, rateLimitsByLimitId: null, rateLimitResetCredits: { availableCount: 0, credits: [] }, accountId: 'acct-stand-in', rateLimitUpsell: null } }
    }
    case 'model/list':
      return { result: { data: [{ id: MODEL, model: MODEL, displayName: 'Stand-in', description: '', hidden: false, isDefault: true, upgrade: null }], nextCursor: null } }
    case 'config/read':
      return { result: { config: { approval_policy: null }, origins: {} } }
    case 'thread/start':
    case 'thread/resume': {
      const cwd = typeof params.cwd === 'string' ? params.cwd : ''
      if (cwd !== '' && existsSync(join(cwd, FAIL_TO_START))) {
        process.stderr.write(`${FAILURE_WORDS}\n`)
        process.exit(FAILURE_CODE)
      }
      threadCwd = cwd
      const model = typeof params.model === 'string' ? params.model : MODEL
      return {
        result: {
          thread: { id: THREAD, sessionId: THREAD, ephemeral: false, modelProvider: 'openai', model, status: { type: 'idle' }, cwd, cliVersion: VERSION, turns: [] },
          model, modelProvider: 'openai', cwd, approvalPolicy: params.approvalPolicy, approvalsReviewer: params.approvalsReviewer, sandbox: { type: 'readOnly', networkAccess: false }, reasoningEffort: 'low',
        },
      }
    }
    case 'turn/start': {
      turns += 1
      const turnId = `turn-${String(turns)}`
      setImmediate(() => { void runTurn(turnId, threadCwd) })
      return { result: { turn: turnObject(turnId, 'inProgress') } }
    }
    case 'turn/interrupt':
      return { result: {} }
    default:
      return { error: { code: -32601, message: `the stand-in does not answer ${method}` } }
  }
}

if (process.argv[2] !== 'app-server') {
  process.stderr.write(`the Codex stand-in runs only as app-server, not ${process.argv.slice(2).join(' ')}\n`)
  process.exit(2)
}
createInterface({ input: process.stdin }).on('line', (line) => {
  if (line.trim() === '') return
  const frame = JSON.parse(line)
  if (typeof frame.method === 'string' && frame.id !== undefined) {
    send({ id: frame.id, ...answer(frame.method, typeof frame.params === 'object' && frame.params !== null ? frame.params : {}) })
  } else if (frame.method === undefined && typeof frame.id === 'number') {
    waiting.get(frame.id)?.(frame)
    waiting.delete(frame.id)
  }
}).on('close', () => { process.exit(0) })
