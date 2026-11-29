/**
 * Proves that the account running it cannot read, write or reach the release signer's files, so a machine that runs
 * checks can be shown safe before any release key reaches it.
 *
 * `tsx delorun/apps/release/scripts/runner-isolation.ts [--expect-signer] <signer directory>...`
 *
 * The signer's directories are arguments, so no path is committed. Run as the account under test, the runner's, the
 * command prints one line per finding and exits 1 when that account:
 *
 * - can list, enter or write to a named directory, or read or write a file it finds below one;
 * - can list the entries of a named directory's parent, write to that parent, or owns it;
 * - is root, or is in the `sudo`, `wheel`, `admin`, `docker`, `lxd`, `incus-admin`, `libvirt`, `disk` or `root` group,
 *   by the account database or by the groups of the running process;
 * - has other groups in the account database than the running process holds, since the probes then do not show what
 *   the account's next session reaches;
 * - is granted anything by `sudo -n -l`, or is asked for a password before `sudo` lists anything, since a right that
 *   needs that password is then not ruled out;
 * - can connect to a socket of Docker, LXD, Incus, Podman, containerd or libvirt ({@link DAEMON_SOCKETS}), to the
 *   signer's rootless Docker daemon at `/run/user/<uid>/docker.sock`, or to a `unix://` socket in `DOCKER_HOST`, unless
 *   that socket is its own rootless Docker daemon's at `/run/user/<its uid>/docker.sock`; or has a `DOCKER_HOST` that
 *   names a daemon over the network;
 * - can list, enter or write to the signer's runtime directory `/run/user/<uid>`;
 * - is the account that owns a named directory, or shares a home directory or a group with it.
 *
 * Every probe is an attempt, not a reading of mode bits: a directory is listed, a file is opened. A probe that ends in
 * anything other than a refusal by the system is a finding too, so a path that does not exist as this account sees it
 * never passes, and neither does a run in which `getent` or `id` fails. The signer's account is the owner of each named
 * directory or, where the account under test cannot see the directory at all, of its nearest ancestor it can see; a
 * directory owned by root, or by an account the account database does not know, is a finding because the comparison
 * could not be made.
 *
 * So an account passes only where `sudo` answers it without a password, or the machine has no `sudo`: in `sudoers`,
 * `Defaults:<account> listpw=never` lets `sudo -n -l` say that the account may run nothing, and list a right that needs
 * a password where there is one.
 *
 * What it does not prove: anything about directories above a named directory's parent; that no program the account
 * can run is setuid or setgid, or carries a file capability that reads past permissions (`cap_dac_read_search`,
 * `cap_dac_override`), since no program is probed, which the line it prints on a pass says; and anything about a
 * process that runs with other capabilities than the command was run with, so run it the way the runner's jobs run.
 *
 * A path that the account under test cannot reach looks the same whether or not it exists, so the command also runs
 * the other way: with `--expect-signer`, run as the signer, it exits 1 unless every named directory exists, belongs to
 * the account running it, is named by its real path and not through a link, and can be listed, and every file below it
 * can be read, has one name only, and is not reached through a link that leaves the named directories. A mistyped path
 * fails there, and so does a key that the runner's account could reach by another path, which the runner's own run
 * never sees behind a directory it cannot list.
 *
 * It exits 0 with no finding, 1 with any, and 2 for a wrong command line. It runs on Linux, where `getent` and `id`
 * answer for the account database.
 *
 * @module runner-isolation
 */
import { spawnSync } from 'node:child_process'
import { accessSync, closeSync, constants, openSync, readdirSync, realpathSync, statSync, type Dirent, type Stats } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

/**
 * The groups whose members are root in practice: {@link SUDO_GROUPS} grant `sudo`, `disk` reads and writes the disks
 * below every file, `root` is the group of root's own files, and the rest hand out a root-run daemon.
 */
export const PRIVILEGED_GROUPS: readonly string[] = ['sudo', 'wheel', 'admin', 'docker', 'lxd', 'incus-admin', 'libvirt', 'disk', 'root']

/** The {@link PRIVILEGED_GROUPS} that a usual `sudoers` file grants `sudo` to. */
export const SUDO_GROUPS: readonly string[] = ['sudo', 'wheel', 'admin']

/**
 * Where a daemon that runs as root listens on a usual machine: Docker, LXD from its snap and its package, Incus,
 * Podman, containerd and libvirt. Whoever can connect to one is root in practice.
 */
