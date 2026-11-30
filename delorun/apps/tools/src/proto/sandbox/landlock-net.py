#!/usr/bin/env python3
"""Stage 1 `sandbox` prototype (proto/sandbox, never main): a Landlock and seccomp launcher with the network rules the
repository's `landlock-run` lacks. It uses only unprivileged kernel features: `no_new_privs`, Landlock (ABI 4 for TCP
port rules, ABI 6 for abstract Unix socket and signal scoping) and an allow-list seccomp filter (see `seccomp`).

    landlock-net.py [--ro PATH]... [--rw PATH]... [--connect-port N]... [--bind-port N]... [--allow-udp] -- ARGV...

Everything not granted is denied: files outside the --ro and --rw paths (every filesystem right the kernel knows,
including ones newer than this launcher), TCP connects and binds to ports not listed (any address: Landlock's rule is
per port, not per host), connects to abstract Unix sockets and signals outside the sandbox (ABI 6 and later), and every
socket family, type and protocol the filter does not allow. Not denied, because Landlock has no such right: a connect to
an existing pathname Unix socket, `stat` outside the grant, and reading other processes' command lines in /proc.
x86-64 and python3 only: a prototype, not the product launcher.
"""
import ctypes
import os
import struct
import sys

SYS_CREATE, SYS_ADD, SYS_RESTRICT = 444, 445, 446
PR_SET_NO_NEW_PRIVS, PR_SET_SECCOMP, SECCOMP_MODE_FILTER = 38, 22, 2
RULE_PATH_BENEATH, RULE_NET_PORT = 1, 2

EXECUTE, WRITE_FILE, READ_FILE, READ_DIR = 1 << 0, 1 << 1, 1 << 2, 1 << 3
TRUNCATE, IOCTL_DEV = 1 << 14, 1 << 15
# Filesystem rights by ABI: 13 in ABI 1, REFER from 2, TRUNCATE from 3, IOCTL_DEV from 5.
FS_BY_ABI = {1: (1 << 13) - 1, 2: (1 << 14) - 1, 3: (1 << 15) - 1, 4: (1 << 15) - 1}
FS_ALL = (1 << 16) - 1
FILE_RIGHTS = EXECUTE | WRITE_FILE | READ_FILE | TRUNCATE | IOCTL_DEV
READ_RIGHTS = EXECUTE | READ_FILE | READ_DIR
BIND_TCP, CONNECT_TCP = 1 << 0, 1 << 1
SCOPE_ABSTRACT_UNIX, SCOPE_SIGNAL = 1 << 0, 1 << 1

libc = ctypes.CDLL(None, use_errno=True)
libc.syscall.restype = ctypes.c_long


def fail(message):
    sys.stderr.write(f"landlock-net: {message}\n")
    sys.exit(125)


def check(result, what):
    if result < 0:
        fail(f"{what}: {os.strerror(ctypes.get_errno())}")
    return result


def parse(argv):
    lists = {"--ro": [], "--rw": [], "--connect-port": [], "--bind-port": []}
    allow_udp = False
    i = 0
    while i < len(argv) and argv[i] != "--":
        if argv[i] == "--allow-udp":
            allow_udp = True
            i += 1
            continue
        if argv[i] not in lists:
            fail(f"unknown flag {argv[i]}")
        if i + 1 >= len(argv):
            fail(f"{argv[i]} needs a value")
        lists[argv[i]].append(argv[i + 1])
        i += 2
    ro, rw, connect, bind = lists["--ro"], lists["--rw"], lists["--connect-port"], lists["--bind-port"]
    if i >= len(argv) - 1:
        fail("no command after --")
    return ro, rw, [int(p) for p in connect], [int(p) for p in bind], allow_udp, argv[i + 1:]


def landlock(ro, rw, connect, bind):
    abi = check(libc.syscall(SYS_CREATE, None, 0, 1), "Landlock ABI")
    if abi < 4:
        fail(f"needs Landlock ABI 4 or later for TCP port rules, the kernel has {abi}")
    fs_all = FS_BY_ABI.get(abi, FS_ALL)
    # Handle every filesystem right the kernel knows, also ones newer than this table: an unhandled right is allowed.
    for bit in range(16, 32):
        probe = struct.pack("Q", fs_all | (1 << bit))
        fd = libc.syscall(SYS_CREATE, ctypes.c_char_p(probe), len(probe), 0)
        if fd >= 0:
            os.close(fd)
            fs_all |= 1 << bit
    if abi >= 6:
        attr = struct.pack("QQQ", fs_all, BIND_TCP | CONNECT_TCP, SCOPE_ABSTRACT_UNIX | SCOPE_SIGNAL)
    else:
        # Before ABI 6 there is no scoping: abstract Unix sockets and signals outside the sandbox stay reachable.
        sys.stderr.write(f"landlock-net: ABI {abi}: abstract Unix sockets and signals are not scoped\n")
        attr = struct.pack("QQ", fs_all, BIND_TCP | CONNECT_TCP)
    ruleset = check(libc.syscall(SYS_CREATE, ctypes.c_char_p(attr), len(attr), 0), "create ruleset")
    for paths, rights in ((ro, READ_RIGHTS), (rw, fs_all)):
        for path in paths:
            fd = os.open(path, os.O_PATH | os.O_CLOEXEC)
            allowed = rights if os.path.isdir(path) else rights & FILE_RIGHTS & fs_all
            rule = struct.pack("=Qi", allowed, fd)
            check(libc.syscall(SYS_ADD, ruleset, RULE_PATH_BENEATH, ctypes.c_char_p(rule), 0), f"rule for {path}")
            os.close(fd)
    for ports, right in ((connect, CONNECT_TCP), (bind, BIND_TCP)):
        for port in ports:
            rule = struct.pack("QQ", right, port)
            check(libc.syscall(SYS_ADD, ruleset, RULE_NET_PORT, ctypes.c_char_p(rule), 0), f"rule for port {port}")
    check(libc.prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0), "no_new_privs")
    check(libc.syscall(SYS_RESTRICT, ruleset, 0), "restrict")


