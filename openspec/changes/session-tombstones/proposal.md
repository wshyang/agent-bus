# Proposal

## Why

`reap_stale` moves a dead Session to `stopped` (alias kept for resume) or `offline`, but the row lives on. When the harness has deleted the session transcript, the Session can never come back, yet it still holds its alias and resume slot and still receives direct mail. The bus can tell: every supported harness keeps a per-session file or row keyed by the native session id.

## What Changes

- `agent-bus peers` checks the harness session store for every `offline` / `stopped` Session that is not yet tombstoned. If the store is readable and the session is missing, the Session is **tombstoned**: `tombstoned_at` set, status `offline`, alias and resume slot freed, queued/delivered direct mail `orphaned`, audit `session.tombstoned`.
- Sends to a tombstoned direct target fail with `FirewallError("SESSION_TOMBSTONED")` (exit 2). Its old alias already fails with `UNKNOWN_ALIAS`.
- Re-registering the same session id clears the tombstone.
- `peers --all` shows tombstoned Sessions with a `TOMBSTONED` marker.

## Capabilities

### New Capabilities
- `session-tombstones`: Detect Sessions whose harness transcript is gone and retire them.

## Impact

- Modules: `db.py` (v5 migration), new `tombstone.py`, `messaging.py` (`list_peers`, `register_session`, direct-target guards), `cli.py` (`peers` marker).
- Storage: `sessions.tombstoned_at` (`SCHEMA_VERSION` 4 → 5).
- Invariant change: the bus now *reads* (never writes) harness session stores under the user's home.
- Out of scope: purging tombstoned rows, tombstone checks outside `peers`.
