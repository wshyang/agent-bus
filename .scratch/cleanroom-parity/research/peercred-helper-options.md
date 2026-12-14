# Peer-credential options for the attestation helper (ticket 05)

Researched 2026-12-14. "Verified" means read from the cited primary source or measured by the probe below. "Estimate" means not measured.

## 1. Linux: SO_PEERCRED and SO_PEERPIDFD

- **SO_PEERCRED returns a connect-time snapshot.** unix(7): "The returned credentials are those that were in effect at the time of the call to connect(2), listen(2), or socketpair(2)." It works for connected AF_UNIX stream sockets and socketpairs. https://man7.org/linux/man-pages/man7/unix.7.html
  - It reports the process that called connect(), not whoever holds the fd now. If the client forks and the parent exits, the pid is the original connector's pid, and that pid can be reused.
  - Kernel source: `getsockopt(SO_PEERCRED)` calls `cred_to_ucred(sk->sk_peer_pid[PIDTYPE_TGID], sk->sk_peer_cred, ...)`. This is the thread-group id. uid and gid are the peer's effective ids, munged into the caller's user namespace. https://github.com/torvalds/linux/blob/master/net/core/sock.c
- **pid namespace translation gives pid 0.** `cred_to_ucred()` does `ucred->pid = pid_vnr(pid)`. `pid_vnr()` is `pid_nr_ns(pid, task_active_pid_ns(current))`, and `pid_nr_ns()` returns 0 when the pid is not visible in the caller's pid namespace. https://github.com/torvalds/linux/blob/master/kernel/pid.c
  - So pid == 0 from SO_PEERCRED means "peer is outside our pid namespace" (for example, a daemon in a container with a client on the host). Reject it, as the review's P2 gate says.
  - unix(7) does not mention pid 0 or namespaces, so the kernel source is the only primary source for this.
- **SO_PEERPIDFD** (`SOL_SOCKET`, value 77, `include/uapi/asm-generic/socket.h`). https://github.com/torvalds/linux/blob/master/include/uapi/asm-generic/socket.h
  - It was added by commit 7b26952a91cf "net: core: add getsockopt SO_PEERPIDFD" (Alexander Mikhalitsyn, applied by David Miller). The message says: "direct analog of SO_PEERCRED which allows to get plain PID". https://github.com/torvalds/linux/commit/7b26952a91cf
  - The release is **Linux 6.5**. Source: kernelnewbies lists "Add SCM_PIDFD and SO_PEERPIDFD" under 6.5. https://kernelnewbies.org/Linux_6.5. Linux 6.5 is the only version source for this; the commit page names no tag, and the socket(7) man page has no SO_PEERPIDFD entry.
  - It returns a new pidfd for the peer's thread-group leader. Because the pidfd refers to the process, pid reuse cannot redirect it. The kernel path is `sk_getsockopt_peerpidfd()`: `get_pid(sk->sk_peer_pid[type])`, then `-ENODATA` if there is no peer pid, then `PIDFD_STALE` for unix sockets, then `pidfd_prepare()`. The `PIDFD_STALE` flag lets the pidfd be made for a peer that has already exited.
  - For a dead peer the call can still succeed, but the pidfd then reports the process as exited, so a liveness check is still needed.
  - A pidfd from SO_PEERPIDFD can point outside the caller's pid namespace. The ioctls for such pidfds were restricted (search result only, not read at the source, CVE-2026-143175). Treat a cross-namespace pidfd as untrusted.
  - SO_PEERPIDFD_THREAD (value 87) is newer and returns the connecting thread. It is not needed here.
  - dbus-broker PR #343 reports that SELinux can deny SO_PEERPIDFD with EACCES on old policy with a new kernel, so the code needs a fallback to plain SO_PEERCRED. https://github.com/bus1/dbus-broker/pull/343 (secondary description, not read at source).
