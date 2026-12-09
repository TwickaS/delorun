/**
 * A Delorun home on a disk that is really full, for the launcher's specs, as the stage 1 `full-disk` fault builds it: in
 * a user and mount namespace of its own (`unshare -rm`, no root), the home is an overlay over itself whose upper layer
 * is a small tmpfs filled to the last byte. Reads see the home as it was; every write into it fails with ENOSPC. The
 * temporary folder stays on the real disk, so Node and tsx start.
 *
 * @module @delorun/npm-launcher/tests/fixtures/full-disk
 */
import { spawnSync, type SpawnSyncReturns } from 'node:child_process'

/** This user's ids, which the nested namespace maps back to, so processes there are this user's. */
const UID = String(process.getuid?.() ?? 1000)
const GID = String(process.getgid?.() ?? 1000)

/**
 * Whether this machine allows what the fault builds, all without root: a tmpfs and an overlay with `userxattr` in a user
 * and mount namespace (Linux 5.11 and later), and a nested user namespace mapped back to this user (`unshare
 * --map-user`, util-linux 2.38 and later). Older machines skip the specs instead of failing them.
 */
export const FULL_DISK_NAMESPACES = spawnSync('unshare', ['-rm', 'sh', '-c', [
  'set -e',
  'mount -t tmpfs -o size=1m tmpfs /mnt',
  'mkdir /mnt/lower /mnt/upper /mnt/work /mnt/merged',
  'mount -t overlay overlay -o lowerdir=/mnt/lower,upperdir=/mnt/upper,workdir=/mnt/work,userxattr /mnt/merged',
  `unshare -U --map-user=${UID} --map-group=${GID} true`,
].join('\n')], { timeout: 10_000 }).status === 0

/**
 * Quote one word for `sh`.
 * @param word - the word.
 * @returns the quoted word.
 */
export function quoted(word: string): string {
  return `'${word.replaceAll('\'', '\'\\\'\'')}'`
}

/**
 * Run shell commands as this user with the home on a full disk. The overlay's upper layer is made 0700, as a home must
 * be. `beforeFull` runs first with the disk still roomy, for what must be written before it fills, such as a running
 * home process's lock; the disk is then filled, and a probe write into the home reports whether it was refused.
 * @param options - the home, an empty folder for the tmpfs, the commands to run before and after the disk fills, the
 *   environment and the timeout.
 * @returns the namespace's result; its output carries `probe refused` when the disk was full.
 */
export function onFullDisk(options: {
  readonly home: string
  readonly space: string
  readonly beforeFull?: string
  readonly commands: string
  readonly env: NodeJS.ProcessEnv
  readonly timeoutMs?: number
}): SpawnSyncReturns<string> {
  const { home, space } = options
  const inner = [
    options.beforeFull ?? 'true',
    `dd if=/dev/zero of=${quoted(`${space}/fill`)} bs=64k 2>/dev/null || true`,
    // The probe's entry may be created before its byte is refused; it is removed before the commands run.
    `printf x > ${quoted(`${home}/probe`)} 2>/dev/null && echo "probe written" || echo "probe refused"`,
    `rm -f ${quoted(`${home}/probe`)}`,
    options.commands,
  ].join('\n')
  const outer = [
    'set -e',
    `mount -t tmpfs -o size=4m tmpfs ${quoted(space)}`,
    `mkdir -m 700 ${quoted(`${space}/upper`)} ${quoted(`${space}/work`)}`,
    `mount -t overlay overlay -o lowerdir=${quoted(home)},upperdir=${quoted(`${space}/upper`)},workdir=${quoted(`${space}/work`)},userxattr ${quoted(home)}`,
    `exec unshare -U --map-user=${UID} --map-group=${GID} sh -c ${quoted(inner)}`,
  ].join('\n')
  return spawnSync('unshare', ['-rm', 'sh', '-c', outer], { encoding: 'utf8', timeout: options.timeoutMs ?? 120_000, env: options.env })
}
