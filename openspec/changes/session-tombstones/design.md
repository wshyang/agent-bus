# Design

## Session stores

| Harness | Store root | Present when |
|---|---|---|
| `claude`, `claude-headless` | `$CLAUDE_CONFIG_DIR` or `~/.claude` | `projects/*/<id>.jsonl` exists |
| `pi` | `$PI_CODING_AGENT_DIR` or `~/.pi/agent` | `sessions/*/*_<id>.jsonl` exists |
| `agy` | `~/.gemini/antigravity-cli/conversations`, `~/.gemini/antigravity/conversations` | `<id>.db` exists in either |
| `opencode` | `$XDG_DATA_HOME` or `~/.local/share` → `opencode/opencode.db` | row in `session_v2` or `session` (opened read-only) |
| other | none | unknown |

State is `present | missing | unknown`. Only `missing` tombstones. A missing store root, an unreadable directory, or any SQLite error is `unknown`.

## Flow (`list_peers`)

1. Existing `reap_stale` transaction.
2. Outside any transaction: select `offline` / `stopped` Sessions with `tombstoned_at IS NULL`; build one id index per harness (one directory pass, one query); classify.
3. One `immediate_tx`: for each `missing` Session, guarded on still being `offline` / `stopped` and untombstoned, set `status='offline', tombstoned_at, alias=NULL, listen_mode='off'`; orphan its `queued` / `delivered` direct mail; write `session.tombstoned` audit.

The filesystem scan never holds the SQLite write lock.
