/** Peer trust: PID/process-start attestation, recipient grants, delivery trust state.
 *
 * TS port of src/agent_bus/trust.py, slice 6/8. Public names mirror Python 1:1;
 * Python kwargs become one options object; `with immediate_tx(conn):` becomes
 * `immediate_tx(conn, () => { ... })` (db.ts callback form) with results captured
 * in locals. Thin layer against a confused or prompt-injected local agent using
 * the CLI. Same-UID code that writes bus.db directly is out of scope.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";

import { immediate_tx, record_audit } from "./db.ts";
import { _py_repr, _py_str, FirewallError } from "./firewall.ts";
import { _parent_and_comm, pid_parent, session_snapshot } from "./identity.ts";
import { alive_for_trust } from "./liveness.ts";
import { normalize_project } from "./paths.ts";

export const HUMAN_ONLY_ENV_KEYS: readonly string[] = [
    "PI_SESSION_ID",
    "CLAUDE_CODE_SESSION_ID",
    "ANTIGRAVITY_CONVERSATION_ID",
    "OPENCODE_SESSION_ID",
    "AGENT_BUS_SESSION_ID",
];
export const MAX_ANCESTOR_DEPTH = 32;
export const ATTEST_PREFIX = "agent-bus-attest-v1";
export const ATTEST_TTL_SECONDS = 10;
export const ATTEST_MAX_OUTSTANDING = 16;
export const PID_PARENT: typeof pid_parent = pid_parent;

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

function _sha256_hex(s: string): string {
    return createHash("sha256").update(s, "utf8").digest("hex");
}

// ---------------------------------------------------------------------------
// Caller attestation
// ---------------------------------------------------------------------------

function _ancestors(pid: number): Set<number> {
    const out: Set<number> = new Set([pid]);
    let cur = pid;
    for (let i = 0; i < MAX_ANCESTOR_DEPTH; i += 1) {
        const info = _parent_and_comm(cur);
        if (info === null || info[0] <= 1 || out.has(info[0])) {
            break;
        }
        cur = info[0];
        out.add(cur);
    }
    return out;
}

/** True iff `pid` is this process (or `caller_pid`) or one of its ancestors. */
export function owns_caller(pid: number, caller_pid: number | null = null): boolean {
    return _ancestors(caller_pid === null ? process.pid : caller_pid).has(pid);
}

/** True iff the session's registered owner process is alive and is this process or an ancestor.
 *
 * Ignores AGENT_BUS_OWNER_PID entirely, so a spoofed env var cannot attest.
 * Known limit: sessions sharing one owner process (agy siblings, child subagents) pass for each other.
 */
export function verify_caller(
    conn: DatabaseSync,
    session_id: string,
    caller_pid: number | null = null,
): boolean {
    const row = _q1(
        conn,
        "SELECT pid, pid_start, tombstoned_at FROM sessions WHERE session_id = ?",
        [session_id],
    );
    if (row === undefined || (row["tombstoned_at"] ?? null) !== null) {
        return false;
    }
    const pid = _toInt(row["pid"]);
    if (!alive_for_trust(pid, _py_str(row["pid_start"]))) {
        return false;
    }
    return owns_caller(pid, caller_pid);
}

export function _require_caller(caller_verified: boolean | null, session_id: string): void {
    if (caller_verified !== true) {
        throw new FirewallError(
            "CALLER_UNVERIFIED",
            `This process is not running inside session ${session_id}'s registered owner process`,
        );
    }
}

function _db_now(conn: DatabaseSync): number {
    const row = _q1(conn, "SELECT CAST(strftime('%s','now') AS INTEGER) AS db_now");
    if (row === undefined) {
        return 0;
    }
    return _toInt(row["db_now"]);
}

// ---------------------------------------------------------------------------
// Attestation tokens
// ---------------------------------------------------------------------------

export function attest_op_digest_send(from_session: string, to_target: string, kind: string, body: string): string {
    const payload = [ATTEST_PREFIX, "send", from_session, to_target, kind, body].join("\n");
    return _sha256_hex(payload);
}

export function attest_op_digest_trust(recipient: string, sender: string, decision: string): string {
    const payload = [ATTEST_PREFIX, "trust", recipient, sender, decision].join("\n");
    return _sha256_hex(payload);
}

