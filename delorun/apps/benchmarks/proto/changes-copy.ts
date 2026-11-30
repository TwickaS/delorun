/**
 * Stage 1 `measure`: what Changes costs per reload of a linked plugin while protection is off. Times the two steps
 * `loadUnreviewed` runs before the Host reloads (`delorun/packages/changes/src/unreviewed.ts`): reading the folder into
 * the content store (`storeFolderContent`, with the profile's scan cache) and putting that content in the active
 * directory (`holdContent`). Cold is the first read into an empty store; warm is a read after a one-line change of the
 * plugin's built `lib/index.js`, as a rebuild makes.
 *
 * Usage, from the repository root:
 *   node_modules/.bin/tsx delorun/apps/benchmarks/proto/changes-copy.ts <home base> <plugin folder>... [--runs 5]
 * Each folder gets its own throwaway home under the base (which must exist, mode 0700, and be short enough for a
 * home's sockets). The folder's `lib/index.js` is restored at the end.
 * @module
 */
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { holdContent, storeFolderContent } from '../../../packages/changes/src/enforce.ts'

const args = process.argv.slice(2)
const runsAt = args.indexOf('--runs')
const runs = runsAt === -1 ? 5 : Number(args[runsAt + 1])
const positional = runsAt === -1 ? args : args.filter((_, index) => index !== runsAt && index !== runsAt + 1)
const [base, ...folders] = positional
if (base === undefined || folders.length === 0) throw new Error('usage: changes-copy.ts <home base> <plugin folder>... [--runs N]')

/**
 * The median of some numbers.
 * @param values - the numbers.
 * @returns their median.
 */
function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2
}

/**
 * Time one asynchronous step.
 * @param step - the step.
 * @returns its result and milliseconds.
 */
async function timed<T>(step: () => Promise<T>): Promise<{ readonly value: T, readonly ms: number }> {
  const started = performance.now()
  const value = await step()
  return { value, ms: Math.round(performance.now() - started) }
}

console.log(['folder', 'step', 'cold_ms', 'warm_median_ms', 'warm_min_ms', 'warm_max_ms', 'n'].join('\t'))
for (const folder of folders) {
  const home = mkdtempSync(join(base, 'cc-'))
  const scanCache = join(home, 'changes', 'profiles', 'default', 'scan-cache.json')
  mkdirSync(join(home, 'changes', 'profiles', 'default'), { recursive: true, mode: 0o700 })
  const active = join(home, 'changes', 'profiles', 'default', 'active', 'plugin')
  const built = join(folder, 'lib', 'index.js')
  const original = readFileSync(built, 'utf8')
  try {
    const stored = await timed(() => storeFolderContent(home, folder, scanCache, 'off'))
    if (stored.value.kind !== 'stored') throw new Error(`${folder}: ${stored.value.detail}`)
    const held = await timed(() => holdContent(home, active, stored.value.kind === 'stored' ? stored.value.version : undefined))
    const storeWarm: number[] = []
    const holdWarm: number[] = []
    for (let run = 1; run <= runs; run++) {
      appendFileSync(built, `// measure ${String(run)}\n`)
      const again = await timed(() => storeFolderContent(home, folder, scanCache, 'off'))
      if (again.value.kind !== 'stored') throw new Error(`${folder}: ${again.value.detail}`)
      storeWarm.push(again.ms)
      const version = again.value.version
      holdWarm.push((await timed(() => holdContent(home, active, version))).ms)
    }
    console.log([folder, 'store', stored.ms, median(storeWarm), Math.min(...storeWarm), Math.max(...storeWarm), runs].join('\t'))
    console.log([folder, 'hold', held.ms, median(holdWarm), Math.min(...holdWarm), Math.max(...holdWarm), runs].join('\t'))
  } finally {
    writeFileSync(built, original)
    rmSync(home, { recursive: true, force: true })
  }
}
