# Choose the attestation helper build
Type: grilling
Status: resolved
Blocked by: 05

## Question
python3 stdlib vs static C helper vs native addon for kernel peer pid at accept; prefer SO_PEERPIDFD when available? How is the helper shipped under the no-build/zod-only rules?

## Answer
Decided with the owner 2026-12-14 (inputs: peer-credential research).
- Tiny static C helper (~40 lines), source committed, prebuilt linux-x64 and darwin-arm64 binaries checked in with SHA256 checksums, rebuilt reproducibly by one documented command. Accepted socket passed as fd 3; helper uses SO_PEERPIDFD when available, else SO_PEERCRED (Linux) / LOCAL_PEERPID (macOS); pid 0 rejected; result bound to the principal with start-time re-verify.
- Rejected: python3 helper (against the A5 no-Python spirit, 43ms), native addon (node-gyp, crash takes the daemon, hardest to audit), compile-on-host (needs a compiler, fragile install).
