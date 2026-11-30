/**
 * The launcher's network options against the real kernel (stage 2 `sandbox` groundwork under L388,
 * proto/sandbox-copyback): Landlock TCP port rules (ABI 4), abstract-socket and signal scoping (ABI 6), and the
 * allow-list seccomp filter. Every case runs `test/fixtures/net-probe.c` under the launcher and reads its verdict.
 *
 * It re-runs itself inside `unshare -rn` (its own user and network namespace, loopback only), so every listener and
 * connection stays off the host's network. Skips when that namespace or the launcher is unavailable, unless
 * NALR_REQUIRE_LANDLOCK=1. NALR_LAUNCHER names a launcher other than this host's package binary. NALR_HOST_LOOPBACK=1
 * runs on the host's own loopback instead, for a machine that refuses unprivileged namespaces (stock Ubuntu 24.04):
 * its listeners then bind 127.0.0.1 ports 20171 to 20173 and one abstract socket while it runs.
 *
 *   node test/launcher-network.test.js
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = process.env.NALR_REQUIRE_LANDLOCK === '1';
const skip = (why) => {
  assert.ok(!require, `launcher-network.test: ${why}, and NALR_REQUIRE_LANDLOCK=1`);
  console.log(`launcher-network.test: SKIP — ${why}`);
  process.exit(0);
};

if (process.platform !== 'linux') skip(`the launcher only exists on linux (host: ${process.platform})`);
const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
const launcher = process.env.NALR_LAUNCHER ?? path.join(here, '..', 'packages', `linux-${arch}`, 'bin', 'landlock-run');
if (!fs.existsSync(launcher)) skip(`no launcher at ${launcher}`);

if (process.env.NALR_IN_NETNS !== '1' && process.env.NALR_HOST_LOOPBACK !== '1') {
  const inner = spawnSync('unshare', ['-rn', process.execPath, fileURLToPath(import.meta.url)], {
    env: { ...process.env, NALR_IN_NETNS: '1' },
    stdio: 'inherit',
  });
  if (inner.error !== undefined || inner.status === null) skip(`unshare -rn is not available (${inner.error?.message ?? inner.signal})`);
  process.exit(inner.status);
}

if (process.env.NALR_IN_NETNS === '1') assert.equal(spawnSync('ip', ['link', 'set', 'lo', 'up']).status, 0, 'loopback up inside the namespace');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'nalr-net-'));
process.on('exit', () => fs.rmSync(work, { recursive: true, force: true }));
const probe = path.join(work, 'net-probe');
const built = spawnSync('cc', ['-std=gnu11', '-O2', '-Wall', '-Wextra', '-Werror', '-static', '-o', probe, path.join(here, 'fixtures', 'net-probe.c')], { encoding: 'utf8' });
if (built.status !== 0) skip(`cannot build the probe: ${built.stderr || built.error?.message}`);

const ALLOWED_PORT = 20171;
const OTHER_PORT = 20172;
const BIND_PORT = 20173;
const ABSTRACT = `nalr-net-${process.pid}`;
const servers = [];
await Promise.all([ALLOWED_PORT, OTHER_PORT].map((port) => new Promise((done) => {
  const server = net.createServer((socket) => socket.destroy()).listen(port, '127.0.0.1', done);
  servers.push(server);
})));
await new Promise((done) => {
  const server = net.createServer((socket) => socket.destroy()).listen(`\0${ABSTRACT}`, done);
  servers.push(server);
});

/** The probe's verdict for one operation under the launcher with `flags`. Runs async so the listeners keep accepting. */
const under = (flags, op, arg) => new Promise((done, failed) => {
  import('node:child_process').then(({ execFile }) => {
    execFile(launcher, ['--ro', '/', ...flags, '--', probe, op, ...(arg === undefined ? [] : [String(arg)])], (error, stdout, stderr) => {
      if (error !== null && error.code === 125) { failed(new Error(`launcher refused ${flags.join(' ')}: ${stderr}`)); return; }
      done({ verdict: stdout.trim(), stderr });
    });
  });
});
const verdict = async (flags, op, arg) => (await under(flags, op, arg)).verdict;
const usage = (args) => spawnSync(launcher, args, { encoding: 'utf8' });

