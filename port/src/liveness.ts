/** OS PID + start-time liveness verification and lazy transactional reaping.
 *
 * TS port of src/agent_bus/liveness.py (263L). Public names mirror Python 1:1.
 * The reaping sweep runs inside the caller's transaction (callers own the tx,
 * as in Python: leader/leases/cli wrap it in immediate_tx/with_tx).
 *
 * shortcut: is_pid_alive forgives sub-second start drift (same whole second)
 * because the TS runtime's pid_start_time normalizes ps output to
 * "<sec>.000000" while Python/libproc rows carry real microseconds; upgrade
 * if a single runtime owns every row. alive_for_trust stays exact-match
 * (positive evidence only), per Python.
 */

import type { DatabaseSync, SQLOutputValue } from "node:sqlite";

import { pid_start_time } from "./identity.ts";

// __init__.py defaults (no __init__.ts module in the port; same private
// constants the wave-1 mirrors in health.ts/messaging.ts already use).
const DEFAULT_RESUME_TTL = 86400;
const DEFAULT_SESSION_STALE_TTL = 300;

type Row = Record<string, SQLOutputValue>;
type SqlParam = string | number | bigint | null | Uint8Array;

function _qall(
    conn: DatabaseSync,
    sql: string,
    params: readonly SqlParam[] = [],
): Row[] {
    return conn.prepare(sql).all(...params) as Row[];
}

function _run(
    conn: DatabaseSync,
    sql: string,
    params: readonly SqlParam[] = [],
): number {
    return Number(conn.prepare(sql).run(...params).changes);
}

function _str(v: unknown): string {
    return v === null || v === undefined ? "" : String(v);
}

function _int(v: unknown): number {
    if (typeof v === "bigint") return Number(v);
    const n = Number(v ?? 0);
    return Number.isFinite(n) ? Math.trunc(n) : 0;
}

function _errnoCode(e: unknown): string | undefined {
    if (e instanceof Error) {
        const code: unknown = Reflect.get(e, "code");
        return typeof code === "string" ? code : undefined;
    }
    return undefined;
}

function _nowTs(now: number | null): number {
    return now === null ? Math.floor(Date.now() / 1000) : now;
}

function _compactJson(value: unknown): string {
    return JSON.stringify(value);
}

function _startMatches(current: string, stored: string): boolean {
    if (current === stored) return true;
    // shortcut: forgive sub-second drift between libproc "<sec>.<usec>" and
    // ps-normalized "<sec>.000000" rows (see module header).
    const a = /^(\d+)\.\d+$/.exec(current);
    const b = /^(\d+)\.\d+$/.exec(stored);
    return a !== null && b !== null && a[1] === b[1];
}

export function is_pid_alive(pid: number, stored_start: string): boolean {
    // True iff OS process `pid` exists AND matches its recorded start timestamp.
    if (pid <= 0) return false;
    try {
        process.kill(pid, 0);
    } catch (e: unknown) {
        if (_errnoCode(e) === "EPERM") {
            // exists but not ours: pass through to the start check
        } else {
            return false;
        }
    }
    const currentStart = pid_start_time(pid);
    if (
        currentStart !== null &&
        stored_start !== "" &&
        stored_start !== "unknown" &&
        !_startMatches(currentStart, stored_start)
    ) {
        return false;
    }
    return true;
}

export function alive_for_exclusion(pid: number, stored_start: string): boolean {
    // Slot-blocking liveness: unknown start evidence counts as alive (unproven != reusable).
    return is_pid_alive(pid, stored_start);
}

export function alive_for_trust(pid: number, stored_start: string | null): boolean {
    // Trust-grade liveness: positive evidence only. Unknown/unreadable start != trusted.
    if (pid <= 0 || stored_start === null || stored_start === "" || stored_start === "unknown") {
        return false;
    }
    try {
        process.kill(pid, 0);
    } catch (e: unknown) {
        if (_errnoCode(e) === "EPERM") {
            // exists but not ours: pass through to the start check
        } else {
            return false;
        }
    }
    const currentStart = pid_start_time(pid);
    return currentStart !== null && currentStart === stored_start;
}

export function check_holder_liveness(
    pid: number,
    pid_start: string,
    leased_until: number,
    now: number | null = null,
): [boolean, string] {
    // Return (is_alive, reason) where reason is alive|dead_pid|ttl_expired.
    const ts = _nowTs(now);
    if (!is_pid_alive(pid, pid_start)) return [false, "dead_pid"];
    if (ts > leased_until) return [false, "ttl_expired"];
    return [true, "alive"];
}