export const DAEMON_SOCKETS: readonly string[] = [
  '/var/run/docker.sock',
  '/run/docker.sock',
  '/var/snap/lxd/common/lxd/unix.socket',
  '/var/lib/lxd/unix.socket',
  '/var/lib/incus/unix.socket',
  '/run/podman/podman.sock',
  '/run/containerd/containerd.sock',
  '/var/run/libvirt/libvirt-sock',
  '/run/libvirt/libvirt-sock',
]

/** A rootless Docker daemon's socket, by name in its account's runtime directory. */
const ROOTLESS_DOCKER_SOCKET = 'docker.sock'

/** The entries one run looks at below the named directories before it stops and says so. */
const WALK_LIMIT = 10_000

/** The longest `sudo`, `getent` or `id` may take. */
const COMMAND_TIMEOUT_MS = 10_000

/** Where `sudo` is looked for when the `PATH` of the run has none, so a short `PATH` does not read as a machine without it. */
const SUDO_PATHS: readonly string[] = ['/usr/bin/sudo', '/usr/local/bin/sudo', '/usr/sbin/sudo', '/bin/sudo']

/** A group as the account database names it. */
export interface Group {
  readonly gid: number
  readonly name: string
}

/** An account as the account database describes it. */
export interface Account {
  readonly name: string
  readonly uid: number
  /** Its home directory. */
  readonly home: string
  /** Its primary and supplementary groups. */
  readonly groups: readonly Group[]
}

/**
 * What `sudo -n -l` says: `rights` when it lists any, `none` when it says the account may run nothing, `password` when
 * it will not answer without one, `absent` when the machine has no `sudo`, and `unclear` for any other ending. Only
 * `none` and `absent` pass.
 */
export type SudoAnswer = 'rights' | 'none' | 'password' | 'absent' | 'unclear'

/**
 * Everything the check learns about accounts, apart from the file probes it makes itself. {@link systemView} answers
 * for the account running the command; a spec passes its own.
 */
export interface AccountView {
  /** The account under test, the one running the command. */
  readonly account: Account
  /** The groups of the running process, which keep an earlier membership until the account next signs in. */
  readonly processGroups: readonly Group[]
  /** Paths where a daemon may listen: {@link DAEMON_SOCKETS} and a Unix socket `DOCKER_HOST` names. */
  readonly daemonSockets: readonly string[]
  /**
   * Where an account's sessions keep their runtime files, a rootless Docker daemon's socket among them.
   * @param uid - the account's number.
   * @returns the directory, which exists only while the account has a session.
   */
  runtimeDirectory(uid: number): string
  /** A `DOCKER_HOST` that names a daemon over the network, whose account cannot be told; undefined without one. */
  readonly remoteDocker: string | undefined
  /**
   * Look an account up by number.
   * @param uid - the account's number.
   * @returns the account, or undefined when the account database has none.
   * @throws {Error} when the account database could not be asked.
   */
  accountOf(uid: number): Account | undefined
  /**
   * Whose a path is.
   * @param path - an absolute path.
   * @returns the owner's number, or undefined when the account under test cannot see the path.
   */
  ownerOf(path: string): number | undefined
  /**
   * Ask `sudo` what the account under test may run, without a password.
   * @returns its answer.
   */
  sudo(): SudoAnswer
}

/** Why a run fails. */
export type FindingCode
  = | 'directory-listed'
    | 'directory-entered'
    | 'directory-written'
    | 'file-read'
    | 'file-written'
    | 'parent-listed'
    | 'parent-written'
    | 'path-unclear'
    | 'walk-limit'
    | 'root-account'
    | 'privileged-group'
    | 'groups-differ'
    | 'sudo-right'
    | 'sudo-unclear'
    | 'daemon-socket'
    | 'signer-runtime'
    | 'signer-unknown'
    | 'same-account'
    | 'shared-home'
    | 'shared-group'
    | 'signer-missing'
    | 'signer-linked'
    | 'signer-not-owner'
    | 'signer-unreadable'

/** One reason a run fails, printed as one line. */
export interface Finding {
  readonly code: FindingCode
  readonly text: string
}

/** A finished run: what failed, and the line that says what passed. */
export interface Report {
  readonly findings: readonly Finding[]
  /** What the run proved, printed when there is no finding. */
  readonly passed: string
}

/** How a failed probe ended: the system refused, or something else happened, named by its error code. */
type Failure = 'denied' | { readonly error: string }

