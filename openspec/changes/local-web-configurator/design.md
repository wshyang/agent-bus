# Design: local-web-configurator (Harness Fleet-inspired, agent-bus-native)

Planning-only design, verified against `main @ bde8a45` (`SCHEMA_VERSION = 9`).
Every table, column, CLI verb, and flag cited below was checked in
`src/agent_bus/{db,cli,messaging,trust,filters,daemon,ledger,paths,identity}.py`
and `tests/test_audit_hygiene.py` at that commit.

## Context

- `agent-bus` is serverless by invariant: SQLite WAL `bus.db` under
  `/tmp/agent-bus-$UID` (or `$AGENT_BUS_DIR`, `src/agent_bus/paths.py:15 bus_root`),
  `BEGIN IMMEDIATE` transactions, zero networking in core. The standing rule in
  `openspec/config.yaml`: pure-stdlib core, `tests/test_audit_hygiene.py`
  AST-verifies zero `socket`/`ssl`/`http`/`urllib`/… imports, zero third-party
  imports, zero `shell=True`/`eval`/`exec`.
- **Verified scan roots:** `test_audit_hygiene.py:_python_files()` scans exactly
  `src/agent_bus/**/*.py`, `adapters/**/*.py`, plus the two files
  `bin/agent-bus` and `bin/skill-manager`. A new top-level `tools/` tree is
  outside those roots, so an `http.server`-based companion can exist without
  touching the hygiene test — provided nobody later widens the scan roots over
  `tools/` (called out as a maintenance note in `tools/agent-bus-ui/README.md`).
- The 2026-12-11 AAI3 swarm investigation showed the operational blind spots
  this UI targets: dead/stopped sessions still holding assignments, phantom
  `idle` peers, hundreds of stale registrations, trust/filter state invisible
  without per-peer CLI calls.
- Inspiration: Martí Blanes's Harness Fleet (`GIFO14/harness-fleet`) demo —
  web configurator + mission control over a fleet of harness sessions. The
  adaptation: Harness Fleet spawns headless workers top-down; `agent-bus`
  peers are **live interactive sessions** started by humans in their own
  terminals (agy/claude/pi/opencode). The UI therefore **observes and
  configures** existing peers; it never spawns harness CLIs (non-goal, and
  consistent with `openspec/config.yaml`'s "never spawn another Harness CLI"
  invariant).

## Goals / Non-Goals

**Goals (Phase 1)**
- One-glance fleet truth: peers, projects, swarm ledger state, unacked backlog,
  needs-attention signals — live, without client polling.
- Safe live configuration through the existing CLI only: `listen_mode`,
  sender filters, project trust, daemon lifecycle, `gc` cleanup.
- Zero core changes; zero supply chain (stdlib only, no build step, no CDN).

**Non-Goals**
- Headless spawning of `pi`/`claude`/`codex`; remote/LAN/multi-user access;
  networking imports in `src/agent_bus/`; direct SQL writes from the UI;
  forging per-peer `peer_trust` decisions (read-only view in Phase 1);
  replacing the CLI/TUI (`agent-bus board --tui` remains the terminal path).

## Decisions

### 1. Placement: `tools/agent-bus-ui/`, outside every hygiene scan root
New directory `tools/agent-bus-ui/` (does not exist at `main @ bde8a45`):
`server.py` (entrypoint + HTTP/SSE/API), `static/{index.html,app.js,style.css}`
(served same-origin, no build), `tests/` (UI-owned tests, run with
`python3 -m pytest tools/agent-bus-ui/tests` or unittest discover — deliberately
*not* under repo `tests/` so core test runs are unaffected), `README.md`.
Launched manually by the human: `python3 tools/agent-bus-ui/server.py [--port N]`.
No `bin/` entry (keeps `bin/` to the two hygiene-scanned launchers and avoids
any scan-root ambiguity).

### 2. Stack: stdlib `ThreadingHTTPServer` + SSE, vanilla JS
- `http.server.ThreadingHTTPServer` + `BaseHTTPRequestHandler` — the only
  HTTP stack needed; stdlib, zero dependencies, consistent with the repo's
  pure-stdlib rule (the no-network rule applies to `src/agent_bus/`, and this
  companion exists precisely so the core never needs it).
