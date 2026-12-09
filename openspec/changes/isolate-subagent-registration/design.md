# Design: isolate-subagent-registration

## Context
- `src/agent_bus/messaging.py:155` defaults `register_session(..., listen_mode="normal")`.
- `adapters/agy/hooks/bus-hook.py` registers every conversation with no `--listen` or `--role` unless env vars are set, so subagents inherit `role=peer, listen=normal` and get blocked on `Stop` by the `NO_TOOL_CALL` waiter check (`bus-hook.py:198`).
- `adapters/pi/index.ts:299-301` defaults `listenMode = "normal"` and `envRole = "peer"` even when `ctx.hasUI` is `false` (which is true for spawned `pi` subagents).
- `list_peers` in `messaging.py` returns all online sessions regardless of `role`, and `project:<slug>` broadcasts fan out to all online sessions in the project.

## Decisions

### 1. Subagent detection in `adapters/agy/hooks/bus-hook.py`
- Add helper `_is_subagent(payload: dict) -> bool`:
  - Returns `True` if `os.environ.get("AGENT_BUS_SUBAGENT", "").strip().lower() in ("1", "true", "yes")` OR any of `payload.get("isSubagent")`, `payload.get("parentConversationId")`, `payload.get("subagent")` is truthy.
- In `_register_args(session_id, cwd, is_subagent)`:
  - If `is_subagent` and `AGENT_BUS_ROLE` is unset: pass `--role subagent`.
  - If `is_subagent` and `AGENT_BUS_LISTEN` is unset: pass `--listen off`.
- In `_session_state(session_id)`: return `(listen_mode, mode, role, waiter_active)`.
- In `Stop` handler: if `is_subagent` or `role == "subagent"` or `listen_mode == "off"`, return `{}` immediately.

### 2. Subagent detection in `adapters/pi/index.ts`
- In `session_start`:
  - `const isSubagent = /^(1|true|yes)$/i.test(process.env.AGENT_BUS_SUBAGENT ?? "") || !ctx.hasUI;`
  - If `isSubagent` and `process.env.AGENT_BUS_LISTEN` is unset: default `listenMode = "off"`.
  - If `isSubagent` and `process.env.AGENT_BUS_ROLE` is unset: default `envRole = "subagent"`.
  - Skip `fs.watch` / `pollTimer` when `listenMode === "off"` (until `/bus-listen` enables it).
  - Keep strict adapter invariant: no network imports, only `execFile` / `execFileSync`.

### 3. `list_peers` and `project:<slug>` broadcast filtering in `src/agent_bus/messaging.py`
- In `list_peers(..., include_offline=False)`: when `include_offline` is `False` (default `agent-bus peers`), add `AND role != 'subagent'` so default peer discovery shows only routable team members. `peers --all` (`include_offline=True`) continues to return all sessions including subagents.
- In `send_message` when `target_type == "project"`: filter candidate recipients with `AND role != 'subagent' AND listen_mode != 'off'`.

## Risks / Trade-offs
- **Fallback if `agy` hook payload lacks subagent fields:** If a future or current `agy` build does not populate `parentConversationId`/`isSubagent` on `SessionStart`, `AGENT_BUS_SUBAGENT=1` and `role == "subagent"` still work immediately; during implementation we will inspect a live `agy` subagent hook payload (or `bus-hook.py` fixture) to confirm the exact camelCase field name and avoid guessing.
- **Non-UI top-level `pi` scripts:** Any non-UI `pi` worker that intentionally wants bus delivery can set `AGENT_BUS_LISTEN=normal` (documented in `SKILL.md` and `adapters/README.md`).
