# Tasks

## 1. Schema v4 and capability rule
- [x] 1.1 `messages.compact_after` in `SCHEMA_SQL`, guarded `_migrate_v3_to_v4`, `SCHEMA_VERSION = 4` (`src/agent_bus/db.py`).
- [x] 1.2 `COMPACT_HARNESSES`, `check_compact_target` (`src/agent_bus/firewall.py`).

## 2. Messaging and CLI
- [x] 2.1 `send_message` / `fanout_tasks` `compact`; `claim_queue_task` filter; `handoff_task` re-check; `reply_message` self-spool record.
- [x] 2.2 `send --compact`, `fanout --compact`, `headless claude` (`src/agent_bus/cli.py`).

## 3. Workers and adapters
- [x] 3.1 `src/agent_bus/headless.py`; `AGENT_BUS_BRIDGE` exit in `adapters/claude/hooks/session-hook.py`.
- [x] 3.2 pi `agent_settled` + `ctx.compact`; opencode `session.idle` + `session.compact`.

## 4. Docs and verification
- [x] 4.1 `skills/agent-bus/SKILL.md`, `openspec/config.yaml` invariant exception; `python3 -m unittest discover -s tests -v` green.