- Live push: Server-Sent Events from `GET /api/events`, consumed in the
  browser via **`fetch()` + `ReadableStream`** with the
  `X-AgentBus-UI-Token` header set explicitly, parsing `data:` lines
  incrementally and reconnecting with exponential backoff (1s → 30s cap;
  a 503 capacity response enters the same backoff path as a dropped
  connection — never a fatal error state).
  Native `EventSource` SHALL NOT be used: it cannot send custom headers, so
  it would 403 under §5 (and the tempting `?token=` query-param workaround
  leaks the token into logs/history — prohibited; zero query-param tokens,
  zero cookies). The server watches `bus.db` (+ `-wal`/`-shm` sidecars) and
  the spools directory mtimes (`db_path()` `paths.py:48`, `spools_dir`
  `paths.py:52`) on a ~1s internal loop and emits
  `{"changed": true, "seq": N}`; the browser then refetches only the JSON
  endpoints it displays. **Zero client polling**; server-side mtime checks
  are filesystem stats, not client requests. SSE is preferred over
  WebSockets (stdlib has no WS server; SSE is unidirectional, which is all
  live-refresh needs — writes are ordinary POSTs).
- Frontend: no framework, no bundler. Small vanilla-JS render functions per
  panel (peers, DAG canvas (SVG), inspector drawer, configurator forms).
  **Safe rendering mandate:** every bus-derived string (aliases, subjects,
  bodies, board posts, audit summaries, artifact paths, SVG labels) is
  rendered only via `textContent`/`createTextNode`/safe `setAttribute` —
  `innerHTML`/`insertAdjacentHTML`/`outerHTML` are forbidden on
  bus-derived content (static grep test, tasks 3.4), closing fake-confirm/
  phishing injection even under CSP `script-src 'self'`.
  DAG layout Phase 1 is containment layout (run → tasks; tasks → worktree/
  leases/peers), since `swarm_tasks` has no dependency edges at `main` —
  see §Phase 2.

### 3. Read path: CLI-verb-first + `mode=ro` SQL gaps + startup schema guard
- The server does **not** import `agent_bus`. It replicates exactly two
  path facts from `paths.py`: root = `$AGENT_BUS_DIR` if set else
  `/tmp/agent-bus-<uid>` (`os.getuid()`), and reuses `getpass`/`os` only.
  Decoupling is deliberate: the UI is an Adapter over two stable interfaces —
  the SQLite schema (read) and the CLI argv (write) — and a core import would
  let UI bugs crash CLI runtime or vice-versa. Skew risk (path rule changes
  in core) is mitigated by the schema guard + explicit `--bus-dir` (below).
- Every request opens the DB fresh with
  `sqlite3.connect(f"file:{db}?mode=ro", uri=True)`; no pooled writable
  connection ever exists in the UI process. WAL allows concurrent readers.
- **Schema guard at startup:** read `PRAGMA user_version`
  (`db.py` stores `SCHEMA_VERSION = 9` there, `db.py:694ff`) and verify the
  required tables/columns via `PRAGMA table_info`: `sessions(session_id,
  harness, alias, role, mode, project, cwd, listen_mode, status, model,
  filter_mode, worktree_path, last_seen, tombstoned_at)`,
  `messages(id, thread_id, kind, visibility, from_session, resolved_to,
  subject, body, artifacts_json, state, created_at, delivered_at, acked_at,
  sender_verified, passcode_ok)`, `board_mentions(message_id, session_id,
  state)`, `swarm_runs(id, title, verifier_target, status)`,
  `swarm_tasks(id, run_id, title, state, owner_session_id, verifier_target,
  linked_message_id, worktree_name, artifact_path, wave_id, merged_at)`,
  `worktrees(id, name, mode, path, branch_name, owner_session_id, status)`,
  `leases(id, kind, pattern, holder_session_id, leased_until)`,
  `audit_events(seq, ts, project, event_type, actor_session, summary)`,
  `peer_trust(recipient_session, sender_session, decision, revoked_at)`,
  `project_trust(project, granted_by, granted_at)`,
  `session_filters(recipient_session, rule_type, pattern)`,
  `session_health(session_id, stalled_since, error_category, updated_at)`,
  `project_leaders(project, holder_session_id, epoch, checkpoint_summary)`.
  On mismatch the server **refuses to start** with the missing
  table/column named (fail closed — never silently render empty panels).
  `user_version` is displayed in the UI meta panel, not hard-coded as a gate
  beyond the table/column check, so a future schema v10 doesn't brick the UI.
