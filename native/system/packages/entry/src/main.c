/*
 * landlock-run: self-restrict-then-exec Landlock launcher.
 *
 * The Landlock rung of a consuming sandbox seam, for Linux hosts where
 * `bwrap` is
 * unusable (not installed, unprivileged user namespaces disabled, or an LSM
 * profile that denies mount — Landlock is an independent syscall family and
 * needs none of those). The launcher installs a Landlock
 * ruleset on itself and `exec`s the wrapped command; the ruleset is inherited
 * across `execve`, so the command (and every process it spawns) runs confined
 * while the invoking process stays unrestricted.
 *
 * CLI contract (mirrors the `bwrap` runner argv shape the executor wraps):
 *
 *   landlock-run [--ro <path>]... [--rw <path>]... [network options] -- <argv>...
 *   landlock-run --probe
 *
 * Network options (stage 2 `sandbox` groundwork under L388, proto/sandbox-copyback; additive, so a call without
 * them behaves exactly as before):
 *   --connect-port <n>  allow TCP connect to port n (repeatable); implies --no-tcp for every other port
 *   --bind-port <n>     allow TCP bind to port n (repeatable); implies --no-tcp for every other port
 *   --no-tcp            govern TCP connect and bind: only listed ports (none if none listed). Needs Landlock ABI 4;
 *                       an older kernel fails closed
 *   --scope             scope abstract Unix sockets and signals to the sandbox (ABI 6); an older kernel runs with a
 *                       stderr notice that they stay open
 *   --seccomp           install the allow-list seccomp filter of seccomp_policy.h (UDP, other socket families and
 *                       protocols, io_uring and foreign-architecture syscalls refused)
 *   --allow-udp         with --seccomp, allow UDP sockets (a fetch needs DNS)
 *   --reap              stay as the command's parent (a child subreaper), and when the command exits, kill every
 *                       process it left behind before exiting with its status. Landlock has no pid namespace; this
 *                       is how a build's copy-back knows no build process is still writing. It holds only while the
 *                       sandbox cannot signal the launcher: pass --scope (ABI 6), or the run proceeds with a notice
 *
 * `--ro` grants read+execute beneath the path; `--rw` grants full filesystem
 * access beneath the path. Everything else is denied (Landlock is an
 * allow-list). `--probe` builds a maximal ruleset and reports whether the
 * running kernel actually enforces it — the executor's functional probe.
 *
 * Fail-closed: if the ruleset cannot be created or is NOT enforced by the
 * kernel, the launcher exits non-zero WITHOUT exec'ing the command. A partial
 * (best-effort) enforcement on an older ABI is accepted and reported on
 * stderr; the consumer's mode vocabulary keeps its file-effect promises
 * honest per ABI level (surfaced as `full` vs `partial` by the entry
 * package's probe).
 *
 * Plain C11 over the raw Landlock UAPI — no libraries beyond libc (musl,
 * linked statically), so the whole audit surface is this file plus the
 * kernel's stable syscall contract. Built natively per architecture by
 * `scripts/build.ts` into the per-platform npm packages
 * (`@deepseek-ai/node-addon-system-linux-{x64,arm64}`); the argv grammar,
 * exit codes, and report lines are pinned in `docs/cli-contract.md`.
 */

#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <dirent.h>
#include <signal.h>
#include <sys/prctl.h>
#include <sys/wait.h>
#include <time.h>
#include "seccomp_policy.h"
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

/*
 * The Landlock UAPI, defined locally instead of via <linux/landlock.h>: the
 * kernel's user-space ABI is stable by contract, self-defining it keeps the
 * build independent of the toolchain's header vintage, and the definitions
 * double as the audit record of exactly which kernel API this launcher
 * touches. Layouts and values are verbatim from the kernel header (the
 * path-beneath struct is packed there, so it must be packed here).
 */
struct landlock_ruleset_attr {
  uint64_t handled_access_fs;
  uint64_t handled_access_net; /* ABI 4 */
  uint64_t scoped;             /* ABI 6 */
};

struct landlock_net_port_attr {
  uint64_t allowed_access;
  uint64_t port;
};

