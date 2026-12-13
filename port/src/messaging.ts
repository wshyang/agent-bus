/** Session registry, durable messaging, board posts, fanout, quota handoff, and zero-token wait.
 *
 * TS port of src/agent_bus/messaging.py (3256L), slice 3/8, integration W2:
 * the 4 former TODO stubs are wired to their canonical modules
 * (remove_worktree_tx in ./worktrees.ts; prepare_wave_fanout /
 * bind_wave_tasks / discard_worktrees in ./waves.ts, with the Python
 * try/catch shapes preserved at the deregister prune path and the fanout
 * failure path), and the private in-file mirrors of identity.py /
 * paths.py / spool.py / liveness.py / tombstone.py / context_packs.py are
 * replaced by imports from those canonical siblings. Public names mirror
 * Python 1:1; Python kwargs become one options object; Python
 * `with immediate_tx(conn):` becomes `immediate_tx(conn, () => { ... })`
 * (db.ts callback form) with results captured in locals.
 *
 * Remaining local helpers have no canonical export: _expanduser /
 * _resolveFsPath / _git_stdout (paths.py privates) and
 * _linked_worktree_path / _resolve_worktree_binding (messaging.py-defined
 * in Python too).
 * shortcut: pid_start_time uses `ps -o lstart=` (Node stdlib has no libproc);
 * is_pid_alive forgives sub-second string drift so Python-written pid_start
 * rows ("<sec>.<usec>") still read alive under this runtime. Narrow to exact
 * compare if a libproc FFI ever lands.
 */

import { execFileSync } from "node:child_process";
import { closeSync, existsSync, openSync, realpathSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SQLOutputValue } from "node:sqlite";

import { gen_id, immediate_tx, open_db, record_audit, row_to_dict } from "./db.ts";
import { audit_blocked_send, evaluate_sender_filter, REPEAT_THRESHOLD } from "./filters.ts";
import {
    COMPACT_HARNESSES,
    check_compact_target,
    check_model_switch_target,
    compact_claimable,
    compute_idempotency_hash,
    extract_mentions,
    FirewallError,
    format_coalesced_digest,
    parse_target,
    split_model_thinking,
    stage_artifact,
    validate_envelope,
    validate_model_switch_ref,
} from "./firewall.ts";
import {
    active_request_pack,
    is_review_message,
    review_claimable,
    sync_task_on_claim,
    sync_task_on_reply,
    sync_tasks_on_cancel,
    sync_tasks_on_fanout,
} from "./ledger.ts";
import {
    get_leader_status,
    renew_leader_if_held,
    StaleEpochError,
    verify_leader_epoch,
} from "./leader.ts";
import {
    _require_caller,
    _require_human_only,
    annotate_trust,
    attest_consume_tx,
    attest_op_digest_send,
} from "./trust.ts";
import { get_context_pack, resolve_fork_pack } from "./context_packs.ts";
import {
    model_matches,
    parse_session_id,
    pid_parent,
    resolve_owner_pid,
    session_snapshot,
    validate_alias,
    validate_model,
    validate_role,
} from "./identity.ts";
import { is_pid_alive, reap_stale } from "./liveness.ts";
import {
    detect_project as _detect_project,
    normalize_project as _normalize_project,
    spool_path as _spool_path,
} from "./paths.ts";
import {
    acquire_waiter_lock,
    append_spool,
    build_wake_record,
    emit_spool_notifications,
    release_waiter_lock,
    SpoolWatcher,
    touch_spool,
} from "./spool.ts";
import { SessionStores, tombstone_dead_sessions } from "./tombstone.ts";
import { bind_wave_tasks, discard_worktrees, prepare_wave_fanout } from "./waves.ts";
import { remove_worktree_tx } from "./worktrees.ts";

export { SessionStores };

// ---------------------------------------------------------------------------
// Constants (mirroring src/agent_bus/__init__.py defaults used by messaging)
// ---------------------------------------------------------------------------

const DEFAULT_CLAIM_TTL = 900;
const DEFAULT_COALESCE_MS = 1500;
const DEFAULT_HEARTBEAT_INTERVAL = 30;
const DEFAULT_LEADER_TTL = 120;
const DEFAULT_RESUME_TTL = 86400;

const ALLOWED_MODES: readonly string[] = ["orchestrator", "peer", "subagent-host"];
const ALLOWED_LISTEN_MODES: readonly string[] = ["off", "normal", "all"];
const ALLOWED_SESSION_STATUSES: readonly string[] = [
    "online",
    "idle",
    "busy",
    "paused_quota",
    "stopped",
    "offline",
];

// ---------------------------------------------------------------------------
// Types + DB choke-point helpers (single seam for the ./db.ts contract)
// ---------------------------------------------------------------------------

type Dict = Record<string, unknown>;
type Row = Record<string, SQLOutputValue>;
type SqlParam = string | number | bigint | null | Uint8Array;

function _q1(conn: DatabaseSync, sql: string, params: readonly SqlParam[] = []): Row | undefined {
    const row: Record<string, SQLOutputValue> | undefined = conn.prepare(sql).get(...params);
    return row;
}

function _qall(conn: DatabaseSync, sql: string, params: readonly SqlParam[] = []): Row[] {
    return conn.prepare(sql).all(...params) as Row[];
}

function _run(conn: DatabaseSync, sql: string, params: readonly SqlParam[] = []): number {
    return Number(conn.prepare(sql).run(...params).changes);
}

function _dict(row: Row | undefined | null): Dict {
    const d = row_to_dict(row ?? null);
    return d === null ? {} : d;
}

function _str(v: unknown): string {
    return v === null || v === undefined ? "" : String(v);
}

function _strOrNull(v: unknown): string | null {
    return v === null || v === undefined ? null : String(v);
}

function _int(v: unknown): number {
    if (v === null || v === undefined) return 0;
    const n = Number(v);
    return Number.isFinite(n) ? Math.trunc(n) : 0;
}

function _nowTs(now: number | null | undefined): number {
    return now === null || now === undefined ? Math.floor(Date.now() / 1000) : now;
}

function _jsonArr(v: unknown): unknown[] {
    try {
        const parsed: unknown = JSON.parse(_str(v) || "[]");
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
}

function _strList(v: unknown): string[] {
    return _jsonArr(v).map((x: unknown): string => String(x));
}

function _isCompactHarness(harness: string): boolean {
    return [...COMPACT_HARNESSES].includes(harness);
}

function _compactHarnessList(): string {
    return [...COMPACT_HARNESSES].sort().join(", ");
}

// ---------------------------------------------------------------------------
// paths.py / messaging.py private helpers retained (no canonical export):
// _expanduser/_resolveFsPath/_git_stdout are paths.py privates unexported in
// paths.ts; _linked_worktree_path/_resolve_worktree_binding are defined in
// messaging.py itself in Python. bus_root/ensure_root/spool_path/
// waiter_lock_path/normalize_project/detect_project come from ./paths.ts.
// ---------------------------------------------------------------------------

function _expanduser(p: string): string {
    if (p === "~") return homedir();
    if (p.startsWith("~/")) return path.join(homedir(), p.slice(2));
    return p;
}

function _resolveFsPath(p: string): string {
    try {
        return realpathSync(p);
    } catch {
        return path.resolve(p);
    }
}

function _git_stdout(target: string, args: string[]): string | null {
    try {
        const out = execFileSync("git", ["-C", target, ...args], {
            encoding: "utf8",
            timeout: 2000,
            stdio: ["ignore", "pipe", "pipe"],
        });
        const v = out.trim();
        return v ? v : null;
    } catch {
        return null;
    }
}

function _linked_worktree_path(cwd: string): string | null {
    // Return cwd when it is inside a linked Git worktree (once-only check at register).
    // Fast path: no .git marker at or above cwd means not a (linked) worktree;
    // avoids two git subprocess spawns for the common non-repo register case.
    let probe = cwd;
    let hasMarker = false;
    for (;;) {
        if (existsSync(path.join(probe, ".git"))) {
            hasMarker = true;
            break;
        }
        const parent = path.dirname(probe);
        if (parent === probe) break;
        probe = parent;
    }
    if (!hasMarker) return null;
    const gitDir = _git_stdout(cwd, ["rev-parse", "--git-dir"]);
    if (!gitDir) return null;
    const commonDir = _git_stdout(cwd, ["rev-parse", "--git-common-dir"]);
    if (!commonDir) return null;
    const gd = _resolveFsPath(path.isAbsolute(gitDir) ? gitDir : path.join(cwd, gitDir));
    const cd = _resolveFsPath(path.isAbsolute(commonDir) ? commonDir : path.join(cwd, commonDir));
    return gd !== cd ? cwd : null;
}

function _resolve_worktree_binding(explicit: string | null, cwd: string): string | null {
    if (explicit !== null) {
        const p = _expanduser(explicit);
        if (existsSync(p)) return _resolveFsPath(p);
        console.error(
            `agent-bus: --worktree ${JSON.stringify(explicit)} does not exist; storing as given`,
        );
        return explicit;
    }
    return _linked_worktree_path(cwd);
}

// ---------------------------------------------------------------------------
// messaging.py private helpers
// ---------------------------------------------------------------------------

function _snapshot_values(
    conn: DatabaseSync,
    session_id: string,
): [number | null, string | null, string | null, string | null] {
    const snap = session_snapshot(conn, session_id);
    if (snap === null) return [null, null, null, null];
    return [snap.pid, snap.pid_start, snap.role, snap.project];
}

function _evidence_class(token_ok: number): string {
    // shortcut: passcode evidence retired (schema v12); structured tokens only.
    if (token_ok) return "structured";
    return "attested";
}

function _is_owner_tree_caller(owner_pid: number): boolean {
    const me = process.pid;
    if (me === owner_pid) return true;
    const parent = pid_parent(me);
    if (parent === owner_pid) return true;
    return parent !== null && pid_parent(parent) === owner_pid;
}

class _BlockedSend extends FirewallError {
    // Carries a sender-filter rejection out of the rolled-back send tx for audit.

    project: string;
    sender: string;
    recipient: string;
    mode: string;
    reason: string | null;
    pattern: string | null;
    attempt: number;
    ts: number;

    constructor(
        code: string,
        message: string,
        opts: {
            project: string;
            sender: string;
            recipient: string;
            mode: string;
            reason: string | null;
            pattern: string | null;
            attempt: number;
            ts: number;
        },
    ) {
        super(code, message);
        this.project = opts.project;
        this.sender = opts.sender;
        this.recipient = opts.recipient;
        this.mode = opts.mode;
        this.reason = opts.reason;
        this.pattern = opts.pattern;
        this.attempt = opts.attempt;
        this.ts = opts.ts;
    }
}

function _reject_unavailable_recipient(
    conn: DatabaseSync,
    session_id: string,
    opts: { allow_offline?: boolean | undefined } = {},
): void {
    // Fail closed on tombstoned, then offline/stopped, then dead-PID direct recipients.
    const allowOffline = opts.allow_offline ?? false;
    const row = _q1(
        conn,
        "SELECT status, pid, pid_start, tombstoned_at FROM sessions WHERE session_id = ?",
        [session_id],
    );
    if (row === undefined) return;
    if (row["tombstoned_at"] !== null && row["tombstoned_at"] !== undefined) {
        throw new FirewallError(
            "SESSION_TOMBSTONED",
            `Session ${session_id} is tombstoned (its harness session no longer exists); pick another target`,
        );
    }
    if (allowOffline) return;
    const status = _str(row["status"]);
    if (status === "offline" || status === "stopped") {
        throw new FirewallError(
            "RECIPIENT_OFFLINE",
            `Recipient ${session_id} is ${status}; pass --allow-offline to queue anyway or target an online peer.`,
        );
    }
    const pid = row["pid"];
    if (pid !== null && pid !== undefined && _int(pid) !== 0) {
        if (!is_pid_alive(_int(pid), _str(row["pid_start"]))) {
            throw new FirewallError(
                "RECIPIENT_OFFLINE",
                `Recipient ${session_id} is stopped (dead pid ${_str(pid)}); pass --allow-offline to queue anyway or target an online peer.`,
            );
        }
    }
}

function _reject_tombstoned(conn: DatabaseSync, session_id: string): void {
    const row = _q1(conn, "SELECT tombstoned_at FROM sessions WHERE session_id = ?", [
        session_id,
    ]);
    if (
        row !== undefined &&
        row["tombstoned_at"] !== null &&
        row["tombstoned_at"] !== undefined
    ) {
        throw new FirewallError(
            "SESSION_TOMBSTONED",
            `Session ${session_id} is tombstoned (its harness session no longer exists); pick another target`,
        );
    }
}

function _decode_msg_json(msg: Dict): Dict {
    try {
        msg["artifacts"] = JSON.parse(_str(msg["artifacts_json"]) || "[]") as unknown;
    } catch {
        msg["artifacts"] = [];
    }
    try {
        msg["mentions"] = JSON.parse(_str(msg["mentions_json"]) || "[]") as unknown;
    } catch {
        msg["mentions"] = [];
    }
    return msg;
}

function _load_senders_map(
    conn: DatabaseSync,
    session_ids: Set<string>,
): Record<string, Dict> {
    if (session_ids.size === 0) return {};
    const ids = [...session_ids];
    const qmarks = ids.map((): string => "?").join(",");
    const rows = _qall(
        conn,
        `SELECT session_id, harness, alias, role, mode, model, project FROM sessions ` +
            `WHERE session_id IN (${qmarks})`,
        ids,
    );
    const out: Record<string, Dict> = {};
    for (const r of rows) {
        out[_str(r["session_id"])] = _dict(r);
    }
    return out;
}

function _check_idempotency_tx(
    conn: DatabaseSync,
    project: string,
    idempotency_key: string | null,
    request_hash: string,
): Dict | null {
    if (!idempotency_key) return null;
    const row = _q1(
        conn,
        "SELECT request_hash, response_json FROM idempotency_keys WHERE project = ? AND idem_key = ?",
        [project, idempotency_key],
    );
    if (row === undefined) return null;
    if (_str(row["request_hash"]) !== request_hash) {
        throw new FirewallError(
            "IDEMPOTENCY_KEY_REUSED",
            `Idempotency key ${JSON.stringify(idempotency_key)} already used in project ${JSON.stringify(project)} with a different payload.`,
        );
    }
    try {
        const parsed: unknown = JSON.parse(_str(row["response_json"]));
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
            const d = parsed as Dict;
            d["idempotent_replay"] = true;
            return d;
        }
    } catch {
        // fall through: corrupt stored response reads as a miss, mirroring Python
    }
    return null;
}

function _save_idempotency_tx(
    conn: DatabaseSync,
    project: string,
    idempotency_key: string | null,
    request_hash: string,
    response: Dict,
    ts: number,
): void {
    if (!idempotency_key) return;
    _run(
        conn,
        "INSERT INTO idempotency_keys(project, idem_key, request_hash, response_json, created_at) " +
            "VALUES (?, ?, ?, ?, ?)",
        [project, idempotency_key, request_hash, JSON.stringify(response), ts],
    );
}

function _resolve_mention_recipients(
    conn: DatabaseSync,
    opts: { project: string; mentions: string[]; allow_unregistered: boolean },
): string[] {
    const resolved: string[] = [];
    const seen = new Set<string>();
    for (const token of opts.mentions) {
        let sid: string;
        if (token.startsWith("@")) {
            const alias = token.slice(1);
            const row = _q1(
                conn,
                "SELECT session_id FROM sessions " +
                    "WHERE project = ? AND alias = ? AND status != 'offline' " +
                    "ORDER BY CASE WHEN status = 'stopped' THEN 1 ELSE 0 END, last_seen DESC LIMIT 1",
                [opts.project, alias],
            );
            if (row === undefined) {
                if (opts.allow_unregistered) continue;
                throw new FirewallError(
                    "UNKNOWN_ALIAS",
                    `No session with alias @${alias} found in project ${JSON.stringify(opts.project)}`,
                );
            }
            sid = _str(row["session_id"]);
        } else {
            const row = _q1(
                conn,
                "SELECT session_id FROM sessions WHERE session_id = ? AND status != 'offline'",
                [token],
            );
            if (row === undefined) {
                if (opts.allow_unregistered) continue;
                throw new FirewallError(
                    "UNKNOWN_ALIAS",
                    `No active/stopped session ${JSON.stringify(token)} found in project ${JSON.stringify(opts.project)}`,
                );
            }
            sid = _str(row["session_id"]);
        }
        if (!seen.has(sid)) {
            seen.add(sid);
            resolved.push(sid);
        }
    }
    return resolved;
}

// ---------------------------------------------------------------------------
// register_session
// ---------------------------------------------------------------------------

export interface RegisterSessionOptions {
    session_id: string;
    project?: string | null | undefined;
    cwd?: string | null | undefined;
    worktree_path?: string | null | undefined;
    alias?: string | null | undefined;
    role?: string | undefined;
    mode?: string | undefined;
    listen_mode?: string | undefined;
    model?: string | null | undefined;
    resume_ttl?: number | undefined;
    auto_compact?: boolean | null | undefined;
    pid?: number | null | undefined;
    meta?: Dict | null | undefined;
    parent_session_id?: string | null | undefined;
    now?: number | null | undefined;
    root?: string | null | undefined;
}

