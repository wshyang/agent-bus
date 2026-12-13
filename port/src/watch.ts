/** Human observability: status overview, live audit watch, escalations, and local archive.
 *
 * TS port of src/agent_bus/watch.py (410L), slice 8/8. Public names mirror
 * Python 1:1; Python keyword-only args become one options object.
 * watch_events is async and honours an AbortSignal (Python blocks until
 * SIGINT); archive_bus's SQLite online-backup uses VACUUM INTO (Node's
 * node:sqlite has no backup API) -- shortcut, same consistent-copy effect.
 *
 * reap_stale is canonical in ./liveness.ts; worktree rows come from
 * ./worktrees.ts list_worktrees.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { fileURLToPath } from "node:url";

import { immediate_tx, open_db } from "./db.ts";
import { daemon_status } from "./daemon.ts";
import { REPEAT_WINDOW_SECONDS, recent_blocked_senders } from "./filters.ts";
import { _py_repr } from "./firewall.ts";
import { reap_stale } from "./liveness.ts";
import { get_leader_status } from "./leader.ts";
import { list_leases } from "./leases.ts";
import { get_swarm_status } from "./ledger.ts";
import { archive_dir, normalize_project } from "./paths.ts";
import { list_worktrees } from "./worktrees.ts";

type Dict = Record<string, unknown>;
type Row = Record<string, SQLOutputValue>;
type SqlParam = string | number | bigint | null | Uint8Array;

function _q1(conn: DatabaseSync, sql: string, params: readonly SqlParam[] = []): Row | undefined {
    return conn.prepare(sql).get(...params) as Row | undefined;
}

function _qall(conn: DatabaseSync, sql: string, params: readonly SqlParam[] = []): Row[] {
    return conn.prepare(sql).all(...params) as Row[];
}

function _str(v: unknown): string {
    return v === null || v === undefined ? "" : String(v);
}

function _int(v: unknown): number {
    if (typeof v === "bigint") return Number(v);
    const n = Number(v ?? 0);
    return Number.isFinite(n) ? Math.trunc(n) : 0;
}

function _fmt_ts(ts: number): string {
    // Python: UTC timestamp converted to local, "%H:%M:%S".
    const d = new Date(ts * 1000);
    const p2 = (n: number): string => String(n).padStart(2, "0");
    return `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
}

function _sha256_of(p: string): string | null {
    try {
        return createHash("sha256").update(readFileSync(p)).digest("hex");
    } catch {
        return null;
    }
}

export interface FindSkillDriftOptions {
    runtime_skill?: string | null | undefined;
    home?: string | null | undefined;
}

export function find_skill_drift(opts: FindSkillDriftOptions = {}): string[] {
    // Read-only: installed harness SKILL.md copies whose digest differs from runtime.
    const home = path.resolve(opts.home ?? homedir());
    const runtime =
        opts.runtime_skill !== null && opts.runtime_skill !== undefined
            ? path.resolve(opts.runtime_skill)
            : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../skills/agent-bus/SKILL.md");
    const digest = _sha256_of(runtime);
    if (digest === null) return [];

    const agyDir = (process.env["AGY_PLUGIN_DIR"] ?? "").trim();
    const candidates: string[] = [
        agyDir
            ? path.join(agyDir, "skills/agent-bus/SKILL.md")
            : path.join(home, ".gemini/config/plugins/agent-bus/skills/agent-bus/SKILL.md"),
        path.join(home, ".local/lib/agent-bus/adapters/claude/skills/agent-bus/SKILL.md"),
        path.join(home, ".pi/agent/skills/agent-bus/SKILL.md"),
    ];
    const pluginsDir = path.join(home, ".claude/plugins");
    try {
        for (const plugin of readdirSync(pluginsDir).sort()) {
            candidates.push(path.join(pluginsDir, plugin, "skills/agent-bus/SKILL.md"));
        }
    } catch {
        // no plugins dir -> no extra candidates
    }

    const runtimeResolved = path.resolve(runtime);
    const drift: string[] = [];
    for (const cand of candidates) {
        if (path.resolve(cand) === runtimeResolved || !existsSync(cand)) continue;
        if (_sha256_of(cand) !== digest) drift.push(cand);
    }
    return drift;
}

// ---------------------------------------------------------------------------
// Escalations + status
// ---------------------------------------------------------------------------

export interface ListEscalationsOptions {
    project?: string | null | undefined;
    now?: number | null | undefined;
}

export function list_escalations(conn: DatabaseSync, opts: ListEscalationsOptions = {}): Dict[] {
    const ts = opts.now ?? Math.floor(Date.now() / 1000);
    let sql =
        "SELECT id, thread_id, project, kind, priority, from_session, to_target, " +
        "resolved_to, subject, state, created_at, artifacts_json " +
        "FROM messages WHERE kind IN ('decision.needed','blocker') " +
        "AND state IN ('queued','delivered','claimed','orphaned')";
    const params: SqlParam[] = [];
    if (opts.project) {
        sql += " AND project = ?";
        params.push(normalize_project(opts.project));
    }
    sql += " ORDER BY created_at ASC";
    // immediate_tx returns void (db.ts, cf. ledger.ts with_tx): capture via closure.
    let result: Dict[] = [];
    let completed = false;
    immediate_tx(conn, (c: DatabaseSync): void => {
        reap_stale(c, ts);
        result = _qall(c, sql, params).map((r: Row): Dict => {
            const item: Dict = { ...r } as Dict;
            try {
                item["artifacts"] = JSON.parse(_str(item["artifacts_json"] ?? "[]")) as unknown;
            } catch {
                item["artifacts"] = [];
            }
            return item;
        });
        completed = true;
    });
    if (!completed) {
        throw new Error("immediate_tx did not run its callback");
    }
    return result;
}


export interface BuildStatusOptions {
    project?: string | null | undefined;
    include_offline?: boolean | null | undefined;
    now?: number | null | undefined;
    root?: string | null | undefined;
}

export function build_status(conn: DatabaseSync, opts: BuildStatusOptions = {}): Dict {
    const ts = opts.now ?? Math.floor(Date.now() / 1000);
    const projFilter: string | null = opts.project ? normalize_project(opts.project) : null;
    const includeOffline = opts.include_offline ?? false;
    const root = opts.root ?? null;

    let projects: string[] = [];
    let sessions: Dict[] = [];
    let queues: Dict[] = [];
    let projectTrust: Dict[] = [];
    let blockedSenders: unknown[] = [];
    let workerHealth: Dict[] = [];

    const hasTrust = _q1(
        conn,
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'project_trust'",
    ) !== undefined;
    const hasHealth = _q1(
        conn,
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_health'",
    ) !== undefined;

    immediate_tx(conn, (c: DatabaseSync): void => {
        reap_stale(c, ts);

        let sessSql =
            "SELECT s.*, COALESCE(" +
            "(SELECT t.title FROM swarm_tasks t WHERE t.owner_session_id = s.session_id " +
            "AND t.state = 'working' ORDER BY t.updated_at DESC LIMIT 1), " +
            "(SELECT m.subject FROM messages m WHERE m.claimed_by = s.session_id " +
            "AND m.state = 'claimed' ORDER BY m.created_at DESC LIMIT 1)" +
            ") AS doing FROM sessions s WHERE 1=1";
        const sessParams: SqlParam[] = [];
        if (projFilter) {
            sessSql += " AND s.project = ?";
            sessParams.push(projFilter);
        }
        if (!includeOffline) {
            sessSql += " AND s.status != 'offline'";
        }
        sessSql += " ORDER BY s.project, s.harness, s.registered_at";
        sessions = _qall(c, sessSql, sessParams).map((r: Row): Dict => ({ ...r } as Dict));

        const projSql =
            "SELECT DISTINCT project FROM (" +
            "SELECT project FROM sessions UNION " +
            "SELECT project FROM project_leaders UNION " +
            "SELECT project FROM leases UNION " +
            "SELECT project FROM worktrees WHERE status = 'active' UNION " +
            "SELECT project FROM swarm_runs WHERE status = 'active' UNION " +
            "SELECT project FROM messages WHERE state IN ('queued','claimed','delivered')" +
            (hasTrust ? " UNION SELECT project FROM project_trust" : "") +
            ") ORDER BY project";
        projects = _qall(c, projSql).map((r: Row): string => _str(r["project"]));
        if (projFilter) {
            projects = projects.filter((p: string): boolean => p === projFilter);
        }

        let queueSql =
            "SELECT project, to_target, state, COUNT(*) AS cnt " +
            "FROM messages WHERE to_target LIKE 'queue:%' AND state IN ('queued','claimed') ";
        const qParams: SqlParam[] = [];
        if (projFilter) {
            queueSql += "AND project = ? ";
            qParams.push(projFilter);
        }
        queueSql += "GROUP BY project, to_target, state ORDER BY project, to_target";
        queues = _qall(c, queueSql, qParams).map((r: Row): Dict => ({ ...r } as Dict));

        if (hasTrust) {
            let ptSql = "SELECT project, granted_by, granted_at FROM project_trust";
            const ptParams: SqlParam[] = [];
            if (projFilter) {
                ptSql += " WHERE project = ?";
                ptParams.push(projFilter);
            }
            ptSql += " ORDER BY project";
            projectTrust = _qall(c, ptSql, ptParams).map((r: Row): Dict => ({ ...r } as Dict));
        }

        blockedSenders = recent_blocked_senders(c, {
            project: projFilter,
            since: ts - REPEAT_WINDOW_SECONDS,
        }) as unknown[];

        if (hasHealth) {
            let whSql =
                "SELECT session_id, project, transcript_path, transcript_offset, " +
                "transcript_last_chg, stalled_since, stall_alerted, error_category, " +
                "error_count, consecutive_retries, error_alerted, updated_at " +
                "FROM session_health";
            const whParams: SqlParam[] = [];
            if (projFilter) {
                whSql += " WHERE project = ?";
                whParams.push(projFilter);
            }
            whSql += " ORDER BY project, session_id";
            workerHealth = _qall(c, whSql, whParams).map((r: Row): Dict => ({ ...r } as Dict));
        }
    });

    const leaders: Record<string, Dict | null> = {};
    const swarms: Record<string, Dict> = {};
    for (const p of projects) {
        leaders[p] = get_leader_status(conn, p, ts);
        const sw = get_swarm_status(conn, { project: p }) as Dict | null;
        if (sw !== null) {
            swarms[p] = sw;
        }
    }

    const leases: Dict[] = list_leases(conn, { project: projFilter, now: ts });
    const worktrees: Dict[] = list_worktrees(conn, {
        project: projFilter,
        include_removed: false,
        now: ts,
    });
    const escalations: Dict[] = list_escalations(conn, { project: projFilter, now: ts });

    return {
        timestamp: ts,
        projects,
        leaders,
        swarms,
        sessions,
        leases,
        worktrees,
        queues,
        project_trust: projectTrust,
        blocked_senders: blockedSenders,
        escalations,
        skill_drift: find_skill_drift(),
        daemon: daemon_status(root),
        worker_health: workerHealth,
    };
}

export function format_status_text(status: Dict): string {
    // Human-readable status snapshot (mirrors watch.format_status_text).
    const lines: string[] = [];
    lines.push(`=== agent-bus status (${_fmt_ts(_int(status["timestamp"]))}) ===`);

    lines.push("\n## Project Masters");
    const projects = status["projects"] as string[];
    const leaders = (status["leaders"] ?? {}) as Record<string, Dict | null>;
    if (!Array.isArray(projects) || projects.length === 0) {
        lines.push("  (none)");
    } else {
        for (const proj of projects) {
            const ldr: Dict | null = leaders[proj] ?? null;
            if (ldr === null) {
                lines.push(`  ${proj}: (no master)`);
            } else {
                const state = ldr["alive"] ? "ALIVE" : `STALE(${_str(ldr["liveness_reason"])})`;
                const alias = ldr["holder_alias"] ? ` @${_str(ldr["holder_alias"])}` : "";
                const ckpt = ldr["checkpoint_path"] ? ` ckpt=${_str(ldr["checkpoint_path"])}` : "";
                lines.push(
                    `  ${proj}: ${_str(ldr["holder_session_id"])}${alias} ` +
                        `epoch=${_str(ldr["epoch"])} ${state} ttl=${_str(ldr["ttl_remaining"])}s${ckpt}`,
                );
            }
        }
    }

    const swarms = (status["swarms"] ?? {}) as Record<string, Dict>;
    if (Object.keys(swarms).length > 0) {
        lines.push(`\n## Active Swarms (${Object.keys(swarms).length})`);
        for (const proj of Object.keys(swarms).sort()) {
            const sw = swarms[proj] as Dict;
            const sm = sw["summary"] as Dict;
            lines.push(
                `  [${proj}] ${_str(sw["id"])} ${_py_repr(_str(sw["title"]))} ` +
                    `${_str(sm["done"])}/${_str(sm["active_total"])} done ` +
                    `(working=${_str(sm["working"])} in_review=${_str(sm["in_review"])} blocked=${_str(sm["blocked"])})`,
            );
        }
    }

    const projectTrust = (status["project_trust"] ?? []) as Dict[];
    lines.push(`\n## Project Trust (${projectTrust.length})`);
    if (projectTrust.length === 0) {
        lines.push("  (none)");
    } else {
        for (const pt of projectTrust) {
            lines.push(
                `  ${_str(pt["project"])}: trusted granted_by=${_str(pt["granted_by"])} granted_at=${_str(pt["granted_at"])}`,
            );
        }
    }

    const sessions = (status["sessions"] ?? []) as Dict[];
    lines.push(`\n## Active Sessions (${sessions.length})`);
    if (sessions.length === 0) {
        lines.push("  (none)");
    } else {
        for (const s of sessions) {
            const alias = s["alias"] ? ` @${_str(s["alias"])}` : "";
            const modelBit = s["model"] ? ` model=${_str(s["model"])}` : "";
            const desiredBit = s["desired_model"]
                ? ` desired=${_str(s["desired_model"])}#${_str(s["desired_model_gen"] ?? 0)}`
                : "";
            const quotaBit = s["quota_reason"] ? ` quota=${_str(s["quota_reason"])}` : "";
            const doingBit = s["doing"] ? ` doing="${_str(s["doing"])}"` : "";
            lines.push(
                `  [${_str(s["project"])}] ${_str(s["session_id"])}${alias} ` +
                    `role=${_str(s["role"])} mode=${_str(s["mode"])} listen=${_str(s["listen_mode"])} ` +
                    `status=${_str(s["status"])}${modelBit}${desiredBit}${quotaBit} pid=${_str(s["pid"])}${doingBit}`,
            );
        }
    }

    const leases = (status["leases"] ?? []) as Dict[];
    lines.push(`\n## Active Leases (${leases.length})`);
    if (leases.length === 0) {
        lines.push("  (none)");
    } else {
        for (const l of leases) {
            lines.push(
                `  [${_str(l["project"])}] ${_str(l["id"])} ${_str(l["kind"])}:${_str(l["pattern"])} ` +
                    `holder=${_str(l["holder_session_id"])} ttl=${_str(l["ttl_remaining"])}s`,
            );
        }
    }

    const worktrees = (status["worktrees"] ?? []) as Dict[];
    lines.push(`\n## Active Worktrees (${worktrees.length})`);
    if (worktrees.length === 0) {
        lines.push("  (none)");
    } else {
        for (const wt of worktrees) {
            const cleanStr = wt["clean"] ? "clean" : "dirty";
            lines.push(
                `  [${_str(wt["project"])}] ${_str(wt["name"])} (${_str(wt["mode"])}) ` +
                    `owner=${_str(wt["owner_session_id"])} ${cleanStr} path=${_str(wt["path"])}`,
            );
        }
    }

    const queues = (status["queues"] ?? []) as Dict[];
    lines.push(`\n## Role Queues (${queues.length})`);
    if (queues.length === 0) {
        lines.push("  (empty)");
    } else {
        for (const q of queues) {
            lines.push(`  [${_str(q["project"])}] ${_str(q["to_target"])} ${_str(q["state"])}=${_str(q["cnt"])}`);
        }
    }

    const escalations = (status["escalations"] ?? []) as Dict[];
    lines.push(`\n## Open Escalations (${escalations.length})`);
    if (escalations.length === 0) {
        lines.push("  (none)");
    } else {
        for (const e of escalations) {
            const dest = e["resolved_to"] ? _str(e["resolved_to"]) : _str(e["to_target"]);
            lines.push(
                `  [${_str(e["project"])}] ${_str(e["id"])} (${_str(e["kind"])}/${_str(e["state"])}) ` +
                    `${_str(e["from_session"])} -> ${dest}: ${_str(e["subject"])}`,
            );
        }
    }

    const drift = (status["skill_drift"] ?? []) as string[];
    const blockedSenders = (status["blocked_senders"] ?? []) as Dict[];
    const daemonInfo = (status["daemon"] ?? {}) as Dict;
    const asofNow = _int(status["timestamp"] ?? 0);
    const versionDrift = Boolean(daemonInfo["running"] && daemonInfo["version_drift"]);
    const workerHealth = (status["worker_health"] ?? []) as Dict[];
    if (drift.length > 0 || blockedSenders.length > 0 || versionDrift || workerHealth.length > 0 || daemonInfo["running"]) {
        lines.push("\n## Warnings");
        for (const p of drift) {
            lines.push(`  SKILL_DRIFT: ${p} differs from runtime SKILL.md; run ./install.sh`);
        }
        for (const b of blockedSenders) {
            lines.push(
                `  BLOCKED_SENDER: ${_str(b["sender"])} -> ${_str(b["target"])} x${_str(b["count"])} in 5m [${_str(b["project"])}]`,
            );
        }
        const lock = (daemonInfo["lock"] ?? {}) as Dict;
        if (daemonInfo["running"]) {
            lines.push(
                `  DAEMON: running pid=${_str(lock["pid"])} version=${_str(lock["version"])} ` +
                    `started_at=${_str(lock["started_at"])}`,
            );
        }
        if (versionDrift) {
            lines.push(
                "  DAEMON_VERSION_DRIFT: daemon runtime_hash differs from current " +
                    "src/agent_bus sources; restart with `agent-bus daemon start`",
            );
        }
        for (const h of workerHealth) {
            if (h["stalled_since"] !== null && h["stalled_since"] !== undefined) {
                const ago = asofNow ? asofNow - _int(h["stalled_since"]) : 0;
                lines.push(
                    `  WORKER_STALLED: ${_str(h["session_id"])} stalled ${ago}s [${_str(h["project"])}]`,
                );
            }
            if (h["error_category"] || _int(h["error_count"] ?? 0) > 0) {
                lines.push(
                    `  WORKER_LOG_ERROR: ${_str(h["session_id"])} category=${_str(h["error_category"])} ` +
                        `errors=${_str(h["error_count"])} retries=${_str(h["consecutive_retries"])} [${_str(h["project"])}]`,
                );
            }
        }
    }

    return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Live audit watch + archive
// ---------------------------------------------------------------------------

export interface WatchEventsOptions {
    root?: string | null | undefined;
    project?: string | null | undefined;
    poll_ms?: number | undefined;
    since_seq?: number | undefined;
    as_json?: boolean | undefined;
    signal?: AbortSignal | undefined;
}

function _sleepAbortable(ms: number, signal: AbortSignal | undefined): Promise<void> {
    return new Promise<void>((resolve: () => void): void => {
        if (signal?.aborted === true) {
            resolve();
            return;
        }
        const timer: NodeJS.Timeout = setTimeout((): void => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, Math.max(0, ms));
        const onAbort = (): void => {
            clearTimeout(timer);
            resolve();
        };
        signal?.addEventListener("abort", onAbort, { once: true });
    });
}

export async function watch_events(opts: WatchEventsOptions = {}): Promise<void> {
    // Stream audit_events live to stdout until aborted (Python: Ctrl-C).
    const projFilter = opts.project ? normalize_project(opts.project) : null;
    const pollMs = opts.poll_ms ?? 250;
    const asJson = opts.as_json ?? false;
    const signal = opts.signal;
    const conn = open_db(opts.root ?? null);
    let lastSeq = opts.since_seq ?? 0;
    try {
        while (signal?.aborted !== true) {
            let sql = "SELECT * FROM audit_events WHERE seq > ?";
            const params: SqlParam[] = [lastSeq];
            if (projFilter) {
                sql += " AND project = ?";
                params.push(projFilter);
            }
            sql += " ORDER BY seq ASC LIMIT 100";
            const rows = _qall(conn, sql, params);
            for (const r of rows) {
                lastSeq = _int(r["seq"]);
                if (asJson) {
                    process.stdout.write(`${JSON.stringify({ ...r })}\n`);
                } else {
                    process.stdout.write(
                        `[${_fmt_ts(_int(r["ts"]))}] #${_str(r["seq"])} [${_str(r["project"])}] ` +
                            `${_str(r["event_type"])}: ${_str(r["summary"])}\n`,
                    );
                }
            }
            await _sleepAbortable(Math.max(50, pollMs), signal);
        }
    } finally {
        conn.close();
    }
}

export interface ArchiveBusOptions {
    root?: string | null | undefined;
    dest_base?: string | null | undefined;
}

export function archive_bus(opts: ArchiveBusOptions = {}): string {
    // Safely snapshot SQLite DB (VACUUM INTO) and audit JSONL to durable local archive.
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
    const outDir = path.join(archive_dir(opts.dest_base ?? null), stamp);
    mkdirSync(outDir, { mode: 0o700, recursive: true });

    const srcConn = open_db(opts.root ?? null);
    try {
        const dstDb = path.join(outDir, "bus.db");
        srcConn.exec(`VACUUM INTO '${dstDb.replace(/'/g, "''")}'`);
        const eventsPath = path.join(outDir, "audit_events.jsonl");
        const chunks: string[] = _qall(srcConn, "SELECT * FROM audit_events ORDER BY seq ASC").map(
            (r: Row): string => `${JSON.stringify({ ...r })}\n`,
        );
        writeFileSync(eventsPath, chunks.join(""), "utf8");
    } finally {
        srcConn.close();
    }
    return outDir;
}
