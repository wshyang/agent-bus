/** Worker health probes: bounded worktree mtime scan + read-only JSONL error tailer.
 *
 * TS port of src/agent_bus/health.py (534L), slice 8/8. Public names mirror
 * Python 1:1; Python keyword-only args become one options object.
 * Flag-and-notify only: never kills workers, never writes harness stores,
 * never persists raw transcript text (structured metadata only).
 *
 * Liveness/tombstone primitives are canonical in ./liveness.ts and
 * ./tombstone.ts; they are imported and re-exported here so existing
 * importers (daemon/watch/monitor) keep working unchanged.
 */

import { lstatSync, openSync, readSync, closeSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SQLOutputValue } from "node:sqlite";

import { immediate_tx, record_audit } from "./db.ts";
import { _leader_status_row } from "./leader.ts";
import { send_message } from "./messaging.ts";
import { check_holder_liveness, is_pid_alive, reap_stale } from "./liveness.ts";
import type { ReapCounts } from "./liveness.ts";
import { SessionStores, StoreIndex, tombstone_dead_sessions } from "./tombstone.ts";
import type { FileState, SessionStoresOptions, TombstoneDeadSessionsOptions } from "./tombstone.ts";

export { check_holder_liveness, is_pid_alive, reap_stale, SessionStores, StoreIndex, tombstone_dead_sessions };
export type { FileState, ReapCounts, SessionStoresOptions, TombstoneDeadSessionsOptions };

export const DAEMON_ACTOR = "system:daemon";
export const TRANSCRIPT_TAIL_BYTES = 65536;
export const RETRY_ALERT_THRESHOLD = 3;
export const DEFAULT_WORKTREE_IDLE_TTL = 1800;
export const DEFAULT_TRANSCRIPT_IDLE_TTL = 600;

const _SKIP_DIRS: ReadonlySet<string> = new Set([
    ".git",
    "target",
    "node_modules",
    "build",
    "dist",
    ".venv",
]);

type Dict = Record<string, unknown>;
type Row = Record<string, SQLOutputValue>;
type SqlParam = string | number | bigint | null | Uint8Array;

function _q1(conn: DatabaseSync, sql: string, params: readonly SqlParam[] = []): Row | undefined {
    return conn.prepare(sql).get(...params) as Row | undefined;
}

function _qall(conn: DatabaseSync, sql: string, params: readonly SqlParam[] = []): Row[] {
    return conn.prepare(sql).all(...params) as Row[];
}

function _run(conn: DatabaseSync, sql: string, params: readonly SqlParam[] = []): number {
    const info = conn.prepare(sql).run(...params);
    return Number(info.changes);
}

function _str(v: unknown): string {
    return v === null || v === undefined ? "" : String(v);
}

function _int(v: unknown): number {
    if (typeof v === "bigint") return Number(v);
    const n = Number(v ?? 0);
    return Number.isFinite(n) ? Math.trunc(n) : 0;
}

function _nowTs(now: number | null | undefined): number {
    return now === null || now === undefined ? Math.floor(Date.now() / 1000) : now;
}

// ---------------------------------------------------------------------------
// health.py proper
// ---------------------------------------------------------------------------

export function holds_open_work(conn: DatabaseSync, session_id: string): boolean {
    const row = _q1(conn, "SELECT status FROM sessions WHERE session_id = ?", [session_id]);
    if (row !== undefined && row["status"] === "busy") return true;
    if (
        _q1(
            conn,
            "SELECT 1 FROM messages WHERE claimed_by = ? AND state = 'claimed' LIMIT 1",
            [session_id],
        ) !== undefined
    ) {
        return true;
    }
    return (
        _q1(
            conn,
            "SELECT 1 FROM swarm_tasks WHERE owner_session_id = ? AND state IN ('working', 'in_review') LIMIT 1",
            [session_id],
        ) !== undefined
    );
}

export interface LatestWorktreeMtimeOptions {
    max_depth?: number | undefined;
    max_entries?: number | undefined;
}

