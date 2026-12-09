# Proposal

## Why

Worker Sessions that sit idle between orders keep every finished task in context. A master should be able to ask a worker to compact its context right after it returns a `task.result`, so the next order starts lean. Only some Harnesses can compact on demand: pi (`ctx.compact`), opencode (`session.compact`), and Claude Code when driven headless (`claude -p --resume <id> "/compact"`). Interactive Claude Code and agy expose no hook-driven compaction, so the bus must refuse the request up front instead of silently ignoring it.

## What Changes

- `agent-bus send --kind task.assign --compact` and `agent-bus fanout --compact` set `messages.compact_after = 1`.
- The bus rejects `--compact` with `FirewallError("COMPACT_UNSUPPORTED")` (exit 2) when the target Harness cannot compact, and with `INVALID_COMPACT` on any kind other than `task.assign`.
- When the assigned worker replies `task.result` to such a task, the bus appends a `post_action: compact` record to the worker's own spool. The pi and opencode adapters compact once the Session is idle.
- New `agent-bus headless claude` worker: registers `claude-headless:<uuid>`, waits for work, runs each task with `claude -p --resume <uuid>`, replies with the result, and runs `/compact` when asked.
- Claude `session-hook.py` honours `AGENT_BUS_BRIDGE=1` (as agy already does) so the headless child never registers itself.

## Capabilities

### New Capabilities
- `compact-on-result`: Master-requested post-result compaction and the headless Claude worker.

## Impact

- Modules: `db.py` (v4 migration), `firewall.py` (`COMPACT_HARNESSES`, `check_compact_target`), `messaging.py` (send, fanout, claim, handoff, reply), `cli.py` (flags, `headless claude`), new `headless.py`, `adapters/claude/hooks/session-hook.py`, `adapters/pi/index.ts`, `adapters/opencode/index.js`.
- Storage: `messages.compact_after` (`SCHEMA_VERSION` 3 → 4).
- Invariant change: "never spawn another Harness CLI" gains one exception, the user-launched `agent-bus headless claude` worker, which owns its `claude` child.
- Security: the headless worker defaults to `--permission-mode bypassPermissions`; any Session able to message it can run commands as the user. It warns on start.
- Out of scope: `clear` (fresh session) post-action, headless agy/pi/opencode workers, compaction for interactive Claude Code.
