/** SQLite WAL storage engine, schema migrations, and atomic transaction helpers. */

import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

import { FirewallError } from "./firewall.ts";
import { db_path } from "./paths.ts";

export type SqlValue = string | number | bigint | null | Uint8Array;
export type SqlRow = Record<string, SqlValue>;

export const SCHEMA_VERSION = 14;

export const SCHEMA_SQL = `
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
`;

function _user_version(conn: DatabaseSync): number {
    const row = conn.prepare("PRAGMA user_version").get();
    const v: unknown = row === undefined ? undefined : row["user_version"];
    if (typeof v === "number") return v;
    if (typeof v === "bigint") return Number(v);
    return 0;
}

function _exec_script_statements(conn: DatabaseSync, sql: string): void {
    for (const stmt of sql.trim().split(";")) {
        const s = stmt.trim();
        if (s) {
            conn.exec(s);
        }
    }
}

function _table_columns(conn: DatabaseSync, table: string): Set<string> {
    const rows = conn.prepare(`PRAGMA table_info(${table})`).all();
    const cols = new Set<string>();
    for (const row of rows) {
        const v: unknown = row["name"];
        if (v !== undefined) {
            cols.add(String(v));
        }
    }
    return cols;
}

function _table_sql(conn: DatabaseSync, table: string): string {
    const row = conn.prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
    ).get(table);
    if (row === undefined) return "";
    const v: unknown = row["sql"];
    return v ? String(v) : "";
}

function _migrate_v1_to_v2(conn: DatabaseSync): void {
    /** Upgrade a v1 database to v2 preserving all rows and foreign-key integrity. */
    const sess_sql = _table_sql(conn, "sessions");
    if (!sess_sql.includes("paused_quota") || !sess_sql.includes("stopped")) {
        const existing_cols = _table_columns(conn, "sessions");
        conn.exec(`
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
            `);
        const copy_cols = [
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
        ];
        for (const extra of [
            "model",
            "quota_reason",
            "paused_at",
            "resume_after",
            "stopped_at",
            "resume_ttl",
            "last_context_pack_id",
        ]) {
            if (existing_cols.has(extra)) {
                copy_cols.push(extra);
            }
        }
        const col_list = copy_cols.join(", ");
        conn.exec(
            `INSERT INTO sessions_new(${col_list}) SELECT ${col_list} FROM sessions`,
        );
        conn.exec("DROP TABLE sessions");
        conn.exec("ALTER TABLE sessions_new RENAME TO sessions");
        conn.exec(
            "CREATE INDEX IF NOT EXISTS idx_sessions_project_status ON sessions(project, status)",
        );
        conn.exec(
            "CREATE INDEX IF NOT EXISTS idx_sessions_project_alias ON sessions(project, alias)",
        );
    }

    const msg_sql = _table_sql(conn, "messages");
    if (!msg_sql.includes("task.cancel") || !msg_sql.includes("visibility")) {
        const existing_msg_cols = _table_columns(conn, "messages");
        conn.exec(`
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
            `);
        const base_cols = [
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
        ];
        for (const extra of [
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
        ]) {
            if (existing_msg_cols.has(extra)) {
                base_cols.push(extra);
            }
        }
        const col_list = base_cols.join(", ");
        conn.exec(
            `INSERT INTO messages_new(rowid, ${col_list}) SELECT rowid, ${col_list} FROM messages`,
        );
        conn.exec("DROP TABLE messages");
        conn.exec("ALTER TABLE messages_new RENAME TO messages");
        conn.exec(
            "CREATE INDEX IF NOT EXISTS idx_messages_resolved_state ON messages(resolved_to, state, created_at)",
        );
        conn.exec(
            "CREATE INDEX IF NOT EXISTS idx_messages_queue_state ON messages(project, to_target, state, created_at)",
        );
        conn.exec(
            "CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id, created_at)",
        );
        conn.exec(
            "CREATE INDEX IF NOT EXISTS idx_messages_kind_state ON messages(kind, state, created_at)",
        );
        conn.exec(
            "CREATE INDEX IF NOT EXISTS idx_messages_fanout ON messages(fanout_id, slice_index)",
        );
        conn.exec(
            "CREATE INDEX IF NOT EXISTS idx_messages_visibility ON messages(project, visibility, created_at)",
        );
    }

    _exec_script_statements(conn, SCHEMA_SQL);
}

