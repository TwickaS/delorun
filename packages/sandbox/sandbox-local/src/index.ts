/**
 * Local sandbox backend. It selects the platform runner chain (Linux bwrap then
 * Landlock; macOS Seatbelt; Windows the ACL restricted-token runner), functionally probes
 * competing candidates once, and reports each wrap's enforcement and stderr
 * classification facts. Missing or unusable confinement fails closed rather
 * than returning the original argv.
 *
 * The windows-acl rung additionally owns the write grants: the write SID is
 * the per-WORKSPACE identity derived from the canonical workspace path
 * (`workspaceWriteSid`), while every live session receives a RANDOM private
 * temp directory and its own derived capability (`tempWriteSid`). The
 * workspace-root ACE materializes once per workspace per server lifetime
 * and STANDS (the cross-session reuse cache — the exact-ACE skip makes
 * every later provision O(1) instead of re-propagating the tree per
 * session); the private-temp ACEs are revoked on dispose. The runner
 * receives both SIDs (their presence marks the seam-managed contract) and
 * stops managing DACLs itself. The rung reports partial enforcement because
 * NTFS hard links alias one file object across paths, reads stay unconfined,
 * and a tree another AppContainer tool has ACL'd with a package SID is not
 * readable by the Low-integrity child.
 * @module @deepseek-ai/dsh-sandbox-local
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { accessSync, constants as fsConstants, existsSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, normalize, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  LAUNCHER_BIN,
  LAUNCHER_FAILURE_EXIT,
  launcherPath as landlockLauncherPath,
  probe as defaultProbeLandlock,
} from '@deepseek-ai/node-addon-system/landlock-run'
import { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import {
  SandboxPreparationError,
  SandboxProvider,
  SandboxUnavailableError,
  SandboxUnsupportedPolicyError,
  assertRootsOutsideHome,
  canonicalPath,
  pathWithin,
  workspaceWritableRoots,
} from '@deepseek-ai/dsh-sandbox'
import type { ConfinedArgv, ConfinedSandboxMode, ProtectedReads, RunnerFailureRule, SandboxEnforcement, SandboxPolicy } from '@deepseek-ai/dsh-sandbox'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { AclWriteGrant, isTempRootInsideWorkspace, registerAclDiagnosisSkill, tempWriteSid, workspaceWriteSid } from '@deepseek-ai/dsh-sandbox-windows-acl'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import type { AliasCoverage } from './mounts.ts'
import { RUNNER_PROTECTION, bwrapProfileArgs, landlockProfileArgs, resolveProtection, seatbeltProfileArgs } from './profiles.ts'
import { vsockOffered, withSeccompFilter } from './seccomp.ts'
import { checkAbstractSockets, refuseAbstractSockets } from './abstract-sockets.ts'
import type { AbstractSocketCheck } from './abstract-sockets.ts'
import { BRIDGE_DIAGNOSTIC, RUNNER_NETWORK, bridgedArgv, networkRefusal } from './network.ts'
import type { LocalSandboxRunner, Protection, ProtectionSettings } from './profiles.ts'
import { NETWORK_DENIED_SOCKETS, NETWORK_DENIED_SOCKET_DIRECTORIES } from './network-defaults.ts'

export type { AbstractSocketCheck } from './abstract-sockets.ts'
export type { LocalSandboxRunner, RunnerProtection } from './profiles.ts'
export type { AliasCoverage } from './mounts.ts'

/**
 * Classify one failed Windows ACL preparation step; the platform failure, or an
 * `AggregateError` of it and its cleanup failures, becomes the `cause`.
 * @param step - the preparation step, as the message names it.
 * @param error - the step's own failure, typically a `Win32Error` or Node errno error.
 * @param cleanupFailures - rollback failures that followed it.
 * @returns the coded preparation failure.
 */
function aclPreparationFailure(step: string, error: unknown, cleanupFailures: readonly unknown[] = []): SandboxPreparationError {
  const failed = cleanupFailures.length === 0 ? `${step} failed` : `${step} failed and its cleanup also failed`
  return new SandboxPreparationError(
    `sandbox-local: windows-acl ${failed}: ${String(error)}. The command did not run; `
    + 'check that the current user can change permissions on the workspace and temp directories, or run with danger-full-access.',
    'SANDBOX_PREPARATION_FAILED',
    { cause: cleanupFailures.length === 0 ? error : new AggregateError([error, ...cleanupFailures], `sandbox-local windows-acl ${failed}`) },
  )
}

