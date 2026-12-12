# Tasks

## 1. Firewall & Priority Defaults
- [x] 1.1 Update `default_priority_for_kind(kind, target_type=None)` in `src/agent_bus/firewall.py` so `kind == "notice"` defaults to `"normal"` when `target_type in ("session", "alias")` and remains `"low"` for `board` / `project` targets. — SUPERSEDED terminology (spec 2026-12-10, specs/direct-routing-guards/spec.md:31-32): canonical target token is `direct`, not `session`; behavior implemented as spec'd (2026-12-13 audit).
- [x] 1.2 Thread `target_type` from envelope preview into `default_priority_for_kind` in `src/agent_bus/messaging.py` (`send_message`).

## 2. Self-Reply & Offline Recipient Guards
- [x] 2.1 Update `reply_message` in `src/agent_bus/messaging.py` to resolve `target` to `parent["resolved_to"] or parent["to_target"]` when `from_session == parent["from_session"]` and `to_target is None`, and raise `FirewallError("SELF_REPLY", ...)` if resolved target still equals `from_session` (unless `allow_self=True`).
- [x] 2.2 Update `send_message` (and pass-through from `reply_message`) in `src/agent_bus/messaging.py` to check recipient liveness (`status` + `is_pid_alive`) and raise `FirewallError("RECIPIENT_OFFLINE", ...)` unless `allow_offline=True` (preserving `SESSION_TOMBSTONED` precedence and live-leader rerouting for `task.result`/`decision.needed`/`blocker`).
- [x] 2.3 Add `--allow-offline` (`send`, `reply`) and `--allow-self` (`reply`) flags in `src/agent_bus/cli.py` and document in `skills/agent-bus/SKILL.md`.

## 3. Tests & Verification
- [x] 3.1 Add unit tests covering: follow-up `reply` on own `task.assign` routes to counterparty, self-reply fails `SELF_REPLY` unless `--allow-self`, direct `send`/`reply` to offline/dead PID fails `RECIPIENT_OFFLINE` unless `--allow-offline`, `task.result` live-leader failover still works, direct `notice` defaults to `normal`, and board/project `notice` stays `low`.
- [x] 3.2 Run full `pytest` suite including `tests/test_audit_hygiene.py` and fix any existing resume-queue tests that need `allow_offline=True`.
