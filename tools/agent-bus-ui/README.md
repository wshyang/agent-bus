# agent-bus-ui — local web mission control & configurator (optional)

A stdlib-only, loopback-only web UI for observing and configuring
agent-bus peers. It lives **outside** `src/agent_bus/` on purpose: the
UI itself makes zero core edits and no schema changes (the Builder's
`depends_on_json` column comes from the core change's own v14
migration). Reads go through existing
`agent-bus <verb> --json` commands wherever a verb exists; direct SQLite
`mode=ro` reads cover only the gaps (swarm canvas, audit timeline,
inspector backlog). Every mutation runs through the existing CLI as
`human:<user>`.

## Launch (human terminal only)

```sh
python3 tools/agent-bus-ui/server.py [--port 8777] [--bus-dir DIR]
```

Prints a one-time URL like `http://127.0.0.1:8777/#t=<token>`. Open it in
a browser; the token moves to `sessionStorage` and is stripped from the
address bar immediately. The server binds `127.0.0.1` only.

## Threat-model honesty (read this)

The startup gate **refuses to start** if any agent/harness environment
variable is set (`PI_SESSION_ID`, `CLAUDE_CODE_SESSION_ID`,
`ANTIGRAVITY_CONVERSATION_ID`, `OPENCODE_SESSION_ID`,
`AGENT_BUS_SESSION_ID`, `AGENT_BUS_HARNESS`,
`AGENT_BUS_NATIVE_SESSION_ID`) or if stdin is not a TTY. The environment
is never scrubbed — scrubbing would defeat `trust._require_human_only`
and let an agent masquerade as `human:<user>`.

Be honest about what this gate is: it stops *cooperative* agents and
drive-by mistakes, and it guarantees the CLI children inherit a clean
environment. It is **not** a sandbox against a determined same-UID local
agent: such an agent could allocate a pty, clear its env, launch the UI,
and read the token printed to stdout — at which point it is already
indistinguishable from the human at the OS level. Defense in depth here
is the per-launch token, loopback bind, Host/Origin checks, and audit
attribution — not the gate alone.

Other hardening: per-launch random token (`X-AgentBus-UI-Token` header,
never query/cookie), Host must be loopback, Origin (when present) must
match, CSP `frame-ancestors 'none'` + `X-Frame-Options DENY`,
`Content-Type: application/json` POSTs capped at 64 KiB (413 beyond),
artifact spool containment with `O_NOFOLLOW` + `fstat` owner/regular
checks, SSE via `fetch()` + `ReadableStream` (16-client cap → 503 with
the same reconnect backoff), and `lstat` ownership/permission checks on
the bus root before serving.

## Needs Attention sources

Primarily `agent-bus monitor --json` pass-through (stall classes,
unstick targets). Two UI-side supplements: projects with peers but no
`project_trust` row, and a ledger/board drift heuristic (a `pending`
`swarm_tasks` row whose title appears in a board "LANDED" post).

> Maintenance note: the drift heuristic is string-matching over board
> posts. Drop it once `SWARM_LEDGER_DRIFT` (or equivalent) lands in
> `monitor --json` — the supplement exists because the monitor CLI has
> no such finding class yet at implementation time.

## Swarm Plan Builder

The Builder view (`Swarm Plan Builder` section below the canvas) creates
plan tasks and dispatches them manually, dependency-gated, through the
existing CLI only — the UI never writes SQL (`mode=ro` reads stay the
only direct-SQL path, and the startup schema guard now also requires
`swarm_tasks.depends_on_json`, i.e. schema v14). On a pre-v14 database
the UI refuses to start naming `swarm_tasks.depends_on_json`; run any
`agent-bus` CLI command once against that bus dir (it migrates the DB
via `open_db`), then relaunch the UI.

Create form fields split by whether storage exists for them:

| Field | Persisted at create | Mechanism |
|---|---|---|
| Title | Yes | `tasks add --title` |
| Depends-on (multi-select from the selected run's tasks) | Yes | `tasks add --depends-on a,b` |
| T1 verifier target | Yes | `tasks add --verifier` → `swarm_tasks.verifier_target` |
| Worktree | Yes | `tasks add --worktree` |
| Owner (optional) | Yes | `tasks add --owner` |
| Target harness / role / model | No — dispatch-time | composed at dispatch as `--to queue:<harness>/<role>` + `--require-model <model>` |
| Expected artifact | No — dispatch-time | free text in the `task.assign` body (not `tasks update --artifact`, which is the completion artifact) |
| T2 verifier target | No — dispatch-time | named in the roster post + assign body as the follow-on Tier-2 reviewer |

Dispatch-time fields are prefetched from the create form's last values
and stay editable in the dispatch dialog; reloading the page loses
un-dispatched values (the roster post is their durable record).

Dispatch sequencing (`POST /api/dispatch`, manual only — there is no
auto-dispatch when a dependency completes):

1. The server re-reads the items from the ledger (`mode=ro`) and refuses
   with **409 and zero CLI invocations** unless every item is `pending`
   in the target project/run and every dependency is `done` (malformed
   `depends_on_json` refuses, naming the task; `expected_artifact` over
   1024 chars is a 400; at most 20 items per dispatch).
2. One `[#roster]` board post (`post`, idempotency key
   `builder-roster:<run_id>:<max updated_at>`). If it fails, nothing is sent.
3. Sequential `send --kind task.assign` per item, stopping at the first
   failure and reporting `{roster_id, sent, failed}`. Sends carry
   `--to queue:<harness>/<role>`, `--require-model` only when a model is
   set, `--verifier` only when the task has a stored verifier target,
   `--idempotency-key builder:<task_id>:<updated_at>`, and a body with
   `SWARM_TASK_ID:`, `WORKTREE:`, `EXPECTED_ARTIFACT:`, `T2_VERIFIER:`
   and `DEPENDS_ON:` lines.

Per-node **Retry** runs `tasks update <id> --state pending` (then dispatch
again; if the original assign is still live, cancel it via CLI first).
**Reassign** runs `tasks update <id> --owner <ref>` — ledger owner only;
it does not reroute an already-sent message.

Known limitation: builder dispatch does not set `linked_message_id`, so
ledger claim/reply auto-sync does not advance builder-dispatched tasks
automatically. The assign body carries `SWARM_TASK_ID: <id>` so the
worker can name its slice; leaders advance state with existing verbs
(`tasks update --state working|in_review`, then `tasks verify`).

## Layout

- `server.py` — stdlib `http.server` ThreadingHTTPServer, loopback only
- `static/` — dependency-free HTML/CSS/JS (`index.html`, `style.css`,
  `app.js`); all dynamic text via `textContent` (no markup sinks, no
  external URLs)
- `tests/test_ui.py` — stdlib unittest: boots the server in-process
  against a temp bus root + fake `agent-bus` stub on PATH

## Tests

```sh
python3 -m unittest discover -s tools/agent-bus-ui/tests -v
python3 -m pytest tests/test_audit_hygiene.py   # must stay green & unmodified
```

The static audits inside `tools/` intentionally sit outside
`test_audit_hygiene.py`'s scan roots (`src/agent_bus/**`, `adapters/**`,
`bin/*`) because this tool legitimately uses HTTP. Keep tests green
without widening those roots; if scan roots ever grow, the no-HTTP
assertions in `tests/test_audit_hygiene.py` must be updated in the same
change.

## Non-goals

No headless agent spawning, no remote exposure (loopback bind is
unconditional), no new CLI verbs, no schema changes, no daemon
lifecycle ownership beyond invoking `agent-bus daemon start|stop`.
