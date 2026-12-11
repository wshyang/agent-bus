# Proposal

## Why

The AAI3 swarm investigation (2026-12-11, findings F1–F10) showed the bus itself is
blind to three operational failures: a reviewer registered from the wrong directory
died on arrival and its unacked task vanished from every stall check (F1); the
swarm ledger drifted from board reality with no warning (F2); and `sessions.model`
was NULL for all 468 sessions, so cross-vendor independence could not be routed or
audited (F8). Monitor/peers output is also drowned by subagent/offline noise (F7),
and several protocol duties converged by agy+claude live only in chat (P2).

## What Changes

- **F1 — register cwd warnings + stopped-unacked alert (P0):**
  - `register` computes non-blocking cwd warnings (unreadable cwd; cwd with no git
    root; cwd whose repo root differs from live project peers'), returned in the
    register result and printed to stderr by the CLI. Registration always succeeds.
  - `monitor` gains a `STOPPED_UNACKED_TASK` check: a `task.assign` in state
    `queued`/`delivered` past the ack threshold whose recipient is
    `stopped`/`offline` (including died-before-fetch)
    (the existing `UNACKED_DELIVERY` check only fires for live recipients).
- **F8 — harness-reported `--model` at registration + visibility (P0):**
  - Adapters populate `sessions.model` from the cheapest verified source:
    pi live `ctx.model`, claude env/opportunistic hook payload, agy/opencode env
    (existing paths retained, documented). Model changes over `listen` keep working.
  - `peers` already prints `model=` per row; `monitor` gains an aggregate
    harness→models diversity line/key (additive, only when any model is recorded).
- **F7 — default peers/monitor noise filtering (P1):**
  - Verified at base: default `peers` already excludes offline and
    `role=subagent` rows (`--all` restores them) — pin with tests, no behavior change.
  - `monitor`'s internal session set excludes `role=subagent` rows so ephemeral
    subagent registrations cannot suppress or create stall evidence. DB rows unchanged.
- **F2 — swarm-ledger drift warning (P1):** `monitor` warns `SWARM_LEDGER_DRIFT` when
  an active `swarm_runs` row's tasks are all `pending` while a worker-authored board
  post at/after the run's creation starts its subject with `LANDED` or `VERIFIED`
  (subject-anchored match; quoted/protocol text excluded). Warning only — no
  board-verb state-machine parser, no automatic task transitions.
- **F6 — `session_health.last_turn_at`: deferred (P1, conditional):** assessed in
  `design.md` and explicitly deferred with a revisit trigger. No column, no schema bump.
- **P2 — SKILL.md/protocol hygiene (zero new tables):** sprint-start checklist
  (`trust project` once per sprint, F10), leader claim + fresh checkpoint before
  `#roster` (F3), `APPROVED-T2` id or waiver before `LANDED` (F1), ledger-update duty
  (F2), `--compact`/rotation between waves (F7), `#seams` + shim-strip checklist (F9).

## Capabilities

### New Capabilities
- `swarm-observability-and-hygiene`: register cwd warnings, stopped-recipient
  unacked-task stall alert, ledger-drift warning, subagent-noise filtering in
  monitor evidence, harness-reported model visibility in peers/monitor, and the
  converged operator protocol checklist in SKILL.md.

### Modified Capabilities
<!-- None: openspec/specs/ has no main specs yet. -->

## Impact

- Base: `main @ bde8a45` (schema v9). **No schema bump** in this change: cwd
  warnings are computed, not stored; model visibility reuses `sessions.model`;
  monitor checks are queries over existing `messages`/`swarm_*`/`sessions` rows.
  (If `last_turn_at` is ever added it must sequence after
  `pi-fleet-model-switch` claims v10.)
- Modules: `src/agent_bus/messaging.py` (`register_session`, `list_peers` pinning),
  `src/agent_bus/monitor.py` (checks #6/#7 + subagent exclusion),
  `src/agent_bus/cli.py` (register stderr warnings, monitor diversity line),
  `src/agent_bus/paths.py` reuse (`detect_repo_root`), adapters
  (`pi/index.ts`, `claude/hooks/session-hook.py`; agy/opencode env paths verified),
  `skills/agent-bus/SKILL.md`, `README.md`, tests.
- Standing invariants hold: pure stdlib, no network/socket imports, `BEGIN
  IMMEDIATE` transactions, `tests/test_audit_hygiene.py` green.