export function latest_worktree_mtime(
    wtPath: string,
    opts: LatestWorktreeMtimeOptions = {},
): number | null {
    // Newest file mtime under path (bounded: depth<=3, <=500 visited entries).
    const maxDepth = opts.max_depth ?? 3;
    const maxEntries = opts.max_entries ?? 500;
    let rootIsDir = false;
    try {
        rootIsDir = statSync(wtPath).isDirectory();
    } catch {
        return null;
    }
    if (!rootIsDir) return null;
    let latest: number | null = null;
    let visited = 0;
    const stack: Array<[string, number]> = [[wtPath, 0]];
    while (stack.length > 0 && visited < maxEntries) {
        const top: [string, number] | undefined = stack.pop();
        if (top === undefined) break;
        const [cur, depth] = top;
        let names: string[];
        try {
            names = readdirSync(cur);
        } catch {
            continue;
        }
        for (const name of names) {
            if (visited >= maxEntries) break;
            visited += 1;
            const entryPath = path.join(cur, name);
            try {
                const st = lstatSync(entryPath);
                if (st.isDirectory()) {
                    if (depth < maxDepth && !_SKIP_DIRS.has(name)) stack.push([entryPath, depth + 1]);
                } else if (st.isFile()) {
                    const mt = Math.floor(st.mtimeMs / 1000);
                    if (latest === null || mt > latest) latest = mt;
                }
            } catch {
                continue;
            }
        }
    }
    return latest;
}

export function resolve_bound_worktree(conn: DatabaseSync, session_id: string): string | null {
    const wt = _q1(
        conn,
        "SELECT path FROM worktrees WHERE owner_session_id = ? AND status = 'active' " +
            "ORDER BY created_at DESC LIMIT 1",
        [session_id],
    );
    if (wt !== undefined) return _str(wt["path"]);
    const row = _q1(conn, "SELECT worktree_path FROM sessions WHERE session_id = ?", [session_id]);
    if (row !== undefined && row["worktree_path"]) return _str(row["worktree_path"]);
    return null;
}

export function transcript_path_for(
    harness: string,
    native_id: string,
    stores: SessionStores,
): string | null {
    try {
        if (harness === "pi" && stores.pi_dir !== null) {
            const base = path.join(stores.pi_dir, "sessions");
            const suffix = `_${native_id}.jsonl`;
            const subs = readdirSync(base)
                .filter((n: string): boolean => {
                    try {
                        return statSync(path.join(base, n)).isDirectory();
                    } catch {
                        return false;
                    }
                })
                .sort()
                .reverse();
            for (const sub of subs) {
                const subPath = path.join(base, sub);
                for (const name of readdirSync(subPath)) {
                    try {
                        if (statSync(path.join(subPath, name)).isFile() && name.endsWith(suffix)) {
                            return path.join(subPath, name);
                        }
                    } catch {
                        continue;
                    }
                }
            }
        } else if (harness === "claude" && stores.claude_dir !== null) {
            const cand = path.join(stores.claude_dir, "projects");
            const subs = readdirSync(cand)
                .filter((n: string): boolean => {
                    try {
                        return statSync(path.join(cand, n)).isDirectory();
                    } catch {
                        return false;
                    }
                })
                .sort()
                .reverse();
            for (const sub of subs) {
                const p = path.join(cand, sub, `${native_id}.jsonl`);
                try {
                    if (statSync(p).isFile()) return p;
                } catch {
                    continue;
                }
            }
        }
    } catch {
        return null;
    }
    return null;
}

export function classify_error_text(text: string): string {
    const low = text.toLowerCase();
    if (text.includes("429") || low.includes("rate limit") || low.includes("too many requests")) {
        return "quota_429";
    }
    if (low.includes("credit") || low.includes("quota") || low.includes("billing")) {
        return "out_of_credits";
    }
    if (
        low.includes("timed out") ||
        low.includes("timeout") ||
        low.includes("network") ||
        low.includes("econnreset") ||
        low.includes("connection")
    ) {
        return "network_timeout";
    }
    if (
        text.includes("500") ||
        text.includes("502") ||
        text.includes("503") ||
        text.includes("520") ||
        low.includes("internal server") ||
        low.includes("overloaded")
    ) {
        return "api_5xx";
    }
    return "harness_error";
}

