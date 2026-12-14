# Harness versions, transcript locations and record formats vs clean-room decoders

Date: 2026-12-14. Host: macOS (Darwin 25.6). Ticket: issues/08-harness-versions-formats.md.

Privacy: only paths, schema/field names, record type names and counts are recorded. No message text, prompts, code or file contents were copied. Counts are across all local sessions on this machine.

Evidence legend: [local] = observed in on-disk data or `--version`/bundle metadata. [binary] = string found in the installed executable. [web] = secondary web search, unverified locally.

## 1. Versions

| Harness | Version | How found |
| --- | --- | --- |
| pi | 1.10.0 (Homebrew cask/formula `pi-coding-agent`, `/opt/homebrew/Cellar/pi-coding-agent/1.10.0`) | `pi --version` |
| claude | 2.1.346 (Claude Code; binary `~/.local/share/claude/versions/2.1.346`) | `claude --version` |
| opencode | v2.5.1 (formula `opencode-v2`; a separate `/Applications/OpenCode.app` also exists, no CFBundleShortVersionString) | `opencode --version`, Cellar path |
| agy | CLI 1.5.30 (Caskroom `antigravity-cli/1.5.30,...`, `/opt/homebrew/bin/agy`). Separate Antigravity IDE app `/Applications/Antigravity.app` is 2.38.0, not the CLI. | `agy --version`, `defaults read` |

Note: in the user's shell `agy` is a function that appends `--dangerously-skip-permissions` (from a shell snapshot). HOSTS.md says no real version is certified; all four are now concrete targets.

## 2. Transcript locations and record formats

### pi 1.10.0 - JSONL tree
- Path: `~/.pi/agent/sessions/<cwd-encoded-dir>/<ISO-ts>_<uuid>.jsonl` (117 files, dir names like `--Users-<user>--`). Also `~/.pi/acp.log`, `~/.pi/agent/crashes.json`.
- Line 1 is `{type:"session", version:3 (int), id, timestamp, cwd}`; all 117 files are version 3.
- Entry envelope: `type, id, parentId (null for first), timestamp (ISO str)` - an id/parentId tree.
- Record types (count): message 94665, custom_message 9672, context_edit 8920, custom 829, thinking_level_change 360, model_change 244, session 117, compaction 1.
- `message.message.role`: assistant 49300, toolResult 44290, user 887, system 186, bashExecution 2.
- Assistant: `content[]` blocks (`text`, `thinking`, `toolCall`), `api, provider, model, usage{input,output,cacheRead,cacheWrite,totalTokens,cost,reasoning?}, stopReason, timestamp(int ms), responseId?, rawStopReason?, durationMs, thinkingLevel, errorMessage?, diagnostics?[{type,timestamp,details,error?}]`.
- stopReason values: toolUse 37125, error 10265, stop 1824, aborted 58, length 28.
- Tool call = block `{type:"toolCall", id, name, arguments{}, argumentsError?}`. Tool result = message role `toolResult` `{toolCallId, toolName, content[], isError(bool), durationMs, details?}`.
- API errors / rate limit: no structured code. `stopReason:"error"` + free-text `errorMessage`. Text matches: 429/rate limit 1392/1379, 503 89, 500 58, overloaded 55, timeout 42, connection 22, capacity 15, 529 1.
- Retry marker: `{type:"custom_message", customType:"pi-retry:retry", content:str, display:bool}` (8484), plus `pi-retry:continue` (7). `details` absent on retry entries.
- Subagent markers: no record type; it is a tool call `name:"subagent"` (1593), plus `acp_delegate*` tools and `bus_send/bus_reply`. Other customTypes: agent-bus, pi-continuity, pi-goal-*.

