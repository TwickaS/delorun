/**
 * Prototype driver (proto/resume): runs each scenario of the pause, persist, restart, resume loop and prints one JSON
 * line per run. A run forks `host.ts run`, sends `suspend` at the scenario's trigger, waits for that Host to stop,
 * forks `host.ts resume` on the same store, approves any approval the successor asks for, and reads the results from
 * the store: the session log, `effects.log` (one line per tool execution) and `requests.log` (one line per model
 * request).
 *
 * Usage, from the repository root:
 *   TSX_TSCONFIG_PATH=tsconfig.json node --import tsx \
 *     packages/session/session-checkpoint-policy/tests/resume-proto/run.ts [scenario…] [--runs N]
 * @module
 */
import { fork } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { loadavg, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Scenario } from './host.ts'

interface Trigger {
  /** The host report that arms the trigger. */
  readonly on: string
  /** Extra fields the report must match. */
  readonly match?: Readonly<Record<string, unknown>>
  /** Milliseconds after the report before `suspend` is sent. */
  readonly afterMs: number
}

interface Case {
  readonly name: string
  readonly scenario: Scenario
  /** Undefined: the baseline, no restart (today's wait measures the rest of the turn). */
  readonly trigger?: Trigger
  /** For the baseline: the report whose time starts its clock. */
  readonly clockFrom?: Trigger
}

const CASES: readonly Case[] = [
  { name: 'between-steps', scenario: {}, trigger: { on: 'event', match: { event: 'step/end', step: 1 }, afterMs: 0 } },
  { name: 'waiting-model', scenario: { modelDelayMs: { 1: 3000 } }, trigger: { on: 'model-request', match: { index: 1 }, afterMs: 500 } },
  { name: 'waiting-model-now', scenario: { modelDelayMs: { 1: 3000 }, policy: 'now' }, trigger: { on: 'model-request', match: { index: 1 }, afterMs: 500 } },
  { name: 'mid-stream', scenario: { streamChunks: { 1: 30 }, chunkGapMs: 100 }, trigger: { on: 'chunk', match: { index: 1, i: 5 }, afterMs: 0 } },
  { name: 'mid-stream-now', scenario: { streamChunks: { 1: 30 }, chunkGapMs: 100, policy: 'now' }, trigger: { on: 'chunk', match: { index: 1, i: 5 }, afterMs: 0 } },
  { name: 'mid-tool', scenario: { toolMs: { 0: 3000 } }, trigger: { on: 'effect', match: { plan: 0 }, afterMs: 500 } },
  // No 'abort a running tool' case with resume: a tool is never cancelled and run again (lead, 2026-11-30).
  // Today's crash path instead (method review P2.1): kill the Host mid-tool, repair, the person says "continue".
  { name: 'kill-mid-tool', scenario: { toolMs: { 0: 3000 }, crash: true }, trigger: { on: 'effect', match: { plan: 0 }, afterMs: 500 } },
  // The drain's bound passes while a tool runs: the restart is withdrawn and the turn ends on the old Host.
  { name: 'drain-bound', scenario: { toolMs: { 0: 3000 }, drainBoundMs: 1000 }, trigger: { on: 'effect', match: { plan: 0 }, afterMs: 500 } },
  { name: 'approval', scenario: { approval: [0] }, trigger: { on: 'approval-asked', afterMs: 300 } },
  { name: 'helper-mid-tool', scenario: { helper: true, toolMs: { c0: 3000 } }, trigger: { on: 'effect', match: { plan: 'c0' }, afterMs: 500 } },
  // A long turn: 400 quick tool steps, suspended near the end, so the resume reads a large log.
  { name: 'long-turn', scenario: { calls: 400 }, trigger: { on: 'effect', match: { plan: 390 }, afterMs: 0 } },
  { name: 'queued-followup', scenario: { toolMs: { 0: 1000 } }, trigger: { on: 'effect', match: { plan: 0 }, afterMs: 200 } },
  // Today's restart waits for the whole turn: the clock runs from the same moment to the turn's end.
  { name: 'wait-baseline-model', scenario: { modelDelayMs: { 1: 3000 } }, clockFrom: { on: 'model-request', match: { index: 1 }, afterMs: 500 } },
  { name: 'wait-baseline-tool', scenario: { toolMs: { 0: 3000 } }, clockFrom: { on: 'effect', match: { plan: 0 }, afterMs: 500 } },
]

const here = fileURLToPath(new URL('.', import.meta.url))
const hostScript = join(here, 'host.ts')
const repoRoot = fileURLToPath(new URL('../../../../../', import.meta.url))

type Report = Record<string, unknown> & { type: string; t: number; mode: string }