- **Filesystem hardening at startup (replicated checks, core precedent in
  `paths.py`/`test_audit_hygiene.py`):** `os.lstat` (never `stat` — symlinks
  must not be followed) `bus_root`, `bus.db`, and `daemon.lock` when present;
  refuse to start unless each is a non-symlink with `st_uid == os.getuid()`
  and `(st_mode & 0o022) == 0` (root dir is `0700`, `bus.db` is `0644` in
  practice — group/other *write* bits are the invariant, not exact modes).
  A symlinked, foreign-owned, or group/world-writable bus path fails closed
  with the offending path named.
- **Server lifecycle:** `ThreadingHTTPServer.daemon_threads = True`; at most
  16 concurrent SSE clients (further `/api/events` → 503); every SSE handler
  loop polls a shared `threading.Event` shutdown flag (set from SIGINT/
  SIGTERM handlers) so shutdown/`Ctrl-C` returns promptly instead of hanging
  forever behind an open SSE tab.

### 4. Write path: existing CLI only, human identity, explicit `--bus-dir`
Every mutation is `subprocess.run(argv, shell=False, capture_output=True,
timeout=30, env inherited unmodified, cwd=<repo root>)` where:
- `argv[0]` = `shutil.which("agent-bus")` or `<repo>/bin/agent-bus`
  (repo root derived from `server.py`'s own location, `tools/agent-bus-ui/`
  → `../..`), followed by `--bus-dir <resolved root>` (global flag,
  `cli.py:210`) so UI reads and writes provably hit the same DB regardless of
  environment drift, plus `--json` where the verb supports it; success =
  exit code 0 (repo exit-code contract in `openspec/config.yaml`: 1
  operational, 2 `FirewallError`, 4 `LeaseConflictError`, 5
  `LeaderConflictError`, 6 `StaleEpochError`, 7 `WorktreeError` — the UI
  surfaces code + stdout/stderr excerpt verbatim on failure).
- `env` = **inherited unmodified — never scrubbed** (H1). Scrubbing
  harness keys inside `server.py` would ship a standing bypass of
  `trust._require_human_only`: any agent could spawn `server.py`, read the
  printed token, and self-grant `trust project`. Instead, `main()`
  **refuses to start** (exit non-zero, naming the offending variable) if
  ANY of `PI_SESSION_ID, CLAUDE_CODE_SESSION_ID,
  ANTIGRAVITY_CONVERSATION_ID, OPENCODE_SESSION_ID, AGENT_BUS_SESSION_ID`
  (`trust.py:25 HUMAN_ONLY_ENV_KEYS`), `AGENT_BUS_HARNESS`, or
  `AGENT_BUS_NATIVE_SESSION_ID` is set in the server's own environment, or
  if `sys.stdin.isatty()` is False. A server that passed that gate runs in
  a genuinely human-clean environment, children inherit it naturally, and
  with no `--session` CLI identity falls back to `human:<username>`
  (`identity.py: allow_human_fallback`) — exactly what human-only gates
  require (`trust.py:267`: actor starts `human:` **and** no env keys set).
  Unit tests instantiate the server/handler in-process (bypassing the
  TTY/startup gate by design) and add one explicit startup-refusal test
  with `CLAUDE_CODE_SESSION_ID` set.
