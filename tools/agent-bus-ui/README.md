# agent-bus-ui — local web mission control & configurator (optional)

A stdlib-only, loopback-only web UI for observing and configuring
agent-bus peers. It lives **outside** `src/agent_bus/` on purpose: zero
core edits, zero schema bump. Reads go through existing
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