/** Plugin config. All optional — `static Config` supplies the defaults. */
export interface Config {
  /**
   * Override the runner argv; bwrap-compatible profile arguments are appended. A
   * non-empty override asserts full enforcement and skips built-in selection and
   * probing. A runner that starts but refuses its profile must be identifiable by
   * {@link runnerFailureSignatures}. Consumers classify a spawn rejection only after
   * confirming the workdir is usable. `ENOENT` or `EACCES` identifies the runner when
   * `error.path` equals argv[0] and `error.syscall` is `spawn` or `spawn <runner>`, or
   * when `error.path` is absent and `error.syscall` is exactly `spawn <runner>`.
   */
  runnerCommand?: string[]
  /**
   * Case-insensitive stderr substrings emitted when a configured
   * {@link runnerCommand} refuses its profile before executing the wrapped
   * command. Required and non-empty with `runnerCommand`; rejected without
   * it. Each entry is a non-empty, single-line, case-insensitive substring
   * covering the executable runner's own failure dialect.
   */
  runnerFailureSignatures?: string[]
  /** Positive timeout in milliseconds for each functional probe, at most 60 000; zero would mean unbounded to Node. */
  probeTimeoutMs?: number
  /**
   * How many times a confined command walks the runner chain before it is refused as unavailable; at least one.
   * A failed walk is never remembered past the command that ran it.
   */
  probeAttempts?: number
  /** Wait in milliseconds before the second walk; each further wait doubles. Zero retries at once. */
  probeBackoffMs?: number
  /**
   * Absolute path of an existing directory, such as the harness home, that confined commands can neither write nor
   * read, as far as the selected runner expresses each rule ({@link RUNNER_PROTECTION}). A `workspace-write` call
   * whose workspace root or extra root equals, lies inside or contains it is refused with `HOME_IN_WRITABLE_ROOT`.
   * Absent: no directory is protected.
   * Its presence is Delorun's C16 switch `sandbox_protected_reads`, set in Delorun's composition and absent in upstream's profiles.
   */
  protectedHome?: string
  /**
   * Paths under {@link protectedHome}, relative to it, that confined commands may still read and execute, such as
   * runtime and skill directories. Entries missing at a wrap grant nothing. Rejected without `protectedHome`.
   */
  protectedHomeReadable?: string[]
  /**
   * Paths under {@link protectedHome}, relative to it, inside which in-process read tools may read their own grants,
   * such as the calling session's spill directory, while confined commands still may not read anything. Reported as
   * `protectedReads.toolReadable` and never granted by any runner's profile. Rejected without `protectedHome`.
   */
  protectedHomeToolReadable?: string[]
  /**
   * Absolute paths of Unix sockets that confined commands cannot connect to, such as the Docker socket and the
   * channels under the protected home, on runners that express the rule ({@link RUNNER_PROTECTION}). Each path is
   * resolved at every wrap, and its resolved spellings are denied too.
   */
  deniedSockets?: string[]
  /**
   * Absolute paths of directories that hold only sockets confined commands cannot connect to, such as Docker
   * Desktop's control-socket directories. bwrap hides each one under an empty read-only tmpfs, so a socket created
   * there later is hidden too; Seatbelt denies each entry present at the wrap by its path; Landlock cannot express it.
   * Every socket in a named directory is denied, so naming one that also holds sockets commands need cuts those off too.
   */
  deniedSocketDirectories?: string[]
  /**
   * Absolute paths of directories whose sockets start programs outside every confinement, such as WSL's interop
   * directory `/run/WSL`, whose sockets start Windows programs. Each is denied like a {@link deniedSocketDirectories}
   * entry, and a wrap on a runner that cannot deny socket connects ({@link RUNNER_PROTECTION}), such as Landlock,
   * refuses with `SANDBOX_UNSUPPORTED_POLICY` while one of them exists, instead of running a command that could leave
   * the sandbox through it. While one exists, bwrap also installs the seccomp filter it installs wherever the kernel
   * offers virtual-machine sockets, which refuses `socket(AF_VSOCK, …)` and `io_uring_setup`. An entry that does not
   * exist at a wrap denies and refuses nothing.
   */
  escapeSocketDirectories?: string[]
  /**
   * Whether bwrap gives `read-only` commands an empty read-only `/tmp`, into which a workspace root under `/tmp` is
   * bound read-only, as it gives `workspace-write` commands an empty writable one, and hides every other mount of the
   * host's `/tmp` found at a wrap, such as WSLg's `/mnt/wslg/distro/tmp`, in both modes. The host's `/tmp` holds
   * sockets of the person's programs, such as a tmux server's and an ssh-agent's, under names no list can predict.
   * Landlock and Seatbelt cannot express it and leave it out. Off: `read-only` commands read the host's `/tmp`.
   */
  privateTmp?: boolean
  /**
   * Absolute paths of Unix sockets that a command whose policy restricts the network cannot connect to, because a
   * daemon behind them resolves names or sends traffic for the command: the system D-Bus, through which
   * systemd-resolved answers lookups, tailscaled's control socket, and snapd's sockets, whose API downloads and
   * installs snaps. Denied like {@link deniedSockets} entries, on bwrap only, and only for such a command; a command
   * with the host's network keeps them. Defaults to {@link NETWORK_DENIED_SOCKETS}.
   */
  networkDeniedSockets?: string[]
  /**
   * Absolute paths of directories whose sockets resolve names for a command, hidden like
   * {@link deniedSocketDirectories} entries from a command whose policy restricts the network: systemd-resolved's
   * varlink directory, nscd's and avahi's, and CUPS's, whose scheduler sends jobs to network printers. Defaults to
   * {@link NETWORK_DENIED_SOCKET_DIRECTORIES}.
   */
  networkDeniedSocketDirectories?: string[]
}

/**
 * Whether an executable `bwrap` is on `PATH`.
 * @returns true when a `PATH` entry holds a `bwrap` this process may execute.
 */
function bwrapOnPath(): boolean {
  return (process.env.PATH ?? '').split(delimiter).filter(isAbsolute).some((directory) => {
    try {
      accessSync(join(directory, 'bwrap'), fsConstants.X_OK)
      return true
    } catch (_absent) {
      // Not in this PATH entry, or not executable there: the next entry decides.
      return false
    }
  })
}

/** Upper bounds of `probeAttempts` and of each wait of `probeBackoffMs`, which doubles up to the bound. */
const MAX_PROBE_ATTEMPTS = 5
const MAX_PROBE_BACKOFF_MS = 2_000
/** Upper bound of `probeTimeoutMs`. */
const MAX_PROBE_TIMEOUT_MS = 60_000

/**
 * A `bwrap` probe's verdict: whether bwrap created the profile, or `timed-out` when it did not finish within the
 * provider's `probeTimeoutMs`, or `resource-limit` when the host could not start it (`EAGAIN`, `ENOMEM`); neither says
 * anything about whether it can.
 */
type BwrapProbe = boolean | 'timed-out' | 'resource-limit'

/**
 * The fix the Landlock escape refusal names, by why the Linux chain fell to Landlock.
 * @param probe - the `bwrap` probe's verdict, or `undefined` when the chain did not probe it.
 * @param installed - whether an executable `bwrap` is on `PATH`, so its probe failed rather than found nothing.
 * @param timeoutMs - the probe's time limit, which a timed-out probe names.
 * @returns the refusal's closing advice.
 */
function bubblewrapAdvice(probe: BwrapProbe | undefined, installed: boolean, timeoutMs: number): string {
  if (probe === 'resource-limit') {
    return 'bubblewrap could not start because the computer is out of processes or memory for a moment; start again to check it again'
  }
  if (probe === 'timed-out') {
    return `bubblewrap's check did not finish within ${String(timeoutMs)} ms, as can happen while the computer is busy; start again to check it again, or raise probeTimeoutMs`
  }
  return installed
    ? 'bubblewrap (bwrap) is installed but could not create a sandbox here, which usually means this system blocks unprivileged user namespaces, as Ubuntu\'s AppArmor setting kernel.apparmor_restrict_unprivileged_userns does for a program no AppArmor profile allows; run `bwrap --ro-bind / / true` to see its error, let bwrap create user namespaces, then start again'
    : 'install bubblewrap (the bwrap command, packaged as bubblewrap), then start again'
}

/**
 * Probe whether `bwrap` can create the profile, without blocking the event loop; the provider retries a failed result.
 * @param timeoutMs - how long bwrap may run before it is killed and the probe reports `timed-out`.
 * @returns the probe's verdict.
 */
function defaultProbeBwrap(timeoutMs: number): Promise<BwrapProbe> {
  return new Promise<BwrapProbe>((resolve) => {
    let child: ChildProcess
    try {
      child = spawn('bwrap', [...bwrapProfileArgs({ mode: 'read-only', workspaceRoot: '/' }), '--', 'true'], { stdio: 'ignore' })
    } catch (error) {
      // spawn throws synchronously for some host limits (ENOMEM); the probe still reports one of its four results.
      resolve(probeErrorVerdict(error))
      return
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      resolve('timed-out')
    }, timeoutMs)
    child.once('error', (error) => {
      clearTimeout(timer)
      resolve(probeErrorVerdict(error))
    })
    child.once('close', (status, signal) => {
      clearTimeout(timer)
      // SIGKILL with no exit status is the kernel's OOM killer, not a verdict on bwrap; another signal (such as
      // seccomp's SIGSYS) is bwrap failing here, which is lasting.
      resolve(status === null && signal === 'SIGKILL' ? 'resource-limit' : status === 0)
    })
  })
}

/** Map a failed `bwrap` spawn: host resource exhaustion is `resource-limit`; a missing binary or any other error is `false`. */
function probeErrorVerdict(error: unknown): BwrapProbe {
  const code = (error as NodeJS.ErrnoException).code
  return code === 'EAGAIN' || code === 'ENOMEM' || code === 'EMFILE' || code === 'ENFILE' ? 'resource-limit' : false
}