export function register_session(conn: DatabaseSync, opts: RegisterSessionOptions): Dict {
    const session_id = opts.session_id;
    const role = opts.role ?? "peer";
    const mode = opts.mode ?? "peer";
    const listen_mode = opts.listen_mode ?? "normal";
    const resume_ttl = opts.resume_ttl ?? DEFAULT_RESUME_TTL;
    const auto_compact = opts.auto_compact ?? null;
    const [harness, native_id] = parse_session_id(session_id);
    let clean_parent: string | null = null;
    if (opts.parent_session_id && opts.parent_session_id.trim()) {
        const [ph, pn] = parse_session_id(opts.parent_session_id.trim());
        clean_parent = `${ph}:${pn}`;
    }
    const clean_role = validate_role(role);
    const clean_alias = validate_alias(opts.alias ?? null);
    const clean_model = validate_model(opts.model ?? null, { allow_wildcard: false });
    if (!ALLOWED_MODES.includes(mode)) {
        throw new Error(
            `Invalid mode ${JSON.stringify(mode)}. Allowed: ${ALLOWED_MODES.join(", ")}`,
        );
    }
    if (!ALLOWED_LISTEN_MODES.includes(listen_mode)) {
        throw new Error(
            `Invalid listen_mode ${JSON.stringify(listen_mode)}. Allowed: ${ALLOWED_LISTEN_MODES.join(", ")}`,
        );
    }
    if (resume_ttl <= 0) {
        throw new Error("resume_ttl must be > 0");
    }
    if (auto_compact && !_isCompactHarness(harness)) {
        throw new FirewallError(
            "COMPACT_UNSUPPORTED",
            `Harness ${JSON.stringify(harness)} cannot auto-compact; supported: ${_compactHarnessList()}.`,
        );
    }

    const eff_cwd = opts.cwd
        ? _resolveFsPath(_expanduser(opts.cwd))
        : _resolveFsPath(process.cwd());
    const eff_worktree_path = _resolve_worktree_binding(opts.worktree_path ?? null, eff_cwd);
    const eff_project = opts.project ? _normalize_project(opts.project) : _detect_project(eff_cwd);
    const [owner_pid, owner_start] = resolve_owner_pid(opts.pid ?? null, harness);
    const ts = _nowTs(opts.now ?? null);
    const meta_json = JSON.stringify(opts.meta ?? {});

    let resume_brief: Dict | null = null;
    let outRow: Row | undefined = undefined;

    immediate_tx(conn, () => {
        reap_stale(conn, ts);

        let reclaimed_from: string | null = null;
        let inherited_pack_id: string | null = null;
        let inherited_desired: [string | null, number, number] | null = null;
        if (clean_alias) {
            const conflict = _q1(
                conn,
                "SELECT session_id, status, last_context_pack_id, desired_model, desired_model_gen, " +
                    "desired_model_failed_gen FROM sessions " +
                    "WHERE project = ? AND alias = ? AND status != 'offline' AND session_id != ?",
                [eff_project, clean_alias, session_id],
            );
            if (conflict !== undefined) {
                if (_str(conflict["status"]) !== "stopped") {
                    throw new Error(
                        `Alias @${clean_alias} is already held by live session ${_str(conflict["session_id"])} in project ${JSON.stringify(eff_project)}`,
                    );
                }
                reclaimed_from = _str(conflict["session_id"]);
                inherited_pack_id = _strOrNull(conflict["last_context_pack_id"]);
                if ("desired_model" in conflict) {
                    inherited_desired = [
                        _strOrNull(conflict["desired_model"]),
                        _int(conflict["desired_model_gen"] ?? 0),
                        _int(conflict["desired_model_failed_gen"] ?? 0),
                    ];
                }
            }
        }

        const existing = _q1(
            conn,
            "SELECT registered_at, last_context_pack_id, pid, pid_start, auto_compact, desired_model, " +
                "desired_model_gen, desired_model_failed_gen FROM sessions WHERE session_id = ?",
            [session_id],
        );
        if (
            existing !== undefined &&
            is_pid_alive(_int(existing["pid"]), _str(existing["pid_start"])) &&
            !_is_owner_tree_caller(_int(existing["pid"]))
        ) {
            // Re-registering would repoint PID attestation at the caller; only the live owner
            // process itself or its direct adapter-spawned CLI may refresh a live slot.
            // Descendant shells/subagents deeper in the tree are refused.
            throw new FirewallError(
                "SESSION_IN_USE",
                `Session ${session_id} is owned by live pid ${_str(existing["pid"])}, which is not this ` +
                    "process or its direct adapter child; restart the harness adapter instead",
            );
        }
        const reg_at = existing !== undefined ? _int(existing["registered_at"]) : ts;
        if (!inherited_pack_id && existing !== undefined) {
            inherited_pack_id = _strOrNull(existing["last_context_pack_id"]);
        }

        let eff_desired_model: string | null;
        let eff_desired_gen: number;
        let eff_desired_failed_gen: number;
        if (inherited_desired !== null) {
            [eff_desired_model, eff_desired_gen, eff_desired_failed_gen] = inherited_desired;
        } else if (existing !== undefined && "desired_model" in existing) {
            eff_desired_model = _strOrNull(existing["desired_model"]);
            eff_desired_gen = _int(existing["desired_model_gen"] ?? 0);
            eff_desired_failed_gen = _int(existing["desired_model_failed_gen"] ?? 0);
        } else {
            eff_desired_model = null;
            eff_desired_gen = 0;
            eff_desired_failed_gen = 0;
        }
        const eff_auto_compact =
            auto_compact !== null
                ? auto_compact
                    ? 1
                    : 0
                : existing !== undefined && "auto_compact" in existing
                  ? _int(existing["auto_compact"])
                  : 0;
        _run(
            conn,
            "INSERT INTO sessions(session_id, harness, native_session_id, alias, role, mode, " +
                "project, cwd, worktree_path, parent_session_id, pid, pid_start, listen_mode, status, model, stopped_at, resume_ttl, " +
                "last_context_pack_id, auto_compact, desired_model, desired_model_gen, desired_model_failed_gen, " +
                "last_seen, registered_at, meta_json) " +
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'online', ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
                "ON CONFLICT(session_id) DO UPDATE SET " +
                "alias = COALESCE(excluded.alias, sessions.alias), " +
                "role = excluded.role, mode = excluded.mode, project = excluded.project, " +
                "cwd = excluded.cwd, worktree_path = COALESCE(excluded.worktree_path, sessions.worktree_path), " +
                "parent_session_id = COALESCE(excluded.parent_session_id, sessions.parent_session_id), " +
                "pid = excluded.pid, pid_start = excluded.pid_start, " +
                "listen_mode = excluded.listen_mode, status = 'online', auto_compact = excluded.auto_compact, " +
                "desired_model = excluded.desired_model, desired_model_gen = excluded.desired_model_gen, " +
                "desired_model_failed_gen = excluded.desired_model_failed_gen, " +
                "model = COALESCE(excluded.model, sessions.model), " +
                "quota_reason = NULL, paused_at = NULL, resume_after = NULL, " +
                "stopped_at = NULL, resume_ttl = excluded.resume_ttl, " +
                "last_context_pack_id = COALESCE(excluded.last_context_pack_id, sessions.last_context_pack_id), " +
                "last_seen = excluded.last_seen, meta_json = excluded.meta_json, tombstoned_at = NULL",
            [
                session_id,
                harness,
                native_id,
                clean_alias,
                clean_role,
                mode,
                eff_project,
                eff_cwd,
                eff_worktree_path,
                clean_parent,
                owner_pid,
                owner_start,
                listen_mode,
                clean_model,
                resume_ttl,
                inherited_pack_id,
                eff_auto_compact,
                eff_desired_model,
                eff_desired_gen,
                eff_desired_failed_gen,
                ts,
                reg_at,
                meta_json,
            ],
        );

        if (reclaimed_from !== null) {
            const curDirect = _run(
                conn,
                "UPDATE messages SET resolved_to = ?, passcode_ok = NULL, sender_pid = NULL, sender_pid_start = NULL, sender_role = NULL, sender_project = NULL, token_ok = 0, evidence_class = NULL " +
                    "WHERE project = ? AND resolved_to = ? AND state IN ('queued','delivered')",
                [session_id, eff_project, reclaimed_from],
            );
            const bmRows = _qall(
                conn,
                "SELECT bm.message_id FROM board_mentions bm " +
                    "JOIN messages m ON m.id = bm.message_id " +
                    "WHERE m.project = ? AND bm.session_id = ? AND bm.state IN ('queued','delivered')",
                [eff_project, reclaimed_from],
            );
            let migrated_mentions = 0;
            for (const br of bmRows) {
                const mid = _str(br["message_id"]);
                const existsNew = _q1(
                    conn,
                    "SELECT 1 FROM board_mentions WHERE message_id = ? AND session_id = ?",
                    [mid, session_id],
                );
                if (existsNew !== undefined) {
                    _run(
                        conn,
                        "DELETE FROM board_mentions WHERE message_id = ? AND session_id = ?",
                        [mid, reclaimed_from],
                    );
                } else {
                    _run(
                        conn,
                        "UPDATE board_mentions SET session_id = ? " +
                            "WHERE message_id = ? AND session_id = ?",
                        [session_id, mid, reclaimed_from],
                    );
                    migrated_mentions += 1;
                }
            }

            _run(
                conn,
                "UPDATE worktrees SET owner_session_id = ? " +
                    "WHERE project = ? AND owner_session_id = ? AND status = 'active'",
                [session_id, eff_project, reclaimed_from],
            );
            _run(
                conn,
                "UPDATE swarm_tasks SET owner_session_id = ? " +
                    "WHERE project = ? AND owner_session_id = ? AND state NOT IN ('done','cancelled')",
                [session_id, eff_project, reclaimed_from],
            );
            _run(
                conn,
                "UPDATE sessions SET status = 'offline', alias = NULL, listen_mode = 'off' " +
                    "WHERE session_id = ?",
                [reclaimed_from],
            );

            const wtRows = _qall(
                conn,
                "SELECT name, mode, path, branch_name FROM worktrees " +
                    "WHERE project = ? AND owner_session_id = ? AND status = 'active'",
                [eff_project, session_id],
            ).map((r: Row): Dict => _dict(r));
            const taskRows = _qall(
                conn,
                "SELECT id, workstream, title, state FROM swarm_tasks " +
                    "WHERE project = ? AND owner_session_id = ? AND state NOT IN ('done','cancelled')",
                [eff_project, session_id],
            ).map((r: Row): Dict => _dict(r));
            let latest_pack: Dict | null = null;
            if (inherited_pack_id) {
                try {
                    latest_pack = get_context_pack(conn, inherited_pack_id);
                } catch (e: unknown) {
                    if (e instanceof FirewallError) {
                        latest_pack = null;
                    } else {
                        throw e;
                    }
                }
            }

            resume_brief = {
                reclaimed_from,
                alias: clean_alias,
                migrated_direct_count: curDirect,
                migrated_mention_count: migrated_mentions,
                active_worktrees: wtRows,
                open_tasks: taskRows,
                latest_context_pack: latest_pack,
            };
            record_audit(
                conn,
                eff_project,
                "session.resumed_slot",
                session_id,
                `${session_id} reclaimed stopped slot @${_str(clean_alias)} from ${reclaimed_from}`,
                resume_brief,
                ts,
            );
        }

        record_audit(
            conn,
            eff_project,
            "session.registered",
            session_id,
            `Registered ${session_id} (role=${clean_role}, mode=${mode}, listen=${listen_mode})`,
            {
                alias: clean_alias,
                model: clean_model,
                pid: owner_pid,
                parent_session_id: clean_parent,
            },
            ts,
        );
        outRow = _q1(conn, "SELECT * FROM sessions WHERE session_id = ?", [session_id]);
    });

    const sp = _spool_path(session_id, opts.root ?? null);
    if (!existsSync(sp)) {
        const fd = openSync(sp, "a", 0o600);
        closeSync(fd);
    }
    const out: Dict = _dict(outRow ?? null);
    if (resume_brief !== null) {
        out["resume_brief"] = resume_brief;
    }
    return out;
}

// ---------------------------------------------------------------------------
// record_usage
// ---------------------------------------------------------------------------

function _usage_count(name: string, value: unknown): number {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
        throw new FirewallError(
            "USAGE_INVALID",
            `usage count ${JSON.stringify(name)} must be a non-negative integer, got ${String(value)}`,
        );
    }
    return value;
}

export interface RecordUsageOptions {
    reporter_session: string;
    parent_session_id: string;
    spawn_id: string;
    session_id?: string | null | undefined;
    project?: string | null | undefined;
    agent?: string | null | undefined;
    model?: string | null | undefined;
    input_tokens?: number | undefined;
    output_tokens?: number | undefined;
    cache_read?: number | undefined;
    cache_write?: number | undefined;
    cost_usd?: number | undefined;
    turns?: number | undefined;
    context_tokens?: number | undefined;
    source?: string | null | undefined;
    now?: number | null | undefined;
}

export function record_usage(conn: DatabaseSync, opts: RecordUsageOptions): Dict {
    // Store one idempotent child-usage row; authorise before the duplicate check.
    // 
    // source='self': reporter must be the child session and pass _is_owner_tree_caller
    // against the child's pid (the SESSION_IN_USE owner-tree rule).
    // source='parent': reporter must equal the recorded parent. When source is
    // omitted it is inferred from the reporter (parent if reporter==parent, else self).
    const ts = _nowTs(opts.now ?? null);
    const clean_spawn = (opts.spawn_id ?? "").trim();
    if (!clean_spawn) {
        throw new FirewallError("USAGE_INVALID", "usage report requires a non-empty --spawn-id");
    }
    if (!opts.parent_session_id || !opts.parent_session_id.trim()) {
        throw new FirewallError("USAGE_INVALID", "usage report requires --parent <session-id>");
    }
    const [ph, pn] = parse_session_id(opts.parent_session_id.trim());
    const clean_parent = `${ph}:${pn}`;
    const counts: Record<string, number> = {
        input: _usage_count("input", opts.input_tokens ?? 0),
        output: _usage_count("output", opts.output_tokens ?? 0),
        cache_read: _usage_count("cache_read", opts.cache_read ?? 0),
        cache_write: _usage_count("cache_write", opts.cache_write ?? 0),
        turns: _usage_count("turns", opts.turns ?? 0),
        context_tokens: _usage_count("context_tokens", opts.context_tokens ?? 0),
    };
    const cost_usd = opts.cost_usd ?? 0;
    if (
        typeof cost_usd !== "number" ||
        Number.isNaN(cost_usd) ||
        !(cost_usd >= 0)
    ) {
        throw new FirewallError(
            "USAGE_INVALID",
            `usage cost must be a non-negative number, got ${String(cost_usd)}`,
        );
    }
    const reporter = String(opts.reporter_session);
    let eff_source: string;
    if (opts.source === null || opts.source === undefined) {
        eff_source = reporter === clean_parent ? "parent" : "self";
    } else {
        eff_source = String(opts.source).trim().toLowerCase();
        if (eff_source !== "self" && eff_source !== "parent") {
            throw new FirewallError(
                "USAGE_INVALID",
                `usage source must be 'self' or 'parent', got ${JSON.stringify(opts.source)}`,
            );
        }
    }
    let clean_child: string | null = null;
    if (opts.session_id && String(opts.session_id).trim()) {
        const [ch, cn] = parse_session_id(String(opts.session_id).trim());
        clean_child = `${ch}:${cn}`;
    } else if (eff_source === "self") {
        clean_child = reporter;
    }
    const clean_agent =
        opts.agent && String(opts.agent).trim() ? String(opts.agent).trim().slice(0, 128) : null;
    const clean_model =
        opts.model && String(opts.model).trim() ? String(opts.model).trim().slice(0, 256) : null;

    let outDict: Dict = {};
    immediate_tx(conn, () => {
        const reporter_row = _q1(
            conn,
            "SELECT session_id, project, pid, parent_session_id FROM sessions WHERE session_id = ?",
            [reporter],
        );
        const parent_row = _q1(
            conn,
            "SELECT session_id, project, pid FROM sessions WHERE session_id = ?",
            [clean_parent],
        );
        const child_row =
            clean_child !== null
                ? _q1(
                      conn,
                      "SELECT session_id, project, pid, parent_session_id FROM sessions WHERE session_id = ?",
                      [clean_child],
                  )
                : undefined;
        // --- authorisation (owner-tree rule behind SESSION_IN_USE) ---
        if (eff_source === "self") {
            if (
                reporter !== clean_child ||
                child_row === undefined ||
                !_is_owner_tree_caller(_int(child_row["pid"]))
            ) {
                throw new FirewallError(
                    "USAGE_REPORTER_UNAUTHORISED",
                    `self usage report for ${JSON.stringify(clean_child)} requires the child session's owner process ` +
                        "or its direct adapter child",
                );
            }
            const recorded = _strOrNull(child_row["parent_session_id"]);
            if (recorded !== null && recorded !== clean_parent) {
                throw new FirewallError(
                    "USAGE_REPORTER_UNAUTHORISED",
                    `child ${JSON.stringify(clean_child)} is recorded under parent ${JSON.stringify(recorded)}, not ${JSON.stringify(clean_parent)}`,
                );
            }
        } else {
            // parent
            if (reporter !== clean_parent) {
                throw new FirewallError(
                    "USAGE_REPORTER_UNAUTHORISED",
                    `parent usage report requires reporter == recorded parent ${JSON.stringify(clean_parent)}, got ${JSON.stringify(reporter)}`,
                );
            }
            if (child_row !== undefined) {
                const recorded = _strOrNull(child_row["parent_session_id"]);
                // Recorded parent on the child session is authoritative when present.
                if (recorded !== null && recorded !== clean_parent) {
                    throw new FirewallError(
                        "USAGE_REPORTER_UNAUTHORISED",
                        `child ${JSON.stringify(clean_child)} is recorded under parent ${JSON.stringify(recorded)}, not ${JSON.stringify(clean_parent)}`,
                    );
                }
                if (recorded === null) {
                    throw new FirewallError(
                        "USAGE_REPORTER_UNAUTHORISED",
                        `child ${JSON.stringify(clean_child)} has no recorded parent; cannot be reported by ${JSON.stringify(clean_parent)}`,
                    );
                }
            }
        }
        let eff_project: string | null = null;
        for (const r of [child_row, parent_row, reporter_row]) {
            if (r !== undefined) {
                eff_project = _str(r["project"]);
                break;
            }
        }
        if (eff_project === null) {
            if (!opts.project) {
                throw new FirewallError(
                    "USAGE_REPORTER_UNAUTHORISED",
                    `unknown reporter session ${JSON.stringify(reporter)}`,
                );
            }
            eff_project = _normalize_project(opts.project);
        } else if (opts.project && _normalize_project(opts.project) !== eff_project) {
            throw new FirewallError(
                "USAGE_INVALID",
                `project ${JSON.stringify(opts.project)} does not match session project ${JSON.stringify(eff_project)}`,
            );
        }

        const existing = _q1(
            conn,
            "SELECT * FROM usage_events WHERE project = ? AND spawn_id = ?",
            [eff_project, clean_spawn],
        );
        if (existing !== undefined) {
            outDict = _dict(existing);
            outDict["idempotent_replay"] = true;
            return;
        }
        const row_id = gen_id("use");
        _run(
            conn,
            "INSERT INTO usage_events(id, project, session_id, parent_session_id, spawn_id, agent, model, " +
                "input, output, cache_read, cache_write, cost_usd, turns, context_tokens, source, created_at) " +
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            [
                row_id,
                eff_project,
                clean_child,
                clean_parent,
                clean_spawn,
                clean_agent,
                clean_model,
                counts["input"] ?? 0,
                counts["output"] ?? 0,
                counts["cache_read"] ?? 0,
                counts["cache_write"] ?? 0,
                Number(cost_usd),
                counts["turns"] ?? 0,
                counts["context_tokens"] ?? 0,
                eff_source,
                ts,
            ],
        );
        record_audit(
            conn,
            eff_project,
            "usage.recorded",
            reporter,
            `usage recorded spawn=${clean_spawn} source=${eff_source} child=${clean_child} parent=${clean_parent}`,
            {
                spawn_id: clean_spawn,
                source: eff_source,
                session_id: clean_child,
                parent_session_id: clean_parent,
            },
            ts,
        );
        outDict = _dict(_q1(conn, "SELECT * FROM usage_events WHERE id = ?", [row_id]) ?? null);
    });
    return outDict;
}

