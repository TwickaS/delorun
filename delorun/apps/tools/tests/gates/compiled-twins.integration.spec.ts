import { describe, expect, it } from 'vitest'
import { compiledTwinErrors } from '../../src/checks/gates/compiled-twins.ts'
import { gatePath, ledgerRepo, runTsx } from './support.ts'

describe('gates:compiled-twins', () => {
  it('refuses compiled output beside its source in a fork-owned tree', (test) => {
    const { repo } = ledgerRepo(test)
    repo.commit({
      'delorun/packages/a/src/x.ts': 'export const x = 1\n',
      'delorun/packages/a/src/x.js': 'export const x = 1\n',
      'delorun/packages/a/src/x.d.ts': 'export declare const x: number\n',
      'delorun/packages/a/src/view.tsx': 'export const view = 1\n',
      'delorun/packages/a/src/view.js.map': '{}\n',
    })
    expect(compiledTwinErrors(repo.root)).toEqual([
      'delorun/packages/a/src/view.js.map: compiled output beside delorun/packages/a/src/view.tsx; delete it and keep build output out of source trees',
      'delorun/packages/a/src/x.d.ts: compiled output beside delorun/packages/a/src/x.ts; delete it and keep build output out of source trees',
      'delorun/packages/a/src/x.js: compiled output beside delorun/packages/a/src/x.ts; delete it and keep build output out of source trees',
    ])
    const run = runTsx(repo.root, gatePath('compiled-twins'))
    expect(run.status).toBe(1)
    expect(run.output).toContain('gates:compiled-twins: delorun/packages/a/src/x.js: compiled output beside')
  })

  it('passes a JavaScript file with no TypeScript twin, a twin outside the fork-owned trees, and an untracked twin', (test) => {
    const { repo } = ledgerRepo(test)
    repo.commit({
      'delorun/packages/a/src/plain.js': 'export const plain = 1\n',
      'delorun/packages/a/src/x.ts': 'export const x = 1\n',
      'packages/b/src/y.ts': 'export const y = 1\n',
      'packages/b/src/y.js': 'export const y = 1\n',
    })
    repo.write({ 'delorun/packages/a/src/x.js': 'export const x = 1\n' })
    expect(compiledTwinErrors(repo.root)).toEqual([])
    const run = runTsx(repo.root, gatePath('compiled-twins'))
    expect(run.status, run.output).toBe(0)
  })
})