/**
 * Functional Seatbelt probe: apply the real `read-only` profile through
 * `sandbox-exec -p` and run `true` under it — exit 0 means the kernel
 * accepted and enforced the profile (`sandbox-exec` exits non-zero when
 * `sandbox_init` refuses it). A missing `sandbox-exec` (every non-macOS
 * host) fails the spawn and probes `unusable`, exactly like the other
 * rungs' absent binaries. Apple marks the CLI deprecated but ships it on
 * every macOS; if it ever disappears, this probe is what fails closed.
 */
function defaultProbeSeatbelt(seatbeltExec: string, timeoutMs: number): boolean {
  const probe = spawnSync(seatbeltExec, [...seatbeltProfileArgs({ mode: 'read-only', workspaceRoot: '/' }), '--', 'true'], {
    timeout: timeoutMs,
    stdio: 'ignore',
  })
  return probe.status === 0
}

/**
 * Functional windows-acl probe: run the runner in read-only mode (zero grants,
 * no ACL mutation) around `cmd /c exit 0` — exit 0 means the runner created
 * the restricted token and spawned the child under it. The win32 chain is a
 * sole candidate, so the product never probes; the probe exists for override
 * chains and mirrors the other rungs' shape.
 */
function defaultProbeWindowsAcl(runnerInvocation: string[], timeoutMs: number): boolean {
  const program = runnerInvocation[0]
  if (program === undefined) return false
  const probe = spawnSync(program, [
    ...runnerInvocation.slice(1),
    '--workspace', tmpdir(), '--temp', tmpdir(), '--mode', 'read-only',
    '--', 'cmd', '/c', 'exit', '0',
  ], {
    timeout: timeoutMs,
    stdio: 'ignore',
  })
  return probe.status === 0
}

/** A selection's outcome: the runner chosen for this command and the `bwrap` verdict that preceded it. */
interface SelectionResult {
  selected: SelectedRunner
  bwrap: BwrapProbe | undefined
}

/** Test hook: inject probe verdicts / a fake launcher / a platform without real runners. */
export interface SandboxInternals {
  /** Replaces `process.platform` for chain selection (exercise any platform's chain from any host). */
  platform?: string
  /** Replaces the platform's chain wholesale (walk mechanics — e.g. probing a rung the product chains only reach unprobed). */
  chain?: readonly SelectedRunner['runner'][]
  /** Replaces the read of `/proc/net/unix`, whose abstract listeners a wrap on the host's network refuses or reports. */
  readUnixSockets?: () => string
  /** Replaces the check whether the kernel offers virtual-machine sockets, which decides bwrap's seccomp filter. */
  vsockOffered?: () => boolean
  /** Replaces the functional `bwrap` probe (the Linux chain's first rung). */
  probeBwrap?: () => BwrapProbe | Promise<BwrapProbe>
  /** Replaces the check whether an executable `bwrap` is on `PATH`, which chooses the escape refusal's advice. */
  bwrapInstalled?: () => boolean
  /** Replaces the functional Landlock launcher probe (the Linux chain's second rung). */
  probeLandlock?: (launcher: string) => SandboxEnforcement | 'unusable'
  /** Replaces the functional Seatbelt probe (the darwin chain's sole rung — only consulted if that chain ever grows). */
  probeSeatbelt?: (seatbeltExec: string) => boolean
  /** Replaces the resolved `landlock-run` launcher path (a fake launcher script). */
  landlockLauncher?: string
  /** Replaces the `sandbox-exec` executable the probe and wraps invoke (a fake script). */
  seatbeltExec?: string
  /** Replaces the resolved windows-acl runner argv prefix (a fake runner). */
  windowsAclRunnerArgs?: string[]
  /** Replaces the resolved windows-acl runner built entry path (a fake lib/runner.js location). */
  windowsAclRunnerEntry?: string
  /** Replaces the functional windows-acl probe (the win32 chain's sole rung — only consulted if that chain ever grows). */
  probeWindowsAcl?: () => boolean
  /** Replaces the private-temp-directory removal at provider dispose (a throwing fake exercises the cleanup-failure path). */
  rmTempDir?: (path: string) => void
}

/** The chain's verdict: which runner confines, and how completely it enforces. */
type SelectedRunner = { runner: LocalSandboxRunner; enforcement: SandboxEnforcement }

/** One live session/workspace pair's private temp directory and capability. */
interface AclTempCapability {
  dir: string
  writeSid: string
  grant: AclWriteGrant
}

/**
 * The runner chain per platform — selection is BY PLATFORM first, probes
 * second: a platform's chain is probed in preference order only when it has
 * MORE than one candidate (probing arbitrates; it does not re-validate a
 * choice that has no alternative). A platform with no chain fails closed at
 * `confine()`. Linux prefers `bwrap` (its mount profile is closest to the
 * mode vocabulary) over the Landlock launcher; darwin has exactly one
 * candidate, selected without any probe.
 */
const PLATFORM_CHAINS: Record<string, readonly SelectedRunner['runner'][]> = {
  linux: ['bwrap', 'landlock'],
  darwin: ['seatbelt'],
  // The Windows restricted-token runner (@deepseek-ai/dsh-sandbox-windows-acl):
  // a sole candidate, selected without a probe — its execution-time refusal
  // fails closed through its stderr signature (windows-acl-run:) and exit 127.
  win32: ['windows-acl'],
}

/**
 * Enforcement completeness a rung claims when selected WITHOUT a probe (a
 * chain of one). `bwrap` and Seatbelt govern every promised file effect by
 * construction, so the claim is a profile fact; `landlock` is listed for the
 * table's totality but is unreachable without a probe (the Linux chain has
 * two rungs, so it is only ever selected through its probe, whose report is
 * what distinguishes full from per-ABI-partial — and the launcher additionally
 * self-reports partial enforcement on stderr at every confined run).
 */
const STATIC_ENFORCEMENT: Record<SelectedRunner['runner'], SandboxEnforcement> = {
  bwrap: 'full',
  landlock: 'full',
  seatbelt: 'full',
  // Everyone stays in both restricting lists for process initialization, but
  // the Low label denies the write authority it used to confer. NTFS hard
  // links still alias a granted workspace file to a path outside it, reads
  // stay unconfined, and an AppContainer-ACL'd tree is unreadable to the
  // child: the backend enforces the remaining ACL-addressable surface but
  // must not advertise the absolute promise.
  'windows-acl': 'partial',
}

/**
 * A probe bound must be a positive finite number: Node treats
 * `spawnSync({ timeout: 0 })` as NO timeout, so an unvalidated 0 would
 * silently mean "unbounded" — the opposite of what the field promises.
 */
function assertPositiveFinite(name: string, value: number): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`sandbox-local: ${name} must be a positive finite number`)
  }
}

/**
 * Validate the protection fields at load. The home must be an existing directory other than the filesystem root,
 * and is canonicalized because every runner compares resolved paths; readable entries must stay inside it.
 * @param config - the schema-defaulted config.
 * @returns the settings each wrap resolves.
 * @throws {Error} naming the invalid field.
 */