function matches(report: Report, trigger: Trigger): boolean {
  if (report.type !== trigger.on) return false
  return Object.entries(trigger.match ?? {}).every(([key, value]) => String(report[key]) === String(value))
}

/** Fork one Host; resolve with its reports once it exits. */
function host(mode: 'run' | 'resume', root: string, test: Case, reports: Report[]): Promise<number | null> {
  const child = fork(hostScript, [mode, root, JSON.stringify(test.scenario)], {
    cwd: repoRoot,
    execArgv: ['--import', 'tsx'],
    env: { ...process.env, TSX_TSCONFIG_PATH: join(repoRoot, 'tsconfig.json'), PROTO_CODE_VERSION: mode === 'run' ? 'v1' : 'v2' },
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  })
  let armed = false
  let sentFollowup = false
  let timedOut = false
  child.on('message', (message: Report) => {
    reports.push(message)
    if (mode === 'run' && test.trigger !== undefined && !armed && matches(message, test.trigger)) {
      armed = true
      setTimeout(() => {
        reports.push({ type: 'suspend-sent', t: Date.now(), mode: 'run' })
        child.send({ type: 'suspend' })
      }, test.trigger.afterMs)
    }
    if (mode === 'run' && test.name === 'queued-followup' && message.type === 'effect' && !sentFollowup) {
      sentFollowup = true
      child.send({ type: 'followup' })
    }
    // The person answers the successor's approval at once, so the pause excludes their reading time.
    if (mode === 'resume' && message.type === 'approval-asked') child.send({ type: 'approve' })
    if (mode === 'run' && test.trigger === undefined && message.type === 'approval-asked') child.send({ type: 'approve' })
    // A trigger that never fired: stop the Host once its turn has ended, and the run reports no resume.
    // Not for a helper case: the parent's turn ends while its helper still works.
    if (mode === 'run' && test.trigger !== undefined && test.scenario.helper !== true && !armed
      && message.type === 'event' && message.event === 'turn/end') {
      console.error(`${test.name}: the trigger never fired`)
      child.kill('SIGTERM')
    }
    if (message.type === 'drain-timeout') timedOut = true
    if (mode === 'run' && timedOut && message.type === 'event' && message.event === 'turn/end') child.send({ type: 'stop' })
    if (mode === 'run' && test.trigger === undefined && message.type === 'event' && message.event === 'turn/end') {
      setTimeout(() => { child.kill('SIGTERM') }, 50)
    }
  })
  return new Promise((resolve) => { child.on('exit', (code) => { resolve(code) }) })
}

type Logged = { type: string; data: Record<string, unknown>; session: string }

async function sessionEvents(root: string): Promise<Logged[]> {
  const events: Logged[] = []
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) await walk(path)
      else if (entry.name.endsWith('.jsonl')) {
        for (const line of (await readFile(path, 'utf8')).split('\n')) {
          if (line.trim() === '') continue
          const parsed = JSON.parse(line) as { type?: string; data?: Record<string, unknown> }
          if (typeof parsed.type === 'string') events.push({ type: parsed.type, data: parsed.data ?? {}, session: entry.parentPath.split('/').at(-1)! })
        }
      }
    }
  }
  await walk(join(root, 'sessions'))
  return events
}

function countBy(lines: readonly string[]): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const line of lines) {
    const key = line.split(' ')[0]!
    counts[key] = (counts[key] ?? 0) + 1
  }
  return counts
}

