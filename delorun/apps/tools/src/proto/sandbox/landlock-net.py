#!/usr/bin/env python3
"""Stage 1 `sandbox` prototype (proto/sandbox, never main): a Landlock and seccomp launcher with the network rules the
repository's `landlock-run` lacks. It uses only unprivileged kernel features: `no_new_privs`, Landlock (ABI 4 for TCP
port rules, ABI 6 for abstract Unix socket scoping) and a seccomp filter that refuses UDP and raw sockets, which Landlock
does not cover.

    landlock-net.py [--ro PATH]... [--rw PATH]... [--connect-port N]... [--bind-port N]... -- ARGV...

Everything not granted is denied: files outside the --ro and --rw paths, TCP connects to ports not listed (any address:
Landlock's rule is per port, not per host), TCP binds to ports not listed, connects to abstract Unix sockets outside the
sandbox, signals to processes outside it, and new UDP or raw sockets. A connect to an existing pathname Unix socket is
not a Landlock right, so it is not denied: that is a limit of the mechanism, recorded by the probes.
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
FS_ALL = (1 << 16) - 1  # every filesystem right up to ABI 5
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
    i = 0
    while i < len(argv) and argv[i] != "--":
        if argv[i] not in lists:
            fail(f"unknown flag {argv[i]}")
        if i + 1 >= len(argv):
            fail(f"{argv[i]} needs a value")
        lists[argv[i]].append(argv[i + 1])
        i += 2
    ro, rw, connect, bind = lists["--ro"], lists["--rw"], lists["--connect-port"], lists["--bind-port"]
    if i >= len(argv) - 1:
        fail("no command after --")
    return ro, rw, [int(p) for p in connect], [int(p) for p in bind], argv[i + 1:]


def landlock(ro, rw, connect, bind):
    abi = check(libc.syscall(SYS_CREATE, None, 0, 1), "Landlock ABI")
    if abi < 6:
        fail(f"needs Landlock ABI 6 or later, the kernel has {abi}")
    attr = struct.pack("QQQ", FS_ALL, BIND_TCP | CONNECT_TCP, SCOPE_ABSTRACT_UNIX | SCOPE_SIGNAL)
    ruleset = check(libc.syscall(SYS_CREATE, ctypes.c_char_p(attr), len(attr), 0), "create ruleset")
    for paths, rights in ((ro, READ_RIGHTS), (rw, FS_ALL)):
        for path in paths:
            fd = os.open(path, os.O_PATH | os.O_CLOEXEC)
            allowed = rights if os.path.isdir(path) else rights & FILE_RIGHTS
            rule = struct.pack("=Qi", allowed, fd)
            check(libc.syscall(SYS_ADD, ruleset, RULE_PATH_BENEATH, ctypes.c_char_p(rule), 0), f"rule for {path}")
            os.close(fd)
    for ports, right in ((connect, CONNECT_TCP), (bind, BIND_TCP)):
        for port in ports:
            rule = struct.pack("QQ", right, port)
            check(libc.syscall(SYS_ADD, ruleset, RULE_NET_PORT, ctypes.c_char_p(rule), 0), f"rule for port {port}")
    check(libc.prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0), "no_new_privs")
    check(libc.syscall(SYS_RESTRICT, ruleset, 0), "restrict")


def seccomp():
    """Refuse socket() for AF_INET or AF_INET6 with SOCK_DGRAM or SOCK_RAW, with EACCES; allow everything else."""
    # Classic BPF opcodes: load a word at an absolute offset, jump if equal, return, and an ALU AND with a constant.
    LD_W_ABS, JEQ_K, RET_K, ALU_AND = 0x20, 0x15, 0x06, 0x54
    ALLOW, DENY = 0x7FFF0000, 0x00050000 | 13
    AUDIT_ARCH_X86_64, NR_SOCKET = 0xC000003E, 41
    ins = [
        (LD_W_ABS, 0, 0, 4), (JEQ_K, 1, 0, AUDIT_ARCH_X86_64), (RET_K, 0, 0, ALLOW),
        (LD_W_ABS, 0, 0, 0), (JEQ_K, 0, 8, NR_SOCKET),
        (LD_W_ABS, 0, 0, 16), (JEQ_K, 1, 0, 2), (JEQ_K, 0, 5, 10),
        (LD_W_ABS, 0, 0, 24), (ALU_AND, 0, 0, 0xF), (JEQ_K, 1, 0, 2), (JEQ_K, 0, 1, 3),
        (RET_K, 0, 0, DENY), (RET_K, 0, 0, ALLOW),
    ]
    code = b"".join(struct.pack("HBBI", *i) for i in ins)
    buf = ctypes.create_string_buffer(code)
    prog = struct.pack("HxxxxxxQ", len(ins), ctypes.addressof(buf))
    check(libc.prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, ctypes.c_char_p(prog), 0, 0), "seccomp")


def main():
    ro, rw, connect, bind, command = parse(sys.argv[1:])
    landlock(ro, rw, connect, bind)
    seccomp()
    try:
        os.execvp(command[0], command)
    except OSError as error:
        fail(f"exec {command[0]}: {error.strerror}")


if __name__ == "__main__":
    main()
