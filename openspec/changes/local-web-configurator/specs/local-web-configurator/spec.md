# Spec Delta

## Purpose

Provide a strictly local, optional web mission control & configurator for
`agent-bus` that reads fleet/swarm state live from `bus.db` and performs every
configuration mutation exclusively through the existing `agent-bus` CLI under
the human operator's identity — without adding any networking code to
`src/agent_bus/`.

## ADDED Requirements

### Requirement: Strictly Optional Loopback-Only Companion Outside the Core
The web configurator SHALL live under `tools/agent-bus-ui/` (outside
`src/agent_bus/`), SHALL be launched manually by the human
(`python3 tools/agent-bus-ui/server.py [--port N]`), and SHALL bind only to
`127.0.0.1:<port>` with no host-configuration flag. `src/agent_bus/` SHALL
gain zero `socket`/`http` imports and `tests/test_audit_hygiene.py` SHALL
remain 100% green and unmodified. All `agent-bus` CLI behavior SHALL be
identical with the UI closed.

#### Scenario: Bus works identically with the UI stopped
- **WHEN** the web configurator is not running
- **THEN** `agent-bus send`, `peers`, `inbox`, `wait`, `board`, and `status` succeed exactly as before

#### Scenario: Non-loopback bind is impossible
- **WHEN** the operator passes any non-loopback listen address
- **THEN** the server refuses to start (no such flag exists; the bind address is hard-coded to `127.0.0.1`)

#### Scenario: Hygiene suite untouched and green
- **WHEN** `tests/test_audit_hygiene.py` runs after the UI lands
- **THEN** it passes with zero modifications, because its scan roots (`src/agent_bus/**`, `adapters/**.py`, `bin/agent-bus`, `bin/skill-manager`) do not include `tools/`

### Requirement: Authenticated Local Access With No External Calls
The server SHALL generate a per-launch token (`secrets.token_urlsafe(32)`),
print it once in the launch URL fragment, and require it as the
`X-AgentBus-UI-Token` header on every `/api/*` request. It SHALL validate
`Host` (loopback origin) and, when present, `Origin`; mutations SHALL be
POST-only. Responses SHALL carry same-origin-only CSP and `nosniff`. The UI
SHALL make zero external network calls.

#### Scenario: Missing or wrong token is rejected
- **WHEN** an `/api/*` request arrives without the launch token or with a wrong one
- **THEN** the server responds 403 and performs no read of consequence and no mutation

#### Scenario: Foreign Host/Origin is rejected
- **WHEN** a request carries a `Host`/`Origin` that is not the loopback origin of the running server
- **THEN** the server responds 403 before routing

#### Scenario: Restart rotates the token
- **WHEN** the server is stopped and relaunched
- **THEN** a new token is generated, the old token no longer authenticates, and no token is persisted to disk

### Requirement: Read-Only Live Data Path With Schema Guard
The server SHALL open `<bus_root>/bus.db` (`$AGENT_BUS_DIR` else
`/tmp/agent-bus-$UID`) only via SQLite `mode=ro`, SHALL NOT import
`agent_bus`, and SHALL NOT write SQL. At startup it SHALL verify
`PRAGMA user_version` and the required tables/columns, refusing to start
(naming the first missing object) on mismatch. Live updates SHALL use SSE
(`GET /api/events`) from server-side mtime watching; the browser SHALL NOT poll.

#### Scenario: Schema mismatch fails closed at startup
- **WHEN** the target DB is missing a required table or column (e.g. an older `bus.db` without `swarm_tasks.wave_id`)
- **THEN** the server exits immediately with a message naming the missing schema object and renders nothing

#### Scenario: A bus write appears live without client polling
- **WHEN** another process writes to `bus.db` while the dashboard is open
- **THEN** the server emits an SSE `changed` event within ~1s and the visible panels refetch; the browser issued no polling requests

#### Scenario: Read path cannot mutate the DB
- **WHEN** any GET endpoint is exercised
- **THEN** `bus.db` content is unchanged (all connections are `mode=ro`)

### Requirement: Project & Fleet Switcher With Needs Attention
The UI SHALL provide a project switcher (distinct `project` in
`sessions`/`messages`) and a **Needs Attention** banner from verifiable
queries: (a) `stopped`/`offline` sessions holding unacked `task.assign`;
(b) unacked `decision.needed`; (c) `blocked` swarm tasks; (d) `busy`
sessions with `session_health.stalled_since`; (e) projects lacking
`project_trust`. Each entry SHALL link to its evidence list.

