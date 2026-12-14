# Survey peer-credential options on target Linux and macOS
Type: research
Status: resolved
Blocked by: none

## Question
Facts for the attestation helper: SO_PEERCRED and SO_PEERPIDFD availability by kernel version, likely target kernel versions, macOS LOCAL_PEERPID/LOCAL_PEERCRED; whether Node 24 can pass an accepted net.Socket as a child stdio fd; cost of python3 vs static C helper vs native addon per accept.

## Answer
- SO_PEERCRED is a connect-time snapshot, available on all Linux kernels; pid 0 means the peer is in another pid namespace (reject). SO_PEERPIDFD needs Linux >= 6.5 (commit 7b26952a91cf), so it is missing on Debian 12, Ubuntu 22.04 GA and RHEL 8; use it opportunistically only.
- macOS: SOL_LOCAL=0, LOCAL_PEERPID=2, LOCAL_PEEREPID=3, LOCAL_PEERCRED=1 (no pid), no pidfd equivalent.
- Node 24 can pass an accepted net.Socket as child fd 3 (documented, and probed on macOS: 30/30 pids matched). Node has no built-in peer-cred API.
- Cost on macOS per accept: python3 -I about 43 ms, C helper about 8 ms, native addon microseconds (estimate). The C helper and addon need a build or a prebuilt binary, the Python helper needs python3 on the host. Run once per connection.
- Linux was not probed; RHEL 9 backport status is unverified.

Details: [research/peercred-helper-options.md](../research/peercred-helper-options.md)