function _error_category_from_record(rec: Dict): string | null {
    // Classify ONLY structured terminal/retry records; everything else -> null.
    const msg: unknown = rec["message"];
    if (typeof msg === "object" && msg !== null && !Array.isArray(msg)) {
        const m = msg as Dict;
        const sr: unknown = m["stopReason"];
        if (sr === "error") {
            const em: unknown = m["errorMessage"];
            return classify_error_text(typeof em === "string" ? em : "");
        }
        if (_str(m["role"]) === "assistant" && (sr === "stop" || sr === "length" || sr === "toolUse")) {
            return ""; // successful assistant turn -> reset signal
        }
    }
    if (rec["customType"] === "pi-retry:retry") return "__retry__";
    if (rec["isApiErrorMessage"] === true) {
        let content = "";
        if (typeof msg === "object" && msg !== null && !Array.isArray(msg)) {
            const c: unknown = (msg as Dict)["content"];
            if (typeof c === "string") content = c;
        } else if (typeof rec["content"] === "string") {
            content = rec["content"] as string;
        }
        return classify_error_text(content);
    }
    if (rec["type"] === "system" && typeof rec["subtype"] === "string") {
        const sub = (rec["subtype"] as string).toLowerCase();
        if (sub.includes("error")) {
            return classify_error_text(_str(rec["error"] ?? rec["message"] ?? sub));
        }
    }
    return null;
}

function _get_health_row(conn: DatabaseSync, session_id: string): Dict | null {
    const row = _q1(conn, "SELECT * FROM session_health WHERE session_id = ?", [session_id]);
    return row === undefined ? null : ({ ...row } as Dict);
}

export interface UpsertHealthOptions {
    transcript_path?: string | null | undefined;
    transcript_offset?: number | null | undefined;
    transcript_last_chg?: number | null | undefined;
    set_stalled_since?: boolean | undefined;
    clear_stalled?: boolean | undefined;
    stall_alerted?: number | null | undefined;
    error_category?: string | null | undefined;
    error_count?: number | null | undefined;
    consecutive_retries?: number | null | undefined;
    error_alerted?: number | null | undefined;
}

function _upsert_health(
    conn: DatabaseSync,
    session_id: string,
    project: string,
    ts: number,
    opts: UpsertHealthOptions = {},
): Dict {
    const existing = _get_health_row(conn, session_id);
    if (existing === null) {
        _run(
            conn,
            "INSERT INTO session_health(session_id, project, transcript_path, transcript_offset, " +
                "transcript_last_chg, stalled_since, stall_alerted, error_category, error_count, " +
                "consecutive_retries, error_alerted, updated_at) " +
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            [
                session_id,
                project,
                opts.transcript_path ?? null,
                _int(opts.transcript_offset ?? 0),
                opts.transcript_last_chg ?? null,
                opts.set_stalled_since === true ? ts : null,
                _int(opts.stall_alerted ?? 0),
                opts.error_category ?? null,
                _int(opts.error_count ?? 0),
                _int(opts.consecutive_retries ?? 0),
                _int(opts.error_alerted ?? 0),
                ts,
            ],
        );
    } else {
        const sets: string[] = ["updated_at = ?"];
        const params: SqlParam[] = [ts];
        if (opts.transcript_path !== null && opts.transcript_path !== undefined) {
            sets.push("transcript_path = ?");
            params.push(opts.transcript_path);
        }
        if (opts.transcript_offset !== null && opts.transcript_offset !== undefined) {
            sets.push("transcript_offset = ?");
            params.push(_int(opts.transcript_offset));
        }
        if (opts.transcript_last_chg !== null && opts.transcript_last_chg !== undefined) {
            sets.push("transcript_last_chg = ?");
            params.push(_int(opts.transcript_last_chg));
        }
        if (opts.set_stalled_since === true && (existing["stalled_since"] === null || existing["stalled_since"] === undefined)) {
            sets.push("stalled_since = ?");
            params.push(ts);
        }
        if (opts.clear_stalled === true) sets.push("stalled_since = NULL");
        if (opts.stall_alerted !== null && opts.stall_alerted !== undefined) {
            sets.push("stall_alerted = ?");
            params.push(_int(opts.stall_alerted));
        }
        if (opts.error_category !== null && opts.error_category !== undefined) {
            sets.push("error_category = ?");
            params.push(opts.error_category);
        }
        if (opts.error_count !== null && opts.error_count !== undefined) {
            sets.push("error_count = ?");
            params.push(_int(opts.error_count));
        }
        if (opts.consecutive_retries !== null && opts.consecutive_retries !== undefined) {
            sets.push("consecutive_retries = ?");
            params.push(_int(opts.consecutive_retries));
        }
        if (opts.error_alerted !== null && opts.error_alerted !== undefined) {
            sets.push("error_alerted = ?");
            params.push(_int(opts.error_alerted));
        }
        params.push(session_id);
        _run(conn, `UPDATE session_health SET ${sets.join(", ")} WHERE session_id = ?`, params);
    }
    return _get_health_row(conn, session_id) ?? { session_id };
}