#define LANDLOCK_RULE_NET_PORT 2
#define LL_NET_BIND_TCP    (UINT64_C(1) << 0) /* ABI 4 */
#define LL_NET_CONNECT_TCP (UINT64_C(1) << 1)
#define LL_SCOPE_ABSTRACT_UNIX_SOCKET (UINT64_C(1) << 0) /* ABI 6 */
#define LL_SCOPE_SIGNAL               (UINT64_C(1) << 1)

#ifndef PR_SET_SECCOMP
#define PR_SET_SECCOMP 22
#endif
#define SECCOMP_MODE_FILTER_VALUE 2

struct landlock_path_beneath_attr {
  uint64_t allowed_access;
  int32_t parent_fd;
} __attribute__((packed));

#define LANDLOCK_CREATE_RULESET_VERSION (1U << 0)
#define LANDLOCK_RULE_PATH_BENEATH 1

/* Filesystem access bits, grouped by the Landlock ABI that introduced them. */
#define LL_FS_EXECUTE     (UINT64_C(1) << 0)  /* ABI 1 */
#define LL_FS_WRITE_FILE  (UINT64_C(1) << 1)
#define LL_FS_READ_FILE   (UINT64_C(1) << 2)
#define LL_FS_READ_DIR    (UINT64_C(1) << 3)
#define LL_FS_REMOVE_DIR  (UINT64_C(1) << 4)
#define LL_FS_REMOVE_FILE (UINT64_C(1) << 5)
#define LL_FS_MAKE_CHAR   (UINT64_C(1) << 6)
#define LL_FS_MAKE_DIR    (UINT64_C(1) << 7)
#define LL_FS_MAKE_REG    (UINT64_C(1) << 8)
#define LL_FS_MAKE_SOCK   (UINT64_C(1) << 9)
#define LL_FS_MAKE_FIFO   (UINT64_C(1) << 10)
#define LL_FS_MAKE_BLOCK  (UINT64_C(1) << 11)
#define LL_FS_MAKE_SYM    (UINT64_C(1) << 12)
#define LL_FS_REFER       (UINT64_C(1) << 13) /* ABI 2 */
#define LL_FS_TRUNCATE    (UINT64_C(1) << 14) /* ABI 3 (ABI 4 added TCP bits only) */
#define LL_FS_IOCTL_DEV   (UINT64_C(1) << 15) /* ABI 5 */

#define LL_ABI1_MASK (LL_FS_REFER - 1) /* bits 0..12: every ABI-1 access, nothing newer */

/*
 * Newest ABI this build knows; the negotiation below scales the actual
 * ruleset down to what the running kernel supports.
 */
#define MAX_ABI 5L

/*
 * Landlock has no libc wrappers; these are the raw syscalls. The numbers are
 * identical on every architecture (the post-2011 unified table) — the
 * fallbacks only matter to a libc older than the feature.
 */
#ifndef __NR_landlock_create_ruleset
#define __NR_landlock_create_ruleset 444
#define __NR_landlock_add_rule 445
#define __NR_landlock_restrict_self 446
#endif
#ifndef __NR_openat2
#define __NR_openat2 437
#endif

/*
 * openat2(2)'s `struct open_how` and the one resolve flag the launcher uses
 * (Linux 5.6, older than every Landlock kernel), from the kernel's UAPI header
 * when the toolchain has it and otherwise defined verbatim here.
 * RESOLVE_NO_SYMLINKS refuses a symbolic link in any component, so a grant
 * root that was swapped for a link after the caller checked it fails the open
 * instead of granting the link's target.
 */
#if defined(__has_include)
#if __has_include(<linux/openat2.h>)
#include <linux/openat2.h>
#define HAVE_LINUX_OPENAT2_H 1
#endif
#endif
#ifndef HAVE_LINUX_OPENAT2_H
struct open_how {
  uint64_t flags;
  uint64_t mode;
  uint64_t resolve;
};
#endif
#ifndef RESOLVE_NO_SYMLINKS
#define RESOLVE_NO_SYMLINKS 0x04
#endif

/*
 * Every fatal launcher error prints `landlock-run: <message>` to stderr
 * and exits 125 — a code the wrapped command itself is unlikely to use, so
 * the executor can tell launcher failures from command failures.
 */
#define EXIT_LAUNCHER_FAILURE 125

static const char NOT_ENFORCED_MESSAGE[] =
  "landlock is not enforced by this kernel (ABI unsupported or disabled)";

