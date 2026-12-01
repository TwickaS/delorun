/**
 * The cross-check of the person's count against the home's session logs. The approval service writes an
 * `approval/asked` record to the chat's log before any answerer runs, so every approval the person counted is there,
 * and an approval in the log that the person never saw was answered by something else: a listener ahead of the
 * studio, or no one. Either way the count would be short, so the scenario fails with the record's tool and reason.
 *
 * Logs live at `<home>/sessions/<project>/<session>/session.jsonl`, or `.jsonl.zstd` as concatenated Zstandard frames.
 *
 * @module @delorun/shake/person/sessions
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { type Ask, describeAsk } from './person.ts'

/** One `approval/asked` record. */
export interface LoggedApproval {
  readonly log: string
  /**
   * When it was written, in milliseconds since the epoch, as the session stamps its events. A record without a time
   * reads as written now, so the baseline never leaves it out: an unknown time counts toward the scenario.
   */
  readonly time: number
  readonly toolName: string
  readonly reason: string
}

/**
 * Every session log of a home.
 * @param home - the home folder.
 * @returns the logs' paths, sorted.
 */
export function sessionLogs(home: string): string[] {
  const found: string[] = []
  const walk = (directory: string, depth: number): void => {
    let names: string[]
    try {
      names = readdirSync(directory)
    } catch {
      return
    }
    for (const name of names) {
      const path = join(directory, name)
      let folder: boolean
      try {
        folder = statSync(path).isDirectory()
      } catch {
        continue
      }
      if (depth < 2 && folder) walk(path, depth + 1)
      else if (depth === 2 && (name === 'session.jsonl' || name === 'session.jsonl.zstd')) found.push(path)
    }
  }
  walk(join(home, 'sessions'), 0)
  return found.sort()
}

/**
 * The `approval/asked` records of one log.
 * @param log - the log's path.
 * @returns the records, in order.
 * @throws {Error} when a line is not JSON; a torn last line, which a crash may leave, is skipped.
 */
export function loggedApprovals(log: string): LoggedApproval[] {
  const bytes = readFileSync(log)
  const text = (log.endsWith('.zstd') ? zstdDecompressSync(bytes) : bytes).toString('utf8')
  const lines = text.split('\n')
  const out: LoggedApproval[] = []
  for (const [index, line] of lines.entries()) {
    if (line.trim() === '') continue
    let record: unknown
    try {
      record = JSON.parse(line)
    } catch (error) {
      if (index === lines.length - 1) continue
      throw new Error(`${log} line ${String(index + 1)} is not JSON`, { cause: error })
    }
    if (typeof record !== 'object' || record === null || !('type' in record) || record.type !== 'approval/asked' || !('data' in record)) continue
    const data = record.data
    if (typeof data !== 'object' || data === null) continue
    out.push({
      log,
      time: 'time' in record && typeof record.time === 'number' ? record.time : Number.POSITIVE_INFINITY,
      toolName: 'toolName' in data && typeof data.toolName === 'string' ? data.toolName : '?',
      reason: 'reason' in data && typeof data.reason === 'string' ? data.reason : '',
    })
  }
  return out
}

/**
 * When a scenario started: the cross-check leaves out records written before it (a template home's own). It is a time,
 * not a count per log, so a log that is rotated or compressed under a new name during the scenario is not read twice.
 */
export interface LogBaseline {
  readonly since: number
}

/**
 * The baseline of a scenario that starts now.
 * @param now - the time; the clock by default.
 * @returns the baseline.
 */
export function logBaseline(now = Date.now()): LogBaseline {
  return { since: now }
}

/**
 * The approvals a home's logs and the person's count do not share. Each counted approval accounts for one record with
 * its tool; the log keeps the raw reason, while the studio shows a display reason, so the tool is what pairs them. A
 * record left over was answered by something other than the person; a counted approval left over has no record, which
 * the service writes before any answer, so the logs were not where this reads them.
 * @param home - the Delorun home, which holds `sessions/`.
 * @param asks - the person's asks.
 * @param baseline - when the scenario started; every record by default.
 * @returns one line for each record or approval left over, empty when they pair.
 */
export function uncountedApprovals(home: string, asks: readonly Ask[], baseline: LogBaseline = { since: 0 }): string[] {
  const counted = new Map<string, number>()
  for (const ask of asks) {
    if (ask.kind !== 'approval') continue
    const tool = ask.tool ?? '?'
    counted.set(tool, (counted.get(tool) ?? 0) + 1)
  }
  const left: string[] = []
  for (const log of sessionLogs(home)) {
    for (const record of loggedApprovals(log).filter(written => written.time >= baseline.since)) {
      const remaining = counted.get(record.toolName) ?? 0
      if (remaining > 0) counted.set(record.toolName, remaining - 1)
      else left.push(`${describeAsk({ kind: 'approval', text: `${record.toolName}: ${record.reason}` })} in ${record.log}, which the person never saw`)
    }
  }
  for (const [tool, remaining] of counted) {
    if (remaining > 0) left.push(`${String(remaining)} approval(s) of ${tool} the person answered that no session log under ${join(home, 'sessions')} records`)
  }
  return left
}
