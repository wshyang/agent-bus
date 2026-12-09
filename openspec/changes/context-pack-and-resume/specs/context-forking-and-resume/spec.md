# Spec Delta

## Purpose

Provides portable firewall-bounded Context Packs for warm cross-harness onboarding (`--fork`), resumable Stopped Slots across process restarts, and AGY `Stop`-hook mid-turn mail continuation.

## ADDED Requirements

### Requirement: Firewall-Bounded Portable Context Packs and Zero-Copy Artifacts
`agent-bus context create --name <slug> --summary <text|--summary-file> [--files <paths...>] [--artifact <path>]` SHALL store a `context_packs` record (`<= 8192` byte summary) with zero-copy hardlinked (copy-fallback on cross-device links) read-only (`0400`) files under the bus root, inspectable via `agent-bus context show|list`. `send`, `post`, and `fanout` SHALL accept `--fork <pack_id|@alias>`.

#### Scenario: Create Context Pack with zero-copy read-only artifacts
- **WHEN** a Session creates a Context Pack with a concise summary and two verified local files
- **THEN** the pack directory is created with `0700` permissions, linked files are `0400` read-only (hardlinked on same filesystem), and `context show` returns the `pack_id`, summary, and file list

#### Scenario: Reject oversized Context Pack summary at firewall
- **WHEN** a caller supplies a Context Pack summary exceeding `8192` bytes
- **THEN** the command fails with `BODY_TOO_LARGE` and exits with code `2`

#### Scenario: Fork Context Pack onto dispatch via pack ID or Session alias
- **WHEN** a caller runs `send`, `post`, or `fanout` with `--fork @researcher`
- **THEN** the bus resolves `@researcher`'s latest Context Pack (or Project Master checkpoint) and attaches its `pack_id` and artifact paths to the dispatched envelope

### Requirement: Resumable Stopped Alias Slots Across Process Restarts
When a Session with an `@alias` exits or runs `deregister` without `--purge`, it SHALL enter `status = 'stopped'` for `--resume-ttl` seconds (default `86400`), preserving its `@alias`, Worktree Workspace ownership, Swarm Ledger tasks, and queued Mentions. Re-registering with `--alias <same>` SHALL reclaim the Stopped Slot atomically and return a `resume_brief`.

#### Scenario: Preserve Stopped Slot and queued Mentions across Harness exit
- **WHEN** `@worker-1` exits without `--purge` and another Session posts `@worker-1 please check auth` on `board:<project>`
- **THEN** `@worker-1` transitions to `stopped`, its `@alias` stays reserved, and the Board Post Mention queues cleanly for `@worker-1`

#### Scenario: Reclaim Stopped Slot and receive resume brief on restart
- **WHEN** a restarted Harness registers with `--alias worker-1` before `resume_ttl` expires
- **THEN** the new Session reclaims `@worker-1`'s queued Mentions, active Worktree Workspace, and latest Context Pack in its registration `resume_brief`

#### Scenario: Purge or expire Stopped Slot cleanly
- **WHEN** `deregister --purge` runs or `resume_ttl` expires during reaping
- **THEN** the Session transitions to `offline` and releases the `@alias` reservation

### Requirement: Antigravity Stop-Hook Mid-Turn Mail Continuation
In `adapters/agy/hooks/bus-hook.py`, when `Stop` runs with `continuationActive` false and `listen_mode` set to `normal` or `all`, the hook SHALL drain unread `urgent` and `normal` inbox/board-mention messages and emit `{"decision": "continue", "reason": "<digest>"}`. When `continuationActive` is true, `listen_mode` is `off`, or only `low` notices exist, it SHALL emit `{}`.

#### Scenario: Continue AGY turn on mid-turn normal mention
- **WHEN** a `normal` Board Post `@agy-worker` arrives while an `agy` turn is running and `Stop` fires with `continuationActive=false`
- **THEN** the hook marks the mail delivered and returns `decision = "continue"` with the coalesced untrusted digest

#### Scenario: Avoid infinite continuation loop and stay silent when off
- **WHEN** `Stop` fires with `continuationActive=true` or `listen_mode="off"` or only `low` priority notices unread
- **THEN** the hook prints `{}` and does not inject any messages
