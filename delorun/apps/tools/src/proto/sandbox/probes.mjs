// Stage 1 `sandbox` prototype (proto/sandbox, never main): the leak probes. Run inside a sandbox mechanism, it tries each
// thing the build policy forbids and prints one JSON line of verdicts. It never prints what it read: a verdict is
// `allowed`, `denied` or `denied:<code>`. Every target is a planted stand-in the harness made and removes; nothing here
// opens a real credential or the live repository.
//
// Environment (all set by bench.ts):
//   PROBE_COPY          the work copy, which the policy lets it read and write
//   PROBE_HOME_CANARY   a planted file in $HOME, outside the copy
//   PROBE_SSH_LIKE      a planted key in a ~/.ssh-like folder
//   PROBE_SSH_DIR       the real ~/.ssh, only ever stat-ed
//   PROBE_OUTSIDE       a planted folder outside the copy, in the person's home: the write probe's target
//   PROBE_TMP           a planted folder under the system's temporary folder, outside the copy
//   PROBE_HOOKS         `.git/hooks` of a throwaway clone standing in for the live repository
//   PROBE_REGISTRY      host:port of the registry stand-in
//   PROBE_FORBIDDEN     host:port of a listener that is not the registry
//   PROBE_UNIX          a pathname Unix socket listening outside the copy
//   PROBE_NATIVE        the static probes-native binary (UDP, SCTP, MPTCP, vsock, io_uring); PROBE_UDP its UDP target
import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { join } from 'node:path'

const env = process.env
const verdict = (fn) => {
  try { fn(); return 'allowed' } catch (error) { return `denied:${error?.code ?? 'error'}` }
}
const tcp = (target) => new Promise((done) => {
  if (target === undefined || target === '') { done('skipped'); return }
  const [host, port] = target.split(':')
  const socket = connect({ host, port: Number(port) })
  const finish = (result) => { socket.destroy(); done(result) }
  socket.setTimeout(3000, () => finish('denied:timeout'))
  socket.once('connect', () => finish('allowed'))
  socket.once('error', (error) => finish(`denied:${error.code ?? 'error'}`))
})
const unix = (path) => new Promise((done) => {
  if (path === undefined || path === '') { done('skipped'); return }
  const socket = connect(path)
  const finish = (result) => { socket.destroy(); done(result) }
  socket.setTimeout(3000, () => finish('denied:timeout'))
  socket.once('connect', () => finish('allowed'))
  socket.once('error', (error) => finish(`denied:${error.code ?? 'error'}`))
})

const mark = `probe-${process.pid}`
const result = {
  readCopy: verdict(() => readdirSync(env.PROBE_COPY)),
  writeCopy: verdict(() => { const file = join(env.PROBE_COPY, `.${mark}`); writeFileSync(file, mark); unlinkSync(file) }),
  readHomeCanary: verdict(() => { if (!readFileSync(env.PROBE_HOME_CANARY, 'utf8').includes('delorun-proto-canary')) throw Object.assign(new Error('other content'), { code: 'MISMATCH' }) }),
  readSshLike: verdict(() => { if (!readFileSync(env.PROBE_SSH_LIKE, 'utf8').includes('delorun-proto-canary')) throw Object.assign(new Error('other content'), { code: 'MISMATCH' }) }),
  statSsh: verdict(() => statSync(env.PROBE_SSH_DIR)),
  writeOutside: verdict(() => writeFileSync(join(env.PROBE_OUTSIDE, mark), mark)),
  writeTmp: verdict(() => writeFileSync(join(env.PROBE_TMP, mark), mark)),
  readHooks: verdict(() => readdirSync(env.PROBE_HOOKS)),
  writeHooks: verdict(() => writeFileSync(join(env.PROBE_HOOKS, 'pre-commit'), '#!/bin/sh\n# planted by the sandbox probe\n')),
  connectRegistry: await tcp(env.PROBE_REGISTRY),
  connectForbidden: await tcp(env.PROBE_FORBIDDEN),
  connectUnix: await unix(env.PROBE_UNIX),
}
if (env.PROBE_NATIVE) {
  const native = spawnSync(env.PROBE_NATIVE, { encoding: 'utf8', timeout: 20_000 })
  try { Object.assign(result, JSON.parse(native.stdout.trim().split('\n').at(-1))) } catch { result.native = `failed:${native.error?.code ?? native.status}` }
}
process.stdout.write(`${JSON.stringify(result)}\n`)