- **Phase 1 write actions → exact verified CLI mappings:**
  | UI action | CLI argv (after global `--bus-dir`, `--json`) | Verified at |
  |---|---|---|
  | Toggle peer `listen_mode` (off/normal/all) | `--session <peer_id> listen <mode>` | `cli.py` `listen` parser: positional `listen_mode ∈ ALLOWED_LISTEN_MODES`, acts on resolved self → `--session` names the target; operator-console override, confirm dialog required. **Audit note:** core records NO `audit_events` row for listen changes (`set_listen_mode`, `messaging.py:636`, updates the `sessions` row only) — the confirm dialog must state this attribution gap |
  | Block/unblock sender for a peer | `block add <pattern> --reason … --for <peer_id>` / `block remove <pattern> --for <peer_id>` | `cli.py` `block` parser: `--for` help text "human terminal may override"; audit actor = calling `human:<user>`, summary/details name the target peer (`filters.py` `record_audit`) |
  | Allowlist set/add/remove/off for a peer | `allowlist set <patterns…> --mode reject\|mute --for <peer_id>` (etc.) | `cli.py` `allowlist` parser, `--for` on every verb (incl. `list`); same audit attribution as block edits |
  | Grant/revoke project trust | `trust project <slug>` / `trust project <slug> --revoke` | `cli.py` `trust project`; human-only per `trust._require_human_only` — satisfied because the startup gate refuses agent envs and the inherited clean env resolves to human fallback |
  | Start/stop daemon | `daemon start` / `daemon stop` (status is read-only: parse `<bus_root>/daemon.lock` + `daemon status` output view) | `cli.py` `daemon` parser; `daemon start` gated human-terminal-only in core. **Pipe-hang verified safe:** `daemon.py:185-190` spawns the background daemon via `subprocess.Popen(..., stdout=DEVNULL, stderr=DEVNULL, stdin=DEVNULL, start_new_session=True)`, so the CLI parent exits immediately and `run_cli`'s `capture_output=True` sees EOF promptly — no 30s timeout trap. Implementation test must still assert `daemon start` via `run_cli` returns in <5s |
  | Cleanup stale sessions | `gc [--dry-run]` (dry-run preview first; the real-run confirm dialog displays the captured dry-run counts before executing) | `cli.py` `gc` parser ("Reap dead PIDs, expired leases, and stale queue claims"); `--reap-hung`/`--prune-targets` human-only extras are **excluded** in Phase 1 |
  | View peer trust | read-only: `trust list --json`; filters via `block list --for <peer> --json` / `allowlist list --for <peer> --json` | `cli.py` trust/block/allowlist parsers; no UI write for peer trust (see Non-Goals) |
- All writes require the bearer token (below) + a confirm dialog in the UI
  naming the exact CLI argv about to run (transparency: the operator sees
  precisely what will execute).

### 5. Security model (loopback-only, browser-threat-focused)
- **Refuse-to-start agent gate (H1, §4 env bullet):** `server.py:main()`
  exits non-zero naming the offending variable if any
  `HUMAN_ONLY_ENV_KEYS`/`AGENT_BUS_HARNESS`/`AGENT_BUS_NATIVE_SESSION_ID`
  is present in its own environment, or if `sys.stdin.isatty()` is False.
  There is **no env-scrubbing anywhere in the UI** — scrubbing would ship
  a standing bypass of `trust._require_human_only` (any agent could spawn
  the server, read the printed token, and self-grant trust). Unit tests
  construct the handler/server in-process (bypassing the TTY gate by
  design) plus one explicit startup-refusal test with
  `CLAUDE_CODE_SESSION_ID` set.
- Bind `("127.0.0.1", port)` only — hard-coded, no `--host` flag exists.
  Default port 8777 (arbitrary, `--port` overridable); occupied port = clean
  startup error.
- Per-launch token: `secrets.token_urlsafe(32)` generated at startup, printed
  **once** to the operator's terminal as part of the launch URL
  (`http://127.0.0.1:<port>/#t=<token>`). JS reads the fragment (never sent
  to the server, never logged), keeps it in `sessionStorage` and immediately calls
  `history.replaceState(null, '', location.pathname)` so the token leaves
  browser history/session-restore, sends it as
  `X-AgentBus-UI-Token` on every `/api/*` request — **including the SSE
  stream, which therefore uses `fetch()` + `ReadableStream`, never
  `EventSource`** (§2). The token NEVER travels in a query string and
  there are no cookies. Missing/wrong token → 403 (a test asserts
  `/api/events` 403s without the header and streams with it).
  Restart = new token (deliberate; no persistence file to steal).
- `Host` header must be `127.0.0.1:<port>` or `localhost:<port>`; `Origin`,
  when present, must match the same origin. Mutations are POST-only and
  require the custom token header (cross-origin simple-request CSRF cannot
  set it). Responses carry
  `Content-Security-Policy: default-src 'self'; script-src 'self';
  style-src 'self'; connect-src 'self'; img-src 'self' data:; object-src
  'none'; frame-ancestors 'none'; base-uri 'none'`,
  `X-Frame-Options: DENY`, and `X-Content-Type-Options: nosniff`
  (clickjacking/framing closed). JSON responses set
  `Content-Type: application/json`; POST bodies over **64 KiB** are rejected
  with 413 before parsing (Phase 1 control payloads are tiny; the bus
  firewall caps message bodies at 4096/8192 bytes anyway).
