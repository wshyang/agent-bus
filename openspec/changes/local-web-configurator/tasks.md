# Tasks

Planning-only change: no implementation in this change. Tasks below are the
execution checklist for the follow-up implementation efforts, sequenced
Phase 1 → Phase 2. All paths/flags verified against `main @ bde8a45`.

## 1. Phase 1 — UI Skeleton (tools/agent-bus-ui/, zero core changes)
- [ ] 1.1 Create `tools/agent-bus-ui/server.py`: stdlib `ThreadingHTTPServer` bound to hard-coded `127.0.0.1` (`--port` only, default 8777), per-launch `secrets.token_urlsafe(32)` printed once in the launch URL fragment; `Host`/`Origin` validation; token header check on all `/api/*`; CSP + `nosniff` headers; static serving from `tools/agent-bus-ui/static/`.
- [ ] 1.2 Implement bus-root resolution mirroring `src/agent_bus/paths.py:bus_root` (`$AGENT_BUS_DIR` else `/tmp/agent-bus-$UID`) WITHOUT importing `agent_bus`; add the startup schema guard (`PRAGMA user_version` + `PRAGMA table_info` checks for sessions/messages/board_mentions/swarm_runs/swarm_tasks/worktrees/leases/audit_events/peer_trust/project_trust/session_filters/session_health/project_leaders) that fails closed naming the first missing object.
- [ ] 1.3 Implement `GET /api/events` SSE: ~1s server-side mtime watch on `bus.db` + `-wal`/`-shm` sidecars + spools dir, emitting `{"changed": true, "seq": N}`; no client polling anywhere.
- [ ] 1.4 Ship `static/{index.html,app.js,style.css}` shell (vanilla JS, zero external references) and `tools/agent-bus-ui/README.md` documenting launch, token flow, threat model, and the "do not widen test_audit_hygiene scan roots over tools/" maintenance note.

## 2. Phase 1 — Read API (mode=ro only)
- [ ] 2.1 Endpoints: `/api/meta` (root, user_version, daemon.lock state, leaders), `/api/peers`, `/api/runs`, `/api/tasks`, `/api/worktrees`, `/api/leases` — all project-scoped, all via fresh `mode=ro` connections.
- [ ] 2.2 `/api/attention`: dead-holder query (`status IN ('stopped','offline')` + unacked `task.assign`), unacked `decision.needed`, `blocked` swarm tasks, `session_health.stalled_since`, missing `project_trust` — each linking to its evidence list.
- [ ] 2.3 Inspector endpoints: per-session messages + unacked backlog (incl. `board_mentions`), `/api/audit` timeline from `audit_events`, `/api/filters` + trust views (`session_filters`, `peer_trust`, `project_trust` — read-only).
- [ ] 2.4 Guarded artifact preview `/api/artifact`: resolved-path-inside-`<bus_root>/artifacts/` enforcement, extension allowlist, 2 MiB preview cap, attachment fallback, traversal/symlink rejection.
- [ ] 2.5 Frontend panels: project switcher, Needs Attention banner, peer cards (offline/off/subagent de-emphasized), swarm containment canvas (run/tasks/worktrees/leases — no fabricated dependency edges), node inspector drawer.

