# Spec Delta

## Purpose

agy lifecycle hooks auto-register interactive sessions reliably (visible and listening) on SessionStart/PreInvocation, recover resumed/reaped conversations automatically, independent of hook cwd/PATH, with diagnosable failures.

## ADDED Requirements

### Requirement: Hook Command Resolves Independent of Cwd
The installed `hooks.json` SHALL invoke `bus-hook.py` by a path that resolves regardless of hook-process cwd: an absolute plugin path rewritten by `install.sh` at install time, or a verified agy plugin-root substitution. The repo `hooks.json` SHALL keep its relative command so direct repo checkouts work without install.

#### Scenario: Hook runs from an unrelated workspace
- **WHEN** agy invokes the SessionStart hook with its process cwd set to a workspace unrelated to the plugin dir
- **THEN** `bus-hook.py` executes and the session registers

#### Scenario: Reinstall rewrites the command path
- **WHEN** `adapters/agy/install.sh` runs with a custom `AGY_PLUGIN_DIR`
- **THEN** the installed `hooks.json` command points inside that directory, and the repo `hooks.json` is unchanged

### Requirement: Failures Are Diagnosable, Never Blocking
`bus-hook.py` SHALL append failures (nonzero rc, timeout, missing binary) and bail-outs to `<bus_root>/agy-hook.log` — `<bus_root>` is `$AGENT_BUS_DIR` when set, else `/tmp/agent-bus-$UID` — created mode `0o600`, refusing to write through a symlink, size-bounded, disabled by `AGENT_BUS_AGY_HOOK_LOG=off`. It SHALL always emit a valid hook response within the hooks.json timeout.

#### Scenario: Failing bus binary is logged
- **WHEN** the bus binary exits nonzero during SessionStart register
- **THEN** stdout is `{}` and the log gains one line with the event name, rc, and stderr tail

#### Scenario: Logging disabled by env
- **WHEN** `AGENT_BUS_AGY_HOOK_LOG=off` and register fails
- **THEN** no log line is appended and stdout is still `{}`

#### Scenario: Slow bus times out safely
- **WHEN** a bus call exceeds the hook timeout
- **THEN** the timeout is logged and a valid hook response is still emitted in time

#### Scenario: Symlinked log path is refused
- **WHEN** `<bus_root>/agy-hook.log` is a symlink
- **THEN** the hook writes nothing there and still emits a valid response

### Requirement: Payload Key Tolerance
`bus-hook.py` SHALL accept `conversation_id` and `hook_event_name` as fallbacks to the camelCase payload keys, and SHALL log any bail-out caused by a missing conversation id.

#### Scenario: Snake_case SessionStart registers
- **WHEN** a SessionStart payload uses `conversation_id` / `hook_event_name`
- **THEN** the session registers as `agy:<conversation_id>`

#### Scenario: Missing conversation id is logged, not silent
- **WHEN** neither payload nor env provides a conversation id
- **THEN** stdout is `{}` and the log records the bail with the event name

### Requirement: Listening by Default
A non-subagent hook registration SHALL pass `--listen normal` explicitly; a valid `AGENT_BUS_LISTEN` env SHALL override; subagent registrations SHALL remain `--listen off` unless `AGENT_BUS_LISTEN` is explicitly set.

#### Scenario: Interactive session registers listening
- **WHEN** SessionStart fires for a normal (non-subagent) conversation with no env overrides
- **THEN** the registered row has `listen_mode='normal'` and appears as a live peer

#### Scenario: Env override honored
- **WHEN** `AGENT_BUS_LISTEN=off` is set at SessionStart
- **THEN** the row registers with `listen_mode='off'`

#### Scenario: Subagent stays off by default
- **WHEN** SessionStart carries a subagent payload and no env overrides
- **THEN** the row registers with role=subagent and `listen_mode='off'`

### Requirement: Resumed Sessions Recover Listening
On `PreInvocation` (and `Stop`), if the session row is missing or its prior status was `offline`/`stopped`, the hook SHALL re-run register (recovering `listen_mode` and fresh `pid`/`pid_start`) instead of bailing on `listen=off`. A live row deliberately set `listen=off` SHALL be respected.

#### Scenario: Reaped conversation resumes and recovers
- **WHEN** a conversation whose row is `offline` + `listen=off` (reaped) fires PreInvocation
- **THEN** the hook re-registers it: `listen_mode='normal'`, fresh `pid`/`pid_start`, and live delivery works without manual `/agent-bus`

#### Scenario: Deliberately-off live session is respected
- **WHEN** PreInvocation fires for a live (`busy`/`idle`) row the user set `listen=off`
- **THEN** the hook does not re-register it to listening

#### Scenario: Missing row lazy-registers
- **WHEN** PreInvocation fires with no prior row (SessionStart never ran)
- **THEN** the hook registers the session as before

### Requirement: Bus Binary Resolution
`_bus_bin()` SHALL try, in order: `~/.local/bin/agent-bus`, `~/.local/lib/agent-bus/bin/agent-bus`, then PATH lookup of `agent-bus`.

#### Scenario: Runtime-dir binary used when local bin missing
- **WHEN** `~/.local/bin/agent-bus` is absent but the runtime-dir binary exists
- **THEN** hook bus calls execute via the runtime-dir binary