def seccomp(allow_udp):
    """An allow-list filter, refusing with EACCES:
    - every syscall made through another architecture's or the x32 ABI's numbers (an i386 `int 0x80` would skip it);
    - io_uring_setup, io_uring_enter and io_uring_register (io_uring creates sockets the filter never sees);
    - socket() for any family but AF_UNIX, AF_NETLINK, AF_INET and AF_INET6;
    - for AF_INET and AF_INET6, any type but SOCK_STREAM with protocol 0 or TCP (so SCTP, MPTCP and raw are refused),
      and SOCK_DGRAM unless --allow-udp (a fetch needs UDP for DNS; Landlock has no UDP rule).
    x86-64 only: on another architecture every syscall is refused. The product launcher needs a table per architecture."""
    LD_W_ABS, JEQ_K, JGE_K, RET_K, ALU_AND = 0x20, 0x15, 0x35, 0x06, 0x54
    ALLOW, DENY = 0x7FFF0000, 0x00050000 | 13
    AUDIT_ARCH_X86_64, X32_BIT = 0xC000003E, 0x40000000
    NR_SOCKET, NR_IO_URING = 41, (425, 426, 427)
    AF_UNIX, AF_INET, AF_INET6, AF_NETLINK = 1, 2, 10, 16
    SOCK_STREAM, SOCK_DGRAM, IPPROTO_TCP = 1, 2, 6
    udp = "allow" if allow_udp else "deny"
    # Each entry: (opcode, k, jump-if-true label or None, jump-if-false label or None); a str is a label.
    prog = [
        (LD_W_ABS, 4, None, None), (JEQ_K, AUDIT_ARCH_X86_64, "nr", "deny"),
        "nr", (LD_W_ABS, 0, None, None), (JGE_K, X32_BIT, "deny", None),
        *[(JEQ_K, nr, "deny", None) for nr in NR_IO_URING],
        (JEQ_K, NR_SOCKET, "socket", "allow"),
        "socket", (LD_W_ABS, 16, None, None),
        (JEQ_K, AF_UNIX, "allow", None), (JEQ_K, AF_NETLINK, "allow", None),
        (JEQ_K, AF_INET, "inet", None), (JEQ_K, AF_INET6, "inet", "deny"),
        "inet", (LD_W_ABS, 24, None, None), (ALU_AND, 0xF, None, None),
        (JEQ_K, SOCK_STREAM, "stream", None), (JEQ_K, SOCK_DGRAM, udp, "deny"),
        "stream", (LD_W_ABS, 32, None, None), (JEQ_K, 0, "allow", None), (JEQ_K, IPPROTO_TCP, "allow", "deny"),
        "deny", (RET_K, DENY, None, None),
        "allow", (RET_K, ALLOW, None, None),
    ]
    labels, index = {}, 0
    for entry in prog:
        if isinstance(entry, str):
            labels[entry] = index
        else:
            index += 1
    ins, index = [], 0
    for entry in prog:
        if isinstance(entry, str):
            continue
        op, k, jt, jf = entry
        offset = lambda label: 0 if label is None else labels[label] - index - 1
        ins.append((op, offset(jt), offset(jf), k))
        index += 1
    code = b"".join(struct.pack("HBBI", op, jt, jf, k) for op, jt, jf, k in ins)
    buf = ctypes.create_string_buffer(code)
    prog_struct = struct.pack("HxxxxxxQ", len(ins), ctypes.addressof(buf))
    check(libc.prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, ctypes.c_char_p(prog_struct), 0, 0), "seccomp")


def main():
    ro, rw, connect, bind, allow_udp, command = parse(sys.argv[1:])
    landlock(ro, rw, connect, bind)
    seccomp(allow_udp)
    try:
        os.execvp(command[0], command)
    except OSError as error:
        fail(f"exec {command[0]}: {error.strerror}")


if __name__ == "__main__":
    main()