/* Print one fatal `landlock-run: ...` line; returns the fatal exit code. */
static int fail(const char *prefix, const char *detail) {
  if (detail == NULL) {
    fprintf(stderr, "landlock-run: %s\n", prefix);
  } else {
    fprintf(stderr, "landlock-run: %s: %s\n", prefix, detail);
  }
  return EXIT_LAUNCHER_FAILURE;
}

static int fail_usage(const char *message, const char *detail) {
  fprintf(stderr, "landlock-run: usage error: %s%s\n", message, detail == NULL ? "" : detail);
  return EXIT_LAUNCHER_FAILURE;
}

/* Parsed CLI: either a probe, or grants plus the command argv after `--`. */
struct cli {
  int probe;
  const char **ro;
  size_t ro_count;
  const char **rw;
  size_t rw_count;
  char **command; /* NULL-terminated tail of main's argv */
  uint16_t *connect_ports;
  size_t connect_count;
  uint16_t *bind_ports;
  size_t bind_count;
  int no_tcp;
  int scope;
  int seccomp;
  int allow_udp;
  int reap;
};

/* A TCP port: decimal, 1 to 65535, nothing else. */
static int parse_port(const char *text, uint16_t *port) {
  if (text == NULL || *text == '\0' || strlen(text) > 5) return -1;
  unsigned long value = 0;
  for (const char *c = text; *c != '\0'; c++) {
    if (*c < '0' || *c > '9') return -1;
    value = value * 10 + (unsigned long)(*c - '0');
  }
  if (value < 1 || value > 65535) return -1;
  *port = (uint16_t)value;
  return 0;
}

/*
 * Hand-rolled argv parsing — four flags do not justify a parsing library.
 * Returns 0 on success, else the process exit code (message already printed).
 */
static int parse(int argc, char **argv, struct cli *cli) {
  /* argc bounds each grant list; the launcher execs or exits, so no free. */
  cli->ro = calloc(argc > 0 ? (size_t)argc : 1, sizeof *cli->ro);
  cli->rw = calloc(argc > 0 ? (size_t)argc : 1, sizeof *cli->rw);
  cli->connect_ports = calloc(argc > 0 ? (size_t)argc : 1, sizeof *cli->connect_ports);
  cli->bind_ports = calloc(argc > 0 ? (size_t)argc : 1, sizeof *cli->bind_ports);
  if (cli->ro == NULL || cli->rw == NULL || cli->connect_ports == NULL || cli->bind_ports == NULL) return fail("out of memory", NULL);

  int index = 1;
  while (index < argc) {
    const char *arg = argv[index];
    if (strcmp(arg, "--probe") == 0) {
      if (argc != 2) {
        return fail_usage("--probe takes no other arguments", NULL);
      }
      cli->probe = 1;
      index += 1;
    } else if (strcmp(arg, "--ro") == 0 || strcmp(arg, "--rw") == 0) {
      if (index + 1 >= argc) {
        return fail_usage(arg, " requires a path");
      }
      if (strcmp(arg, "--ro") == 0) {
        cli->ro[cli->ro_count++] = argv[index + 1];
      } else {
        cli->rw[cli->rw_count++] = argv[index + 1];
      }
      index += 2;
    } else if (strcmp(arg, "--connect-port") == 0 || strcmp(arg, "--bind-port") == 0) {
      uint16_t port = 0;
      if (index + 1 >= argc || parse_port(argv[index + 1], &port) != 0) {
        return fail_usage(arg, " requires a port from 1 to 65535");
      }
      if (strcmp(arg, "--connect-port") == 0) {
        cli->connect_ports[cli->connect_count++] = port;
      } else {
        cli->bind_ports[cli->bind_count++] = port;
      }
      cli->no_tcp = 1;
      index += 2;
    } else if (strcmp(arg, "--no-tcp") == 0) {
      cli->no_tcp = 1;
      index += 1;
    } else if (strcmp(arg, "--scope") == 0) {
      cli->scope = 1;
      index += 1;
    } else if (strcmp(arg, "--seccomp") == 0) {
      cli->seccomp = 1;
      index += 1;
    } else if (strcmp(arg, "--reap") == 0) {
      cli->reap = 1;
      index += 1;
    } else if (strcmp(arg, "--allow-udp") == 0) {
      cli->allow_udp = 1;
      index += 1;
    } else if (strcmp(arg, "--") == 0) {
      cli->command = &argv[index + 1];
      break;
    } else {
      return fail_usage("unknown argument: ", arg);
    }
  }
  if (!cli->probe && (cli->command == NULL || cli->command[0] == NULL)) {
    return fail_usage("missing `-- <argv>...` command", NULL);
  }
  if (cli->allow_udp && !cli->seccomp) {
    return fail_usage("--allow-udp needs --seccomp", NULL);
  }
  return 0;
}