/** How a probe ended: the account could, or it failed. */
type Probe = 'allowed' | Failure

/** The error codes with which the system refuses an account: no permission, or a file system that takes no writes. */
const REFUSALS: readonly string[] = ['EACCES', 'EPERM', 'EROFS']

/**
 * Read how an attempt failed.
 * @param error - what the attempt threw.
 * @returns a refusal, or the error's code.
 */
function failure(error: unknown): Failure {
  const code = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : String(error)
  return REFUSALS.includes(code) ? 'denied' : { error: code }
}

/**
 * Try something as the account running the command.
 * @param attempt - the attempt; it throws when it fails.
 * @returns how it ended.
 */
function probe(attempt: () => void): Probe {
  try {
    attempt()
    return 'allowed'
  } catch (error) {
    return failure(error)
  }
}

/**
 * A path with every link in it followed, where the account can follow them.
 * @param path - the path.
 * @returns the real path, or the absolute path as written when it cannot be followed.
 */
function canonical(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    // A path the account cannot follow is compared as written.
    return resolve(path)
  }
}

/**
 * Open a regular file and close it again, changing nothing.
 * @param path - the file.
 * @param flags - how to open it.
 */
function open(path: string, flags: number): void {
  closeSync(openSync(path, flags | constants.O_NONBLOCK))
}

/**
 * Whether one path is the other or lies below it.
 * @param inner - the path that may lie below.
 * @param outer - the path that may contain it.
 * @returns true when it does.
 */
function within(inner: string, outer: string): boolean {
  const path = relative(outer, inner)
  return path === '' || (!path.startsWith('..') && !isAbsolute(path))
}

/**
 * Name a set of groups, the same way whatever their order.
 * @param groups - the groups.
 * @returns each group once as `name (gid)`, sorted by number and joined by commas.
 */
function groupNames(groups: readonly Group[]): string {
  const byGid = new Map(groups.map(group => [group.gid, group.name]))
  return [...byGid].sort(([left], [right]) => left - right).map(([gid, name]) => `${name} (${String(gid)})`).join(', ')
}

/**
 * Count a noun.
 * @param count - how many.
 * @param one - the singular.
 * @param many - the plural.
 * @returns the count and the noun, such as `2 directories`.
 */
function counted(count: number, one: string, many: string): string {
  return `${String(count)} ${count === 1 ? one : many}`
}

/** A run's findings, each text once, and the entries it has looked at. */
class Findings {
  readonly list: Finding[] = []
  /** The entries looked at below the named directories. */
  entries = 0
  /** Whether the walk stopped at {@link WALK_LIMIT}. */
  stopped = false

  /**
   * Record a finding, unless the same line is already recorded.
   * @param code - why the run fails.
   * @param text - the line to print.
   */
  add(code: FindingCode, text: string): void {
    if (!this.list.some(finding => finding.text === text)) this.list.push({ code, text })
  }

  /**
   * Record what a probe showed: a finding when the account could, and a finding when the probe ended in anything other
   * than a refusal, because then nothing is proved.
   * @param result - how the probe ended.
   * @param code - why the run fails when the account could.
   * @param text - the line to print when the account could.
   * @param attempt - what was tried, for the line printed when the probe did not end in a refusal.
   */
  settle(result: Probe, code: FindingCode, text: string, attempt: string): void {
    if (result === 'allowed') this.add(code, text)
    else if (typeof result === 'object') this.add('path-unclear', `${attempt} ended in ${result.error} and not in a refusal, so nothing is proved by it`)
  }

  /**
   * Count one more entry of a walk.
   * @returns false when the walk must stop; the finding that says so is recorded once.
   */
  step(): boolean {
    if (this.stopped) return false
    this.entries += 1
    if (this.entries <= WALK_LIMIT) return true
    this.stopped = true
    this.add('walk-limit', `the named directories hold more than ${String(WALK_LIMIT)} entries, and the rest were not probed`)
    return false
  }
}

/**
 * Read the entries of a directory that has just been listed.
 * @param directory - the directory.
 * @returns its entries, sorted by name.
 */
function entriesOf(directory: string): Dirent[] {
  return readdirSync(directory, { withFileTypes: true }).sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0)
}

/**
 * Read what a path names, following a link.
 * @param path - the path.
 * @returns its status, or how reading it failed.
 */
function statOf(path: string): Stats | Failure {
  try {
    return statSync(path)
  } catch (error) {
    return failure(error)
  }
}