export interface AttestMintOpts {
    session_id: string;
    op_digest: string;
    minter_pid: number;
    now?: number | null | undefined;
}

/** Mint a single-use attestation token. `minter_pid` must be the registered owner process
 * itself (the adapter spawns this CLI directly, so ppid == owner pid); a shell/tool descendant
 * minting gets a different ppid and is refused. */
export function attest_mint(conn: DatabaseSync, opts: AttestMintOpts): string {
    const ts = _now_ts(opts.now);
    let token = "";
    immediate_tx(conn, () => {
        const row = _q1(
            conn,
            "SELECT pid, pid_start, tombstoned_at FROM sessions WHERE session_id = ?",
            [opts.session_id],
        );
        if (row === undefined || (row["tombstoned_at"] ?? null) !== null) {
            throw new FirewallError("ATTEST_REFUSED", `Unknown or tombstoned session ${_py_repr(opts.session_id)}`);
        }
        if (
            _toInt(row["pid"]) !== _toInt(opts.minter_pid) ||
            !alive_for_trust(_toInt(opts.minter_pid), _py_str(row["pid_start"]))
        ) {
            throw new FirewallError(
                "ATTEST_REFUSED",
                "Attestation mint requires the session owner's own process (adapter-spawned CLI); " +
                    "a shell or subagent descendant cannot mint for another session",
            );
        }
        const now_db = _db_now(conn);
        conn.prepare("DELETE FROM attest_nonces WHERE session_id = ? AND expires_at < ?").run(
            opts.session_id,
            now_db - 60,
        );
        const count_row = _q1(
            conn,
            "SELECT COUNT(*) AS c FROM attest_nonces WHERE session_id = ? AND consumed_at IS NULL AND expires_at > ?",
            [opts.session_id, now_db],
        );
        const outstanding = count_row === undefined ? 0 : _toInt(count_row["c"]);
        if (outstanding >= ATTEST_MAX_OUTSTANDING) {
            throw new FirewallError(
                "ATTEST_BUSY",
                `Too many outstanding attestation tokens for ${opts.session_id}; retry after a send completes`,
            );
        }
        token = randomBytes(32).toString("base64url");
        conn.prepare(
            "INSERT INTO attest_nonces(token_hash, session_id, op_digest, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
        ).run(_sha256_hex(token), opts.session_id, opts.op_digest, ts, ts + ATTEST_TTL_SECONDS);
    });
    return token;
}

export interface AttestConsumeOpts {
    session_id: string;
    op_digest: string;
    token?: string | null | undefined;
    ts: number;
}

/** Inside a writer tx: atomically consume a minted token bound to session + exact op. */
export function attest_consume_tx(conn: DatabaseSync, opts: AttestConsumeOpts): boolean {
    const token = opts.token ?? null;
    if (!token) {
        return false;
    }
    const token_hash = _sha256_hex(token);
    const row = _q1(
        conn,
        "SELECT session_id, op_digest, expires_at, consumed_at FROM attest_nonces WHERE token_hash = ?",
        [token_hash],
    );
    if (row === undefined || (row["consumed_at"] ?? null) !== null) {
        return false;
    }
    const stored_digest = Buffer.from(_py_str(row["op_digest"]), "utf8");
    const given_digest = Buffer.from(opts.op_digest, "utf8");
    if (
        _py_str(row["session_id"]) !== opts.session_id ||
        stored_digest.length !== given_digest.length ||
        !timingSafeEqual(stored_digest, given_digest)
    ) {
        return false;
    }
    if (_toInt(row["expires_at"]) <= _db_now(conn)) {
        return false;
    }
    const changed = _run(
        conn,
        "UPDATE attest_nonces SET consumed_at = ? WHERE token_hash = ? AND consumed_at IS NULL",
        [opts.ts, token_hash],
    );
    return changed === 1;
}

// ---------------------------------------------------------------------------
// Peer trust grants
// ---------------------------------------------------------------------------

function _project_of(conn: DatabaseSync, session_id: string): string {
    const row = _q1(conn, "SELECT project FROM sessions WHERE session_id = ?", [session_id]);
    if (row === undefined) {
        return "unknown";
    }
    return _py_str(row["project"]);
}

export interface TrustSetOpts {
    recipient: string;
    sender: string;
    decision: string | null;
    caller_verified: boolean | null;
    now?: number | null | undefined;
    attest_token?: string | null | undefined;
    confirm_message_id?: string | null | undefined;
}

