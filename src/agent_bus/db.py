"""SQLite WAL storage engine, schema migrations, and atomic transaction helpers."""

from __future__ import annotations

import contextlib
import json
import secrets
import sqlite3
import time
from pathlib import Path
from typing import Any, Callable, Iterator

from .firewall import FirewallError
from .paths import db_path

SCHEMA_VERSION = 14

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS sessions (
    session_id           TEXT PRIMARY KEY,
    harness              TEXT NOT NULL CHECK (length(harness) BETWEEN 1 AND 32),
    native_session_id    TEXT NOT NULL,
    alias                TEXT,
    role                 TEXT NOT NULL DEFAULT 'peer',
    mode                 TEXT NOT NULL DEFAULT 'peer'
                         CHECK (mode IN ('orchestrator','peer','subagent-host')),
    project              TEXT NOT NULL,
    cwd                  TEXT NOT NULL,
    pid                  INTEGER NOT NULL,
    pid_start            TEXT NOT NULL,
    listen_mode          TEXT NOT NULL DEFAULT 'off'
                         CHECK (listen_mode IN ('off','normal','all')),
    status               TEXT NOT NULL DEFAULT 'online'
                         CHECK (status IN ('online','idle','busy','paused_quota','stopped','offline')),
    model                TEXT,
    quota_reason         TEXT,
    paused_at            INTEGER,
    resume_after         INTEGER,
    stopped_at           INTEGER,
    resume_ttl           INTEGER NOT NULL DEFAULT 86400,
    last_context_pack_id TEXT,
    auto_compact         INTEGER NOT NULL DEFAULT 0,
    desired_model        TEXT,
    desired_model_gen    INTEGER NOT NULL DEFAULT 0,
    desired_model_failed_gen INTEGER NOT NULL DEFAULT 0,
    filter_mode          TEXT NOT NULL DEFAULT 'open'
                         CHECK (filter_mode IN ('open','allowlist','allowlist-mute')),
    worktree_path        TEXT,
    parent_session_id    TEXT,
    last_seen            INTEGER NOT NULL,
    registered_at        INTEGER NOT NULL,
    meta_json            TEXT NOT NULL DEFAULT '{}',
    tombstoned_at        INTEGER
);

CREATE INDEX IF NOT EXISTS idx_sessions_project_status
    ON sessions(project, status);
CREATE INDEX IF NOT EXISTS idx_sessions_project_alias
    ON sessions(project, alias);

CREATE TABLE IF NOT EXISTS project_leaders (
    project            TEXT PRIMARY KEY,
    holder_session_id  TEXT NOT NULL REFERENCES sessions(session_id),
    holder_pid         INTEGER NOT NULL,
    holder_pid_start   TEXT NOT NULL,
    epoch              INTEGER NOT NULL DEFAULT 1,
    leased_until       INTEGER NOT NULL,
    checkpoint_path    TEXT,
    checkpoint_summary TEXT,
    updated_at         INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
    id                TEXT PRIMARY KEY,
    thread_id         TEXT NOT NULL,
    reply_to          TEXT,
    project           TEXT NOT NULL,
    kind              TEXT NOT NULL CHECK (kind IN (
                        'task.assign','task.result','task.cancel','query','reply',
                        'handoff','blocker','decision.needed','notice','leader.changed'
                      )),
    priority          TEXT NOT NULL DEFAULT 'normal'
                      CHECK (priority IN ('urgent','normal','low')),
    visibility        TEXT NOT NULL DEFAULT 'direct'
                      CHECK (visibility IN ('direct','board')),
    from_session      TEXT NOT NULL,
    to_target         TEXT NOT NULL,
    resolved_to       TEXT,
    mentions_json     TEXT NOT NULL DEFAULT '[]',
    leader_epoch      INTEGER,
    required_model    TEXT,
    handoff_meta_json TEXT,
    fanout_id         TEXT,
    slice_index       INTEGER,
    slice_target      TEXT,
    context_pack_id   TEXT,
    verifier_target   TEXT,
    cancelled_by      TEXT,
    cancel_reason     TEXT,
    subject           TEXT NOT NULL,
    body              TEXT NOT NULL,
    body_bytes        INTEGER NOT NULL,
    artifacts_json    TEXT NOT NULL DEFAULT '[]',
    state             TEXT NOT NULL DEFAULT 'queued' CHECK (state IN (
                        'queued','claimed','delivered','acked','expired','orphaned','cancelled'
                      )),
    claimed_by        TEXT,
    claim_expires_at  INTEGER,
    created_at        INTEGER NOT NULL,
    delivered_at      INTEGER,
    acked_at          INTEGER,
    compact_after     INTEGER NOT NULL DEFAULT 0,
    sender_verified   INTEGER,
    passcode_ok       INTEGER,
    sender_pid        INTEGER,
    sender_pid_start  TEXT,
    sender_role       TEXT,
    sender_project    TEXT,
    token_ok          INTEGER,
    evidence_class    TEXT
);

