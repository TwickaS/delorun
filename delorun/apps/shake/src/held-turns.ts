/**
 * Turns a scenario holds open across a restart or an update: a `bash` call that records its step in the chat's folder
 * and, when held, waits there until the scenario releases it, so the restart or update always finds the turn running.
 * With it, what a scenario reads back: the steps that ran, the chat's turn ends, and the home log's messages.
 *
 * @module @delorun/shake/held-turns
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PROFILE, type InstalledHome } from './fixtures/home.ts'
import { toolCall } from './scenario.ts'
import type { ScriptedReply } from './standins/model.ts'
import { PROJECT_DIRECTORY, type ShakeStudio } from './studio.ts'

/** The file each call appends its step to, in the chat's folder. */
const EFFECTS = 'effects.log'

/** How long a held call waits for its release at most, in tenths of a second, so a failed run never hangs on it. */
const HOLD_TENTHS = 1800

/** How long a turn has to end once the restart or update has returned. */
const TURN_END_TIMEOUT_MS = 120_000

/**
 * A `bash` call that appends its step to the chat's effects file, then, when it is held, waits for its release.
 * @param step - the step's name, which is also the call's id.
 * @param held - whether it waits for {@link HeldTurns.release}.
 * @returns the reply.
 */
export function recordStep(step: string, held: boolean): ScriptedReply {
  const hold = held ? `; for i in $(seq ${String(HOLD_TENTHS)}); do [ -f ${step}.release ] && break; sleep 0.1; done` : ''
  return toolCall(step, 'bash', { command: `echo ${step} >> ${EFFECTS}${hold}`, description: `record ${step}` })
}

/**
 * Wait for a condition, checking it every tenth of a second.
 * @param what - what is waited for, for the failure.
 * @param ready - the condition.
 * @param timeoutMs - the deadline.
 * @throws AssertionError when the condition does not hold in time.
 */
export async function until(what: string, ready: () => boolean, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!ready()) {
    if (Date.now() > deadline) assert.fail(`${what} did not happen within ${String(timeoutMs / 1000)} s`)
    await new Promise(resolve => { setTimeout(resolve, 100) })
  }
}

/**
 * Each turn end a chat's history holds, by the kind of its reason.
 * @param history - the history, as {@link ShakeStudio.history} gives it.
 * @returns the kinds, in order.
 */
export function turnEnds(history: string): readonly string[] {
  const ends: string[] = []
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) { for (const item of value) walk(item); return }
    if (typeof value !== 'object' || value === null) return
    const record = value as Record<string, unknown>
    if (record.type === 'turn/end') {
      const data = record.data as { reason?: { kind?: unknown } } | undefined
      ends.push(String(data?.reason?.kind))
      return
    }
    for (const item of Object.values(record)) walk(item)
  }
  walk(JSON.parse(history))
  return ends
}

/** What a scenario with held turns reads and does in one home. */
export interface HeldTurns {
  /** The steps the calls recorded, in order. */
  effects(): readonly string[]
  /**
   * How many of the home log's messages are a text, alone or followed by the line's data.
   * @param text - the text.
   */
  logged(text: string): number
  /**
   * Release a held call.
   * @param step - its step.
   */
  release(step: string): void
  /**
   * Wait until a chat's history holds a number of turn ends.
   * @param studio - the studio.
   * @param sessionId - the chat.
   * @param count - how many.
   * @returns the turn ends' kinds.
   */
  turnsEnded(studio: ShakeStudio, sessionId: string, count: number): Promise<readonly string[]>
}

/**
 * Held turns in a home whose chats run in the studio's project folder.
 * @param home - the installed home.
 * @returns them.
 */
export function heldTurns(home: InstalledHome): HeldTurns {
  const folder = join(home.root.home, PROJECT_DIRECTORY)
  const log = join(home.root.delorunHome, 'logs', `home-${PROFILE}`, 'home.log')
  return {
    effects() {
      const file = join(folder, EFFECTS)
      return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(line => line !== '') : []
    },
    logged(text) {
      if (!existsSync(log)) return 0
      // A line that does not parse is no message.
      return readFileSync(log, 'utf8').split('\n').filter((line) => {
        try {
          const message = (JSON.parse(line) as { msg?: unknown }).msg
          return message === text || (typeof message === 'string' && message.startsWith(`${text} {`))
        } catch {
          return false
        }
      }).length
    },
    release(step) {
      writeFileSync(join(folder, `${step}.release`), '')
    },
    async turnsEnded(studio, sessionId, count) {
      const deadline = Date.now() + TURN_END_TIMEOUT_MS
      for (;;) {
        const ends = turnEnds(await studio.history(sessionId))
        if (ends.length >= count) return ends
        if (Date.now() > deadline) assert.fail(`the chat has ${String(ends.length)} turn end(s) ${String(TURN_END_TIMEOUT_MS / 1000)} s on, not ${String(count)}`)
        await new Promise(resolve => { setTimeout(resolve, 1000) })
      }
    },
  }
}