## 3. Phase 1 — Write Path via Existing CLI Only
- [ ] 3.1 Central `run_cli(argv)` helper: `subprocess.run(shell=False, timeout=30, capture_output=True)`, global `--bus-dir <root>` + `--json`, scrubbed env (strip `PI_SESSION_ID`, `CLAUDE_CODE_SESSION_ID`, `ANTIGRAVITY_CONVERSATION_ID`, `OPENCODE_SESSION_ID`, `AGENT_BUS_SESSION_ID`, `AGENT_BUS_HARNESS`, `AGENT_BUS_NATIVE_SESSION_ID`), `cwd` = repo root derived from `server.py` location, exit-code + output-excerpt surfacing.
- [ ] 3.2 Actions (each behind an argv-displaying confirm dialog): `--session <peer> listen <mode>`; `block add|remove <pattern> --for <peer>`; `allowlist set|add|remove|off --for <peer>`; `trust project <slug> [--revoke]`; `daemon start|stop`; `gc` dry-run preview → confirmed real run. Explicitly NOT wired: peer `trust add|deny|revoke`, `gc --reap-hung`, `gc --prune-targets`, any harness spawning.
- [ ] 3.3 Tests in `tools/agent-bus-ui/tests/` (stdlib unittest, fake `agent-bus` stub binary on PATH recording argv/env): loopback-only bind, token required/rotated, Host/Origin rejection, schema-guard fail-closed (temp DB missing a table), artifact traversal rejection, env scrubbing before CLI calls, exact argv per action, non-zero CLI exit surfaced (no masked success).
- [ ] 3.4 Static audits as tests: no `http://`/`https://` external refs in `static/` (loopback origin excepted); no `shell=True`/`eval`/`exec`/`os.system` in `tools/agent-bus-ui/**/*.py`; server connection factory is `mode=ro`-only (grep-asserted).

## 4. Phase 1 — Verification & Docs
- [ ] 4.1 Run `pytest tests/test_audit_hygiene.py` — must pass **unmodified**; run full repo suite to prove zero core regression; `grep -rn "socket\|http" src/agent_bus/` stays empty of imports.
- [ ] 4.2 Manual smoke on a scratch bus (`AGENT_BUS_DIR=$(mktemp -d)`): register fixture peers via CLI, open UI, verify switcher/attention/peers/canvas/inspector, toggle a fixture peer's `listen_mode`, grant/revoke `trust project`, `gc --dry-run` preview, daemon start/stop round-trip.
- [ ] 4.3 Add a short "optional local UI" pointer in repo `README.md`; cross-link from `skills/agent-bus/SKILL.md` only if operator workflow changes (expected: no).

## 5. Phase 2 — Core Dependency Storage (gated on Phase 1 acceptance)
- [ ] 5.1 `src/agent_bus/db.py`: add `swarm_tasks.depends_on_json TEXT NOT NULL DEFAULT '[]'` to `SCHEMA_SQL` **and** guarded `_migrate_v9_to_v10`; bump `SCHEMA_VERSION` 9 → 10 (`PRAGMA user_version`).
- [ ] 5.2 `src/agent_bus/ledger.py:add_task(..., depends_on=None)`: store task-id arrays, reject unknown ids and cycles inside the existing `immediate_tx`; `src/agent_bus/cli.py`: `tasks add --depends-on <task_id>` (repeatable).
- [ ] 5.3 Backend tests for migration (v9 DB upgrades, data preserved), cycle rejection, unknown-id rejection, Phase-1-UI named-column reads against v10 DB.

## 6. Phase 2 — Builder & Dispatch UI
- [ ] 6.1 Plan form/DAG editor over `swarm init` + `tasks add … --depends-on …` with live-session owner/verifier pickers and pre-submit reference validation; argv preview before persist.
- [ ] 6.2 Dispatch flow: `post` `#roster` with exact `--mention` session ids (never `--allow-unregistered-mentions`), then per-node `send --kind task.assign --require-model/--verifier/--epoch/--idempotency-key <run/task/seq>`, `tasks update` linkage; double-submit safety via idempotency keys; per-node `RECIPIENT_OFFLINE` reporting without `--allow-offline` unless explicitly overridden.
- [ ] 6.3 Per-node Reassign (`tasks update --owner` + `cancel <linked_message_id>` + fresh send) and Retry (fresh send, bumped seq) with argv-confirm dialogs.
- [ ] 6.4 Tests: builder→ledger round-trip on a scratch bus, cycle refusal surfaced in UI, dispatch double-click produces one assignment, offline-owner batch behavior, reassign cancels stale message.
- [ ] 6.5 `openspec validate local-web-configurator --strict` clean after archiving Phase 1; then archive `local-web-configurator` capability into `openspec/specs/` per repo process.
