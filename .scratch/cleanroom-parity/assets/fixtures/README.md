# Real-host transcript fixtures (scrubbed, structure only)

Captured 2026-12-14 from local transcripts of pi 1.10.0, claude 2.1.346 (records carry versions 2.1.333-2.1.345), opencode v2.5.1, agy CLI 1.5.30. Ticket: issues/10-capture-host-transcripts.md. Format background: research/harness-versions-formats.md.

Each `.jsonl` is a few real records picked by structure (most keys among matches under 20 KB), run through the scrubber: all keys, record and type names, booleans and numbers kept; strings kept only for the allowlist below; ids hashed; every other string is `"<redacted:N>"` (N = original length). Free text (including `errorMessage`, `apiError`, message text, cwd, titles, branches) is therefore not present; case selection used the raw text (e.g. regex 429|rate limit|overloaded|529|quota on pi `errorMessage`) but the text is not kept. Note numbers (token counts, durations, epoch-ms timestamps) are kept as-is.

Allowlist (key name -> value kept if it matches `[A-Za-z0-9_.:-]{1,40}`): type, role, subtype, stopReason, rawStopReason, stop_reason, customType, apiErrorType, apiErrorStatus, name, toolName, status, finish, rawFinish, outcome, idle_outcome, model, api, provider, entrypoint, userType, effort, madeBy, streamCutCause, thinkingLevel, permissionMode, mode, step_type, trajectory_type, source, step_format, kind, version, level, and claude's string `error` enum. Keys that are `id`, `*Id`, `*_id`, `*uuid`, `requestRef`: `"<id:8hex sha256>"`. Keys longer than 40 chars or containing `/`, `@` or spaces would be hashed (none occurred).

## pi (1.10.0, session JSONL v3) - fixtures/pi/
session_header, assistant_normal (stopReason stop), tool_call_result (toolUse assistant + toolResult), tool_error (toolResult isError true), api_error (stopReason error, non-429), rate_limit (stopReason error whose raw errorMessage matched 429/rate limit/overloaded; text dropped), retry (`custom_message` customType `pi-retry:retry` with 2 preceding records), aborted (stopReason aborted), subagent (assistant `subagent` toolCall + toolResult).
Missing: none. Caveat: rate_limit has no recoverable status text; classification by errorMessage cannot be tested from this fixture alone.

## claude (2.1.3xx, project JSONL) - fixtures/claude/
session_header (first 3 records of a session; claude has no header record), assistant_normal (end_turn), tool_call_result (assistant tool_use + matching user tool_result, non-adjacent in real files), tool_error (tool_result is_error true), api_error (`isApiErrorMessage:true`, `error:"server_error"`, `streamCutCause`, list content; only 1 such record has a non-null shape, no `apiErrorStatus`/`apiErrorType` present in it), retry (`system` subtype `permission_retry`, the only retry-like record on disk), aborted (user text beginning "[Request interrupted", text redacted), subagent_parent (Agent tool_use + tool_result with `toolUseResult`), subagent_sidechain (`isSidechain:true`, from `subagents/agent-*.jsonl`), system_turn_duration (generic `system` record sample; actual subtype per file).
Missing: rate limit/429/529/overloaded (none observed on disk; only the `isApiErrorMessage` shape above); API retry record (no api-retry record observed); `StopFailure`/`MessageDisplay` hook payloads (hooks are not transcripts; need a live hook run).

## opencode (v2.5.1, SQLite) - fixtures/opencode/
Read only `session_message` and `session_v2` (read-only, immutable). Each line is a row: `{id, session_id, type, seq, time_created, time_updated, data}` (session_v2 rows: all columns).
assistant_normal (finish stop), tool_call_result (completed tool block), tool_error (tool state.status error), api_error (error.type provider.* non-429), rate_limit (error.status 429 / provider.free-limit, with retryAfterMs), retry (assistant `retry{attempt,at,error}`), aborted (error.type aborted), idle_error (`idle` row mirroring error), synthetic, user_system_compaction (user/system/compaction/switch rows), session_header (session_v2 root row), subagent_session (session_v2 row with parent_id).
Missing: none of the requested cases. Caveat: live event-bus payloads (`session.text.ended`) are not persisted, so no fixture; the research ticket's decoder-field question stays open.

## agy (CLI 1.5.30, SQLite + protobuf) - no fixtures possible
Content is protobuf in BLOB columns, not decoded, `agy -p` not run. Recorded only schema and enum counts (268 conversation DBs, 59078 steps, read-only immutable).
Tables: trajectory_meta(trajectory_id, cascade_id, trajectory_type int, source int); steps(idx PK, step_type int, status int, has_subtrajectory, metadata/error_details/permissions/task_details/render_info/step_payload BLOB, step_format int); gen_metadata(idx, data BLOB, size); executor_metadata(idx, data BLOB); parent_references(idx, data BLOB); trajectory_metadata_blob(id, data BLOB); battle_mode_infos(idx, data BLOB).
step_type counts: 132=38763, 15=16194, 101=3428, 14=438, 17=159, 23=96. status counts: 3=55010, 5=3614, 7=374, 6=71, 2=9.
(step_type, status, has non-empty error_details) counts: 15/7/err=28, 132/7/err=346 (all 374 status-7 steps have error_details; no other step has them); 132/2=9, 15/6=19, 132/6=52.
Not covered: every case (names of step types unknown without the protobuf schema; headless stream-json shape unverified).