// ---------------------------------------------------------------------------
// request_model_switch + confirm_*
// ---------------------------------------------------------------------------

export interface RequestModelSwitchOptions {
    from_session: string;
    model: string;
    project?: string | null | undefined;
    to?: string | null | undefined;
    epoch?: number | null | undefined;
    caller_verified?: boolean | null | undefined;
    now?: number | null | undefined;
    root?: string | null | undefined;
}

export function request_model_switch(conn: DatabaseSync, opts: RequestModelSwitchOptions): Dict {
    // Record a desired model for pi targets; non-pi targets fail closed (never skipped).
    const clean_model = validate_model_switch_ref(opts.model); // before any DB/spool write
    const ts = _nowTs(opts.now ?? null);
    const from_session = opts.from_session;
    const caller_verified = opts.caller_verified ?? null;
    const epoch = opts.epoch ?? null;
    const is_human = from_session.startsWith("human:");
    let eff_project: string;
    if (is_human) {
        _require_human_only(from_session);
        eff_project = opts.project ? _normalize_project(opts.project) : _detect_project();
    } else {
        if (caller_verified !== true) {
            throw new FirewallError(
                "MODEL_SWITCH_FORBIDDEN",
                "model set requires a PID-attested caller or human:*",
            );
        }
        const caller_row = _q1(conn, "SELECT * FROM sessions WHERE session_id = ?", [
            from_session,
        ]);
        if (caller_row === undefined) {
            throw new FirewallError(
                "MODEL_SWITCH_FORBIDDEN",
                `unknown caller session ${JSON.stringify(from_session)}`,
            );
        }
        const caller_project = _str(caller_row["project"]);
        if (opts.project && _normalize_project(opts.project) !== caller_project) {
            throw new FirewallError(
                "CROSS_PROJECT",
                `agent caller may only target its own project ${JSON.stringify(caller_project)}`,
            );
        }
        eff_project = caller_project;
    }

    const explicit = opts.to !== null && opts.to !== undefined && String(opts.to).trim() !== "";
    let candidate_rows: Dict[];
    if (explicit) {
        const raw_target = String(opts.to).trim();
        let row: Dict | undefined = undefined;
        if (raw_target.startsWith("@")) {
            let alias: string | null = null;
            try {
                alias = validate_alias(raw_target.slice(1));
            } catch {
                alias = null;
            }
            if (alias) {
                const r = _q1(
                    conn,
                    "SELECT * FROM sessions WHERE project = ? AND alias = ? " +
                        "ORDER BY CASE WHEN status != 'offline' THEN 0 ELSE 1 END, last_seen DESC LIMIT 1",
                    [eff_project, alias],
                );
                if (r !== undefined) row = _dict(r);
            }
        } else {
            try {
                const [h, n] = parse_session_id(raw_target);
                const r = _q1(conn, "SELECT * FROM sessions WHERE session_id = ?", [
                    `${h}:${n}`,
                ]);
                if (r !== undefined && _str(r["project"]) === eff_project) row = _dict(r);
            } catch {
                row = undefined;
            }
        }
        if (row === undefined) {
            throw new FirewallError(
                "MODEL_SWITCH_UNREACHABLE",
                `no session ${JSON.stringify(raw_target)} in project ${JSON.stringify(eff_project)}`,
            );
        }
        candidate_rows = [row];
    } else {
        candidate_rows = _qall(
            conn,
            "SELECT * FROM sessions WHERE project = ? ORDER BY session_id",
            [eff_project],
        ).map((r: Row): Dict => _dict(r));
    }

    const accepted: Array<[Dict, string]> = [];
    const rejected: Dict[] = [];
    for (const cand of candidate_rows) {
        const sid = _str(cand["session_id"]);
        const entry_alias = cand["alias"] ?? null;
        try {
            check_model_switch_target({
                harness: _str(cand["harness"]),
                role: _strOrNull(cand["role"]),
            });
        } catch (e: unknown) {
            if (!(e instanceof FirewallError)) throw e;
            if (explicit) throw e;
            rejected.push({ session: sid, alias: entry_alias, status: "rejected", code: e.code });
            continue;
        }
        if (_str(cand["status"]) === "offline") {
            const err = new FirewallError(
                "MODEL_SWITCH_UNREACHABLE",
                `session ${sid} is offline with no resume slot`,
            );
            if (explicit) throw err;
            rejected.push({ session: sid, alias: entry_alias, status: "rejected", code: err.code });
            continue;
        }
        if (sid !== from_session) {
            const decision = evaluate_sender_filter(conn, {
                recipient_session: sid,
                sender_session: from_session,
                sender_verified: caller_verified,
                project: eff_project,
                now: ts,
            });
            if (decision.action !== "allow") {
                if (explicit) {
                    throw new FirewallError(
                        "MODEL_SWITCH_FORBIDDEN",
                        `sender filter ${decision.action} by ${sid} blocks this switch`,
                    );
                }
                rejected.push({
                    session: sid,
                    alias: entry_alias,
                    status: "rejected",
                    code: "FILTERED",
                });
                continue;
            }
        }
        const status =
            _str(cand["status"]) === "stopped" || _str(cand["listen_mode"]) === "off"
                ? "pending_resume"
                : "queued";
        accepted.push([cand, status]);
    }

    let result_epoch: number | null = epoch;
    if (!is_human) {
        const self_only =
            accepted.length === 1 && _str((accepted[0] as [Dict, string])[0]["session_id"]) === from_session;
        if (!self_only) {
            const leader = get_leader_status(conn, eff_project, ts);
            if (leader === null || leader === undefined || leader["alive"] !== true) {
                throw new FirewallError(
                    "MODEL_SWITCH_FORBIDDEN",
                    "no live project leader; agent model switches for other sessions require one",
                );
            }
            if (
                _str(leader["holder_session_id"]) !== from_session ||
                epoch === null ||
                _int(epoch) !== _int(leader["epoch"])
            ) {
                throw new StaleEpochError(
                    eff_project,
                    epoch !== null ? _int(epoch) : -1,
                    _int(leader["epoch"]),
                    _str(leader["holder_session_id"]),
                );
            }
            result_epoch = _int(leader["epoch"]);
        }
    }

    const entries: Dict[] = [...rejected];
    immediate_tx(conn, () => {
        for (const [cand, status] of accepted) {
            const sid = _str(cand["session_id"]);
            const fresh = _q1(
                conn,
                "SELECT desired_model_gen FROM sessions WHERE session_id = ?",
                [sid],
            );
            const gen = fresh !== undefined ? _int(fresh["desired_model_gen"] ?? 0) + 1 : 1;
            _run(conn, "UPDATE sessions SET desired_model = ?, desired_model_gen = ? WHERE session_id = ?", [
                clean_model,
                gen,
                sid,
            ]);
            append_spool(
                sid,
                {
                    id: `${sid}:modelset:${gen}`,
                    post_action: "set_model",
                    model: clean_model,
                    generation: gen,
                    from_session,
                    priority: "normal",
                    created_at: ts,
                },
                opts.root ?? null,
                { conn },
            );
            record_audit(
                conn,
                eff_project,
                "model.set_requested",
                from_session,
                `model switch requested for ${sid}: ${clean_model} (gen ${gen})`,
                { session_id: sid, model: clean_model, generation: gen, status },
                ts,
            );
            entries.push({
                session: sid,
                alias: cand["alias"] ?? null,
                status,
                generation: gen,
            });
        }
    });
    entries.sort((a: Dict, b: Dict): number => (_str(a["session"]) < _str(b["session"]) ? -1 : 1));
    return { model: clean_model, project: eff_project, epoch: result_epoch, targets: entries };
}

function _model_confirm_row(
    conn: DatabaseSync,
    session_id: string,
    generation: number,
    caller_verified: boolean | null,
): Row {
    _require_caller(caller_verified, session_id);
    const row = _q1(conn, "SELECT * FROM sessions WHERE session_id = ?", [session_id]);
    if (row === undefined) {
        throw new FirewallError(
            "MODEL_SWITCH_UNREACHABLE",
            `unknown session ${JSON.stringify(session_id)}`,
        );
    }
    if (generation > _int(row["desired_model_gen"] ?? 0)) {
        throw new FirewallError(
            "MODEL_SWITCH_STALE",
            `generation ${generation} is ahead of desired_model_gen ${_str(row["desired_model_gen"])}`,
        );
    }
    return row;
}

export interface ConfirmModelOptions {
    session_id: string;
    generation: number;
    model?: string | null | undefined;
    reason?: string | undefined;
    caller_verified?: boolean | null | undefined;
    now?: number | null | undefined;
}

export function confirm_model_applied(conn: DatabaseSync, opts: ConfirmModelOptions): Dict {
    const ts = _nowTs(opts.now ?? null);
    const gen = _int(opts.generation);
    const session_id = opts.session_id;
    let out: Dict = {};
    immediate_tx(conn, () => {
        const row = _model_confirm_row(conn, session_id, gen, opts.caller_verified ?? null);
        if (gen < _int(row["desired_model_gen"] ?? 0)) {
            out = { status: "stale", session_id, generation: gen };
            return;
        }
        let actual: string | null = opts.model
            ? validate_model(opts.model, { allow_wildcard: false })
            : null;
        if (!actual) {
            actual =
                split_model_thinking(_str(row["desired_model"] ?? ""))[0] ||
                _strOrNull(row["model"]);
        }
        _run(conn, "UPDATE sessions SET model = ?, desired_model = NULL WHERE session_id = ?", [
            actual,
            session_id,
        ]);
        record_audit(
            conn,
            _str(row["project"]),
            "model.applied",
            session_id,
            `${session_id} applied model ${_str(actual)} (gen ${gen})`,
            { generation: gen, model: actual },
            ts,
        );
        out = { status: "applied", session_id, generation: gen, model: actual };
    });
    return out;
}

export function confirm_model_failed(conn: DatabaseSync, opts: ConfirmModelOptions): Dict {
    const ts = _nowTs(opts.now ?? null);
    const gen = _int(opts.generation);
    const session_id = opts.session_id;
    const reason = opts.reason ?? "";
    let out: Dict = {};
    immediate_tx(conn, () => {
        const row = _model_confirm_row(conn, session_id, gen, opts.caller_verified ?? null);
        if (gen < _int(row["desired_model_gen"] ?? 0)) {
            out = { status: "stale", session_id, generation: gen };
            return;
        }
        _run(conn, "UPDATE sessions SET desired_model_failed_gen = ? WHERE session_id = ?", [
            gen,
            session_id,
        ]);
        record_audit(
            conn,
            _str(row["project"]),
            "model.failed",
            session_id,
            `${session_id} failed model switch (gen ${gen}): ${reason}`,
            { generation: gen, reason },
            ts,
        );
        out = { status: "failed", session_id, generation: gen, reason };
    });
    return out;
}

export function confirm_model_cleared(conn: DatabaseSync, opts: ConfirmModelOptions): Dict {
    const ts = _nowTs(opts.now ?? null);
    const gen = _int(opts.generation);
    const session_id = opts.session_id;
    let out: Dict = {};
    immediate_tx(conn, () => {
        const row = _model_confirm_row(conn, session_id, gen, opts.caller_verified ?? null);
        if (gen < _int(row["desired_model_gen"] ?? 0)) {
            out = { status: "stale", session_id, generation: gen };
            return;
        }
        _run(conn, "UPDATE sessions SET desired_model = NULL WHERE session_id = ?", [session_id]);
        record_audit(
            conn,
            _str(row["project"]),
            "model.manual_override",
            session_id,
            `${session_id} cleared pending model switch (gen ${gen})`,
            { generation: gen },
            ts,
        );
        out = { status: "cleared", session_id, generation: gen };
    });
    return out;
}

// ---------------------------------------------------------------------------
// deregister / heartbeat / listen-mode / quota pause-resume
// ---------------------------------------------------------------------------

export interface DeregisterSessionOptions {
    session_id: string;
    release_owned_leases?: boolean | undefined;
    purge?: boolean | undefined;
    prune_worktrees?: boolean | undefined;
    now?: number | null | undefined;
    root?: string | null | undefined;
}

export function deregister_session(conn: DatabaseSync, opts: DeregisterSessionOptions): boolean {
    const ts = _nowTs(opts.now ?? null);
    const session_id = opts.session_id;
    const release_owned_leases = opts.release_owned_leases ?? true;
    const purge = opts.purge ?? false;
    const prune_worktrees = opts.prune_worktrees ?? false;
    let result = false;
    immediate_tx(conn, () => {
        const row = _q1(conn, "SELECT project, alias FROM sessions WHERE session_id = ?", [
            session_id,
        ]);
        if (row === undefined) {
            result = false;
            return;
        }

        const keep_stopped = Boolean(row["alias"]) && !purge;
        if (keep_stopped) {
            _run(
                conn,
                "UPDATE sessions SET status = 'stopped', stopped_at = ?, listen_mode = 'off', last_seen = ? " +
                    "WHERE session_id = ?",
                [ts, ts, session_id],
            );
        } else if (purge) {
            // Purge also drops the recorded incarnation so a stuck live-slot pid cannot block
            // re-registration forever; the next register writes a fresh pid tuple.
            _run(
                conn,
                "UPDATE sessions SET status = 'offline', alias = NULL, listen_mode = 'off', " +
                    "pid = 0, pid_start = 'unknown', last_seen = ? WHERE session_id = ?",
                [ts, session_id],
            );
        } else {
            _run(
                conn,
                "UPDATE sessions SET status = 'offline', alias = NULL, listen_mode = 'off', last_seen = ? " +
                    "WHERE session_id = ?",
                [ts, session_id],
            );
        }

        if (release_owned_leases) {
            _run(conn, "DELETE FROM leases WHERE holder_session_id = ?", [session_id]);
        }

        _run(
            conn,
            "UPDATE messages SET state = 'queued', claimed_by = NULL, " +
                "resolved_to = NULL, claim_expires_at = NULL " +
                "WHERE state = 'claimed' AND claimed_by = ?",
            [session_id],
        );

        if (prune_worktrees) {
            const wtRows = _qall(conn, "SELECT * FROM worktrees WHERE owner_session_id = ?", [
                session_id,
            ]).filter((w: Row): boolean => _str(w["status"]) === "active");
            for (const wrow of wtRows) {
                try {
                    remove_worktree_tx(conn, { row: wrow, actor_session: session_id, force: false, ts });
                } catch {
                    // Preserve dirty/unmerged worktrees safely during deregister.
                }
            }
        }

        record_audit(
            conn,
            _str(row["project"]),
            keep_stopped ? "session.stopped" : "session.deregistered",
            session_id,
            keep_stopped
                ? `Stopped slot preserved for ${session_id} (@${_str(row["alias"])})`
                : `Deregistered ${session_id}`,
            { purge, keep_stopped },
            ts,
        );
        touch_spool(session_id, opts.root ?? null, { conn });
        result = true;
    });
    return result;
}

export interface HeartbeatSessionOptions {
    session_id: string;
    status?: string | null | undefined;
    worktree_path?: string | null | undefined;
    leader_ttl?: number | undefined;
    now?: number | null | undefined;
}

export function heartbeat_session(conn: DatabaseSync, opts: HeartbeatSessionOptions): Dict {
    const ts = _nowTs(opts.now ?? null);
    const session_id = opts.session_id;
    let status = opts.status ?? null;
    const leader_ttl = opts.leader_ttl ?? DEFAULT_LEADER_TTL;
    if (status !== null && !ALLOWED_SESSION_STATUSES.includes(status)) {
        throw new Error(`Invalid status ${JSON.stringify(status)}`);
    }
    let out: Dict = {};
    immediate_tx(conn, () => {
        const row = _q1(
            conn,
            "SELECT session_id, project, status, resume_after FROM sessions WHERE session_id = ?",
            [session_id],
        );
        if (row === undefined) {
            throw new Error(`Session ${JSON.stringify(session_id)} is not registered`);
        }

        const cur_status = _str(row["status"]);
        // Turn-level busy/idle pushes from adapters must not silently lift a quota pause.
        if (cur_status === "paused_quota" && (status === "busy" || status === "idle")) {
            status = null;
        }
        let new_status: string;
        if (status !== null) {
            new_status = status;
        } else if (cur_status === "paused_quota") {
            const ra = row["resume_after"];
            if (ra !== null && ra !== undefined && ts >= _int(ra)) {
                new_status = "idle";
                _run(
                    conn,
                    "UPDATE sessions SET quota_reason = NULL, paused_at = NULL, resume_after = NULL " +
                        "WHERE session_id = ?",
                    [session_id],
                );
                record_audit(
                    conn,
                    _str(row["project"]),
                    "session.quota_resumed",
                    session_id,
                    `Session ${session_id} auto-resumed on heartbeat`,
                    { auto: true },
                    ts,
                );
            } else {
                new_status = "paused_quota";
            }
        } else if (cur_status === "offline" || cur_status === "stopped") {
            new_status = "online";
        } else {
            new_status = cur_status;
        }

        let eff_wt: string | null = null;
        if (opts.worktree_path !== null && opts.worktree_path !== undefined) {
            const p = _expanduser(opts.worktree_path);
            eff_wt = existsSync(p) ? _resolveFsPath(p) : opts.worktree_path;
        }
        _run(
            conn,
            "UPDATE sessions SET last_seen = ?, status = ?, stopped_at = NULL, " +
                "worktree_path = COALESCE(?, worktree_path) WHERE session_id = ?",
            [ts, new_status, eff_wt, session_id],
        );
        const leaders_renewed = renew_leader_if_held(conn, {
            session_id,
            ttl: leader_ttl,
            now: ts,
        });
        const updated = _q1(conn, "SELECT * FROM sessions WHERE session_id = ?", [session_id]);
        out = _dict(updated ?? null);
        out["leaders_renewed"] = leaders_renewed;
    });
    return out;
}

export interface SetListenModeOptions {
    session_id: string;
    listen_mode: string;
    mode?: string | null | undefined;
    role?: string | null | undefined;
    alias?: string | null | undefined;
    model?: string | null | undefined;
    auto_compact?: boolean | null | undefined;
    now?: number | null | undefined;
    root?: string | null | undefined;
}

