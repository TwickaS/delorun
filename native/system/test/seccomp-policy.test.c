/*
 * The seccomp policy's decision table, checked on any host for every architecture (stage 2 `sandbox` groundwork,
 * proto/sandbox-copyback). It builds landlock-run's program for x86_64 and aarch64, with and without UDP, and runs each
 * through a classic-BPF interpreter over synthetic seccomp_data. A kernel run proves the installed filter on the host's
 * own architecture (launcher-network.test.js); this proves the program for an architecture the host cannot run.
 *
 *   cc -std=c11 -Wall -Wextra -Werror -o seccomp-policy.test test/seccomp-policy.test.c && ./seccomp-policy.test
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "../packages/entry/src/seccomp_policy.h"

#define AUDIT_ARCH_I386 0x40000003U
#define AUDIT_ARCH_ARM 0x40000028U

struct data {
  uint32_t nr;
  uint32_t arch;
  uint64_t ip;
  uint64_t args[6];
};

/* The opcodes sp_build emits, and nothing else: an unknown one fails the test. */
static uint32_t interpret(const struct sock_filter *program, size_t length, const struct data *d) {
  uint32_t a = 0;
  unsigned char bytes[sizeof *d];
  memcpy(bytes, d, sizeof bytes);
  for (size_t pc = 0; pc < length; pc++) {
    const struct sock_filter *op = &program[pc];
    switch (op->code) {
      case BPF_LD | BPF_W | BPF_ABS:
        if (op->k + 4 > sizeof bytes) { fprintf(stderr, "load out of range at %zu\n", pc); exit(2); }
        memcpy(&a, bytes + op->k, 4);
        break;
      case BPF_ALU | BPF_AND | BPF_K: a &= op->k; break;
      case BPF_JMP | BPF_JA | BPF_K: pc += op->k; break;
      case BPF_JMP | BPF_JEQ | BPF_K: pc += a == op->k ? op->jt : op->jf; break;
      case BPF_JMP | BPF_JGE | BPF_K: pc += a >= op->k ? op->jt : op->jf; break;
      case BPF_RET | BPF_K: return op->k;
      default: fprintf(stderr, "unexpected opcode 0x%x at %zu\n", op->code, pc); exit(2);
    }
  }
  fprintf(stderr, "fell off the end\n");
  exit(2);
}

static int failures;
static int checks;

static void expect(const struct sp_arch *arch, int udp, const char *what, uint32_t audit_arch, uint32_t nr,
                   uint64_t a0, uint64_t a1, uint64_t a2, int allowed) {
  struct sock_filter program[SP_MAX];
  size_t length = sp_build(arch, udp, program);
  if (length == 0) { fprintf(stderr, "%s: the program did not assemble\n", arch->name); exit(2); }
  struct data d = { .nr = nr, .arch = audit_arch, .args = { a0, a1, a2 } };
  uint32_t verdict = interpret(program, length, &d);
  uint32_t want = allowed ? SP_RET_ALLOW : (SP_RET_ERRNO | SP_EACCES);
  checks++;
  if (verdict != want) {
    failures++;
    fprintf(stderr, "FAIL %s udp=%d %s: got 0x%08x, want 0x%08x\n", arch->name, udp, what, verdict, want);
  }
}

int main(void) {
  const struct sp_arch *arches[] = { &SP_ARCH_X86_64, &SP_ARCH_AARCH64 };
  for (size_t i = 0; i < 2; i++) {
    const struct sp_arch *x = arches[i];
    uint32_t s = x->nr_socket, me = x->audit_arch;
    for (int udp = 0; udp <= 1; udp++) {
      expect(x, udp, "a plain syscall (nr 0)", me, 0, 0, 0, 0, 1);
      expect(x, udp, "another architecture (i386)", AUDIT_ARCH_I386, 0, 0, 0, 0, 0);
      expect(x, udp, "another architecture (arm)", AUDIT_ARCH_ARM, 0, 0, 0, 0, 0);
      expect(x, udp, "io_uring_setup", me, x->nr_io_uring_setup, 0, 0, 0, 0);
      expect(x, udp, "io_uring_enter", me, x->nr_io_uring_enter, 0, 0, 0, 0);
      expect(x, udp, "io_uring_register", me, x->nr_io_uring_register, 0, 0, 0, 0);
      expect(x, udp, "AF_UNIX stream", me, s, 1, 1, 0, 1);
      expect(x, udp, "AF_UNIX datagram", me, s, 1, 2, 0, 1);
      expect(x, udp, "AF_NETLINK route", me, s, 16, 3, 0, 1);
      expect(x, udp, "AF_NETLINK sock_diag", me, s, 16, 3, 4, 0);
      expect(x, udp, "AF_INET TCP (protocol 0)", me, s, 2, 1, 0, 1);
      expect(x, udp, "AF_INET TCP (IPPROTO_TCP)", me, s, 2, 1, 6, 1);
      expect(x, udp, "AF_INET TCP nonblocking, close-on-exec", me, s, 2, 1 | 0x800 | 0x80000, 0, 1);
      expect(x, udp, "AF_INET6 TCP", me, s, 10, 1, 0, 1);
      expect(x, udp, "AF_INET SCTP stream", me, s, 2, 1, 132, 0);
      expect(x, udp, "AF_INET MPTCP", me, s, 2, 1, 262, 0);
      expect(x, udp, "AF_INET SCTP seqpacket", me, s, 2, 5, 132, 0);
      expect(x, udp, "AF_INET raw", me, s, 2, 3, 1, 0);
      expect(x, udp, "AF_INET UDP (protocol 0)", me, s, 2, 2, 0, udp);
      expect(x, udp, "AF_INET UDP (IPPROTO_UDP)", me, s, 2, 2, 17, udp);
      expect(x, udp, "AF_INET6 UDP", me, s, 10, 2 | 0x800, 0, udp);
      expect(x, udp, "AF_INET UDP-Lite", me, s, 2, 2, 136, 0);
      expect(x, udp, "AF_INET ICMP datagram", me, s, 2, 2, 1, 0);
      expect(x, udp, "AF_PACKET", me, s, 17, 3, 0, 0);
      expect(x, udp, "AF_VSOCK", me, s, 40, 1, 0, 0);
      expect(x, udp, "AF_ALG", me, s, 38, 5, 0, 0);
      expect(x, udp, "AF_BLUETOOTH", me, s, 31, 1, 0, 0);
      expect(x, udp, "a high domain value with AF_INET's low bits", me, s, (UINT64_C(1) << 32) | 2, 1, 0, 1);
      if (x->x32_bit != 0) {
        expect(x, udp, "an x32 syscall", me, x->x32_bit | 1, 0, 0, 0, 0);
        expect(x, udp, "an x32 socket", me, x->x32_bit | 41, 2, 1, 0, 0);
      }
    }
  }
  /* The numbers differ by architecture: x86_64's socket number is not a socket on aarch64, and the reverse. */
  expect(&SP_ARCH_AARCH64, 0, "aarch64 nr 41 is not socket", SP_ARCH_AARCH64.audit_arch, 41, 17, 3, 0, 1);
  expect(&SP_ARCH_X86_64, 0, "x86_64 nr 198 is not socket", SP_ARCH_X86_64.audit_arch, 198, 17, 3, 0, 1);
  printf("seccomp-policy: %d checks, %d failures\n", checks, failures);
  return failures == 0 ? 0 : 1;
}
