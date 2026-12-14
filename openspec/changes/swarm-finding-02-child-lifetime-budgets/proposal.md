# Proposal

## Why

Child lifetime is unbounded and the top decile dominates spend (swarm audit finding #2,
`/tmp/swarm-findings-table.md`): Claude kids median 20 turns but p90 172, max 281 at
~92k ctx/turn (30–55M events/kid); agy children median 46 calls, p90 152, max 676 at
~216k ctx/call. Kids are 1.48B/63% (claude) and 2.60B/79% (agy) of spend, so capping the
tail is the lever, not the median kid. Today nothing caps it: `fanout_tasks`/`send_message`
(`messaging.py:2375,1351`) carry only the boolean `compact_after`; the claim TTL
(`claim_queue_task`, `DEFAULT_CLAIM_TTL=900`) is liveness, renewed indefinitely by the
headless keepalive (`headless.py:156`); the headless worker's 1800s timeout bounds one
`claude -p` call, then `--resume`s the same session forever (`_run_claude`); and the agy
hook already reads `invocationNum` per call (`bus-hook.py` PreInvocation) but never
compares it to any budget. Note the bus owns only the headless spawner — native Claude
Task kids and agy subagents are spawned in-harness — so this carries a budget contract on
the message, enforces it hard where the bus owns the child, and signals it via hooks
elsewhere (see Out of scope).

## What Changes

- `agent-bus send --max-turns N`, `agent-bus fanout --max-turns N`, and
  `agent-bus headless claude --max-turns N` set a per-task budget (`messages.max_turns`,
  NULL = unbounded, preserving current behaviour). Validation mirrors `--compact`:
  N > 0 and kind `task.assign` only, else exit 2 (`INVALID_BUDGET`); budget is part of
  the idempotency hash, stamped on every fanout slice plus a `MAX_TURNS:` board line,
  and preserved across `handoff_task` like `compact_after`.
- Headless worker enforces it: passes `--max-turns` to `claude -p` and accounts
  `num_turns` from the JSON result (today only used for NO_TURNS detection,
  `headless.py:123`). Budget breach (or timeout) replies `blocker` with
  `BUDGET_EXHAUSTED` + a checkpoint artifact staged via the existing `_fit_result`
  path — never a fake `task.result` — then rotates to a fresh session UUID
  (`started=False`, new `--session-id`) so the next task starts lean instead of
  `--resume`-ing the exhausted transcript. The master respawns by re-assigning with
  the checkpoint as artifact/`--fork`; no auto-respawn loop in v1.
- Agy hook: budget arrives via `AGENT_BUS_MAX_TURNS` env (parent spawner) or the
  claimed message, is stored in session `meta_json` at SessionStart, and PreInvocation
  compares `invocationNum` against it. At the limit it injects one
  `injectSteps` systemMessage: checkpoint progress to a file, then finish. The Stop
  hook still never traps subagents, so agy enforcement is advisory checkpointing, not
  a hard kill — stated plainly rather than faked.
- Claude/pi/opencode adapters that claim tasks surface `max_turns` in the delivered
  message so the worker can self-checkpoint; interactive harnesses the bus does not
  spawn are contract-only (no hard cap claimed).
- Cumulative accounting: headless tracks turns per claude session across tasks, so a
  session resumed for many small tasks rotates on the same budget, not only on a
  single long task.

## Capabilities

### New Capabilities
- `child-lifetime-budgets`: per-task turn/call budget carried on `task.assign`,
  enforced by the headless spawner, checkpoint-and-rotate on breach, hook-signalled
  for agy subagents.

## Impact

- Modules: `db.py` (v12 → v13 migration, `messages.max_turns`), `firewall.py`
  (`validate_budget`, mirroring `check_compact_target` placement), `messaging.py`
  (send, fanout, claim, handoff, reply), `cli.py` (`--max-turns` on send/fanout/
  headless), `headless.py` (`--max-turns` passthrough, `num_turns` accounting,
  checkpoint artifact, UUID rotation), `adapters/agy/hooks/bus-hook.py`
  (`invocationNum` budget check).
- Storage: one nullable column; NULL keeps every existing message/slice valid.
- Invariant change: headless rotation trades resumability for bounded context — a
  `blocker` reply plus checkpoint path is the only record, so masters must treat
  `BUDGET_EXHAUSTED` as re-assignable, not terminal.
- Turns/calls are the proxy because the bus has no token metering (finding #3 owns
  pi child logging); do not add context-size accounting here.
- Out of scope: pi subagent budgets/logging (#3, separate extension), native Claude
  Task-kid caps (bus cannot spawn or kill them), hard-killing agy children from a
  hook, token/context budgets, and any default cap on interactive sessions.
