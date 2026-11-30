/**
 * Prototype (proto/resume): summarise `run.ts --runs N` output. Run 1 of each case is the cold run (the first process
 * of that case: module compile caches and the store's directory are new); the median is over runs 2 to N, the warm
 * runs. Prints one Markdown table row per case.
 *
 * Usage: node --import tsx summarise.ts < runs.jsonl
 * @module
 */
import { text } from 'node:stream/consumers'

type Run = Record<string, unknown> & { run: number; case: string }

const FIELDS = ['pauseMs', 'drainMs', 'stopMs', 'spawnBootMs', 'resumeMs', 'finishMs', 'restWaitMs'] as const

function median(values: readonly number[]): number | undefined {
  if (values.length === 0) return undefined
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[middle] : Math.round((sorted[middle - 1]! + sorted[middle]!) / 2)
}

const runs = (await text(process.stdin)).split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line) as Run)
const cases = [...new Set(runs.map(run => run.case))]
console.log(`| case | runs | resumed | ${FIELDS.map(field => `${field} warm (cold)`).join(' | ')} | effects | requests |`)
console.log(`|${' --- |'.repeat(FIELDS.length + 5)}`)
for (const name of cases) {
  const all = runs.filter(run => run.case === name)
  const cold = all.find(run => run.run === 1)
  const warm = all.filter(run => run.run !== 1)
  const cells = FIELDS.map((field) => {
    const value = median(warm.map(run => run[field]).filter((entry): entry is number => typeof entry === 'number'))
    const first = cold?.[field]
    return value === undefined ? '' : `${value} (${typeof first === 'number' ? first : '-'})`
  })
  const resumed = all.filter(run => run.resumed === true).length
  const distinct = (key: string): string => [...new Set(all.map(run => JSON.stringify(run[key])))].join(' / ')
  console.log(`| ${name} | ${all.length} | ${resumed} | ${cells.join(' | ')} | ${distinct('effects')} | ${distinct('requests')} |`)
}
