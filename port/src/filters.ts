/** Per-session sender filters: blocklists and PID-attested allow-lists (schema v8).
 *
 * TS port of src/agent_bus/filters.py, slice 6/8. Public names mirror Python 1:1;
 * Python kwargs become one options object; `with immediate_tx(conn):` becomes
 * `immediate_tx(conn, () => { ... })` (db.ts callback form).
 *
 * `evaluate_sender_filter` is the single decision seam used by direct sends
 * (synchronous stop feedback), multi-recipient fanout (silent skip), and spool
 * wake emission. Precedence: `human:*` always allowed > explicit `block` >
 * allow-list (patterns match only for PID-attested senders).
 */

import type { DatabaseSync, SQLOutputValue } from "node:sqlite";

import { immediate_tx, record_audit } from "./db.ts";
import { _py_repr, _py_str, FirewallError } from "./firewall.ts";
import { parse_session_id, validate_alias, validate_role } from "./identity.ts";
import { _require_human_only, verify_caller } from "./trust.ts";

export const FILTER_MODES: readonly string[] = ["open", "allowlist", "allowlist-mute"];
export const REPEAT_WINDOW_SECONDS = 300;
export const REPEAT_THRESHOLD = 3;

// ---------------------------------------------------------------------------
// DB choke-point helpers (same seam style as messaging.ts)
// ---------------------------------------------------------------------------

type Row = Record<string, SQLOutputValue>;
type SqlParam = string | number | bigint | null;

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

function _toInt(v: unknown): number {
    if (typeof v === "bigint") {
        return Number(v);
    }
    const n = Number(v);
    return Number.isFinite(n) ? Math.trunc(n) : 0;
}

function _now_ts(now: number | null | undefined): number {
    return now === null || now === undefined ? Math.floor(Date.now() / 1000) : now;
}

// ---------------------------------------------------------------------------
// Decision type
// ---------------------------------------------------------------------------

export interface FilterDecisionOpts {
    reason?: string | null | undefined;
    pattern?: string | null | undefined;
    repeated_count?: number | undefined;
}

/** Mirror of Python's frozen FilterDecision dataclass. */
export class FilterDecision {
    readonly action: string;
    readonly reason: string | null;
    readonly pattern: string | null;
    readonly repeated_count: number;

    constructor(action: string, opts: FilterDecisionOpts = {}) {
        this.action = action;
        this.reason = opts.reason ?? null;
        this.pattern = opts.pattern ?? null;
        this.repeated_count = opts.repeated_count ?? 0;
    }
}

// ---------------------------------------------------------------------------
// Pattern validation + matching
// ---------------------------------------------------------------------------

/** Normalize a block/allow pattern: `<harness>:<sid>`, `@alias`, or `role:<role>`. */
export function validate_filter_pattern(pattern: string | null): string {
    const raw = (pattern ?? "").trim();
    try {
        if (raw.startsWith("@")) {
            const alias = validate_alias(raw);
            if (!alias) {
                throw new Error("empty alias");
            }
            return `@${alias}`;
        }
        if (raw.toLowerCase().startsWith("role:")) {
            return `role:${validate_role(raw.slice(5))}`;
        }
        const [harness, native_id] = parse_session_id(raw);
        return `${harness}:${native_id}`;
    } catch (e: unknown) {
        if (e instanceof Error) {
            throw new FirewallError(
                "INVALID_FILTER_PATTERN",
                `Invalid filter pattern ${_py_repr(pattern)}: expected <harness>:<sid>, @alias, or role:<role> (${e.message})`,
            );
        }
        throw e;
    }
}

function _has_filters_table(conn: DatabaseSync): boolean {
    return (
        _q1(conn, "SELECT 1 AS one FROM sqlite_master WHERE type = 'table' AND name = 'session_filters'") !==
        undefined
    );
}

function _pattern_matches(
    pattern: string,
    opts: { sender_session: string; sender_alias: string | null; sender_role: string | null },
): boolean {
    if (pattern.startsWith("@")) {
        return opts.sender_alias !== null && pattern === `@${opts.sender_alias.toLowerCase()}`;
    }
    if (pattern.startsWith("role:")) {
        return opts.sender_role !== null && pattern === `role:${opts.sender_role.toLowerCase()}`;
    }
    return pattern === opts.sender_session;
}

