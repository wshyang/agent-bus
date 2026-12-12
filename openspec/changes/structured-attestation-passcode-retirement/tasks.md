# Tasks (retroactive — code shipped 2026-12-12; only verification + doc annotation remain)

## 1. Structured Attestation (v11, shipped)
- [x] 1.1 Adapter-minted single-use tokens bound to op + recipient + body hash; TTL 10s; atomic consumption.
- [x] 1.2 `attest mint` direct-child gate (`ppid == owner pid` + incarnation alive); shells/subagent descendants refused.
- [x] 1.3 Send-time sender snapshot + `token_ok` + `evidence_class` (`structured|attested`) stored per message.

## 2. Passcode Retirement (v12, shipped)
- [x] 2.1 Schema v12 migration drops `passcodes` table (`src/agent_bus/db.py:729-733`); legacy columns retained always-NULL.
- [x] 2.2 No `passcode` subcommand / `AGENT_BUS_PASSCODE`; stale transcript references inert.
- [x] 2.3 Proof dropped on claim/handoff/reclaim/leader-adopt reassignment.

## 3. Verification & Documentation (open)
- [x] 3.1 Run `tests/test_attest_v11.py` green and record the run (date, count) in the change PR/commit. (2026-12-13: combined run with test_spools_and_wait — 19 tests OK, 46.9s.)
- [ ] 3.2 Execute the queued FINAL doc task (`.agent-bus/handoff/openspec-audit/queue-superseded-doc-updates.md`): annotate superseded `peer-trust` tasks.md lines (8, 12, 13, 20, 23) as SUPERSEDED by this change with evidence.
