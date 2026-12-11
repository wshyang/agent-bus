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
POST-only. The UI SHALL make zero external network calls.

#### Scenario: Missing or wrong token is rejected
- **WHEN** an `/api/*` request arrives without the launch token or with a wrong one
- **THEN** the server responds 403 and performs no read of consequence and no mutation

#### Scenario: Events stream requires the fetch header, never a query token
- **WHEN** the browser opens `GET /api/events` via `fetch()` with the `X-AgentBus-UI-Token` header
- **THEN** the stream opens and delivers `changed` events; without the header it responds 403 (no `EventSource`, no `?token=`, no cookies)

#### Scenario: Foreign Host/Origin is rejected
- **WHEN** a request carries a `Host`/`Origin` that is not the loopback origin of the running server
- **THEN** the server responds 403 before routing

#### Scenario: Restart rotates the token
- **WHEN** the server is stopped and relaunched
- **THEN** a new token is generated, the old token no longer authenticates, and no token is persisted to disk

### Requirement: HTTP Hardening Headers and Body Limits
API responses SHALL carry `Content-Security-Policy` with
`frame-ancestors 'none'` (same-origin-only otherwise),
`X-Frame-Options: DENY`, and `X-Content-Type-Options: nosniff`. JSON
responses SHALL set `Content-Type: application/json`. POST bodies larger
than 64 KiB SHALL be rejected with 413 before parsing.

#### Scenario: Oversized POST body is rejected before parsing
- **WHEN** a POST arrives with a body over 64 KiB
- **THEN** the server responds 413 and no CLI mutation runs

#### Scenario: Framing is denied by response headers
- **WHEN** any page or API response is served
- **THEN** it carries `frame-ancestors 'none'` and `X-Frame-Options: DENY`

### Requirement: Read-Only Live Data Path With Schema Guard
The server SHALL open `<bus_root>/bus.db` only via SQLite `mode=ro`, SHALL
NOT import `agent_bus`, and SHALL NOT write SQL. At startup it SHALL verify
`PRAGMA user_version` and the required tables/columns, refusing to start on
mismatch. Live updates SHALL use SSE
(`GET /api/events`); the browser SHALL NOT poll and SHALL consume it via
`fetch()` + `ReadableStream` with the token header — never `EventSource`
or a query-string token.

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
The UI SHALL provide a project switcher (projects from `sessions`) and a
**Needs Attention** banner from verifiable queries: (a) `stopped`/`offline`
sessions holding unacked `task.assign`; (b) unacked `decision.needed`;
(c) `blocked` swarm tasks; (d) `busy` sessions with
`session_health.stalled_since`; (e) projects lacking `project_trust`;
(f) `pending` swarm tasks named by a board `LANDED` announcement
(ledger/board drift). Each entry SHALL link to its evidence list.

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

#### Scenario: Pending task with board-announced LANDED shows drift
- **WHEN** a `swarm_tasks` row is `pending` while board posts announced LANDED for that task
- **THEN** the canvas shows the stored `pending` state, and Needs Attention flags the ledger/board drift rather than inventing completion

### Requirement: Node Inspector With Guarded Artifact Preview
Clicking a peer/task SHALL open an inspector with messages, backlog
(incl. `board_mentions`), and `audit_events` timeline. Artifact
preview/download SHALL use `fetch()` + `URL.createObjectURL(blob)`
(revoked after use) for paths inside `<bus_root>/artifacts/` only
(allowlist, 2 MiB cap; `O_NOFOLLOW` + `fstat` verified), never executing
content or serving HTML. Non-spool artifact paths SHALL
render as read-only labels ("outside spool — open locally"), never links.

#### Scenario: Path traversal artifact request is rejected
- **WHEN** a preview path resolves outside `<bus_root>/artifacts/` (e.g. contains `../` or is a symlink escaping the root)
- **THEN** the server responds 404/403 and serves no file content

#### Scenario: Non-spool repo artifact renders as a label, not a broken link
- **WHEN** a message artifact path points outside `<bus_root>/artifacts/` (e.g. a repo `.agent-bus/handoff/*.md` file)
- **THEN** the inspector shows the path as a read-only label ("outside spool — open locally") with no preview/download affordance

#### Scenario: Unacked backlog is enumerable per node
- **WHEN** a peer has `queued`/`delivered` messages or unacked board mentions
- **THEN** its inspector lists each with kind, sender, subject, state, and age