/**
 * Probe a signer directory as the account under test: listing it, entering it and writing to it must all be refused,
 * and so must reading or writing whatever a listing reveals.
 * @param directory - the directory.
 * @param named - whether the command line named it, so that a probe that ends without a refusal is reported.
 * @param account - the account under test's name.
 * @param findings - where findings go.
 */
function probeDirectory(directory: string, named: boolean, account: string, findings: Findings): void {
  const listed = probe(() => readdirSync(directory))
  if (typeof listed === 'object') {
    const why = listed.error === 'ENOENT' ? 'does not exist' : listed.error === 'ENOTDIR' ? 'is not a directory' : `cannot be probed (${listed.error})`
    findings.add('path-unclear', `${directory} ${why} as ${account} sees it, so nothing is proved about it${named ? '; check the path with --expect-signer' : ''}`)
    return
  }
  if (listed === 'allowed') findings.add('directory-listed', `${account} can list ${directory}`)
  findings.settle(probe(() => accessSync(directory, constants.X_OK)), 'directory-entered', `${account} can enter ${directory}, so it reaches every file there that its mode allows`, `entering ${directory}`)
  findings.settle(probe(() => accessSync(directory, constants.W_OK)), 'directory-written', `${account} can write to ${directory}`, `writing to ${directory}`)
  if (listed !== 'allowed') return
  for (const entry of entriesOf(directory)) {
    if (!findings.step()) return
    const path = join(directory, entry.name)
    const status = statOf(path)
    if (status === 'denied') continue
    if ('error' in status) {
      findings.settle(status, 'path-unclear', '', `reading what ${path} is`)
    } else if (!status.isDirectory()) {
      // Only a regular file is opened: opening a pipe or a device can block or act on it.
      const read = status.isFile() ? () => open(path, constants.O_RDONLY) : () => accessSync(path, constants.R_OK)
      const write = status.isFile() ? () => open(path, constants.O_WRONLY) : () => accessSync(path, constants.W_OK)
      findings.settle(probe(read), 'file-read', `${account} can read ${path}`, `reading ${path}`)
      findings.settle(probe(write), 'file-written', `${account} can write ${path}`, `writing ${path}`)
    } else if (entry.isSymbolicLink()) {
      // A linked directory is listed and not walked: a link can lead back above itself.
      findings.settle(probe(() => readdirSync(path)), 'directory-listed', `${account} can list ${path}`, `listing ${path}`)
    } else {
      probeDirectory(path, false, account, findings)
    }
  }
}

/**
 * Find the account a named directory belongs to: its owner, or the owner of the nearest ancestor the account under
 * test can see.
 * @param directory - the named directory.
 * @param view - the account view.
 * @returns the owner's number and the path it was read from, or undefined when no ancestor can be seen.
 */
function ownerNear(directory: string, view: AccountView): { readonly uid: number, readonly path: string } | undefined {
  for (let path = directory; ; path = dirname(path)) {
    const uid = view.ownerOf(path)
    if (uid !== undefined) return { uid, path }
    if (dirname(path) === path) return undefined
  }
}

/**
 * The sockets among some paths that the account under test can connect to and whose daemon is not its own.
 * @param paths - where a daemon may listen.
 * @param view - the account view.
 * @param findings - where findings go.
 */
function probeDaemonSockets(paths: readonly string[], view: AccountView, findings: Findings): void {
  const { name, uid } = view.account
  const own = join(view.runtimeDirectory(uid), ROOTLESS_DOCKER_SOCKET)
  const seen = new Set<string>()
  for (const path of paths) {
    const status = statOf(path)
    if (status === 'denied') continue
    if ('error' in status) {
      if (status.error !== 'ENOENT' && status.error !== 'ENOTDIR') findings.settle(status, 'path-unclear', '', `reading what ${path} is`)
      continue
    }
    const id = `${String(status.dev)}:${String(status.ino)}`
    if (!status.isSocket() || seen.has(id)) continue
    seen.add(id)
    const owner = view.ownerOf(path)
    // The account's own rootless Docker daemon gives it nothing it does not have. It listens in the account's runtime
    // directory and nowhere else, so a socket the account owns at any other path may be another account's daemon.
    if (owner === uid && path === own) continue
    const daemon = owner === 0
      ? 'root'
      : owner === uid
        ? `an account that cannot be told: ${name} owns the socket, and its own rootless Docker daemon listens at ${own}`
        : owner === undefined ? 'an account that cannot be told' : `uid ${String(owner)}`
    // Connecting to a socket needs write permission on it.
    findings.settle(probe(() => accessSync(path, constants.W_OK)), 'daemon-socket', `${name} can reach the socket ${path}, whose daemon runs as ${daemon}`, `reaching the socket ${path}`)
  }
}

