/*
 * The allow-list seccomp policy landlock-run installs with `--seccomp` (stage 2 `sandbox` groundwork, L388; prototype
 * on proto/sandbox-copyback, never main).
 *
 * Landlock governs files, TCP ports (ABI 4) and abstract sockets and signals (ABI 6). It does not govern UDP, other
 * socket families or protocols, or io_uring, which can create sockets no filter sees. This policy closes those:
 *
 *   - a syscall from any other architecture (i386 through `int 0x80`, AArch32) and any x32 syscall is refused;
 *   - io_uring_setup, io_uring_enter and io_uring_register are refused;
 *   - socket() is allowed only for AF_UNIX, AF_NETLINK with NETLINK_ROUTE (interface lookups), and AF_INET or AF_INET6
 *     with SOCK_STREAM and protocol 0 or IPPROTO_TCP; SOCK_DGRAM with protocol 0 or IPPROTO_UDP only when UDP is
 *     allowed. Everything else (SCTP, MPTCP, raw, packet, vsock, AF_ALG, ...) is refused;
 *   - every other syscall is allowed: the filter narrows the network, not the process.
 *
 * A refusal returns EACCES, the code Landlock itself uses, so a wrapped program sees one kind of denial. socketpair()
 * stays allowed: the kernel creates only AF_UNIX pairs for it on Linux.
 *
 * The policy is built per architecture from the table below, so a test can build the program for every architecture
 * on any host and check it with an interpreter (test/seccomp-policy.test.c); the launcher installs the program for the
 * architecture it was compiled for.
 */
#ifndef LANDLOCK_RUN_SECCOMP_POLICY_H
#define LANDLOCK_RUN_SECCOMP_POLICY_H

#include <stddef.h>
#include <stdint.h>
#include <linux/filter.h>

/* struct seccomp_data offsets (stable UAPI): nr, arch, instruction_pointer, then six 64-bit args. Both supported
 * architectures are little-endian, so an argument's low 32 bits sit at its own offset. */
#define SP_OFFSET_NR 0
#define SP_OFFSET_ARCH 4
#define SP_OFFSET_ARG(n) (16 + 8 * (n))

#define SP_RET_ALLOW 0x7fff0000U        /* SECCOMP_RET_ALLOW */
#define SP_RET_ERRNO 0x00050000U        /* SECCOMP_RET_ERRNO */
#define SP_EACCES 13U

#define SP_AF_UNIX 1U
#define SP_AF_INET 2U
#define SP_AF_INET6 10U
#define SP_AF_NETLINK 16U
#define SP_NETLINK_ROUTE 0U
#define SP_SOCK_STREAM 1U
#define SP_SOCK_DGRAM 2U
#define SP_SOCK_TYPE_MASK 0xfU
#define SP_IPPROTO_TCP 6U
#define SP_IPPROTO_UDP 17U

struct sp_arch {
  const char *name;
  uint32_t audit_arch;   /* AUDIT_ARCH_* */
  uint32_t nr_socket;
  uint32_t nr_io_uring_setup;
  uint32_t nr_io_uring_enter;
  uint32_t nr_io_uring_register;
  uint32_t x32_bit;      /* __X32_SYSCALL_BIT where an x32 ABI shares the architecture value, else 0 */
};

static const struct sp_arch SP_ARCH_X86_64 = { "x86_64", 0xC000003EU, 41, 425, 426, 427, 0x40000000U };
static const struct sp_arch SP_ARCH_AARCH64 = { "aarch64", 0xC00000B7U, 198, 425, 426, 427, 0 };

#if defined(__x86_64__)
#define SP_ARCH_NATIVE (&SP_ARCH_X86_64)
#elif defined(__aarch64__)
#define SP_ARCH_NATIVE (&SP_ARCH_AARCH64)
#endif

#define SP_MAX 48

enum { SP_L_NEXT = -1, SP_L_ALLOW, SP_L_DENY, SP_L_SOCKET, SP_L_NETLINK, SP_L_INET, SP_L_STREAM, SP_L_DGRAM, SP_L_COUNT };

struct sp_emit {
  struct sock_filter *out;
  size_t n;
  int at[SP_L_COUNT];
  signed char jt[SP_MAX];
  signed char jf[SP_MAX];
  int overflow;
};

static void sp_put(struct sp_emit *e, uint16_t code, uint32_t k, int jt, int jf) {
  if (e->n >= SP_MAX) { e->overflow = 1; return; }
  e->out[e->n] = (struct sock_filter){ code, 0, 0, k };
  e->jt[e->n] = (signed char)jt;
  e->jf[e->n] = (signed char)jf;
  e->n++;
}
static void sp_label(struct sp_emit *e, int label) { e->at[label] = (int)e->n; }
static void sp_load(struct sp_emit *e, uint32_t offset) { sp_put(e, BPF_LD | BPF_W | BPF_ABS, offset, SP_L_NEXT, SP_L_NEXT); }
static void sp_jeq(struct sp_emit *e, uint32_t k, int jt, int jf) { sp_put(e, BPF_JMP | BPF_JEQ | BPF_K, k, jt, jf); }
static void sp_goto(struct sp_emit *e, int label) { sp_put(e, BPF_JMP | BPF_JA | BPF_K, 0, label, SP_L_NEXT); }

