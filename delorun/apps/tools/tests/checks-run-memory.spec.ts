/**
 * A check's recorded memory counts every process it starts, including a script that `pnpm run` starts in a process
 * group of its own, and a descendant that outlives its parent.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Planned } from '../src/checks/plan.ts'
import { checkResidentBytes, runPlan, type ProcessSample } from '../src/checks/run.ts'

const MIB = 1024 ** 2

const proc = (pid: number, ppid: number, pgrp: number, mib: number, start = pid): ProcessSample => ({ pid, ppid, pgrp, start, residentBytes: mib * MIB })

describe('checkResidentBytes', () => {
  it('counts a descendant that leads a process group of its own, as `pnpm run` starts a script', () => {
    // 100 is the check (pnpm), 101 the script's shell in group 101, 102 the compiler under it.
    const processes = [proc(100, 1, 100, 40), proc(101, 100, 101, 2), proc(102, 101, 101, 8000), proc(200, 1, 200, 500)]
    expect(checkResidentBytes(100, processes, new Map())).toBe(8042 * MIB)
  })

  it('counts a member of the check\'s group whose parent has exited', () => {
    expect(checkResidentBytes(100, [proc(100, 1, 100, 10), proc(103, 1, 100, 300)], new Map())).toBe(310 * MIB)
  })

  it('keeps counting a descendant after it is adopted outside the check\'s tree, and not a new process given its pid', () => {
    const known = new Map<number, number>()
    expect(checkResidentBytes(100, [proc(100, 1, 100, 10), proc(101, 100, 101, 20), proc(102, 101, 101, 300)], known)).toBe(330 * MIB)
    // 101 exits and 102 is adopted by init with its own descendant 104.
    expect(checkResidentBytes(100, [proc(100, 1, 100, 10), proc(102, 1, 101, 300), proc(104, 102, 101, 50)], known)).toBe(360 * MIB)
    // A later process given pid 102 is not the check's.
    expect(checkResidentBytes(100, [proc(100, 1, 100, 10), proc(102, 1, 102, 900, 9999)], known)).toBe(10 * MIB)
  })

  it('counts no process outside the check', () => {
    expect(checkResidentBytes(100, [proc(200, 1, 200, 500), proc(201, 200, 200, 500)], new Map())).toBe(0)
  })
})

describe('runPlan records a check\'s memory', () => {
  // The check starts a child in a process group of its own, as `pnpm run` does, and the child holds 256 MiB.
  const script = [
    'const { spawn } = require("node:child_process")',
    'const child = spawn(process.execPath, ["-e", "const b = Buffer.alloc(256 * 1024 * 1024, 1); setTimeout(() => b.length, 2500)"], { detached: true, stdio: "ignore" })',
    'child.on("exit", code => process.exit(code ?? 1))',
  ].join('; ')
  const check = { id: 'held', needs: [], cpus: 1, memoryBytes: 1, cwd: '.', command: [process.execPath, '-e', script], environment: {}, reason: 'test', tiers: [] } as Planned

  it.runIf(process.platform === 'linux')('including a child in a process group of its own', async () => {
    const logDir = mkdtempSync(join(tmpdir(), 'checks-run-memory-'))
    try {
      const [result] = await runPlan([check], { root: '.', env: process.env, logDir, cpus: 1, memoryBytes: 4 * 1024 * MIB, bail: false, report: () => undefined })
      expect(result?.outcome).toBe('passed')
      expect(result?.peakBytes).toBeGreaterThan(256 * MIB)
    } finally {
      rmSync(logDir, { recursive: true, force: true })
    }
  })
})