// ---------------------------------------------------------------------------
// Blocked-attempt audit reads
// ---------------------------------------------------------------------------

interface _BlockedRow {
    ts: number;
    project: unknown;
    sender: unknown;
    target: unknown;
    mode: unknown;
}

function _has_audit_table(conn: DatabaseSync): boolean {
    return (
        _q1(conn, "SELECT 1 AS one FROM sqlite_master WHERE type = 'table' AND name = 'audit_events'") !== undefined
    );
}

function _recent_blocked_rows(
    conn: DatabaseSync,
    opts: { since: number; sender_session?: string | null | undefined },
): _BlockedRow[] {
    if (!_has_audit_table(conn)) {
        return [];
    }
    let sql =
        "SELECT ts, project, actor_session, details_json FROM audit_events " +
        "WHERE event_type = 'message.blocked' AND ts >= ?";
    const params: SqlParam[] = [opts.since];
    const sender_session = opts.sender_session ?? null;
    if (sender_session !== null) {
        sql += " AND actor_session = ?";
        params.push(sender_session);
    }
    const out: _BlockedRow[] = [];
    for (const row of _qall(conn, sql, params)) {
        const details_raw: unknown = row["details_json"];
        let details: Record<string, unknown> = {};
        const details_text = details_raw ? _py_str(details_raw) : "{}";
        try {
            const parsed: unknown = JSON.parse(details_text);
            if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
                details = parsed as Record<string, unknown>;
            }
        } catch {
            details = {};
        }
        out.push({
            ts: _toInt(row["ts"]),
            project: row["project"] ?? null,
            sender: row["actor_session"] ?? null,
            target: details["target"] ?? null,
            mode: details["mode"] ?? null,
        });
    }
    return out;
}

export function blocked_attempt_count(
    conn: DatabaseSync,
    opts: { sender_session: string; recipient_session: string; since: number },
): number {
    let count = 0;
    for (const r of _recent_blocked_rows(conn, { since: opts.since, sender_session: opts.sender_session })) {
        if (r.target === opts.recipient_session) {
            count += 1;
        }
    }
    return count;
}

export interface RecentBlockedSender {
    sender: unknown;
    target: unknown;
    project: unknown;
    count: number;
    first_at: number;
    last_at: number;
}

/** Senders with >= `min_count` blocked attempts since `since`, grouped by (sender, target). */
export function recent_blocked_senders(
    conn: DatabaseSync,
    opts: { since: number; project?: string | null | undefined; min_count?: number | undefined },
): RecentBlockedSender[] {
    const project = opts.project ?? null;
    const min_count = opts.min_count ?? REPEAT_THRESHOLD;
    const groups: Map<string, RecentBlockedSender> = new Map();
    for (const r of _recent_blocked_rows(conn, { since: opts.since })) {
        if (project !== null && r.project !== project) {
            continue;
        }
        const key = JSON.stringify([r.sender, r.target]);
        let g = groups.get(key);
        if (g === undefined) {
            g = {
                sender: r.sender,
                target: r.target,
                project: r.project,
                count: 0,
                first_at: r.ts,
                last_at: r.ts,
            };
            groups.set(key, g);
        }
        g.count += 1;
        g.first_at = Math.min(g.first_at, r.ts);
        g.last_at = Math.max(g.last_at, r.ts);
    }
    const out = [...groups.values()].filter((g) => g.count >= min_count);
    out.sort((a, b) => {
        if (b.count !== a.count) {
            return b.count - a.count;
        }
        const sa = a.sender ? _py_str(a.sender) : "";
        const sb = b.sender ? _py_str(b.sender) : "";
        return sa < sb ? -1 : sa > sb ? 1 : 0;
    });
    return out;
}

// ---------------------------------------------------------------------------
// The decision seam
// ---------------------------------------------------------------------------

