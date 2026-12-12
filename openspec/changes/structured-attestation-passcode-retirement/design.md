# Design (retroactive — shipped 2026-12-12, commits 4aa5e7e / 417fc0d)

## Context

The `peer-trust` design authenticated peers with generated passcodes: a human had to ferry a code from one session to another before trust. In practice the passcode added friction without adding proof beyond what the process tree already showed, and pi sessions made it worse by generating "pinned" codes ad hoc. Schema v11/v12 replaced it with pure process attestation.

## Decisions

1. **PID + process-start snapshot is the root of trust.** Every send stores `(pid, pid_start, role, project)`; a receiver compares the snapshot tuple against the sender's current registration. A changed incarnation renders `attested` with `incarnation_changed`, never silently `trusted`.
2. **Structured tokens where the adapter can mint (v11).** pi's adapter mints a single-use token bound to recipient + kind + body hash (or trust recipient + sender + decision), TTL 10s, consumed atomically in the send/grant transaction. The model never sees or types a token. Harnesses without minting authenticate by snapshot alone (`evidence_class=attested`); a structured token upgrades to `structured`.
3. **Minting requires direct parentage.** `attest mint` refuses unless the CLI is a direct child of the registered owner process (`ppid == owner pid`, incarnation alive) — a shell or subagent descendant cannot mint.
4. **Passcodes deleted, not deprecated (v12).** Migration drops the `passcodes` table (`db.py:729-733`); `messages.passcode_ok` and `peer_trust.passcode_generation` columns remain always-NULL for backward read compatibility. No `passcode` subcommand, no env var.
5. **Proof never transfers.** Claim/handoff/reclaim/leader-adopt reassignment drops snapshot and token proof, so a new owner of a slot inherits no trust evidence from the previous incarnation.
6. **Fail-closed fallbacks differ by op.** Plain sends fall back to unattested snapshot-only when minting fails; `bus_trust_confirm` never falls back and additionally requires interactive UI confirmation.

## Evidence

- `src/agent_bus/db.py:16` `SCHEMA_VERSION = 12`; `:729-733` passcode table drop.
- `tests/test_attest_v11.py` covers token binding, TTL, direct-child minting, evidence classes.
- `git show --stat 4aa5e7e` (v11, 13 files, 0 openspec files) and `417fc0d` (v12, 12 files, 0 openspec files).
- Supersession assessment: `.agent-bus/handoff/openspec-audit/step2-results.jsonl` (peer-trust:8,12,13,20,23 SUPERSEDED).
- Provenance: pi session `01a26a3a` audit (Dec 12 episode #2).