function protectionSettings(config: Config): ProtectionSettings {
  const readable = config.protectedHomeReadable as string[]
  const deniedSockets = config.deniedSockets as string[]
  const escapeSocketDirectories = config.escapeSocketDirectories as string[]
  const deniedSocketDirectories = [...new Set([...config.deniedSocketDirectories as string[], ...escapeSocketDirectories])]
  const configuredHome = config.protectedHome
  if (configuredHome === undefined && readable.length > 0) {
    throw new Error('sandbox-local: protectedHomeReadable requires protectedHome')
  }
  for (const socket of deniedSockets) {
    if (!isAbsolute(socket)) throw new Error(`sandbox-local: deniedSockets entries must be absolute paths: ${JSON.stringify(socket)}`)
  }
  for (const [field, directories] of [['deniedSocketDirectories', config.deniedSocketDirectories as string[]], ['escapeSocketDirectories', escapeSocketDirectories]] as const) {
    for (const directory of directories) {
      if (!isAbsolute(directory) || normalize(join(directory, '..')) === normalize(directory)) {
        throw new Error(`sandbox-local: ${field} entries must be absolute paths other than the filesystem root: ${JSON.stringify(directory)}`)
      }
    }
  }
  const privateTmp = config.privateTmp as boolean
  if (configuredHome === undefined) return { home: undefined, readable: [], deniedSockets, deniedSocketDirectories, privateTmp }
  if (!isAbsolute(configuredHome)) throw new Error(`sandbox-local: protectedHome must be an absolute path: ${JSON.stringify(configuredHome)}`)
  let home: string
  try {
    home = realpathSync.native(configuredHome)
    if (!statSync(home).isDirectory()) throw new Error('not a directory')
  } catch (error) {
    throw new Error(`sandbox-local: protectedHome must be an existing directory: ${JSON.stringify(configuredHome)}: ${String(error)}`, { cause: error })
  }
  if (normalize(join(home, '..')) === home) throw new Error('sandbox-local: protectedHome cannot be the filesystem root')
  for (const entry of readable) {
    const normalized = normalize(entry)
    if (entry === '' || isAbsolute(entry) || normalized === '.' || normalized === '..' || normalized.startsWith(`..${sep}`)) {
      throw new Error(`sandbox-local: protectedHomeReadable entries must be relative paths inside protectedHome: ${JSON.stringify(entry)}`)
    }
    // bwrap binds a readable entry back over the hidden home, so a denied socket inside one would stay reachable.
    const path = join(home, entry)
    const resolvedPath = canonicalPath(path)
    const socket = deniedSockets.find(candidate => pathWithin(candidate, path)
      || pathWithin(join(canonicalPath(dirname(candidate)), basename(candidate)), resolvedPath))
    if (socket !== undefined) {
      throw new Error(`sandbox-local: deniedSockets entry ${JSON.stringify(socket)} lies inside the readable entry ${JSON.stringify(entry)}, where commands could reach it`)
    }
  }
  return { home, readable, deniedSockets, deniedSocketDirectories, privateTmp }
}

/**
 * Validate the network-denied sockets and directories at load and add them to the protection a command whose policy
 * restricts the network gets.
 * @param config - the schema-defaulted config.
 * @param protection - the validated protection every command gets.
 * @returns the protection with the network-denied entries.
 * @throws {Error} naming the invalid field.
 */
function networkProtectionSettings(config: Config, protection: ProtectionSettings): ProtectionSettings {
  const sockets = config.networkDeniedSockets as string[]
  const directories = config.networkDeniedSocketDirectories as string[]
  for (const socket of sockets) {
    if (!isAbsolute(socket)) throw new Error(`sandbox-local: networkDeniedSockets entries must be absolute paths: ${JSON.stringify(socket)}`)
  }
  for (const directory of directories) {
    if (!isAbsolute(directory) || normalize(join(directory, '..')) === normalize(directory)) {
      throw new Error(`sandbox-local: networkDeniedSocketDirectories entries must be absolute paths other than the filesystem root: ${JSON.stringify(directory)}`)
    }
  }
  return {
    ...protection,
    deniedSockets: [...new Set([...protection.deniedSockets, ...sockets])],
    deniedSocketDirectories: [...new Set([...protection.deniedSocketDirectories, ...directories])],
  }
}

/**
 * Validate `protectedHomeToolReadable` at load: each entry is a relative path inside the home.
 * @param config - the schema-defaulted config.
 * @param home - the canonical protected home, or `undefined` when none is configured.
 * @returns the entries, relative to the home.
 * @throws {Error} naming the invalid entry, or an entry given without a home.
 */
function toolReadableEntries(config: Config, home: string | undefined): readonly string[] {
  const entries = config.protectedHomeToolReadable as string[]
  if (home === undefined && entries.length > 0) throw new Error('sandbox-local: protectedHomeToolReadable requires protectedHome')
  for (const entry of entries) {
    const normalized = normalize(entry)
    if (entry === '' || isAbsolute(entry) || normalized === '.' || normalized === '..' || normalized.startsWith(`..${sep}`)) {
      throw new Error(`sandbox-local: protectedHomeToolReadable entries must be relative paths inside protectedHome: ${JSON.stringify(entry)}`)
    }
  }
  return entries.map(entry => normalize(entry))
}

/**
 * The denial dialect each runner's kernel speaks — the case-insensitive stderr substrings a
 * denied file effect produces under it, carried on every wrap (the seam's
 * `ConfinedArgv.denialSignatures`).
 */
const DENIAL_SIGNATURES = {
  bwrap: ['read-only file system'],
  landlock: ['permission denied'],
  seatbelt: ['operation not permitted'],
  // pwsh/.NET: "Access to the path '...' is denied."; cmd: "Access is denied.";
  // Node EACCES: "permission denied"; EPERM: "operation not permitted".
  'windows-acl': ['access is denied', 'access to the path', 'permission denied', 'operation not permitted'],
  runnerCommand: ['read-only file system', 'permission denied'],
} as const satisfies Record<SelectedRunner['runner'] | 'runnerCommand', readonly string[]>

/** The windows-acl runner's documented failure exit (its own RUNNER_FAILURE_EXIT contract, distinct from Landlock's 125). */
const WINDOWS_ACL_RUNNER_FAILURE_EXIT = 127

/**
 * Runner-owned fatal diagnostics. Landlock has a versioned exit-125 plus
 * fatal-line launcher-failure contract. Bubblewrap's current fatal paths exit
 * 1 but its public contract does not reserve that status, while sandbox-exec
 * publishes no launcher-failure status; those backends remain signature-only.
 * The windows-acl runner prints `windows-acl-run: <detail>` on every
 * runner-side failure and exits 127 — the rule is exit-gated on that status
 * so a confined command that merely PRINTS the signature (or a runner
 * cleanup failure reported on a non-zero child exit) is never misclassified
 * as "the command did not run". Keep the Landlock tuple aligned with the
 * assembled snapshot fixture at
 * `packages/test-support/session-snapshot/tests/fixtures/partial-landlock-sandbox.ts`.
 */
