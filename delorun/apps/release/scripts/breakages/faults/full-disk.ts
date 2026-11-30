/**
 * A full disk, without root. The start runs in a user and mount namespace of its own (`unshare -rm`) where the home's
 * `HOME` folder, and so the Delorun home, is an overlay over itself whose upper layer is a small tmpfs filled to the
 * last byte: everything reads as before, and every write, new file or change, fails with ENOSPC. `TMPDIR` points into
 * the same full tmpfs. A nested user namespace maps the run back to the caller's own uid, so Delorun runs as the person
 * and not as namespace root. The npm cache stays writable, so the launcher itself starts; what is measured is Delorun.
 *
 * Nothing outside the namespace changes, so `plant` only records that the fault is in force and `undo` removes the
 * record. `check` builds the namespace and tries one write into the home, so it shows ENOSPC is what a write meets
 * there, not only that the record exists. `start` runs the start, `status`, `doctor` and `stop` inside the namespace and reports them together, since a
 * Host started there writes only into the overlay, which the commands outside it do not see.
 *
 * @module breakages/faults/full-disk
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Fault } from '../fault.ts'
import { runIn, type BreakageHome, type Finished } from '../home.ts'

const ID = 'full-disk'
/** The tmpfs's size; the overlay's work directory needs a little of it before the fill. */
const TMPFS_SIZE = '4m'

function marker(home: BreakageHome): string {
  return join(home.stash, `${ID}.json`)
}

/** Quote one word for `sh`. */
function quoted(word: string): string {
  return `'${word.replaceAll("'", "'\\''")}'`
}

/**
 * Run a shell command in a fresh full-disk namespace: the home an overlay over itself on a full tmpfs, `TMPDIR` on the
 * same tmpfs, and the command mapped back to the caller's uid.
 * @param home - the home.
 * @param inner - the command, for `sh -c`.
 * @param timeoutMs - how long it may take.
 * @returns what it printed and its exit code.
 */
function inFullDisk(home: BreakageHome, inner: string, timeoutMs: number): Promise<Finished> {
  const space = join(home.stash, `${ID}-mount`)
  mkdirSync(space, { recursive: true, mode: 0o700 })
  const outer = [
    'set -e',
    `mount -t tmpfs -o size=${TMPFS_SIZE} tmpfs ${quoted(space)}`,
    `mkdir ${quoted(join(space, 'upper'))} ${quoted(join(space, 'work'))} ${quoted(join(space, 'tmp'))}`,
    `mount -t overlay overlay -o lowerdir=${quoted(home.paths.home)},upperdir=${quoted(join(space, 'upper'))},workdir=${quoted(join(space, 'work'))},userxattr ${quoted(home.paths.home)}`,
    `dd if=/dev/zero of=${quoted(join(space, 'fill'))} bs=64k 2>/dev/null || true`,
    `echo "breakages: $(df -h ${quoted(space)} | tail -n 1)"`,
    `exec unshare -U --map-user=${String(process.getuid?.() ?? 1000)} --map-group=${String(process.getgid?.() ?? 1000)} env TMPDIR=${quoted(join(space, 'tmp'))} sh -c ${quoted(inner)}`,
  ].join('\n')
  return runIn(home, 'unshare', ['-rm', 'sh', '-c', outer], { timeoutMs })
}

export const fullDisk: Fault = {
  id: ID,
  summary: 'every write to the home and to TMPDIR fails with ENOSPC (an overlay over a full tmpfs, in a namespace)',
  plant(home) {
    mkdirSync(home.stash, { recursive: true, mode: 0o700 })
    writeFileSync(marker(home), JSON.stringify({ size: TMPFS_SIZE }))
    return Promise.resolve()
  },
  async check(home) {
    if (!existsSync(marker(home))) return { present: false, detail: 'no full-disk record' }
    const probe = join(home.paths.delorun, `.${ID}-probe`)
    const tried = await inFullDisk(home, `printf x > ${quoted(probe)}; echo "breakages: probe exit $?"`, 60_000)
    const full = /No space left on device/u.test(tried.output) && /breakages: probe exit [1-9]/u.test(tried.output)
    return { present: full, detail: full ? 'a write into the home in the namespace fails with ENOSPC' : `a write into the home in the namespace did not fail with ENOSPC: ${tried.output.trim().split('\n').at(-1) ?? ''}` }
  },
  undo(home) {
    rmSync(marker(home), { force: true })
    // The mount point the start made; its tmpfs went with the namespace, so it is an empty folder.
    rmSync(join(home.stash, `${ID}-mount`), { recursive: true, force: true })
    return Promise.resolve()
  },
  async start(home): Promise<Finished> {
    const npx = join(dirname(process.execPath), 'npx')
    const command = (args: string): string => `${quoted(npx)} --yes --package=${quoted(home.launcher)} -- delorun ${args}`
    const inner = [
      `${command('start')}; echo "breakages: start exit $?"`,
      `echo '== status'; ${command('status')}`,
      `echo '== doctor'; ${command(`doctor --port ${String(home.studioPort)}`)}`,
      `echo '== logs'; tail -n 20 ${quoted(join(home.paths.delorun, 'logs', `home-${home.profile}`, 'home.log'))} 2>&1`,
      `echo '== stop'; ${command('stop')}`,
    ].join('; ')
    const finished = await inFullDisk(home, inner, 600_000)
    const status = /breakages: start exit (\d+)/u.exec(finished.output)?.[1]
    return { ...finished, status: status === undefined ? finished.status : Number(status) }
  },
}
