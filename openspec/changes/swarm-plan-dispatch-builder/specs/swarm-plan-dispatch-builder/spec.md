# Spec Delta

## Purpose

Make a swarm plan durable and dispatchable: validated task dependencies in
the ledger (schema v14), a Builder view in the Phase 1 local UI, and manual,
dependency-gated dispatch through the existing CLI verbs only.

## ADDED Requirements

### Requirement: Schema v14 Dependency Storage
Schema v14 SHALL add `swarm_tasks.depends_on_json` (`TEXT NOT NULL DEFAULT
'[]'`, JSON array of task ids) via a guarded `_migrate_v13_to_v14` migration
following the existing `db.py` pattern. Fresh databases SHALL carry the column
from `SCHEMA_SQL`; `swarm_runs` SHALL be unchanged.

#### Scenario: Pre-v14 database upgrades in place
- **WHEN** a v13 `bus.db` with existing `swarm_tasks` rows is opened by a v14 build
- **THEN** all rows are preserved with `depends_on_json = '[]'` and `PRAGMA user_version` is 14

#### Scenario: Migration is idempotent
- **WHEN** a v14 database is opened again
- **THEN** no error occurs, no duplicate column is added, and no row changes

### Requirement: Ledger Dependency Validation
`ledger.add_task(..., depends_on=[...])` SHALL store normalized deps (stripped,
de-duplicated, order-preserved) as JSON, and SHALL reject unknown or
other-run deps, self-deps, and dependency cycles (DFS over the run's graph),
writing no row on rejection. Default (no argument) SHALL store `'[]'`.

#### Scenario: Valid same-run dependency is stored
- **WHEN** `add_task` is called with a dep id from the same active run
- **THEN** the new task row stores that id in `depends_on_json` and returns it in parsed `depends_on`

#### Scenario: Unknown or cross-run dependency is rejected
- **WHEN** a dep id does not exist, or exists only in a different run
- **THEN** `add_task` raises `ValueError` naming the dep and inserts no row

#### Scenario: Self-dependency and cycle are rejected
- **WHEN** deps contain the new task's own id, or form a cycle in the run's graph
- **THEN** `add_task` raises `ValueError` and no row is written

### Requirement: CLI Depends-On Flag and Listing
`tasks add --depends-on <id>[,<id>]` SHALL accept comma-separated ids and the
repeated flag, passing them to `add_task`. `tasks list` SHALL show deps in
text lines (`depends=<ids|->`) and as a parsed `depends_on` list with `--json`.

#### Scenario: Comma and repeated forms both work
- **WHEN** the operator runs `tasks add --depends-on a,b` or `--depends-on a --depends-on b`
- **THEN** both create a task depending on `a` and `b`

#### Scenario: Deps are visible in list output
- **WHEN** `tasks list` runs for a run containing a task with dependencies
- **THEN** its text line shows `depends=…` and its `--json` row carries the parsed `depends_on` list

### Requirement: Builder Task Creation Through the CLI Only
The Builder view SHALL create tasks only via `POST /api/builder/tasks` →
existing `run_cli` → `tasks add` (title, optional owner/T1 verifier/worktree,
comma-joined `--depends-on`). The depends-on multi-select SHALL list only the
current run's existing tasks. The UI SHALL NOT write SQL directly.

#### Scenario: Create with dependencies records the plan
- **WHEN** the operator submits the Builder form with two deps selected
- **THEN** the server runs one `tasks add` with `--depends-on` naming both, behind an argv-displaying confirm dialog

#### Scenario: Empty title cannot create a task
- **WHEN** the Builder form is submitted without a title
- **THEN** the server responds 400 and no CLI invocation runs

### Requirement: Manual Dependency-Gated Dispatch
Dispatch SHALL be manual only. The server SHALL re-check eligibility before
any send (every item `pending`, every dep `done`), posting one `[#roster]`
message first, then sequential idempotent `task.assign` sends
(`builder:<task_id>:<updated_at>`), stopping at the first failure.
Ineligible requests SHALL receive 409 with zero CLI invocations.

#### Scenario: Task with unmet dependency is not dispatched
- **WHEN** Dispatch is clicked for a task whose dep is still `working`
- **THEN** the server responds 409, posts no roster, sends nothing, and names the unmet dep

#### Scenario: Ready task dispatches roster first, then assign
- **WHEN** the operator dispatches a pending task whose deps are all `done`
- **THEN** one `[#roster]` post runs first, followed by `send --kind task.assign` with queue target, model/verifier filters when set, and the stable idempotency key

#### Scenario: Mid-sequence failure stops and reports partial progress
- **WHEN** the second of two sends exits non-zero
- **THEN** dispatch stops, reports the first task as sent and the second as failed, and sends nothing further

#### Scenario: No auto-dispatch on completion
- **WHEN** a dependency transitions to `done` while the UI is open
- **THEN** the Builder only re-renders readiness (via SSE refresh); no roster or assign is sent until the operator clicks Dispatch

### Requirement: Retry and Reassign via Existing Verbs
Retry SHALL run `tasks update <id> --state pending`; Reassign SHALL run
`tasks update <id> --owner <ref>` — both via `run_cli` behind a confirm
dialog. Reassign SHALL NOT reroute an already-sent message; dialogs SHALL
state this, and Retry SHALL state that a live original needs CLI `cancel` first.

#### Scenario: Retry returns a failed node to pending
- **WHEN** the operator confirms Retry on a `failed` task
- **THEN** `tasks update <id> --state pending` runs and the node becomes dispatchable again

#### Scenario: Reassign changes ledger owner only
- **WHEN** the operator confirms Reassign with a new owner
- **THEN** `tasks update <id> --owner <ref>` runs, the confirm dialog having stated that any sent message is not rerouted

### Requirement: Phase 1 Security Invariants Unchanged
Builder and dispatch SHALL reuse the Phase 1 UI unchanged in security model:
loopback-only bind, per-launch token, Host/Origin checks, refused-to-start
agent-env gate, inherited-unmodified CLI environment, `mode=ro` reads, and
`textContent`-only rendering. `src/agent_bus/` SHALL gain zero networking imports.

#### Scenario: Agent environment still refuses startup
- **WHEN** the UI server starts with any harness/agent env key set
- **THEN** it exits non-zero naming the variable, exactly as in Phase 1 (no scrubbing)

#### Scenario: Malicious task title renders as literal text
- **WHEN** a task title contains markup such as `<img onerror=…>`
- **THEN** the Builder shows it as literal `textContent` and creates no element from it

### Requirement: Honest Dispatch Record and Known Limitation
Dispatch bodies SHALL carry `SWARM_TASK_ID: <id>` plus worktree, expected
artifact, T2 verifier, and deps. Builder dispatch SHALL NOT set
`linked_message_id`; ledger claim/reply auto-sync therefore SHALL NOT be
promised — the UI/docs SHALL state leaders advance state via `tasks
update`/`verify`.

#### Scenario: Worker can name its slice from the assign body
- **WHEN** a dispatched `task.assign` is claimed
- **THEN** its body contains `SWARM_TASK_ID`, worktree, expected artifact, T2 verifier, and `DEPENDS_ON` lines

#### Scenario: Ledger state does not auto-advance for builder tasks
- **WHEN** a builder-dispatched task is claimed and answered
- **THEN** the UI does not claim automatic ledger transitions; state advancement remains the leader's `tasks update`/`verify` step, documented in the README