const RUNNER_FAILURE_RULES = {
  bwrap: [{ fatalSignatures: ['bwrap: '] }],
  landlock: [{
    allowedExitCodes: [LAUNCHER_FAILURE_EXIT],
    fatalSignatures: [`${LAUNCHER_BIN}: `],
    informationalLines: [`${LAUNCHER_BIN}: partial enforcement (older Landlock ABI)`],
  }],
  seatbelt: [{ fatalSignatures: ['sandbox-exec: '] }],
  'windows-acl': [{ allowedExitCodes: [WINDOWS_ACL_RUNNER_FAILURE_EXIT], fatalSignatures: ['windows-acl-run: '] }],
} as const satisfies Record<SelectedRunner['runner'], readonly RunnerFailureRule[]>

/**
 * Local process-sandbox provider. Registers as `ctx.sandbox`. Caches the
 * chain verdict and, on the windows-acl rung, the write grants
 * ({@link AclWriteGrant}: the standing workspace-root grant per workspace
 * and the revocable private-temp grant per live session/workspace pair, the
 * latter revoked on provider dispose); the one-time probes spawn nothing
 * else.
 */
export class LocalSandboxProvider extends SandboxProvider {
  // Inline schema call: the config catalog walks `static Config` statically.
  static Config: z<Config> = z.object({
    runnerCommand: z.array(z.string()).default([]),
    runnerFailureSignatures: z.array(z.string()).default([]),
    probeTimeoutMs: z.natural().min(1).max(MAX_PROBE_TIMEOUT_MS).default(5_000),
    probeAttempts: z.natural().max(MAX_PROBE_ATTEMPTS).default(3),
    probeBackoffMs: z.natural().max(MAX_PROBE_BACKOFF_MS).default(250),
    protectedHome: z.string(),
    protectedHomeReadable: z.array(z.string()).default([]),
    protectedHomeToolReadable: z.array(z.string()).default([]),
    deniedSockets: z.array(z.string()).default([]),
    deniedSocketDirectories: z.array(z.string()).default([]),
    escapeSocketDirectories: z.array(z.string()).default([]),
    privateTmp: z.boolean().default(false),
    networkDeniedSockets: z.array(z.string()).default([...NETWORK_DENIED_SOCKETS]),
    networkDeniedSocketDirectories: z.array(z.string()).default([...NETWORK_DENIED_SOCKET_DIRECTORIES]),
  })

  /** Test hook (mirrors the bash executors' `internals`). */
  internals: SandboxInternals = {}

  private readonly runnerCommand: string[] | undefined
  private readonly configuredRunnerFailureSignatures: string[]
  private readonly probeTimeoutMs: number
  private readonly probeAttempts: number
  private readonly probeBackoffMs: number
  private readonly protection: ProtectionSettings
  /** {@link protection} with the sockets and directories denied to a command whose network is restricted. */
  private readonly networkProtection: ProtectionSettings
  /** The configured {@link Config.protectedHomeToolReadable}, relative to the home; never part of a profile. */
  private readonly toolReadable: readonly string[]
  /** The configured {@link Config.escapeSocketDirectories}, checked for existence at every wrap. */
  private readonly escapeSocketDirectories: readonly string[]
  /** The last accepted abstract-socket finding that was logged. */
  private lastAcceptedSockets: string | undefined
  /** Cached usable runner; undefined until a confined wrap finds one. A failed walk is never cached. */
  private selectedRunner: SelectedRunner | undefined
  /** The `bwrap` verdict that accompanied {@link selectedRunner}, which the Landlock escape refusal's advice names. */
  private selectedBwrap: BwrapProbe | undefined
  /** The selection in flight, shared by commands that arrive before it finishes. */
  private selecting: Promise<{ selected: SelectedRunner | undefined; bwrap: BwrapProbe | undefined }> | undefined
  /**
   * Server-lifetime write grants (windows-acl rung): the STANDING
   * workspace-root grant per workspace (its ACE is the cross-session reuse
   * cache and outlives the provider — never revoked) and the REVOCABLE
   * private-temp grant per live session/workspace pair (revoked on provider
   * dispose).
   */
  private readonly workspaceGrants = new Map<string, AclWriteGrant>()
  private readonly tempCapabilities = new Map<string, AclTempCapability>()

  constructor(ctx: Context, config: Config) {
    super(ctx)
    // The schema (static Config) defaults every field — the casts record
    // those runtime facts. An empty runnerCommand means "not configured":
    // use the platform chain.
    const runner = config.runnerCommand as string[]
    const runnerFailureSignatures = config.runnerFailureSignatures as string[]
    if (runner.length === 0 && runnerFailureSignatures.length > 0) {
      throw new Error('sandbox-local: runnerFailureSignatures requires runnerCommand')
    }
    if (runner.length > 0 && runnerFailureSignatures.length === 0) {
      throw new Error('sandbox-local: runnerCommand requires at least one runnerFailureSignatures entry')
    }
    if (runnerFailureSignatures.some(signature => signature.trim().length === 0 || /[\r\n]/u.test(signature))) {
      throw new Error('sandbox-local: runnerFailureSignatures entries must be non-empty single-line strings')
    }
    this.runnerCommand = runner.length > 0 ? runner : undefined
    this.configuredRunnerFailureSignatures = runnerFailureSignatures
    this.probeTimeoutMs = config.probeTimeoutMs as number
    assertPositiveFinite('probeTimeoutMs', this.probeTimeoutMs)
    this.probeAttempts = config.probeAttempts as number
    assertPositiveFinite('probeAttempts', this.probeAttempts)
    this.probeBackoffMs = config.probeBackoffMs as number
    this.protection = protectionSettings(config)
    this.networkProtection = networkProtectionSettings(config, this.protection)
    this.toolReadable = toolReadableEntries(config, this.protection.home)
    this.escapeSocketDirectories = config.escapeSocketDirectories as string[]
    // An operator-supplied runner does not use the ACL backend. The registry
    // remains optional and may be mounted after this provider.
    /* v8 ignore next 3 -- Windows-only registration; the Linux coverage lane cannot take this branch */
    if (process.platform === 'win32' && this.runnerCommand === undefined) {
      ctx.inject(['skills'], (skillsCtx) => { registerAclDiagnosisSkill(skillsCtx) })
    }
    // The temp grants are revoked with the provider: a clean server
    // shutdown leaves no temp ACEs behind (workspace ACEs stand by design —
    // the reuse cache; an unclean shutdown leaves them for the next
    // provision's exact-ACE skip).
    ctx.effect(() => () => {
      this.revokeAclGrants()
    })
  }

  /**
   * The configured `protectedHome`, canonicalized at load.
   * @returns the protected directory, or `undefined` when none is configured.
   */
  override get protectedHome(): string | undefined {
    return this.protection.home
  }

  /**
   * The home and its aliases found now, with the resolved readable entries and the tool-readable entries under each.
   * @returns the protected reads, or `undefined` when no home is configured.
   * @throws {SandboxUnsupportedPolicyError} when the Linux mount table cannot be read.
   */
  override get protectedReads(): ProtectedReads | undefined {
    const protection = resolveProtection(this.protection)
    const home = protection.home
    if (home === undefined) return undefined
    const roots = [home, ...protection.homeAliases]
    const entries = protection.readable.map(entry => relative(home, entry.path))
    return {
      roots,
      readable: roots.flatMap(root => entries.map(entry => join(root, entry))),
      toolReadable: roots.flatMap(root => this.toolReadable.map(entry => join(root, entry))),
    }
  }