export interface TailTranscriptErrorsOptions {
    session_id: string;
    project: string;
    transcript_file: string;
    now?: number | null | undefined;
}

export function tail_transcript_errors(
    conn: DatabaseSync,
    opts: TailTranscriptErrorsOptions,
): Dict {
    // Tail one JSONL transcript; update session_health cursor + counters.
    // Never stores raw text.
    const { session_id, project, transcript_file } = opts;
    const ts = _nowTs(opts.now);
    const before: Dict = _get_health_row(conn, session_id) ?? {};
    let offset = _int(before["transcript_offset"] ?? 0);
    const prevPath: unknown = before["transcript_path"];
    let size: number;
    try {
        size = statSync(transcript_file).size;
    } catch {
        return { session_id, error: "stat_failed" };
    }
    if (prevPath && prevPath !== transcript_file) offset = 0; // rotated to a different file
    if (size < offset) {
        // Compaction/truncation: reset cursor to EOF, do NOT rescan.
        _upsert_health(conn, session_id, project, ts, {
            transcript_path: transcript_file,
            transcript_offset: size,
        });
        return { session_id, reset: true, offset: size };
    }
    const start = Math.max(offset, size - TRANSCRIPT_TAIL_BYTES);
    const grew = size > offset;
    let data: Buffer;
    try {
        const fd = openSync(transcript_file, "r");
        try {
            const len = size - start;
            data = Buffer.alloc(Math.max(0, len));
            if (len > 0) readSync(fd, data, 0, len, start);
        } finally {
            closeSync(fd);
        }
    } catch {
        return { session_id, error: "read_failed" };
    }
    const lastNl = data.lastIndexOf(0x0a);
    if (lastNl < 0) {
        // Only a partial line: preserve cursor (except catch up if start > offset).
        const newOffset = start > offset ? start : offset;
        _upsert_health(conn, session_id, project, ts, {
            transcript_path: transcript_file,
            transcript_offset: newOffset,
        });
        return { session_id, offset: newOffset, partial: true };
    }
    const complete: string = data.subarray(0, lastNl + 1).toString("utf8");
    const newOffset = start + lastNl + 1;
    let errorCount = _int(before["error_count"] ?? 0);
    let retries = _int(before["consecutive_retries"] ?? 0);
    let category: string | null =
        before["error_category"] === null || before["error_category"] === undefined
            ? null
            : _str(before["error_category"]);
    const events: string[] = [];
    let trailingSuccess = false;
    for (const rawLine of complete.split("\n")) {
        const line = rawLine.trim();
        if (!line) continue;
        let rec: unknown;
        try {
            rec = JSON.parse(line) as unknown;
        } catch {
            continue;
        }
        if (typeof rec !== "object" || rec === null || Array.isArray(rec)) continue;
        const cat = _error_category_from_record(rec as Dict);
        if (cat === null) continue;
        if (cat === "") {
            retries = 0;
            trailingSuccess = true;
            continue;
        }
        trailingSuccess = false;
        if (cat === "__retry__") {
            retries += 1;
            events.push("retry");
            continue;
        }
        errorCount += 1;
        category = cat;
        events.push(cat);
    }
    _upsert_health(conn, session_id, project, ts, {
        transcript_path: transcript_file,
        transcript_offset: newOffset,
        transcript_last_chg: grew ? ts : null,
        error_category: category,
        error_count: errorCount,
        consecutive_retries: retries,
    });
    return {
        session_id,
        offset: newOffset,
        events,
        error_count: errorCount,
        consecutive_retries: retries,
        category,
        trailing_success: trailingSuccess,
    };
}

function _live_leader(conn: DatabaseSync, project: string, ts: number): string | null {
    const status: Dict | null = _leader_status_row(conn, project, ts);
    if (status !== null && status["alive"] === true) return _str(status["holder_session_id"]);
    return null;
}