export interface EvaluateSenderFilterOpts {
    recipient_session: string;
    sender_session: string;
    sender_verified: unknown;
    project?: string | null | undefined;
    now?: number | null | undefined;
}

export function evaluate_sender_filter(conn: DatabaseSync, opts: EvaluateSenderFilterOpts): FilterDecision {
    if (opts.sender_session.startsWith("human:")) {
        return new FilterDecision("allow");
    }
    if (!_has_filters_table(conn)) {
        return new FilterDecision("allow");
    }
    const rrow = _q1(conn, "SELECT filter_mode FROM sessions WHERE session_id = ?", [opts.recipient_session]);
    if (rrow === undefined) {
        return new FilterDecision("allow");
    }
    const srow = _q1(conn, "SELECT alias, role FROM sessions WHERE session_id = ?", [opts.sender_session]);
    const sender_alias_raw: SQLOutputValue | undefined = srow === undefined ? undefined : srow["alias"];
    const sender_role_raw: SQLOutputValue | undefined = srow === undefined ? undefined : srow["role"];
    const sender_alias: string | null = srow !== undefined && sender_alias_raw ? _py_str(sender_alias_raw) : null;
    const sender_role: string | null = srow !== undefined && sender_role_raw ? _py_str(sender_role_raw) : null;

    const rules = _qall(
        conn,
        "SELECT rule_type, pattern, reason FROM session_filters WHERE recipient_session = ?",
        [opts.recipient_session],
    );
    for (const rule of rules) {
        if (
            rule["rule_type"] === "block" &&
            _pattern_matches(_py_str(rule["pattern"]), {
                sender_session: opts.sender_session,
                sender_alias,
                sender_role,
            })
        ) {
            const ts = _now_ts(opts.now);
            const reason_raw: SQLOutputValue | undefined = rule["reason"];
            return new FilterDecision("block", {
                reason: reason_raw ? _py_str(reason_raw) : null,
                pattern: _py_str(rule["pattern"]),
                repeated_count: blocked_attempt_count(conn, {
                    sender_session: opts.sender_session,
                    recipient_session: opts.recipient_session,
                    since: ts - REPEAT_WINDOW_SECONDS,
                }),
            });
        }
    }
    const mode_raw: SQLOutputValue | undefined = rrow["filter_mode"];
    const mode = mode_raw ? _py_str(mode_raw) : "open";
    if (mode === "allowlist" || mode === "allowlist-mute") {
        if (opts.sender_verified === true || opts.sender_verified === 1) {
            for (const rule of rules) {
                if (
                    rule["rule_type"] === "allow" &&
                    _pattern_matches(_py_str(rule["pattern"]), {
                        sender_session: opts.sender_session,
                        sender_alias,
                        sender_role,
                    })
                ) {
                    return new FilterDecision("allow");
                }
            }
        }
        return new FilterDecision(mode === "allowlist" ? "allowlist-reject" : "allowlist-mute");
    }
    return new FilterDecision("allow");
}

export interface AuditBlockedSendOpts {
    project: string;
    sender_session: string;
    recipient_session: string;
    mode: string;
    reason?: string | null | undefined;
    pattern?: string | null | undefined;
    attempt?: number | undefined;
    now?: number | null | undefined;
}

/** Persist a `message.blocked` audit event in its OWN transaction.
 *
 * Must be called outside any rolled-back tx (like `audit_mismatch` in trust.py),
 * so the repeat-attempt counter survives the rejected send.
 */
export function audit_blocked_send(conn: DatabaseSync, opts: AuditBlockedSendOpts): void {
    const ts = _now_ts(opts.now);
    const attempt = opts.attempt ?? 1;
    immediate_tx(conn, () => {
        record_audit(
            conn,
            opts.project,
            "message.blocked",
            opts.sender_session,
            `${opts.sender_session} blocked from ${opts.recipient_session} (mode=${opts.mode}, attempt ${attempt})`,
            {
                target: opts.recipient_session,
                mode: opts.mode,
                reason: opts.reason ?? null,
                pattern: opts.pattern ?? null,
                attempt,
            },
            ts,
        );
    });
}

