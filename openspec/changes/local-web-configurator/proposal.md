# Proposal

## Why

The owner watched Martí Blanes's **Harness Fleet** (`GIFO14/harness-fleet`) demo and wants an equivalent **local web configurator & mission control** for `agent-bus`, adapted to `agent-bus`'s peer-to-peer model of **live interactive sessions** (`agy`, `claude`, `pi`, `opencode`) rather than top-down headless process spawning.

Today every fleet question — which peers are actually live, who holds unacked work, which `stopped` session still owns a `task.assign`, what trust/filter state a peer has, whether the daemon is running — requires separate CLI calls (`peers`, `inbox`, `monitor`, `status`, `board`, `trust list`, …) and, in the 2026-12-11 AAI3 swarm investigation, several findings (468 registered sessions with ~455 dead, a Tier-2 reviewer that died on arrival holding its assignment, phantom-idle peers) were only discoverable by querying `bus.db` directly. A single local dashboard makes this state visible at a glance and puts the safe configuration knobs behind explicit human confirmation.

This change is **planning-only**: it specifies the design and contract; implementation follows in later changes.

## What Changes

- **Phase 1 (MVP — Live Mission Control + Configurator), capability `local-web-configurator`:**
  - A strictly optional companion web UI living **outside** `src/agent_bus/` at `tools/agent-bus-ui/` (pure Python 3 stdlib `http.server`, zero-build static HTML/CSS/vanilla JS, 100% offline), launched manually by the human (`python3 tools/agent-bus-ui/server.py`). `src/agent_bus/` keeps zero `socket`/`http` imports and `tests/test_audit_hygiene.py` stays 100% green (its AST scan roots are `src/agent_bus/**`, `adapters/**.py`, `bin/agent-bus`, `bin/skill-manager` — `tools/` is outside those roots by design).
  - **Strict local security:** binds only `127.0.0.1:<port>` (never `0.0.0.0`), per-launch random bearer token, `Host`/`Origin` validation, same-origin-only CSP, zero external CDN/network calls, zero `shell=True`/`eval`/`exec`.
  - **Read path:** opens `<bus_root>/bus.db` (`$AGENT_BUS_DIR` else `/tmp/agent-bus-$UID`, per `src/agent_bus/paths.py:bus_root`) in SQLite `mode=ro`, with a startup schema guard (`PRAGMA user_version` + required tables/columns). Live updates via Server-Sent Events driven by server-side `bus.db`/spool mtime watching — zero client polling.
  - **Write/config path:** every mutation invokes the existing `agent-bus` CLI via `subprocess.run(argv, shell=False)` with a scrubbed environment (harness-session env keys removed so the CLI resolves the `human:<user>` fallback from `src/agent_bus/identity.py` and human-only gates in `src/agent_bus/trust.py:_require_human_only` apply), an explicit `--bus-dir <root>`, and `--json` where supported. No direct SQL writes, ever.
  - **Views:** Project & Fleet Switcher + **Needs Attention** banner; interactive Peer & Swarm DAG canvas (peer cards + `swarm_runs`/`swarm_tasks`/`worktrees`/`leases`); Node Inspector drawer (messages, guarded read-only artifact preview, `audit_events` timeline, unacked backlog); live configurator controls (`listen_mode` toggle, `block`/`allowlist` filter editing via the existing `--for` override, `trust project` grant/revoke, `daemon start|stop|status`, `gc` cleanup with dry-run first).
- **Phase 2 (Visual Swarm Plan & Dispatch Builder), capability `swarm-plan-dispatch-builder`:** a form/DAG editor (`depends_on`, target harness/role/model, worktree, expected artifact, T1/T2 verifier targets) that persists via `swarm init` / `tasks add`, posts `#roster`, and dispatches `task.assign` through the existing CLI, with per-node Reassign/Retry. Phase 2 depends on **one small core schema addition** that does not exist at `main @ bde8a45` (verified: `swarm_tasks` has no dependency column and `depends_on` appears nowhere in `src/agent_bus/`): `swarm_tasks.depends_on_json` (schema v10, `SCHEMA_SQL` + guarded migration) plus a `tasks add --depends-on` flag. Phase 2 implementation is gated on Phase 1 acceptance and ships as its own follow-up tasks.
- **Explicit non-goals (v1):** headless subprocess spawning of `pi`/`claude`/`codex` (interactive multi-harness peers stay first-class); remote/LAN/multi-user access; any networking import inside `src/agent_bus/`; direct DB writes from the UI; peer-to-peer `peer_trust` decisions forged by the console (Phase 1 shows `peer_trust` read-only; only the human-native `project_trust` grant/revoke is actionable).

## Capabilities

### New Capabilities
- `local-web-configurator`: Optional local-only web mission control — loopback-bound stdlib HTTP + SSE server outside `src/agent_bus/`, read-only SQLite data path with schema guard, CLI-only write path under human identity, project/fleet switcher, Needs Attention, peer/swarm canvas, node inspector, and live configuration controls.
- `swarm-plan-dispatch-builder` (Phase 2): Visual swarm plan authoring and dispatch — DAG form over `swarm_runs`/`swarm_tasks` (new `depends_on_json`), `#roster` board post, `task.assign` dispatch with model/verifier targets, and per-node Reassign/Retry via existing CLI verbs.

### Modified Capabilities
<!-- None in Phase 1: no `src/agent_bus/` behavior changes. Phase 2 adds one column + one CLI flag (see design.md §Phase 2). -->

## Impact

- Phase 1 files (all new): `tools/agent-bus-ui/server.py`, `tools/agent-bus-ui/static/{index.html,app.js,style.css}`, `tools/agent-bus-ui/tests/`, `tools/agent-bus-ui/README.md`.
- Phase 1 core impact: **zero** — no changes to `src/agent_bus/`, `adapters/`, `bin/`, or `tests/test_audit_hygiene.py`. Verified against `main @ bde8a45` (`SCHEMA_VERSION = 9` in `src/agent_bus/db.py`).
- Phase 2 core impact (follow-up, gated): `src/agent_bus/db.py` schema v9 → v10 (`swarm_tasks.depends_on_json` in both `SCHEMA_SQL` and `_migrate_v9_to_v10`), `src/agent_bus/ledger.py:add_task`, `src/agent_bus/cli.py` `tasks add --depends-on`.
- Docs: `tools/agent-bus-ui/README.md` (launch/security model); a pointer from `README.md` optional-tooling section at implementation time.
- Inspiration: Harness Fleet (`GIFO14/harness-fleet`) — visual fleet configurator/mission-control concept, re-targeted at live interactive peers instead of spawned headless workers.
