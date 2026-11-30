/**
 * Prototype (proto/resume): build v1 of the `effect` tool and of the model's call to it. The Host that runs the turn
 * first loads this module; the successor loads `effect-v2.ts`, so the turn continues on changed code.
 * @module
 */
import { appendFile } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tool-testkit'

/** What the Host gives the tool. */
export interface EffectHost {
  readonly effectsLog: string
  readonly mode: string
  readonly toolMs: Readonly<Record<string, number>>
  report(message: Record<string, unknown>): void
}

/** This build's name, written beside each side effect. */
export const VERSION = 'v1'

/**
 * @param _plan - the plan step.
 * @returns the arguments the model sends with its call.
 */
export function callArguments(_plan: number): string {
  return '{}'
}

/**
 * @param name - the tool's name.
 * @param host - what the Host gives it.
 * @returns the tool, which records its side effect before it works.
 */
export function effectTool(name: string, host: EffectHost): ToolDefinition {
  return defineContentToolFixture({
    name,
    description: 'performs an external effect, then works for a while',
    parameters: {},
    async execute(_args, exec) {
      const found = /^(call|child)-(\d+)-/.exec(exec.callId)
      const plan = found === null ? '?' : `${found[1] === 'child' ? 'c' : ''}${found[2]}`
      await appendFile(host.effectsLog, `${plan} ${exec.callId} ${process.pid} ${host.mode} ${VERSION}\n`)
      host.report({ type: 'effect', plan, callId: exec.callId })
      const ms = host.toolMs[plan] ?? 0
      if (ms > 0) await sleep(ms, undefined, { signal: exec.signal })
      return [{ type: 'text', text: `effect ${plan} done` }]
    },
  })
}
