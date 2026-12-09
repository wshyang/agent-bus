# Design: simplify-team-trust-and-compaction

## Context
- `src/agent_bus/trust.py` currently requires both PID attestation (`sender_verified == 1`) AND a per-recipient passcode (`passcode_ok == 1`) plus a recipient `peer_trust` row before marking a message trusted.
- `src/agent_bus/messaging.py:1352` emits `post_action: "compact"` only when `parent["compact_after"]` is truthy.

## Decisions

### 1. Schema migration (`SCHEMA_VERSION` 6 → 7) in `src/agent_bus/db.py`
- Add `project_trust` table:
  ```sql
  CREATE TABLE IF NOT EXISTS project_trust (
      project     TEXT PRIMARY KEY,
      granted_by  TEXT NOT NULL,
      granted_at  INTEGER NOT NULL
  );
  ```
- Add column `auto_compact INTEGER NOT NULL DEFAULT 0` to `sessions`.
- Preserve existing newer-schema refusal guard in `open_db`.

### 2. Human-only enforcement for `trust project`
- `trust_project_set(conn, *, actor_session, project, revoke, ts)`:
  - Require `actor_session.startswith("human:")` AND no harness session env (`PI_SESSION_ID`, `CLAUDE_CODE_SESSION_ID`, `ANTIGRAVITY_CONVERSATION_ID`, `OPENCODE_SESSION_ID`, `AGENT_BUS_SESSION_ID`) set; otherwise raise `FirewallError("HUMAN_ONLY", "Project trust may only be granted or revoked directly by the human user in a terminal.")`.
  - Record `trust.project.granted` / `trust.project.revoked` in `audit_events`.
- In delivery trust evaluation (`src/agent_bus/trust.py`):
  - Precedence:
    1. Explicit `peer_trust` row with `decision == 'deny'` → `trust="declined"` (untrusted).
    2. Existing per-peer `allow` + `sender_verified == 1` + `passcode_ok == 1` → `trust="trusted"`.
    3. Active `project_trust` for `msg["project"]` + `sender_verified == 1` + sender `role != "subagent"` + sender in same `project` → `trust="project"` (rendered with nonced `[agent-bus trusted-message ... trust=project nonce=N]` frame).
    4. Otherwise → existing `first-contact` / untrusted framing.

### 3. Session-level `auto_compact`
- Validate `harness in COMPACT_HARNESSES` when `auto_compact=True` is passed to `register_session` or `set_listen_mode`; raise `FirewallError("COMPACT_UNSUPPORTED", ...)` otherwise.
- In `reply_message` (`src/agent_bus/messaging.py:1350-1365`), emit `post_action: "compact"` when `kind == "task.result"` and (`parent["compact_after"]` OR sender's `sessions.auto_compact == 1`) and sender's harness is in `COMPACT_HARNESSES` (still deduped once per task).
- In `adapters/pi/index.ts`:
  - Honor `AGENT_BUS_AUTO_COMPACT=1` on `session_start` (passes `--auto-compact` to `register`).
  - Add `/bus-compact [on|off]` slash command calling `agent-bus --session <id> listen <mode> --auto-compact` / `--no-auto-compact`.

## Risks / Trade-offs
- **Security boundary:** Project trust relies on PID attestation (`sender_verified == 1`) and human-only CLI invocation. As documented in `trust.py`, same-UID local code can still access `bus.db` directly; `project_trust` explicitly trades per-recipient sibling isolation for practical usability in local owner-run teams, while keeping per-peer passcodes available for stricter runs and keeping `deny` fail-closed.
