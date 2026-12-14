# Proposal

## Why

Phase 1 (`local-web-configurator`, now present at `tools/agent-bus-ui/`) made the
fleet visible and its safe knobs clickable, but its swarm canvas is
**containment-only** (run → tasks) by design: at `main @ bde8a45` there was no
dependency storage — `swarm_tasks` had no dependency column and `depends_on`
appeared nowhere in `src/agent_bus/` — so no plan edges could be drawn or
enforced. That precondition is still true on this branch
(`pi/pi-fleet-model-switch`): `src/agent_bus/db.py:229-253` defines
`swarm_tasks` with no dependency column, and `grep -rn depends_on
src/agent_bus/` is still empty.

Planning a multi-lane swarm today therefore means hand-sequencing CLI verbs in
the right order (`swarm init`, repeated `tasks add`, a `[#roster]` board post,
one `send --kind task.assign` per lane) with the order, verifier pins, and
worktree pins held only in the operator's head — exactly the unpinned-seam
failure mode `skills/agent-bus/SKILL.md` §10.2 warns about. This Phase 2 change
makes the plan itself durable and dispatchable: **dependency storage in the
ledger + a Builder view in the existing local UI whose Dispatch action sends
only tasks whose dependencies are done**, manually, through the existing CLI.

## What Changes

- **Core slice (schema v14):**
  - `SCHEMA_VERSION` 13 → 14 in `src/agent_bus/db.py`; `swarm_tasks` gains
    `depends_on_json TEXT NOT NULL DEFAULT '[]'` (JSON array of task ids) in
    `SCHEMA_SQL` plus a guarded `_migrate_v13_to_v14` following the existing
    `_migrate_v12_to_v13` pattern (column check via `_table_columns`, registered
    in `MIGRATIONS`). No `swarm_runs` schema change.
  - `ledger.add_task(..., depends_on=[...])` (`src/agent_bus/ledger.py`):
    validates every dependency exists **in the same run**, rejects self-deps,
    rejects cycles (DFS over the run's graph), stores the normalized JSON.
    Default (`None`) is byte-identical to today; existing callers and the
    `sync_tasks_on_fanout` / wave-review insert paths keep working via the
    column default `'[]'`.
  - CLI: `tasks add --depends-on <id>[,<id>]` (repeatable flag also accepted);
    `tasks list` shows deps in text lines and as a parsed `depends_on` list in
    `--json` output.
- **UI slice (`tools/agent-bus-ui/` only — write path and security gate
  unchanged):**
  - New **Builder view**: create task (title; target harness/role/model;
    worktree; expected artifact; depends-on multi-select from the run's
    existing tasks; T1/T2 verifier targets), per-node **Dispatch**,
    **Retry**, **Reassign**.
  - Dispatch = one `[#roster]` board post (`post`) followed by per-task
    `send --kind task.assign --require-model <model> --verifier <T1>
    --idempotency-key builder:<task_id>:<updated_at>`, sent **only** for tasks
    whose dependencies are all in state `done` (re-checked server-side before
    anything is sent). Every mutation runs through the existing CLI-subprocess
    path (`run_cli`, inherited unmodified environment); the refuse-to-start
    agent-env gate, loopback bind, token, `mode=ro` reads, and
    `textContent`-only rendering are unchanged. `src/agent_bus/` gains zero
    networking imports.
  - Retry/Reassign use existing verbs only: `tasks update <id> --state
    pending` (then Dispatch again) and `tasks update <id> --owner <ref>`.
- **Tests & docs (at implementation time):** core tests for migration/ledger/
  CLI in a new `tests/test_swarm_dependencies.py`; UI tests (argv-exact via the
  existing stub-binary pattern, dispatch gating, schema guard) in
  `tools/agent-bus-ui/tests/`; docs in `tools/agent-bus-ui/README.md` and a
  pointer in `skills/agent-bus/SKILL.md`.

## Capabilities

### New Capabilities
- `swarm-plan-dispatch-builder`: Durable swarm plan dependencies (schema v14
  `swarm_tasks.depends_on_json`, cycle-checked `ledger.add_task`,
  `tasks add --depends-on`) plus a Builder view in the local web UI that
  creates plan tasks, shows dependency readiness, and manually dispatches
  dependency-ready tasks via a `[#roster]` post + idempotent `task.assign`
  sends through the existing CLI — with per-node Retry/Reassign on existing
  verbs.

### Modified Capabilities
<!-- None: no existing capability's spec text changes. The Phase 1
`local-web-configurator` invariants (loopback/token/host checks, mode=ro
reads, CLI-only writes, refuse-to-start gate, textContent rendering) are
reused unchanged; the builder is specified as the new capability above. -->

## Impact

- Core files (implementation change): `src/agent_bus/db.py` (v14 migration),
  `src/agent_bus/ledger.py` (`add_task` validation), `src/agent_bus/cli.py`
  (`tasks add --depends-on`, `tasks list` deps display).
- UI files: `tools/agent-bus-ui/server.py` (builder/dispatch endpoints,
  `REQUIRED_SCHEMA` + `swarm_tasks.depends_on_json`, `/api/tasks` dep parsing),
  `tools/agent-bus-ui/static/{index.html,app.js,style.css}` (Builder view).
- Tests/docs: `tests/test_swarm_dependencies.py` (new),
  `tools/agent-bus-ui/tests/test_ui.py` (additions),
  `tools/agent-bus-ui/README.md`, `skills/agent-bus/SKILL.md` (pointer).
- **Branch/version divergence (merge-later risk):** Phase 1 docs anticipated
  "schema v10" against old `main`; on this branch v13 is already taken by
  `swarm-finding-03-pi-child-usage-logging`, so this change targets **v14**.
  `swarm-finding-02`'s spec also anticipates its column landing at "v14+" —
  whichever change merges second renumbers its migration (see design.md).
  Rollback of the schema step alone: the column is inert for older builds
  (reads are by named column; `open_db` refuses DBs newer than its
  `SCHEMA_VERSION`, so downgrade means staying on the pre-v14 build's DB copy).

### Out of scope

- Headless spawning of harness CLIs; remote/LAN/multi-user access; any
  networking import inside `src/agent_bus/`.
- Auto-dispatch when a dependency completes — Dispatch is a manual button
  only, server-rechecked at click time.
- Editing the `swarm_runs` schema; adding any `swarm_tasks` column besides
  `depends_on_json`; editing a task's dependencies after creation
  (`update_task` unchanged).
- Direct SQL writes from the UI (reads stay `mode=ro`; writes stay CLI
  subprocesses); a `linked_message_id` linking verb (builder dispatch does not
  auto-link — see design.md "Known limitation").
