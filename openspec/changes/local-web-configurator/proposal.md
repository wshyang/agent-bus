# Proposal

## Why

The owner watched Martí Blanes's **Harness Fleet** (`GIFO14/harness-fleet`) demo and wants an equivalent **local web configurator & mission control** for `agent-bus`, adapted to `agent-bus`'s peer-to-peer model of **live interactive sessions** (`agy`, `claude`, `pi`, `opencode`) rather than top-down headless process spawning.

Today every fleet question — which peers are actually live, who holds unacked work, which `stopped` session still owns a `task.assign`, what trust/filter state a peer has, whether the daemon is running — requires separate CLI calls (`peers`, `inbox`, `monitor`, `status`, `board`, `trust list`, …) and, in the 2026-12-11 AAI3 swarm investigation, several findings (468 registered sessions with ~455 dead, a Tier-2 reviewer that died on arrival holding its assignment, phantom-idle peers) were only discoverable by querying `bus.db` directly. A single local dashboard makes this state visible at a glance and puts the safe configuration knobs behind explicit human confirmation.

This change is **planning-only**: it specifies the design and contract; implementation follows in later changes.

## What Changes

- **Phase 1 (MVP — Live Mission Control + Configurator), capability `local-web-configurator`:**
  - A strictly optional companion web UI living **outside** `src/agent_bus/` at `tools/agent-bus-ui/` (pure Python 3 stdlib `http.server`, zero-build static HTML/CSS/vanilla JS, 100% offline), launched manually by the human (`python3 tools/agent-bus-ui/server.py`). `src/agent_bus/` keeps zero `socket`/`http` imports and `tests/test_audit_hygiene.py` stays 100% green (its AST scan roots are `src/agent_bus/**`, `adapters/**.py`, `bin/agent-bus`, `bin/skill-manager` — `tools/` is outside those roots by design).
  - **Strict local security:** binds only `127.0.0.1:<port>` (never `0.0.0.0`), per-launch random bearer token, `Host`/`Origin` validation, same-origin-only CSP, zero external CDN/network calls, zero `shell=True`/`eval`/`exec`.
  - **Read path:** verb-first — existing CLI verbs with `--json` (`peers`, `monitor`, `escalations`, `board`, `status`, trust/filter/daemon-status lists) wherever a verb exists, and direct SQLite `mode=ro` reads only for genuine gaps (swarm canvas, `audit_events` timeline, inspector backlog) behind a startup schema guard (`PRAGMA user_version` + gap tables/columns, fail closed). Live updates via fetch-streamed SSE driven by server-side `bus.db`/spool mtime watching — zero client polling.
  - **Write/config path:** every mutation invokes the existing `agent-bus` CLI via `subprocess.run(argv, shell=False)` with the server environment inherited unmodified — the server **refuses to start** under any harness/agent env key or non-TTY stdin (never scrubs: scrubbing would ship a bypass of `src/agent_bus/trust.py:_require_human_only`), so the CLI naturally resolves the `human:<user>` fallback from `src/agent_bus/identity.py` — plus an explicit `--bus-dir <root>` and `--json` where supported. No direct SQL writes, ever. All bus-derived strings render via `textContent` only (no `innerHTML` sinks).
  - **Views:** Project & Fleet Switcher + **Needs Attention** banner (findings inherited from `agent-bus monitor --json`, not reimplemented); interactive Peer & Swarm DAG canvas (peer cards + `swarm_runs`/`swarm_tasks`/`worktrees`/`leases`); Node Inspector drawer (messages, guarded read-only artifact preview, `audit_events` timeline, unacked backlog); live configurator controls (`listen_mode` toggle, `block`/`allowlist` filter editing via the existing `--for` override, `trust project` grant/revoke, `daemon start|stop|status`, `gc` cleanup (dry-run counts shown in the confirm dialog before the real run)).
- **Future / Phase 2 (separate OpenSpec change, NOT in scope here):** a visual Swarm Plan & Dispatch Builder (DAG editor with `depends_on`, target harness/role/model, worktree, expected artifact, T1/T2 verifier targets; `#roster` post + `task.assign` dispatch; per-node Reassign/Retry). It is recorded as a one-paragraph pointer in `design.md` §Future only. Verified precondition for that future change: no dependency storage exists at `main @ bde8a45` (`swarm_tasks` has no dependency column; `depends_on` appears nowhere in `src/agent_bus/`), so it will need its own schema/CLI design (e.g. `depends_on_json` schema v10 + `tasks add --depends-on`) — deliberately excluded here so Phase 1 stays 100% additive with zero `src/agent_bus/` edits and zero schema bump.
- **Explicit non-goals (v1):** headless subprocess spawning of `pi`/`claude`/`codex` (interactive multi-harness peers stay first-class); remote/LAN/multi-user access; any networking import inside `src/agent_bus/`; direct DB writes from the UI; peer-to-peer `peer_trust` decisions forged by the console (Phase 1 shows `peer_trust` read-only; only the human-native `project_trust` grant/revoke is actionable).

## Capabilities

### New Capabilities
- `local-web-configurator`: Optional local-only web mission control — loopback-bound stdlib HTTP + fetch-streamed SSE server outside `src/agent_bus/`, verb-first CLI reads + `mode=ro` SQL gaps behind a schema guard, refuse-to-start human-env gate with CLI-only write path, project/fleet switcher, Needs Attention, peer/swarm canvas, node inspector, and live configuration controls.

### Modified Capabilities
<!-- None: this change is strictly Phase 1 — no `src/agent_bus/` behavior changes, no schema bump. Phase 2 (schema v10 + builder) is a separate future OpenSpec change (see design.md §Future). -->

## Impact

- Phase 1 files (all new): `tools/agent-bus-ui/server.py`, `tools/agent-bus-ui/static/{index.html,app.js,style.css}`, `tools/agent-bus-ui/tests/`, `tools/agent-bus-ui/README.md`.
- Phase 1 core impact: **zero** — no changes to `src/agent_bus/`, `adapters/`, `bin/`, or `tests/test_audit_hygiene.py`. Verified against `main @ bde8a45` (`SCHEMA_VERSION = 9` in `src/agent_bus/db.py`).
- Future Phase 2 core impact (separate change, not this one): `src/agent_bus/db.py` schema v9 → v10 (`swarm_tasks.depends_on_json`), `ledger.add_task`, `tasks add --depends-on` — scoped and reviewed in that future proposal.
- Docs: `tools/agent-bus-ui/README.md` (launch/security model); a pointer from `README.md` optional-tooling section at implementation time.
- Inspiration: Harness Fleet (`GIFO14/harness-fleet`) — visual fleet configurator/mission-control concept, re-targeted at live interactive peers instead of spawned headless workers.