/* The filesystem accesses the running kernel's ABI can govern. */
static uint64_t fs_mask_for_abi(long abi) {
  uint64_t mask = LL_ABI1_MASK;
  if (abi >= 2) mask |= LL_FS_REFER;
  if (abi >= 3) mask |= LL_FS_TRUNCATE;
  if (abi >= 5) mask |= LL_FS_IOCTL_DEV;
  return mask;
}

/* Add one path-beneath rule; 0 on success, else the exit code. */
static int add_rule(int ruleset_fd, const char *path, uint64_t access) {
  struct open_how how = { .flags = O_PATH | O_CLOEXEC, .mode = 0, .resolve = RESOLVE_NO_SYMLINKS };
  int path_fd = (int)syscall(__NR_openat2, AT_FDCWD, path, &how, sizeof how);
  if (path_fd < 0) {
    /* Fail closed on an unopenable grant root, including one that names a
     * symbolic link in any component: silently narrowing the granted set
     * would be safe, but running with a profile the caller did not get is
     * not worth the ambiguity. */
    fprintf(stderr, "landlock-run: cannot open rule path: %s: %s\n", path, strerror(errno));
    return EXIT_LAUNCHER_FAILURE;
  }
  /* The kernel rejects directory-only accesses on a non-directory rule
   * (EINVAL), so a file grant keeps only the file-compatible bits — how the
   * `--rw /dev/null` grant works. */
  struct stat st;
  if (fstat(path_fd, &st) == 0 && !S_ISDIR(st.st_mode)) {
    access &= LL_FS_EXECUTE | LL_FS_WRITE_FILE | LL_FS_READ_FILE | LL_FS_TRUNCATE | LL_FS_IOCTL_DEV;
  }
  struct landlock_path_beneath_attr attr = { .allowed_access = access, .parent_fd = path_fd };
  if (syscall(__NR_landlock_add_rule, ruleset_fd, LANDLOCK_RULE_PATH_BENEATH, &attr, 0) != 0) {
    int saved = errno;
    close(path_fd);
    return fail("landlock ruleset error", strerror(saved));
  }
  close(path_fd);
  return 0;
}

/* Install the allow-list seccomp filter for this build's architecture; no_new_privs is already set. */
static int install_seccomp(int allow_udp) {
#ifdef SP_ARCH_NATIVE
  struct sock_filter program[SP_MAX];
  size_t length = sp_build(SP_ARCH_NATIVE, allow_udp, program);
  if (length == 0) return fail("seccomp policy error", "the program did not assemble");
  struct sock_fprog fprog = { .len = (unsigned short)length, .filter = program };
  if (prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER_VALUE, &fprog, 0, 0) != 0) {
    return fail("seccomp filter error", strerror(errno));
  }
  return 0;
#else
  (void)allow_udp;
  return fail("seccomp policy error", "no policy for this architecture");
#endif
}

/*
 * Install the ruleset on the current thread, negotiating the kernel's ABI
 * down from MAX_ABI. `--ro` paths get the read side of the vocabulary (read
 * file/dir + execute — the wrapped `bash` and everything it spawns must
 * remain executable); `--rw` paths get every filesystem access the
 * negotiated ABI can grant. Sets `no_new_privs` first (mandatory for an
 * unprivileged restrict, and it neutralizes setuid/setgid escalation inside
 * the sandbox). On success `*partial` reports whether the kernel governs
 * only a subset of MAX_ABI's accesses. Returns 0, else the exit code.
 */