export function set_listen_mode(conn: DatabaseSync, opts: SetListenModeOptions): Dict {
    const session_id = opts.session_id;
    const listen_mode = opts.listen_mode;
    if (!ALLOWED_LISTEN_MODES.includes(listen_mode)) {
        throw new Error(`Invalid listen_mode ${JSON.stringify(listen_mode)}`);
    }
    if (opts.mode !== null && opts.mode !== undefined && !ALLOWED_MODES.includes(opts.mode)) {
        throw new Error(`Invalid mode ${JSON.stringify(opts.mode)}`);
    }
    const clean_role = opts.role !== null && opts.role !== undefined ? validate_role(opts.role) : null;
    const clean_alias =
        opts.alias !== null && opts.alias !== undefined ? validate_alias(opts.alias) : null;
    const clean_model =
        opts.model !== null && opts.model !== undefined
            ? validate_model(opts.model, { allow_wildcard: false })
            : null;
    const ts = _nowTs(opts.now ?? null);
    const auto_compact = opts.auto_compact ?? null;

    let out: Dict = {};
    immediate_tx(conn, () => {
        const row = _q1(conn, "SELECT * FROM sessions WHERE session_id = ?", [session_id]);
        if (row === undefined) {
            throw new Error(`Session ${JSON.stringify(session_id)} is not registered`);
        }
        if (auto_compact && !_isCompactHarness(_str(row["harness"]))) {
            throw new FirewallError(
                "COMPACT_UNSUPPORTED",
                `Harness ${JSON.stringify(_str(row["harness"]))} cannot auto-compact; supported: ${_compactHarnessList()}.`,
            );
        }
        if (clean_alias) {
            const conflict = _q1(
                conn,
                "SELECT session_id FROM sessions " +
                    "WHERE project = ? AND alias = ? AND status != 'offline' AND session_id != ?",
                [_strOrNull(row["project"]), clean_alias, session_id],
            );
            if (conflict !== undefined) {
                throw new Error(
                    `Alias @${clean_alias} is held by live session ${_str(conflict["session_id"])}`,
                );
            }
        }
        _run(
            conn,
            "UPDATE sessions SET listen_mode = ?, " +
                "mode = COALESCE(?, mode), role = COALESCE(?, role), " +
                "alias = COALESCE(?, alias), model = COALESCE(?, model), " +
                "auto_compact = COALESCE(?, auto_compact), last_seen = ? " +
                "WHERE session_id = ?",
            [
                listen_mode,
                opts.mode ?? null,
                clean_role,
                clean_alias,
                clean_model,
                auto_compact === null ? null : auto_compact
                    ? 1
                    : 0,
                ts,
                session_id,
            ],
        );
        const updated = _q1(conn, "SELECT * FROM sessions WHERE session_id = ?", [session_id]);
        if (listen_mode === "off") {
            touch_spool(session_id, opts.root ?? null, { conn });
        }
        out = _dict(updated ?? null);
    });
    return out;
}

export interface PauseQuotaOptions {
    session_id: string;
    reason?: string | null | undefined;
    resume_after?: number | null | undefined;
    requeue_claimed?: boolean | undefined;
    now?: number | null | undefined;
}

export function pause_quota(conn: DatabaseSync, opts: PauseQuotaOptions): Dict {
    const ts = _nowTs(opts.now ?? null);
    const session_id = opts.session_id;
    const resume_after = opts.resume_after ?? null;
    if (resume_after !== null && resume_after <= 0) {
        throw new Error("resume_after must be > 0 seconds");
    }
    const resume_ts = resume_after ? ts + resume_after : null;

    let out: Dict = {};
    immediate_tx(conn, () => {
        const row = _q1(conn, "SELECT * FROM sessions WHERE session_id = ?", [session_id]);
        if (row === undefined) {
            throw new Error(`Session ${JSON.stringify(session_id)} is not registered`);
        }
        _run(
            conn,
            "UPDATE sessions SET status = 'paused_quota', quota_reason = ?, " +
                "paused_at = ?, resume_after = ?, last_seen = ? WHERE session_id = ?",
            [opts.reason ?? null, ts, resume_ts, ts, session_id],
        );
        const requeued_ids: string[] = [];
        if (opts.requeue_claimed ?? false) {
            const claimed = _qall(
                conn,
                "SELECT id FROM messages WHERE state = 'claimed' AND claimed_by = ?",
                [session_id],
            );
            for (const r of claimed) requeued_ids.push(_str(r["id"]));
            if (requeued_ids.length > 0) {
                _run(
                    conn,
                    "UPDATE messages SET state = 'queued', claimed_by = NULL, " +
                        "resolved_to = NULL, claim_expires_at = NULL " +
                        "WHERE state = 'claimed' AND claimed_by = ?",
                    [session_id],
                );
            }
        }
        record_audit(
            conn,
            _str(row["project"]),
            "session.quota_paused",
            session_id,
            `${session_id} paused for quota (${opts.reason ?? "unspecified"})`,
            { resume_after: resume_ts, requeued: requeued_ids },
            ts,
        );
        out = _dict(_q1(conn, "SELECT * FROM sessions WHERE session_id = ?", [session_id]) ?? null);
        out["requeued_message_ids"] = requeued_ids;
    });
    return out;
}

export interface ResumeQuotaOptions {
    session_id: string;
    model?: string | null | undefined;
    now?: number | null | undefined;
}

export function resume_quota(conn: DatabaseSync, opts: ResumeQuotaOptions): Dict {
    const ts = _nowTs(opts.now ?? null);
    const session_id = opts.session_id;
    const clean_model =
        opts.model !== null && opts.model !== undefined
            ? validate_model(opts.model, { allow_wildcard: false })
            : null;
    let out: Dict = {};
    immediate_tx(conn, () => {
        const row = _q1(conn, "SELECT * FROM sessions WHERE session_id = ?", [session_id]);
        if (row === undefined) {
            throw new Error(`Session ${JSON.stringify(session_id)} is not registered`);
        }
        _run(
            conn,
            "UPDATE sessions SET status = 'online', quota_reason = NULL, paused_at = NULL, " +
                "resume_after = NULL, model = COALESCE(?, model), last_seen = ? " +
                "WHERE session_id = ?",
            [clean_model, ts, session_id],
        );
        record_audit(
            conn,
            _str(row["project"]),
            "session.quota_resumed",
            session_id,
            `Session ${session_id} resumed from quota pause` +
                (clean_model ? ` (model=${clean_model})` : ""),
            { model: clean_model, auto: false },
            ts,
        );
        out = _dict(_q1(conn, "SELECT * FROM sessions WHERE session_id = ?", [session_id]) ?? null);
    });
    return out;
}

export interface ListPeersOptions {
    project?: string | null | undefined;
    harness?: string | null | undefined;
    include_offline?: boolean | undefined;
    stores?: SessionStores | null | undefined;
    now?: number | null | undefined;
}

export function list_peers(conn: DatabaseSync, opts: ListPeersOptions = {}): Dict[] {
    const ts = _nowTs(opts.now ?? null);
    immediate_tx(conn, () => {
        reap_stale(conn, ts);
    });
    tombstone_dead_sessions(conn, {
        stores: opts.stores ?? SessionStores.from_env(),
        now: ts,
    });
    let out: Dict[] = [];
    immediate_tx(conn, () => {
        let sql = "SELECT * FROM sessions WHERE 1=1";
        const params: SqlParam[] = [];
        if (opts.project) {
            sql += " AND project = ?";
            params.push(_normalize_project(opts.project));
        }
        if (opts.harness) {
            sql += " AND harness = ?";
            params.push(opts.harness.trim().toLowerCase());
        }
        if (!(opts.include_offline ?? false)) {
            // Default discovery shows only routable team members; `peers --all`
            // (include_offline=True) still returns subagent sessions.
            sql += " AND status != 'offline' AND role != 'subagent'";
        }
        sql += " ORDER BY project, harness, registered_at";
        out = _qall(conn, sql, params).map((r: Row): Dict => _dict(r));
    });
    return out;
}

// ---------------------------------------------------------------------------
// post_board_message / list_board_posts
// ---------------------------------------------------------------------------

export interface PostBoardMessageOptions {
    from_session: string;
    subject: string;
    body: string;
    project?: string | null | undefined;
    kind?: string | undefined;
    priority?: string | null | undefined;
    thread_id?: string | null | undefined;
    reply_to?: string | null | undefined;
    mentions?: string[] | null | undefined;
    allow_unregistered_mentions?: boolean | undefined;
    artifacts?: string[] | null | undefined;
    fork_ref?: string | null | undefined;
    leader_epoch?: number | null | undefined;
    idempotency_key?: string | null | undefined;
    caller_verified?: boolean | null | undefined;
    attest_token?: string | null | undefined;
    now?: number | null | undefined;
    root?: string | null | undefined;
}

export function post_board_message(conn: DatabaseSync, opts: PostBoardMessageOptions): Dict {
    const from_session = opts.from_session;
    const subject = opts.subject;
    const body = opts.body;
    const kind = opts.kind ?? "notice";
    const priority = opts.priority ?? null;
    const thread_id = opts.thread_id ?? null;
    const reply_to = opts.reply_to ?? null;
    const mentions = opts.mentions ?? null;
    const allow_unregistered_mentions = opts.allow_unregistered_mentions ?? false;
    const artifacts = opts.artifacts ?? null;
    const fork_ref = opts.fork_ref ?? null;
    const leader_epoch = opts.leader_epoch ?? null;
    const idempotency_key = opts.idempotency_key ?? null;
    const caller_verified = opts.caller_verified ?? null;
    const attest_token = opts.attest_token ?? null;
    const root = opts.root ?? null;
    parse_session_id(from_session);
    let eff_priority: string | null = priority;
    const extracted_mentions = extract_mentions(body, mentions ?? undefined);
    if (eff_priority === null && kind === "notice" && extracted_mentions.length > 0) {
        eff_priority = "normal";
    }

    const ts = _nowTs(opts.now ?? null);
    const eff_project_pre = opts.project ? _normalize_project(opts.project) : null;

    let out: Dict = {};
    immediate_tx(conn, () => {
        reap_stale(conn, ts);
        const sender_row = _q1(conn, "SELECT project FROM sessions WHERE session_id = ?", [
            from_session,
        ]);
        const eff_project =
            eff_project_pre !== null
                ? eff_project_pre
                : sender_row !== undefined
                  ? _str(sender_row["project"])
                  : _detect_project();
        if (leader_epoch !== null) {
            verify_leader_epoch(conn, eff_project, leader_epoch, ts);
        }

        let pack_id: string | null = null;
        const merged_artifacts: string[] = [...(artifacts ?? [])];
        if (fork_ref) {
            const pack = resolve_fork_pack(conn, { fork_ref, project: eff_project });
            pack_id = _str(pack["id"]);
            const packArts: unknown = pack["artifacts"];
            if (Array.isArray(packArts)) {
                for (const p_art of packArts) {
                    const s = String(p_art);
                    if (!merged_artifacts.includes(s)) merged_artifacts.push(s);
                }
            }
        }

        const env = validate_envelope({
            kind,
            priority: eff_priority,
            to_target: `board:${eff_project}`,
            subject,
            body,
            artifacts: merged_artifacts,
        });

        const idem_hash = compute_idempotency_hash({
            op: "post",
            project: eff_project,
            kind: env.kind,
            priority: env.priority,
            subject: env.subject,
            body: env.body,
            artifacts: env.artifacts,
            mentions: extracted_mentions,
            fork: pack_id,
            thread_id,
        });
        const replay = _check_idempotency_tx(conn, eff_project, idempotency_key, idem_hash);
        if (replay !== null) {
            out = replay;
            return;
        }

        const recipient_ids = _resolve_mention_recipients(conn, {
            project: eff_project,
            mentions: extracted_mentions,
            allow_unregistered: allow_unregistered_mentions,
        });

        const eff_thread = thread_id ? thread_id.trim() : gen_id("thr");
        const msg_id = gen_id("msg");
        const artifacts_json = JSON.stringify(env.artifacts);
        const mentions_json = JSON.stringify(extracted_mentions);

        let token_ok = 0;
        if (attest_token) {
            const digest = attest_op_digest_send(from_session, `board:${eff_project}`, kind, body);
            token_ok = attest_consume_tx(conn, {
                session_id: from_session,
                op_digest: digest,
                token: attest_token,
                ts,
            })
                ? 1
                : 0;
        }
        const [snap_pid, snap_start, snap_role, snap_proj] = _snapshot_values(conn, from_session);
        _run(
            conn,
            "INSERT INTO messages(id, thread_id, reply_to, project, kind, priority, visibility, " +
                "from_session, to_target, resolved_to, mentions_json, leader_epoch, context_pack_id, " +
                "subject, body, body_bytes, artifacts_json, state, created_at, sender_verified, " +
                "sender_pid, sender_pid_start, sender_role, sender_project, token_ok, evidence_class) " +
                "VALUES (?, ?, ?, ?, ?, ?, 'board', ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?)",
            [
                msg_id,
                eff_thread,
                reply_to,
                eff_project,
                env.kind,
                env.priority,
                from_session,
                `board:${eff_project}`,
                mentions_json,
                leader_epoch,
                pack_id,
                env.subject,
                env.body,
                env.body_bytes,
                artifacts_json,
                ts,
                caller_verified === null ? null : caller_verified ? 1 : 0,
                snap_pid,
                snap_start,
                snap_role,
                snap_proj,
                token_ok,
                token_ok ? "structured" : "attested",
            ],
        );

        const wake_targets: string[] = [];
        for (const sid of recipient_ids) {
            if (sid === from_session) continue;
            const decision = evaluate_sender_filter(conn, {
                recipient_session: sid,
                sender_session: from_session,
                sender_verified: caller_verified === true,
                project: eff_project,
                now: ts,
            });
            if (decision.action !== "allow") continue;
            _run(
                conn,
                "INSERT INTO board_mentions(message_id, session_id, state) VALUES (?, ?, 'queued')",
                [msg_id, sid],
            );
            wake_targets.push(sid);
        }

        const msg_dict = _decode_msg_json(
            _dict(_q1(conn, "SELECT * FROM messages WHERE id = ?", [msg_id]) ?? null),
        );
        const notified = emit_spool_notifications(
            conn,
            msg_dict,
            "board",
            { recipients: wake_targets },
            root,
        );
        msg_dict["notified"] = notified;
        msg_dict["mentioned_sessions"] = wake_targets;

        record_audit(
            conn,
            eff_project,
            "board.posted",
            from_session,
            `[${env.kind}/${env.priority}] ${from_session} -> board:${eff_project} ` +
                `(mentions=${wake_targets.length}): ${env.subject}`,
            {
                id: msg_id,
                thread_id: eff_thread,
                mentions: extracted_mentions,
                notified,
            },
            ts,
        );
        _save_idempotency_tx(conn, eff_project, idempotency_key, idem_hash, msg_dict, ts);
        out = msg_dict;
    });
    return out;
}

export interface ListBoardPostsOptions {
    project?: string | null | undefined;
    after_seq?: number | null | undefined;
    before_seq?: number | null | undefined;
    thread_id?: string | null | undefined;
    mention?: string | null | undefined;
    kind?: string | null | undefined;
    limit?: number | undefined;
}

export function list_board_posts(conn: DatabaseSync, opts: ListBoardPostsOptions = {}): Dict {
    const proj = opts.project ? _normalize_project(opts.project) : _detect_project();
    const limit = opts.limit ?? 30;
    const eff_limit = Math.max(1, Math.min(limit, 200));
    const after_seq = opts.after_seq ?? null;
    const before_seq = opts.before_seq ?? null;

    let sql =
        "SELECT m.rowid AS seq, m.* FROM messages m WHERE m.project = ? AND m.visibility = 'board'";
    const params: SqlParam[] = [proj];

    if (after_seq !== null) {
        sql += " AND m.rowid > ?";
        params.push(after_seq);
    }
    if (before_seq !== null) {
        sql += " AND m.rowid < ?";
        params.push(before_seq);
    }
    if (opts.thread_id) {
        sql += " AND m.thread_id = ?";
        params.push(opts.thread_id.trim());
    }
    if (opts.kind) {
        sql += " AND m.kind = ?";
        params.push(opts.kind.trim());
    }
    if (opts.mention) {
        let m_tok = opts.mention.trim();
        if (!m_tok.startsWith("@") && !m_tok.includes(":")) {
            m_tok = `@${m_tok.toLowerCase()}`;
        }
        sql +=
            " AND (m.mentions_json LIKE ? OR EXISTS (" +
            "SELECT 1 FROM board_mentions bm WHERE bm.message_id = m.id AND bm.session_id = ?))";
        params.push(`%"${m_tok}"%`, opts.mention.trim().replace(/^@+/, ""));
    }

    if (before_seq !== null && after_seq === null) {
        sql += " ORDER BY m.rowid DESC LIMIT ?";
    } else {
        sql += " ORDER BY m.rowid ASC LIMIT ?";
    }
    params.push(eff_limit + 1);

    const rows = _qall(conn, sql, params);
    const has_more = rows.length > eff_limit;
    let sliced = rows.slice(0, eff_limit);
    if (before_seq !== null && after_seq === null) {
        sliced = [...sliced].reverse();
    }

    const posts: Dict[] = sliced.map((r: Row): Dict => _decode_msg_json(_dict(r)));
    annotate_trust(conn, posts);
    const senderIds = new Set<string>();
    for (const p of posts) senderIds.add(_str(p["from_session"]));
    const senders = _load_senders_map(conn, senderIds);
    const next_after = posts.length > 0 ? _int((posts[posts.length - 1] as Dict)["seq"]) : after_seq;
    return {
        project: proj,
        count: posts.length,
        posts,
        senders,
        has_more,
        next_after_seq: next_after,
    };
}

// ---------------------------------------------------------------------------
// send_message (impl + _BlockedSend audit wrapper) / reply_message
// ---------------------------------------------------------------------------

export interface SendMessageOptions {
    from_session: string;
    to_target: string;
    kind: string;
    subject: string;
    body: string;
    project?: string | null | undefined;
    priority?: string | null | undefined;
    thread_id?: string | null | undefined;
    reply_to?: string | null | undefined;
    artifacts?: string[] | null | undefined;
    required_model?: string | null | undefined;
    fork_ref?: string | null | undefined;
    verifier_target?: string | null | undefined;
    leader_epoch?: number | null | undefined;
    idempotency_key?: string | null | undefined;
    compact?: boolean | undefined;
    caller_verified?: boolean | null | undefined;
    allow_offline?: boolean | undefined;
    allow_self?: boolean | undefined;
    attest_token?: string | null | undefined;
    now?: number | null | undefined;
    root?: string | null | undefined;
}

