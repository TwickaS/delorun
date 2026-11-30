/**
 * `--reap` against the real kernel (stage 2 `sandbox` groundwork under L388, proto/sandbox-copyback). A build's
 * copy-back may start only when no build process is alive; Landlock has no pid namespace, so the launcher stays as a
 * child subreaper and kills what the command left. The command here leaves a background process, a `setsid` one and
 * a double-forked one, and writes their pids; without `--reap` they outlive the launcher, with it none does.
 *
 * Every process it starts is a `sleep` whose pid it recorded, and the test stops survivors by pid. NALR_LAUNCHER
 * names a launcher other than this host's package binary.
 *
 *   node test/launcher-reap.test.js
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const skip = (why) => {
  assert.ok(process.env.NALR_REQUIRE_LANDLOCK !== '1', `launcher-reap.test: ${why}, and NALR_REQUIRE_LANDLOCK=1`);
  console.log(`launcher-reap.test: SKIP — ${why}`);
  process.exit(0);
};
if (process.platform !== 'linux') skip(`the launcher only exists on linux (host: ${process.platform})`);
const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
const launcher = process.env.NALR_LAUNCHER ?? path.join(here, '..', 'packages', `linux-${arch}`, 'bin', 'landlock-run');
if (!fs.existsSync(launcher)) skip(`no launcher at ${launcher}`);
if (spawnSync(launcher, ['--probe'], { encoding: 'utf8' }).status !== 0) skip('this kernel does not enforce Landlock');

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'nalr-reap-'));
const pidsFile = path.join(work, 'pids');
// Three ways to outlive the command: a background child, a new session, and a double fork.
const script = `
sleep 300 & echo $! >> ${pidsFile}
setsid sh -c 'echo $$ >> ${pidsFile}; exec sleep 300' &
( sleep 300 & echo $! >> ${pidsFile} ) &
sleep 0.5
exit 7
`;
const alive = (pid) => {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return !/^\d+ \(.*\) Z /s.test(stat);
  } catch {
    return false;
  }
};
const pids = () => fs.readFileSync(pidsFile, 'utf8').trim().split('\n').map(Number).filter((pid) => pid > 0);
const stopAll = (list) => { for (const pid of list) { try { process.kill(pid, 'SIGKILL'); } catch {} } };

try {
  const grants = ['--ro', '/', '--rw', work, '--rw', '/dev/null'];
  const without = spawnSync(launcher, [...grants, '--', 'sh', '-c', script], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(without.status, 7);
  const leftWithout = pids();
  assert.equal(leftWithout.length, 3, 'the command recorded three pids');
  const survivors = leftWithout.filter(alive);
  stopAll(leftWithout);
  assert.ok(survivors.length >= 1, 'without --reap, processes outlive the launcher (the case --reap exists for)');

  fs.rmSync(pidsFile);
  const withReap = spawnSync(launcher, [...grants, '--scope', '--reap', '--', 'sh', '-c', script], { encoding: 'utf8', timeout: 30_000 });
  const leftWith = pids();
  stopAll(leftWith);
  assert.equal(withReap.status, 7, `the command's status passes through: ${withReap.stderr}`);
  assert.equal(leftWith.length, 3);
  assert.deepEqual(leftWith.filter(alive), [], 'with --reap, nothing the command started is alive when the launcher exits');
  assert.match(withReap.stderr, /landlock-run: reaped \d+ process(es)? the command left running/);

  const unscoped = spawnSync(launcher, [...grants, '--reap', '--', 'true'], { encoding: 'utf8' });
  assert.equal(unscoped.status, 0);
  assert.match(unscoped.stderr, /--reap without --scope: the command can signal the launcher/);

  const failing = spawnSync(launcher, ['--ro', '/', '--reap', '--scope', '--', path.join(work, 'missing')], { encoding: 'utf8' });
  assert.equal(failing.status, 125);
  assert.match(failing.stderr, /landlock-run: exec failed/);
  console.log(`launcher-reap.test: passed (${survivors.length} of 3 outlived the launcher without --reap; none with it)`);
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
