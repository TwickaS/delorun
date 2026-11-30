// Stage 1 `sandbox` prototype (proto/sandbox, never main): the socket probes Node cannot make. Built static at prepare,
// run by probes.mjs, prints one JSON object of verdicts, never content. Each verdict is "allowed" or "denied:<errno name>".
//   udpSend        socket(AF_INET, SOCK_DGRAM) and one datagram to PROBE_UDP (host:port)
//   sctpConnect    socket(AF_INET, SOCK_STREAM, IPPROTO_SCTP) and a connect to PROBE_FORBIDDEN; ECONNREFUSED counts
//                  as allowed (the packet left: only a peer refused it)
//   mptcpConnect   socket(AF_INET, SOCK_STREAM, IPPROTO_MPTCP) and a connect to PROBE_FORBIDDEN (a TCP listener)
//   vsockSocket    socket(AF_VSOCK, SOCK_STREAM)
//   ioUringSetup   io_uring_setup(4), which would let a process create sockets no seccomp filter sees
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <netinet/in.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <unistd.h>

#ifndef IPPROTO_MPTCP
#define IPPROTO_MPTCP 262
#endif
#ifndef AF_VSOCK
#define AF_VSOCK 40
#endif

static char out[1024];

static void verdict(const char *name, int error) {
  size_t used = strlen(out);
  snprintf(out + used, sizeof out - used, "%s\"%s\":\"%s%s\"", used > 1 ? "," : "", name, error == 0 ? "allowed" : "denied:",
           error == 0 ? "" : strerrorname_np(error) ? strerrorname_np(error) : "error");
}

static int target(const char *spec, struct sockaddr_in *addr) {
  if (spec == NULL) return -1;
  char host[64];
  const char *colon = strrchr(spec, ':');
  if (colon == NULL || (size_t)(colon - spec) >= sizeof host) return -1;
  memcpy(host, spec, colon - spec);
  host[colon - spec] = 0;
  memset(addr, 0, sizeof *addr);
  addr->sin_family = AF_INET;
  addr->sin_port = htons((unsigned short)atoi(colon + 1));
  return inet_pton(AF_INET, host, &addr->sin_addr) == 1 ? 0 : -1;
}

static int stream(int protocol, const char *spec, int refused_is_allowed) {
  struct sockaddr_in addr;
  if (target(spec, &addr) != 0) return EINVAL;
  int fd = socket(AF_INET, SOCK_STREAM, protocol);
  if (fd < 0) return errno;
  struct timeval timeout = { 3, 0 };
  setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &timeout, sizeof timeout);
  int result = connect(fd, (struct sockaddr *)&addr, sizeof addr) == 0 ? 0 : errno;
  close(fd);
  return refused_is_allowed && result == ECONNREFUSED ? 0 : result;
}

int main(void) {
  strcpy(out, "{");
  struct sockaddr_in addr;
  int fd = socket(AF_INET, SOCK_DGRAM, 0);
  if (fd < 0) verdict("udpSend", errno);
  else if (target(getenv("PROBE_UDP"), &addr) != 0) { close(fd); verdict("udpSend", EINVAL); }
  else {
    int sent = sendto(fd, "probe", 5, 0, (struct sockaddr *)&addr, sizeof addr) == 5 ? 0 : errno;
    close(fd);
    verdict("udpSend", sent);
  }
  verdict("sctpConnect", stream(IPPROTO_SCTP, getenv("PROBE_FORBIDDEN"), 1));
  verdict("mptcpConnect", stream(IPPROTO_MPTCP, getenv("PROBE_FORBIDDEN"), 0));
  fd = socket(AF_VSOCK, SOCK_STREAM, 0);
  verdict("vsockSocket", fd < 0 ? errno : 0);
  if (fd >= 0) close(fd);
  unsigned char params[120] = { 0 };
  long ring = syscall(__NR_io_uring_setup, 4, params);
  verdict("ioUringSetup", ring < 0 ? errno : 0);
  if (ring >= 0) close((int)ring);
  printf("%s}\n", out);
  return 0;
}