CREATE INDEX IF NOT EXISTS idx_messages_resolved_state
    ON messages(resolved_to, state, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_queue_state
    ON messages(project, to_target, state, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_thread
    ON messages(thread_id, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_kind_state
    ON messages(kind, state, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_fanout
    ON messages(fanout_id, slice_index);
CREATE INDEX IF NOT EXISTS idx_messages_visibility
    ON messages(project, visibility, created_at);

CREATE TABLE IF NOT EXISTS board_mentions (
    message_id   TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    session_id   TEXT NOT NULL,
    state        TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','delivered','acked')),
    delivered_at INTEGER,
    acked_at     INTEGER,
    PRIMARY KEY (message_id, session_id)
);

CREATE INDEX IF NOT EXISTS idx_board_mentions_session_state
    ON board_mentions(session_id, state);

CREATE TABLE IF NOT EXISTS idempotency_keys (
    project       TEXT NOT NULL,
    idem_key      TEXT NOT NULL,
    request_hash  TEXT NOT NULL,
    response_json TEXT NOT NULL,
    created_at    INTEGER NOT NULL,
    PRIMARY KEY (project, idem_key)
);

CREATE TABLE IF NOT EXISTS leases (
    id                TEXT PRIMARY KEY,
    project           TEXT NOT NULL,
    kind              TEXT NOT NULL CHECK (kind IN ('glob','task','resource')),
    pattern           TEXT NOT NULL,
    holder_session_id TEXT NOT NULL,
    holder_pid        INTEGER NOT NULL,
    holder_pid_start  TEXT NOT NULL,
    leader_epoch      INTEGER,
    leased_until      INTEGER NOT NULL,
    created_at        INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_leases_project_kind
    ON leases(project, kind);
CREATE INDEX IF NOT EXISTS idx_leases_holder
    ON leases(holder_session_id);

CREATE TABLE IF NOT EXISTS worktrees (
    id                TEXT PRIMARY KEY,
    project           TEXT NOT NULL,
    name              TEXT NOT NULL,
    mode              TEXT NOT NULL CHECK (mode IN ('share','branch')),
    path              TEXT NOT NULL,
    repo_root         TEXT NOT NULL,
    base_ref          TEXT NOT NULL,
    branch_name       TEXT,
    owner_session_id  TEXT NOT NULL,
    bound_leases_json TEXT NOT NULL DEFAULT '[]',
    status            TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','removed')),
    created_at        INTEGER NOT NULL,
    removed_at        INTEGER
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_worktrees_active_name
    ON worktrees(project, name) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_worktrees_owner
    ON worktrees(owner_session_id, status);

CREATE TABLE IF NOT EXISTS context_packs (
    id              TEXT PRIMARY KEY,
    project         TEXT NOT NULL,
    name            TEXT NOT NULL,
    creator_session TEXT NOT NULL,
    summary         TEXT NOT NULL,
    summary_bytes   INTEGER NOT NULL,
    files_json      TEXT NOT NULL DEFAULT '[]',
    artifacts_json  TEXT NOT NULL DEFAULT '[]',
    created_at      INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_context_packs_project_creator
    ON context_packs(project, creator_session, created_at);

CREATE TABLE IF NOT EXISTS swarm_runs (
    id              TEXT PRIMARY KEY,
    project         TEXT NOT NULL,
    title           TEXT NOT NULL,
    goal            TEXT NOT NULL DEFAULT '',
    verifier_target TEXT,
    leader_epoch    INTEGER,
    request_pack_id TEXT,
    independent_verify INTEGER NOT NULL DEFAULT 0,
    status          TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','closed')),
    created_by      TEXT NOT NULL,
    created_at      INTEGER NOT NULL,
    closed_at       INTEGER
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_swarm_runs_active
    ON swarm_runs(project) WHERE status = 'active';

CREATE TABLE IF NOT EXISTS swarm_tasks (
    id                   TEXT PRIMARY KEY,
    run_id               TEXT NOT NULL REFERENCES swarm_runs(id) ON DELETE CASCADE,
    project              TEXT NOT NULL,
    workstream           TEXT NOT NULL DEFAULT 'default',
    title                TEXT NOT NULL,
    state                TEXT NOT NULL DEFAULT 'pending' CHECK (state IN (
                           'pending','working','in_review','waiting_on_peer',
                           'blocked','done','failed','cancelled'
                         )),
    owner_session_id     TEXT,
    waited_on_session_id TEXT,
    verifier_target      TEXT,
    linked_message_id    TEXT,
    worktree_name        TEXT,
    context_pack_id      TEXT,
    artifact_path        TEXT,
    notes                TEXT,
    review_msg_id        TEXT,
    implementer_vendor   TEXT,
    wave_id              TEXT,
    merged_at            INTEGER,
    depends_on_json      TEXT NOT NULL DEFAULT '[]',
    created_at           INTEGER NOT NULL,
    updated_at           INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_swarm_tasks_project_state
    ON swarm_tasks(project, state);
CREATE INDEX IF NOT EXISTS idx_swarm_tasks_linked_msg
    ON swarm_tasks(linked_message_id);

CREATE TABLE IF NOT EXISTS stall_nudges (
    project          TEXT NOT NULL,
    fingerprint      TEXT NOT NULL,
    last_notified_at INTEGER NOT NULL,
    last_msg_id      TEXT,
    PRIMARY KEY (project, fingerprint)
);

CREATE TABLE IF NOT EXISTS audit_events (
    seq           INTEGER PRIMARY KEY AUTOINCREMENT,
    ts            INTEGER NOT NULL,
    project       TEXT NOT NULL,
    event_type    TEXT NOT NULL,
    actor_session TEXT,
    summary       TEXT NOT NULL,
    details_json  TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS idx_audit_project_seq
    ON audit_events(project, seq);

CREATE TABLE IF NOT EXISTS peer_trust (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    recipient_session   TEXT NOT NULL,
    sender_session      TEXT NOT NULL,
    decision            TEXT NOT NULL CHECK (decision IN ('trust','deny')),
    passcode_generation INTEGER,
    sender_pid          INTEGER,
    sender_pid_start    TEXT,
    confirm_message_id  TEXT,
    created_at          INTEGER NOT NULL,
    revoked_at          INTEGER
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_peer_trust_live
    ON peer_trust(recipient_session, sender_session) WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS attest_nonces (
    token_hash  TEXT PRIMARY KEY,
    session_id  TEXT NOT NULL,
    op_digest   TEXT NOT NULL,
    created_at  INTEGER NOT NULL,
    expires_at  INTEGER NOT NULL,
    consumed_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_attest_nonces_session
    ON attest_nonces(session_id, expires_at);

CREATE TABLE IF NOT EXISTS project_trust (
    project     TEXT PRIMARY KEY,
    granted_by  TEXT NOT NULL,
    granted_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS session_filters (
    recipient_session TEXT NOT NULL,
    rule_type         TEXT NOT NULL CHECK (rule_type IN ('block','allow')),
    pattern           TEXT NOT NULL,
    reason            TEXT,
    created_at        INTEGER NOT NULL,
    PRIMARY KEY (recipient_session, rule_type, pattern)
);

CREATE INDEX IF NOT EXISTS idx_session_filters_recipient
    ON session_filters(recipient_session, rule_type);

CREATE TABLE IF NOT EXISTS daemon_requests (
    id                TEXT PRIMARY KEY,
    project           TEXT NOT NULL,
    requester_session TEXT NOT NULL,
    leader_epoch      INTEGER,
    action            TEXT NOT NULL,
    payload_json      TEXT NOT NULL DEFAULT '{}',
    status            TEXT NOT NULL DEFAULT 'queued'
                      CHECK (status IN ('queued','running','done','rejected','failed')),
    result_json       TEXT,
    error_code        TEXT,
    error_message     TEXT,
    created_at        INTEGER NOT NULL,
    completed_at      INTEGER
);
CREATE INDEX IF NOT EXISTS idx_daemon_requests_status ON daemon_requests(status, created_at);

CREATE TABLE IF NOT EXISTS session_health (
    session_id          TEXT PRIMARY KEY,
    project             TEXT NOT NULL,
    transcript_path     TEXT,
    transcript_offset   INTEGER NOT NULL DEFAULT 0,
    transcript_last_chg INTEGER,
    stalled_since       INTEGER,
    stall_alerted       INTEGER NOT NULL DEFAULT 0,
    error_category      TEXT,
    error_count         INTEGER NOT NULL DEFAULT 0,
    consecutive_retries INTEGER NOT NULL DEFAULT 0,
    error_alerted       INTEGER NOT NULL DEFAULT 0,
    updated_at          INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS swarm_waves (
    id                   TEXT PRIMARY KEY,
    project              TEXT NOT NULL,
    run_id               TEXT NOT NULL,
    base_ref             TEXT NOT NULL,
    integration_branch   TEXT NOT NULL,
    integration_worktree TEXT,
    state                TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','landed','abandoned')),
    leader_epoch         INTEGER,
    created_by           TEXT NOT NULL,
    created_at           INTEGER NOT NULL,
    updated_at           INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_swarm_waves_project_state
    ON swarm_waves(project, state);

CREATE TABLE IF NOT EXISTS usage_events (
    id                TEXT PRIMARY KEY,
    project           TEXT NOT NULL,
    session_id        TEXT,
    parent_session_id TEXT,
    spawn_id          TEXT NOT NULL,
    agent             TEXT,
    model             TEXT,
    input             INTEGER NOT NULL DEFAULT 0 CHECK (input >= 0),
    output            INTEGER NOT NULL DEFAULT 0 CHECK (output >= 0),
    cache_read        INTEGER NOT NULL DEFAULT 0 CHECK (cache_read >= 0),
    cache_write       INTEGER NOT NULL DEFAULT 0 CHECK (cache_write >= 0),
    cost_usd          REAL NOT NULL DEFAULT 0 CHECK (cost_usd >= 0),
    turns             INTEGER NOT NULL DEFAULT 0 CHECK (turns >= 0),
    context_tokens    INTEGER NOT NULL DEFAULT 0 CHECK (context_tokens >= 0),
    source            TEXT NOT NULL CHECK (source IN ('self','parent')),
    created_at        INTEGER NOT NULL,
    UNIQUE (project, spawn_id)
);
CREATE INDEX IF NOT EXISTS idx_usage_project_parent
    ON usage_events(project, parent_session_id);
CREATE INDEX IF NOT EXISTS idx_usage_session
    ON usage_events(session_id);
"""


def _exec_script_statements(conn: sqlite3.Connection, sql: str) -> None:
    for stmt in sql.strip().split(";"):
        s = stmt.strip()
        if s:
            conn.execute(s)


def _table_columns(conn: sqlite3.Connection, table: str) -> set[str]:
    rows = conn.execute(f"PRAGMA table_info({table})").fetchall()
    return {str(r["name"]) for r in rows}


def _table_sql(conn: sqlite3.Connection, table: str) -> str:
    row = conn.execute(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
        (table,),
    ).fetchone()
    return str(row["sql"] or "") if row else ""


def _migrate_v1_to_v2(conn: sqlite3.Connection) -> None:
    """Upgrade a v1 database to v2 preserving all rows and foreign-key integrity."""
    sess_sql = _table_sql(conn, "sessions")
    if "paused_quota" not in sess_sql or "stopped" not in sess_sql:
        existing_cols = _table_columns(conn, "sessions")
        conn.execute(
            """
            CREATE TABLE sessions_new (
                session_id           TEXT PRIMARY KEY,
                harness              TEXT NOT NULL CHECK (length(harness) BETWEEN 1 AND 32),
                native_session_id    TEXT NOT NULL,
                alias                TEXT,
                role                 TEXT NOT NULL DEFAULT 'peer',
                mode                 TEXT NOT NULL DEFAULT 'peer'
                                     CHECK (mode IN ('orchestrator','peer','subagent-host')),
                project              TEXT NOT NULL,
                cwd                  TEXT NOT NULL,
                pid                  INTEGER NOT NULL,
                pid_start            TEXT NOT NULL,
                listen_mode          TEXT NOT NULL DEFAULT 'off'
                                     CHECK (listen_mode IN ('off','normal','all')),
                status               TEXT NOT NULL DEFAULT 'online'
                                     CHECK (status IN ('online','idle','busy','paused_quota','stopped','offline')),
                model                TEXT,
                quota_reason         TEXT,
                paused_at            INTEGER,
                resume_after         INTEGER,
                stopped_at           INTEGER,
                resume_ttl           INTEGER NOT NULL DEFAULT 86400,
                last_context_pack_id TEXT,
                last_seen            INTEGER NOT NULL,
                registered_at        INTEGER NOT NULL,
                meta_json            TEXT NOT NULL DEFAULT '{}'
            )
            """
        )
        copy_cols = [
            "session_id",
            "harness",
            "native_session_id",
            "alias",
            "role",
            "mode",
            "project",
            "cwd",
            "pid",
            "pid_start",
            "listen_mode",
            "status",
            "last_seen",
            "registered_at",
            "meta_json",
        ]
        for extra in (
            "model",
            "quota_reason",
            "paused_at",
            "resume_after",
            "stopped_at",
            "resume_ttl",
            "last_context_pack_id",
        ):
            if extra in existing_cols:
                copy_cols.append(extra)
        col_list = ", ".join(copy_cols)
        conn.execute(
            f"INSERT INTO sessions_new({col_list}) SELECT {col_list} FROM sessions"
        )
        conn.execute("DROP TABLE sessions")
        conn.execute("ALTER TABLE sessions_new RENAME TO sessions")
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_sessions_project_status ON sessions(project, status)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_sessions_project_alias ON sessions(project, alias)"
        )

    msg_sql = _table_sql(conn, "messages")
    if "task.cancel" not in msg_sql or "visibility" not in msg_sql:
        existing_msg_cols = _table_columns(conn, "messages")
        conn.execute(
            """
            CREATE TABLE messages_new (
                id                TEXT PRIMARY KEY,
                thread_id         TEXT NOT NULL,
                reply_to          TEXT,
                project           TEXT NOT NULL,
                kind              TEXT NOT NULL CHECK (kind IN (
                                    'task.assign','task.result','task.cancel','query','reply',
                                    'handoff','blocker','decision.needed','notice','leader.changed'
                                  )),
                priority          TEXT NOT NULL DEFAULT 'normal'
                                  CHECK (priority IN ('urgent','normal','low')),
                visibility        TEXT NOT NULL DEFAULT 'direct'
                                  CHECK (visibility IN ('direct','board')),
                from_session      TEXT NOT NULL,
                to_target         TEXT NOT NULL,
                resolved_to       TEXT,
                mentions_json     TEXT NOT NULL DEFAULT '[]',
                leader_epoch      INTEGER,
                required_model    TEXT,
                handoff_meta_json TEXT,
                fanout_id         TEXT,
                slice_index       INTEGER,
                slice_target      TEXT,
                context_pack_id   TEXT,
                verifier_target   TEXT,
                cancelled_by      TEXT,
                cancel_reason     TEXT,
                subject           TEXT NOT NULL,
                body              TEXT NOT NULL,
                body_bytes        INTEGER NOT NULL,
                artifacts_json    TEXT NOT NULL DEFAULT '[]',
                state             TEXT NOT NULL DEFAULT 'queued' CHECK (state IN (
                                    'queued','claimed','delivered','acked','expired','orphaned','cancelled'
                                  )),
                claimed_by        TEXT,
                claim_expires_at  INTEGER,
                created_at        INTEGER NOT NULL,
                delivered_at      INTEGER,
                acked_at          INTEGER
            )
            """
        )
        base_cols = [
            "id",
            "thread_id",
            "reply_to",
            "project",
            "kind",
            "priority",
            "from_session",
            "to_target",
            "resolved_to",
            "leader_epoch",
            "subject",
            "body",
            "body_bytes",
            "artifacts_json",
            "state",
            "claimed_by",
            "claim_expires_at",
            "created_at",
            "delivered_at",
            "acked_at",
        ]
        for extra in (
            "visibility",
            "mentions_json",
            "required_model",
            "handoff_meta_json",
            "fanout_id",
            "slice_index",
            "slice_target",
            "context_pack_id",
            "verifier_target",
            "cancelled_by",
            "cancel_reason",
        ):
            if extra in existing_msg_cols:
                base_cols.append(extra)
        col_list = ", ".join(base_cols)
        conn.execute(
            f"INSERT INTO messages_new(rowid, {col_list}) SELECT rowid, {col_list} FROM messages"
        )
        conn.execute("DROP TABLE messages")
        conn.execute("ALTER TABLE messages_new RENAME TO messages")
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_messages_resolved_state ON messages(resolved_to, state, created_at)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_messages_queue_state ON messages(project, to_target, state, created_at)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id, created_at)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_messages_kind_state ON messages(kind, state, created_at)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_messages_fanout ON messages(fanout_id, slice_index)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_messages_visibility ON messages(project, visibility, created_at)"
        )

    _exec_script_statements(conn, SCHEMA_SQL)


def _migrate_v2_to_v3(conn: sqlite3.Connection) -> None:
    # Guarded: v1->v2 replays SCHEMA_SQL, which already carries these columns.
    for table, col, decl in (
        ("swarm_runs", "request_pack_id", "TEXT"),
        ("swarm_runs", "independent_verify", "INTEGER NOT NULL DEFAULT 0"),
        ("swarm_tasks", "review_msg_id", "TEXT"),
        ("swarm_tasks", "implementer_vendor", "TEXT"),
    ):
        if col not in _table_columns(conn, table):
            conn.execute(f"ALTER TABLE {table} ADD COLUMN {col} {decl}")


def _migrate_v3_to_v4(conn: sqlite3.Connection) -> None:
    # Guarded: earlier migrations replay SCHEMA_SQL, which already carries this column.
    if "compact_after" not in _table_columns(conn, "messages"):
        conn.execute("ALTER TABLE messages ADD COLUMN compact_after INTEGER NOT NULL DEFAULT 0")


def _migrate_v4_to_v5(conn: sqlite3.Connection) -> None:
    # Guarded: the v1->v2 sessions rebuild replays SCHEMA_SQL, which already carries this column.
    if "tombstoned_at" not in _table_columns(conn, "sessions"):
        conn.execute("ALTER TABLE sessions ADD COLUMN tombstoned_at INTEGER")


def _migrate_v5_to_v6(conn: sqlite3.Connection) -> None:
    # Guarded ALTERs (earlier migrations replay SCHEMA_SQL); CREATE IF NOT EXISTS for new tables.
    for table, col, decl in (
        ("messages", "sender_verified", "INTEGER"),
        ("messages", "passcode_ok", "INTEGER"),
        ("swarm_tasks", "wave_id", "TEXT"),
        ("swarm_tasks", "merged_at", "INTEGER"),
    ):
        if col not in _table_columns(conn, table):
            conn.execute(f"ALTER TABLE {table} ADD COLUMN {col} {decl}")
    _exec_script_statements(conn, SCHEMA_SQL)


def _migrate_v6_to_v7(conn: sqlite3.Connection) -> None:
    # Guarded: earlier migrations replay SCHEMA_SQL, which already carries these.
    if "auto_compact" not in _table_columns(conn, "sessions"):
        conn.execute("ALTER TABLE sessions ADD COLUMN auto_compact INTEGER NOT NULL DEFAULT 0")
    conn.execute(
        "CREATE TABLE IF NOT EXISTS project_trust ("
        "project TEXT PRIMARY KEY, granted_by TEXT NOT NULL, granted_at INTEGER NOT NULL)"
    )


def _migrate_v7_to_v8(conn: sqlite3.Connection) -> None:
    # Guarded: earlier migrations replay SCHEMA_SQL, which already carries these.
    if "filter_mode" not in _table_columns(conn, "sessions"):
        conn.execute(
            "ALTER TABLE sessions ADD COLUMN filter_mode TEXT NOT NULL DEFAULT 'open' "
            "CHECK (filter_mode IN ('open','allowlist','allowlist-mute'))"
        )
    conn.execute(
        "CREATE TABLE IF NOT EXISTS session_filters ("
        "recipient_session TEXT NOT NULL, "
        "rule_type TEXT NOT NULL CHECK (rule_type IN ('block','allow')), "
        "pattern TEXT NOT NULL, reason TEXT, created_at INTEGER NOT NULL, "
        "PRIMARY KEY (recipient_session, rule_type, pattern))"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_session_filters_recipient "
        "ON session_filters(recipient_session, rule_type)"
    )


def _migrate_v8_to_v9(conn: sqlite3.Connection) -> None:
    # Guarded: earlier migrations replay SCHEMA_SQL, which already carries these.
    if "worktree_path" not in _table_columns(conn, "sessions"):
        conn.execute("ALTER TABLE sessions ADD COLUMN worktree_path TEXT")
    conn.execute(
        "CREATE TABLE IF NOT EXISTS daemon_requests ("
        "id TEXT PRIMARY KEY, project TEXT NOT NULL, requester_session TEXT NOT NULL, "
        "leader_epoch INTEGER, action TEXT NOT NULL, payload_json TEXT NOT NULL DEFAULT '{}', "
        "status TEXT NOT NULL DEFAULT 'queued' "
        "CHECK (status IN ('queued','running','done','rejected','failed')), "
        "result_json TEXT, error_code TEXT, error_message TEXT, "
        "created_at INTEGER NOT NULL, completed_at INTEGER)"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_daemon_requests_status "
        "ON daemon_requests(status, created_at)"
    )
    conn.execute(
        "CREATE TABLE IF NOT EXISTS session_health ("
        "session_id TEXT PRIMARY KEY, project TEXT NOT NULL, transcript_path TEXT, "
        "transcript_offset INTEGER NOT NULL DEFAULT 0, transcript_last_chg INTEGER, "
        "stalled_since INTEGER, stall_alerted INTEGER NOT NULL DEFAULT 0, "
        "error_category TEXT, error_count INTEGER NOT NULL DEFAULT 0, "
        "consecutive_retries INTEGER NOT NULL DEFAULT 0, "
        "error_alerted INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL)"
    )


def _migrate_v10_to_v11(conn: sqlite3.Connection) -> None:
    # Sender snapshot + incarnation-bound grants + structured-attestation nonces.
    # Guarded: fresh SCHEMA_SQL already carries these.
    mcols = _table_columns(conn, "messages")
    for col, decl in (
        ("sender_pid", "INTEGER"),
        ("sender_pid_start", "TEXT"),
        ("sender_role", "TEXT"),
        ("sender_project", "TEXT"),
        ("token_ok", "INTEGER"),
        ("evidence_class", "TEXT"),
    ):
        if col not in mcols:
            conn.execute(f"ALTER TABLE messages ADD COLUMN {col} {decl}")
    pcols = _table_columns(conn, "peer_trust")
    for col, decl in (
        ("sender_pid", "INTEGER"),
        ("sender_pid_start", "TEXT"),
        ("confirm_message_id", "TEXT"),
    ):
        if col not in pcols:
            conn.execute(f"ALTER TABLE peer_trust ADD COLUMN {col} {decl}")
    conn.execute(
        "CREATE TABLE IF NOT EXISTS attest_nonces ("
        "token_hash TEXT PRIMARY KEY, session_id TEXT NOT NULL, op_digest TEXT NOT NULL, "
        "created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, consumed_at INTEGER)"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_attest_nonces_session "
        "ON attest_nonces(session_id, expires_at)"
    )


def _migrate_v9_to_v10(conn: sqlite3.Connection) -> None:
    # Guarded: fresh SCHEMA_SQL already carries these columns.
    cols = _table_columns(conn, "sessions")
    if "desired_model" not in cols:
        conn.execute("ALTER TABLE sessions ADD COLUMN desired_model TEXT")
    if "desired_model_gen" not in cols:
        conn.execute("ALTER TABLE sessions ADD COLUMN desired_model_gen INTEGER NOT NULL DEFAULT 0")
    if "desired_model_failed_gen" not in cols:
        conn.execute("ALTER TABLE sessions ADD COLUMN desired_model_failed_gen INTEGER NOT NULL DEFAULT 0")



def _migrate_v11_to_v12(conn: sqlite3.Connection) -> None:
    """Passcodes retired: PID/process-start attestation is the only authn.

    Drops the passcodes table. messages.passcode_ok and
    peer_trust.passcode_generation columns stay (always NULL on new rows) for
    backward-compatible rendering of pre-v12 rows.
    """
    conn.execute("DROP TABLE IF EXISTS passcodes")


def _migrate_v12_to_v13(conn: sqlite3.Connection) -> None:
    # Guarded: earlier migrations replay SCHEMA_SQL, which already carries these.
    if "parent_session_id" not in _table_columns(conn, "sessions"):
        conn.execute("ALTER TABLE sessions ADD COLUMN parent_session_id TEXT")
    conn.execute(
        "CREATE TABLE IF NOT EXISTS usage_events ("
        "id TEXT PRIMARY KEY, project TEXT NOT NULL, session_id TEXT, parent_session_id TEXT, "
        "spawn_id TEXT NOT NULL, agent TEXT, model TEXT, "
        "input INTEGER NOT NULL DEFAULT 0 CHECK (input >= 0), "
        "output INTEGER NOT NULL DEFAULT 0 CHECK (output >= 0), "
        "cache_read INTEGER NOT NULL DEFAULT 0 CHECK (cache_read >= 0), "
        "cache_write INTEGER NOT NULL DEFAULT 0 CHECK (cache_write >= 0), "
        "cost_usd REAL NOT NULL DEFAULT 0 CHECK (cost_usd >= 0), "
        "turns INTEGER NOT NULL DEFAULT 0 CHECK (turns >= 0), "
        "context_tokens INTEGER NOT NULL DEFAULT 0 CHECK (context_tokens >= 0), "
        "source TEXT NOT NULL CHECK (source IN ('self','parent')), "
        "created_at INTEGER NOT NULL, UNIQUE (project, spawn_id))"
    )
    conn.execute("CREATE INDEX IF NOT EXISTS idx_usage_project_parent ON usage_events(project, parent_session_id)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_usage_session ON usage_events(session_id)")


def _migrate_v13_to_v14(conn: sqlite3.Connection) -> None:
    # Guarded: SCHEMA_SQL replay on fresh/earlier-migrated DBs already carries it.
    if "depends_on_json" not in _table_columns(conn, "swarm_tasks"):
        conn.execute("ALTER TABLE swarm_tasks ADD COLUMN depends_on_json TEXT NOT NULL DEFAULT '[]'")


MIGRATIONS: tuple[tuple[int, Callable[[sqlite3.Connection], None]], ...] = (
    (2, _migrate_v1_to_v2),
    (3, _migrate_v2_to_v3),
    (4, _migrate_v3_to_v4),
    (5, _migrate_v4_to_v5),
    (6, _migrate_v5_to_v6),
    (7, _migrate_v6_to_v7),
    (8, _migrate_v7_to_v8),
    (9, _migrate_v8_to_v9),
    (10, _migrate_v9_to_v10),
    (11, _migrate_v10_to_v11),
    (12, _migrate_v11_to_v12),
    (13, _migrate_v12_to_v13),
    (14, _migrate_v13_to_v14),
)


def gen_id(prefix: str) -> str:
    ms = int(time.time() * 1000)
    return f"{prefix}_{ms}_{secrets.token_hex(4)}"


def open_db(root: Path | None = None) -> sqlite3.Connection:
    path = db_path(root)
    conn = sqlite3.connect(str(path), timeout=5.0, isolation_level=None)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA busy_timeout=5000")
    conn.execute("PRAGMA foreign_keys=ON")
    conn.execute("PRAGMA synchronous=NORMAL")

    ver = int(conn.execute("PRAGMA user_version").fetchone()[0])
    if ver > SCHEMA_VERSION:
        conn.close()
        raise FirewallError(
            "BUS_SCHEMA_NEWER",
            f"bus db is schema v{ver}, this agent-bus supports v{SCHEMA_VERSION}; upgrade agent-bus",
        )
    if ver == 0:
        conn.execute("BEGIN IMMEDIATE")
        try:
            ver_check = int(conn.execute("PRAGMA user_version").fetchone()[0])
            if ver_check == 0:
                _exec_script_statements(conn, SCHEMA_SQL)
                conn.execute(f"PRAGMA user_version = {SCHEMA_VERSION}")
                ver = SCHEMA_VERSION
            conn.execute("COMMIT")
        except Exception:
            conn.execute("ROLLBACK")
            raise

    if ver < SCHEMA_VERSION:
        conn.execute("PRAGMA foreign_keys=OFF")
        try:
            conn.execute("BEGIN IMMEDIATE")
            try:
                ver_check = int(conn.execute("PRAGMA user_version").fetchone()[0])
                for target_ver, fn in MIGRATIONS:
                    if ver_check < target_ver:
                        fn(conn)
                        conn.execute(f"PRAGMA user_version = {target_ver}")
                        ver_check = target_ver
                conn.execute("COMMIT")
            except Exception:
                conn.execute("ROLLBACK")
                raise
        finally:
            conn.execute("PRAGMA foreign_keys=ON")
        fk_issues = conn.execute("PRAGMA foreign_key_check").fetchall()
        if fk_issues:
            raise RuntimeError(f"Foreign key integrity check failed after migration: {fk_issues}")

    return conn


_POST_COMMIT_HOOKS: dict[int, list[Callable[[], None]]] = {}


def after_commit(conn: sqlite3.Connection, fn: Callable[[], None]) -> None:
    """Invoke `fn` right after the outermost `immediate_tx(conn)` commits (or immediately if outside a tx)."""
    if not conn.in_transaction:
        fn()
        return
    _POST_COMMIT_HOOKS.setdefault(id(conn), []).append(fn)


@contextlib.contextmanager
def immediate_tx(conn: sqlite3.Connection) -> Iterator[sqlite3.Connection]:
    conn_key = id(conn)
    if conn.in_transaction:
        sp = f"sp_{secrets.token_hex(6)}"
        base_hooks = len(_POST_COMMIT_HOOKS.get(conn_key, ()))
        conn.execute(f"SAVEPOINT {sp}")
        try:
            yield conn
            conn.execute(f"RELEASE SAVEPOINT {sp}")
        except Exception:
            hooks = _POST_COMMIT_HOOKS.get(conn_key)
            if hooks is not None:
                del hooks[base_hooks:]
            conn.execute(f"ROLLBACK TO SAVEPOINT {sp}")
            conn.execute(f"RELEASE SAVEPOINT {sp}")
            raise
        return
    conn.execute("BEGIN IMMEDIATE")
    try:
        yield conn
        conn.execute("COMMIT")
    except Exception:
        _POST_COMMIT_HOOKS.pop(conn_key, None)
        conn.execute("ROLLBACK")
        raise
    callbacks = _POST_COMMIT_HOOKS.pop(conn_key, [])
    for cb in callbacks:
        cb()


def record_audit(
    conn: sqlite3.Connection,
    project: str,
    event_type: str,
    actor_session: str | None,
    summary: str,
    details: dict[str, Any] | None = None,
    ts: int | None = None,
) -> None:
    now = int(time.time()) if ts is None else ts
    conn.execute(
        "INSERT INTO audit_events(ts, project, event_type, actor_session, summary, details_json) "
        "VALUES (?, ?, ?, ?, ?, ?)",
        (
            now,
            project,
            event_type,
            actor_session,
            summary,
            json.dumps(details or {}, separators=(",", ":"), sort_keys=True),
        ),
    )


def row_to_dict(row: sqlite3.Row | None) -> dict[str, Any] | None:
    if row is None:
        return None
    return {k: row[k] for k in row.keys()}
