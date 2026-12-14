# Identify installed harness versions and transcript formats
Type: research
Status: resolved
Blocked by: none

## Question
Which versions of pi, claude, agy and opencode are installed on this machine, where do their transcripts live, and how do their formats differ from the clean-room synthetic decoders (packages/*/decoder.ts, adapters/*)?

## Answer
Installed: pi 1.10.0, claude 2.1.346, opencode v2.5.1, agy CLI 1.5.30 (Antigravity IDE app is a separate 2.38.0). Transcripts: pi and claude are JSONL (`~/.pi/agent/sessions/*/`, `~/.claude/projects/*/[<id>/subagents/]`); opencode is SQLite (`~/.local/share/opencode/opencode.db`, `session_message`); agy is protobuf-in-SQLite (`~/.gemini/antigravity-cli/conversations/*.db`).
- pi decoder matches reality (v3 header, stopReason, `pi-retry:retry`); gap: stopReason `aborted`.
- claude decoder expects hook fields `text`/`last`; the binary documents `delta`/`final`. health.py assumes string content and nonexistent system subtypes; real API errors are assistant records with `error`, `apiErrorStatus`, `apiErrorType` and list content.
- opencode decoder fields (`segmentID`, `messageID`, `seq`, `role`, `visible`) do not match `session.text.ended` (`assistantMessageID`, `ordinal`, `text`, `native`).
- agy headless NDJSON shape is unverified locally (not run; web sources only).
Full detail: [research/harness-versions-formats.md](../research/harness-versions-formats.md)