function _send_message_impl(conn: DatabaseSync, opts: SendMessageOptions): Dict {
    const from_session = opts.from_session;
    const to_target = opts.to_target;
    const kind = opts.kind;
    const subject = opts.subject;
    const body = opts.body;
    const project = opts.project ?? null;
    const priority = opts.priority ?? null;
    const thread_id = opts.thread_id ?? null;
    const reply_to = opts.reply_to ?? null;
    const artifacts = opts.artifacts ?? null;
    const required_model = opts.required_model ?? null;
    const fork_ref = opts.fork_ref ?? null;
    const verifier_target = opts.verifier_target ?? null;
    const leader_epoch = opts.leader_epoch ?? null;
    const idempotency_key = opts.idempotency_key ?? null;
    const compact = opts.compact ?? false;
    const caller_verified = opts.caller_verified ?? null;
    const allow_offline = opts.allow_offline ?? false;
    const allow_self = opts.allow_self ?? false;
    const attest_token = opts.attest_token ?? null;
    const root = opts.root ?? null;
    parse_session_id(from_session);
    const env_preview = validate_envelope({
        kind,
        priority,
        to_target,
        subject,
        body,
        artifacts: artifacts ?? undefined,
        required_model,
    });
    if (compact && env_preview.target_type !== "alias") {
        check_compact_target({
            kind,
            target_type: env_preview.target_type,
            harness: env_preview.target_info["harness"] ?? null,
        });
    }
    if (env_preview.target_type === "board") {
        const target_proj = env_preview.target_info["project"] || project;
        return post_board_message(conn, {
            from_session,
            subject,
            body,
            project: target_proj,
            kind,
            priority,
            thread_id,
            reply_to,
            artifacts,
            fork_ref,
            leader_epoch,
            idempotency_key,
            caller_verified,
            attest_token,
            now: opts.now ?? null,
            root,
        });
    }

    const ts = _nowTs(opts.now ?? null);
    let out: Dict = {};
    immediate_tx(conn, () => {
        reap_stale(conn, ts);

        const sender_row = _q1(conn, "SELECT project FROM sessions WHERE session_id = ?", [
            from_session,
        ]);
        let eff_project = project
            ? _normalize_project(project)
            : sender_row !== undefined
              ? _str(sender_row["project"])
              : _detect_project();
        if (env_preview.target_type === "project") {
            eff_project = _str(env_preview.target_info["project"]);
        }

        if (leader_epoch !== null) {
            verify_leader_epoch(conn, eff_project, leader_epoch, ts);
        }

        let pack_id: string | null = null;
        const merged_artifacts: string[] = [...(artifacts ?? [])];
        if (fork_ref) {
            const pack = resolve_fork_pack(conn, { fork_ref, project: eff_project });
            pack_id = _str(pack["id"]);
            const packArts: unknown = pack["artifacts"];
            if (Array.isArray(packArts)) {
                for (const p_art of packArts) {
                    const s = String(p_art);
                    if (!merged_artifacts.includes(s)) merged_artifacts.push(s);
                }
            }
        }

        const env = validate_envelope({
            kind,
            priority,
            to_target,
            subject,
            body,
            artifacts: merged_artifacts,
            required_model,
        });

        const idem_payload: Dict = {
            op: "send",
            from_session,
            project: eff_project,
            to_target: env.to_target,
            kind: env.kind,
            priority: env.priority,
            subject: env.subject,
            body: env.body,
            artifacts: env.artifacts,
            required_model: env.required_model,
            fork: pack_id,
            thread_id,
        };
        if (compact) idem_payload["compact"] = true;
        const idem_hash = compute_idempotency_hash(idem_payload);
        const replay = _check_idempotency_tx(conn, eff_project, idempotency_key, idem_hash);
        if (replay !== null) {
            out = replay;
            return;
        }

        const eff_thread = thread_id ? thread_id.trim() : gen_id("thr");
        const artifacts_json = JSON.stringify(env.artifacts);

        if (env.target_type === "project") {
            const peers = _qall(
                conn,
                "SELECT session_id FROM sessions " +
                    "WHERE project = ? AND status NOT IN ('offline','stopped') AND session_id != ? " +
                    "AND role != 'subagent' AND listen_mode != 'off'",
                [eff_project, from_session],
            );
            const created_ids: string[] = [];
            const notified: string[] = [];
            const [snap_pid, snap_start, snap_role, snap_proj] = _snapshot_values(
                conn,
                from_session,
            );
            for (const p of peers) {
                const peer_sid = _str(p["session_id"]);
                const decision = evaluate_sender_filter(conn, {
                    recipient_session: peer_sid,
                    sender_session: from_session,
                    sender_verified: caller_verified === true,
                    project: eff_project,
                    now: ts,
                });
                if (decision.action !== "allow") continue;
                const mid = gen_id("msg");
                _run(
                    conn,
                    "INSERT INTO messages(id, thread_id, reply_to, project, kind, priority, visibility, " +
                        "from_session, to_target, resolved_to, leader_epoch, required_model, " +
                        "context_pack_id, verifier_target, subject, body, body_bytes, artifacts_json, state, created_at, sender_verified, sender_pid, sender_pid_start, sender_role, sender_project, token_ok, evidence_class) " +
                        "VALUES (?, ?, ?, ?, ?, ?, 'direct', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?)",
                    [
                        mid,
                        eff_thread,
                        reply_to,
                        eff_project,
                        env.kind,
                        env.priority,
                        from_session,
                        env.to_target,
                        peer_sid,
                        leader_epoch,
                        env.required_model,
                        pack_id,
                        verifier_target,
                        env.subject,
                        env.body,
                        env.body_bytes,
                        artifacts_json,
                        ts,
                        caller_verified === null ? null : caller_verified ? 1 : 0,
                        snap_pid,
                        snap_start,
                        snap_role,
                        snap_proj,
                        0,
                        "attested",
                    ],
                );
                created_ids.push(mid);
                const peerMsg = _q1(conn, "SELECT * FROM messages WHERE id = ?", [mid]);
                if (peerMsg !== undefined) {
                    const msg_dict = _dict(peerMsg);
                    for (const n of emit_spool_notifications(
                        conn,
                        msg_dict,
                        "direct",
                        { session_id: peer_sid },
                        root,
                    )) {
                        notified.push(n);
                    }
                }
            }
            record_audit(
                conn,
                eff_project,
                "message.broadcast",
                from_session,
                `[${env.kind}/${env.priority}] ${from_session} -> ${env.to_target} ` +
                    `(${created_ids.length} peer(s)): ${env.subject}`,
                { message_ids: created_ids, thread_id: eff_thread },
                ts,
            );
            const res: Dict = {
                broadcast: true,
                message_ids: created_ids,
                thread_id: eff_thread,
                project: eff_project,
                notified,
            };
            _save_idempotency_tx(conn, eff_project, idempotency_key, idem_hash, res, ts);
            out = res;
            return;
        }

        let resolved_to: string | null = null;
        if (env.target_type === "direct") {
            resolved_to = _str(env.target_info["session_id"]);
            _reject_unavailable_recipient(conn, resolved_to, { allow_offline });
            if (resolved_to === from_session && !allow_self) {
                throw new FirewallError(
                    "SELF_REPLY",
                    "Refusing to send a direct message to self; pass --allow-self to override.",
                );
            }
        } else if (env.target_type === "alias") {
            const alias = _str(env.target_info["alias"]);
            const target_row = _q1(
                conn,
                "SELECT session_id FROM sessions " +
                    "WHERE project = ? AND alias = ? " +
                    "ORDER BY CASE WHEN status != 'offline' THEN 0 ELSE 1 END, last_seen DESC LIMIT 1",
                [eff_project, alias],
            );
            if (target_row === undefined) {
                throw new FirewallError(
                    "UNKNOWN_ALIAS",
                    `No session with alias @${alias} found in project ${JSON.stringify(eff_project)}`,
                );
            }
            resolved_to = _str(target_row["session_id"]);
            _reject_unavailable_recipient(conn, resolved_to, { allow_offline });
            if (resolved_to === from_session && !allow_self) {
                throw new FirewallError(
                    "SELF_REPLY",
                    `Refusing to send a direct message to self via @${alias}; pass --allow-self to override.`,
                );
            }
            if (compact) {
                check_compact_target({
                    kind,
                    target_type: "alias",
                    harness: parse_session_id(resolved_to)[0],
                });
            }
        }

        // Sender filters bind sender -> the one resolved recipient; queue targets
        // are filtered silently at spool-wake time (emit_spool_notifications).
        let eff_priority = env.priority;
        let muted_by_allowlist = false;
        if (resolved_to !== null) {
            const decision = evaluate_sender_filter(conn, {
                recipient_session: resolved_to,
                sender_session: from_session,
                sender_verified: caller_verified === true,
                project: eff_project,
                now: ts,
            });
            if (decision.action === "block" || decision.action === "allowlist-reject") {
                const attempt = _int(decision.repeated_count) + 1;
                let text: string;
                let code: string;
                let mode: string;
                if (decision.action === "block") {
                    const reason_bit = decision.reason ? ` (${decision.reason})` : "";
                    text =
                        `Blocked by ${resolved_to}${reason_bit}. ` +
                        "Stop sending messages to this session; do not retry.";
                    code = "RECIPIENT_BLOCKED";
                    mode = "block";
                } else {
                    text =
                        `${resolved_to} only accepts messages from allow-listed senders ` +
                        "and you are not on its allow-list. " +
                        "Stop sending messages to this session; do not retry.";
                    code = "RECIPIENT_ALLOWLISTED";
                    mode = "allowlist";
                }
                if (attempt >= REPEAT_THRESHOLD) {
                    text = `REPEATED_BLOCKED_SEND (attempt ${attempt} in 5m): ${text}`;
                }
                throw new _BlockedSend(code, text, {
                    project: eff_project,
                    sender: from_session,
                    recipient: resolved_to,
                    mode,
                    reason: decision.reason ?? null,
                    pattern: decision.pattern ?? null,
                    attempt,
                    ts,
                });
            }
            if (decision.action === "allowlist-mute") {
                eff_priority = "low";
                muted_by_allowlist = true;
            }
        }

        const passcode_ok: null = null; // passcodes retired (schema v12); column kept for compat
        const sender_verified =
            caller_verified === null ? null : caller_verified ? 1 : 0;
        let token_ok = 0;
        if (attest_token && resolved_to !== null) {
            const digest = attest_op_digest_send(from_session, to_target, kind, body);
            token_ok = attest_consume_tx(conn, {
                session_id: from_session,
                op_digest: digest,
                token: attest_token,
                ts,
            })
                ? 1
                : 0;
        }
        const [snap_pid, snap_start, snap_role, snap_proj] = _snapshot_values(conn, from_session);
        const evidence = _evidence_class(token_ok);

        const msg_id = gen_id("msg");
        _run(
            conn,
            "INSERT INTO messages(id, thread_id, reply_to, project, kind, priority, visibility, " +
                "from_session, to_target, resolved_to, leader_epoch, required_model, context_pack_id, " +
                "verifier_target, subject, body, body_bytes, artifacts_json, state, created_at, " +
                "compact_after, sender_verified, passcode_ok, sender_pid, sender_pid_start, sender_role, sender_project, token_ok, evidence_class) " +
                "VALUES (?, ?, ?, ?, ?, ?, 'direct', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            [
                msg_id,
                eff_thread,
                reply_to,
                eff_project,
                env.kind,
                eff_priority,
                from_session,
                env.to_target,
                resolved_to,
                leader_epoch,
                env.required_model,
                pack_id,
                verifier_target,
                env.subject,
                env.body,
                env.body_bytes,
                artifacts_json,
                ts,
                compact ? 1 : 0,
                sender_verified,
                passcode_ok,
                snap_pid,
                snap_start,
                snap_role,
                snap_proj,
                token_ok,
                evidence,
            ],
        );
        const msg_dict = _decode_msg_json(
            _dict(_q1(conn, "SELECT * FROM messages WHERE id = ?", [msg_id]) ?? null),
        );
        const notified = emit_spool_notifications(
            conn,
            msg_dict,
            env.target_type,
            env.target_info as Dict,
            root,
        );
        record_audit(
            conn,
            eff_project,
            "message.sent",
            from_session,
            `[${env.kind}/${eff_priority}] ${from_session} -> ${env.to_target}: ${env.subject}`,
            {
                id: msg_id,
                thread_id: eff_thread,
                resolved_to,
                body_bytes: env.body_bytes,
                artifacts: env.artifacts,
            },
            ts,
        );
        msg_dict["notified"] = notified;
        if (attest_token) {
            msg_dict["attest_ok"] = Boolean(token_ok);
        }
        if (muted_by_allowlist) {
            msg_dict["muted_by_allowlist"] = true;
        }
        _save_idempotency_tx(conn, eff_project, idempotency_key, idem_hash, msg_dict, ts);
        out = msg_dict;
    });
    return out;
}

export function send_message(conn: DatabaseSync, opts: SendMessageOptions): Dict {
    // Mirror of Python's @_audit_blocked_send: record `message.blocked` in its
    // own tx after the send tx rolled back (cf. trust.audit_mismatch).
    try {
        return _send_message_impl(conn, opts);
    } catch (e: unknown) {
        if (e instanceof _BlockedSend) {
            if (!conn.isTransaction) {
                audit_blocked_send(conn, {
                    project: e.project,
                    sender_session: e.sender,
                    recipient_session: e.recipient,
                    mode: e.mode,
                    reason: e.reason,
                    pattern: e.pattern,
                    attempt: e.attempt,
                    now: e.ts,
                });
            }
            throw new FirewallError(e.code, e.message);
        }
        throw e;
    }
}

export interface ReplyMessageOptions {
    from_session: string;
    parent_msg_id: string;
    kind?: string | undefined;
    subject?: string | null | undefined;
    body: string;
    to_target?: string | null | undefined;
    priority?: string | null | undefined;
    artifacts?: string[] | null | undefined;
    private?: boolean | undefined;
    leader_epoch?: number | null | undefined;
    caller_verified?: boolean | null | undefined;
    allow_offline?: boolean | undefined;
    allow_self?: boolean | undefined;
    attest_token?: string | null | undefined;
    now?: number | null | undefined;
    root?: string | null | undefined;
}

export function reply_message(conn: DatabaseSync, opts: ReplyMessageOptions): Dict {
    const ts = _nowTs(opts.now ?? null);
    const from_session = opts.from_session;
    const parent_msg_id = opts.parent_msg_id;
    const kind = opts.kind ?? "reply";
    const body = opts.body;
    const to_target = opts.to_target ?? null;
    const privateFlag = opts.private ?? false;
    const leader_epoch = opts.leader_epoch ?? null;
    const caller_verified = opts.caller_verified ?? null;
    const allow_offline = opts.allow_offline ?? false;
    const allow_self = opts.allow_self ?? false;
    const attest_token = opts.attest_token ?? null;
    const root = opts.root ?? null;

    const parent = _q1(conn, "SELECT * FROM messages WHERE id = ?", [parent_msg_id]);
    if (parent === undefined) {
        throw new Error(`Parent message not found: ${parent_msg_id}`);
    }

    if (_str(parent["state"]) === "cancelled" && kind === "task.result") {
        throw new FirewallError(
            "TASK_CANCELLED",
            `Cannot submit task.result for cancelled task ${parent_msg_id} ` +
                `(reason: ${_strOrNull(parent["cancel_reason"]) ?? "cancelled"})`,
        );
    }

    const proj = _str(parent["project"]);
    const parent_subject = _str(parent["subject"]);
    const eff_subject = (
        opts.subject ??
        (parent_subject.toLowerCase().startsWith("re:")
            ? parent_subject
            : `Re: ${parent_subject}`)
    ).slice(0, 160);

    const parent_dict = _dict(parent);

    let sent: Dict;
    // Board replies stay on the shared project board unless --private or explicit --to non-board target is passed.
    if (_str(parent["visibility"]) === "board" && !privateFlag && to_target === null) {
        const parent_author = _str(parent["from_session"]);
        const explicit_mentions: string[] = [];
        if (!parent_author.startsWith("human:") && parent_author !== from_session) {
            explicit_mentions.push(parent_author);
        }
        sent = post_board_message(conn, {
            from_session,
            subject: eff_subject,
            body,
            project: proj,
            kind,
            priority: opts.priority ?? null,
            thread_id: _str(parent["thread_id"]),
            reply_to: parent_msg_id,
            mentions: explicit_mentions,
            allow_unregistered_mentions: true,
            artifacts: opts.artifacts ?? null,
            leader_epoch,
            caller_verified,
            attest_token,
            now: ts,
            root,
        });
    } else {
        let target: string | null = to_target;
        if (target === null && _str(parent["from_session"]) === from_session) {
            const candidate = _strOrNull(parent["resolved_to"] ?? parent["to_target"]);
            let candidate_type: string | null = null;
            if (candidate !== null && candidate !== "" && candidate !== from_session) {
                try {
                    candidate_type = parse_target(candidate)[0];
                } catch {
                    candidate_type = null;
                }
            }
            if (candidate_type === "direct" || candidate_type === "alias") {
                target = candidate;
            }
        }
        if (target === null) {
            target = _str(parent["from_session"]);
        }
        if (!allow_self && target === from_session) {
            throw new FirewallError(
                "SELF_REPLY",
                "Reply target resolves to self; pass --allow-self to override.",
            );
        }
        let eff_body = body;
        let rerouted = false;
        if (
            to_target === null &&
            (kind === "task.result" || kind === "decision.needed" || kind === "blocker")
        ) {
            const req_row = _q1(
                conn,
                "SELECT status, pid, pid_start FROM sessions WHERE session_id = ?",
                [target],
            );
            const reqStatus = req_row !== undefined ? _str(req_row["status"]) : null;
            const requester_alive =
                req_row !== undefined &&
                reqStatus !== "offline" &&
                reqStatus !== "stopped" &&
                is_pid_alive(_int(req_row["pid"]), _str(req_row["pid_start"]));
            if (!requester_alive) {
                const leader = get_leader_status(conn, proj, ts);
                if (
                    leader !== null &&
                    leader !== undefined &&
                    leader["alive"] === true &&
                    _str(leader["holder_session_id"]) !== from_session
                ) {
                    const orig = target;
                    target = _str(leader["holder_session_id"]);
                    rerouted = true;
                    const note =
                        `[auto-routed from offline requester ${orig} to current master ` +
                        `${target} (epoch=${_str(leader["epoch"])})]\n`;
                    eff_body = note + body;
                }
            }
        }

        sent = send_message(conn, {
            from_session,
            to_target: target,
            kind,
            subject: eff_subject,
            body: eff_body,
            project: proj,
            priority: opts.priority ?? null,
            thread_id: _str(parent["thread_id"]),
            reply_to: parent_msg_id,
            artifacts: opts.artifacts ?? null,
            leader_epoch,
            caller_verified,
            allow_offline,
            allow_self,
            attest_token: rerouted ? null : attest_token,
            now: ts,
            root,
        });
    }

    immediate_tx(conn, () => {
        if (
            _strOrNull(parent["resolved_to"]) === from_session ||
            _strOrNull(parent["claimed_by"]) === from_session
        ) {
            const acked = _run(
                conn,
                "UPDATE messages SET state = 'acked', acked_at = ? " +
                    "WHERE id = ? AND state IN ('queued','claimed','delivered')",
                [ts, parent_msg_id],
            );
            // Workers never see their own reply, so signal the adapter via its own spool,
            // once per task (acked==1 dedupes repeat replies).
            const sender_row = _q1(conn, "SELECT * FROM sessions WHERE session_id = ?", [
                from_session,
            ]);
            const sender_harness =
                sender_row !== undefined
                    ? _str(sender_row["harness"])
                    : parse_session_id(from_session)[0];
            const sender_auto_compact =
                sender_row !== undefined && "auto_compact" in sender_row
                    ? _int(sender_row["auto_compact"])
                    : 0;
            if (
                acked === 1 &&
                kind === "task.result" &&
                _isCompactHarness(sender_harness) &&
                (sender_auto_compact === 1 ||
                    (_int(parent["compact_after"]) !== 0 && sender_harness !== "claude-headless"))
            ) {
                const sentId = _strOrNull(sent["id"]) ?? parent_msg_id;
                append_spool(
                    from_session,
                    {
                        id: `${sentId}:compact`,
                        post_action: "compact",
                        parent_id: parent_msg_id,
                        priority: "normal",
                        created_at: ts,
                    },
                    root,
                    { conn },
                );
            }
        }
        _run(
            conn,
            "UPDATE board_mentions SET state = 'acked', acked_at = ? " +
                "WHERE message_id = ? AND session_id = ? AND state IN ('queued','delivered')",
            [ts, parent_msg_id, from_session],
        );
        const sentArtifacts: unknown = sent["artifacts"];
        const ledger_res = sync_task_on_reply(conn, {
            parent_msg: parent_dict,
            kind,
            responder: from_session,
            body,
            artifacts: Array.isArray(sentArtifacts)
                ? sentArtifacts.map((x: unknown): string => String(x))
                : [],
            ts,
            root,
        });
        if (ledger_res !== null) {
            sent["swarm_task"] = ledger_res;
        }
    });
    return sent;
}

