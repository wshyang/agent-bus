# Proposal: swarm-finding-12-agy-waiter-arm-from-hook

## Why

Finding #12 of the 2026-12-13 swarm token audit (`/tmp/swarm-findings-table.md`): agy's Stop hook spends a whole model call just to arm its own background waiter.

Today `adapters/agy/hooks/bus-hook.py` Stop handling (~lines 190-235):

- Clean turn-end (`terminationReason == "NO_TOOL_CALL"`, no unread mail, no active waiter, `listen != off`, auto-wait enabled): returns `{"decision": "continue", "reason": ...}` telling the model to start `_wait_command(mode, session_id)` — `agent-bus --session <id> wait --once --heartbeat --coalesce-ms 1500` (+ `--queues` for `subagent-host`) — via `run_command` (`WaitMsBeforeAsync=500`), then end briefly. That `continue` forces one extra full-context model call per clean turn-end whenever the waiter is disarmed; the only payload is arming boilerplate.
- Mail-during-turn: the same `continue` carries a real digest (productive) but also appends a "Before ending your turn, arm ..." run_command instruction when no waiter is active.

Scale is small today (audit #12: digests mostly piggyback via PreInvocation — only 6 in FTS; 18 sessions ever armed; ≤277 spool deliveries, upper bound; ≥12 forced arms visible in FTS, a floor). But the tax is per-clean-turn-end × every listen-enabled agy session, and each forced call re-sends resident context (agy ctx/call median ~216k events, finding #2; 92.7% cacheRead). Arming needs no model: `wait_for_messages` (`src/agent_bus/messaging.py:2859-3100`) already blocks on kernel kqueue, coalesces 1500ms, heartbeats 30s, exits on parent death, and holds a per-session flock (`acquire_waiter_lock`, `src/agent_bus/spool.py:79-108`) visible via `whoami waiter_active`. Only the spawn site is wrong: the hook asks the model to be its process supervisor.

## What Changes

Arm the waiter from the Stop hook itself; never spend a model turn on it. Hook-only change — `messaging.py`, `cli.py`, `spool.py` reused as-is.

- **Clean path:** on `NO_TOOL_CALL`, no unread mail, no active waiter, auto-wait on, listen enabled, not subagent, no continuation: spawn detached and return `{}` (turn actually ends): `subprocess.Popen([_bus_bin(), "--session", session_id, "wait", "--once", "--heartbeat", "--coalesce-ms", "1500"] + (["--queues"] if subagent-host), stdin=DEVNULL, stdout=<digest fd>, stderr=<same>, start_new_session=True, close_fds=True)`. `_wait_command` becomes an argv builder (session pinning kept: process-level env ids go stale when agy switches conversations). Spawn failure is swallowed to `{}` like `_run_bus` errors — a failed arm must never trap the turn.
- **Mail-during-turn path:** keep `decision: continue` with the digest (model must see it), drop the "arm via run_command" suffix, call the same spawn helper (existing `waiter_active` + `_auto_wait_enabled()` guards). `continue` then happens only for content.
- **Digest preservation:** a hook-spawned waiter's stdout is not observed by agy (it tracks only its own `run_command` processes), and `_drain_once` marks mail delivered (`fetch_inbox(mark_delivered=True)`), so discarding stdout loses digests. Redirect stdout to per-session `waiters/<safe-session>.digest` under the bus root (root resolution mirrors `paths.bus_root`: `$AGENT_BUS_DIR` else `/tmp/agent-bus-$UID`; sanitisation mirrors `paths.safe_spool_name` — the hook is standalone and must not import `agent_bus`), mode 0600. `PreInvocation` drains it first — after the listen-off early return, before the inbox check — injecting non-empty content once via existing `injectSteps`, then clearing the file; empty/absent = no-op. Idle delivery thus piggybacks on next invocation (the common case, audit #12), while the armed waiter still supplies flock tiering signal and 30s heartbeat.
- **Idempotence:** check `waiter_active` before spawning; on a stale read the flock makes double-spawn harmless (loser exits `already_waiting`, `cli.py` wait handler; hook still returns `{}`). Waiter is `--once`: exits after one batch or on `parent_gone` (recorded agy pid dies); next clean Stop re-arms — now a local `Popen`, not a model call.
- **Preserved guards:** subagent payloads, `role == subagent`, `listen_mode == off`, `continuationActive` → `{}` with no spawn; `AGENT_BUS_AGY_AUTO_WAIT=0` disables hook-arming; non-`NO_TOOL_CALL` (e.g. `USER_CANCELED`) never spawns/traps. Stop's `idle` heartbeat unchanged.
- **Survival spike (gate):** in a live agy conversation verify a `start_new_session` hook child survives hook exit/turn-end process-group cleanup, holds the flock, and its digest injects at next PreInvocation. If agy reaps hook descendants, fall back to spawn-nothing + `{}` (existing PreInvocation inbox piggyback): tax still removed, only idle heartbeat/flock lost. Record outcome in successor tasks; don't claim proactive push survives unless spike shows an agy-observed channel.

Non-goals: no `wait_for_messages`/spool/kqueue/coalesce/tiering changes, no new CLI flags, no pi/claude adapter changes, no model-facing arming text in any hook output.

## Capabilities

### New Capabilities
- `agy-hook-armed-waiter`: Stop hook spawns the bus waiter detached, returns `{}` on clean turn-ends, preserves digests via a per-session digest file drained at PreInvocation, never forces a model call to arm listening.

### Modified Capabilities
- None. Bus waiter behaviour unchanged; only the agy adapter's spawn site moves from model `run_command` to the hook.

## Impact

- Implementation (later change): `adapters/agy/hooks/bus-hook.py` (Stop paths, spawn helper, digest drain); `tests/test_spools_and_wait.py` (`test_agy_hook_waiter_coordination_and_auto_rearm_guard` flips `decision: continue` → `{}` + flock held; cleanup kills pid from `waiters/<session>.lock`); `tests/test_subagent_isolation.py` guards unchanged; agy adapter docs updated there.
- Acceptance: clean `NO_TOOL_CALL` Stop returns exactly `{}` and flock becomes held, zero extra model calls; no hook output contains run_command arming instructions; mail-during-turn Stop still continues with digest, no arming suffix; waiter-received mail appears exactly once at next PreInvocation; subagent/listen-off/`continuationActive`/`AGENT_BUS_AGY_AUTO_WAIT=0`/`USER_CANCELED` → `{}` and no spawn; double Stop = one flock holder.
- Storage: one mode-0600 digest file per armed session under bus-root `waiters/`, cleared on drain; no schema changes.
- Risk: detached-child survival across agy teardown is the one unknown (spike gate + fallback above); a waiter dying pre-delivery leaves an empty digest file (no-op at PreInvocation) and undrained mail remains covered by the existing inbox path.
