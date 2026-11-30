/**
 * Stage 2 `sandbox` groundwork (proto/sandbox-copyback, never main): the copy-back step of `e2e.sh`. For each
 * `<name>=<source>` argument it copies the source to `<destinations>/<name>` with copyBack and prints one JSON line:
 * the report and time on success, or the refusal's code and path. Run by e2e.sh after the confined build has exited.
 *
 *   tsx e2e-copy-back.ts <destinations> <name>=<source>...
 *
 * @module @delorun/tools/proto/sandbox-copyback/e2e-copy-back
 */
import { join } from 'node:path'
import { copyBack, CopyBackRefused } from './copy-back.ts'

const [destinations, ...cases] = process.argv.slice(2)
if (destinations === undefined || cases.length === 0) {
  process.stderr.write('usage: e2e-copy-back.ts <destinations> <name>=<source>...\n')
  process.exit(2)
}
for (const item of cases) {
  const equals = item.indexOf('=')
  const name = item.slice(0, equals)
  const from = item.slice(equals + 1)
  const start = performance.now()
  try {
    const report = copyBack({ from, to: join(destinations, name) })
    process.stdout.write(`${JSON.stringify({ case: name, copied: report, ms: Math.round(performance.now() - start) })}\n`)
  } catch (error) {
    if (!(error instanceof CopyBackRefused)) throw error
    process.stdout.write(`${JSON.stringify({ case: name, refused: error.code, path: error.path, ms: Math.round(performance.now() - start) })}\n`)
  }
}