static int restrict_self(const struct cli *cli, int *partial) {
  long abi = syscall(__NR_landlock_create_ruleset, NULL, 0, LANDLOCK_CREATE_RULESET_VERSION);
  if (abi < 0) {
    /* ENOSYS: kernel built without Landlock; EOPNOTSUPP: built but disabled.
     * Either way: not enforceable — fail CLOSED, never exec unconfined. */
    return fail(NOT_ENFORCED_MESSAGE, NULL);
  }
  *partial = abi < MAX_ABI;
  uint64_t handled = fs_mask_for_abi(abi < MAX_ABI ? abi : MAX_ABI);

  /* The attribute grows with the ABI; pass only the part a request needs, so a plain filesystem run still works on
   * every Landlock kernel. */
  struct landlock_ruleset_attr attr = { .handled_access_fs = handled };
  size_t attr_size = sizeof attr.handled_access_fs;
  if (cli->no_tcp) {
    if (abi < 4) {
      char detail[64];
      snprintf(detail, sizeof detail, "the kernel has Landlock ABI %ld", abi);
      return fail("TCP port rules need Landlock ABI 4", detail);
    }
    attr.handled_access_net = LL_NET_BIND_TCP | LL_NET_CONNECT_TCP;
    attr_size = offsetof(struct landlock_ruleset_attr, scoped);
  }
  if (cli->scope) {
    if (abi >= 6) {
      attr.scoped = LL_SCOPE_ABSTRACT_UNIX_SOCKET | LL_SCOPE_SIGNAL;
      attr_size = sizeof attr;
    } else {
      fprintf(stderr, "landlock-run: partial enforcement: abstract Unix sockets and signals are not scoped (Landlock ABI %ld, scoping needs 6)\n", abi);
    }
  }
  int ruleset_fd = (int)syscall(__NR_landlock_create_ruleset, &attr, attr_size, 0);
  if (ruleset_fd < 0) return fail("landlock ruleset error", strerror(errno));

  for (size_t i = 0; i < cli->connect_count + cli->bind_count; i++) {
    int connect = i < cli->connect_count;
    struct landlock_net_port_attr port = {
      .allowed_access = connect ? LL_NET_CONNECT_TCP : LL_NET_BIND_TCP,
      .port = connect ? cli->connect_ports[i] : cli->bind_ports[i - cli->connect_count],
    };
    if (syscall(__NR_landlock_add_rule, ruleset_fd, LANDLOCK_RULE_NET_PORT, &port, 0) != 0) {
      return fail("landlock ruleset error", strerror(errno));
    }
  }

  const uint64_t read_side = LL_FS_EXECUTE | LL_FS_READ_FILE | LL_FS_READ_DIR;
  for (size_t i = 0; i < cli->ro_count; i++) {
    int code = add_rule(ruleset_fd, cli->ro[i], read_side & handled);
    if (code != 0) return code;
  }
  for (size_t i = 0; i < cli->rw_count; i++) {
    int code = add_rule(ruleset_fd, cli->rw[i], handled);
    if (code != 0) return code;
  }

  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) {
    return fail("landlock ruleset error", strerror(errno));
  }
  if (syscall(__NR_landlock_restrict_self, ruleset_fd, 0) != 0) {
    return fail("landlock ruleset error", strerror(errno));
  }
  close(ruleset_fd);
  if (cli->seccomp) return install_seccomp(cli->allow_udp);
  return 0;
}

/* The command's pid while --reap waits on it, for forwarding signals. */
static volatile pid_t reap_child = 0;

static void forward_signal(int sig) {
  if (reap_child > 0) kill(reap_child, sig);
}

/* SIGKILL every process whose parent is this one; returns how many were signalled. */
static int kill_children(pid_t self) {
  DIR *proc = opendir("/proc");
  if (proc == NULL) return 0;
  int killed = 0;
  struct dirent *entry;
  while ((entry = readdir(proc)) != NULL) {
    char *end = NULL;
    long pid = strtol(entry->d_name, &end, 10);
    if (end == entry->d_name || *end != '\0' || pid <= 0) continue;
    char path[64];
    snprintf(path, sizeof path, "/proc/%ld/stat", pid);
    FILE *stat = fopen(path, "r");
    if (stat == NULL) continue;
    char line[1024];
    size_t length = fread(line, 1, sizeof line - 1, stat);
    fclose(stat);
    line[length] = '\0';
    /* The command name sits in parentheses and may hold any byte, so read after the last ')'. */
    char *close_paren = strrchr(line, ')');
    char state = 0;
    long parent = 0;
    if (close_paren == NULL || sscanf(close_paren + 1, " %c %ld", &state, &parent) != 2) continue;
    if (parent == (long)self && kill((pid_t)pid, SIGKILL) == 0) killed++;
  }
  closedir(proc);
  return killed;
}

