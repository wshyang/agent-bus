# Tasks

- [x] 1.1 `sessions.tombstoned_at`, guarded `_migrate_v4_to_v5`, `SCHEMA_VERSION = 5`; `register_session` clears it.
- [x] 1.2 `src/agent_bus/tombstone.py`: `SessionStores`, per-call index, `session_file_state`, `tombstone_dead_sessions`.
- [x] 2.1 `list_peers` calls it; `SESSION_TOMBSTONED` guard in `send_message`, `fanout_tasks`, `handoff_task`.
- [x] 2.2 `peers` text marker.
- [x] 3.1 `openspec/config.yaml` invariant, `skills/agent-bus/SKILL.md`, `GLOSSARY.md`; tests green; dry run on a bus copy.