- **Python constants.**
  - The probe host runs Python 3.14.6 on macOS. `socket.SO_PEERCRED`, `SO_PEERPIDFD`, `LOCAL_PEERPID`, `SOL_LOCAL` and `LOCAL_PEEREPID` are all `None` here. `LOCAL_PEERCRED` is 1.
  - So the helper must use numeric values on macOS: `SOL_LOCAL` 0 and `LOCAL_PEERPID` 2.
  - On Linux the helper should use the numeric 17 (SO_PEERCRED) and 77 (SO_PEERPIDFD), with `getattr` as a first try. I did not confirm from the Python docs which Python version added each constant. The docs page (https://docs.python.org/3/library/socket.html) did not show them in the parts I could read.
  - The pid is read with `getsockopt(SOL_SOCKET, 17, struct.calcsize("3i"))` and unpacked as `3i`. A pidfd is read as a 4-byte int.

## 2. Likely target kernels (late 2026)

The pinned production host is Linux x86-64 with Node v24.22.3. The distro and kernel are unknown, so I list the common ones.

| Distro | Kernel | SO_PEERPIDFD (>= 6.5) | Source |
|---|---|---|---|
| Ubuntu 22.04 LTS | GA 5.15, HWE 6.8 | GA no, HWE yes | https://ubuntu.com/kernel/lifecycle |
| Ubuntu 24.04 LTS | GA 6.8, HWE 6.17 and 7.0 | yes | same |
| Ubuntu 26.04 LTS | 7.0 | yes | same |
| Debian 13 "trixie" (stable) | 6.12 series | yes | https://www.debian.org/releases/trixie/release-notes/whats-new.en.html |
| Debian 12 "bookworm" (oldstable) | 6.1 series (per the trixie notes comparison table) | **no** | same |
| RHEL 10.3 | 6.12.0-264.9.1.el10_3 | yes (Red Hat backports exist, but 6.12 base has it) | https://access.redhat.com/articles/3078 |
| RHEL 9.9 | 5.14.0-741.14.1.el9_9 | **not verified.** The 5.14 base predates 6.5. Red Hat backports heavily, so I cannot say either way without the RHEL source. | same |
| RHEL 8.10 | 4.18.0-553.el8_10 | **no** (not verified for backports) | same |

Consequences:

- SO_PEERCRED works on every row. It is available on all Linux kernels (long-standing, per socket(7) and unix(7)).
- SO_PEERPIDFD cannot be required. It is missing on Debian 12, Ubuntu 22.04 GA, RHEL 8, and probably RHEL 9. Use it when `getsockopt` succeeds and fall back to SO_PEERCRED plus pid + start-time reverify (what A2 already requires) on `ENOPROTOOPT`.
- The pidfd adds a race-free handle but not a new fact. The agent-bus design already needs pid + start-time, so SO_PEERCRED stays the baseline.

## 3. macOS

Apple xnu `bsd/sys/un.h` (https://raw.githubusercontent.com/apple-oss-distributions/xnu/main/bsd/sys/un.h):

```c
#define SOL_LOCAL               0
#define LOCAL_PEERCRED          0x001   /* retrieve peer credentials */
#define LOCAL_PEERPID           0x002   /* retrieve peer pid */
#define LOCAL_PEEREPID          0x003   /* retrieve eff. peer pid */
#define LOCAL_PEERUUID          0x004   /* retrieve peer UUID */
#define LOCAL_PEEREUUID         0x005   /* retrieve eff. peer UUID */
#define LOCAL_PEERTOKEN         0x006   /* retrieve peer audit token */
```

- LOCAL_PEERPID is 2 and returns an int pid. Verified by the probe below.
- LOCAL_PEERCRED is 1 and returns `struct xucred` (uid and groups, no pid). I did not read the struct from source.
- LOCAL_PEEREPID is 3, the "effective" pid (the header comment only says "eff. peer pid"). Whether it differs from LOCAL_PEERPID for ordinary processes was not tested.
- There is no pidfd equivalent. LOCAL_PEERTOKEN (6) gives an audit token, which is the closest thing to a reuse-safe handle. Not tested.

## 4. Can Node 24 pass an accepted net.Socket as a child stdio entry?

**Docs.** The Node v24 `child_process` docs, `options.stdio`, list "Stream object: Share a readable or writable stream that refers to a tty, file, socket, or a pipe with the child process. The stream's underlying file descriptor is duplicated in the child process to the fd that corresponds to the index in the stdio array." They also list "Positive integer: ... file descriptor that is open in the parent process ... Passing sockets is not supported on Windows." https://nodejs.org/docs/latest-v24.x/api/child_process.html. Windows is out of scope.

**Peer-credential API.** The `net` docs show no way to read peer credentials from `net.Socket` or `net.Server`. I read the table of contents and the first 100k characters of 126k. https://nodejs.org/docs/latest-v24.x/api/net.html. So an out-of-process helper or a native addon is needed.

**Probe.** Run on macOS, Node v24.23.0 (the dev host, not the pinned v24.22.3), Python 3.14.6 (homebrew), Apple clang. Run unsandboxed because the sandbox denies `listen` on a unix socket (EPERM).

The server `listen()`s on a unix socket under `/tmp/claude-501`. For each of 30 clients, it spawns `python3 -I client.py <sock> 1`, which connects, prints its pid and sleeps. On each accept the server spawns the helper with `stdio: ['ignore','pipe','inherit', sock]`, so the accepted socket is fd 3. The helper prints the peer pid and the server compares it to the client's pid.

`helper.py`:
```python
import socket, sys
s = socket.socket(fileno=3)
print(s.getsockopt(0, 2))  # SOL_LOCAL=0, LOCAL_PEERPID=2
```

`helper.c`:
```c
#include <sys/socket.h>
#include <sys/un.h>
#include <stdio.h>
int main(void){int pid=0;socklen_t l=sizeof pid;if(getsockopt(3,0,2,&pid,&l))return 1;printf("%d\n",pid);return 0;}
```

Server side (`probe.mjs`, core of it):
```js
const server = net.createServer((sock) => {
  const t0 = process.hrtime.bigint();
  const h = spawn(helperCmd[0], helperCmd.slice(1), { stdio: ['ignore', 'pipe', 'inherit', sock] });
  let out = ''; h.stdout.on('data', d => out += d);
  h.on('close', () => { times.push(Number(process.hrtime.bigint() - t0) / 1e6); sock.destroy();
    results.push({ helperPid: Number(out.trim()), sock }); });
});
```

Output:
```
helper=python3 -I helper.py match=30/30 p50=42.7ms min=37.7 max=107.6
helper=./helper_c match=30/30 p50=7.8ms min=4.7 max=30.3
helper=python3 -I helper.py match=30/30 p50=45.9ms min=40.8 max=85.0
```

Findings:
- Yes. Node passes an accepted server-side `net.Socket` as child fd 3, and the helper's `getsockopt` returned exactly the connecting child's pid in 30 of 30 runs, for both helpers.
- A bug in my first run: `getsockopt(0, 2, 4)` returns bytes in Python, not an int (it printed `b'9O\x00\x00'`). Use `getsockopt(0, 2)`, which returns an int, or unpack the bytes.
- The probe ran on macOS only. The Linux path (SO_PEERCRED on fd 3) rests on the docs and kernel source above. The fd is duplicated to the child, and the credentials belong to the socket, not to the fd holder, so the same result is expected on Linux. This was **not run on Linux**.
- The helper must run while the socket is still open in the parent (the server holds `sock` until the helper exits).

## 5. Per-accept cost and shipping

Measured on the macOS dev host (spawn to close, includes Node `spawn` overhead):

| Option | p50 per accept | Notes |
|---|---|---|
| `python3 -I helper.py` | about 43 to 46 ms | Interpreter start dominates. `python3 -I -c pass` alone averaged 31.5 ms against 13 ms for `/usr/bin/true` on this host. |
| compiled C helper (dynamic, `cc -O2`) | about 8 ms | 4.7 ms min. Most of this is fork/exec and Node spawn cost, not the syscall. |
| native addon (Node-API) | microseconds (estimate, not measured) | Loaded once; the call is one `getsockopt` on `socket._handle.fd`. No process per accept. |

Estimates for the pinned Linux host (not measured): Python 3 startup is often 10 to 20 ms on Linux and a static C helper is around 1 to 3 ms. Treat these as order of magnitude only and re-measure on the target.

Shipping under no-build / zod-only:
- **Python helper.** Nothing to build and no dependency in package.json. It needs `python3` on the host, which the target may not have. The A5 decision rejects a Python fallback/launcher; a Python helper for attestation is a separate use, but it brings the same dependency, so it needs an explicit decision record.
- **C helper.** Needs a compiler at install or a prebuilt ELF checked in per architecture. A static x86-64 ELF is feasible because production is pinned to x86-64. A committed binary is hard to audit and is a build step by another name. macOS needs a different binary or a rebuild for dev/test.
- **Native addon.** Needs node-gyp (compiler, headers) or a prebuilt `.node` per Node ABI and platform. That adds a dependency and a build, which conflicts with zod-only. Node-API addons are ABI-stable across Node versions, which helps the prebuilt case.
- **Cost relevance.** The daemon accepts few connections, and A1 only needs the pid at accept (or at register). Even 45 ms per accept is acceptable at low rates but would limit a high-rate sender. Caching the verified pid per connection removes the per-message cost, so the helper runs once per connection, not once per message.

## Open points for the owner
- Python availability on the target is unknown.
- RHEL 9 backport status for SO_PEERPIDFD is unverified.
- The Linux probe has not been run.