function _migrate_v2_to_v3(conn: DatabaseSync): void {
    // Guarded: v1->v2 replays SCHEMA_SQL, which already carries these columns.
    for (const [table, col, decl] of [
        ["swarm_runs", "request_pack_id", "TEXT"],
        ["swarm_runs", "independent_verify", "INTEGER NOT NULL DEFAULT 0"],
        ["swarm_tasks", "review_msg_id", "TEXT"],
        ["swarm_tasks", "implementer_vendor", "TEXT"],
    ] as const) {
        if (!_table_columns(conn, table).has(col)) {
            conn.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${decl}`);
        }
    }
}

function _migrate_v3_to_v4(conn: DatabaseSync): void {
    // Guarded: earlier migrations replay SCHEMA_SQL, which already carries this column.
    if (!_table_columns(conn, "messages").has("compact_after")) {
        conn.exec("ALTER TABLE messages ADD COLUMN compact_after INTEGER NOT NULL DEFAULT 0");
    }
}

function _migrate_v4_to_v5(conn: DatabaseSync): void {
    // Guarded: the v1->v2 sessions rebuild replays SCHEMA_SQL, which already carries this column.
    if (!_table_columns(conn, "sessions").has("tombstoned_at")) {
        conn.exec("ALTER TABLE sessions ADD COLUMN tombstoned_at INTEGER");
    }
}

function _migrate_v5_to_v6(conn: DatabaseSync): void {
    // Guarded ALTERs (earlier migrations replay SCHEMA_SQL); CREATE IF NOT EXISTS for new tables.
    for (const [table, col, decl] of [
        ["messages", "sender_verified", "INTEGER"],
        ["messages", "passcode_ok", "INTEGER"],
        ["swarm_tasks", "wave_id", "TEXT"],
        ["swarm_tasks", "merged_at", "INTEGER"],
    ] as const) {
        if (!_table_columns(conn, table).has(col)) {
            conn.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${decl}`);
        }
    }
    _exec_script_statements(conn, SCHEMA_SQL);
}

function _migrate_v6_to_v7(conn: DatabaseSync): void {
    // Guarded: earlier migrations replay SCHEMA_SQL, which already carries these.
    if (!_table_columns(conn, "sessions").has("auto_compact")) {
        conn.exec("ALTER TABLE sessions ADD COLUMN auto_compact INTEGER NOT NULL DEFAULT 0");
    }
    conn.exec(
        "CREATE TABLE IF NOT EXISTS project_trust (" +
            "project TEXT PRIMARY KEY, granted_by TEXT NOT NULL, granted_at INTEGER NOT NULL)",
    );
}

function _migrate_v7_to_v8(conn: DatabaseSync): void {
    // Guarded: earlier migrations replay SCHEMA_SQL, which already carries these.
    if (!_table_columns(conn, "sessions").has("filter_mode")) {
        conn.exec(
            "ALTER TABLE sessions ADD COLUMN filter_mode TEXT NOT NULL DEFAULT 'open' " +
                "CHECK (filter_mode IN ('open','allowlist','allowlist-mute'))",
        );
    }
    conn.exec(
        "CREATE TABLE IF NOT EXISTS session_filters (" +
            "recipient_session TEXT NOT NULL, " +
            "rule_type TEXT NOT NULL CHECK (rule_type IN ('block','allow')), " +
            "pattern TEXT NOT NULL, reason TEXT, created_at INTEGER NOT NULL, " +
            "PRIMARY KEY (recipient_session, rule_type, pattern))",
    );
    conn.exec(
        "CREATE INDEX IF NOT EXISTS idx_session_filters_recipient " +
            "ON session_filters(recipient_session, rule_type)",
    );
}