### claude 2.1.346 - JSONL
- Path: `~/.claude/projects/<cwd-with-slashes-as-dashes>/<sessionId>.jsonl` (184 files, 11 project dirs). Subagents: `<project>/<sessionId>/subagents/agent-<agentId>.jsonl` (145 of 184 files). Also `~/.claude/projects/<proj>/memory/`.
- Top-level `type` counts: attachment 28666, assistant 9411, user 6102, api-request 4771, api-request-blob 2143, last-prompt 1430, atis-latch 1400, mode 1397, api-request-route 1365, permission-mode 1322, ai-title 1134, queue-operation 841, system 489, api-request-shape 198, file-history-snapshot 197, agent-name 197, tools-used 177, file-history-delta 71, cost-state 37.
- Conversation records carry `uuid, parentUuid, isSidechain, sessionId, timestamp, cwd, version, gitBranch, entrypoint, userType, agentId?`.
- Assistant: `message{id, model, role, content[], stop_reason, stop_sequence, usage, ...}`; block types `thinking`, `text`, `tool_use`. stop_reason: tool_use 9053, end_turn 351, stop_sequence 7. Extras `requestedModel, requestRef, effort, madeBy, attributionAgent`.
- User: `message.content[]` of `tool_result` (5419) or `text`; extras `toolUseResult` (dict or str), `permissionDecision`, `sandboxViolations`, `sourceToolAssistantUUID`, `isMeta`, `isCompactSummary`.
- API error: assistant record with `isApiErrorMessage:true` (9) and top-level `error` (str: authentication_failed 7, server_error 2), `apiErrorStatus` (int), `apiErrorType` (str), `apiError`, `streamCutCause`, `failedResponseHadNoToolCall`. `message.content` is a LIST of blocks (not str). The record `type` is `assistant`, not `user`.
- Rate limit: no `rate_limit` record on disk; the binary contains `rate_limit_error`, a `rate_limit_event` flag and `/usage`-style state. Not observed in transcripts.
- system subtypes: stop_hook_summary 213, turn_duration 209, away_summary 47, compact_boundary 12, informational 4, local_command 3, permission_retry 1. No error-ish subtypes present.
- Subagent markers: `isSidechain:true` (21899 records), `agentId`, separate `subagents/agent-*.jsonl`, parent-side `Agent` tool_use (276) with `toolUseResult{isAsync,status,agentId,description,resolvedModel,prompt,outputFile,canReadOutputFile,canContinueAgent}`; `SubagentHandback` tool (132); attribution via `attributionAgent`.
- Hooks (not a transcript): the binary documents `MessageDisplay` hook input as JSON with `turn_id, message_id, index, final, delta` [binary]; `StopFailure` and `SubagentStop` hook events exist [binary].

### opencode v2.5.1 - SQLite, not files
- Path: `~/.local/share/opencode/opencode.db` (+ `-wal/-shm`). Logs `~/.local/share/opencode/log/*.log`, `tool-output/`, `snapshot/`. Config in `~/.config/opencode/`. The same DB holds `account`, `credential`, `env_secret` tables: never read those.
- Live session store is `session_v2` (197 rows; legacy `session`, `message`, `part`, `session_part`, `event` tables are all empty) and `session_message` (60285 rows: `id, session_id, type, seq, time_created, time_updated, data JSON`). Session columns include `parent_id` (173 sessions have a parent: subagents), `fork_session_id`, `idle_outcome` (succeeded 192, failed 3, interrupted 2), `tokens_*`, `cost`, `agent`, `model`.
- `session_message.type` (count): assistant 56069, synthetic 2124, idle 1118, user 562, system 294, compaction 103, model-switched 8, agent-switched 7. Ordering key is the `seq` COLUMN, session key is the `session_id` COLUMN; neither is inside `data`.
- assistant data: `time, agent, model{}, content[], snapshot, finish, rawFinish, cost, tokens{input,output,reasoning,cache}, error?, retry?{attempt,at,error}, native?`. finish: tool-calls ~54.5k, stop 1384, error 30, length 27. content blocks: `tool` 64217 (`{type,id,name,executed,state{status completed 63840|error 377},time,native?}`), `reasoning` 56121, `text` 4390 (`{type,text,native?}`).
- Errors: `data.error{type,message,[response],[status],[retryAfterMs]}`. Observed types: provider.invalid-request (status 200/400), aborted, output-limit, provider.free-limit (429, with retryAfterMs), provider.transport, provider.internal (502), provider.invalid-output, provider.unknown, unknown. The same error is mirrored on `idle` rows (`outcome`, `error`).
- Subagent markers: `session_v2.parent_id`; `session_inbox` (type synthetic, 4 rows).
- Live event bus (binary): `session.text.started/delta/ended` with schema fields `assistantMessageID, ordinal, text, native` (+ session fields) [binary]. The string `segmentID` does not occur in the binary (0 hits); `messageID` and `sessionID` do appear elsewhere.