export interface TrustSetResult {
    recipient: string;
    sender: string;
    decision: string | null;
    generation: null;
    revoked: number;
}

/** decision 'trust'|'deny' records a grant; None revokes. Requires a PID-attested caller
 * (the recipient's own process tree); an attestation token, when presented, must validate
 * for this exact grant op. When `confirm_message_id` is given, the evidenced message's
 * sender snapshot tuple must still equal the sender's current registration
 * (stale confirmations are refused). */
export function trust_set(conn: DatabaseSync, opts: TrustSetOpts): TrustSetResult {
    const { recipient, sender, decision } = opts;
    if (decision !== "trust" && decision !== "deny" && decision !== null) {
        throw new Error(`Invalid decision ${_py_repr(decision)}`);
    }
    _require_caller(opts.caller_verified, recipient);
    const ts = _now_ts(opts.now);
    const project = _project_of(conn, recipient);
    const gen: null = null; // passcode generations retired with the passcode system (schema v12)
    let revoked = 0;
    immediate_tx(conn, () => {
        const attest_token = opts.attest_token ?? null;
        if (attest_token) {
            const digest = attest_op_digest_trust(recipient, sender, decision ?? "revoke");
            if (
                !attest_consume_tx(conn, {
                    session_id: recipient,
                    op_digest: digest,
                    token: attest_token,
                    ts,
                })
            ) {
                throw new FirewallError(
                    "ATTEST_INVALID",
                    "Structured attestation token missing, expired, replayed, or bound to a different grant op",
                );
            }
        }
        const snap_raw = session_snapshot(conn, sender);
        const snap: Record<string, unknown> | null =
            snap_raw === null ? null : (snap_raw as unknown as Record<string, unknown>);
        const confirm_message_id = opts.confirm_message_id ?? null;
        if (confirm_message_id) {
            const mrow = _q1(
                conn,
                "SELECT from_session, resolved_to, sender_pid, sender_pid_start FROM messages WHERE id = ?",
                [confirm_message_id],
            );
            let ok =
                mrow !== undefined &&
                _py_str(mrow["from_session"]) === sender &&
                snap !== null &&
                (mrow["sender_pid"] ?? null) !== null &&
                _toInt(mrow["sender_pid"]) === _toInt(snap["pid"]) &&
                _py_str(mrow["sender_pid_start"]) === _py_str(snap["pid_start"]);
            if (ok && mrow !== undefined && (mrow["resolved_to"] ?? null) !== null) {
                ok = _py_str(mrow["resolved_to"]) === recipient;
            }
            if (ok && mrow !== undefined && (mrow["resolved_to"] ?? null) === null) {
                ok =
                    _q1(conn, "SELECT 1 AS one FROM board_mentions WHERE message_id = ? AND session_id = ?", [
                        confirm_message_id,
                        recipient,
                    ]) !== undefined;
            }
            if (!ok) {
                throw new FirewallError(
                    "STALE_CONFIRMATION",
                    `Message ${confirm_message_id} no longer evidences ${sender}'s current incarnation ` +
                        `for ${recipient}; answer the current first-contact prompt instead`,
                );
            }
        }
        revoked = _run(
            conn,
            "UPDATE peer_trust SET revoked_at = ? " +
                "WHERE recipient_session = ? AND sender_session = ? AND revoked_at IS NULL",
            [ts, recipient, sender],
        );
        if (decision !== null) {
            conn.prepare(
                "INSERT INTO peer_trust(recipient_session, sender_session, decision, passcode_generation, " +
                    "sender_pid, sender_pid_start, confirm_message_id, created_at) " +
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            ).run(
                recipient,
                sender,
                decision,
                gen,
                snap !== null ? _toInt(snap["pid"]) : null,
                snap !== null ? _py_str(snap["pid_start"]) : null,
                confirm_message_id,
                ts,
            );
        }
        record_audit(
            conn,
            project,
            `trust.${decision ?? "revoke"}`,
            recipient,
            `${recipient} ${decision ?? "revoked"} ${sender}`,
            { sender, generation: gen, revoked },
            ts,
        );
    });
    return { recipient, sender, decision, generation: gen, revoked };
}