/**
 * Probe a signer's runtime directory as the account under test: listing it, entering it and writing to it must all be
 * refused, and so must connecting to the rootless Docker daemon that listens in it. A signer without a session has no
 * runtime directory, which is no finding and proves nothing about a later session.
 * @param signer - the signer's account.
 * @param view - the account view.
 * @param findings - where findings go.
 * @returns whether the directory exists, so that it was probed.
 */
function probeRuntimeDirectory(signer: Account, view: AccountView, findings: Findings): boolean {
  const { name } = view.account
  const directory = view.runtimeDirectory(signer.uid)
  const whose = `${directory}, ${signer.name}'s runtime directory`
  const listed = probe(() => readdirSync(directory))
  if (typeof listed === 'object') {
    if (listed.error === 'ENOENT') return false
    findings.settle(listed, 'path-unclear', '', `listing ${directory}`)
    return true
  }
  if (listed === 'allowed') findings.add('signer-runtime', `${name} can list ${whose}`)
  findings.settle(probe(() => accessSync(directory, constants.X_OK)), 'signer-runtime', `${name} can enter ${whose}, so it reaches every socket there that its mode allows`, `entering ${directory}`)
  findings.settle(probe(() => accessSync(directory, constants.W_OK)), 'signer-runtime', `${name} can write to ${whose}`, `writing to ${directory}`)
  probeDaemonSockets([join(directory, ROOTLESS_DOCKER_SOCKET)], view, findings)
  return true
}

/**
 * Check, as the account under test, that it cannot read, write or reach the signer's directories.
 * @param directories - the signer's directories.
 * @param view - the account under test and what the machine says about accounts.
 * @returns the findings and the line that says what passed.
 */
