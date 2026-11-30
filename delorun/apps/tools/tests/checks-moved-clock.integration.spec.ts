/**
 * The moved-clock setup against planted specs: a time bomb, a spec that fixes a date and compares the clock with it,
 * passes at the real time and fails with the clock moved forward; and the moved clock keeps pace with the real one.
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { MOVED_CLOCK_ENV } from '../src/checks/moved-clock.ts'

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url))
const SETUP = join(ROOT, 'delorun/vitest.moved-clock-setup.ts')
const directories: string[] = []

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

/** Fixes a literal date one day ahead of the real time, and compares the clock with it in the test. */
function timeBomb(): string[] {
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString()
  return [
    "import { expect, it } from 'vitest'",
    `const FIXED = new Date('${tomorrow}')`,
    "it('the clock is before the fixed date', () => {",
    '  expect(Date.now()).toBeLessThan(FIXED.getTime())',
    '})',
  ]
}

/**
 * Run a planted spec under the moved-clock setup.
 * @param days - how far the clock moves.
 * @param lines - the spec's source.
 * @returns the exit status and output.
 */
function plantedRun(days: number, lines: readonly string[] = timeBomb()): { status: number | null, output: string } {
  const directory = mkdtempSync(join(tmpdir(), 'delorun-moved-clock-spec-'))
  directories.push(directory)
  writeFileSync(join(directory, 'vitest.config.mjs'), `export default { test: { include: ['bomb.spec.mjs'], setupFiles: [${JSON.stringify(SETUP)}] } }\n`)
  writeFileSync(join(directory, 'bomb.spec.mjs'), lines.join('\n'))
  const run = spawnSync(join(ROOT, 'node_modules/.bin/vitest'), ['run', '--config', 'vitest.config.mjs'], { cwd: directory, encoding: 'utf8', env: { ...process.env, [MOVED_CLOCK_ENV]: String(days) }, timeout: 50_000 })
  expect(run.signal, run.stderr).toBeNull()
  return { status: run.status, output: `${run.stdout}${run.stderr}` }
}

describe('the moved-clock setup', () => {
  it('passes a planted fixed-date spec at the real time and fails it two days on', () => {
    expect(plantedRun(0).status).toBe(0)
    const moved = plantedRun(2)
    expect(moved.status, moved.output).toBe(1)
    expect(moved.output).toContain('the clock is before the fixed date')
  })

  it('keeps the moved clock in step with the real one, through a busy stretch and between two readings 3 ms apart', () => {
    const pace = plantedRun(400, [
      "import { expect, it } from 'vitest'",
      "it('reads the time passing', async () => {",
      '  const start = Date.now()',
      '  const real = performance.now()',
      // A synchronous stretch: a clock that advances by timer firings falls behind by most of it.
      '  while (performance.now() - real < 40) { /* busy */ }',
      '  const busy = Math.floor(performance.now() - real)',
      '  expect(Date.now() - start).toBeGreaterThanOrEqual(busy - 1)',
      '  const first = Date.now()',
      '  await new Promise(resolve => setTimeout(resolve, 3))',
      '  await new Promise(resolve => setTimeout(resolve, 3))',
      '  expect(Date.now()).toBeGreaterThan(first)',
      '  expect(Date.now() - (performance.timeOrigin + performance.now())).toBeGreaterThan(399 * 86_400_000)',
      "  expect(typeof Date()).toBe('string')",
      '  expect(new Date() instanceof Date).toBe(true)',
      '  expect(new Date(0).getTime()).toBe(0)',
      '  class Stamp extends Date {}',
      '  expect(new Stamp() instanceof Date).toBe(true)',
      '})',
    ])
    expect(pace.status, pace.output).toBe(0)
  })

  it('lets a spec spy on Date.now or replace it, and a spy that calls through reads the moved time', () => {
    const spied = plantedRun(400, [
      "import { expect, it, vi } from 'vitest'",
      'const MOVED = 399 * 86_400_000',
      "it('sees its own Date.now', () => {",
      "  const fixed = vi.spyOn(Date, 'now').mockReturnValue(5)",
      '  expect(Date.now()).toBe(5)',
      '  fixed.mockRestore()',
      '  expect(Date.now() - (performance.timeOrigin + performance.now())).toBeGreaterThan(MOVED)',
      "  const through = vi.spyOn(Date, 'now')",
      '  expect(Date.now() - (performance.timeOrigin + performance.now())).toBeGreaterThan(MOVED)',
      '  expect(through).toHaveBeenCalled()',
      '  through.mockRestore()',
      '  const own = Date.now',
      '  Date.now = () => 7',
      '  expect(Date.now()).toBe(7)',
      '  Date.now = own',
      '  expect(Date.now() - (performance.timeOrigin + performance.now())).toBeGreaterThan(MOVED)',
      '})',
      "it('reads the moved time again in the next test', () => {",
      '  expect(Date.now() - (performance.timeOrigin + performance.now())).toBeGreaterThan(MOVED)',
      '})',
    ])
    expect(spied.status, spied.output).toBe(0)
  })
})
