# Spec Delta

## Purpose

agy lifecycle hooks register sessions reliably on SessionStart/PreInvocation (missing-row lazy-register), triage live/offline/listen state without stranding or resurrecting sessions, run under one shared deadline independent of hook cwd/PATH, and never fail silently.

## ADDED Requirements

### Requirement: Hook Command Resolves Independent of Cwd
The installed `hooks.json` SHALL invoke `bus-hook.py` by an absolute plugin path, written by `install.sh` via python `json.load`/`json.dump` (idempotent, no sed). The repo `hooks.json` SHALL keep its relative command; a verified agy plugin-root variable may replace the rewrite. When agy's command execution mode is unknown, the emitted path SHALL be unquoted and install SHALL refuse a plugin dir containing whitespace.

#### Scenario: Hook runs from an unrelated workspace
- **WHEN** agy invokes the SessionStart hook with its process cwd set to a workspace unrelated to the plugin dir
- **THEN** `bus-hook.py` executes and the session registers

#### Scenario: Reinstall rewrites only the installed copy
- **WHEN** `adapters/agy/install.sh` runs (twice) with a custom `AGY_PLUGIN_DIR`
- **THEN** the installed `hooks.json` command is the absolute plugin path, the repo `hooks.json` is unchanged, and the second run is a no-op

### Requirement: Failures Are Diagnosable, Never Blocking
`bus-hook.py` SHALL append exactly one outcome line per invocation to `<bus_root>/agy-hook.log` (`$AGENT_BUS_DIR` else `/tmp/agent-bus-$UID`), opened `O_NOFOLLOW|O_NONBLOCK` with `fstat` checks and `0o600`, atomically rotated past 256KB, disabled by `AGENT_BUS_AGY_HOOK_LOG=off`, and SHALL always emit a valid hook response in time.

#### Scenario: Failing bus call is logged, response still valid
- **WHEN** the bus binary exits nonzero (or times out) during SessionStart register
- **THEN** stdout is `{}` and the log gains one outcome line for the invocation

#### Scenario: Symlink or FIFO log path is refused
- **WHEN** `<bus_root>/agy-hook.log` is a symlink or non-regular file
- **THEN** the hook writes nothing there, does not stall, and still emits a valid response

#### Scenario: Log excludes message content
- **WHEN** any invocation is logged
- **THEN** the line contains only event/outcome/rc/cwd (plus a bounded CR/LF-escaped stderr tail on errors) — no argv beyond argv0, no inbox output, no message bodies

#### Scenario: Logging disabled by env
- **WHEN** `AGENT_BUS_AGY_HOOK_LOG=off`
- **THEN** no log line is appended and hook responses are unchanged

### Requirement: PreInvocation State Triage Under One Deadline
On `PreInvocation` the hook SHALL read session state first (tri-state: `missing` / `error` / row with `status`+`listen_mode`) and SHALL bound all subprocess calls in the invocation by one shared ~8s deadline. It SHALL: lazy-register only when `missing`; heartbeat-then-bail when live+`listen=off`; not heartbeat when `offline`/`stopped`+`listen=off`; mutate nothing on `error`; heartbeat+inbox when listening.

#### Scenario: Missing row lazy-registers
- **WHEN** PreInvocation fires with no session row (SessionStart never ran)
- **THEN** the hook registers the session, then proceeds with heartbeat/inbox

#### Scenario: Listen off, live, PreInvocation -> still heartbeats, stays deaf
- **WHEN** the row is live (`online`/`busy`/`idle`) with `listen_mode='off'` (deliberately off)
- **THEN** the hook calls `heartbeat --status busy` (session is not reaped) and bails `{}` without inbox delivery

#### Scenario: Offline off -> no heartbeat, no resurrection
- **WHEN** the row is `offline`/`stopped` with `listen_mode='off'` (reaped/deregistered)
- **THEN** the hook does NOT heartbeat (no `busy+off` flip), does NOT register, and bails `{}` with the outcome logged

#### Scenario: Offline but listening -> re-register and proceed
- **WHEN** the row is `offline`/`stopped` with `listen_mode != 'off'` (deregister always sets `off`, so no deliberate-off ambiguity)
- **THEN** the hook re-registers (fresh `pid`/`pid_start`) and proceeds to heartbeat/inbox instead of heartbeating a dead pid

#### Scenario: State read error -> bail without mutation
- **WHEN** the state query times out or returns unparseable output
- **THEN** the hook bails `{}` (logged) having made no register/heartbeat mutation; the next invocation retries

#### Scenario: Slow bus respects the shared deadline
- **WHEN** consecutive bus calls would exceed the shared deadline
- **THEN** later calls are skipped/short-timed-out and a valid response is emitted within the hooks.json timeout

### Requirement: Bus Binary Resolution
`_bus_bin()` SHALL try, in order: `~/.local/bin/agent-bus`, `~/.local/lib/agent-bus/bin/agent-bus`, then PATH lookup of `agent-bus`, accepting a filesystem candidate only when `os.access(path, os.X_OK)`.

#### Scenario: Non-executable local bin is skipped
- **WHEN** `~/.local/bin/agent-bus` exists but is not executable and the runtime-dir binary is executable
- **THEN** hook bus calls execute via the runtime-dir binary

### Requirement: Missing Conversation Id Is Logged
When neither payload nor env provides a conversation id, the hook SHALL emit `{}` and record the bail as the invocation's outcome line (no register/heartbeat attempted).

#### Scenario: Empty conversation id bails loudly
- **WHEN** a hook payload carries no conversation id and `ANTIGRAVITY_CONVERSATION_ID` is unset
- **THEN** stdout is `{}` and the outcome log records the bail with the event name
