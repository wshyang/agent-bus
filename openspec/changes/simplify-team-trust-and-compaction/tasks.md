# Tasks

## 1. Schema & Project Trust
- [ ] 1.1 Bump `SCHEMA_VERSION` 6 → 7 in `src/agent_bus/db.py`, adding `project_trust(project, granted_by, granted_at)` and `sessions.auto_compact INTEGER NOT NULL DEFAULT 0`.
- [ ] 1.2 Implement `trust_project_set` / `list_project_trust` and `HUMAN_ONLY` guard in `src/agent_bus/trust.py`, plus `trust=project` delivery evaluation (requiring `sender_verified == 1`, same project, `role != "subagent"`, and respecting per-peer `deny` overrides).
- [ ] 1.3 Update `src/agent_bus/firewall.py` to accept `trust="project"` in nonced `[agent-bus trusted-message ...]` framing.
- [ ] 1.4 Add `agent-bus trust project <slug> [--revoke]` and show active project trust in `agent-bus trust list` / `status` in `src/agent_bus/cli.py`.

## 2. Session-Level Auto-Compact
- [ ] 2.1 Add `auto_compact` flag (`--auto-compact` / `--no-auto-compact`) to `register` and `listen` in `src/agent_bus/cli.py` and `src/agent_bus/messaging.py`, rejecting unsupported harnesses with `COMPACT_UNSUPPORTED`.
- [ ] 2.2 Update `reply_message` in `src/agent_bus/messaging.py` to trigger `post_action: "compact"` when `kind == "task.result"` and either `parent["compact_after"]` or sender `sessions.auto_compact` is set.
- [ ] 2.3 Update `adapters/pi/index.ts` to support `AGENT_BUS_AUTO_COMPACT=1` and `/bus-compact [on|off]`.

## 3. Docs & Verification
- [ ] 3.1 Document `agent-bus trust project <slug>`, `--auto-compact`, and a concise multi-harness team bootstrap recipe (aliases/queues + project trust + auto-compact) in `skills/agent-bus/SKILL.md`.
- [ ] 3.2 Add unit tests for: human-only `trust project` grant/revoke, agent `HUMAN_ONLY` rejection, `trust=project` framing for attested vs unattested vs denied vs subagent senders, `sessions.auto_compact` triggering compact on `task.result`, and `COMPACT_UNSUPPORTED` on `agy`.
- [ ] 3.3 Run `pytest` including `tests/test_audit_hygiene.py`.