function _migrate_v8_to_v9(conn: DatabaseSync): void {
    // Guarded: earlier migrations replay SCHEMA_SQL, which already carries these.
    if (!_table_columns(conn, "sessions").has("worktree_path")) {
        conn.exec("ALTER TABLE sessions ADD COLUMN worktree_path TEXT");
    }
    conn.exec(
        "CREATE TABLE IF NOT EXISTS daemon_requests (" +
            "id TEXT PRIMARY KEY, project TEXT NOT NULL, requester_session TEXT NOT NULL, " +
            "leader_epoch INTEGER, action TEXT NOT NULL, payload_json TEXT NOT NULL DEFAULT '{}', " +
            "status TEXT NOT NULL DEFAULT 'queued' " +
            "CHECK (status IN ('queued','running','done','rejected','failed')), " +
            "result_json TEXT, error_code TEXT, error_message TEXT, " +
            "created_at INTEGER NOT NULL, completed_at INTEGER)",
    );
    conn.exec(
        "CREATE INDEX IF NOT EXISTS idx_daemon_requests_status " +
            "ON daemon_requests(status, created_at)",
    );
    conn.exec(
        "CREATE TABLE IF NOT EXISTS session_health (" +
            "session_id TEXT PRIMARY KEY, project TEXT NOT NULL, transcript_path TEXT, " +
            "transcript_offset INTEGER NOT NULL DEFAULT 0, transcript_last_chg INTEGER, " +
            "stalled_since INTEGER, stall_alerted INTEGER NOT NULL DEFAULT 0, " +
            "error_category TEXT, error_count INTEGER NOT NULL DEFAULT 0, " +
            "consecutive_retries INTEGER NOT NULL DEFAULT 0, " +
            "error_alerted INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL)",
    );
}

function _migrate_v9_to_v10(conn: DatabaseSync): void {
    // Guarded: fresh SCHEMA_SQL already carries these columns.
    const cols = _table_columns(conn, "sessions");
    if (!cols.has("desired_model")) {
        conn.exec("ALTER TABLE sessions ADD COLUMN desired_model TEXT");
    }
    if (!cols.has("desired_model_gen")) {
        conn.exec("ALTER TABLE sessions ADD COLUMN desired_model_gen INTEGER NOT NULL DEFAULT 0");
    }
    if (!cols.has("desired_model_failed_gen")) {
        conn.exec(
            "ALTER TABLE sessions ADD COLUMN desired_model_failed_gen INTEGER NOT NULL DEFAULT 0",
        );
    }
}

function _migrate_v10_to_v11(conn: DatabaseSync): void {
    // Sender snapshot + incarnation-bound grants + structured-attestation nonces.
    // Guarded: fresh SCHEMA_SQL already carries these.
    const mcols = _table_columns(conn, "messages");
    for (const [col, decl] of [
        ["sender_pid", "INTEGER"],
        ["sender_pid_start", "TEXT"],
        ["sender_role", "TEXT"],
        ["sender_project", "TEXT"],
        ["token_ok", "INTEGER"],
        ["evidence_class", "TEXT"],
    ] as const) {
        if (!mcols.has(col)) {
            conn.exec(`ALTER TABLE messages ADD COLUMN ${col} ${decl}`);
        }
    }
    const pcols = _table_columns(conn, "peer_trust");
    for (const [col, decl] of [
        ["sender_pid", "INTEGER"],
        ["sender_pid_start", "TEXT"],
        ["confirm_message_id", "TEXT"],
    ] as const) {
        if (!pcols.has(col)) {
            conn.exec(`ALTER TABLE peer_trust ADD COLUMN ${col} ${decl}`);
        }
    }
    conn.exec(
        "CREATE TABLE IF NOT EXISTS attest_nonces (" +
            "token_hash TEXT PRIMARY KEY, session_id TEXT NOT NULL, op_digest TEXT NOT NULL, " +
            "created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, consumed_at INTEGER)",
    );
    conn.exec(
        "CREATE INDEX IF NOT EXISTS idx_attest_nonces_session " +
            "ON attest_nonces(session_id, expires_at)",
    );
}

function _migrate_v11_to_v12(conn: DatabaseSync): void {
    /** Passcodes retired: PID/process-start attestation is the only authn.
     *
     * Drops the passcodes table. messages.passcode_ok and
     * peer_trust.passcode_generation columns stay (always NULL on new rows) for
     * backward-compatible rendering of pre-v12 rows.
     */
    conn.exec("DROP TABLE IF EXISTS passcodes");
}