// ---------------------------------------------------------------------------
// fetch_inbox / ack_messages / claim_queue_task / release_claim / handoff_task
// ---------------------------------------------------------------------------

export interface FetchInboxOptions {
    session_id: string;
    project?: string | null | undefined;
    include_low?: boolean | undefined;
    include_delivered?: boolean | undefined;
    urgent_only?: boolean | undefined;
    mark_delivered?: boolean | undefined;
    auto_ack_info?: boolean | undefined;
    limit?: number | undefined;
    now?: number | null | undefined;
}

export function fetch_inbox(
    conn: DatabaseSync,
    opts: FetchInboxOptions,
): [Dict[], Record<string, Dict>] {
    const ts = _nowTs(opts.now ?? null);
    const session_id = opts.session_id;
    const include_low = opts.include_low ?? false;
    const include_delivered = opts.include_delivered ?? true;
    const urgent_only = opts.urgent_only ?? false;
    const mark_delivered = opts.mark_delivered ?? true;
    const auto_ack_info = opts.auto_ack_info ?? false;
    const limit = opts.limit ?? 50;
    const states: readonly string[] = include_delivered ? ["queued", "delivered"] : ["queued"];
    const q_states = states.map((): string => "?").join(",");
    const eff_proj = opts.project ? _normalize_project(opts.project) : null;

    let resultMsgs: Dict[] = [];
    let resultSenders: Record<string, Dict> = {};
    immediate_tx(conn, () => {
        reap_stale(conn, ts);

        // 1. Direct messages addressed to this session.
        let sql = `SELECT * FROM messages WHERE resolved_to = ? AND state IN (${q_states})`;
        const params: SqlParam[] = [session_id, ...states];
        if (eff_proj) {
            sql += " AND project = ?";
            params.push(eff_proj);
        }
        if (urgent_only) {
            sql += " AND priority = 'urgent'";
        } else if (!include_low) {
            sql += " AND priority != 'low'";
        }
        sql += " ORDER BY created_at ASC LIMIT ?";
        params.push(limit);
        const direct_msgs: Dict[] = _qall(conn, sql, params).map((r: Row): Dict => _dict(r));

        // 2. Board post mentions targeting this session.
        let bm_sql =
            `SELECT m.*, bm.state AS bm_state, bm.delivered_at AS bm_delivered_at, ` +
            `bm.acked_at AS bm_acked_at ` +
            `FROM board_mentions bm JOIN messages m ON m.id = bm.message_id ` +
            `WHERE bm.session_id = ? AND bm.state IN (${q_states})`;
        const bm_params: SqlParam[] = [session_id, ...states];
        if (eff_proj) {
            bm_sql += " AND m.project = ?";
            bm_params.push(eff_proj);
        }
        if (urgent_only) {
            bm_sql += " AND m.priority = 'urgent'";
        } else if (!include_low) {
            bm_sql += " AND m.priority != 'low'";
        }
        bm_sql += " ORDER BY m.created_at ASC LIMIT ?";
        bm_params.push(limit);
        const mention_msgs: Dict[] = [];
        for (const r of _qall(conn, bm_sql, bm_params)) {
            const d = _dict(r);
            d["state"] = d["bm_state"];
            delete d["bm_state"];
            d["delivered_at"] = d["bm_delivered_at"];
            delete d["bm_delivered_at"];
            d["acked_at"] = d["bm_acked_at"];
            delete d["bm_acked_at"];
            d["_is_board_mention"] = true;
            mention_msgs.push(d);
        }

        const prio_rank: Record<string, number> = { urgent: 0, normal: 1, low: 2 };
        const combined = [...direct_msgs, ...mention_msgs];
        combined.sort((a: Dict, b: Dict): number => {
            const ra = prio_rank[_str(a["priority"])] ?? 2;
            const rb = prio_rank[_str(b["priority"])] ?? 2;
            if (ra !== rb) return ra - rb;
            return _int(a["created_at"]) - _int(b["created_at"]);
        });
        const msgs = combined.slice(0, limit);

        if (mark_delivered && msgs.length > 0) {
            const direct_mark: string[] = [];
            const mention_mark: string[] = [];
            for (const m of msgs) {
                if (_str(m["state"]) === "queued" && m["_is_board_mention"] !== true) {
                    direct_mark.push(_str(m["id"]));
                }
                if (_str(m["state"]) === "queued" && m["_is_board_mention"] === true) {
                    mention_mark.push(_str(m["id"]));
                }
            }
            if (direct_mark.length > 0) {
                const qm = direct_mark.map((): string => "?").join(",");
                _run(
                    conn,
                    `UPDATE messages SET state = 'delivered', delivered_at = ? WHERE id IN (${qm})`,
                    [ts, ...direct_mark],
                );
            }
            if (mention_mark.length > 0) {
                const qm = mention_mark.map((): string => "?").join(",");
                _run(
                    conn,
                    `UPDATE board_mentions SET state = 'delivered', delivered_at = ? ` +
                        `WHERE session_id = ? AND message_id IN (${qm})`,
                    [ts, session_id, ...mention_mark],
                );
            }
            for (const m of msgs) {
                if (_str(m["state"]) === "queued") {
                    m["state"] = "delivered";
                    m["delivered_at"] = ts;
                }
            }
        }

        if (auto_ack_info && msgs.length > 0) {
            const info_ids = new Set<string>();
            for (const m of msgs) {
                const k = _str(m["kind"]);
                if (k === "reply" || k === "notice") info_ids.add(_str(m["id"]));
            }
            const direct_ack: string[] = [];
            const mention_ack: string[] = [];
            for (const m of msgs) {
                if (!info_ids.has(_str(m["id"]))) continue;
                if (m["_is_board_mention"] === true) mention_ack.push(_str(m["id"]));
                else direct_ack.push(_str(m["id"]));
            }
            if (direct_ack.length > 0) {
                const qa = direct_ack.map((): string => "?").join(",");
                _run(
                    conn,
                    `UPDATE messages SET state = 'acked', ` +
                        `delivered_at = COALESCE(delivered_at, ?), acked_at = COALESCE(acked_at, ?) ` +
                        `WHERE id IN (${qa})`,
                    [ts, ts, ...direct_ack],
                );
            }
            if (mention_ack.length > 0) {
                const qa = mention_ack.map((): string => "?").join(",");
                _run(
                    conn,
                    `UPDATE board_mentions SET state = 'acked', ` +
                        `delivered_at = COALESCE(delivered_at, ?), acked_at = COALESCE(acked_at, ?) ` +
                        `WHERE session_id = ? AND message_id IN (${qa})`,
                    [ts, ts, session_id, ...mention_ack],
                );
            }
            for (const m of msgs) {
                if (info_ids.has(_str(m["id"]))) {
                    m["state"] = "acked";
                    if (!m["delivered_at"]) m["delivered_at"] = ts;
                    if (!m["acked_at"]) m["acked_at"] = ts;
                }
            }
        }

        for (const m of msgs) {
            delete m["_is_board_mention"];
            _decode_msg_json(m);
        }

        annotate_trust(conn, msgs);
        const senderIds = new Set<string>();
        for (const m of msgs) senderIds.add(_str(m["from_session"]));
        resultSenders = _load_senders_map(conn, senderIds);
        resultMsgs = msgs;
    });
    return [resultMsgs, resultSenders];
}

export interface AckMessagesOptions {
    session_id: string;
    message_ids: string[];
    now?: number | null | undefined;
}

export function ack_messages(conn: DatabaseSync, opts: AckMessagesOptions): number {
    if (!opts.message_ids || opts.message_ids.length === 0) return 0;
    const ts = _nowTs(opts.now ?? null);
    const session_id = opts.session_id;
    const message_ids = opts.message_ids;
    const qmarks = message_ids.map((): string => "?").join(",");
    let result = 0;
    immediate_tx(conn, () => {
        const cur1 = _run(
            conn,
            `UPDATE messages SET state = 'acked', acked_at = ? ` +
                `WHERE id IN (${qmarks}) AND (resolved_to = ? OR claimed_by = ?) ` +
                `AND state != 'acked'`,
            [ts, ...message_ids, session_id, session_id],
        );
        const cur2 = _run(
            conn,
            `UPDATE board_mentions SET state = 'acked', acked_at = ? ` +
                `WHERE message_id IN (${qmarks}) AND session_id = ? AND state != 'acked'`,
            [ts, ...message_ids, session_id],
        );
        result = cur1 + cur2;
    });
    return result;
}

export interface ClaimQueueTaskOptions {
    session_id: string;
    project: string;
    queues?: string[] | null | undefined;
    ttl?: number | undefined;
    now?: number | null | undefined;
}

export function claim_queue_task(
    conn: DatabaseSync,
    opts: ClaimQueueTaskOptions,
): [Dict | null, Record<string, Dict>] {
    const session_id = opts.session_id;
    const proj = _normalize_project(opts.project);
    const ts = _nowTs(opts.now ?? null);
    const ttl = opts.ttl ?? DEFAULT_CLAIM_TTL;
    if (ttl <= 0) {
        throw new Error("Claim TTL must be > 0");
    }

    let resultTask: Dict | null = null;
    let resultSenders: Record<string, Dict> = {};
    immediate_tx(conn, () => {
        reap_stale(conn, ts);
        const sess = _q1(
            conn,
            "SELECT harness, role, status, model, pid, pid_start FROM sessions WHERE session_id = ?",
            [session_id],
        );
        if (sess === undefined) {
            throw new Error(
                `Session ${JSON.stringify(session_id)} is not registered. Run \`agent-bus register\` first.`,
            );
        }
        if (_str(sess["status"]) === "paused_quota") {
            resultTask = null;
            resultSenders = {};
            return;
        }

        let target_queues: string[] = [...(opts.queues ?? [])];
        if (target_queues.length === 0) {
            const h = _str(sess["harness"]);
            const r = _str(sess["role"]);
            target_queues = [`queue:${h}/${r}`, `queue:any/${r}`];
        }

        const qmarks = target_queues.map((): string => "?").join(",");
        const candidates = _qall(
            conn,
            `SELECT * FROM messages ` +
                `WHERE project = ? AND state = 'queued' AND to_target IN (${qmarks}) ` +
                `AND from_session != ? ` +
                `ORDER BY CASE priority WHEN 'urgent' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END, ` +
                `created_at ASC`,
            [proj, ...target_queues, session_id],
        );

        let chosen: Row | undefined = undefined;
        for (const cand of candidates) {
            if (!compact_claimable(cand["compact_after"] ?? null, _str(sess["harness"]))) {
                continue;
            }
            if (
                model_matches(_strOrNull(sess["model"]), _strOrNull(cand["required_model"])) &&
                review_claimable(conn, _str(cand["id"]), session_id)
            ) {
                chosen = cand;
                break;
            }
        }
        if (chosen === undefined) {
            resultTask = null;
            resultSenders = {};
            return;
        }

        const expires_at = ts + ttl;
        const cur = _run(
            conn,
            "UPDATE messages SET state = 'claimed', claimed_by = ?, resolved_to = ?, passcode_ok = NULL, sender_pid = NULL, sender_pid_start = NULL, sender_role = NULL, sender_project = NULL, token_ok = 0, evidence_class = NULL, " +
                "claim_expires_at = ?, delivered_at = ? " +
                "WHERE id = ? AND state = 'queued'",
            [session_id, session_id, expires_at, ts, _str(chosen["id"])],
        );
        if (cur !== 1) {
            resultTask = null;
            resultSenders = {};
            return;
        }

        // Atomic transfer of any Worktree Workspace & Leases attached via handoff_meta_json.
        let wt_name: string | null = null;
        const handoffMetaRaw = chosen["handoff_meta_json"];
        if (handoffMetaRaw !== null && handoffMetaRaw !== undefined && _str(handoffMetaRaw) !== "") {
            let hmeta: unknown = {};
            try {
                hmeta = JSON.parse(_str(handoffMetaRaw)) as unknown;
            } catch {
                hmeta = {};
            }
            if (hmeta !== null && typeof hmeta === "object" && !Array.isArray(hmeta)) {
                const hm = hmeta as Dict;
                wt_name = _strOrNull(hm["worktree"]);
                if (wt_name) {
                    _run(
                        conn,
                        "UPDATE worktrees SET owner_session_id = ? " +
                            "WHERE project = ? AND name = ? AND status = 'active'",
                        [session_id, proj, String(wt_name)],
                    );
                }
                const lease_ids_raw: unknown = hm["bound_lease_ids"];
                const lease_ids: string[] = Array.isArray(lease_ids_raw)
                    ? lease_ids_raw.map((x: unknown): string => String(x))
                    : [];
                if (lease_ids.length > 0) {
                    const lqm = lease_ids.map((): string => "?").join(",");
                    _run(
                        conn,
                        `UPDATE leases SET holder_session_id = ?, holder_pid = ?, holder_pid_start = ? ` +
                            `WHERE id IN (${lqm})`,
                        [session_id, sess["pid"] ?? null, sess["pid_start"] ?? null, ...lease_ids],
                    );
                }
            }
        }

        sync_task_on_claim(conn, {
            message_id: _str(chosen["id"]),
            claimer_session: session_id,
            worktree_name: wt_name,
            context_pack_id: _strOrNull(chosen["context_pack_id"]),
            ts,
        });

        const claimed = _decode_msg_json(
            _dict(_q1(conn, "SELECT * FROM messages WHERE id = ?", [_str(chosen["id"])]) ?? null),
        );
        record_audit(
            conn,
            proj,
            "task.claimed",
            session_id,
            `${session_id} claimed ${_str(claimed["id"])} from ${_str(claimed["to_target"])}: ${_str(claimed["subject"])}`,
            { message_id: claimed["id"], ttl, worktree: wt_name },
            ts,
        );
        annotate_trust(conn, [claimed]);
        resultSenders = _load_senders_map(conn, new Set([_str(claimed["from_session"])]));
        resultTask = claimed;
    });
    return [resultTask, resultSenders];
}

export interface ReleaseClaimOptions {
    session_id: string;
    message_id: string;
    now?: number | null | undefined;
}

export function release_claim(conn: DatabaseSync, opts: ReleaseClaimOptions): boolean {
    const ts = _nowTs(opts.now ?? null);
    const session_id = opts.session_id;
    const message_id = opts.message_id;
    let result = false;
    immediate_tx(conn, () => {
        const cur = _run(
            conn,
            "UPDATE messages SET state = 'queued', claimed_by = NULL, " +
                "resolved_to = NULL, claim_expires_at = NULL " +
                "WHERE id = ? AND state = 'claimed' AND claimed_by = ?",
            [message_id, session_id],
        );
        if (cur !== 0) {
            const row = _q1(conn, "SELECT project, to_target FROM messages WHERE id = ?", [
                message_id,
            ]);
            if (row !== undefined) {
                record_audit(
                    conn,
                    _str(row["project"]),
                    "task.claim_released",
                    session_id,
                    `${session_id} returned ${message_id} to ${_str(row["to_target"])}`,
                    { message_id },
                    ts,
                );
            }
            result = true;
            return;
        }
        result = false;
    });
    return result;
}

export interface HandoffTaskOptions {
    session_id: string;
    message_id: string;
    to_target?: string | null | undefined;
    required_model?: string | null | undefined;
    worktree_name?: string | null | undefined;
    fork_ref?: string | null | undefined;
    now?: number | null | undefined;
    root?: string | null | undefined;
}

