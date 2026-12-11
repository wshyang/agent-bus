# Proposal

## Why

agy sessions sometimes never appear on the bus: the owner has to type `/agent-bus` to make the session register. Investigation against live evidence (repo @ `bde8a45`, installed plugin at `~/.gemini/config/plugins/agent-bus/`, agy logs, bus audit DB) found the failure is silent by construction and has three compounding causes:

1. **Every hook failure is swallowed.** `adapters/agy/hooks/bus-hook.py:_run_bus` discards exit codes and stderr (5s timeout), and `SessionStart` prints `{}` even when `register` failed. agy's own log only records "hooks loaded" (`hooks_manager.go: loaded 2 named hooks`) — hook invocations and failures leave no trace anywhere, so a broken registration is indistinguishable from a working one.
2. **Registration depends on relative-path and PATH luck.** `hooks.json` invokes `python3 ./hooks/bus-hook.py`, which resolves only if agy runs hooks with cwd = plugin root (the hook payload `cwd` is the workspace). `_bus_bin()` falls back to a bare `agent-bus` PATH lookup when `~/.local/bin/agent-bus` is absent; hook environments may not carry that PATH, and the resulting `OSError` is swallowed per (1).
3. **Resumed conversations fall into a dead listen-off trap.** `register_session` already defaults `listen_mode="normal"` (`messaging.py:263`); the 135/162 `listen_mode='off'` agy rows in the live DB were set off when sessions were reaped/deregistered (`messaging.py:423,519` set `status='offline', listen_mode='off'`). When such a conversation resumes, `PreInvocation` runs `heartbeat --status busy` (`bus-hook.py`), which **succeeds** on the existing offline row — flipping status to busy but leaving `listen_mode='off'` and stale `pid`/`pid_start` — then the hook sees `listen_mode == 'off'` and bails silently, forever, until the user types `/agent-bus`. This is the owner report exactly.

DB evidence: 166 `session.registered` events / 162 distinct agy sessions, cwd spread over 9 workspace dirs (expert-winner 89, AAI3 56, agent-bus 5, …) — registrations do happen when the paths above line up; failures leave no rows and no logs.

## What Changes

- `hooks.json` command becomes install-time absolute: `install.sh` rewrites `./hooks/bus-hook.py` to `${AGY_PLUGIN_DIR}/hooks/bus-hook.py` in the *installed* copy, so resolution never depends on hook-process cwd. The repo `hooks.json` keeps the relative path (direct repo checkouts keep working without install). (If a first implementation task verifies agy substitutes a plugin-root variable in hook commands, prefer it; install-time rewrite is the fallback that works under both cwd semantics.)
- `bus-hook.py` failure surfacing: `_run_bus` captures rc/stderr; failures append to a bounded debug log at `<bus_root>/agy-hook.log` — `<bus_root>` honors `AGENT_BUS_DIR`, else `/tmp/agent-bus-$UID` (mirroring `adapters/claude/hooks/session-hook.py:_bus_root`) — created `0o600`, symlink refused, disabled by `AGENT_BUS_AGY_HOOK_LOG=off`. Register/heartbeat failures and empty-`conversationId` bail-outs are logged with the event name. Hook stdout contract is unchanged (`{}` / injectSteps / continue) and hooks still never block the agent.
- Resumed-session recovery: `PreInvocation` (and `Stop`) re-run register when the session row is missing **or** was `offline`/`stopped` (stale pid) — recovering `listen_mode` and fresh `pid`/`pid_start` automatically. A live row the user deliberately set `listen=off` is respected (no re-register loop).
- Payload-key tolerance: accept `conversation_id` / `hook_event_name` snake_case fallbacks alongside camelCase; bail-outs are logged instead of silent.
- Explicit listen: `_register_args` passes `--listen normal` explicitly for non-subagents (clarity; matches the server default), `AGENT_BUS_LISTEN` env still overrides; subagents stay `off` unless explicitly overridden.
- `_bus_bin()` candidates, in order: `~/.local/bin/agent-bus`, `~/.local/lib/agent-bus/bin/agent-bus` (the runtime dir `install.sh` already requires), then PATH.
- Tests: hook cwd-independence (installed command executes from an unrelated cwd), snake_case payload register, listen default, failure logging with a fake failing bus binary, empty-conversation bail logging, resumed-offline-session recovery (PreInvocation re-registers, fresh pid/listen), deliberately-off live session respected.

## Capabilities

### New Capabilities
- `agy-auto-registration`: agy lifecycle hooks reliably auto-register sessions (visible + listening) on SessionStart/PreInvocation, recover resumed/reaped conversations automatically, independent of hook cwd/PATH, with diagnosable failures.

## Impact

- Modules: `adapters/agy/install.sh` (rewrites the installed hooks.json command to an absolute path), `adapters/agy/hooks/bus-hook.py` (`_run_bus` surfacing, payload fallbacks, explicit listen, bin candidates, resumed-session re-register). The repo `adapters/agy/hooks.json` is unchanged. The installed copy at `~/.gemini/config/plugins/agent-bus/` is refreshed by reinstalling.
- No core `src/agent_bus/*` changes; the bus CLI contract is unchanged. No new dependencies (stdlib only, as today).
- Out of scope: changing register's listen default for other harnesses; agy-side hook invocation logging; the `/agent-bus` manual flow (kept as a fallback — it should become rarely needed).
