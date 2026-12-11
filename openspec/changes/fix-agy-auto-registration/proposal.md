# Proposal

## Why

agy sessions sometimes never appear on the bus: the owner has to type `/agent-bus` to make the session register. Investigation against live evidence (repo @ `bde8a45`, installed plugin at `~/.gemini/config/plugins/agent-bus/`, agy logs, bus audit DB) found the failure is silent by construction and has three compounding causes:

1. **Every hook failure is swallowed.** `adapters/agy/hooks/bus-hook.py:_run_bus` discards exit codes and stderr (5s timeout), and `SessionStart` prints `{}` even when `register` failed. agy's own log only records "hooks loaded" (`hooks_manager.go: loaded 2 named hooks`) — hook invocations and failures leave no trace anywhere, so a broken registration is indistinguishable from a working one.
2. **Registration depends on relative-path and PATH luck.** `hooks.json` invokes `python3 ./hooks/bus-hook.py`, which resolves only if agy runs hooks with cwd = plugin root (the hook payload `cwd` is the workspace). `_bus_bin()` falls back to a bare `agent-bus` PATH lookup when `~/.local/bin/agent-bus` is absent; hook environments may not carry that PATH, and the resulting `OSError` is swallowed per (1).
3. **Hook-registered sessions land `listen=off`.** The hook passes no `--listen` (env unset), so registrations default off: 135 of 162 agy session rows in the live DB are `listen=off`. The session exists but is inactive for live delivery until the manual `/agent-bus` flow enables listening — matching the owner report.

DB evidence: 166 `session.registered` events / 162 distinct agy sessions, cwd spread over 9 workspace dirs (expert-winner 89, AAI3 56, agent-bus 5, …) — registrations do happen when the paths above line up; failures leave no rows and no logs.

## What Changes

- `hooks.json` command becomes install-time absolute: `install.sh` generates the installed `hooks.json` with the concrete plugin path (e.g. `python3 /Users/<u>/.gemini/config/plugins/agent-bus/hooks/bus-hook.py`) so resolution never depends on hook-process cwd. (If a first implementation task verifies agy substitutes a plugin-root variable in hook commands, prefer it; absolute generation is the fallback that works under both cwd semantics.)
- `bus-hook.py` failure surfacing: `_run_bus` captures rc/stderr; failures append to a bounded debug log at `/tmp/agent-bus-$UID/agy-hook.log` (disable via `AGENT_BUS_AGY_HOOK_LOG=off`). Register/heartbeat failures and empty-`conversationId` bail-outs are logged with the event name. Hook stdout contract is unchanged (`{}` / injectSteps / continue) and hooks still never block the agent.
- Payload-key tolerance: accept `conversation_id` / `hook_event_name` snake_case fallbacks alongside camelCase; bail-outs are logged instead of silent.
- Default listen: non-subagent hook registration defaults to `--listen normal` (env `AGENT_BUS_LISTEN` still overrides; subagents stay `off` unless explicitly overridden).
- `_bus_bin()` candidates, in order: `~/.local/bin/agent-bus`, `~/.local/lib/agent-bus/bin/agent-bus` (the runtime dir `install.sh` already requires), then PATH.
- Tests: hook cwd-independence (generated command executes from an unrelated cwd), snake_case payload register, listen default, failure logging with a fake failing bus binary, empty-conversation bail logging.

## Capabilities

### New Capabilities
- `agy-auto-registration`: agy lifecycle hooks reliably auto-register sessions (visible + listening) on SessionStart/PreInvocation, independent of hook cwd/PATH, with diagnosable failures.

## Impact

- Modules: `adapters/agy/hooks.json` (becomes an install-time template), `adapters/agy/install.sh` (generates the installed hooks.json), `adapters/agy/hooks/bus-hook.py` (`_run_bus` surfacing, payload fallbacks, listen default, bin candidates). The installed copy at `~/.gemini/config/plugins/agent-bus/` is refreshed by reinstalling.
- No core `src/agent_bus/*` changes; the bus CLI contract is unchanged. No new dependencies (stdlib only, as today).
- Out of scope: changing register's global default listen for other harnesses; agy-side hook invocation logging; the `/agent-bus` manual flow (kept as a fallback — it should become rarely needed).