function _migrate_v12_to_v13(conn: DatabaseSync): void {
    // Guarded: earlier migrations replay SCHEMA_SQL, which already carries these.
    if (!_table_columns(conn, "sessions").has("parent_session_id")) {
        conn.exec("ALTER TABLE sessions ADD COLUMN parent_session_id TEXT");
    }
    conn.exec(
        "CREATE TABLE IF NOT EXISTS usage_events (" +
            "id TEXT PRIMARY KEY, project TEXT NOT NULL, session_id TEXT, parent_session_id TEXT, " +
            "spawn_id TEXT NOT NULL, agent TEXT, model TEXT, " +
            "input INTEGER NOT NULL DEFAULT 0 CHECK (input >= 0), " +
            "output INTEGER NOT NULL DEFAULT 0 CHECK (output >= 0), " +
            "cache_read INTEGER NOT NULL DEFAULT 0 CHECK (cache_read >= 0), " +
            "cache_write INTEGER NOT NULL DEFAULT 0 CHECK (cache_write >= 0), " +
            "cost_usd REAL NOT NULL DEFAULT 0 CHECK (cost_usd >= 0), " +
            "turns INTEGER NOT NULL DEFAULT 0 CHECK (turns >= 0), " +
            "context_tokens INTEGER NOT NULL DEFAULT 0 CHECK (context_tokens >= 0), " +
            "source TEXT NOT NULL CHECK (source IN ('self','parent')), " +
            "created_at INTEGER NOT NULL, UNIQUE (project, spawn_id))",
    );
    conn.exec(
        "CREATE INDEX IF NOT EXISTS idx_usage_project_parent ON usage_events(project, parent_session_id)",
    );
    conn.exec("CREATE INDEX IF NOT EXISTS idx_usage_session ON usage_events(session_id)");
}

function _migrate_v13_to_v14(conn: DatabaseSync): void {
    // Guarded: SCHEMA_SQL replay on fresh/earlier-migrated DBs already carries it.
    if (!_table_columns(conn, "swarm_tasks").has("depends_on_json")) {
        conn.exec("ALTER TABLE swarm_tasks ADD COLUMN depends_on_json TEXT NOT NULL DEFAULT '[]'");
    }
}

type _MigrateFn = (conn: DatabaseSync) => void;

export const MIGRATIONS: Array<[number, _MigrateFn]> = [
    [2, _migrate_v1_to_v2],
    [3, _migrate_v2_to_v3],
    [4, _migrate_v3_to_v4],
    [5, _migrate_v4_to_v5],
    [6, _migrate_v5_to_v6],
    [7, _migrate_v6_to_v7],
    [8, _migrate_v7_to_v8],
    [9, _migrate_v8_to_v9],
    [10, _migrate_v9_to_v10],
    [11, _migrate_v10_to_v11],
    [12, _migrate_v11_to_v12],
    [13, _migrate_v12_to_v13],
    [14, _migrate_v13_to_v14],
];

export function gen_id(prefix: string): string {
    const ms = Date.now();
    return `${prefix}_${ms}_${randomBytes(4).toString("hex")}`;
}

export function open_db(root: string | null = null): DatabaseSync {
    const dbpath = db_path(root);
    const conn = new DatabaseSync(dbpath, { timeout: 5000 });
    conn.exec("PRAGMA journal_mode=WAL");
    conn.exec("PRAGMA busy_timeout=5000");
    conn.exec("PRAGMA foreign_keys=ON");
    conn.exec("PRAGMA synchronous=NORMAL");

    let ver = _user_version(conn);
    if (ver > SCHEMA_VERSION) {
        conn.close();
        throw new FirewallError(
            "BUS_SCHEMA_NEWER",
            `bus db is schema v${ver}, this agent-bus supports v${SCHEMA_VERSION}; upgrade agent-bus`,
        );
    }
    if (ver === 0) {
        conn.exec("BEGIN IMMEDIATE");
        try {
            const ver_check = _user_version(conn);
            if (ver_check === 0) {
                _exec_script_statements(conn, SCHEMA_SQL);
                conn.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
                ver = SCHEMA_VERSION;
            }
            conn.exec("COMMIT");
        } catch (e: unknown) {
            conn.exec("ROLLBACK");
            throw e;
        }
    }

    if (ver < SCHEMA_VERSION) {
        conn.exec("PRAGMA foreign_keys=OFF");
        try {
            conn.exec("BEGIN IMMEDIATE");
            try {
                let ver_check = _user_version(conn);
                for (const [target_ver, fn] of MIGRATIONS) {
                    if (ver_check < target_ver) {
                        fn(conn);
                        conn.exec(`PRAGMA user_version = ${target_ver}`);
                        ver_check = target_ver;
                    }
                }
                conn.exec("COMMIT");
            } catch (e: unknown) {
                conn.exec("ROLLBACK");
                throw e;
            }
        } finally {
            conn.exec("PRAGMA foreign_keys=ON");
        }
        const fk_issues = conn.prepare("PRAGMA foreign_key_check").all();
        if (fk_issues.length > 0) {
            throw new Error(
                `Foreign key integrity check failed after migration: ${JSON.stringify(fk_issues)}`,
            );
        }
    }

    return conn;
}