### agy (Antigravity CLI) 1.5.30 - SQLite with protobuf blobs
- Path: `~/.gemini/antigravity-cli/conversations/<uuid>.db` (280 files; WAL-less, openable read-only only with `immutable=1`) and per-conversation `brain/<uuid>/` dirs; `history.jsonl` (prompt history: `display, timestamp, workspace, conversationId?, type?`, 461 lines), `cli.log` (glog text, `--log-file` overridable), `conversation_summaries.db`, `settings.json`. The IDE uses `~/.gemini/antigravity/conversations/*.pb`-style sibling dirs (not the CLI target).
- Per-conversation tables: `steps(idx, step_type INT, status INT, has_subtrajectory, metadata BLOB, error_details BLOB, permissions BLOB, task_details BLOB, render_info BLOB, step_payload BLOB, step_format)`, `gen_metadata(idx,data,size)`, `trajectory_meta(trajectory_id, cascade_id, trajectory_type, source)`, `executor_metadata`, `parent_references` (0 rows), `battle_mode_infos`, `trajectory_metadata_blob`.
- 59078 steps total. step_type ints: 132 (38763), 15 (16194), 101 (3428), 14 (438), 17 (159), 23 (96). status ints: 3 (55010), 5 (3614), 7 (374), 6 (71), 2 (9). 374 steps have non-empty `error_details` (equal to status 7 count). `has_subtrajectory=1`: 0 steps. No JSON fields; names of step types are not recoverable without the protobuf schema (not inspected).
- Headless print mode (`agy -p`, `--output-format text|json|stream-json`, `--input-format stream-json`) was NOT executed (it spends quota). Per web sources only: NDJSON events `init` (conversation id, called `conversation_id` by agy-acp), `step_update`, `result` (`status`, tokens, cost), `error`; a preflight error `result` can appear without `init` [web, secondary]. Verify against a harmless real run before trusting.
- Other surfaces: `agy acp` (JSON-RPC ACP stdio), `agy usage` (quota) [help output].

## 3. Comparison with clean-room decoders

Files: `cleanroom/packages/{pi,claude,opencode,agy}/decoder.ts` and `cleanroom/adapters/<h>/decoder.ts` (identical except the import path of `safe.ts`; adapters import `../sdk/safe.ts`). HOSTS.md states none is certified and these are synthetic mappings.

### pi (decoder expects the bound v3 header + message stream)
- Matches real data: header `{type:"session", version:3, id}`; `message.message.role/stopReason/errorMessage/content[].type=="text"`; retry `customType:"pi-retry:retry"` with envelope `id`; stopReason set `stop|length|toolUse|error`.
- Missing/renamed: none for the fields it reads. Header has also `timestamp, cwd` (ignored).
- Mismatch: real stopReason `aborted` (58 records) is not in the allow-list, so it returns `gap` rather than a stopped/aborted event. `retry` entries are `custom_message`, but decoder keys only on `customType`, which works.
- Ignored by decoder (any non-text path returns `[]`): toolCall blocks and toolResult messages (44k), thinking blocks, user/system/bashExecution roles, `custom_message` other than retry, `custom` (agent-bus etc.), `context_edit`, `compaction`, `model_change`, `thinking_level_change`, `usage`, `diagnostics`, `responseId`, `rawStopReason`.
- Not representable: usage/cost, tool names, subagent tool (`subagent` tool call), rate-limit classification from errorMessage (decoder passes the text to `issue()`; classification lives elsewhere).

### claude (decoder expects hook JSON, not transcript records)
- It reads hook payloads `hook_event_name` in {`MessageDisplay`,`StopFailure`}, with `session_id, turn_id, message_id, index (int), text (str), last (bool)`.
- Real MessageDisplay hook input per binary: `turn_id, message_id, index, final, delta`. So `text` is likely `delta` and `last` is likely `final` [binary, verify with a live hook run]. Either rename breaks every batch (all would be `gap`).
- `StopFailure` is real, but the decoder emits `issue("")` with no error detail; the real payload fields were not recovered (binary only mentions the event name).
- `diagnose()` (exported, transcript-record based) expects `isApiErrorMessage===true` with `message.content` as str, or `x.content`; real records have `message.content` as a list of blocks, so `[...].find(str)` yields `""` (no text). It also expects `system` records with subtype in `api_error|error|system_error|network_error|rate_limit_error`; none of those subtypes exist on disk (real subtypes listed above). Real structured fields it ignores: `error` (authentication_failed, server_error), `apiErrorStatus`, `apiErrorType`, `apiError`, `streamCutCause`.
- Ignored: every transcript record type (user/assistant turns, tool_use/tool_result, attachment, api-request*, sidechain/agentId markers, queue-operation, cost-state) since it only handles two hook events.