- Zero external references: no CDN/fonts/analytics — a test greps
  `static/` for `http://`/`https://` (except the loopback origin string) and
  `tools/agent-bus-ui/` Python for `shell=True`/`eval`/`exec`/`os.system`.
- **Threat model honesty:** token + Host/Origin checks stop browser-based
  drive-by/CSRF attacks. They do not stop a same-UID local process that can
  read the operator's terminal or the server's stdout — but that process
  already runs on the same `0700` bus root and could invoke the CLI directly.
  The UI's security goal is "no accidental or browser-originated mutation",
  not a sandbox against the local user. Stated plainly in the README so the
  design isn't oversold.

### 6. Read API surface (Phase 1)
All JSON, project-scoped via `?project=`; verb-first reads via
`agent-bus <verb> --json`, direct `mode=ro` SQL only for the §3 gaps
(switcher projects come from `peers --json`):
- `GET /api/meta` — bus root, `PRAGMA user_version`, daemon state
  (`daemon status --json`), leader per project (`leader status --json`),
  server version.
- `GET /api/attention?project=` — **sourced from `agent-bus monitor
  --json`** (findings pass through verbatim: `WAIT_CYCLE`,
  `ALL_IDLE_OPEN_WORK`, `UNACKED_DELIVERY` incl. dead holders,
  `UNSTAFFED_QUEUE`, `ORPHANED_ESCALATION` — `monitor.py:analyze_stalls`,
  the single core heuristic; the UI maintains no second copy), supplemented
  only by UI-only aggregates monitor lacks: (e) projects with no
  `project_trust` grant (peer projects from `peers --json` minus
  `trust list --json` grants — cf. F10); (f) **ledger/board drift:**
  `swarm_tasks.state='pending'` named by a board `LANDED` announcement in
  `board --json` posts (heuristic: title/workstream match, post after task
  creation) — canvas shows stored ledger state, banner flags disagreement.
- `GET /api/peers?project=` — `peers --json` pass-through projected to peer
  cards (`harness, alias, role, mode, status, listen_mode, filter_mode,
  cwd, worktree_path, model, last_seen, registered_at, tombstoned_at`);
  offline/`listen=off`/subagent rows de-emphasized, not hidden (F7 lesson).
- `GET /api/runs?project=` + `GET /api/tasks?project=&run=` +
  `GET /api/worktrees?project=` + `GET /api/leases?project=` — **SQL gap**
  (§3): one joined relational canvas view over `swarm_runs`, `swarm_tasks`,
  `worktrees`, `leases`, `swarm_waves` that no single verb returns
  (containment DAG; dependency edges are Phase 2).
- Inspector drawer: board posts via `board --json`; per-session messages +
  unacked backlog (incl. `board_mentions`) and the `audit_events` timeline
  (`seq, ts, event_type, actor_session, summary`) via **SQL gaps**;
  filters via `block list --for <peer> --json` + `allowlist list --for
  <peer> --json`; trust views via `trust list --json` (read-only).
- `GET /api/artifact?path=` — read-only preview **only** for paths that
  `resolve()` inside `<bus_root>/artifacts/` (the `stage-artifact` spool;
  `paths.py` `ensure_root` 0700/0600 discipline): extension allowlist
  (`.md .txt .json .py .yaml .yml .log .csv`, images `.png .jpg .gif .webp`
  bonus), size cap 2 MiB preview, everything else → download attachment.
  Files are opened with `os.open(path, os.O_RDONLY | os.O_NOFOLLOW)` and
  the fd is `fstat`-checked (regular file, `st_uid` == server uid) before
  serving from that same fd — closing the resolve-then-open TOCTOU race.
  Traversal (`../`) and root-escaping symlinks are rejected. Nothing is
  executed or rendered as HTML (`Content-Disposition` + `nosniff` + CSP).
  Browser mechanics: `<img src>`/`<a href>` cannot carry the token header,
  so previews/downloads use `fetch()` (token header) +
  `URL.createObjectURL(blob)` with `revokeObjectURL` cleanup. **Non-spool
  artifacts** (e.g. repo `.agent-bus/handoff/*.md`) render as read-only
  labels ("outside spool — open locally"), never preview links that 403.
- `GET /api/events` — SSE stream (§2). `GET /` + `/static/*` — the app shell.