  /**
   * Whether the protection a wrap applies now covers every alias of the home and of each denied socket. A consumer
   * that reports which rules hold, such as a verification command, reports the home and socket rules as unknown
   * when this is `unknown`.
   * @returns the coverage; `complete` when nothing is protected.
   * @throws {SandboxUnsupportedPolicyError} when the Linux mount table cannot be read.
   */
  aliasCoverage(): AliasCoverage {
    return resolveProtection(this.protection).aliasCoverage
  }

  /**
   * Wrap `argv` in the selected runner's invocation for `policy` — the configured
   * `runnerCommand` when present (the operator's assertion, no probe), else the platform
   * chain's runner speaking its own profile dialect.
   *
   * @param argv - the exact argv the caller is about to spawn.
   * @param policy - the file-effect policy this execution runs under, with its network; under a `proxy` network the
   *   caller's argv runs behind the bridge to the proxy's socket ({@link bridgedArgv}).
   * @param signal - cancellation before policy resolution or grant creation.
   * @returns the wrapped argv plus the selected backend's enforcement completeness, denial
   *   signatures, and structured runner-failure rules; throws the fail-closed
   *   `SANDBOX_UNAVAILABLE` error when the platform has no usable runner,
   *   `HOME_IN_WRITABLE_ROOT` when a writable root overlaps the protected home, and
   *   `SANDBOX_UNSUPPORTED_POLICY` when the policy restricts the network on a runner that cannot
   *   ({@link RUNNER_NETWORK}), or when it shares the host's network, the risk is not accepted, and an abstract Unix
   *   socket listens on the host or `/proc/net/unix` cannot be read (Linux runners). Where the risk is accepted and
   *   such a socket exists, the wrap runs with `partial` enforcement.
   */
  async confine(argv: readonly string[], policy: SandboxPolicy, signal?: AbortSignal): Promise<ConfinedArgv> {
    signal?.throwIfAborted()
    policy = { ...policy, workspaceRoot: canonicalPath(policy.workspaceRoot) }
    const protection = resolveProtection(this.protection)
    if (protection.home !== undefined) {
      const roots = workspaceWritableRoots(policy)
      for (const path of [protection.home, ...protection.homeAliases]) assertRootsOutsideHome(roots, path)
    }
    // Under `proxy` the command starts behind the bridge, whose own failure is a runner failure: the command never ran.
    const command = policy.network?.mode === 'proxy' ? bridgedArgv(policy.network.socket, argv) : [...argv]
    const bridgeRules: readonly RunnerFailureRule[] = policy.network?.mode === 'proxy' ? [{ fatalSignatures: [BRIDGE_DIAGNOSTIC] }] : []
    if (this.runnerCommand !== undefined) {
      const open = (this.internals.platform ?? process.platform) === 'linux' && this.hostNetworkOpen(policy)
      return Promise.resolve<ConfinedArgv>({
        argv: [...this.runnerCommand, ...bwrapProfileArgs(policy, this.restricted(policy, protection)), '--', ...command],
        enforcement: open ? 'partial' : 'full',
        denialSignatures: DENIAL_SIGNATURES.runnerCommand,
        runnerFailureRules: [{ fatalSignatures: this.configuredRunnerFailureSignatures }, ...bridgeRules],
      })
    }
    const { selected, bwrap } = await this.selectRunner(policy.mode)
    const escape = this.escapeSocketDirectories.find(directory => existsSync(directory))
    if (escape !== undefined && !RUNNER_PROTECTION[selected.runner].socketConnect) {
      // Only the Linux chain falls back from bwrap; the advice is about bwrap, so another runner's refusal has none.
      const advice = selected.runner === 'landlock'
        ? `; ${bubblewrapAdvice(bwrap, (this.internals.bwrapInstalled ?? bwrapOnPath)(), this.probeTimeoutMs)}`
        : ''
      throw new SandboxUnsupportedPolicyError(`the ${selected.runner} sandbox cannot deny the sockets in ${JSON.stringify(escape)}, through which a command could start programs outside the sandbox, so confined commands are refused here${advice}`)
    }
    if (policy.network !== undefined && policy.network.mode !== 'host' && !RUNNER_NETWORK[selected.runner]) {
      throw new SandboxUnsupportedPolicyError(networkRefusal(selected.runner, policy.network))
    }
    const open = (selected.runner === 'bwrap' || selected.runner === 'landlock') && this.hostNetworkOpen(policy)
    const profileArgv = this.runnerArgv(selected.runner, policy, this.restricted(policy, protection))
    // No mount rule hides virtual-machine sockets, the transport between a VM such as WSL and its host.
    const filtered = selected.runner === 'bwrap' && (escape !== undefined || (this.internals.vsockOffered ?? vsockOffered)())
    const runnerArgv = filtered ? withSeccompFilter(profileArgv) : profileArgv
    return Promise.resolve<ConfinedArgv>({
      argv: [...runnerArgv, '--', ...command],
      enforcement: open ? 'partial' : selected.enforcement,
      denialSignatures: DENIAL_SIGNATURES[selected.runner],
      runnerFailureRules: [...RUNNER_FAILURE_RULES[selected.runner], ...bridgeRules],
    })
  }

  /**
   * The protection one wrap applies: the resolved protection, or for a policy that restricts the network, which only a
   * runner that confines the network reaches, the protection with the network-denied sockets and directories.
   * @param policy - the policy being wrapped.
   * @param protection - the protection every command gets, resolved for this wrap.
   * @returns the protection to express.
   */
  private restricted(policy: SandboxPolicy, protection: Protection): Protection {
    return policy.network === undefined || policy.network.mode === 'host' ? protection : resolveProtection(this.networkProtection)
  }

  /**
   * The abstract-socket check of a wrap that shares the host's network namespace. Without an accepted risk, a
   * listening abstract Unix socket, or a table that cannot be read, refuses the wrap; with it, the wrap runs, and the
   * sockets are logged and the wrap's enforcement is `partial`.
   * @param policy - the policy being wrapped.
   * @returns whether the command runs with an abstract socket reachable or unchecked, which weakens the sandbox.
   * @throws {SandboxUnsupportedPolicyError} when the risk is not accepted and the check finds a socket or cannot read.
   */
  private hostNetworkOpen(policy: SandboxPolicy): boolean {
    if (policy.network !== undefined && policy.network.mode !== 'host') return false
    const check = checkAbstractSockets(this.internals.readUnixSockets)
    if (policy.network === undefined) {
      refuseAbstractSockets(check)
      return false
    }
    if (check.kind === 'names' && check.names.length === 0) return false
    this.warnAcceptedSockets(check)
    return true
  }

  /** Log an accepted abstract-socket gap once for each distinct finding, not at every wrap. */
  private warnAcceptedSockets(check: AbstractSocketCheck): void {
    const finding = check.kind === 'names' ? `abstract Unix sockets ${check.names.join(', ')}` : `an unreadable socket table (${check.reason})`
    if (finding === this.lastAcceptedSockets) return
    this.lastAcceptedSockets = finding
    this.ctx.logger.warn(`sandbox-local: a command runs on the host's network with the risk accepted, so it can reach ${finding}; the sandbox does not cover them`)
  }