async function once(test: Case): Promise<Record<string, unknown>> {
  const root = await mkdtemp(join(tmpdir(), 'resume-proto-'))
  try {
    const reports: Report[] = []
    const runExit = await host('run', root, test, reports)
    const first = (type: string, mode?: string, after = 0): Report | undefined =>
      reports.find(report => report.type === type && (mode === undefined || report.mode === mode) && report.t >= after)
    let resumeExit: number | null = null
    const withdrawn = first('drain-timeout', 'run')
    if (test.trigger !== undefined && withdrawn === undefined) resumeExit = await host('resume', root, test, reports)
    const lines = (name: string): Promise<string[]> => readFile(join(root, name), 'utf8')
      .then(text => text.split('\n').filter(line => line !== '').map(line => line.replace(/^plan=/, '')), () => [])
    const effectLines = await lines('effects.log')
    const perPlan = countBy(effectLines)
    // A long turn reports its effects as the plan steps run and the most runs of any one step.
    const effects = Object.keys(perPlan).length > 10
      ? { steps: Object.keys(perPlan).length, mostRunsOfOneStep: Math.max(...Object.values(perPlan)) }
      : perPlan
    const versions = [...new Set(effectLines.map(line => line.split(' ')[4]))]
    const notes = effectLines.filter(line => line.includes(' note=')).map(line => line.split(' note=')[1])
    const requestsPerPlan = countBy((await lines('requests.log')).map(line => line.split(' ')[2]!.replace('plan=', '')))
    const requests = Object.keys(requestsPerPlan).length > 10
      ? { steps: Object.keys(requestsPerPlan).length, mostOfOneStep: Math.max(...Object.values(requestsPerPlan)) }
      : requestsPerPlan
    const events = await sessionEvents(root)
    const turnEnds = events.filter(event => event.type === 'turn/end').map(event => (event.data.reason as { kind: string }).kind)
    const toolErrors = events.filter(event => event.type === 'tool/result' && event.data.error !== undefined)
      .map(event => (event.data.error as { code?: string }).code)
    const finalText = events.filter(event => event.type === 'assistant/message')
      .some(event => JSON.stringify(event.data.message).includes('"done"'))
    const sessions = [...new Set(events.map(event => event.session))].map((session) => {
      const own = events.filter(event => event.session === session)
      return {
        session,
        turnStarts: own.filter(event => event.type === 'turn/start').length,
        turnEnds: own.filter(event => event.type === 'turn/end').map(event => (event.data.reason as { kind: string }).kind),
        texts: own.filter(event => event.type === 'assistant/message').flatMap(event =>
          ((event.data.message as { content: Array<{ type: string; text?: string }> }).content).filter(block => block.type === 'text').map(block => block.text)),
        users: own.filter(event => event.type === 'user/message').length,
      }
    })
    if (test.trigger === undefined) {
      const start = reports.find(report => test.clockFrom !== undefined && matches(report, test.clockFrom))
      const end = reports.find(report => report.type === 'event' && report.event === 'turn/end')
      return {
        case: test.name, runExit, restWaitMs: start && end ? end.t - start.t - test.clockFrom!.afterMs : undefined,
        effects, requests, turnEnds,
      }
    }
    const requested = first(test.scenario.crash === true ? 'suspend-sent' : 'suspend-requested', 'run')
    const safe = first('safe-point', 'run')
    const suspended = first('suspended', 'run')
    const stopped = first('host-stopped', 'run')
    const booted = first('booted', 'resume')
    const resumed = first('resumed', 'resume')
    const stepAfter = reports.find(report => report.mode === 'resume' && report.type === 'event' && report.event === 'step/start')
    const finished = first('turn-finished', 'resume')
    const ms = (a?: Report, b?: Report): number | undefined => a && b ? b.t - a.t : undefined
    return {
      case: test.name,
      runExit,
      resumeExit,
      ...withdrawn === undefined ? {} : {
        withdrawnAtMs: ms(requested, withdrawn),
        endedOnOldHostMs: ms(requested, reports.find(report => report.mode === 'run' && report.type === 'event' && report.event === 'turn/end')),
      },
      resumed: finalText && turnEnds.length >= 1 && turnEnds.every(kind => kind === 'completed'),
      pauseMs: ms(requested, stepAfter),
      drainMs: ms(requested, safe),
      suspendMs: ms(safe, suspended),
      stopMs: ms(suspended, stopped),
      spawnBootMs: ms(stopped, booted),
      resumeMs: ms(booted, resumed),
      toFirstStepMs: ms(resumed, stepAfter),
      finishMs: ms(stepAfter, finished),
      effects,
      versions,
      notes,
      requests,
      turnStarts: events.filter(event => event.type === 'turn/start').length,
      logEvents: events.length,
      turnEnds,
      toolErrors,
      ...test.scenario.helper === true ? { sessions } : {},
      suspendedTurns: JSON.parse(await readFile(join(root, 'suspended.json'), 'utf8').catch(() => '[]')) as string[],
    }
  } finally {
    if (process.env.PROTO_KEEP === undefined) await rm(root, { recursive: true, force: true })
    else console.error(`kept ${root}`)
  }
}

const args = process.argv.slice(2)
const runsAt = args.indexOf('--runs')
const runs = runsAt === -1 ? 1 : Number(args[runsAt + 1])
const names = args.filter((arg, index) => !arg.startsWith('--') && (runsAt === -1 || index !== runsAt + 1))
for (const test of CASES.filter(candidate => names.length === 0 || names.includes(candidate.name))) {
  for (let run = 1; run <= runs; run++) {
    const result = await once(test)
    // The one-minute load average as the run ends: the machine is shared, so each run carries its own reading.
    console.log(JSON.stringify({ run, ...result, load1: Math.round(loadavg()[0]! * 10) / 10 }))
  }
}