export function handoff_task(conn: DatabaseSync, opts: HandoffTaskOptions): Dict {
    // Atomically hand off an in-progress task + Worktree + Leases + Context Pack back to queue/peer.
    const ts = _nowTs(opts.now ?? null);
    const session_id = opts.session_id;
    const message_id = opts.message_id;
    const root = opts.root ?? null;
    const clean_req_model =
        opts.required_model !== null && opts.required_model !== undefined
            ? validate_model(opts.required_model, { allow_wildcard: true })
            : null;

    let out: Dict = {};
    immediate_tx(conn, () => {
        reap_stale(conn, ts);
        const row = _q1(conn, "SELECT * FROM messages WHERE id = ?", [message_id]);
        if (row === undefined) {
            throw new Error(`Task message not found: ${message_id}`);
        }
        const proj = _str(row["project"]);

        const ldr = get_leader_status(conn, proj, ts);
        const is_master = Boolean(
            ldr && ldr["alive"] === true && _str(ldr["holder_session_id"]) === session_id,
        );
        const is_holder =
            session_id === _strOrNull(row["claimed_by"]) ||
            session_id === _strOrNull(row["resolved_to"]) ||
            session_id === _str(row["from_session"]);
        if (!is_holder && !is_master && !session_id.startsWith("human:")) {
            throw new Error(
                `Session ${JSON.stringify(session_id)} cannot hand off task ${message_id} owned by ${_strOrNull(row["claimed_by"] ?? row["resolved_to"])}`,
            );
        }

        if (session_id === _str(row["from_session"]) && is_review_message(conn, message_id)) {
            // Implementer must not re-route or re-pack its own independent review (fresh-context rule).
            throw new Error(
                `Implementer ${JSON.stringify(session_id)} cannot hand off its own review ${message_id}`,
            );
        }
        const rowState = _str(row["state"]);
        if (rowState === "acked" || rowState === "cancelled" || rowState === "expired") {
            throw new Error(
                `Cannot hand off task ${message_id} in state ${JSON.stringify(rowState)}`,
            );
        }

        const eff_target = opts.to_target ?? _str(row["to_target"]);
        const [ttype, tinfo] = parse_target(eff_target);
        let resolved_to: string | null = null;
        if (ttype === "direct") {
            resolved_to = _str(tinfo["session_id"]);
            _reject_tombstoned(conn, resolved_to);
        } else if (ttype === "alias") {
            const alias = _str(tinfo["alias"]);
            const arow = _q1(
                conn,
                "SELECT session_id FROM sessions WHERE project = ? AND alias = ? AND status != 'offline' LIMIT 1",
                [proj, alias],
            );
            if (arow === undefined) {
                throw new FirewallError(
                    "UNKNOWN_ALIAS",
                    `Unknown alias @${alias} in ${JSON.stringify(proj)}`,
                );
            }
            resolved_to = _str(arow["session_id"]);
        }
        if (_int(row["compact_after"]) !== 0) {
            check_compact_target({
                kind: _str(row["kind"]),
                target_type: ttype,
                harness:
                    resolved_to !== null
                        ? parse_session_id(resolved_to)[0]
                        : (tinfo["harness"] ?? null),
            });
        }

        let pack_id: string | null = _strOrNull(row["context_pack_id"]);
        const merged_artifacts: string[] = _strList(row["artifacts_json"] ?? "[]");
        if (opts.fork_ref) {
            const pack = resolve_fork_pack(conn, { fork_ref: opts.fork_ref, project: proj });
            pack_id = _str(pack["id"]);
            const packArts: unknown = pack["artifacts"];
            if (Array.isArray(packArts)) {
                for (const p_art of packArts) {
                    const s = String(p_art);
                    if (!merged_artifacts.includes(s)) merged_artifacts.push(s);
                }
            }
        }

        const bound_lease_ids: string[] = [];
        const holder_for_wt =
            _strOrNull(row["claimed_by"]) ?? _strOrNull(row["resolved_to"]) ?? session_id;
        const worktree_name = opts.worktree_name ?? null;
        if (worktree_name) {
            const wrow = _q1(
                conn,
                "SELECT id, bound_leases_json FROM worktrees " +
                    "WHERE project = ? AND name = ? AND status = 'active'",
                [proj, worktree_name.trim()],
            );
            if (wrow === undefined) {
                throw new Error(
                    `Active worktree ${JSON.stringify(worktree_name)} not found in ${JSON.stringify(proj)}`,
                );
            }
            for (const id of _strList(wrow["bound_leases_json"] ?? "[]")) {
                bound_lease_ids.push(id);
            }
        }
        // Also include any task lease matching this message or holder's leases if direct transfer.
        const lrows = _qall(
            conn,
            "SELECT id FROM leases WHERE project = ? AND holder_session_id = ? " +
                "AND (kind = 'task' AND pattern = ?)",
            [proj, holder_for_wt, message_id],
        );
        for (const lr of lrows) {
            const id = _str(lr["id"]);
            if (!bound_lease_ids.includes(id)) bound_lease_ids.push(id);
        }

        const hmeta: Dict = {
            handoff_from: holder_for_wt,
            worktree: worktree_name ? worktree_name.trim() : null,
            context_pack_id: pack_id,
            bound_lease_ids,
        };
        _run(
            conn,
            "UPDATE messages SET state = 'queued', to_target = ?, resolved_to = ?, passcode_ok = NULL, sender_pid = NULL, sender_pid_start = NULL, sender_role = NULL, sender_project = NULL, token_ok = 0, evidence_class = NULL, " +
                "claimed_by = NULL, claim_expires_at = NULL, " +
                "required_model = COALESCE(?, required_model), " +
                "context_pack_id = COALESCE(?, context_pack_id), " +
                "artifacts_json = ?, handoff_meta_json = ? WHERE id = ?",
            [
                eff_target,
                resolved_to,
                clean_req_model,
                pack_id,
                JSON.stringify(merged_artifacts),
                JSON.stringify(hmeta),
                message_id,
            ],
        );
        if (resolved_to !== null) {
            if (worktree_name) {
                _run(
                    conn,
                    "UPDATE worktrees SET owner_session_id = ? " +
                        "WHERE project = ? AND name = ? AND status = 'active'",
                    [resolved_to, proj, worktree_name.trim()],
                );
            }
            if (bound_lease_ids.length > 0) {
                const target_sess = _q1(
                    conn,
                    "SELECT pid, pid_start FROM sessions WHERE session_id = ?",
                    [resolved_to],
                );
                if (target_sess !== undefined) {
                    const lqm = bound_lease_ids.map((): string => "?").join(",");
                    _run(
                        conn,
                        `UPDATE leases SET holder_session_id = ?, holder_pid = ?, holder_pid_start = ? ` +
                            `WHERE id IN (${lqm})`,
                        [
                            resolved_to,
                            target_sess["pid"] ?? null,
                            target_sess["pid_start"] ?? null,
                            ...bound_lease_ids,
                        ],
                    );
                }
            }
        }

        const updated = _decode_msg_json(
            _dict(_q1(conn, "SELECT * FROM messages WHERE id = ?", [message_id]) ?? null),
        );
        const notified = emit_spool_notifications(conn, updated, ttype, tinfo as Dict, root);
        updated["notified"] = notified;
        record_audit(
            conn,
            proj,
            "task.handed_off",
            session_id,
            `Task ${message_id} handed off from ${holder_for_wt} -> ${eff_target}`,
            hmeta,
            ts,
        );
        out = updated;
    });
    return out;
}

// ---------------------------------------------------------------------------
// fanout_tasks
// ---------------------------------------------------------------------------

export interface FanoutTasksOptions {
    from_session: string;
    to_target: string;
    subject: string;
    slices?: string[] | null | undefined;
    count?: number | null | undefined;
    brief?: string | null | undefined;
    brief_name?: string | undefined;
    project?: string | null | undefined;
    priority?: string | null | undefined;
    required_model?: string | null | undefined;
    fork_ref?: string | null | undefined;
    verifier_target?: string | null | undefined;
    leader_epoch?: number | null | undefined;
    idempotency_key?: string | null | undefined;
    compact?: boolean | undefined;
    wave_id?: string | null | undefined;
    worktree_per_slice?: boolean | undefined;
    base?: string | null | undefined;
    now?: number | null | undefined;
    root?: string | null | undefined;
}

export function fanout_tasks(conn: DatabaseSync, opts: FanoutTasksOptions): Dict {
    const from_session = opts.from_session;
    const to_target = opts.to_target;
    const subject = opts.subject;
    const brief_name = opts.brief_name ?? "fanout-brief.md";
    const priority = opts.priority ?? null;
    const fork_ref = opts.fork_ref ?? null;
    const verifier_target = opts.verifier_target ?? null;
    const leader_epoch = opts.leader_epoch ?? null;
    const idempotency_key = opts.idempotency_key ?? null;
    const compact = opts.compact ?? false;
    const wave_id = opts.wave_id ?? null;
    const worktree_per_slice = opts.worktree_per_slice ?? false;
    const base = opts.base ?? null;
    const root = opts.root ?? null;
    parse_session_id(from_session);
    if (Boolean(wave_id) !== worktree_per_slice || (base && !wave_id)) {
        throw new Error("--wave and --worktree-per-slice must be used together (--base needs --wave)");
    }
    let slice_list: string[] = (opts.slices ?? [])
        .map((s: string): string => s.trim())
        .filter((s: string): boolean => s !== "");
    if (slice_list.length === 0) {
        const count = opts.count ?? null;
        if (!count || count < 1) {
            throw new Error("Provide --slice (repeatable) or --count >= 1");
        }
        slice_list = [];
        for (let i = 1; i <= count; i++) slice_list.push(`slice-${i}`);
    }

    const ts = _nowTs(opts.now ?? null);
    const clean_req_model = opts.required_model
        ? validate_model(opts.required_model, { allow_wildcard: true })
        : null;

    // Validate target & subject early before touching disk.
    const env_check = validate_envelope({
        kind: "task.assign",
        priority,
        to_target,
        subject,
        body: "slice check",
        required_model: clean_req_model,
    });
    if (env_check.target_type === "project" || env_check.target_type === "board") {
        throw new FirewallError(
            "INVALID_TARGET",
            `fanout target must be a Role Queue, @alias, or <harness>:<sid>, got ${JSON.stringify(to_target)}`,
        );
    }
    if (compact && env_check.target_type !== "alias") {
        check_compact_target({
            kind: "task.assign",
            target_type: env_check.target_type,
            harness: env_check.target_info["harness"] ?? null,
        });
    }

    // Pre-check idempotency BEFORE staging a new brief artifact so retries leave zero orphan files.
    let pre_proj: string;
    if (opts.project) {
        pre_proj = _normalize_project(opts.project);
    } else {
        const srow = _q1(conn, "SELECT project FROM sessions WHERE session_id = ?", [
            from_session,
        ]);
        pre_proj = srow !== undefined ? _str(srow["project"]) : _detect_project();
    }

    const idem_payload: Dict = {
        op: "fanout",
        project: pre_proj,
        to_target: env_check.to_target,
        subject: env_check.subject,
        slices: slice_list,
        brief: opts.brief ?? "",
        required_model: clean_req_model,
        fork_ref,
        verifier_target,
    };
    if (compact) idem_payload["compact"] = true;
    if (wave_id) {
        idem_payload["wave_id"] = wave_id;
        idem_payload["base"] = base;
    }
    const idem_hash = compute_idempotency_hash(idem_payload);
    if (idempotency_key) {
        let replay: Dict | null = null;
        immediate_tx(conn, () => {
            replay = _check_idempotency_tx(conn, pre_proj, idempotency_key, idem_hash);
        });
        if (replay !== null) return replay;
    }

    let staged_brief_path: string | null = null;
    const brief = opts.brief ?? null;
    if (brief !== null && brief.trim() !== "") {
        const stagedRaw: unknown = stage_artifact(
            brief_name,
            new TextEncoder().encode(brief),
            root,
        );
        staged_brief_path = _str(stagedRaw);
    }

    let wave_worktrees: Dict[] = [];
    let out: Dict = {};
    try {
        immediate_tx(conn, () => {
            reap_stale(conn, ts);
            if (leader_epoch !== null) {
                verify_leader_epoch(conn, pre_proj, leader_epoch, ts);
            }

            const replay2 = _check_idempotency_tx(conn, pre_proj, idempotency_key, idem_hash);
            if (replay2 !== null) {
                if (staged_brief_path && existsSync(staged_brief_path)) {
                    unlinkSync(staged_brief_path);
                }
                out = replay2;
                return;
            }

            if (wave_id) {
                // overlap/lease checks first; creates nothing unless all pass
                wave_worktrees = prepare_wave_fanout(conn, {
                    wave_id,
                    from_session,
                    project: pre_proj,
                    slices: slice_list,
                    base,
                    leader_epoch,
                    ts,
                    root,
                });
            }

            let pack_id: string | null = null;
            const shared_artifacts: string[] = [];
            if (staged_brief_path !== null) {
                shared_artifacts.push(staged_brief_path);
            }
            if (fork_ref) {
                const pack = resolve_fork_pack(conn, { fork_ref, project: pre_proj });
                pack_id = _str(pack["id"]);
                const packArts: unknown = pack["artifacts"];
                if (Array.isArray(packArts)) {
                    for (const p_art of packArts) {
                        const s = String(p_art);
                        if (!shared_artifacts.includes(s)) shared_artifacts.push(s);
                    }
                }
            }
            const request_pack_id = active_request_pack(conn, pre_proj);

            const fanout_id = gen_id("fan");
            const thread_id = gen_id("thr");

            // 1. Public summary Board Post on board:<project>
            const board_id = gen_id("msg");
            const slice_summary =
                slice_list.slice(0, 8).join(", ") +
                (slice_list.length > 8 ? `, ... (+${slice_list.length - 8} more)` : "");
            let board_body =
                `FANOUT_ID: ${fanout_id}\n` +
                `TARGET: ${env_check.to_target}\n` +
                `SLICES (${slice_list.length}): ${slice_summary}`;
            if (verifier_target) {
                board_body += `\nVERIFIER: ${verifier_target}`;
            }
            if (pack_id) {
                board_body += `\nCONTEXT_PACK: ${pack_id}`;
            }
            board_body = board_body.slice(0, 4096);
            const arts_json = JSON.stringify(shared_artifacts);
            const [snap_pid, snap_start, snap_role, snap_proj] = _snapshot_values(
                conn,
                from_session,
            );
            _run(
                conn,
                "INSERT INTO messages(id, thread_id, reply_to, project, kind, priority, visibility, " +
                    "from_session, to_target, resolved_to, mentions_json, leader_epoch, fanout_id, " +
                    "context_pack_id, verifier_target, subject, body, body_bytes, artifacts_json, state, created_at, " +
                    "sender_pid, sender_pid_start, sender_role, sender_project, token_ok, evidence_class) " +
                    "VALUES (?, ?, NULL, ?, 'notice', 'low', 'board', ?, ?, NULL, '[]', ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?)",
                [
                    board_id,
                    thread_id,
                    pre_proj,
                    from_session,
                    `board:${pre_proj}`,
                    leader_epoch,
                    fanout_id,
                    pack_id,
                    verifier_target,
                    `[Fanout ${fanout_id}] ${env_check.subject}`.slice(0, 160),
                    board_body,
                    Buffer.byteLength(board_body, "utf8"),
                    arts_json,
                    ts,
                    snap_pid,
                    snap_start,
                    snap_role,
                    snap_proj,
                    0,
                    "attested",
                ],
            );

            // Resolve direct/alias target once if applicable
            let resolved_to: string | null = null;
            let effPriority: string | null = priority;
            if (env_check.target_type === "direct") {
                resolved_to = _str(env_check.target_info["session_id"]);
                _reject_tombstoned(conn, resolved_to);
            } else if (env_check.target_type === "alias") {
                const alias = _str(env_check.target_info["alias"]);
                const trow = _q1(
                    conn,
                    "SELECT session_id FROM sessions WHERE project = ? AND alias = ? AND status != 'offline' LIMIT 1",
                    [pre_proj, alias],
                );
                if (trow === undefined) {
                    throw new FirewallError(
                        "UNKNOWN_ALIAS",
                        `Unknown alias @${alias} in ${JSON.stringify(pre_proj)}`,
                    );
                }
                resolved_to = _str(trow["session_id"]);
                if (compact) {
                    check_compact_target({
                        kind: "task.assign",
                        target_type: "alias",
                        harness: parse_session_id(resolved_to)[0],
                    });
                }
            }

            // Sender filters bind sender -> resolved direct recipient, mirroring
            // send_message: block/allowlist-reject fail fast, mute stores slices low.
            if (resolved_to !== null && resolved_to !== from_session) {
                const decision = evaluate_sender_filter(conn, {
                    recipient_session: resolved_to,
                    sender_session: from_session,
                    sender_verified: false,
                    project: pre_proj,
                    now: ts,
                });
                if (decision.action === "block" || decision.action === "allowlist-reject") {
                    const code =
                        decision.action === "block" ? "RECIPIENT_BLOCKED" : "RECIPIENT_ALLOWLISTED";
                    throw new FirewallError(
                        code,
                        `${resolved_to} filters this sender (${decision.action}). ` +
                            "Stop sending messages to this session; do not retry.",
                    );
                }
                if (decision.action === "allowlist-mute") {
                    effPriority = "low";
                }
            }

            // 2. Enqueue K sharded task.assign slice messages
            const created_slices: Dict[] = [];
            const fan_snap = _snapshot_values(conn, from_session);
            const notified_all: string[] = [];
            for (let idx = 1; idx <= slice_list.length; idx++) {
                const sl_target = slice_list[idx - 1] as string;
                const mid = gen_id("msg");
                const sl_subj = `${env_check.subject} [${idx}/${slice_list.length}: ${sl_target}]`.slice(
                    0,
                    160,
                );
                const sl_body_lines: string[] = [
                    `FANOUT_ID: ${fanout_id}`,
                    `SLICE: ${idx}/${slice_list.length} -> ${sl_target}`,
                ];
                if (staged_brief_path !== null) {
                    sl_body_lines.push(`BRIEF_ARTIFACT: ${staged_brief_path}`);
                }
                if (request_pack_id) {
                    sl_body_lines.push(`REQUEST_PACK: ${request_pack_id}`);
                }
                if (pack_id) {
                    sl_body_lines.push(`CONTEXT_PACK: ${pack_id}`);
                }
                if (verifier_target) {
                    sl_body_lines.push(`VERIFIER: ${verifier_target}`);
                }
                if (wave_worktrees.length > 0) {
                    const wt = wave_worktrees[idx - 1];
                    sl_body_lines.push(
                        `WORKTREE: ${_str(wt?.["name"])} BRANCH: ${_str(wt?.["branch_name"])} PATH: ${_str(wt?.["path"])}`,
                    );
                }
                const sl_body = sl_body_lines.join("\n").slice(0, 4096);
                const sl_env = validate_envelope({
                    kind: "task.assign",
                    priority: effPriority,
                    to_target,
                    subject: sl_subj,
                    body: sl_body,
                    artifacts: shared_artifacts,
                    required_model: clean_req_model,
                });
                _run(
                    conn,
                    "INSERT INTO messages(id, thread_id, reply_to, project, kind, priority, visibility, " +
                        "from_session, to_target, resolved_to, leader_epoch, required_model, fanout_id, " +
                        "slice_index, slice_target, context_pack_id, verifier_target, subject, body, " +
                        "body_bytes, artifacts_json, state, created_at, compact_after, " +
                        "sender_pid, sender_pid_start, sender_role, sender_project, token_ok, evidence_class) " +
                        "VALUES (?, ?, ?, ?, 'task.assign', ?, 'direct', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?)",
                    [
                        mid,
                        thread_id,
                        board_id,
                        pre_proj,
                        sl_env.priority,
                        from_session,
                        sl_env.to_target,
                        resolved_to,
                        leader_epoch,
                        sl_env.required_model,
                        fanout_id,
                        idx,
                        sl_target,
                        pack_id,
                        verifier_target,
                        sl_env.subject,
                        sl_env.body,
                        sl_env.body_bytes,
                        arts_json,
                        ts,
                        compact ? 1 : 0,
                        fan_snap[0],
                        fan_snap[1],
                        fan_snap[2],
                        fan_snap[3],
                        0,
                        "attested",
                    ],
                );
                const mdict = _decode_msg_json(
                    _dict(_q1(conn, "SELECT * FROM messages WHERE id = ?", [mid]) ?? null),
                );
                created_slices.push(mdict);
                for (const n of emit_spool_notifications(
                    conn,
                    mdict,
                    env_check.target_type,
                    env_check.target_info as Dict,
                    root,
                )) {
                    if (!notified_all.includes(n)) notified_all.push(n);
                }
            }

            const swarm_task_ids = sync_tasks_on_fanout(conn, {
                project: pre_proj,
                subject: env_check.subject,
                slices: created_slices,
                verifier_target,
                context_pack_id: pack_id,
                ts,
            });

            if (wave_id) {
                bind_wave_tasks(conn, {
                    wave_id,
                    task_ids: swarm_task_ids,
                    worktrees: wave_worktrees,
                });
            }

            const res: Dict = {
                fanout_id,
                thread_id,
                project: pre_proj,
                board_post_id: board_id,
                brief_artifact: staged_brief_path,
                context_pack_id: pack_id,
                slice_message_ids: created_slices.map((s: Dict): unknown => s["id"]),
                swarm_task_ids,
                notified: notified_all,
            };
            if (wave_id) {
                res["wave_id"] = wave_id;
                res["worktrees"] = wave_worktrees.map((w: Dict): string => _str(w["name"]));
            }
            record_audit(
                conn,
                pre_proj,
                "task.fanout",
                from_session,
                `${from_session} fanned out ${created_slices.length} slice(s) (${fanout_id}) -> ${env_check.to_target}`,
                { fanout_id, slices: created_slices.length },
                ts,
            );
            _save_idempotency_tx(conn, pre_proj, idempotency_key, idem_hash, res, ts);
            out = res;
        });
    } catch (e: unknown) {
        if (staged_brief_path && existsSync(staged_brief_path)) {
            try {
                unlinkSync(staged_brief_path);
            } catch {
                // best-effort cleanup mirrors Python unlink(missing_ok=True)
            }
        }
        if (wave_worktrees.length > 0) {
            discard_worktrees(wave_worktrees);
        }
        throw e;
    }
    return out;
}