### opencode (decoder expects `session.text.ended` event)
- Event name `session.text.ended` exists [binary]. Real schema carries `assistantMessageID, ordinal, text, native`.
- Decoder reads `sessionID, segmentID, messageID, seq, role, visible, text`. Missing or renamed: `segmentID` (absent in binary), `messageID` (real: `assistantMessageID`), `seq` (real durable ordering is `session_message.seq` column; event has `ordinal`), `role` and `visible` (no such fields; assistant text is implied by the part). Net effect: real events would all `gap`.
- Persisted form is SQLite `session_message`, not events; the `event` table is empty.
- Ignored: all other types (tool parts, reasoning, step.*, idle, error rows with `provider.free-limit`/429 + `retryAfterMs`, compaction, `parent_id` subagent linkage, usage/cost).

### agy (decoder expects headless NDJSON `init` + `result`)
- Reads `init{conversation_id}` then `result{conversation_id, turn (int), status in {"success","error"}, response (str)}`.
- Web sources suggest `init` has `conversation_id` (plausible) but `result.status` is e.g. "SUCCESS" (uppercase) and there is no confirmed `turn` or `response` field [web, unverified]. Not verified locally; treat `turn`, `response`, lowercase `status` as unconfirmed.
- Interactive/native transcripts are protobuf in SQLite (`steps`), unparseable by this decoder (consistent with HOSTS.md "interactive Agy has no transcript parser").
- Ignored: `step_update`, `error` event, tokens/cost, tool steps, ACP stream.

### health.py (`src/agent_bus/health.py`) classification
- `classify_error_text` keyword rules (429/rate limit -> quota_429; credit/quota/billing -> out_of_credits; timeout/network/connection -> network_timeout; 500/502/503/520/overloaded -> api_5xx; else harness_error).
- pi: correct on real data (`stopReason=="error"` + `errorMessage`; `stop|length|toolUse` resets; retry customType). Gap: `aborted` is neither error nor reset. Real text hits (429 ~1390, 503, 500, overloaded, timeout) are covered; "529" falls through to api_5xx only if "500/502/503/520" substring matches (it does not), so 529 -> harness_error.
- claude: `isApiErrorMessage` branch reads `message.content` only if a str; real is a list -> category derived from `""` -> `harness_error`, losing authentication/403/server_error. Real `error`/`apiErrorStatus` fields unused. The `system` subtype branch requires "error" in the subtype; no real subtype matches.
- Transcript path lookup: pi `~/.pi/agent/sessions/*/ *_<id>.jsonl` and claude `~/.claude/projects/*/<id>.jsonl` match real layout (claude subagent files under `<session>/subagents/` are not covered).
- opencode and agy have no transcript classifier (no JSONL exists; both are SQLite). opencode has structured `error.type/status` that would classify without keyword matching (free-limit 429, internal 502).
- Orig adapters (`adapters/{pi,claude,opencode,agy}`) are hook/plugin installers; opencode adapter listens to `session.idle/status/deleted` and `info.parentID` events, matching the SDK event bus rather than the DB.

## 4. Findings summary
1. pi is the only harness whose real format matches the decoder (header v3, assistant stopReason, retry customType); gap: `aborted`.
2. claude decoder targets hook payload names that likely differ from real (`last/text` vs `final/delta`); `diagnose()` and health.py assume str content and nonexistent subtypes, while real API errors use `error`/`apiErrorStatus`/`apiErrorType` and list content.
3. opencode decoder fields (`segmentID, messageID, seq, role, visible`) do not match real `session.text.ended` (`assistantMessageID, ordinal, text, native`); persisted data is SQLite.
4. agy native storage is protobuf SQLite; headless stream-json shape is unverified locally.
5. Open verification items needing a live run: Claude MessageDisplay/StopFailure payloads, opencode event payload incl. session field name, agy `-p --output-format stream-json` output.

Sources: local files listed above; web search results (secondary): paperclipai/paperclip PR 12925, kstost/cokacdir docs how-to-use-agy-antigravity.md, multica-ai/multica PR 8734, hicder/agy-acp.
