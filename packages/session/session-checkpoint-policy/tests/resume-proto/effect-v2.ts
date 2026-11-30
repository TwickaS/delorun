/**
 * Prototype (proto/resume): build v2 of the `effect` tool and of the model's call to it, which the successor Host
 * loads. Against v1 it changes the tool's description and schema (a required `note` parameter) and the model's call
 * (it sends the note), and the result's text. A v1 call already in the log has no note; the successor never runs it
 * again, so the change only meets the calls made after the restart.
 * @module
 */
import { appendFile } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import type { EffectHost } from './effect-v1.ts'

/** This build's name, written beside each side effect. */
export const VERSION = 'v2'

/**
 * @param plan - the plan step.
 * @returns the arguments the model sends with its call.
 */
export function callArguments(plan: number): string {
  return JSON.stringify({ note: `step ${String(plan)}` })
}

/**
 * @param name - the tool's name.
 * @param host - what the Host gives it.
 * @returns the tool, which records its side effect and its note before it works.
 */
export function effectTool(name: string, host: EffectHost): ToolDefinition {
  return defineContentToolFixture({
    name,
    description: 'performs an external effect with a note, then works for a while',
    parameters: { note: { type: 'string', required: true, description: 'What the effect is for.' } },
    async execute(args, exec) {
      const found = /^(call|child)-(\d+)-/.exec(exec.callId)
      const plan = found === null ? '?' : `${found[1] === 'child' ? 'c' : ''}${found[2]}`
      await appendFile(host.effectsLog, `${plan} ${exec.callId} ${process.pid} ${host.mode} ${VERSION} note=${JSON.stringify(args.note)}\n`)
      host.report({ type: 'effect', plan, callId: exec.callId })
      const ms = host.toolMs[plan] ?? 0
      if (ms > 0) await sleep(ms, undefined, { signal: exec.signal })
      return [{ type: 'text', text: `effect ${plan} done (${args.note})` }]
    },
  })
}