#### Scenario: Dead reviewer holding an assignment is flagged
- **WHEN** a `stopped` session is the `resolved_to` of a `delivered` `task.assign`
- **THEN** Needs Attention shows a dead-holder entry naming the session, the message id, and its age

#### Scenario: Healthy fleet shows an empty banner
- **WHEN** no dead holders, pending decisions, blocked tasks, stalled workers, or untrusted projects exist
- **THEN** the banner is absent/empty rather than showing placeholder warnings

### Requirement: Peer Cards and Swarm Canvas Visibility
The UI SHALL render peer cards from `sessions` (harness, alias, role, mode,
status, listen/filter modes, cwd, worktree, model, last_seen,
tombstoned_at), de-emphasizing offline/`listen=off`/subagent rows without
hiding them, and a swarm canvas from `swarm_runs`, `swarm_tasks`,
`worktrees`, `leases`, `swarm_waves`, plus active `project_leaders`.
Phase 1 SHALL NOT fabricate dependency edges (none exist at `main @ bde8a45`).

#### Scenario: Peer card shows model and listen state
- **WHEN** a pi peer is registered with `listen_mode='normal'` and a recorded `model`
- **THEN** its card shows harness, alias, role, status, listen/filter modes, cwd, worktree, and model

#### Scenario: Landed task is not shown pending
- **WHEN** a `swarm_tasks` row has `merged_at` set / state `done` but board posts announced LANDED
- **THEN** the canvas shows the task's stored state and the Needs Attention link surface highlights run/task-state mismatches rather than inventing state

### Requirement: Node Inspector With Guarded Artifact Preview
Clicking a peer or task SHALL open an inspector showing that node's messages
(direct and board), unacked backlog (including `board_mentions` rows), and
`audit_events` timeline (`seq, ts, event_type, actor_session, summary`).
Artifact preview SHALL serve files only when their resolved path is inside
`<bus_root>/artifacts/`, within an extension allowlist and a 2 MiB preview
cap; all other artifacts SHALL download as attachments. Previews SHALL never
execute content or serve it as HTML.

#### Scenario: Path traversal artifact request is rejected
- **WHEN** a preview path resolves outside `<bus_root>/artifacts/` (e.g. contains `../` or is a symlink escaping the root)
- **THEN** the server responds 404/403 and serves no file content

#### Scenario: Unacked backlog is enumerable per node
- **WHEN** a peer has `queued`/`delivered` messages or unacked board mentions
- **THEN** its inspector lists each with kind, sender, subject, state, and age

### Requirement: Configuration Mutations Only Through the Existing CLI
Every mutation SHALL run through the existing CLI
(`subprocess.run(argv, shell=False, timeout=30)`) with `--bus-dir`, `--json`
where supported, a scrubbed environment (harness-identity keys removed;
design.md §4) so identity resolves to `human:<user>`, and explicit
`--project`. Phase 1 permits only: listen toggle, block/allowlist `--for`,
`trust project`, daemon start/stop, `gc` (dry-run first). The UI SHALL NOT
write SQL directly or spawn harness CLIs.

#### Scenario: Listen toggle goes through the CLI as an operator override
- **WHEN** the operator confirms toggling a peer to `listen_mode='off'`
- **THEN** the server runs `agent-bus --bus-dir <root> --session <peer> listen off` with a scrubbed environment, reports the exit code, and the peer card reflects the new mode after the next SSE refresh

#### Scenario: Project trust grant satisfies the human-only gate
- **WHEN** the operator grants trust for a project slug from the UI
- **THEN** `trust project <slug>` succeeds (human fallback identity, no harness env keys) and a `project_trust` row appears; the Needs Attention trust aggregate clears

#### Scenario: CLI failure is surfaced, never masked as success
- **WHEN** the invoked CLI exits non-zero (e.g. exit 2 firewall refusal)
- **THEN** the UI shows the exit code and output excerpt and leaves the previous displayed state unchanged

#### Scenario: No direct DB writes from the UI process
- **WHEN** any configurator control is exercised
- **THEN** the only writer to `bus.db` is the `agent-bus` CLI child process (verifiable by code inspection: the server's sole connection factory is `mode=ro`)
