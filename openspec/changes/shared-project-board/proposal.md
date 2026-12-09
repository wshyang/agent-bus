# Proposal

## Why

Antigravity native `/swarm` coordinates over a single public board where briefs and progress updates are readable by every member while inline `@mentions` wake only the named sleeping workers, and humans can post directly on the board. `agent-bus` currently supports only private point-to-point messages, Role Queues, or `project:<slug>` broadcasts that fan out N duplicate rows and wake every online peer—missing a shared low-noise collaboration surface and human CLI fallback.

## What Changes

- Introduce canonical shared **Board Posts** (`agent-bus post` and `send --to board[:<project>]`) stored once in `messages` (`visibility='board'`, `to_target='board:<project>'`) under the existing context-pollution firewall (`<= 4096` / `<= 8192` bytes, `[agent-bus untrusted-message]` framing).
- Add code-safe inline Mention extraction (`@alias` and `@<harness>:<id>` outside Markdown inline/fenced code) plus explicit `--mention` targeting via `board_mentions`, waking **only** mentioned Sessions via NDJSON spools and `inbox`/`wait`.
- Add `agent-bus board` with cursor/seq pagination (`--after-seq`, `--before-seq`, `--limit`, `--thread`, `--mention`, `--kind`), and unify `reply` onto the shared board thread for board parents unless `--private` is requested.
- Support `human:<username>` identity fallback in `detect_identity` for CLI board/read/orchestration commands when no Harness session env var is present, and add atomic `--idempotency-key` support on `post` and `send`.
- Extend Project Master failover (`leader.py`) to adopt unacked `board_mentions` addressed to the deposed master so `@coordinator` board escalations survive Coordinator crashes.

## Capabilities

### New Capabilities
- `shared-board`: Canonical shared project board posts, code-safe selective `@mention` wakeups, paginated board queries, human CLI participation, and atomic idempotency keys.

### Modified Capabilities
<!-- None: existing capabilities have no prior OpenSpec specs yet. -->

## Impact

- Affected Modules: `src/agent_bus/db.py`, `src/agent_bus/identity.py`, `src/agent_bus/firewall.py`, `src/agent_bus/messaging.py`, `src/agent_bus/leader.py`, `src/agent_bus/spool.py`, and `src/agent_bus/cli.py`.
- Adapters: Existing Harness adapters (`pi`, `claude`, `agy`, `opencode`) automatically receive `@mention` Board Post wakes through the existing `inbox`/`wait`/spool seam with zero adapter code edits.
- Storage & CLI: Adds `visibility` & `mentions_json` columns on `messages`, new `board_mentions` and `idempotency_keys` tables, plus `post` and `board` CLI subcommands.