// ---------------------------------------------------------------------------
// Mutation authority + CRUD
// ---------------------------------------------------------------------------

function _require_filter_authority(
    conn: DatabaseSync,
    opts: { actor_session: string; target_recipient: string },
): void {
    if (opts.actor_session.startsWith("human:")) {
        _require_human_only(opts.actor_session);
        return;
    }
    if (opts.actor_session === opts.target_recipient && verify_caller(conn, opts.actor_session)) {
        return;
    }
    throw new FirewallError(
        "CALLER_UNVERIFIED",
        `${opts.actor_session} may not manage sender filters for ${opts.target_recipient}: ` +
            "only the PID-attested owner session itself, or a human terminal with --for, may",
    );
}

function _project_of(conn: DatabaseSync, session_id: string): string {
    if (
        _q1(conn, "SELECT 1 AS one FROM sqlite_master WHERE type = 'table' AND name = 'sessions'") === undefined
    ) {
        return "unknown";
    }
    const row = _q1(conn, "SELECT project FROM sessions WHERE session_id = ?", [session_id]);
    if (row === undefined) {
        return "unknown";
    }
    return _py_str(row["project"]);
}

function _rule_rows(conn: DatabaseSync, recipient_session: string, rule_type: string): Row[] {
    if (!_has_filters_table(conn)) {
        return [];
    }
    return _qall(
        conn,
        "SELECT rule_type, pattern, reason, created_at FROM session_filters " +
            "WHERE recipient_session = ? AND rule_type = ? ORDER BY created_at, pattern",
        [recipient_session, rule_type],
    ).map((r) => ({ ...r }));
}

function _session_columns(conn: DatabaseSync): Set<string> {
    const names: Set<string> = new Set();
    for (const r of _qall(conn, "PRAGMA table_info(sessions)")) {
        const name: SQLOutputValue | undefined = r["name"];
        if (name !== undefined && name !== null) {
            names.add(_py_str(name));
        }
    }
    return names;
}

function _set_filter_mode(conn: DatabaseSync, recipient_session: string, mode: string): void {
    if (_session_columns(conn).has("filter_mode")) {
        conn.prepare("UPDATE sessions SET filter_mode = ? WHERE session_id = ?").run(mode, recipient_session);
    }
}

export interface BlockAddOpts {
    actor_session: string;
    recipient_session: string;
    pattern: string;
    reason?: string | null | undefined;
    now?: number | null | undefined;
}

export function block_add(
    conn: DatabaseSync,
    opts: BlockAddOpts,
): { recipient: string; pattern: string; reason: string | null } {
    _require_filter_authority(conn, { actor_session: opts.actor_session, target_recipient: opts.recipient_session });
    const normalized = validate_filter_pattern(opts.pattern);
    const reason = opts.reason ?? null;
    const ts = _now_ts(opts.now);
    immediate_tx(conn, () => {
        conn.prepare(
            "INSERT INTO session_filters(recipient_session, rule_type, pattern, reason, created_at) " +
                "VALUES (?, 'block', ?, ?, ?) " +
                "ON CONFLICT(recipient_session, rule_type, pattern) " +
                "DO UPDATE SET reason = excluded.reason, created_at = excluded.created_at",
        ).run(opts.recipient_session, normalized, reason, ts);
        record_audit(
            conn,
            _project_of(conn, opts.recipient_session),
            "sender_filter.block.add",
            opts.actor_session,
            `${opts.actor_session} blocked ${normalized} from ${opts.recipient_session}`,
            { recipient: opts.recipient_session, pattern: normalized, reason },
            ts,
        );
    });
    return { recipient: opts.recipient_session, pattern: normalized, reason };
}

export interface BlockRemoveOpts {
    actor_session: string;
    recipient_session: string;
    pattern: string;
    now?: number | null | undefined;
}