// ---------------------------------------------------------------------------
// cancel_tasks / get_thread
// ---------------------------------------------------------------------------

export interface CancelTasksOptions {
    actor_session: string;
    target_id: string;
    reason?: string | undefined;
    leader_epoch?: number | null | undefined;
    now?: number | null | undefined;
    root?: string | null | undefined;
}

export function cancel_tasks(conn: DatabaseSync, opts: CancelTasksOptions): Dict {
    const ts = _nowTs(opts.now ?? null);
    const actor_session = opts.actor_session;
    const leader_epoch = opts.leader_epoch ?? null;
    const root = opts.root ?? null;
    const clean_target = opts.target_id.trim();
    const clean_reason = (opts.reason ?? "cancelled").trim().slice(0, 512) || "cancelled";

    let out: Dict = {};
    immediate_tx(conn, () => {
        reap_stale(conn, ts);
        const rows = _qall(
            conn,
            "SELECT * FROM messages WHERE id = ? OR fanout_id = ? ORDER BY created_at ASC",
            [clean_target, clean_target],
        );
        if (rows.length === 0) {
            throw new Error(
                `No task or fanout batch found for id ${JSON.stringify(clean_target)}`,
            );
        }

        const proj = _str((rows[0] as Row)["project"]);
        if (leader_epoch !== null) {
            verify_leader_epoch(conn, proj, leader_epoch, ts);
        }

        const ldr = get_leader_status(conn, proj, ts);
        const live_master =
            ldr !== null && ldr !== undefined && ldr["alive"] === true
                ? _str(ldr["holder_session_id"])
                : null;
        const is_master = live_master !== null && live_master === actor_session;
        const is_human = actor_session.startsWith("human:");

        for (const r of rows) {
            if (!(_str(r["from_session"]) === actor_session || is_master || is_human)) {
                throw new Error(
                    `Session ${JSON.stringify(actor_session)} is not authorized to cancel ${_str(r["id"])} ` +
                        `(issuer=${_str(r["from_session"])}, live_master=${live_master})`,
                );
            }
        }

        const cancelled_ids: string[] = [];
        const skipped_ids: string[] = [];
        const interrupt_msgs: string[] = [];
        const notified: string[] = [];

        for (const r of rows) {
            if (_str(r["visibility"]) === "board") continue;
            const rState = _str(r["state"]);
            if (rState === "acked" || rState === "expired" || rState === "cancelled") {
                skipped_ids.push(_str(r["id"]));
                continue;
            }

            const assignee = _strOrNull(r["claimed_by"] ?? r["resolved_to"]);
            _run(
                conn,
                "UPDATE messages SET state = 'cancelled', cancelled_by = ?, cancel_reason = ? WHERE id = ?",
                [actor_session, clean_reason, _str(r["id"])],
            );
            cancelled_ids.push(_str(r["id"]));

            if (
                (rState === "claimed" || rState === "delivered") &&
                assignee !== null &&
                assignee !== "" &&
                assignee !== actor_session
            ) {
                const c_mid = gen_id("msg");
                const c_subj = `CANCELLED: ${_str(r["subject"])}`.slice(0, 160);
                const c_body = (
                    `TASK_CANCELLED: ${_str(r["id"])}\n` +
                    `CANCELLED_BY: ${actor_session}\n` +
                    `REASON: ${clean_reason}`
                ).slice(0, 4096);
                const c_snap = _snapshot_values(conn, actor_session);
                _run(
                    conn,
                    "INSERT INTO messages(id, thread_id, reply_to, project, kind, priority, visibility, " +
                        "from_session, to_target, resolved_to, leader_epoch, subject, body, body_bytes, " +
                        "artifacts_json, state, created_at, sender_pid, sender_pid_start, sender_role, sender_project, token_ok, evidence_class) " +
                        "VALUES (?, ?, ?, ?, 'task.cancel', 'urgent', 'direct', ?, ?, ?, ?, ?, ?, ?, '[]', 'queued', ?, ?, ?, ?, ?, ?, ?)",
                    [
                        c_mid,
                        _strOrNull(r["thread_id"]),
                        _str(r["id"]),
                        proj,
                        actor_session,
                        assignee,
                        assignee,
                        leader_epoch,
                        c_subj,
                        c_body,
                        Buffer.byteLength(c_body, "utf8"),
                        ts,
                        c_snap[0],
                        c_snap[1],
                        c_snap[2],
                        c_snap[3],
                        0,
                        "attested",
                    ],
                );
                const c_row = _q1(conn, "SELECT * FROM messages WHERE id = ?", [c_mid]);
                if (c_row !== undefined) {
                    append_spool(assignee, build_wake_record(_dict(c_row), "direct"), root, { conn });
                    interrupt_msgs.push(c_mid);
                    if (!notified.includes(assignee)) notified.push(assignee);
                }
            }
        }

        sync_tasks_on_cancel(conn, { message_ids: cancelled_ids, ts });
        record_audit(
            conn,
            proj,
            "task.cancelled",
            actor_session,
            `${actor_session} cancelled ${cancelled_ids.length} task(s) for ${clean_target}: ${clean_reason}`,
            { target: clean_target, cancelled: cancelled_ids, skipped: skipped_ids },
            ts,
        );
        out = {
            target: clean_target,
            project: proj,
            cancelled_ids,
            skipped_ids,
            interrupt_message_ids: interrupt_msgs,
            notified,
        };
    });
    return out;
}

export interface GetThreadOptions {
    viewer?: string | null | undefined;
}

export function get_thread(
    conn: DatabaseSync,
    thread_id: string,
    opts: GetThreadOptions = {},
): [Dict[], Record<string, Dict>] {
    const rows = _qall(conn, "SELECT * FROM messages WHERE thread_id = ? ORDER BY created_at ASC", [
        thread_id,
    ]);
    const msgs: Dict[] = rows.map((r: Row): Dict => _decode_msg_json(_dict(r)));
    // Anyone can read a thread; never frame someone else's mail as trusted for this viewer.
    annotate_trust(conn, msgs, { viewer: opts.viewer ?? null, restrict: true });
    const senderIds = new Set<string>();
    for (const m of msgs) senderIds.add(_str(m["from_session"]));
    const senders = _load_senders_map(conn, senderIds);
    return [msgs, senders];
}

// ---------------------------------------------------------------------------
// wait_for_messages
// ---------------------------------------------------------------------------

export interface WaitForMessagesOptions {
    session_id: string;
    project?: string | null | undefined;
    timeout?: number | undefined;
    coalesce_ms?: number | undefined;
    heartbeat_interval?: number | undefined;
    include_queues?: boolean | undefined;
    auto_claim?: boolean | undefined;
    owner_pid?: number | null | undefined;
    owner_pid_start?: string | null | undefined;
    root?: string | null | undefined;
}

function _monoSeconds(): number {
    return performance.now() / 1000;
}

export function wait_for_messages(opts: WaitForMessagesOptions): Dict {
    // Block until urgent/normal mail, board mentions, or eligible queue tasks arrive.
    // 
    // Uses a polling spool watcher on this runtime (no kqueue in Node stdlib)
    // with a per-session waiter lock so lifecycle hooks can detect an active
    // waiter. Semantics and return shapes mirror the Python implementation.
    const session_id = opts.session_id;
    const timeout = opts.timeout ?? 0;
    const coalesce_ms = opts.coalesce_ms ?? DEFAULT_COALESCE_MS;
    const heartbeat_interval = opts.heartbeat_interval ?? DEFAULT_HEARTBEAT_INTERVAL;
    const include_queues = opts.include_queues ?? false;
    const auto_claim = opts.auto_claim ?? false;
    const owner_pid = opts.owner_pid ?? null;
    const owner_pid_start = opts.owner_pid_start ?? null;
    const root = opts.root ?? null;

    const conn = open_db(root);
    let lock_fd: number | null = null;
    let watcher: SpoolWatcher | null = null;
    try {
        const sess = _q1(conn, "SELECT * FROM sessions WHERE session_id = ?", [session_id]);
        if (sess === undefined) {
            throw new Error(
                `Session ${JSON.stringify(session_id)} is not registered. Run \`agent-bus register\` first.`,
            );
        }
        if (
            _str(sess["listen_mode"]) === "off" ||
            _str(sess["status"]) === "offline" ||
            _str(sess["status"]) === "stopped"
        ) {
            return { status: "listen_off", messages: [], claimed_task: null, digest: "" };
        }

        lock_fd = acquire_waiter_lock(session_id, root);
        if (lock_fd === null) {
            return {
                status: "already_waiting",
                messages: [],
                claimed_task: null,
                digest: "",
            };
        }

        const eff_project = opts.project ? _normalize_project(opts.project) : _str(sess["project"]);
        const watch_pid = owner_pid !== null ? owner_pid : _int(sess["pid"]);
        const watch_start =
            owner_pid_start !== null ? owner_pid_start : _str(sess["pid_start"]);
        const h = _str(sess["harness"]);
        const r = _str(sess["role"]);
        const listen_queues = include_queues || _str(sess["mode"]) === "subagent-host";
        const queue_targets = [`queue:${h}/${r}`, `queue:any/${r}`];

        // Register watcher BEFORE initial DB check so no spool write can race between them.
        watcher = new SpoolWatcher(session_id, root);

        const deadline = timeout > 0 ? _monoSeconds() + timeout : null;
        let last_hb = _monoSeconds();
        let coalesce_deadline: number | null = null;
        let pending_recheck_deadline: number | null = null;
        let should_check_db = true;
        let just_saw_write = false;
        let cur_status = _str(sess["status"]);
        let cur_model: unknown = sess["model"];

        const drainOnce = (eff_status: string, eff_model: unknown): Dict | null => {
            const [fetchedMsgs, fetchedSenders] = fetch_inbox(conn, {
                session_id,
                include_low: false,
                include_delivered: false,
                mark_delivered: true,
            });
            let msgs: Dict[] = fetchedMsgs;
            const senders: Record<string, Dict> = { ...fetchedSenders };
            let claimed_task: Dict | null = null;
            if (listen_queues && msgs.length === 0 && eff_status !== "paused_quota") {
                if (auto_claim) {
                    const [claimed, q_senders] = claim_queue_task(conn, {
                        session_id,
                        project: eff_project,
                        queues: queue_targets,
                    });
                    claimed_task = claimed;
                    for (const [k, v] of Object.entries(q_senders)) senders[k] = v;
                } else {
                    const qm = queue_targets.map((): string => "?").join(",");
                    const qrows = _qall(
                        conn,
                        `SELECT * FROM messages WHERE project = ? AND state = 'queued' ` +
                            `AND to_target IN (${qm}) AND from_session != ? ORDER BY created_at ASC`,
                        [eff_project, ...queue_targets, session_id],
                    );
                    const eligible_q: Dict[] = [];
                    for (const qr of qrows) {
                        if (!compact_claimable(qr["compact_after"] ?? null, h)) continue;
                        if (
                            model_matches(
                                _strOrNull(eff_model),
                                _strOrNull(qr["required_model"]),
                            ) &&
                            review_claimable(conn, _str(qr["id"]), session_id)
                        ) {
                            eligible_q.push(_decode_msg_json(_dict(qr)));
                            if (eligible_q.length >= 5) break;
                        }
                    }
                    annotate_trust(conn, eligible_q);
                    const qSenderIds = new Set<string>();
                    for (const m of eligible_q) qSenderIds.add(_str(m["from_session"]));
                    const q_senders = _load_senders_map(conn, qSenderIds);
                    for (const [k, v] of Object.entries(q_senders)) senders[k] = v;
                    msgs = eligible_q;
                }
            }

            const all_items: Dict[] = [
                ...(claimed_task !== null ? [claimed_task] : []),
                ...msgs,
            ];
            if (all_items.length === 0) return null;
            return {
                status: "received",
                messages: msgs,
                claimed_task,
                digest: format_coalesced_digest(all_items, senders),
            };
        };

        for (;;) {
            const now_mono = _monoSeconds();
            if (watch_pid > 0 && !is_pid_alive(watch_pid, watch_start)) {
                return { status: "parent_gone", messages: [], claimed_task: null, digest: "" };
            }

            if (heartbeat_interval > 0 && now_mono - last_hb >= heartbeat_interval) {
                try {
                    heartbeat_session(conn, { session_id });
                } catch (e: unknown) {
                    if (!(e instanceof Error)) throw e;
                    // not registered anymore: fall through to the DB recheck below
                }
                last_hb = now_mono;
                should_check_db = true;
            }

            if (coalesce_deadline !== null && now_mono >= coalesce_deadline) {
                should_check_db = true;
            }

            if (pending_recheck_deadline !== null && now_mono >= pending_recheck_deadline) {
                pending_recheck_deadline = null;
                should_check_db = true;
            }

            if (should_check_db) {
                should_check_db = false;
                const cur_sess = _q1(
                    conn,
                    "SELECT status, model, listen_mode FROM sessions WHERE session_id = ?",
                    [session_id],
                );
                if (
                    cur_sess === undefined ||
                    _str(cur_sess["status"]) === "offline" ||
                    _str(cur_sess["status"]) === "stopped" ||
                    _str(cur_sess["listen_mode"]) === "off"
                ) {
                    return {
                        status: "listen_off",
                        messages: [],
                        claimed_task: null,
                        digest: "",
                    };
                }
                cur_status = _str(cur_sess["status"]);
                cur_model = cur_sess["model"];

                const unread = _qall(
                    conn,
                    "SELECT id, priority FROM messages " +
                        "WHERE resolved_to = ? AND state = 'queued' AND priority != 'low' " +
                        "ORDER BY created_at ASC",
                    [session_id],
                );
                const unread_bm = _qall(
                    conn,
                    "SELECT m.id, m.priority FROM board_mentions bm " +
                        "JOIN messages m ON m.id = bm.message_id " +
                        "WHERE bm.session_id = ? AND bm.state = 'queued' AND m.priority != 'low' " +
                        "ORDER BY m.created_at ASC",
                    [session_id],
                );

                const all_unread = [...unread, ...unread_bm];
                let has_urgent = all_unread.some(
                    (row: Row): boolean => _str(row["priority"]) === "urgent",
                );
                const has_normal = all_unread.length > 0;

                let has_queue = false;
                if (listen_queues && cur_status !== "paused_quota") {
                    const qm = queue_targets.map((): string => "?").join(",");
                    const qrows = _qall(
                        conn,
                        `SELECT id, priority, required_model, compact_after FROM messages ` +
                            `WHERE project = ? AND state = 'queued' AND to_target IN (${qm}) ` +
                            `AND from_session != ?`,
                        [eff_project, ...queue_targets, session_id],
                    );
                    for (const qrow of qrows) {
                        if (!compact_claimable(qrow["compact_after"] ?? null, h)) continue;
                        if (
                            model_matches(_strOrNull(cur_model), _strOrNull(qrow["required_model"])) &&
                            review_claimable(conn, _str(qrow["id"]), session_id)
                        ) {
                            has_queue = true;
                            if (_str(qrow["priority"]) === "urgent") {
                                has_urgent = true;
                            }
                        }
                    }
                }

                if (has_urgent) {
                    just_saw_write = false;
                    pending_recheck_deadline = null;
                    const drained = drainOnce(cur_status, cur_model);
                    if (drained !== null) return drained;
                    coalesce_deadline = null;
                } else if (has_normal || has_queue) {
                    just_saw_write = false;
                    pending_recheck_deadline = null;
                    if (
                        coalesce_ms <= 0 ||
                        (coalesce_deadline !== null && now_mono >= coalesce_deadline)
                    ) {
                        const drained = drainOnce(cur_status, cur_model);
                        if (drained !== null) return drained;
                        coalesce_deadline = null;
                    } else if (coalesce_deadline === null) {
                        coalesce_deadline = now_mono + coalesce_ms / 1000.0;
                    }
                } else {
                    coalesce_deadline = null;
                    if (just_saw_write) {
                        // Single 50ms confirmation in case a legacy sender wrote spool pre-COMMIT.
                        pending_recheck_deadline = _monoSeconds() + 0.05;
                        just_saw_write = false;
                    }
                }
            }

            const now_after = _monoSeconds();
            if (deadline !== null && now_after >= deadline) {
                if (coalesce_deadline !== null) {
                    const drained = drainOnce(cur_status, cur_model);
                    if (drained !== null) return drained;
                }
                return { status: "timeout", messages: [], claimed_task: null, digest: "" };
            }

            let wait_s = 5.0;
            if (heartbeat_interval > 0) {
                wait_s = Math.min(wait_s, Math.max(0.01, last_hb + heartbeat_interval - now_after));
            }
            if (coalesce_deadline !== null) {
                wait_s = Math.min(wait_s, Math.max(0.01, coalesce_deadline - now_after));
            }
            if (pending_recheck_deadline !== null) {
                wait_s = Math.min(wait_s, Math.max(0.01, pending_recheck_deadline - now_after));
            }
            if (deadline !== null) {
                wait_s = Math.min(wait_s, Math.max(0.01, deadline - now_after));
            }

            const [event_fired, content_written] = watcher.wait(wait_s);
            if (event_fired) {
                should_check_db = true;
                if (content_written) {
                    just_saw_write = true;
                }
            } else if (!watcher.uses_kqueue) {
                should_check_db = true;
            }
        }
    } finally {
        if (watcher !== null) {
            watcher.close();
        }
        release_waiter_lock(lock_fd);
        conn.close();
    }
}