  /** The selected rung's runner invocation (program + profile arguments) for one policy and protection. */
  private runnerArgv(runner: SelectedRunner['runner'], policy: SandboxPolicy, protection: Protection): string[] {
    switch (runner) {
      case 'bwrap': return ['bwrap', ...bwrapProfileArgs(policy, protection)]
      case 'landlock': return [this.landlockLauncher(), ...landlockProfileArgs(policy, protection)]
      case 'seatbelt': return [this.seatbeltExec(), ...seatbeltProfileArgs(policy, protection)]
      case 'windows-acl': return this.windowsAclRunnerArgv(policy)
      default: return assertNever(runner)
    }
  }

  /**
   * The windows-acl runner argv for one policy. With a calling session (the
   * policy's `sessionId`) under workspace-write, the grants are materialized
   * once per provider lifetime — the standing workspace-root grant per
   * workspace and a revocable, RANDOM private-temp capability per live
   * session/workspace pair. The runner receives `--write-sid` plus
   * `--temp-write-sid` and grants nothing itself. Agentless workspace-write
   * calls pass the ambient temp ROOT and no SID flags: the runner creates and
   * removes a random private child directory for that one invocation.
   * Additional directory grants apply only to harness filesystem operations
   * on Windows; process confinement keeps the workspace and private temp grants.
   * @param policy - the resolved per-call policy.
   * @returns the runner invocation.
   */
  private windowsAclRunnerArgv(policy: SandboxPolicy): string[] {
    const sessionId = policy.sessionId
    if (sessionId === undefined || policy.mode === 'read-only') {
      return [
        ...this.windowsAclRunnerInvocation(),
        '--workspace', policy.workspaceRoot,
        '--temp', tmpdir(),
        '--mode', policy.mode,
      ]
    }
    const temp = this.materializeAclGrant(sessionId, policy.workspaceRoot)
    return [
      ...this.windowsAclRunnerInvocation(),
      '--workspace', policy.workspaceRoot,
      '--temp', temp.dir,
      '--mode', policy.mode,
      '--write-sid', workspaceWriteSid(policy.workspaceRoot),
      '--temp-write-sid', temp.writeSid,
    ]
  }

  /**
   * Materialize one workspace-write policy's ACEs once per provider
   * lifetime. The workspace SID and standing root grant are shared by the
   * workspace. The temp directory is random and carries a distinct SID, so
   * another session on the same workspace cannot use the shared workspace
   * SID to enter it. A fresh provider always chooses a new path; crash
   * residue therefore cannot collide with or authorize a resumed session.
   * Fail-closed: a half-materialized temp grant is revoked and its directory
   * removed before the error propagates. A temp root inside the workspace
   * throws `SandboxPreparationError` `SANDBOX_INVALID_TEMP_ROOT` before any ACL
   * change; any other failure throws `SANDBOX_PREPARATION_FAILED` with the
   * platform error as `cause`.
   * @param sessionId - the policy's calling-session identity.
   * @param workspaceRoot - the resolved policy root.
   * @returns the pair's private temp directory and write capability.
   */
  private materializeAclGrant(sessionId: SessionId, workspaceRoot: string): AclTempCapability {
    let tempInsideWorkspace: boolean
    try {
      tempInsideWorkspace = isTempRootInsideWorkspace(workspaceRoot, tmpdir())
    } catch (error) {
      throw aclPreparationFailure('workspace and temp directory resolution', error)
    }
    if (tempInsideWorkspace) {
      throw new SandboxPreparationError(
        `sandbox-local: windows-acl temp root must be outside the workspace: workspace=${workspaceRoot}; temp=${tmpdir()}. `
        + 'A private temp directory there would inherit the workspace grant, so the command did not run. '
        + 'Set TEMP and TMP to a directory outside the workspace, or open a workspace that does not contain the temp directory.',
        'SANDBOX_INVALID_TEMP_ROOT',
      )
    }
    const writeSid = workspaceWriteSid(workspaceRoot)
    if (!this.workspaceGrants.has(workspaceRoot)) {
      let grant: AclWriteGrant
      try {
        grant = AclWriteGrant.create(writeSid)
      } catch (error) {
        throw aclPreparationFailure('workspace grant', error)
      }
      try {
        grant.add(workspaceRoot, true)
      } catch (error) {
        // Free the SID; a standing ACE (if the apply succeeded before a
        // post-apply throw) is the intended end state, not an error
        // artifact — nothing to revoke.
        try {
          grant.dispose()
        } catch (cleanupError) {
          throw aclPreparationFailure('workspace grant', error, [cleanupError])
        }
        throw aclPreparationFailure('workspace grant', error)
      }
      this.workspaceGrants.set(workspaceRoot, grant)
    }
    const key = JSON.stringify([String(sessionId), workspaceRoot])
    const existing = this.tempCapabilities.get(key)
    if (existing !== undefined) return existing
    let tempDir: string
    try {
      tempDir = mkdtempSync(join(tmpdir(), 'dsh-'))
    } catch (error) {
      throw aclPreparationFailure('private temp directory creation', error)
    }
    const tempSid = tempWriteSid(tempDir)
    let grant: AclWriteGrant | undefined
    try {
      grant = AclWriteGrant.create(tempSid)
      grant.add(tempDir)
    } catch (error) {
      const cleanupFailures: unknown[] = []
      if (grant !== undefined) {
        try {
          grant.dispose()
        } catch (cleanupError) {
          cleanupFailures.push(cleanupError)
        }
      }
      try {
        this.removeTempDir(tempDir)
      } catch (cleanupError) {
        cleanupFailures.push(cleanupError)
      }
      throw aclPreparationFailure('temp grant materialization', error, cleanupFailures)
    }
    const capability = { dir: tempDir, writeSid: tempSid, grant }
    this.tempCapabilities.set(key, capability)
    return capability
  }

  /**
   * Dispose every write grant (provider dispose): the revocable temp ACEs
   * are revoked, the private temp directories this provider created are
   * removed, and every SID allocation is freed; the standing workspace ACEs
   * stay (the reuse cache). Cleanup failures are reported, not thrown:
   * cordis teardown must not be aborted by grant cleanup. A crash skips all
   * of it, but a new provider never reuses the residue's random path or SID;
   * OS temp hygiene (or manual removal) eventually reclaims it.
   */
  private revokeAclGrants(): void {
    if (this.workspaceGrants.size === 0 && this.tempCapabilities.size === 0) return
    const failures: unknown[] = []
    for (const grant of [...this.workspaceGrants.values(), ...[...this.tempCapabilities.values()].map(capability => capability.grant)]) {
      try {
        grant.dispose()
      } catch (error) {
        failures.push(error)
      }
    }
    for (const { dir } of this.tempCapabilities.values()) {
      try {
        this.removeTempDir(dir)
      } catch (error) {
        failures.push(error)
      }
    }
    this.workspaceGrants.clear()
    this.tempCapabilities.clear()
    if (failures.length > 0) {
      this.ctx.logger.warn(`sandbox-local: windows-acl grant cleanup completed with ${failures.length} failure(s)`)
      for (const error of failures) this.ctx.logger.warn(error)
    }
  }