export interface ReapCounts {
    sessions_offlined: number;
    sessions_stopped: number;
    sessions_resumed_quota: number;
    leases_expired: number;
    claims_requeued: number;
}

export function reap_stale(
    conn: DatabaseSync,
    now: number | null = null,
    session_stale_ttl: number = DEFAULT_SESSION_STALE_TTL,
): ReapCounts {
    // Sweep dead/stale sessions, quota auto-resumes, expired leases, and stale claims inside a tx.
    const ts = _nowTs(now);
    const counts: ReapCounts = {
        sessions_offlined: 0,
        sessions_stopped: 0,
        sessions_resumed_quota: 0,
        leases_expired: 0,
        claims_requeued: 0,
    };

    // 1. Auto-resume paused_quota sessions whose cooldown has elapsed.
    for (const prow of _qall(
        conn,
        "SELECT session_id, project, resume_after FROM sessions " +
            "WHERE status = 'paused_quota' AND resume_after IS NOT NULL AND resume_after <= ?",
        [ts],
    )) {
        const sid = _str(prow["session_id"]);
        _run(
            conn,
            "UPDATE sessions SET status = 'idle', quota_reason = NULL, " +
                "paused_at = NULL, resume_after = NULL WHERE session_id = ?",
            [sid],
        );
        counts.sessions_resumed_quota += 1;
        _run(
            conn,
            "INSERT INTO audit_events(ts, project, event_type, actor_session, summary, details_json) " +
                "VALUES (?, ?, 'session.quota_resumed', ?, ?, ?)",
            [
                ts,
                _str(prow["project"]),
                sid,
                `Session ${sid} auto-resumed after quota cooldown`,
                '{"auto":true}',
            ],
        );
    }

    // 2. Expire stopped alias slots past resume_ttl.
    for (const srow of _qall(
        conn,
        "SELECT session_id, project, alias, stopped_at, resume_ttl FROM sessions WHERE status = 'stopped'",
    )) {
        const stoppedAt = srow["stopped_at"];
        const rttl = _int(srow["resume_ttl"]) || DEFAULT_RESUME_TTL;
        const sid = _str(srow["session_id"]);
        if (stoppedAt !== null && stoppedAt !== undefined && ts > _int(stoppedAt) + rttl) {
            _run(
                conn,
                "UPDATE sessions SET status = 'offline', alias = NULL, listen_mode = 'off' " +
                    "WHERE session_id = ?",
                [sid],
            );
            counts.sessions_offlined += 1;
            _run(
                conn,
                "INSERT INTO audit_events(ts, project, event_type, actor_session, summary, details_json) " +
                    "VALUES (?, ?, 'session.offline', ?, ?, ?)",
                [
                    ts,
                    _str(srow["project"]),
                    sid,
                    `Stopped slot ${sid} (@${_str(srow["alias"])}) expired`,
                    '{"reason":"resume_ttl_expired"}',
                ],
            );
        }
    }

    // 3. Stop/offline live sessions with dead PIDs or stale heartbeats.
    const deadSessions = new Set<string>();
    for (const row of _qall(
        conn,
        "SELECT session_id, project, alias, pid, pid_start, last_seen FROM sessions " +
            "WHERE status NOT IN ('offline','stopped')",
    )) {
        const pidOk = is_pid_alive(_int(row["pid"]), _str(row["pid_start"]));
        const stale = ts - _int(row["last_seen"]) > session_stale_ttl;
        if (pidOk && !stale) continue;
        const reason = !pidOk ? "dead_pid" : "stale_heartbeat";
        const sid = _str(row["session_id"]);
        deadSessions.add(sid);
        const alias = row["alias"];
        if (alias !== null && alias !== undefined && _str(alias) !== "") {
            _run(
                conn,
                "UPDATE sessions SET status = 'stopped', stopped_at = COALESCE(stopped_at, ?) " +
                    "WHERE session_id = ?",
                [ts, sid],
            );
            counts.sessions_stopped += 1;
            _run(
                conn,
                "INSERT INTO audit_events(ts, project, event_type, actor_session, summary, details_json) " +
                    "VALUES (?, ?, 'session.stopped', ?, ?, ?)",
                [
                    ts,
                    _str(row["project"]),
                    sid,
                    `Session ${sid} (@${_str(alias)}) moved to stopped (${reason})`,
                    _compactJson({ reason, alias: _str(alias) }),
                ],
            );
        } else {
            _run(conn, "UPDATE sessions SET status = 'offline' WHERE session_id = ?", [sid]);
            counts.sessions_offlined += 1;
            _run(
                conn,
                "INSERT INTO audit_events(ts, project, event_type, actor_session, summary, details_json) " +
                    "VALUES (?, ?, 'session.offline', ?, ?, ?)",
                [
                    ts,
                    _str(row["project"]),
                    sid,
                    `Session ${sid} marked offline (${reason})`,
                    _compactJson({ reason }),
                ],
            );
        }
    }

    // 4. Expire leases whose TTL passed or whose holder PID died.
    // Leases bound to an open wave's worktrees are kept until land/abandon so failover can adopt them.
    const waveBound = new Set<string>(
        _qall(
            conn,
            "SELECT j.value AS v FROM worktrees w, json_each(w.bound_leases_json) j " +
                "WHERE w.status = 'active' AND (" +
                " w.name IN (SELECT integration_worktree FROM swarm_waves WHERE state = 'open' AND project = w.project)" +
                " OR w.name IN (SELECT t.worktree_name FROM swarm_tasks t JOIN swarm_waves sw ON sw.id = t.wave_id" +
                "  WHERE sw.state = 'open' AND sw.project = w.project))",
        ).map((r: Row): string => _str(r["v"])),
    );
    for (const row of _qall(
        conn,
        "SELECT id, project, kind, pattern, holder_session_id, holder_pid, holder_pid_start, leased_until FROM leases",
    )) {
        const leaseId = _str(row["id"]);
        if (waveBound.has(leaseId)) continue;
        const [alive, reason] = check_holder_liveness(
            _int(row["holder_pid"]),
            _str(row["holder_pid_start"]),
            _int(row["leased_until"]),
            ts,
        );
        if (!alive) {
            _run(conn, "DELETE FROM leases WHERE id = ?", [leaseId]);
            counts.leases_expired += 1;
            _run(
                conn,
                "INSERT INTO audit_events(ts, project, event_type, actor_session, summary, details_json) " +
                    "VALUES (?, ?, 'lease.expired', ?, ?, ?)",
                [
                    ts,
                    _str(row["project"]),
                    _str(row["holder_session_id"]),
                    `Lease ${_str(row["kind"])}:${_str(row["pattern"])} expired (${reason})`,
                    _compactJson({ lease_id: leaseId, reason }),
                ],
            );
        }
    }

    // 5. Re-queue claimed tasks whose claim TTL expired or whose claimer died/stopped.
    for (const row of _qall(
        conn,
        "SELECT m.id, m.project, m.to_target, m.claimed_by, m.claim_expires_at, " +
            "s.pid, s.pid_start, s.status AS claimer_status " +
            "FROM messages m LEFT JOIN sessions s ON s.session_id = m.claimed_by " +
            "WHERE m.state = 'claimed'",
    )) {
        const expired =
            row["claim_expires_at"] !== null &&
            row["claim_expires_at"] !== undefined &&
            ts > _int(row["claim_expires_at"]);
        const claimerStatus = row["claimer_status"];
        const claimerPid = row["pid"];
        const claimerDead =
            deadSessions.has(_str(row["claimed_by"])) ||
            claimerStatus === "offline" ||
            claimerStatus === "stopped" ||
            (claimerPid !== null &&
                claimerPid !== undefined &&
                !is_pid_alive(_int(claimerPid), _str(row["pid_start"] ?? "")));
        if (expired || claimerDead) {
            const reason = expired ? "claim_expired" : "claimer_dead";
            const messageId = _str(row["id"]);
            const claimedBy = _str(row["claimed_by"]);
            _run(
                conn,
                "UPDATE messages SET state = 'queued', claimed_by = NULL, " +
                    "resolved_to = NULL, claim_expires_at = NULL WHERE id = ?",
                [messageId],
            );
            counts.claims_requeued += 1;
            _run(
                conn,
                "INSERT INTO audit_events(ts, project, event_type, actor_session, summary, details_json) " +
                    "VALUES (?, ?, 'task.requeued', ?, ?, ?)",
                [
                    ts,
                    _str(row["project"]),
                    claimedBy,
                    `Task ${messageId} returned to ${_str(row["to_target"])} (${reason})`,
                    _compactJson({ message_id: messageId, reason }),
                ],
            );
        }
    }

    return counts;
}