export function trust_list(
    conn: DatabaseSync,
    opts: { recipient: string },
): Array<Record<string, SQLOutputValue>> {
    const rows = _qall(
        conn,
        "SELECT sender_session, decision, passcode_generation, created_at FROM peer_trust " +
            "WHERE recipient_session = ? AND revoked_at IS NULL ORDER BY created_at",
        [opts.recipient],
    );
    return rows.map((r) => ({ ...r }));
}

// ---------------------------------------------------------------------------
// Project trust (human terminal only)
// ---------------------------------------------------------------------------

export function _require_human_only(actor_session: string): void {
    if (
        !actor_session.startsWith("human:") ||
        HUMAN_ONLY_ENV_KEYS.some((k) => (process.env[k] ?? "").trim() !== "")
    ) {
        throw new FirewallError(
            "HUMAN_ONLY",
            "Project trust may only be granted or revoked directly by the human user in a terminal.",
        );
    }
}

export interface TrustProjectSetOpts {
    actor_session: string;
    project: string;
    revoke?: boolean | undefined;
    now?: number | null | undefined;
}

/** Grant or revoke project-wide trust. Human terminal only; agents cannot self-grant. */
export function trust_project_set(conn: DatabaseSync, opts: TrustProjectSetOpts): Record<string, unknown> {
    _require_human_only(opts.actor_session);
    const slug = normalize_project(opts.project);
    const revoke = opts.revoke ?? false;
    const ts = _now_ts(opts.now);
    immediate_tx(conn, () => {
        if (revoke) {
            conn.prepare("DELETE FROM project_trust WHERE project = ?").run(slug);
        } else {
            conn.prepare(
                "INSERT INTO project_trust(project, granted_by, granted_at) VALUES (?, ?, ?) " +
                    "ON CONFLICT(project) DO UPDATE SET granted_by = excluded.granted_by, granted_at = excluded.granted_at",
            ).run(slug, opts.actor_session, ts);
        }
        record_audit(
            conn,
            slug,
            revoke ? "trust.project.revoked" : "trust.project.granted",
            opts.actor_session,
            `${opts.actor_session} ${revoke ? "revoked" : "granted"} project trust for ${slug}`,
            { project: slug },
            ts,
        );
    });
    return { project: slug, granted_by: opts.actor_session, granted_at: ts, revoked: revoke };
}

export function list_project_trust(
    conn: DatabaseSync,
    opts: { project?: string | null | undefined } = {},
): Array<Record<string, SQLOutputValue>> {
    if (
        _q1(conn, "SELECT 1 AS one FROM sqlite_master WHERE type = 'table' AND name = 'project_trust'") ===
        undefined
    ) {
        return [];
    }
    let rows: Row[];
    if (opts.project) {
        rows = _qall(
            conn,
            "SELECT project, granted_by, granted_at FROM project_trust WHERE project = ? ORDER BY project",
            [normalize_project(opts.project)],
        );
    } else {
        rows = _qall(conn, "SELECT project, granted_by, granted_at FROM project_trust ORDER BY project");
    }
    return rows.map((r) => ({ ...r }));
}

// ---------------------------------------------------------------------------
// Delivery-time trust state
// ---------------------------------------------------------------------------

export interface TrustState {
    state: string;
    sender_verified: unknown;
    passcode_ok: unknown;
    token_ok: unknown;
    grant: number | null;
    generation: null;
    reset: boolean;
    incarnation_changed?: boolean;
}

function _is_none(v: unknown): boolean {
    return v === null || v === undefined;
}

/** Trust of `msg` from the point of view of its recipient (`resolved_to`).
 *
 * Authentication is PID + process-start attestation only (passcodes retired in
 * schema v12): a send-time snapshot tuple (sender_pid, sender_pid_start,
 * sender_role, sender_project) must still match the sender's current
 * registration. Precedence: unattested/tombstoned -> unverified; per-peer deny
 * -> declined; per-peer allow + incarnation-bound grant + matching tuple ->
 * trusted; human project trust + matching tuple (or legacy snapshot-less row)
 * -> project; snapshot-verified -> attested (with `incarnation_changed` when
 * the tuple no longer matches); legacy snapshot-less grant -> attested.
 */