  /** Remove one provider-owned private temp directory (injectable for cleanup tests). */
  private removeTempDir(dir: string): void {
    const remove = this.internals.rmTempDir ?? ((path: string) => { rmSync(path, { recursive: true, force: true }) })
    remove(dir)
  }

  /**
   * Resolve which runner confines commands: this platform's chain ({@link PLATFORM_CHAINS}), its sole
   * candidate selected directly, multiple candidates arbitrated by functional probes in chain order.
   * A usable runner is remembered for the provider's lifetime. A walk that finds none is retried up to
   * `probeAttempts` times with doubling backoff on a timer, so the event loop keeps running, and then refused
   * fail-closed without being remembered: the next command probes again. The refusal is `transient` only when the
   * last `bwrap` check timed out or hit a resource limit; any other failure is a lasting one.
   */
  private selectRunner(mode: ConfinedSandboxMode): Promise<SelectionResult> {
    if (this.selectedRunner !== undefined) return Promise.resolve({ selected: this.selectedRunner, bwrap: this.selectedBwrap })
    // Concurrent commands share one walk and its verdict, so one probe's result is never overwritten by another's.
    this.selecting ??= this.walkChain().finally(() => { this.selecting = undefined })
    return this.selecting.then((verdict) => {
      if (verdict.selected === undefined) {
        throw new SandboxUnavailableError(mode, undefined, { transient: verdict.bwrap === 'timed-out' || verdict.bwrap === 'resource-limit' })
      }
      return { selected: verdict.selected, bwrap: verdict.bwrap }
    })
  }

  /**
   * One selection: the chain walk, retried up to `probeAttempts` times with doubling backoff while no rung is usable.
   * The runner is remembered only when no transient `bwrap` result sits above it, so a Landlock fallback after a
   * timed-out `bwrap` probe serves this command and the next one probes `bwrap` again.
   */
  private async walkChain(): Promise<{ selected: SelectedRunner | undefined; bwrap: BwrapProbe | undefined }> {
    let wait = this.probeBackoffMs
    let bwrap: BwrapProbe | undefined
    for (let attempt = 1; ; attempt++) {
      const walk = await this.chainVerdict()
      bwrap = walk.bwrap
      if (walk.selected !== undefined) {
        const transient = bwrap === 'timed-out' || bwrap === 'resource-limit'
        if (!transient) {
          this.selectedRunner = walk.selected
          this.selectedBwrap = bwrap
        }
        return { selected: walk.selected, bwrap }
      }
      if (attempt >= this.probeAttempts) break
      if (wait > 0) await new Promise<void>(resolve => setTimeout(resolve, wait))
      wait = Math.min(wait * 2, MAX_PROBE_BACKOFF_MS)
    }
    return { selected: undefined, bwrap }
  }

  /** Walk this platform's chain: sole candidate unprobed, several probed in order; `selected` is undefined when none is usable. */
  private async chainVerdict(): Promise<{ selected: SelectedRunner | undefined; bwrap: BwrapProbe | undefined }> {
    const chain = this.internals.chain ?? PLATFORM_CHAINS[this.internals.platform ?? process.platform] ?? []
    const [first, ...rest] = chain
    if (first === undefined) return { selected: undefined, bwrap: undefined }
    // A sole candidate needs no arbitration; its execution-time refusal still fails closed.
    if (rest.length === 0) return { selected: { runner: first, enforcement: STATIC_ENFORCEMENT[first] }, bwrap: undefined }
    let bwrap: BwrapProbe | undefined
    for (const runner of chain) {
      let enforcement: SandboxEnforcement | 'unusable'
      if (runner === 'bwrap') {
        const probe = this.internals.probeBwrap ?? (() => defaultProbeBwrap(this.probeTimeoutMs))
        bwrap = await probe()
        enforcement = bwrap === true ? 'full' : 'unusable'
      } else {
        enforcement = this.probeRunner(runner)
      }
      if (enforcement !== 'unusable') return { selected: { runner, enforcement }, bwrap }
    }
    return { selected: undefined, bwrap }
  }

  /** One non-bwrap rung's functional probe (each at most once, via the chain walk). */
  private probeRunner(runner: Exclude<SelectedRunner['runner'], 'bwrap'>): SandboxEnforcement | 'unusable' {
    // Seatbelt's deny-file-write* profile governs every promised file effect by construction, so its passing probe
    // is full enforcement; the Landlock launcher's probe report distinguishes full from per-ABI-partial, while
    // windows-acl is always partial for its documented hard-link, unconfined-read, and AppContainer-ACL boundaries.
    switch (runner) {
      case 'landlock': {
        const probe = this.internals.probeLandlock ?? (launcher => defaultProbeLandlock(launcher, { timeoutMs: this.probeTimeoutMs }))
        return probe(this.landlockLauncher())
      }
      case 'seatbelt': {
        const probe = this.internals.probeSeatbelt ?? (exec => defaultProbeSeatbelt(exec, this.probeTimeoutMs))
        return probe(this.seatbeltExec()) ? 'full' : 'unusable'
      }
      case 'windows-acl': {
        const probe = this.internals.probeWindowsAcl
          ?? (() => defaultProbeWindowsAcl(this.windowsAclRunnerInvocation(), this.probeTimeoutMs))
        return probe() ? 'partial' : 'unusable'
      }
      default: return assertNever(runner)
    }
  }

  /** The Landlock launcher to probe and exec (test hook over the resolved one). */
  private landlockLauncher(): string {
    return this.internals.landlockLauncher ?? landlockLauncherPath()
  }

  /** The `sandbox-exec` executable to probe and exec (test hook over the system one). */
  private seatbeltExec(): string {
    return this.internals.seatbeltExec ?? 'sandbox-exec'
  }

  /**
   * The windows-acl runner argv prefix: the built lib/runner.js entry when
   * present (production), else the package source through tsx (development).
   * Pin the source loader and TypeScript paths to this installation, independently
   * of target cwd or environment overrides.
   * The prefix stays `[node, runner, ...]` — a future native-exe runner keeps
   * the same argv contract and only swaps these entries.
   */
  private windowsAclRunnerInvocation(): string[] {
    const override = this.internals.windowsAclRunnerArgs
    if (override !== undefined) return override
    const builtEntry = this.internals.windowsAclRunnerEntry ?? fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-sandbox-windows-acl/runner'))
    if (existsSync(builtEntry)) return [process.execPath, builtEntry]
    const sourceEntry = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-sandbox-windows-acl/src/runner.ts'))
    const sourceConfig = fileURLToPath(new URL('../../../../tsconfig.base.json', import.meta.url))
    const registration = `import { register } from ${JSON.stringify(import.meta.resolve('tsx/esm/api'))}; register({ tsconfig: ${JSON.stringify(sourceConfig)} });`
    return [process.execPath, '--import', `data:text/javascript,${encodeURIComponent(registration)}`, sourceEntry]
  }
}

export default LocalSandboxProvider
