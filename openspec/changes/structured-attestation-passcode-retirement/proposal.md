# Proposal (retroactive)

## Why

This change **retroactively specs behavior already shipped on 2026-12-12 without an OpenSpec proposal** (finding from pi session `01a26a3a`, mined 2026-12-13): schema v11 added structured single-use attestation tokens (commit `4aa5e7e`, 13 files, zero `openspec/` files) and schema v12 then removed the passcode system entirely (commit `417fc0d`, 12 files, zero `openspec/` files). The older `peer-trust` change still specs the superseded passcode design (`peer-trust/proposal.md:1` "PID attestation + passcodes"). The shipped design is sound — nothing to remember, generate, or type — what was missing is the spec record and the supersession link. This change creates that record; the queued doc task annotates the superseded `peer-trust` lines.

## What Changes

- **Structured attestation (v11):** where the harness adapter supports it, a send/grant carries a single-use token minted by the adapter's own process, bound to the exact op (recipient + kind + body hash, or trust recipient + sender + decision), TTL 10s, consumed atomically. `attest mint` refuses unless the CLI is a direct child of the registered session owner process (`ppid == owner pid` + incarnation alive).
- **Passcode retirement (v12):** `SCHEMA_VERSION = 12` (`src/agent_bus/db.py:16`); migration drops the `passcodes` table (`db.py:729-733`); `passcode_ok` / `passcode_generation` columns stay, always NULL on new rows. No `passcode` subcommand, no `AGENT_BUS_PASSCODE`.
- **Evidence classes:** sends store a sender snapshot (pid, pid_start, role, project) + `token_ok` + `evidence_class` (`structured|attested`). `trusted` requires a matching snapshot tuple plus an incarnation-bound grant; reassignment drops all proof.
- **Supersession:** this change supersedes the passcode-generation, pinned-passcode, and first-contact parts of `peer-trust` (tasks 8, 12, 13, 20, 23 as assessed SUPERSEDED in the 2026-12-13 openspec audit, `.agent-bus/handoff/openspec-audit/step2-results.jsonl`).

## Capabilities

### New Capabilities
- `structured-attestation`: adapter-minted single-use tokens bound to op + recipient + body, snapshot-based evidence classes, and passcode retirement.

### Modified Capabilities
- `peer-trust` (in `openspec/changes/peer-trust/`): passcode sub-requirements superseded by this change; PID+start attestation remains canonical.

## Impact

- Modules: `src/agent_bus/{db,identity,leader,liveness,messaging,trust}.py`, `src/agent_bus/cli.py` (`attest mint`), pi adapter `bus_send`/`bus_reply`/`bus_trust_confirm`, `skills/agent-bus/SKILL.md`.
- Schema: v11->v12 migration drops `passcodes` table; legacy columns retained NULL.
- Tests: `tests/test_attest_v11.py`.
- Exit codes: mint refusal and stale-token use fail closed (non-zero, nothing stored).
- Retroactive: no behavior change in this change; verification tasks only.
