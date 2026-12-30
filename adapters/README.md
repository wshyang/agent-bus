# Harness Adapter Contract

`agent-bus` core (`src/agent_bus/`) is completely harness-agnostic: any lowercase slug matching `^[a-z0-9][a-z0-9_-]{0,31}$` is accepted with zero core or schema changes.

To add a new harness `<name>`, create `adapters/<name>/` implementing these **5 thin responsibilities** by invoking `~/.local/bin/agent-bus` with argument arrays (never `shell=True`, zero direct SQLite writes, zero network I/O):

| # | Responsibility | Contract |
|---|---|---|
| **1** | **Native Session Identity** | Obtain the harness's native session/conversation ID and form `<harness>:<native_id>`. Export `AGENT_BUS_SESSION_ID` and `AGENT_BUS_OWNER_PID` (the long-lived harness process PID, not an ephemeral shell PID) if the harness exposes env hooks. |
| **2** | **Session Lifecycle** | Call `agent-bus --session <id> register --cwd <cwd> --pid <harness_pid>` on startup and `agent-bus --session <id> deregister` on clean shutdown. Always fail open if `agent-bus` is unavailable. |
| **3** | **Heartbeat (30s)** | Call `agent-bus --session <id> heartbeat` every ~30s while alive. This keeps the session online and automatically renews any per-project master lease held by this session. On turn start/end also send `heartbeat --status busy` / `--status idle` from harness hooks (zero model tokens; a `paused_quota` session stays paused). |
| **4** | **Priority Delivery & Coalescing** | Watch `/tmp/agent-bus-$UID/spools/<safe_session_id>.ndjson` (or drain on turn hooks). Stay **100% silent when `listen_mode == 'off'`** (zero context pollution). When listening is enabled (`normal` or `all`): deliver `urgent` immediately; coalesce `normal` messages over a `1.5s` window into ONE digest delivered at idle/turn-end; **never** auto-push `low`. |
| **5** | **Skill Mount** | Expose `skills/agent-bus/SKILL.md` through the harness's native skill/plugin discovery path, and ship `adapters/<name>/install.sh` + `uninstall.sh` (read `RUNTIME_DIR`, idempotent). The top-level `install.sh` / `uninstall.sh` discover them automatically. |

## Included Adapters

- **`adapters/pi/`**: TypeScript extension (`session_start` / `session_shutdown`, `steer` vs `followUp`, `/bus-listen`, `/bus-role`, `/bus-status`).
- **`adapters/claude/`**: Local Claude Code plugin (`monitors/monitors.json` -> `bus_monitor.py`, `SessionStart` / `UserPromptSubmit` / `Stop` hooks). `SessionStart` writes `<bus>/owners/claude-<pid>` so the long-lived monitor follows `/clear` / `/resume` session-id changes. Zero MCP servers (works under `allowManagedMcpServersOnly: true`).
- **`adapters/agy/`**: Native Antigravity plugin (root `hooks.json` for `SessionStart` / `PreInvocation` / `Stop` with flock-aware waiter coordination) plus zero-polling kernel `kqueue` idle wake via `agent-bus --session agy:<conversationId> wait --once --heartbeat --coalesce-ms 1500` (`--queues` for `subagent-host`; session pinned so a conversation switch cannot leave the waiter on a stale id).
- **`adapters/opencode/`**: Native OpenCode ESM plugin (`event` hook for native `sessionID` discovery + `client.session.promptAsync` delivery).

## Subagent Isolation

Harness-spawned subagents must not pollute peer discovery, receive `project:*` broadcasts, or be held open by lifecycle hooks. Adapters detect them and register `--role subagent --listen off`:

- **`adapters/agy/`** (`hooks/bus-hook.py`, `install.sh` / `uninstall.sh`): `_is_subagent(payload, conv_id)` checks `AGENT_BUS_SUBAGENT` / `AGENT_BUS_PARENT_SESSION`, hook payload subagent/parent/agent fields (`isSubagent`, `parentConversationId`, `subagent`, `agent_id`, `agent_type`, …), and Antigravity's on-disk `<brain>/<parent>/.system_generated/subagents/<conv_id>.json` record (also forwarding `--parent agy:<parent>`). `PreInvocation` and `Stop` stay silent (`{}`) for subagents and never prompt `agent-bus wait`. `install.sh` / `uninstall.sh` also idempotently add/remove `write_file(<AGENT_BUS_DIR>)` in `~/.gemini/antigravity-cli/settings.json` (`AGENT_BUS_AGY_TOUCH_SETTINGS=0` opts out).
- **`adapters/claude/`** (`hooks/session-hook.py`, `bin/bus_monitor.py`): detects `AGENT_BUS_SUBAGENT` / `AGENT_BUS_PARENT_SESSION` and hook payload `agent_id` / `agent_type` / `parent_session_id` / `is_subagent` / `subagent`; registers `--role subagent --listen off`, never overwrites `owners/claude-<pid>`, and stays silent on `Stop` and monitor flushes.
- **`adapters/opencode/`** (`index.js`): skips child-session events carrying `parentID` / `parentSessionId` / `isSubagent` (across any event type) so they never steal `nativeSessionId`; process-level `AGENT_BUS_SUBAGENT` / `AGENT_BUS_PARENT_SESSION` default to `--role subagent --listen off` with no spool pushes.
- **`adapters/pi/`** (`index.ts`): non-UI sessions (`!ctx.hasUI`), `AGENT_BUS_SUBAGENT=1`, or `AGENT_BUS_PARENT_SESSION` default to `role=subagent, listen=off` with no spool watcher started; `/bus-listen` can enable delivery later.

Explicit env vars always win: `AGENT_BUS_ROLE` / `AGENT_BUS_LISTEN` (e.g. `AGENT_BUS_LISTEN=normal AGENT_BUS_ROLE=worker` for a non-UI pi worker that wants delivery). Core side: `list_peers` excludes `role=subagent` unless `peers --all`, and `project:<slug>` broadcasts skip `role=subagent` / `listen_mode=off` recipients.