/*
 * --reap: fork; the child restricts itself and execs the command; this process stays unconfined as a child
 * subreaper, so every orphan the command leaves comes back to it. When the command exits, kill and collect every
 * remaining descendant, then exit with the command's status (128 + the signal when a signal ended it).
 */
static int run_reaping(const struct cli *cli) {
  if (prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) != 0) return fail("reap error", strerror(errno));
  pid_t self = getpid();
  pid_t child = fork();
  if (child < 0) return fail("reap error", strerror(errno));
  if (child == 0) {
    if (prctl(PR_SET_PDEATHSIG, SIGKILL, 0, 0, 0) != 0 || getppid() != self) _exit(EXIT_LAUNCHER_FAILURE);
    int partial = 0;
    int code = restrict_self(cli, &partial);
    if (code != 0) _exit(code);
    if (partial) fprintf(stderr, "landlock-run: partial enforcement (older Landlock ABI)\n");
    execvp(cli->command[0], cli->command);
    _exit(fail("exec failed", strerror(errno)));
  }
  reap_child = child;
  struct sigaction action = { .sa_handler = forward_signal };
  sigemptyset(&action.sa_mask);
  for (int sig = 1; sig < 32; sig++) {
    if (sig == SIGKILL || sig == SIGSTOP || sig == SIGCHLD) continue;
    sigaction(sig, &action, NULL);
  }
  int status = 0;
  while (waitpid(child, &status, 0) < 0) {
    if (errno != EINTR) return fail("reap error", strerror(errno));
  }
  reap_child = 0;
  int reaped = 0;
  const struct timespec pause = { 0, 10 * 1000 * 1000 };
  for (;;) {
    reaped += kill_children(self);
    pid_t done;
    int other;
    while ((done = waitpid(-1, &other, WNOHANG)) > 0) {}
    if (done < 0 && errno == ECHILD) break;
    nanosleep(&pause, NULL);
  }
  if (reaped > 0) fprintf(stderr, "landlock-run: reaped %d process%s the command left running\n", reaped, reaped == 1 ? "" : "es");
  if (WIFEXITED(status)) return WEXITSTATUS(status);
  if (WIFSIGNALED(status)) return 128 + WTERMSIG(status);
  return EXIT_LAUNCHER_FAILURE;
}

int main(int argc, char **argv) {
  struct cli cli = { 0 };
  int code = parse(argc, argv, &cli);
  if (code != 0) return code;

  if (cli.probe) {
    /* The functional probe: build and enforce a maximal ruleset in THIS
     * short-lived process (the probe run exits right after). `--version`
     * style checks would miss a kernel that has the syscalls but refuses
     * enforcement; actually restricting is the only honest signal. The one
     * report line is part of the launcher CLI contract — the executor reads
     * enforcement completeness from it. */
    static const char *probe_root = "/";
    struct cli probe = { .ro = &probe_root, .ro_count = 1 };
    int partial = 0;
    code = restrict_self(&probe, &partial);
    if (code != 0) return code;
    printf("landlock: %s\n", partial ? "partially enforced (older ABI)" : "fully enforced");
    return 0;
  }

  if (cli.reap) {
    if (!cli.scope) fprintf(stderr, "landlock-run: --reap without --scope: the command can signal the launcher and escape the reap\n");
    return run_reaping(&cli);
  }

  int partial = 0;
  code = restrict_self(&cli, &partial);
  if (code != 0) return code;
  if (partial) {
    /* Older ABI: some handled accesses are not governed (e.g. truncate
     * before ABI 3). Still confined for everything the kernel supports —
     * report, do not refuse. */
    fprintf(stderr, "landlock-run: partial enforcement (older Landlock ABI)\n");
  }

  execvp(cli.command[0], cli.command);
  /* exec only returns on failure. */
  return fail("exec failed", strerror(errno));
}
