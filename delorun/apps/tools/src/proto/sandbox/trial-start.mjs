// Stage 1 `sandbox` prototype (proto/sandbox, never main): a trial start of the Host, run inside the mechanism so the
// start and its readiness poll share one network namespace. It starts `delorun start --foreground` from the work copy
// against the trial home, polls `GET /` on the trial port until it answers, then stops the Host and prints one JSON line:
// `{ "readyMs": <ms from spawn to the first answer> }`, or `{ "error": "..." }`.
//
//   node trial-start.mjs <copy> <home> <port>
import { spawn } from 'node:child_process'
import { request } from 'node:http'
import { join } from 'node:path'

const [copy, home, port] = process.argv.slice(2)
const cli = join(copy, 'delorun/apps/cli')
const began = Date.now()
const host = spawn(join(copy, 'node_modules/.bin/tsx'), ['src/bin.ts', 'start', '--foreground'], {
  cwd: cli,
  env: { ...process.env, DELORUN_HOME: home, HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost' },
  stdio: ['ignore', 'pipe', 'pipe'],
  detached: true,
})
// The first 3000 characters name a failure's cause; the last 4000 its outcome.
let head = '', log = ''
const keep = (chunk) => { if (head.length < 3000) head = (head + chunk).slice(0, 3000); log = (log + chunk).slice(-4000) }
host.stdout.on('data', keep)
host.stderr.on('data', keep)
let exited = false
host.on('exit', () => { exited = true })

const answers = () => new Promise((done) => {
  const req = request({ host: '127.0.0.1', port: Number(port), path: '/', timeout: 1000 }, (res) => { res.resume(); done(res.statusCode !== undefined) })
  req.on('error', () => done(false))
  req.on('timeout', () => { req.destroy(); done(false) })
  req.end()
})

const stop = async () => {
  try { process.kill(-host.pid, 'SIGTERM') } catch { /* gone */ }
  for (let i = 0; i < 50 && !exited; i++) await new Promise(r => setTimeout(r, 100))
  if (!exited) try { process.kill(-host.pid, 'SIGKILL') } catch { /* gone */ }
}

let readyMs
while (Date.now() - began < 180_000 && !exited) {
  if (await answers()) { readyMs = Date.now() - began; break }
  await new Promise(r => setTimeout(r, 250))
}
await stop()
process.stdout.write(`${JSON.stringify(readyMs === undefined ? { error: exited ? 'the Host exited' : 'no answer in 180 s', head, log: log.slice(-1500) } : { readyMs })}\n`)
process.exit(readyMs === undefined ? 1 : 0)
