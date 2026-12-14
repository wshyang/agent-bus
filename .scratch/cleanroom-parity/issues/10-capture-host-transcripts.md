# Capture real-host transcripts
Type: task
Status: resolved
Blocked by: 08

## Question
Record representative transcripts (normal turn, API error, rate limit, subagent, tool error) from each installed harness, scrubbed of private content, as fixtures for real-host decoder profiles.

## Answer
Scrubbed, structure-only fixtures are in assets/fixtures/ (see [assets/fixtures/README.md](../assets/fixtures/README.md) for files, versions, allowlist and caveats). Scrubber ran read-only from $TMPDIR (python3 -I); self-check (home path, username, "@", "sk-", "Bearer", "/Users/", strings >40 chars not placeholders) found 0 hits.

- pi 1.10.0: 9 cases (header, normal, tool call+result, tool error, API error, rate limit, retry, aborted, subagent). Rate-limit error text is dropped, so only the record shape is kept.
- claude: 10 files (header, normal, tool call+result, tool error, API error, retry-like permission_retry, aborted, subagent parent, sidechain, system). Missing: real rate limit/429/529 and API-retry records (none on disk); hook payloads (StopFailure/MessageDisplay) are not transcripts and need a live run.
- opencode v2.5.1: 12 files from session_message/session_v2 only, incl. 429/free-limit with retryAfterMs, retry, aborted, subagent session (parent_id). Event-bus payloads are not persisted, so no fixture.
- agy 1.5.30: no fixtures (protobuf in SQLite, not decoded; `agy -p` not run). Schema and step_type/status counts are in the README.