const _POST_COMMIT_HOOKS: Map<DatabaseSync, Array<() => void>> = new Map();

export function after_commit(conn: DatabaseSync, fn: () => void): void {
    /** Invoke `fn` right after the outermost `immediate_tx(conn)` commits (or immediately if outside a tx). */
    if (!conn.isTransaction) {
        fn();
        return;
    }
    let hooks = _POST_COMMIT_HOOKS.get(conn);
    if (hooks === undefined) {
        hooks = [];
        _POST_COMMIT_HOOKS.set(conn, hooks);
    }
    hooks.push(fn);
}

// TS mirror of Python's @contextmanager: immediate_tx(conn, (c) => { ... }).
// Savepoint nesting and post-commit hook semantics match immediate_tx in db.py.
export function immediate_tx(conn: DatabaseSync, fn: (conn: DatabaseSync) => void): void {
    if (conn.isTransaction) {
        const sp = `sp_${randomBytes(6).toString("hex")}`;
        const base_hooks = _POST_COMMIT_HOOKS.get(conn)?.length ?? 0;
        conn.exec(`SAVEPOINT ${sp}`);
        try {
            fn(conn);
            conn.exec(`RELEASE SAVEPOINT ${sp}`);
        } catch (e: unknown) {
            const hooks = _POST_COMMIT_HOOKS.get(conn);
            if (hooks !== undefined) {
                hooks.length = base_hooks;
            }
            conn.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
            conn.exec(`RELEASE SAVEPOINT ${sp}`);
            throw e;
        }
        return;
    }
    conn.exec("BEGIN IMMEDIATE");
    try {
        fn(conn);
        conn.exec("COMMIT");
    } catch (e: unknown) {
        _POST_COMMIT_HOOKS.delete(conn);
        conn.exec("ROLLBACK");
        throw e;
    }
    const callbacks = _POST_COMMIT_HOOKS.get(conn) ?? [];
    _POST_COMMIT_HOOKS.delete(conn);
    for (const cb of callbacks) {
        cb();
    }
}

function _dumps_sorted(value: unknown): string {
    if (
        value === null ||
        typeof value === "string" ||
        typeof value === "number" ||
        typeof value === "boolean"
    ) {
        return JSON.stringify(value);
    }
    if (Array.isArray(value)) {
        return `[${value.map((v) => _dumps_sorted(v)).join(",")}]`;
    }
    if (typeof value === "object") {
        const obj = value as Record<string, unknown>;
        const keys = Object.keys(obj)
            .sort()
            .filter((k) => obj[k] !== undefined);
        const parts = keys.map((k) => `${JSON.stringify(k)}:${_dumps_sorted(obj[k])}`);
        return `{${parts.join(",")}}`;
    }
    throw new TypeError(`Object of type ${typeof value} is not JSON serializable`);
}

export function record_audit(
    conn: DatabaseSync,
    project: string,
    event_type: string,
    actor_session: string | null,
    summary: string,
    details: Record<string, unknown> | null = null,
    ts: number | null = null,
): void {
    const now = ts === null ? Math.floor(Date.now() / 1000) : ts;
    conn.prepare(
        "INSERT INTO audit_events(ts, project, event_type, actor_session, summary, details_json) " +
            "VALUES (?, ?, ?, ?, ?, ?)",
    ).run(now, project, event_type, actor_session, summary, _dumps_sorted(details ?? {}));
}

export function row_to_dict(row: SqlRow | null | undefined): SqlRow | null {
    if (row === null || row === undefined) {
        return null;
    }
    return { ...row };
}