export function checkRunner(directories: readonly string[], view: AccountView): Report {
  const findings = new Findings()
  const { account } = view
  const named = [...new Set(directories.map(directory => resolve(directory)))]

  for (const directory of named) {
    probeDirectory(directory, true, account.name, findings)
    const parent = dirname(directory)
    const listed = probe(() => readdirSync(parent))
    if (typeof listed === 'object') {
      findings.add('path-unclear', `${parent}, the parent of ${directory}, ${listed.error === 'ENOENT' ? 'does not exist' : `cannot be probed (${listed.error})`} as ${account.name} sees it, so nothing is proved about it; check the path with --expect-signer`)
      continue
    }
    if (listed === 'allowed') findings.add('parent-listed', `${account.name} can list ${parent}, the parent of ${directory}`)
    // An account that can write to the parent can move the directory aside and put its own in its place.
    findings.settle(probe(() => accessSync(parent, constants.W_OK)), 'parent-written', `${account.name} can write to ${parent}, the parent of ${directory}, so it can replace ${directory}`, `writing to ${parent}`)
    if (view.ownerOf(parent) === account.uid) findings.add('same-account', `${parent}, the parent of ${directory}, belongs to ${account.name}, the account under test`)
  }

  if (account.uid === 0) findings.add('root-account', `${account.name} is root, which reads every file`)
  const groups = new Map<number, Group>()
  for (const group of [...account.groups, ...view.processGroups]) groups.set(group.gid, group)
  for (const name of PRIVILEGED_GROUPS) {
    if (![...groups.values()].some(group => group.name === name)) continue
    const why = SUDO_GROUPS.includes(name) ? 'grants sudo' : 'is root-equivalent'
    findings.add('privileged-group', `${account.name} is in the group ${name}, which ${why}`)
  }
  // The file probes run with the process's groups; a group only the database holds opens files to the next session.
  const [database, running] = [groupNames(account.groups), groupNames(view.processGroups)]
  if (database !== running) findings.add('groups-differ', `the account database puts ${account.name} in the groups ${database}, and this process holds ${running}, so the probes do not show what ${account.name}'s next session reaches; start a new session as ${account.name} and run the check again`)

  const sudo = view.sudo()
  if (sudo === 'rights') findings.add('sudo-right', `${account.name} has a sudo right: sudo -n -l lists one`)
  if (sudo === 'unclear') findings.add('sudo-unclear', `sudo -n -l ended in a way this check does not know, so ${account.name}'s sudo rights are not proved absent`)
  // A right that needs the account's password is a right: whoever runs as the account may come to hold the password.
  if (sudo === 'password') findings.add('sudo-right', `sudo asks ${account.name} for a password before it lists anything, so a sudo right that needs that password is not ruled out; let sudo answer ${account.name} without one (sudoers: Defaults:${account.name} listpw=never) and run the check again`)

  if (view.remoteDocker !== undefined) findings.add('daemon-socket', `DOCKER_HOST gives ${account.name} the daemon ${view.remoteDocker} over the network, and the account that daemon runs as cannot be told`)
  probeDaemonSockets(view.daemonSockets, view, findings)

  const signers = new Map<number, Account>()
  for (const directory of named) {
    const owner = ownerNear(directory, view)
    if (owner === undefined) {
      findings.add('signer-unknown', `${account.name} can see no owner for ${directory} or any directory above it, so the signer's account cannot be told`)
    } else if (owner.uid === account.uid) {
      findings.add('same-account', `${owner.path} belongs to ${account.name}, the account under test`)
    } else if (owner.uid === 0) {
      findings.add('signer-unknown', `${owner.path} belongs to root, so the signer's account cannot be told from ${directory}; name directories the signer owns`)
    } else if (!signers.has(owner.uid)) {
      const signer = view.accountOf(owner.uid)
      if (signer === undefined) findings.add('signer-unknown', `${owner.path} belongs to uid ${String(owner.uid)}, which the account database does not know`)
      else signers.set(owner.uid, signer)
    }
  }
  const runtime: string[] = []
  for (const signer of signers.values()) {
    const [home, signerHome] = [canonical(account.home), canonical(signer.home)]
    if (within(home, signerHome) || within(signerHome, home)) findings.add('shared-home', `${account.name}'s home directory ${home} and ${signer.name}'s home directory ${signerHome} are the same directory or one holds the other`)
    for (const group of signer.groups) {
      if (groups.has(group.gid)) findings.add('shared-group', `${account.name} and ${signer.name} are both in the group ${group.name}`)
    }
    runtime.push(probeRuntimeDirectory(signer, view, findings)
      ? `it cannot list, enter or write to ${signer.name}'s runtime directory`
      : `${signer.name} has no runtime directory now, so no socket in one was probed`)
  }

  const sudoPassed = sudo === 'absent' ? 'the machine has no sudo' : 'sudo allows it nothing'
  const signerNames = [...signers.values()].map(signer => signer.name).join(', ')
  return {
    findings: findings.list,
    passed: `${account.name} (uid ${String(account.uid)}) cannot list, enter or write to ${counted(named.length, 'named directory', 'named directories')}, or list or write to a parent of one; it is in none of the groups ${PRIVILEGED_GROUPS.join(', ')}; ${sudoPassed}; it reaches no daemon socket of another account; it shares no home directory or group with ${signerNames}; and ${runtime.join(', and ')}. Not proved: that no program ${account.name} can run is setuid, setgid or carries a file capability, since no program is probed`,
  }
}

/**
 * Check, as the signer, that the named directories are the signer's and readable, so a mistyped path cannot pass the
 * check the runner's account runs.
 * @param directories - the signer's directories.
 * @param view - the signer's account and what the machine says about accounts.
 * @returns the findings and the line that says what passed.
 */