export interface SendLeaderAlertOptions {
    project: string;
    leader_session: string;
    subject: string;
    body: string;
    ts: number;
    root: string | null;
}

function _send_leader_alert(conn: DatabaseSync, opts: SendLeaderAlertOptions): boolean {
    try {
        immediate_tx(conn, (c: DatabaseSync): void => {
            send_message(c, {
                from_session: DAEMON_ACTOR,
                to_target: opts.leader_session,
                kind: "notice",
                priority: "urgent",
                subject: opts.subject.slice(0, 160),
                body: opts.body.slice(0, 4096),
                project: opts.project,
                caller_verified: null,
                allow_offline: true,
                now: opts.ts,
                root: opts.root,
            });
        });
        return true;
    } catch {
        return false;
    }
}

export interface ProbeWorkerHealthOptions {
    worktree_idle_ttl?: number | undefined;
    transcript_idle_ttl?: number | undefined;
    probe_logs?: boolean | undefined;
    stores?: SessionStores | null | undefined;
    now?: number | null | undefined;
    root?: string | null | undefined;
}

export function probe_worker_health(
    conn: DatabaseSync,
    opts: ProbeWorkerHealthOptions = {},
): Dict {
    // One non-raising sweep over live sessions; edge-triggered alerts to live leaders.
    const ts = _nowTs(opts.now);
    const stores: SessionStores = opts.stores ?? SessionStores.from_env();
    const worktreeIdleTtl = opts.worktree_idle_ttl ?? DEFAULT_WORKTREE_IDLE_TTL;
    const transcriptIdleTtl = opts.transcript_idle_ttl ?? DEFAULT_TRANSCRIPT_IDLE_TTL;
    const probeLogs = opts.probe_logs ?? true;
    const root = opts.root ?? null;
    const result: Dict = { checked: 0, stalled: [] as string[], log_errors: [] as string[], alerts_sent: 0 };
    let sessions: Row[];
    try {
        sessions = _qall(
            conn,
            "SELECT session_id, harness, native_session_id, project, status, pid, pid_start " +
                "FROM sessions WHERE status NOT IN ('offline', 'stopped', 'paused_quota')",
        );
    } catch {
        return result;
    }
    for (const sess of sessions) {
        const sid = _str(sess["session_id"]);
        const project = _str(sess["project"]);
        result["checked"] = _int(result["checked"]) + 1;
        try {
            if (!is_pid_alive(_int(sess["pid"]), _str(sess["pid_start"]))) continue;
        } catch {
            continue;
        }

        // --- transcript tailing (pi/claude JSONL only) ---
        let tailRes: Dict | null = null;
        if (probeLogs) {
            const tpath = transcript_path_for(_str(sess["harness"]), _str(sess["native_session_id"]), stores);
            if (tpath !== null) {
                try {
                    immediate_tx(conn, (c: DatabaseSync): void => {
                        tailRes = tail_transcript_errors(c, {
                            session_id: sid,
                            project,
                            transcript_file: tpath,
                            now: ts,
                        });
                    });
                } catch {
                    tailRes = null;
                }
            }
        }

        // --- stall detection ---
        let stalledNow = false;
        if (holds_open_work(conn, sid)) {
            const wtPath = resolve_bound_worktree(conn, sid);
            const wtMtime = wtPath !== null ? latest_worktree_mtime(wtPath) : null;
            const health: Dict = _get_health_row(conn, sid) ?? {};
            const lastChg: unknown = health["transcript_last_chg"];
            const transcriptIdle =
                lastChg !== null && lastChg !== undefined ? ts - _int(lastChg) : 1_000_000_000;
            if (
                wtPath !== null &&
                wtMtime !== null &&
                ts - wtMtime > worktreeIdleTtl &&
                transcriptIdle > transcriptIdleTtl
            ) {
                stalledNow = true;
            }
        }

        let healthAfter: Dict | null = null;
        immediate_tx(conn, (c: DatabaseSync): void => {
            const health = _get_health_row(c, sid);
            if (stalledNow) {
                _upsert_health(c, sid, project, ts, { set_stalled_since: true });
                (result["stalled"] as string[]).push(sid);
            } else if (health !== null && health["stalled_since"] !== null && health["stalled_since"] !== undefined) {
                _upsert_health(c, sid, project, ts, {
                    clear_stalled: true,
                    stall_alerted: 0,
                    set_stalled_since: false,
                });
            }
            healthAfter = _get_health_row(c, sid);
        });

        // Edge-triggered stall alert (0 -> 1 only).
        if (stalledNow && healthAfter !== null && _int(healthAfter["stall_alerted"] ?? 0) === 0) {
            const leader = _live_leader(conn, project, ts);
            let sent = false;
            if (leader !== null) {
                sent = _send_leader_alert(conn, {
                    project,
                    leader_session: leader,
                    subject: `WORKER_STALLED: ${sid}`,
                    body:
                        `Worker ${sid} in project ${project} is busy (or holds open work) but its ` +
                        `worktree has had no file changes for > ${worktreeIdleTtl}s and its ` +
                        `transcript has had no growth for > ${transcriptIdleTtl}s. ` +
                        "Flagged only \u2014 no process was killed.",
                    ts,
                    root,
                });
            }
            immediate_tx(conn, (c: DatabaseSync): void => {
                _upsert_health(c, sid, project, ts, {
                    stall_alerted: 1,
                    error_alerted: _int(healthAfter?.["error_alerted"] ?? 0),
                });
                record_audit(
                    c,
                    project,
                    "daemon.worker_stalled",
                    DAEMON_ACTOR,
                    `WORKER_STALLED flagged for ${sid} (leader_alert_sent=${sent})`,
                    { session_id: sid, leader_alert_sent: sent },
                    ts,
                );
            });
            if (sent) result["alerts_sent"] = _int(result["alerts_sent"]) + 1;
        }

        // Edge-triggered log-error alert.
        if (tailRes !== null) {
            const retries = _int(tailRes["consecutive_retries"] ?? 0);
            const errs = _int(tailRes["error_count"] ?? 0);
            const category: string | null =
                tailRes["category"] === null || tailRes["category"] === undefined
                    ? null
                    : _str(tailRes["category"]);
            const eventsRaw: unknown = tailRes["events"];
            const terminal: string[] = Array.isArray(eventsRaw)
                ? eventsRaw.map((x: unknown): string => String(x)).filter((e: string): boolean => e !== "retry")
                : [];
            const trigger = terminal.length > 0 || retries >= RETRY_ALERT_THRESHOLD;
            let healthNow: Dict = {};
            immediate_tx(conn, (c: DatabaseSync): void => {
                healthNow = _get_health_row(c, sid) ?? {};
            });
            if (trigger && _int(healthNow["error_alerted"] ?? 0) === 0) {
                const leader = _live_leader(conn, project, ts);
                let sent = false;
                if (leader !== null) {
                    sent = _send_leader_alert(conn, {
                        project,
                        leader_session: leader,
                        subject: `WORKER_LOG_ERROR: ${sid} (${category ?? "harness_error"})`,
                        body:
                            `Worker ${sid} in project ${project} hit structured harness error ` +
                            `category=${category ?? "harness_error"} (errors=${errs}, ` +
                            `consecutive_retries=${retries}). Metadata only \u2014 no transcript text included.`,
                        ts,
                        root,
                    });
                }
                immediate_tx(conn, (c: DatabaseSync): void => {
                    _upsert_health(c, sid, project, ts, {
                        error_alerted: 1,
                        stall_alerted: _int(healthNow["stall_alerted"] ?? 0),
                    });
                    record_audit(
                        c,
                        project,
                        "daemon.worker_log_error",
                        DAEMON_ACTOR,
                        `WORKER_LOG_ERROR for ${sid}: category=${category ?? "harness_error"} ` +
                            `errors=${errs} retries=${retries} leader_alert_sent=${sent}`,
                        {
                            session_id: sid,
                            category,
                            errors: errs,
                            retries,
                            leader_alert_sent: sent,
                        },
                        ts,
                    );
                });
                if (sent) result["alerts_sent"] = _int(result["alerts_sent"]) + 1;
                (result["log_errors"] as string[]).push(sid);
            } else if (
                _int(healthNow["error_alerted"] ?? 0) === 1 &&
                tailRes["trailing_success"] === true &&
                retries < RETRY_ALERT_THRESHOLD
            ) {
                immediate_tx(conn, (c: DatabaseSync): void => {
                    _upsert_health(c, sid, project, ts, { error_alerted: 0 });
                });
            }
        }
    }
    return result;
}


