/** Bounded housekeeping: execution-time 3-lock leader reap + clean/stale-target prune.
 *
 * TS port of src/agent_bus/housekeeping.py. Public names mirror Python 1:1;
 * Python keyword-only arguments become one options object. This is the
 * canonical module — daemon.ts carries a flagged inline subset
 * (HOOK:housekeeping) with a divergent COMM_ALLOWLIST (adds agy, drops bun
 * for pi); the integrator swaps daemon's subset for this module, so the
 * Python allowlists below win.
 *
 * Trust boundary is honest: daemon_requests lives in same-UID bus.db, so lock 2 is
 * a policy gate + execution-time epoch fence, NOT caller authentication. Signals
 * go to the single registered owner PID only (never killpg); the SIGKILL half of a
 * reap happens on a later tick after re-verifying positive (pid, start, comm).
 */

import { lstatSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";

import { immediate_tx, record_audit } from "./db.ts";
import { DAEMON_ACTOR, probe_worker_health } from "./health.ts";
import { _parent_and_comm, pid_start_time } from "./identity.ts";
import { _leader_status_row } from "./leader.ts";
import { normalize_project } from "./paths.ts";
import type { SessionStores } from "./tombstone.ts";
import { remove_worktree, WorktreeError } from "./worktrees.ts";

/** SQLite connection (Python `sqlite3.Connection` analogue). */
export type DbConn = DatabaseSync;
/** Bindable SQL parameter. */
export type SqlParam = string | number | bigint | null | Uint8Array;
/** One result row (Python `sqlite3.Row` analogue). */
export type Row = Record<string, SQLOutputValue>;
/** Python `dict[str, Any]` return shape. */
export type Dict = Record<string, unknown>;

export const REAPABLE_HARNESSES: readonly string[] = ["pi", "claude", "opencode"];
export const COMM_ALLOWLIST: Record<string, ReadonlySet<string>> = {
    pi: new Set(["pi", "node", "bun"]),
    claude: new Set(["claude", "node"]),
    opencode: new Set(["opencode", "node", "bun"]),
};

// POSIX signal numbers (Python signal.SIGTERM / SIGKILL on the platforms the bus runs on).
const _SIGTERM = 15;
const _SIGKILL = 9;

// ---------------------------------------------------------------------------
// Seam types (Python test seams signal_fn/pid_start_fn/comm_fn/rmtree_fn)
// ---------------------------------------------------------------------------

export type SignalFn = (pid: number, signal: number) => void;
export type PidStartFn = (pid: number) => string | null;
export type CommFn = (pid: number) => string | null;
export type RmtreeFn = (targetPath: string) => void;

const _DEFAULT_SIGNAL: SignalFn = (pid: number, sig: number): void => {
    process.kill(pid, sig);
};

const _DEFAULT_PID_START: PidStartFn = (pid: number): string | null => pid_start_time(pid);

export function _norm_comm(comm: unknown): string | null {
    if (typeof comm !== "string" || comm.trim() === "") return null;
    const last: string | undefined = comm.split("/").pop();
    return (last ?? "").replace(/^-+/, "").toLowerCase() || null;
}

export function _default_comm(pid: number): string | null {
    const info: [number, string] | null = _parent_and_comm(pid);
    if (info === null) return null;
    return _norm_comm(info[1]);
}

// ---------------------------------------------------------------------------
// Local SQL / value helpers (house style, cf. daemon.ts / health.ts)
// ---------------------------------------------------------------------------

function _q1(conn: DbConn, sql: string, params: readonly SqlParam[] = []): Row | undefined {
    return conn.prepare(sql).get(...params) as Row | undefined;
}

function _qall(conn: DbConn, sql: string, params: readonly SqlParam[] = []): Row[] {
    return conn.prepare(sql).all(...params) as Row[];
}

function _run(conn: DbConn, sql: string, params: readonly SqlParam[] = []): number {
    return Number(conn.prepare(sql).run(...params).changes);
}

function _str(v: unknown): string {
    return v === null || v === undefined ? "" : String(v);
}

function _int(v: unknown): number {
    if (typeof v === "bigint") return Number(v);
    const n: number = Number(v ?? 0);
    return Number.isFinite(n) ? Math.trunc(n) : 0;
}

function _nowTs(now: number | null | undefined): number {
    return now === null || now === undefined ? Math.floor(Date.now() / 1000) : now;
}

function _errnoCode(e: unknown): string | undefined {
    return e instanceof Error ? (e as NodeJS.ErrnoException).code : undefined;
}

function _isEsrch(e: unknown): boolean {
    return _errnoCode(e) === "ESRCH";
}

function _isEperm(e: unknown): boolean {
    return _errnoCode(e) === "EPERM";
}

function _payloadOf(req: Dict): Dict {
    const p: unknown = req["payload"];
    return typeof p === "object" && p !== null && !Array.isArray(p) ? (p as Dict) : {};
}

function _resolvePath(p: string): string {
    // Python Path.resolve(): absolute, symlink-resolved where the path exists.
    try {
        return realpathSync(p);
    } catch {
        return path.resolve(p);
    }
}

// ---------------------------------------------------------------------------
// Errors + lock verification
// ---------------------------------------------------------------------------

export class HousekeepingError extends Error {
    code: string;

    constructor(code: string, message: string) {
        super(message);
        this.name = "HousekeepingError";
        this.code = code;
    }
}

export interface VerifyLeaderHousekeepingRequestOptions {
    policy_ok: boolean;
    policy_code: string;
    now: number;
    pinned_project?: string | null | undefined;
}

export function verify_leader_housekeeping_request(
    conn: DbConn,
    req: Dict,
    opts: VerifyLeaderHousekeepingRequestOptions,
): Dict {
    // Locks 1+2 at execution time: daemon opt-in flag, live leader, exact epoch, role.
    if (!opts.policy_ok) {
        throw new HousekeepingError(
            opts.policy_code,
            `daemon not started with the required opt-in flag (${opts.policy_code})`,
        );
    }
    const project: string = normalize_project(_str(req["project"]));
    if (
        opts.pinned_project !== null &&
        opts.pinned_project !== undefined &&
        normalize_project(opts.pinned_project) !== project
    ) {
        throw new HousekeepingError(
            "PROJECT_PIN_MISMATCH",
            `daemon pinned to project ${JSON.stringify(opts.pinned_project)}, request is for ${JSON.stringify(project)}`,
        );
    }
    const leader: Dict | null = _leader_status_row(conn, project, opts.now);
    if (leader === null || leader["alive"] !== true) {
        throw new HousekeepingError("NO_LIVE_LEADER", `no live leader for project ${JSON.stringify(project)}`);
    }
    const requester: string = _str(req["requester_session"]);
    if (_str(leader["holder_session_id"]) !== requester) {
        throw new HousekeepingError(
            "NOT_LEADER",
            `requester ${JSON.stringify(requester)} is not the live leader of ${JSON.stringify(project)} (holder=${JSON.stringify(_str(leader["holder_session_id"]))})`,
        );
    }
    const epoch: unknown = req["leader_epoch"];
    if (epoch === null || epoch === undefined || _int(epoch) !== _int(leader["epoch"])) {
        throw new HousekeepingError(
            "STALE_EPOCH",
            `request epoch ${JSON.stringify(epoch ?? null)} != live leader epoch ${JSON.stringify(_int(leader["epoch"]))} for ${JSON.stringify(project)}`,
        );
    }
    const roleRow: Row | undefined = _q1(conn, "SELECT role FROM sessions WHERE session_id = ?", [requester]);
    if (roleRow !== undefined && _str(roleRow["role"]) === "subagent") {
        throw new HousekeepingError(
            "SUBAGENT_REQUESTER",
            `subagent ${JSON.stringify(requester)} may not issue housekeeping requests`,
        );
    }
    return leader;
}

export interface VerifyReapTargetOptions {
    project: string;
    requester_session: string;
    target_session: string;
    pid_start_fn: PidStartFn;
    comm_fn: CommFn;
}

/** Lock-3 positive-identity result (Python returns a plain dict of this shape). */
export interface ReapTarget {
    session_id: string;
    harness: string;
    pid: number;
    pid_start: string;
    comm: string;
}

export function _verify_reap_target(conn: DbConn, opts: VerifyReapTargetOptions): ReapTarget {
    // Lock 3 (positive identity): same-project reapable peer, unshared PID, start+comm match.
    const row: Row | undefined = _q1(
        conn,
        "SELECT session_id, harness, project, status, pid, pid_start FROM sessions WHERE session_id = ?",
        [opts.target_session],
    );
    if (row === undefined) {
        throw new HousekeepingError(
            "TARGET_NOT_FOUND",
            `target session ${JSON.stringify(opts.target_session)} is not registered`,
        );
    }
    if (_str(row["project"]) !== normalize_project(opts.project)) {
        throw new HousekeepingError(
            "CROSS_PROJECT",
            `target ${JSON.stringify(opts.target_session)} is in project ${JSON.stringify(_str(row["project"]))}, not ${JSON.stringify(opts.project)}`,
        );
    }
    if (opts.target_session === opts.requester_session) {
        throw new HousekeepingError("SELF_TARGET", "requester may not reap itself");
    }
    const harness: string = _str(row["harness"]);
    if (!(harness in COMM_ALLOWLIST)) {
        throw new HousekeepingError(
            "TARGET_HARNESS_FORBIDDEN",
            `harness ${JSON.stringify(harness)} is never reaped by the daemon`,
        );
    }
    const pid: number = _int(row["pid"] ?? 0);
    const storedStart: string = _str(row["pid_start"] ?? "");
    if (pid <= 0) {
        throw new HousekeepingError(
            "TARGET_PID_UNKNOWN",
            `target ${JSON.stringify(opts.target_session)} has no registered pid`,
        );
    }
    if (storedStart === "" || storedStart === "unknown") {
        throw new HousekeepingError(
            "PID_START_UNVERIFIABLE",
            `target ${JSON.stringify(opts.target_session)} has no verifiable pid_start`,
        );
    }
    const shared: Row | undefined = _q1(
        conn,
        "SELECT session_id FROM sessions WHERE pid = ? AND session_id != ? " +
            "AND status NOT IN ('offline', 'stopped') LIMIT 1",
        [pid, opts.target_session],
    );
    if (shared !== undefined) {
        throw new HousekeepingError(
            "TARGET_PID_SHARED",
            `pid ${pid} is shared with live session ${JSON.stringify(_str(shared["session_id"]))}; refusing to signal it`,
        );
    }
    const currentStart: string | null = opts.pid_start_fn(pid);
    if (currentStart === null || currentStart !== storedStart) {
        throw new HousekeepingError(
            "PID_START_MISMATCH",
            `pid ${pid} start ${JSON.stringify(currentStart)} != stored ${JSON.stringify(storedStart)} (dead or reused)`,
        );
    }
    const comm: string | null = _norm_comm(opts.comm_fn(pid));
    if (comm === null) {
        throw new HousekeepingError("COMM_UNVERIFIABLE", `could not positively read comm for pid ${pid}`);
    }
    const allowed: ReadonlySet<string> | undefined = COMM_ALLOWLIST[harness];
    if (allowed === undefined || !allowed.has(comm)) {
        throw new HousekeepingError(
            "COMM_NOT_ALLOWLISTED",
            `comm ${JSON.stringify(comm)} is not allowlisted for harness ${JSON.stringify(harness)}`,
        );
    }
    return {
        session_id: opts.target_session,
        harness,
        pid,
        pid_start: storedStart,
        comm,
    };
}

export function _mark_offline(conn: DbConn, session_id: string, ts: number): void {
    _run(conn, "UPDATE sessions SET status = 'offline', stopped_at = ? WHERE session_id = ?", [ts, session_id]);
}

// ---------------------------------------------------------------------------
// reap_peer: SIGTERM now, SIGKILL decision on a later tick
// ---------------------------------------------------------------------------

export interface StartReapPeerOptions {
    pending_kills: Dict[];
    policy_ok: boolean;
    grace_seconds?: number | undefined;
    now?: number | null | undefined;
    pinned_project?: string | null | undefined;
    signal_fn?: SignalFn | undefined;
    pid_start_fn?: PidStartFn | undefined;
    comm_fn?: CommFn | undefined;
}

export function start_reap_peer(conn: DbConn, req: Dict, opts: StartReapPeerOptions): Dict {
    // Tick 1: verify all locks, SIGTERM the single owner PID, queue the SIGKILL decision.
    const ts: number = _nowTs(opts.now);
    const signalFn: SignalFn = opts.signal_fn ?? _DEFAULT_SIGNAL;
    const pidStartFn: PidStartFn = opts.pid_start_fn ?? _DEFAULT_PID_START;
    const commFn: CommFn = opts.comm_fn ?? _default_comm;
    const payload: Dict = _payloadOf(req);
    const targetSession: string = _str(payload["target_session"] ?? req["target_session"] ?? "");
    if (targetSession === "") {
        throw new HousekeepingError("TARGET_REQUIRED", "reap_peer payload missing target_session");
    }
    verify_leader_housekeeping_request(conn, req, {
        policy_ok: opts.policy_ok,
        policy_code: "LEADER_REAP_DISABLED",
        now: ts,
        pinned_project: opts.pinned_project ?? null,
    });
    const target: ReapTarget = _verify_reap_target(conn, {
        project: _str(req["project"]),
        requester_session: _str(req["requester_session"]),
        target_session: targetSession,
        pid_start_fn: pidStartFn,
        comm_fn: commFn,
    });
    try {
        signalFn(target.pid, _SIGTERM); // single PID only, never killpg
    } catch (e: unknown) {
        if (_isEsrch(e)) {
            immediate_tx(conn, (c: DbConn): void => {
                _mark_offline(c, targetSession, ts);
                record_audit(
                    c,
                    normalize_project(_str(req["project"])),
                    "daemon.peer.reaped",
                    DAEMON_ACTOR,
                    `reaped ${targetSession} (already exited)`,
                    { session_id: targetSession, pid: target.pid },
                    ts,
                );
            });
            return {
                session_id: targetSession,
                pid: target.pid,
                sigterm_sent: false,
                already_exited: true,
            };
        }
        if (_isEperm(e)) {
            throw new HousekeepingError(
                "SIGNAL_FAILED",
                `SIGTERM to pid ${target.pid} denied: ${e instanceof Error ? e.message : String(e)}`,
            );
        }
        throw e;
    }
    const entry: Dict = {
        request_id: _str(req["id"]),
        req: {
            id: _str(req["id"]),
            project: _str(req["project"]),
            requester_session: _str(req["requester_session"]),
            action: "reap_peer",
        },
        session_id: targetSession,
        project: _str(req["project"]),
        harness: target.harness,
        pid: target.pid,
        pid_start: target.pid_start,
        deadline: ts + Math.max(0, _int(opts.grace_seconds ?? 10)),
    };
    opts.pending_kills.push(entry);
    return { session_id: targetSession, pid: target.pid, sigterm_sent: true, pending_kill: true };
}

export interface AdvancePendingKillsOptions {
    now?: number | null | undefined;
    signal_fn?: SignalFn | undefined;
    pid_start_fn?: PidStartFn | undefined;
    comm_fn?: CommFn | undefined;
}

export function advance_pending_kills(
    conn: DbConn,
    pending_kills: Dict[],
    opts: AdvancePendingKillsOptions = {},
): Dict[] {
    // Later tick: for each due entry re-verify positive identity, then SIGKILL or abort.
    const ts: number = _nowTs(opts.now);
    const signalFn: SignalFn = opts.signal_fn ?? _DEFAULT_SIGNAL;
    const pidStartFn: PidStartFn = opts.pid_start_fn ?? _DEFAULT_PID_START;
    const commFn: CommFn = opts.comm_fn ?? _default_comm;
    const outcomes: Dict[] = [];
    const remaining: Dict[] = [];
    for (const entry of pending_kills) {
        if (ts < _int(entry["deadline"])) {
            remaining.push(entry);
            continue;
        }
        const pid: number = _int(entry["pid"]);
        const sid: string = _str(entry["session_id"]);
        const stored: string = _str(entry["pid_start"]);
        const base: Dict = {
            request_id: entry["request_id"] ?? null,
            req: entry["req"],
            session_id: sid,
            status: "rejected",
            error_code: null,
            error_message: null,
            result: { session_id: sid, pid },
        };
        const currentStart: string | null = pidStartFn(pid);
        if (currentStart === null) {
            // Process exited after SIGTERM (or became unreadable): nothing left to kill.
            immediate_tx(conn, (c: DbConn): void => {
                _mark_offline(c, sid, ts);
                record_audit(
                    c,
                    normalize_project(_str(entry["project"])),
                    "daemon.peer.reaped",
                    DAEMON_ACTOR,
                    `reaped ${sid} (exited after SIGTERM)`,
                    { session_id: sid, pid, sigkill: false },
                    ts,
                );
            });
            outcomes.push({
                ...base,
                status: "done",
                result: { session_id: sid, pid, sigkill_sent: false, exited_after_sigterm: true },
            });
            continue;
        }
        if (currentStart !== stored) {
            outcomes.push({
                ...base,
                error_code: "ABORTED_PID_REUSE",
                error_message: `pid ${pid} start changed (${JSON.stringify(stored)} -> ${JSON.stringify(currentStart)}); SIGKILL aborted`,
            });
            continue;
        }
        const comm: string | null = _norm_comm(commFn(pid));
        const allowedHarness: ReadonlySet<string> | undefined = COMM_ALLOWLIST[_str(entry["harness"])];
        if (comm === null || allowedHarness === undefined || !allowedHarness.has(comm)) {
            outcomes.push({
                ...base,
                error_code: "ABORTED_COMM_UNVERIFIED",
                error_message: `pid ${pid} comm ${JSON.stringify(comm)} not positively allowlisted; SIGKILL aborted`,
            });
            continue;
        }
        try {
            signalFn(pid, _SIGKILL);
        } catch (e: unknown) {
            if (_isEsrch(e)) {
                // already exited: fall through to done
            } else if (_isEperm(e)) {
                outcomes.push({
                    ...base,
                    status: "failed",
                    error_code: "SIGNAL_FAILED",
                    error_message: (e instanceof Error ? e.message : String(e)).slice(0, 512),
                });
                continue;
            } else {
                throw e;
            }
        }
        immediate_tx(conn, (c: DbConn): void => {
            _mark_offline(c, sid, ts);
            record_audit(
                c,
                normalize_project(_str(entry["project"])),
                "daemon.peer.reaped",
                DAEMON_ACTOR,
                `reaped ${sid}`,
                { session_id: sid, pid, sigkill: true },
                ts,
            );
        });
        outcomes.push({
            ...base,
            status: "done",
            result: { session_id: sid, pid, sigkill_sent: true },
        });
    }
    pending_kills.splice(0, pending_kills.length, ...remaining);
    return outcomes;
}

// ---------------------------------------------------------------------------
// prune_worktree (clean, merged linked worktrees only)
// ---------------------------------------------------------------------------

export interface PruneWorktreeOptions {
    policy_ok: boolean;
    now?: number | null | undefined;
    pinned_project?: string | null | undefined;
}

export function prune_worktree(conn: DbConn, req: Dict, opts: PruneWorktreeOptions): Dict {
    // Clean, merged linked worktrees only (bus-level force=False); never the primary checkout.
    const ts: number = _nowTs(opts.now);
    const payload: Dict = _payloadOf(req);
    const name: string = _str(payload["name"] ?? req["name"] ?? "");
    const mergedIntoRaw: unknown = payload["merged_into"] ?? req["merged_into"];
    if (name === "") {
        throw new HousekeepingError("WORKTREE_NAME_REQUIRED", "prune_worktree payload missing name");
    }
    if (mergedIntoRaw === null || mergedIntoRaw === undefined || _str(mergedIntoRaw).trim() === "") {
        throw new HousekeepingError("MERGED_INTO_REQUIRED", "prune_worktree requires a --merged-into ref");
    }
    const mergedInto: string = _str(mergedIntoRaw);
    verify_leader_housekeeping_request(conn, req, {
        policy_ok: opts.policy_ok,
        policy_code: "LEADER_CLEANUP_DISABLED",
        now: ts,
        pinned_project: opts.pinned_project ?? null,
    });
    const project: string = normalize_project(_str(req["project"]));
    const row: Row | undefined = _q1(
        conn,
        "SELECT path, repo_root FROM worktrees WHERE project = ? AND name = ? AND status = 'active'",
        [project, name],
    );
    if (row === undefined) {
        throw new HousekeepingError(
            "WORKTREE_NOT_FOUND",
            `no active worktree ${JSON.stringify(name)} in project ${JSON.stringify(project)}`,
        );
    }
    if (_resolvePath(_str(row["path"])) === _resolvePath(_str(row["repo_root"]))) {
        throw new HousekeepingError(
            "PRIMARY_CHECKOUT_REFUSAL",
            `refusing to prune primary checkout ${JSON.stringify(_str(row["path"]))}`,
        );
    }
    let removed: Dict;
    try {
        removed = remove_worktree(conn, {
            name,
            project,
            actor_session: DAEMON_ACTOR,
            force: false,
            merged_into: mergedInto,
            now: ts,
        });
    } catch (e: unknown) {
        if (e instanceof WorktreeError) {
            const code: string = e.code === "DIRTY_WORKTREE" ? "WORKTREE_NOT_CLEAN_OR_MERGED" : e.code;
            throw new HousekeepingError(code, e.message);
        }
        throw e;
    }
    immediate_tx(conn, (c: DbConn): void => {
        record_audit(
            c,
            project,
            "daemon.worktree.pruned",
            DAEMON_ACTOR,
            `pruned worktree ${name} (merged_into=${mergedInto})`,
            { name, merged_into: mergedInto, id: removed["id"] ?? null },
            ts,
        );
    });
    return { removed: true, name, merged_into: mergedInto, id: removed["id"] ?? null };
}

// ---------------------------------------------------------------------------
// stale target/ pruning
// ---------------------------------------------------------------------------

export function _linked_worktrees(conn: DbConn, project: string): Row[] {
    const rows: Row[] = _qall(
        conn,
        "SELECT name, path, repo_root FROM worktrees WHERE project = ? AND status = 'active' ORDER BY created_at, name",
        [normalize_project(project)],
    );
    return rows.filter((r: Row): boolean => _resolvePath(_str(r["path"])) !== _resolvePath(_str(r["repo_root"])));
}

export interface FindStaleTargetsOptions {
    now: number;
    stale_hours?: number | undefined;
}

export interface StaleTarget {
    worktree: string;
    target_path: string;
    newest_mtime: number;
}

export interface FindStaleTargetsResult {
    stale: StaleTarget[];
    skipped_symlink: string[];
}

export function find_stale_targets(
    conn: DbConn,
    project: string,
    opts: FindStaleTargetsOptions,
): FindStaleTargetsResult {
    // Non-symlink target/ dirs in linked worktrees idle (dir + immediate children) past the cutoff.
    const staleHours: number = opts.stale_hours ?? 24;
    const cutoff: number = _int(opts.now) - Math.trunc(staleHours * 3600);
    const stale: StaleTarget[] = [];
    const skippedSymlink: string[] = [];
    for (const wt of _linked_worktrees(conn, project)) {
        const target: string = path.join(_str(wt["path"]), "target");
        let targetLink: ReturnType<typeof lstatSync>;
        try {
            targetLink = lstatSync(target);
        } catch {
            continue;
        }
        if (targetLink.isSymbolicLink()) {
            skippedSymlink.push(target);
            continue;
        }
        let newest: number;
        try {
            const dirStat: ReturnType<typeof statSync> = statSync(target);
            if (!dirStat.isDirectory()) continue;
            newest = Math.floor(dirStat.mtimeMs / 1000);
        } catch {
            continue;
        }
        let names: string[];
        try {
            names = readdirSync(target);
        } catch {
            continue;
        }
        for (const name of names) {
            try {
                const entryStat: ReturnType<typeof lstatSync> = lstatSync(path.join(target, name));
                const mt: number = Math.floor(entryStat.mtimeMs / 1000);
                if (mt > newest) newest = mt;
            } catch {
                continue;
            }
        }
        if (newest < cutoff) {
            stale.push({ worktree: _str(wt["name"]), target_path: target, newest_mtime: newest });
        }
    }
    return { stale, skipped_symlink: skippedSymlink };
}

export interface PruneTargetsOptions {
    now?: number | null | undefined;
    stale_hours?: number | undefined;
    dry_run?: boolean | undefined;
    rmtree_fn?: RmtreeFn | undefined;
}

export interface PruneTargetsResult {
    project: string;
    dry_run: boolean;
    stale: StaleTarget[];
    pruned: string[];
    skipped_symlink: string[];
}

const _defaultRmtree: RmtreeFn = (targetPath: string): void => {
    rmSync(targetPath, { recursive: true, force: false });
};

export function prune_targets(conn: DbConn, project: string, opts: PruneTargetsOptions = {}): PruneTargetsResult {
    // Delete stale target/ dirs (check-then-rmtree TOCTOU on regenerable artifacts accepted).
    const ts: number = _nowTs(opts.now);
    const staleHours: number = opts.stale_hours ?? 24;
    const dryRun: boolean = opts.dry_run ?? false;
    const rmtreeFn: RmtreeFn = opts.rmtree_fn ?? _defaultRmtree;
    const found: FindStaleTargetsResult = find_stale_targets(conn, project, { now: ts, stale_hours: staleHours });
    const pruned: string[] = [];
    if (!dryRun) {
        for (const item of found.stale) {
            rmtreeFn(item.target_path);
            pruned.push(item.target_path);
        }
        if (pruned.length > 0) {
            immediate_tx(conn, (c: DbConn): void => {
                record_audit(
                    c,
                    normalize_project(project),
                    "daemon.targets.pruned",
                    DAEMON_ACTOR,
                    `pruned ${pruned.length} stale target/ dir(s) in ${normalize_project(project)}`,
                    { paths: pruned, stale_hours: staleHours },
                    ts,
                );
            });
        }
    }
    return {
        project: normalize_project(project),
        dry_run: dryRun,
        stale: found.stale,
        pruned,
        skipped_symlink: found.skipped_symlink,
    };
}

export interface PruneTargetsRequestOptions {
    policy_ok: boolean;
    stale_hours?: number | undefined;
    now?: number | null | undefined;
    pinned_project?: string | null | undefined;
    rmtree_fn?: RmtreeFn | undefined;
}

export function prune_targets_request(
    conn: DbConn,
    req: Dict,
    opts: PruneTargetsRequestOptions,
): PruneTargetsResult {
    const ts: number = _nowTs(opts.now);
    const payload: Dict = _payloadOf(req);
    verify_leader_housekeeping_request(conn, req, {
        policy_ok: opts.policy_ok,
        policy_code: "LEADER_CLEANUP_DISABLED",
        now: ts,
        pinned_project: opts.pinned_project ?? null,
    });
    return prune_targets(conn, _str(req["project"]), {
        now: ts,
        stale_hours: opts.stale_hours ?? 24,
        dry_run: payload["dry_run"] === true,
        rmtree_fn: opts.rmtree_fn,
    });
}

// ---------------------------------------------------------------------------
// reap_hung (human-only gc path)
// ---------------------------------------------------------------------------

export interface ReapHungOptions {
    project?: string | null | undefined;
    dry_run?: boolean | undefined;
    now?: number | null | undefined;
    root?: string | null | undefined;
    stores?: SessionStores | null | undefined;
    worktree_idle_ttl?: number | undefined;
    transcript_idle_ttl?: number | undefined;
    signal_fn?: SignalFn | undefined;
    pid_start_fn?: PidStartFn | undefined;
    comm_fn?: CommFn | undefined;
}

export interface RefusedReap {
    session_id: string;
    error_code: string;
}

export interface ReapHungResult {
    dry_run: boolean;
    termed: string[];
    refused: RefusedReap[];
}

export function reap_hung(conn: DbConn, opts: ReapHungOptions = {}): ReapHungResult {
    // Human-only gc path: run the WORKER_STALLED probe inline, SIGTERM verified stalled peers.
    const ts: number = _nowTs(opts.now);
    const pidStartFn: PidStartFn = opts.pid_start_fn ?? _DEFAULT_PID_START;
    const commFn: CommFn = opts.comm_fn ?? _default_comm;
    const signalFn: SignalFn = opts.signal_fn ?? _DEFAULT_SIGNAL;
    const dryRun: boolean = opts.dry_run ?? false;
    probe_worker_health(conn, {
        worktree_idle_ttl: opts.worktree_idle_ttl ?? 1800,
        transcript_idle_ttl: opts.transcript_idle_ttl ?? 600,
        probe_logs: true,
        stores: opts.stores ?? null,
        now: ts,
        root: opts.root ?? null,
    });
    let sql: string =
        "SELECT s.session_id, s.harness, s.project, s.pid, s.pid_start FROM sessions s " +
        "JOIN session_health h ON h.session_id = s.session_id " +
        "WHERE h.stalled_since IS NOT NULL AND s.status NOT IN ('offline', 'stopped')";
    const params: SqlParam[] = [];
    if (opts.project) {
        sql += " AND s.project = ?";
        params.push(normalize_project(opts.project));
    }
    const rows: Row[] = _qall(conn, sql, params);
    const termed: string[] = [];
    const refused: RefusedReap[] = [];
    for (const row of rows) {
        const sid: string = _str(row["session_id"]);
        let target: ReapTarget;
        try {
            // No leader requester on the human gc path: empty requester skips the self-target guard only.
            target = _verify_reap_target(conn, {
                project: _str(row["project"]),
                requester_session: "",
                target_session: sid,
                pid_start_fn: pidStartFn,
                comm_fn: commFn,
            });
        } catch (e: unknown) {
            if (e instanceof HousekeepingError) {
                refused.push({ session_id: sid, error_code: e.code });
                continue;
            }
            throw e;
        }
        if (dryRun) {
            termed.push(sid);
            continue;
        }
        try {
            signalFn(target.pid, _SIGTERM);
        } catch (e: unknown) {
            if (_isEsrch(e)) {
                termed.push(sid);
                continue;
            }
            if (_isEperm(e)) {
                refused.push({ session_id: sid, error_code: "SIGNAL_FAILED" });
                continue;
            }
            throw e;
        }
        termed.push(sid);
        immediate_tx(conn, (c: DbConn): void => {
            record_audit(
                c,
                normalize_project(_str(row["project"])),
                "daemon.peer.reaped",
                DAEMON_ACTOR,
                `reaped hung ${sid} via gc --reap-hung (SIGTERM)`,
                { session_id: sid, pid: target.pid, sigkill: false, via: "gc" },
                ts,
            );
        });
    }
    return { dry_run: dryRun, termed, refused };
}