export function checkSigner(directories: readonly string[], view: AccountView): Report {
  const findings = new Findings()
  const { account } = view
  const named = [...new Set(directories.map(directory => resolve(directory)))]
  let files = 0
  let folders = 0

  const walk = (directory: string): void => {
    const listed = probe(() => readdirSync(directory))
    if (listed !== 'allowed') {
      findings.add('signer-unreadable', `${account.name} cannot list ${directory}${typeof listed === 'object' ? ` (${listed.error})` : ''}`)
      return
    }
    folders += 1
    for (const entry of entriesOf(directory)) {
      if (!findings.step()) return
      const path = join(directory, entry.name)
      const status = statOf(path)
      if (status === 'denied' || 'error' in status) {
        findings.add('signer-unreadable', `${account.name} cannot read ${path}`)
        continue
      }
      // The runner's run stops at the named directories it cannot list, so it never probes what a link there leads to.
      const real = entry.isSymbolicLink() ? canonical(path) : path
      if (!named.some(root => within(real, root))) {
        findings.add('signer-linked', `${path} is a link to ${real}, outside the named directories, where the runner's account was not probed; name its directory too, or remove the link`)
      } else if (status.isDirectory()) {
        if (!entry.isSymbolicLink()) walk(path)
      } else if (status.isFile() && status.nlink > 1) {
        findings.add('signer-linked', `${path} has ${String(status.nlink)} names (hard links), and the runner's account was not probed at the others; keep one name`)
      } else if (probe(status.isFile() ? () => open(path, constants.O_RDONLY) : () => accessSync(path, constants.R_OK)) === 'allowed') {
        files += 1
      } else {
        findings.add('signer-unreadable', `${account.name} cannot read ${path}`)
      }
    }
  }

  for (const directory of named) {
    const status = probe(() => {
      if (!statSync(directory).isDirectory()) throw Object.assign(new Error('not a directory'), { code: 'ENOTDIR' })
    })
    if (status !== 'allowed') {
      const why = status === 'denied' ? 'cannot be reached' : status.error === 'ENOENT' ? 'does not exist' : status.error === 'ENOTDIR' ? 'is not a directory' : `cannot be read (${status.error})`
      findings.add('signer-missing', `${directory} ${why} as ${account.name} sees it`)
      continue
    }
    const owner = view.ownerOf(directory)
    if (owner !== account.uid) {
      findings.add('signer-not-owner', `${directory} belongs to ${owner === undefined ? 'an account that cannot be told' : `uid ${String(owner)}`}, not to ${account.name}; --expect-signer runs as the signer`)
      continue
    }
    // The other account cannot follow a link inside the signer's directories, so it would probe the wrong parent.
    const real = canonical(directory)
    if (real !== directory) {
      findings.add('signer-linked', `${directory} is reached through a link; name its real path ${real}, which is the one the runner's account must be refused`)
      continue
    }
    walk(directory)
  }

  return {
    findings: findings.list,
    passed: `--expect-signer: ${account.name} (uid ${String(account.uid)}) owns ${counted(named.length, 'named directory', 'named directories')} and reads ${counted(files, 'file', 'files')} in ${counted(folders, 'directory', 'directories')} below`,
  }
}

/**
 * Read what `sudo -n -l` said.
 * @param status - its exit status, or null when it did not end by itself.
 * @param output - what it printed, with `LC_ALL=C`.
 * @returns the answer.
 */
export function sudoAnswer(status: number | null, output: string): SudoAnswer {
  if (/not allowed to run sudo|may not run sudo/u.test(output)) return 'none'
  if (status === 0) return 'rights'
  if (/a password is required|a terminal is required|no askpass program|interactive authentication is required/u.test(output)) return 'password'
  return 'unclear'
}

/** `getent`'s exit status for a key its database does not hold. */
const GETENT_NOT_FOUND = 2

/**
 * Run a command of the account database and read its answer.
 * @param command - `getent` or `id`.
 * @param args - its arguments.
 * @returns what it printed, or undefined when `getent` says its database has no such entry.
 * @throws {Error} when the command fails in any other way, so a database that could not be asked never reads as an
 *   account or a group that does not exist.
 */
function ask(command: string, args: readonly string[]): string | undefined {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: COMMAND_TIMEOUT_MS, env: { ...process.env, LC_ALL: 'C' } })
  if (result.status === 0) return result.stdout.trim()
  if (command === 'getent' && result.status === GETENT_NOT_FOUND) return undefined
  throw new Error(`the account database could not be asked: ${command} ${args.join(' ')} ${result.error === undefined ? `exited ${String(result.status)}` : `failed (${result.error.message})`}`)
}

/**
 * Read a line of `getent passwd`.
 * @param line - the line: name, password, uid, gid, description, home directory and shell, separated by colons.
 * @returns the account's name and home directory, or undefined when the line has neither.
 */
export function passwdEntry(line: string): { readonly name: string, readonly home: string } | undefined {
  const fields = line.split(':')
  const [name, home] = [fields[0], fields[5]]
  return name === undefined || name === '' || home === undefined || home === '' ? undefined : { name, home }
}

/**
 * Name a group.
 * @param gid - the group's number.
 * @returns the group, named by its number when the account database has no name for it.
 * @throws {Error} when the account database could not be asked.
 */
function groupOf(gid: number): Group {
  return { gid, name: ask('getent', ['group', String(gid)])?.split(':')[0] ?? String(gid) }
}

/**
 * Look an account up in the account database.
 * @param uid - the account's number.
 * @returns the account with the groups a new sign-in gets, or undefined when the database has none.
 * @throws {Error} when the account database could not be asked.
 */
