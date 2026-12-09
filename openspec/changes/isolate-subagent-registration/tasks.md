# Tasks

## 1. Core Bus Filtering
- [x] 1.1 Update `list_peers` in `src/agent_bus/messaging.py` to exclude `role == "subagent"` when `include_offline=False` (default `peers`), while still returning them under `peers --all`.
- [x] 1.2 Update `project:<slug>` broadcast recipient selection in `src/agent_bus/messaging.py` to exclude sessions with `role == "subagent"` or `listen_mode == "off"`.

## 2. Harness Adapters
- [x] 2.1 Update `adapters/agy/hooks/bus-hook.py` to detect subagent payloads / `AGENT_BUS_SUBAGENT=1`, register them as `--role subagent --listen off`, and never block `Stop` termination for `role == "subagent"` or subagent payloads.
- [x] 2.2 Update `adapters/pi/index.ts` so non-UI (`!ctx.hasUI`) or `AGENT_BUS_SUBAGENT=1` sessions default to `--role subagent --listen off` unless `AGENT_BUS_LISTEN` / `AGENT_BUS_ROLE` are explicitly set, and avoid starting spool watchers while `listenMode === "off"`.

## 3. Docs & Verification
- [x] 3.1 Document subagent isolation and `AGENT_BUS_SUBAGENT` / `AGENT_BUS_LISTEN` overrides in `skills/agent-bus/SKILL.md` and `adapters/README.md`.
- [x] 3.2 Add unit and adapter tests covering: `peers` vs `peers --all` subagent filtering, `project:*` broadcast excluding subagents and `listen=off`, `bus-hook.py` `Stop` allowing subagent exit, and `pi` adapter non-UI default registration.
- [x] 3.3 Run `pytest` including `tests/test_audit_hygiene.py`.