const abi = Number(spawnSync(probe, ['abi'], { encoding: 'utf8' }).stdout.trim());
if (abi < 1) skip('this kernel does not enforce Landlock');
let checks = 0;
const is = async (flags, op, arg, want) => {
  const got = await verdict(flags, op, arg);
  checks++;
  assert.equal(got, want, `${flags.join(' ') || '(no network options)'} ${op} ${arg ?? ''}`);
};

// Usage: the new options refuse bad input before any restriction, and --allow-udp means nothing without the filter.
for (const args of [['--connect-port', '0', '--', 'true'], ['--connect-port', '65536', '--', 'true'], ['--bind-port', 'x', '--', 'true'], ['--connect-port']]) {
  const result = usage(args);
  assert.equal(result.status, 125, args.join(' '));
  assert.match(result.stderr, /^landlock-run: usage error: --(connect|bind)-port requires a port from 1 to 65535/);
}
assert.match(usage(['--allow-udp', '--', 'true']).stderr, /usage error: --allow-udp needs --seccomp/);

// No network option: unchanged behaviour, the network is not governed.
await is([], 'connect', OTHER_PORT, 'allowed');
await is([], 'udp', OTHER_PORT, 'allowed');
await is([], 'io-uring', undefined, 'allowed');

if (abi >= 4) {
  await is(['--connect-port', ALLOWED_PORT], 'connect', ALLOWED_PORT, 'allowed');
  await is(['--connect-port', ALLOWED_PORT], 'connect', OTHER_PORT, 'denied:EACCES');
  await is(['--connect-port', ALLOWED_PORT], 'bind', BIND_PORT, 'denied:EACCES');
  await is(['--bind-port', BIND_PORT], 'bind', BIND_PORT, 'allowed');
  await is(['--bind-port', BIND_PORT], 'connect', ALLOWED_PORT, 'denied:EACCES');
  await is(['--no-tcp'], 'connect', ALLOWED_PORT, 'denied:EACCES');
  // Landlock's TCP rules do not see MPTCP sockets on every kernel; the filter refuses them (below).
} else {
  const result = usage(['--ro', '/', '--no-tcp', '--', 'true']);
  assert.equal(result.status, 125);
  assert.match(result.stderr, /TCP port rules need Landlock ABI 4/);
}

const filter = ['--seccomp'];
await is(filter, 'connect', ALLOWED_PORT, 'allowed');
await is(filter, 'udp', OTHER_PORT, 'denied:EACCES');
await is(filter, 'sctp', OTHER_PORT, 'denied:EACCES');
await is(filter, 'mptcp', OTHER_PORT, 'denied:EACCES');
await is(filter, 'vsock', undefined, 'denied:EACCES');
await is(filter, 'netlink-diag', undefined, 'denied:EACCES');
await is(filter, 'io-uring', undefined, 'denied:EACCES');
if (arch === 'x64') await is(filter, 'i386', undefined, 'denied:EACCES');
await is([...filter, '--allow-udp'], 'udp', OTHER_PORT, 'allowed');
await is([...filter, '--allow-udp'], 'sctp', OTHER_PORT, 'denied:EACCES');

// The fetch's profile from L388: TCP 443 only, UDP for DNS, scoped. 443 has no listener here, so a connect that
// passes the sandbox is refused by the empty port (ECONNREFUSED), not by the sandbox (EACCES).
if (abi >= 4) {
  const fetch = ['--connect-port', '443', '--seccomp', '--allow-udp', '--scope'];
  await is(fetch, 'connect', 443, 'denied:ECONNREFUSED');
  await is(fetch, 'connect', ALLOWED_PORT, 'denied:EACCES');
  await is(fetch, 'udp', OTHER_PORT, 'allowed');
  await is(fetch, 'mptcp', OTHER_PORT, 'denied:EACCES');
}

if (abi >= 6) {
  await is([], 'abstract', ABSTRACT, 'allowed');
  await is([], 'signal', process.pid, 'allowed');
  await is(['--scope'], 'abstract', ABSTRACT, 'denied:EPERM');
  await is(['--scope'], 'signal', process.pid, 'denied:EPERM');
} else {
  const result = await under(['--scope'], 'signal', process.pid);
  assert.match(result.stderr, /partial enforcement: abstract Unix sockets and signals are not scoped/);
}

for (const server of servers) server.close();
console.log(`launcher-network.test: ${checks} checks passed (Landlock ABI ${abi}, ${arch})`);
