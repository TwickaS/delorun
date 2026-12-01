/**
 * A journey stand-in that the teardown spec runs under vitest and stops with SIGTERM to vitest's process group, as the
 * check runner stops a run: it tracks two networks whose remover appends their names to `JOURNEY_FIXTURE_OUT`, says it is
 * ready in `JOURNEY_FIXTURE_READY`, and waits.
 */
import { appendFileSync, writeFileSync } from 'node:fs'
import { it } from 'vitest'
import { removeOnSignal, trackNetwork } from '../../machine.ts'

const out = process.env['JOURNEY_FIXTURE_OUT'] ?? ''
const ready = process.env['JOURNEY_FIXTURE_READY'] ?? ''

it('waits to be stopped', async () => {
  removeOnSignal((network) => { appendFileSync(out, `${network.name}\n`) })
  for (const name of ['delorun-journey-1', 'delorun-journey-2']) trackNetwork({ id: name, name, gateway: '', image: '', ports: [], shared: '', thisComputer: [], owner: '' })
  writeFileSync(ready, `${String(process.pid)}\n`)
  await new Promise(() => undefined)
}, 600_000)