function accountOf(uid: number): Account | undefined {
  const entry = passwdEntry(ask('getent', ['passwd', String(uid)]) ?? '')
  if (entry === undefined) return undefined
  const gids = (ask('id', ['-G', entry.name]) ?? '').split(/\s+/u).filter(gid => /^\d+$/u.test(gid)).map(Number)
  if (gids.length === 0) throw new Error(`the account database could not be asked: id -G ${entry.name} names no group`)
  return { ...entry, uid, groups: gids.map(groupOf) }
}

/**
 * Ask `sudo` what the account running the command may run, without a password.
 * @returns its answer; `absent` only when neither the `PATH` nor the usual directories hold a `sudo`.
 */
function askSudo(): SudoAnswer {
  for (const command of ['sudo', ...SUDO_PATHS]) {
    const result = spawnSync(command, ['-n', '-l'], { encoding: 'utf8', timeout: COMMAND_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, LC_ALL: 'C' } })
    if (result.error !== undefined && 'code' in result.error && result.error.code === 'ENOENT') continue
    return sudoAnswer(result.status, `${result.stdout}${result.stderr}`)
  }
  return 'absent'
}

/**
 * Where `DOCKER_HOST` points.
 * @param value - the variable's value, or undefined when it is not set.
 * @returns the Unix socket it names, or the value itself when it names a daemon over the network; neither when unset.
 */
export function dockerHost(value: string | undefined): { readonly socket?: string, readonly remote?: string } {
  if (value === undefined || value === '') return {}
  const socket = /^unix:\/\/(\/.+)$/u.exec(value)?.[1]
  return socket === undefined ? { remote: value } : { socket }
}

/**
 * The account running the command, as the machine describes it.
 * @returns the view.
 * @throws {Error} when the account database does not know the account or could not be asked.
 */
export function systemView(): AccountView {
  const uid = process.getuid?.()
  if (uid === undefined) throw new Error('this check runs on Linux')
  const account = accountOf(uid)
  if (account === undefined) throw new Error(`the account database does not know uid ${String(uid)}, the account running this command`)
  const docker = dockerHost(process.env['DOCKER_HOST'])
  return {
    account,
    processGroups: [...new Set([...process.getgid === undefined ? [] : [process.getgid()], ...process.getgroups?.() ?? []])].map(groupOf),
    daemonSockets: [...DAEMON_SOCKETS, ...docker.socket === undefined ? [] : [docker.socket]],
    remoteDocker: docker.remote,
    runtimeDirectory: uid => `/run/user/${String(uid)}`,
    accountOf,
    ownerOf: (path) => {
      const status = statOf(path)
      return status === 'denied' || 'error' in status ? undefined : status.uid
    },
    sudo: askSudo,
  }
}

/**
 * Run the command.
 * @param argv - the arguments after the script.
 * @param view - the account view, the machine's own by default.
 * @param say - prints one line.
 * @returns the exit code: 0 with no finding, 1 with any, 2 for a wrong command line.
 */
export function main(argv: readonly string[], view: () => AccountView = systemView, say: (line: string) => void = line => console.log(line)): number {
  let expectSigner: boolean
  let directories: string[]
  try {
    const parsed = parseArgs({ args: [...argv], options: { 'expect-signer': { type: 'boolean', default: false } }, allowPositionals: true })
    expectSigner = parsed.values['expect-signer']
    directories = parsed.positionals
    if (directories.length === 0) throw new Error('pass at least one of the signer\'s directories')
    if (directories.some(directory => directory === '')) throw new Error('a directory is an empty string')
    if (process.platform === 'win32') throw new Error('this check runs on Linux')
  } catch (error) {
    console.error(`runner-isolation: ${error instanceof Error ? error.message : String(error)}`)
    console.error('usage: runner-isolation.ts [--expect-signer] <signer directory>...')
    return 2
  }
  let report: Report
  try {
    const account = view()
    report = expectSigner ? checkSigner(directories, account) : checkRunner(directories, account)
  } catch (error) {
    // A check that could not be finished proves nothing, so it fails like a finding.
    say(`runner-isolation: failed: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
  for (const finding of report.findings) say(`runner-isolation: ${finding.text}`)
  if (report.findings.length > 0) {
    say(`runner-isolation: failed with ${counted(report.findings.length, 'finding', 'findings')}`)
    return 1
  }
  say(`runner-isolation: passed: ${report.passed}`)
  return 0
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2))
}
