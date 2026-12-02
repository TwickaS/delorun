/**
 * `delorun doctor` on a disk that is really full: the launcher's entry runs in a user and mount namespace of its own
 * (`unshare -rm`, no root) where the Delorun home is an overlay over itself whose upper layer is a small tmpfs filled
 * to the last byte, as the stage 1 `full-disk` fault builds it. Every write into the home fails with ENOSPC there. The
 * temporary folder stays on the real disk, so Node and tsx start. Skipped where this machine allows no user namespace.
 */
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const ENTRY = join(dirname(dirname(fileURLToPath(import.meta.url))), 'src', 'entry.ts')
const TSX = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'node_modules', '.bin', 'tsx')

/**
 * Whether this machine allows what the spec builds, all without root: a tmpfs and an overlay with `userxattr` in a user
 * and mount namespace (Linux 5.11 and later), and a nested user namespace mapped back to this user (`unshare
 * --map-user`, util-linux 2.38 and later). Older machines skip the spec instead of failing it.
 */
const NAMESPACES = spawnSync('unshare', ['-rm', 'sh', '-c', [
  'set -e',
  'mount -t tmpfs -o size=1m tmpfs /mnt',
  'mkdir /mnt/lower /mnt/upper /mnt/work /mnt/merged',
  'mount -t overlay overlay -o lowerdir=/mnt/lower,upperdir=/mnt/upper,workdir=/mnt/work,userxattr /mnt/merged',
  `unshare -U --map-user=${String(process.getuid?.() ?? 1000)} --map-group=${String(process.getgid?.() ?? 1000)} true`,
].join('\n')], { timeout: 10_000 }).status === 0

/**
 * Quote one word for `sh`.
 * @param word - the word.
 * @returns the quoted word.
 */
function quoted(word: string): string {
  return `'${word.replaceAll('\'', '\'\\\'\'')}'`
}

let root = ''
afterEach(async () => {
  if (root !== '') await rm(root, { recursive: true, force: true })
  root = ''
})

describe.skipIf(!NAMESPACES)('delorun doctor on a full disk', () => {
  it('launcher-doctor-full-disk-namespace: names the full disk, exits 1, and creates nothing in the home', async () => {
    root = await mkdtemp(join(tmpdir(), 'delorun-doctor-full-'))
    const home = join(root, 'home')
    const space = join(root, 'space')
    await mkdir(join(home, 'trash'), { recursive: true })
    await writeFile(join(home, 'trash', 'kept'), Buffer.alloc(2_000_000))
    await mkdir(space)
    const inner = [
      `${quoted(TSX)} ${quoted(ENTRY)} doctor; echo "doctor exit $?"`,
      // What the home holds after the doctor, seen through the full overlay.
      `echo "home holds: $(ls -A ${quoted(home)} | tr '\\n' ' ')"`,
    ].join('; ')
    const outer = [
      'set -e',
      `mount -t tmpfs -o size=4m tmpfs ${quoted(space)}`,
      `mkdir ${quoted(join(space, 'upper'))} ${quoted(join(space, 'work'))}`,
      `mount -t overlay overlay -o lowerdir=${quoted(home)},upperdir=${quoted(join(space, 'upper'))},workdir=${quoted(join(space, 'work'))},userxattr ${quoted(home)}`,
      `dd if=/dev/zero of=${quoted(join(space, 'fill'))} bs=64k 2>/dev/null || true`,
      // The probe's entry may be created before its byte is refused; it is removed before the doctor runs.
      `printf x > ${quoted(join(home, 'probe'))} 2>/dev/null && echo "probe written" || echo "probe refused"`,
      `rm -f ${quoted(join(home, 'probe'))}`,
      `exec unshare -U --map-user=${String(process.getuid?.() ?? 1000)} --map-group=${String(process.getgid?.() ?? 1000)} sh -c ${quoted(inner)}`,
    ].join('\n')
    const run = spawnSync('unshare', ['-rm', 'sh', '-c', outer], {
      encoding: 'utf8',
      timeout: 120_000,
      env: { PATH: process.env.PATH ?? '', HOME: root, DELORUN_HOME: home, TMPDIR: tmpdir(), NO_COLOR: '1' },
    })
    const output = `${run.stdout}${run.stderr}`
    expect(output).toContain('probe refused')
    expect(output).toContain('doctor exit 1')
    expect(output).toContain(`✗ free-space: the disk that holds ${home} has less than 1 kB free, too little for Delorun to write its records, so the doctor stopped before writing anything`)
    expect(output).toContain(`${join(home, 'trash')}, 2.0 MB (deleted chats and workspaces, until their retention ends)`)
    expect(output).toContain('0 passed · 0 warnings · 1 failed')
    expect(output).not.toMatch(/ENOSPC: no space left on device/u)
    expect(output).toMatch(/home holds: trash $/mu)
    // Outside the namespace the home is as it was.
    expect((await readdir(home)).sort()).toEqual(['trash'])
  })
})
