# CLI contract: landlock-run

This file pins the launcher's externally observable behavior — the cross-repo compatibility surface between the binaries and every consumer. Consumers interact with it through the entry package (`launcherPath`/`probe`/`grantArgs`) and the launcher protocol; changing anything below requires a version bump for the whole package family and a note in the release notes.

## Invocation grammar

```text
landlock-run [--ro <path>]... [--rw <path>]... [<network option>]... -- <argv>...
landlock-run --probe
```

- `--ro <path>`: grant read + execute beneath `<path>`.
- `--rw <path>`: grant full filesystem access beneath `<path>` (every access the negotiated kernel ABI can govern).
- Everything not granted is denied — Landlock rulesets are allow-lists.
- A grant on a non-directory keeps only its file-compatible access bits (this is how a `--rw /dev/null` grant works).
- Each grant path must be absolute or relative to the launcher's working directory with no symbolic link in any component, the last included: the launcher opens it with `openat2(RESOLVE_NO_SYMLINKS)` and refuses one that names a link (exit `125`, `cannot open rule path`). A caller resolves its grants first; a path swapped for a link after that check makes the run fail instead of granting the link's target.
- Network options (prototype on `proto/sandbox-copyback` under the lead's decision L388, not yet released; a call without them behaves as before):
  - `--connect-port <n>` / `--bind-port <n>` (repeatable, 1 to 65535): allow TCP connect or bind to that port. Either one makes every other TCP connect and bind refused (`EACCES`).
  - `--no-tcp`: govern TCP with only the listed ports (none when none are listed). Landlock's TCP rules need ABI 4; on an older kernel the launcher exits `125` with `TCP port rules need Landlock ABI 4` rather than run with the network open.
  - `--scope`: scope abstract Unix sockets and signals to the sandbox (ABI 6): a connect to an abstract socket made outside, or a signal to a process outside, is refused (`EPERM`). On an older kernel the run proceeds with one stderr notice that they are not scoped.
  - `--seccomp`: install the allow-list filter of `packages/entry/src/seccomp_policy.h` after the ruleset. `socket()` is allowed for `AF_UNIX`, `AF_NETLINK` with `NETLINK_ROUTE`, and TCP over `AF_INET`/`AF_INET6`. `io_uring_setup`, `io_uring_enter`, `io_uring_register`, x32 and other-architecture syscalls are refused, as is every other socket family, type and protocol. Refusals return `EACCES`. The filter exists for x86-64 and arm64; elsewhere `--seccomp` exits `125`.
  - `--allow-udp`: with `--seccomp`, also allow UDP sockets. Without `--seccomp` it is a usage error.
  - `--reap`: fork, confine and exec the command in the child, and stay as its parent (a child subreaper). When the command exits, kill every process it left running, collect them, print `landlock-run: reaped <n> process(es) the command left running` when there were any, and exit with the command's status (128 plus the signal when a signal ended it). It holds only while the command cannot signal the launcher, so without `--scope` the launcher prints a notice that the command could escape the reap.
- `--`: mandatory separator; everything after it is the command argv, exec'd via `execvp` with the launcher's environment unchanged.
- `--probe`: mutually exclusive with grants and a command.
- No other flags, no environment-variable inputs.
- These options are additive to the released contract above; releasing them needs the version bump and release note this file asks for.

## Exit codes

- `125` (`LAUNCHER_FAILURE_EXIT`): every launcher-level failure — usage error, kernel that cannot enforce Landlock, unopenable grant root (including one that names a symbolic link), failed `exec`. The wrapped command was NOT run.
- After a successful `exec`, every child status is passed through unchanged, including 125. Consumers therefore require both status 125 and a `landlock-run: ` fatal line to attribute launcher failure.
- `--probe`: `0` when the kernel enforces (fully or partially), `125` otherwise.

## Report lines

- Probe success prints exactly one stdout line: `landlock: fully enforced` or `landlock: partially enforced (older ABI)`. The entry package's `probe()` maps these to `full`/`partial`; a non-zero probe exit maps to `unusable`.
- A confined run under a partial-ABI kernel prints one stderr line `landlock-run: partial enforcement (older Landlock ABI)` and proceeds — still confined for everything the kernel supports.
- Every fatal error prints one stderr line prefixed `landlock-run: ` before exiting `125`.

## Confinement semantics

The launcher sets `no_new_privs`, installs the ruleset on itself, and `exec`s the command; the ruleset is inherited across `execve`, so every descendant process is equally confined. The ruleset governs the filesystem accesses of the kernel's negotiated Landlock ABI (up to ABI 5); accesses newer than the running ABI are not governed and are the difference between `full` and `partial`.