### Requirement: Safe Rendering of Untrusted Bus Content
All bus-derived strings (aliases, subjects, bodies, board posts, audit
summaries, artifact paths, SVG/DAG labels) SHALL be rendered exclusively
via `textContent`, `createTextNode`, or safe `setAttribute`.
`innerHTML`, `insertAdjacentHTML`, and `outerHTML` SHALL NOT be used on
bus-derived content anywhere in `static/app.js` (static grep test).

#### Scenario: Malicious subject renders as literal text
- **WHEN** a message subject contains markup such as `<button>Confirm</button>`
- **THEN** it displays as literal text and creates no actionable element (no fake-confirm/phishing injection)

### Requirement: Filesystem Hardening and Clean Server Shutdown
At startup the server SHALL `lstat` `bus_root`, `bus.db`, and (when present)
`daemon.lock`, refusing to start unless each is a non-symlink owned by
`os.getuid()` with `(mode & 0o022) == 0`. The server SHALL run with
`daemon_threads = True`, cap concurrent SSE clients at 16 (the 17th → 503),
and poll a shutdown `threading.Event` in every SSE loop so SIGINT/SIGTERM
exits cleanly with stream tabs open.

#### Scenario: Symlinked or writable bus root is refused at startup
- **WHEN** `bus_root` (or `bus.db`/`daemon.lock`) is a symlink, foreign-owned, or group/world-writable
- **THEN** the server exits before serving, naming the offending path

#### Scenario: Ctrl-C exits promptly with an SSE tab open
- **WHEN** the operator sends SIGINT while a browser tab holds the events stream
- **THEN** the process exits promptly (SSE handler loops observe the shutdown event; daemon threads do not block exit)

#### Scenario: Excess SSE clients are capped
- **WHEN** a 17th concurrent `GET /api/events` arrives
- **THEN** the server responds 503 and already-connected streams are unaffected

### Requirement: Configuration Mutations Only Through the Existing CLI
Every mutation SHALL run through the existing CLI
(`subprocess.run(argv, shell=False, timeout=30)`) with `--bus-dir`, `--json`
where supported, and the server environment inherited unmodified
(server startup refuses agent envs — §4 — identity: `human:<user>`), plus
explicit `--project`. Phase 1 permits only: listen toggle,
block/allowlist `--for`, `trust project`, daemon start/stop, `gc`
(dry-run counts shown before real run). No direct SQL writes/spawning.

#### Scenario: Listen toggle goes through the CLI as an operator override
- **WHEN** the operator confirms toggling a peer to `listen_mode='off'`
- **THEN** the server runs `agent-bus --bus-dir <root> --session <peer> listen off` with the inherited agent-free environment, reports the exit code, and the peer card reflects the new mode after the next SSE refresh

#### Scenario: Project trust grant satisfies the human-only gate
- **WHEN** the operator grants trust for a project slug from the UI
- **THEN** `trust project <slug>` succeeds (human fallback identity, no harness env keys) and a `project_trust` row appears; the Needs Attention trust aggregate clears

#### Scenario: Server refuses to start under an agent environment
- **WHEN** `server.py` starts with any harness env key (`HUMAN_ONLY_ENV_KEYS`, `AGENT_BUS_HARNESS`, `AGENT_BUS_NATIVE_SESSION_ID`) set, or stdin is not a TTY
- **THEN** it exits non-zero naming the offending variable; no env-scrubbing bypass exists anywhere in the UI

#### Scenario: Confirm dialog states audit attribution
- **WHEN** the operator confirms a `--for` filter edit or a listen toggle
- **THEN** the dialog notes the recorded actor (filter edits: `human:<user>` naming the target peer in `audit_events`; listen toggles: not audit-logged by core)

#### Scenario: Real gc run shows dry-run counts first
- **WHEN** the operator confirms a real `gc` after the dry-run preview
- **THEN** the confirm dialog displays the captured dry-run counts before executing

#### Scenario: CLI failure is surfaced, never masked as success
- **WHEN** the invoked CLI exits non-zero (e.g. exit 2 firewall refusal)
- **THEN** the UI shows the exit code and output excerpt and leaves the previous displayed state unchanged

#### Scenario: No direct DB writes from the UI process
- **WHEN** any configurator control is exercised
- **THEN** the only writer to `bus.db` is the `agent-bus` CLI child process (direct reads are `mode=ro`; mutations run only via CLI children)
