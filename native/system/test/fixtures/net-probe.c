/*
 * One network or process operation, for launcher-network.test.js (stage 2 `sandbox` groundwork,
 * proto/sandbox-copyback). Prints `allowed` or `denied:<errno name>`, never anything it read.
 *
 *   net-probe connect <port>     TCP connect to 127.0.0.1:<port>
 *   net-probe bind <port>        TCP bind to 127.0.0.1:<port>
 *   net-probe udp <port>         one UDP datagram to 127.0.0.1:<port>
 *   net-probe sctp <port>        an SCTP socket and a connect (a refusal by the peer counts as allowed: the packet left)
 *   net-probe mptcp <port>       an MPTCP socket and a connect
 *   net-probe vsock              an AF_VSOCK socket
 *   net-probe netlink-diag       an AF_NETLINK socket for NETLINK_SOCK_DIAG (lists other processes' sockets)
 *   net-probe io-uring           io_uring_setup
 *   net-probe i386               getpid through the i386 entry (x86-64 only)
 *   net-probe abstract <name>    connect to the abstract Unix socket @<name>
 *   net-probe signal <pid>       kill(pid, 0)
 *   net-probe abi                print the kernel's Landlock ABI
 *
 * Built static by the test with the host's cc; glibc's strerrorname_np names the errno.
 */
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <stddef.h>
#include <netinet/in.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <sys/un.h>
#include <unistd.h>

#ifndef IPPROTO_MPTCP
#define IPPROTO_MPTCP 262
#endif
#ifndef AF_VSOCK
#define AF_VSOCK 40
#endif

static int verdict(int error) {
  if (error == 0) {
    puts("allowed");
  } else {
    const char *name = strerrorname_np(error);
    printf("denied:%s\n", name != NULL ? name : "unknown");
  }
  return 0;
}

static struct sockaddr_in loopback(const char *port) {
  struct sockaddr_in addr = { .sin_family = AF_INET, .sin_port = htons((unsigned short)atoi(port)) };
  addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  return addr;
}

static int stream(int protocol, const char *port, int refused_is_allowed) {
  struct sockaddr_in addr = loopback(port);
  int fd = socket(AF_INET, SOCK_STREAM, protocol);
  if (fd < 0) return errno;
  int result = connect(fd, (struct sockaddr *)&addr, sizeof addr) == 0 ? 0 : errno;
  close(fd);
  return refused_is_allowed && result == ECONNREFUSED ? 0 : result;
}

int main(int argc, char **argv) {
  if (argc < 2) return 2;
  const char *op = argv[1];
  const char *arg = argc > 2 ? argv[2] : "0";
  if (strcmp(op, "connect") == 0) return verdict(stream(0, arg, 0));
  if (strcmp(op, "sctp") == 0) return verdict(stream(IPPROTO_SCTP, arg, 1));
  if (strcmp(op, "mptcp") == 0) return verdict(stream(IPPROTO_MPTCP, arg, 0));
  if (strcmp(op, "bind") == 0) {
    struct sockaddr_in addr = loopback(arg);
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0) return verdict(errno);
    int result = bind(fd, (struct sockaddr *)&addr, sizeof addr) == 0 ? 0 : errno;
    close(fd);
    return verdict(result);
  }
  if (strcmp(op, "udp") == 0) {
    struct sockaddr_in addr = loopback(arg);
    int fd = socket(AF_INET, SOCK_DGRAM, 0);
    if (fd < 0) return verdict(errno);
    int result = sendto(fd, "probe", 5, 0, (struct sockaddr *)&addr, sizeof addr) == 5 ? 0 : errno;
    close(fd);
    return verdict(result);
  }
  if (strcmp(op, "vsock") == 0) {
    int fd = socket(AF_VSOCK, SOCK_STREAM, 0);
    if (fd < 0) return verdict(errno);
    close(fd);
    return verdict(0);
  }
  if (strcmp(op, "netlink-diag") == 0) {
    int fd = socket(AF_NETLINK, SOCK_RAW, 4);
    if (fd < 0) return verdict(errno);
    close(fd);
    return verdict(0);
  }
  if (strcmp(op, "io-uring") == 0) {
    unsigned char params[120] = { 0 };
    long ring = syscall(425, 4, params);
    if (ring < 0) return verdict(errno);
    close((int)ring);
    return verdict(0);
  }
  if (strcmp(op, "i386") == 0) {
#if defined(__x86_64__)
    long result;
    __asm__ volatile("int $0x80" : "=a"(result) : "a"(20) : "memory");
    return verdict(result < 0 ? (int)-result : 0);
#else
    puts("skipped");
    return 0;
#endif
  }
  if (strcmp(op, "abstract") == 0) {
    struct sockaddr_un addr = { .sun_family = AF_UNIX };
    size_t length = strlen(arg);
    if (length + 1 > sizeof addr.sun_path) return 2;
    memcpy(addr.sun_path + 1, arg, length);
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0) return verdict(errno);
    int result = connect(fd, (struct sockaddr *)&addr, (socklen_t)(offsetof(struct sockaddr_un, sun_path) + 1 + length)) == 0 ? 0 : errno;
    close(fd);
    return verdict(result);
  }
  if (strcmp(op, "signal") == 0) return verdict(kill((pid_t)atoi(arg), 0) == 0 ? 0 : errno);
  if (strcmp(op, "abi") == 0) {
    long abi = syscall(444, NULL, 0, 1U);
    printf("%ld\n", abi < 0 ? 0 : abi);
    return 0;
  }
  return 2;
}
