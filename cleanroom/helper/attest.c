/* Attestation helper (phase-1 task 3.1): peer pid of the accepted socket.
 *
 * Contract: the daemon spawns this helper with the accepted AF_UNIX socket
 * duplicated to fd 3 (stdio[3]) and must keep the socket open in the parent
 * until the helper exits. On success it prints "<pid>\n" to stdout and exits
 * 0. On any failure it prints a diagnostic to stderr, nothing to stdout, and
 * exits 1. A pid <= 0 is always rejected (pid 0 = peer outside our pid
 * namespace).
 *
 * macOS: getsockopt(fd, SOL_LOCAL=0, LOCAL_PEERPID=2).
 * Linux (prebuilt deferred): SO_PEERCRED connect-time snapshot. SO_PEERPIDFD
 * is not probed here: a pidfd cannot cross to the daemon via stdout, so any
 * pidfd use belongs to the daemon wiring (task 3.2), not this helper.
 * See README.md. Wired into the daemon by src/identity.ts (task 3.2); a
 * matching SHA256SUMS checksum is byte-integrity only, not provenance.
 */
#include <errno.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/types.h>

#define ATTEST_FD 3

#if defined(__APPLE__)
#include <sys/un.h>
#ifndef SOL_LOCAL
#define SOL_LOCAL 0
#endif
#ifndef LOCAL_PEERPID
#define LOCAL_PEERPID 2
#endif
static int peer_pid(int fd, pid_t *out) {
    socklen_t len = sizeof(*out);
    return getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, out, &len);
}
#elif defined(__linux__)
#ifndef SO_PEERCRED
#define SO_PEERCRED 17
#endif
struct peercred {
    pid_t pid;
    unsigned int uid;
    unsigned int gid;
};
static int peer_pid(int fd, pid_t *out) {
    struct peercred cred;
    socklen_t len = sizeof(cred);
    if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &cred, &len) < 0)
        return -1;
    *out = cred.pid;
    return 0;
}
#else
#error "attest-helper: unsupported platform (darwin-arm64 prebuilt; linux deferred)"
#endif

int main(void) {
    pid_t pid = 0;
    if (peer_pid(ATTEST_FD, &pid) < 0) {
        fprintf(stderr, "attest: getsockopt(fd %d): %s\n", ATTEST_FD,
                strerror(errno));
        return 1;
    }
    if (pid <= 0) {
        fprintf(stderr, "attest: rejected peer pid %d\n", (int)pid);
        return 1;
    }
    printf("%d\n", (int)pid);
    return 0;
}