/*
 * Build the program for one architecture into `out` (at least SP_MAX entries). Returns the instruction count, or 0 if
 * the program did not fit or a jump could not be encoded (a build error, never a runtime condition).
 */
static size_t sp_build(const struct sp_arch *arch, int allow_udp, struct sock_filter *out) {
  struct sp_emit e = { .out = out };
  for (int i = 0; i < SP_L_COUNT; i++) e.at[i] = -1;

  sp_load(&e, SP_OFFSET_ARCH);
  sp_jeq(&e, arch->audit_arch, SP_L_NEXT, SP_L_DENY);
  sp_load(&e, SP_OFFSET_NR);
  if (arch->x32_bit != 0) sp_put(&e, BPF_JMP | BPF_JGE | BPF_K, arch->x32_bit, SP_L_DENY, SP_L_NEXT);
  sp_jeq(&e, arch->nr_io_uring_setup, SP_L_DENY, SP_L_NEXT);
  sp_jeq(&e, arch->nr_io_uring_enter, SP_L_DENY, SP_L_NEXT);
  sp_jeq(&e, arch->nr_io_uring_register, SP_L_DENY, SP_L_NEXT);
  sp_jeq(&e, arch->nr_socket, SP_L_SOCKET, SP_L_ALLOW);

  sp_label(&e, SP_L_SOCKET);
  sp_load(&e, SP_OFFSET_ARG(0));
  sp_jeq(&e, SP_AF_UNIX, SP_L_ALLOW, SP_L_NEXT);
  sp_jeq(&e, SP_AF_NETLINK, SP_L_NETLINK, SP_L_NEXT);
  sp_jeq(&e, SP_AF_INET, SP_L_INET, SP_L_NEXT);
  sp_jeq(&e, SP_AF_INET6, SP_L_INET, SP_L_DENY);

  sp_label(&e, SP_L_NETLINK);
  sp_load(&e, SP_OFFSET_ARG(2));
  sp_jeq(&e, SP_NETLINK_ROUTE, SP_L_ALLOW, SP_L_DENY);

  sp_label(&e, SP_L_INET);
  sp_load(&e, SP_OFFSET_ARG(1));
  sp_put(&e, BPF_ALU | BPF_AND | BPF_K, SP_SOCK_TYPE_MASK, SP_L_NEXT, SP_L_NEXT);
  sp_jeq(&e, SP_SOCK_STREAM, SP_L_STREAM, SP_L_NEXT);
  sp_jeq(&e, SP_SOCK_DGRAM, SP_L_DGRAM, SP_L_DENY);

  sp_label(&e, SP_L_STREAM);
  sp_load(&e, SP_OFFSET_ARG(2));
  sp_jeq(&e, 0, SP_L_ALLOW, SP_L_NEXT);
  sp_jeq(&e, SP_IPPROTO_TCP, SP_L_ALLOW, SP_L_DENY);

  sp_label(&e, SP_L_DGRAM);
  if (!allow_udp) {
    sp_goto(&e, SP_L_DENY);
  } else {
    sp_load(&e, SP_OFFSET_ARG(2));
    sp_jeq(&e, 0, SP_L_ALLOW, SP_L_NEXT);
    sp_jeq(&e, SP_IPPROTO_UDP, SP_L_ALLOW, SP_L_DENY);
  }

  sp_label(&e, SP_L_ALLOW);
  sp_put(&e, BPF_RET | BPF_K, SP_RET_ALLOW, SP_L_NEXT, SP_L_NEXT);
  sp_label(&e, SP_L_DENY);
  sp_put(&e, BPF_RET | BPF_K, SP_RET_ERRNO | SP_EACCES, SP_L_NEXT, SP_L_NEXT);
  if (e.overflow) return 0;

  /* Resolve labels into relative jump offsets. */
  for (size_t i = 0; i < e.n; i++) {
    uint16_t code = e.out[i].code;
    if (BPF_CLASS(code) != BPF_JMP) continue;
    if (BPF_OP(code) == BPF_JA) {
      int target = e.at[(int)e.jt[i]];
      if (target <= (int)i) return 0;
      e.out[i].k = (uint32_t)(target - (int)i - 1);
      continue;
    }
    for (int side = 0; side < 2; side++) {
      int label = side == 0 ? e.jt[i] : e.jf[i];
      int offset = 0;
      if (label != SP_L_NEXT) {
        int target = e.at[label];
        if (target <= (int)i || target - (int)i - 1 > 255) return 0;
        offset = target - (int)i - 1;
      }
      if (side == 0) e.out[i].jt = (uint8_t)offset; else e.out[i].jf = (uint8_t)offset;
    }
  }
  return e.n;
}

#endif
