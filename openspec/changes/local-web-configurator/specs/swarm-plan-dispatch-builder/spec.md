# Spec Delta (Phase 2 — gated on Phase 1 acceptance)

## Purpose

Provide a visual "Create / Edit Swarm Plan" builder and dispatcher on top of
the `local-web-configurator` loopback UI: author a run's tasks as a DAG,
persist it through the existing swarm-ledger CLI verbs, post `#roster`, and
dispatch `task.assign` messages to live peers — with per-node Reassign/Retry.
Phase 2 is specified now but implemented only after Phase 1 acceptance, and
it requires the one core schema addition identified in design.md
(`swarm_tasks.depends_on_json`, schema v10), because **no dependency storage
exists at `main @ bde8a45`** (verified: no `depends_on` column in
`swarm_tasks`; `grep -rn depends_on src/agent_bus/` is empty).

## ADDED Requirements

### Requirement: Dependency Storage as a Gated Core Schema Addition
Before the builder ships, `src/agent_bus/db.py` SHALL gain
`swarm_tasks.depends_on_json TEXT NOT NULL DEFAULT '[]'` in BOTH `SCHEMA_SQL`
and a guarded `_migrate_v9_to_v10` migration (schema `SCHEMA_VERSION` 9 → 10),
and `ledger.add_task` SHALL accept `depends_on` task ids, rejecting unknown
ids and cycles at insert time. The Phase 1 UI SHALL keep working unchanged
against a v10 database (named-column reads only). No networking imports SHALL
be added to `src/agent_bus/`.

#### Scenario: Cyclic plan is refused at persistence time
- **WHEN** the builder submits tasks whose `depends_on` edges form a cycle
- **THEN** persistence fails with the cycle named, and no partial run/tasks are left behind

#### Scenario: Phase 1 UI survives the v10 migration
- **WHEN** the schema is migrated to v10 while the Phase 1 configurator runs against the same DB
- **THEN** peer/task panels render identically (new column ignored by Phase 1 reads)

### Requirement: Visual Plan Authoring Over Verified CLI Verbs
The builder SHALL persist plans only via `swarm init` and `tasks add`
(with `--depends-on` once Phase 2 storage lands), mapping form fields 1:1
to those flags (owner/verifier/worktree/workstream; model via
`--require-model` at dispatch). It SHALL validate owner/verifier references
against live `sessions` before submit and SHALL show the exact argv that
will run.

#### Scenario: Unknown owner reference is rejected before dispatch
- **WHEN** a plan node names an owner session id that does not exist for the project
- **THEN** the builder refuses submission naming the unresolved reference (mirroring ledger `_resolve_session_ref` behavior), and nothing is persisted

#### Scenario: Plan persists as ledger rows only
- **WHEN** the operator confirms plan creation
- **THEN** exactly one active `swarm_runs` row and one `swarm_tasks` row per node exist (with `depends_on_json` edges), created solely by CLI child processes — the UI performed no SQL writes

### Requirement: Roster Post and Idempotent Dispatch
Dispatch SHALL publish `#roster` via `post --mention <exact session ids>`
(never `--allow-unregistered-mentions`), then send one `task.assign` per
node via `send` with `--require-model`/`--verifier`/`--epoch`/
`--idempotency-key <run/task/seq>` as applicable, linking rows via
`tasks update`. Each dispatch SHALL require an argv-listing confirm;
resubmission with the same `dispatch_seq` SHALL NOT double-assign.

#### Scenario: Dispatch posts roster then assigns owners
- **WHEN** the operator confirms dispatch of a persisted plan
- **THEN** one board `#roster` post mentioning the exact owner/verifier session ids appears, followed by one `task.assign` per node, each linked back to its `swarm_tasks` row

#### Scenario: Double dispatch does not double-assign
- **WHEN** dispatch is submitted twice with the same `dispatch_seq` (double-click or retry)
- **THEN** the second submission is reported as duplicate via the idempotency key and no second `task.assign` reaches the owner

#### Scenario: Offline owner blocks the batch loudly
- **WHEN** a node's owner session is stopped/offline at dispatch time
- **THEN** that node's dispatch reports `RECIPIENT_OFFLINE` (no `--allow-offline` unless the operator explicitly overrides), the roster/assignments for other nodes are reported individually, and the failed node stays editable rather than silently queued

### Requirement: Per-Node Reassign and Retry
Reassign SHALL run `tasks update <id> --owner <new>`, cancel the old linked
message (`cancel <id> --reason …`), then send a fresh `task.assign` with
bumped `dispatch_seq`. Retry SHALL send a fresh `task.assign` to the same
owner with bumped `dispatch_seq`. Both SHALL require argv-displaying
confirms under the scrubbed human identity and update `linked_message_id`.
Prior attempts SHALL remain in the node's history.

#### Scenario: Reassign moves ownership and cancels the stale assignment
- **WHEN** the operator reassigns a working node to a different live peer
- **THEN** the old linked message is cancelled, the new owner receives a fresh `task.assign`, and `swarm_tasks.owner_session_id`/`linked_message_id` reflect the handoff

#### Scenario: Retry to the same owner is a new, distinguishable assignment
- **WHEN** the operator retries a failed node
- **THEN** a new `task.assign` (new message id, bumped dispatch_seq) is sent and the prior attempt remains visible in the node's audit/message history