export function trust_state(conn: DatabaseSync, msg: Record<string, unknown>): TrustState {
    const from_raw: unknown = msg["from_session"];
    const sender = from_raw ? _py_str(from_raw) : "";
    const recipient_raw: unknown = msg["resolved_to"];
    const out: TrustState = {
        state: "unverified",
        sender_verified: msg["sender_verified"],
        passcode_ok: msg["passcode_ok"],
        token_ok: msg["token_ok"],
        grant: null,
        generation: null,
        reset: false,
    };
    const sv: unknown = msg["sender_verified"];
    if (!recipient_raw || !(sv === 1 || sv === true)) {
        return out;
    }
    const recipient = _py_str(recipient_raw);
    const srow = _q1(
        conn,
        "SELECT tombstoned_at, role, project, pid, pid_start FROM sessions WHERE session_id = ?",
        [sender],
    );
    if (srow === undefined || (srow["tombstoned_at"] ?? null) !== null) {
        return out;
    }
    const grant = _q1(
        conn,
        "SELECT id, decision, sender_pid, sender_pid_start FROM peer_trust " +
            "WHERE recipient_session = ? AND sender_session = ? AND revoked_at IS NULL",
        [recipient, sender],
    );
    if (grant !== undefined && grant["decision"] === "deny") {
        out.state = "declined";
        out.grant = _toInt(grant["id"]);
        return out;
    }

    const snap_pid: unknown = msg["sender_pid"];
    const snap_start: unknown = msg["sender_pid_start"];
    const has_snap = !_is_none(snap_pid) && !_is_none(snap_start);
    const snap_role_raw: unknown = msg["sender_role"];
    const snap_proj_raw: unknown = msg["sender_project"];
    const tuple_ok =
        has_snap &&
        _toInt(snap_pid) === _toInt(srow["pid"]) &&
        _py_str(snap_start) === _py_str(srow["pid_start"]) &&
        (_is_none(snap_role_raw) || _py_str(snap_role_raw) === _py_str(srow["role"])) &&
        (_is_none(snap_proj_raw) || _py_str(snap_proj_raw) === _py_str(srow["project"]));
    if (has_snap && !tuple_ok) {
        out.incarnation_changed = true;
    }
    let grant_tuple_ok = true;
    if (grant !== undefined && (grant["sender_pid"] ?? null) !== null) {
        grant_tuple_ok =
            has_snap &&
            _toInt(grant["sender_pid"]) === _toInt(snap_pid) &&
            _py_str(grant["sender_pid_start"]) === _py_str(snap_start);
    }

    if (
        grant !== undefined &&
        grant["decision"] === "trust" &&
        grant_tuple_ok &&
        has_snap &&
        tuple_ok
    ) {
        out.state = "trusted";
        out.grant = _toInt(grant["id"]);
        return out;
    }

    const snap_role: unknown = snap_role_raw ? snap_role_raw : srow["role"];
    const msg_project_raw: unknown = msg["project"];
    const msg_project = msg_project_raw ? _py_str(msg_project_raw) : "";
    if (
        _py_str(snap_role) !== "subagent" &&
        _py_str(srow["project"]) === msg_project &&
        (tuple_ok || !has_snap) &&
        _q1(conn, "SELECT 1 AS one FROM sqlite_master WHERE type = 'table' AND name = 'project_trust'") !==
            undefined &&
        _q1(conn, "SELECT 1 AS one FROM project_trust WHERE project = ?", [msg_project]) !== undefined
    ) {
        out.state = "project";
        return out;
    }

    if (has_snap) {
        out.state = "attested";
        return out;
    }
    if (grant !== undefined && grant["decision"] === "trust" && grant_tuple_ok) {
        out.state = "attested";
    }
    return out;
}

export interface AnnotateTrustOpts {
    viewer?: string | null | undefined;
    restrict?: boolean | undefined;
}

/** Attach `trust` to each message. `restrict`: only `viewer`'s own mail may render as trusted/first-contact. */
export function annotate_trust(
    conn: DatabaseSync,
    msgs: Array<Record<string, unknown>>,
    opts: AnnotateTrustOpts = {},
): void {
    const viewer = opts.viewer ?? null;
    const restrict = opts.restrict ?? false;
    for (const m of msgs) {
        if (!m) {
            continue;
        }
        let st = trust_state(conn, m);
        if (restrict && (viewer === null || m["resolved_to"] !== viewer)) {
            st = { ...st, state: "unverified", grant: null, reset: false };
        }
        m["trust"] = st;
    }
}
