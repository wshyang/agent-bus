# Attestation helper (phase-1 task 3.1)

Tiny standalone C helper that reports the pid of the process on the other
end of an accepted Unix socket. Node has no peer-credential API, so the
daemon spawns this helper once per accepted connection (wired in task 3.2:
`src/identity.ts` spawns it, `src/wire.ts` forwards the attested pid to the
executor, and a missing/mismatched helper fails the daemon closed).

## Contract

- Spawned with the accepted socket duplicated to **fd 3** (Node:
  `stdio: ["ignore", "pipe", "pipe", acceptedSocket]`). The parent must keep
  the socket open until the helper exits; the credentials belong to the
  socket, not to whoever holds the fd.
- Success: `<pid>\n` on stdout, exit 0.
- Failure: diagnostic on stderr, nothing on stdout, exit 1.
- `pid <= 0` is rejected (pid 0 means the peer is outside our pid namespace).

Platforms: macOS uses `getsockopt(fd, SOL_LOCAL=0, LOCAL_PEERPID=2)`.
Linux source uses `SO_PEERCRED` (connect-time snapshot); the linux-x64
prebuilt is deferred, and `SO_PEERPIDFD` is deliberately not probed here — a
pidfd cannot cross to the daemon via stdout, so any pidfd use belongs to the
3.2 daemon wiring. Start-time capture/re-verification against pid reuse is
also daemon-side (task 3.2), not done by this helper.

## Build / checksum

One documented command (darwin-arm64):

```sh
helper/build.sh   # cc -O2 -Wall -Wextra -Werror, then refreshes SHA256SUMS
```

`prebuilt/attest-helper-darwin-arm64` is checked in with its SHA-256 in
`SHA256SUMS` beside it. `tests/attest-helper.test.ts` verifies the checksum
on every platform and, on macOS, spawns the helper against a real accepted
socket and checks the reported pid.

A matching checksum proves byte-integrity against `SHA256SUMS` only. It is
not provenance: it does not prove who built the binary or that its behaviour
is honest. Provenance would need a signature or a reproducible-build
attestation from a trusted builder, which this project does not claim.

## Why a checked-in binary

Ticket 13 (owner-decided 2026-12-14): rejected a python3 helper (host
dependency, ~43 ms/accept), a native addon (node-gyp, crash takes the
daemon), and compile-on-host (needs a compiler at install). A single-file C
helper with a checksummed prebuilt is the auditable middle ground; rebuild
from `attest.c` with the command above and compare `SHA256SUMS`.