export function block_remove(
    conn: DatabaseSync,
    opts: BlockRemoveOpts,
): { recipient: string; pattern: string; removed: boolean } {
    _require_filter_authority(conn, { actor_session: opts.actor_session, target_recipient: opts.recipient_session });
    const normalized = validate_filter_pattern(opts.pattern);
    const ts = _now_ts(opts.now);
    let removed = 0;
    immediate_tx(conn, () => {
        removed = _run(
            conn,
            "DELETE FROM session_filters WHERE recipient_session = ? AND rule_type = 'block' AND pattern = ?",
            [opts.recipient_session, normalized],
        );
        record_audit(
            conn,
            _project_of(conn, opts.recipient_session),
            "sender_filter.block.remove",
            opts.actor_session,
            `${opts.actor_session} unblocked ${normalized} from ${opts.recipient_session}`,
            { recipient: opts.recipient_session, pattern: normalized, removed },
            ts,
        );
    });
    return { recipient: opts.recipient_session, pattern: normalized, removed: removed > 0 };
}

export function block_list(
    conn: DatabaseSync,
    opts: { actor_session: string; recipient_session: string },
): Row[] {
    _require_filter_authority(conn, { actor_session: opts.actor_session, target_recipient: opts.recipient_session });
    return _rule_rows(conn, opts.recipient_session, "block");
}

function _allowlist_mode(value: string): string {
    if (value === "reject" || value === "allowlist") {
        return "allowlist";
    }
    if (value === "mute" || value === "allowlist-mute") {
        return "allowlist-mute";
    }
    throw new FirewallError("INVALID_FILTER_MODE", `Allowlist mode must be 'reject' or 'mute', got ${_py_repr(value)}`);
}

export interface AllowlistSetOpts {
    actor_session: string;
    recipient_session: string;
    patterns: string[];
    mode?: string | undefined;
    now?: number | null | undefined;
}

export function allowlist_set(
    conn: DatabaseSync,
    opts: AllowlistSetOpts,
): { recipient: string; mode: string; patterns: string[] } {
    _require_filter_authority(conn, { actor_session: opts.actor_session, target_recipient: opts.recipient_session });
    const normalized = opts.patterns.map((p) => validate_filter_pattern(p));
    const eff_mode = _allowlist_mode(opts.mode ?? "reject");
    const ts = _now_ts(opts.now);
    immediate_tx(conn, () => {
        _set_filter_mode(conn, opts.recipient_session, eff_mode);
        conn.prepare(
            "DELETE FROM session_filters WHERE recipient_session = ? AND rule_type = 'allow'",
        ).run(opts.recipient_session);
        for (const p of normalized) {
            conn.prepare(
                "INSERT OR IGNORE INTO session_filters(recipient_session, rule_type, pattern, reason, created_at) " +
                    "VALUES (?, 'allow', ?, NULL, ?)",
            ).run(opts.recipient_session, p, ts);
        }
        record_audit(
            conn,
            _project_of(conn, opts.recipient_session),
            "sender_filter.allowlist.set",
            opts.actor_session,
            `${opts.actor_session} set allowlist (${eff_mode}) for ${opts.recipient_session}: ${normalized.join(", ") || "(none)"}`,
            { recipient: opts.recipient_session, patterns: normalized, mode: eff_mode },
            ts,
        );
    });
    return { recipient: opts.recipient_session, mode: eff_mode, patterns: normalized };
}

export interface AllowlistAddOpts {
    actor_session: string;
    recipient_session: string;
    pattern: string;
    mode?: string | null | undefined;
    now?: number | null | undefined;
}