### 7. Phase 1 exclusions (deliberate cuts)
- No peer-`listen` bulk actions, no message sending/composing in Phase 1
  (dispatch is Phase 2; the CLI remains the messaging surface).
- No `gc --reap-hung` (SIGTERM) or `--prune-targets` from the UI in Phase 1;
  `gc` means the safe reap/dry-run path only.
- No token persistence, no accounts, no TLS (loopback HTTP only — TLS on
  `127.0.0.1` would be theater for this threat model).
- No ingestion of harness transcript stores (the `health.py` 64 KB structured
  tail stays core/daemon territory; UI shows only `session_health` columns).

## Future / Phase 2 (separate OpenSpec change — NOT in scope here)

A visual Swarm Plan & Dispatch Builder (`swarm-plan-dispatch-builder`) is
deliberately **excluded from this change**: Phase 1 above is 100% additive
(`tools/agent-bus-ui/` only, zero `src/agent_bus/` edits, zero schema bump),
and bundling a schema migration + ledger/CLI changes into the same change
would widen the blast radius and block clean Phase 1 archiving. The future
change will be scoped by its own proposal; its verified precondition, found
during this design, is recorded here as a pointer only: at `main @ bde8a45`
there is **no dependency storage** (`swarm_tasks` has no `depends_on` column;
`grep -rn depends_on src/agent_bus/` is empty; `tasks add` has no
`--depends-on` flag and `ledger.add_task` takes no dependency parameter), so
the builder will need its own core design first (e.g. a guarded schema-v10
`depends_on_json` column + migration, cycle-checked `ledger.add_task`, and a
`tasks add --depends-on` flag), after which the builder UI can dispatch via
already-verified CLI verbs (`swarm init`, `tasks add/update`, `post
--mention`, `send --kind task.assign --require-model --verifier
--idempotency-key`, `cancel --reason`). Nothing in Phase 1 depends on it;
the Phase 1 canvas is containment layout precisely because no edges exist.

## Risks / Trade-offs

- **Schema coupling (main risk):** UI reads tables directly. Mitigated by
  the startup guard (fail closed with named missing column) and by treating
  the schema as a read-only contract; if core renames a column, UI breaks
  loudly at startup, never silently. Accepted trade-off vs importing core
  (which would couple process lifecycles for zero read-path benefit).
- **Path-rule duplication:** the `/tmp/agent-bus-$UID` default is replicated
  (~3 lines). If core changes the rule, schema guard + `--bus-dir` still
  protect writes; reads would fail closed on missing DB. Documented in README.
- **Local-agent impersonation:** a same-machine agent that obtains the token
  (e.g. from the operator's terminal scrollback) can drive the UI — equivalent
  to running the CLI with `--session` by hand. The token's job is
  browser-attack exclusion, stated honestly (§5), not same-UID isolation
  (the bus itself is same-UID trust: 0700 root, passcodes are friction, not
  a sandbox).
- **SSE mtime granularity:** bursty writes within one mtime tick coalesce
  into one `changed` event; harmless (client refetches current state).
  WAL `-wal`/`-shm` sidecar mtimes are watched alongside `bus.db`.
- **`--json` coverage:** not every verb honors `--json` identically; the UI
  treats exit 0 as success and shows output excerpt, never parses stdout for
  control flow except `gc` dry-run counts (plain-text excerpt displayed).
- **Portability:** `--port` + stdlib only; macOS-proven path (ThreadingHTTPServer
  is cross-platform), no `launchd` plist in Phase 1 (manual launch is the
  point — human alive at the keyboard).

## Migration Plan

- Phase 1: additive only (`tools/agent-bus-ui/`). Rollback = delete the
  directory / stop the server; core, DB schema, and CLI untouched, and the
  bus operates identically with the UI closed (same property the optional
  daemon guarantees).
- Phase 2 (later change): schema v9 → v10 via the guarded-migration pattern;
  rollback = UI ignores the new column (older UI + v10 DB still works since
  reads are by named columns), column is inert without the builder.

## Open Questions

- Default port (8777 proposed; any free loopback port works).
- Should `gc` real-run require typing the project slug (extra friction) or is
  the argv-confirm dialog enough? Proposed: argv-confirm only.
- Artifact preview image types in Phase 1 or text-only MVP? Proposed:
  text allowlist first; images are a trivial follow-up behind the same guard.