export function allowlist_add(
    conn: DatabaseSync,
    opts: AllowlistAddOpts,
): { recipient: string; pattern: string; mode: string } {
    _require_filter_authority(conn, { actor_session: opts.actor_session, target_recipient: opts.recipient_session });
    const normalized = validate_filter_pattern(opts.pattern);
    const ts = _now_ts(opts.now);
    let eff_mode = "";
    immediate_tx(conn, () => {
        let row: Row | undefined;
        if (_session_columns(conn).has("filter_mode")) {
            row = _q1(conn, "SELECT filter_mode FROM sessions WHERE session_id = ?", [opts.recipient_session]);
        }
        const current = row !== undefined ? _py_str(row["filter_mode"]) : "open";
        const mode_opt = opts.mode ?? null;
        eff_mode = mode_opt ? _allowlist_mode(mode_opt) : current !== "open" ? current : "allowlist";
        _set_filter_mode(conn, opts.recipient_session, eff_mode);
        conn.prepare(
            "INSERT OR IGNORE INTO session_filters(recipient_session, rule_type, pattern, reason, created_at) " +
                "VALUES (?, 'allow', ?, NULL, ?)",
        ).run(opts.recipient_session, normalized, ts);
        record_audit(
            conn,
            _project_of(conn, opts.recipient_session),
            "sender_filter.allowlist.add",
            opts.actor_session,
            `${opts.actor_session} allowlisted ${normalized} for ${opts.recipient_session} (${eff_mode})`,
            { recipient: opts.recipient_session, pattern: normalized, mode: eff_mode },
            ts,
        );
    });
    return { recipient: opts.recipient_session, pattern: normalized, mode: eff_mode };
}

export interface AllowlistRemoveOpts {
    actor_session: string;
    recipient_session: string;
    pattern: string;
    now?: number | null | undefined;
}

export function allowlist_remove(
    conn: DatabaseSync,
    opts: AllowlistRemoveOpts,
): { recipient: string; pattern: string; removed: boolean } {
    _require_filter_authority(conn, { actor_session: opts.actor_session, target_recipient: opts.recipient_session });
    const normalized = validate_filter_pattern(opts.pattern);
    const ts = _now_ts(opts.now);
    let removed = 0;
    immediate_tx(conn, () => {
        removed = _run(
            conn,
            "DELETE FROM session_filters WHERE recipient_session = ? AND rule_type = 'allow' AND pattern = ?",
            [opts.recipient_session, normalized],
        );
        record_audit(
            conn,
            _project_of(conn, opts.recipient_session),
            "sender_filter.allowlist.remove",
            opts.actor_session,
            `${opts.actor_session} removed ${normalized} from allowlist of ${opts.recipient_session}`,
            { recipient: opts.recipient_session, pattern: normalized, removed },
            ts,
        );
    });
    return { recipient: opts.recipient_session, pattern: normalized, removed: removed > 0 };
}

export interface AllowlistOffOpts {
    actor_session: string;
    recipient_session: string;
    now?: number | null | undefined;
}

export function allowlist_off(
    conn: DatabaseSync,
    opts: AllowlistOffOpts,
): { recipient: string; mode: string; removed_rules: number } {
    _require_filter_authority(conn, { actor_session: opts.actor_session, target_recipient: opts.recipient_session });
    const ts = _now_ts(opts.now);
    let removed = 0;
    immediate_tx(conn, () => {
        _set_filter_mode(conn, opts.recipient_session, "open");
        removed = _run(
            conn,
            "DELETE FROM session_filters WHERE recipient_session = ? AND rule_type = 'allow'",
            [opts.recipient_session],
        );
        record_audit(
            conn,
            _project_of(conn, opts.recipient_session),
            "sender_filter.allowlist.off",
            opts.actor_session,
            `${opts.actor_session} disabled allowlist for ${opts.recipient_session}`,
            { recipient: opts.recipient_session, removed_rules: removed },
            ts,
        );
    });
    return { recipient: opts.recipient_session, mode: "open", removed_rules: removed };
}

export function allowlist_list(
    conn: DatabaseSync,
    opts: { actor_session: string; recipient_session: string },
): { recipient: string; mode: string; allow: Row[]; block: Row[] } {
    _require_filter_authority(conn, { actor_session: opts.actor_session, target_recipient: opts.recipient_session });
    let mode = "open";
    if (_session_columns(conn).has("filter_mode")) {
        const row = _q1(conn, "SELECT filter_mode FROM sessions WHERE session_id = ?", [opts.recipient_session]);
        if (row !== undefined) {
            const fm: SQLOutputValue | undefined = row["filter_mode"];
            mode = fm ? _py_str(fm) : "open";
        }
    }
    return {
        recipient: opts.recipient_session,
        mode,
        allow: _rule_rows(conn, opts.recipient_session, "allow"),
        block: _rule_rows(conn, opts.recipient_session, "block"),
    };
}
