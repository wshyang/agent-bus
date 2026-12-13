/** Optional sidecar daemon: single-instance lock, sweep loop, daemon_requests drain.
 *
 * TS port of src/agent_bus/daemon.py (619L), slice 8/8. No network, no socket:
 * coordination is the daemon.lock file plus the daemon_requests table in
 * bus.db. Serverless CLI operation is unchanged when the daemon is off.
 * daemon.lock payload format is byte-identical to Python (sorted compact
 * JSON: pid, pid_start, version, runtime_hash, started_at, flags).
 *
 * shortcut: Node stdlib has no flock, so acquire_lock approximates Python's
 * flock with a stale-pid liveness check (existing lock pid alive -> refuse)
 * while keeping the file open like Python. Upgrade if a native binding lands.
 * runtime_hash hashes the TS sources (port/src/*.ts) instead of .py files so
 * version_drift detects TS source changes under the TS runtime.
 *
 * Housekeeping entry points (HousekeepingError, start_reap_peer, advance
 * kills, prune worktree/targets) are canonical in ./housekeeping.ts;
 * liveness/tombstone primitives come from ./liveness.ts / ./tombstone.ts.
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
    closeSync,
    existsSync,
    openSync,
    readFileSync,
    readdirSync,
    unlinkSync,
    writeFileSync,
} from "node:fs";
import path from "node:path";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { fileURLToPath } from "node:url";

import { gen_id, immediate_tx, open_db, record_audit } from "./db.ts";
import {
    DAEMON_ACTOR,
    DEFAULT_TRANSCRIPT_IDLE_TTL,
    DEFAULT_WORKTREE_IDLE_TTL,
    probe_worker_health,
} from "./health.ts";
import {
    advance_pending_kills as _hk_advance_pending_kills,
    HousekeepingError,
    prune_targets_request,
    prune_worktree,
    start_reap_peer,
} from "./housekeeping.ts";
import type { CommFn, PidStartFn, RmtreeFn, SignalFn } from "./housekeeping.ts";
import { pid_start_time } from "./identity.ts";
import { is_pid_alive, reap_stale } from "./liveness.ts";
import { SessionStores, tombstone_dead_sessions } from "./tombstone.ts";

export { HousekeepingError };
export type { CommFn, PidStartFn, RmtreeFn, SignalFn };
import { send_message } from "./messaging.ts";
import { emit_stall_nudges } from "./monitor.ts";
import { bus_root, daemon_lock_path, ensure_root, normalize_project } from "./paths.ts";
import { _require_human_only } from "./trust.ts";

export const VERSION = "0.2.0";
export const DAEMON_REQUEST_PRUNE_AFTER = 604800; // 7 days
const _DEFAULT_SWEEP_INTERVAL = 15;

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
    return Number(conn.prepare(sql).run(...params).changes);
}

function _str(v: unknown): string {
    return v === null || v === undefined ? "" : String(v);
}

function _strOrNull(v: unknown): string | null {
    return v === null || v === undefined ? null : String(v);
}

function _int(v: unknown): number {
    if (typeof v === "bigint") return Number(v);
    const n = Number(v ?? 0);
    return Number.isFinite(n) ? Math.trunc(n) : 0;
}

function _nowTs(now: number | null | undefined): number {
    return now === null || now === undefined ? Math.floor(Date.now() / 1000) : now;
}

function _sleepSync(seconds: number): void {
    const ms = Math.max(0, Math.floor(seconds * 1000));
    if (ms > 0) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    }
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

// Python json.dumps(..., separators=(",", ":"), sort_keys=True), ensure_ascii.
function _jsonString(s: string): string {
    return JSON.stringify(s).replace(/[\u0080-\uFFFF]/g, (c: string): string =>
        `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
    );
}

function _dumpsSorted(value: unknown): string {
    if (value === null) return "null";
    if (typeof value === "string") return _jsonString(value);
    if (typeof value === "number" || typeof value === "boolean") return JSON.stringify(value);
    if (Array.isArray(value)) {
        return `[${value.map((v: unknown): string => _dumpsSorted(v)).join(",")}]`;
    }
    if (typeof value === "object") {
        const obj = value as Record<string, unknown>;
        const keys = Object.keys(obj)
            .filter((k: string): boolean => obj[k] !== undefined)
            .sort();
        const parts = keys.map(
            (k: string): string => `${_jsonString(k)}:${_dumpsSorted(obj[k])}`,
        );
        return `{${parts.join(",")}}`;
    }
    throw new TypeError(`Object of type ${typeof value} is not JSON serializable`);
}

// ---------------------------------------------------------------------------
// Seam types (Python test seams signal_fn/pid_start_fn/comm_fn/rmtree_fn)
// ---------------------------------------------------------------------------

export type SweepFn = (conn: DatabaseSync, ts: number, root: string | null) => Dict;

// ---------------------------------------------------------------------------
// runtime hash + lockfile
// ---------------------------------------------------------------------------

function _portRoot(): string {
    return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
}

export function runtime_hash(src_dir: string | null = null): string {
    // SHA-256 over sorted (relpath, bytes) of the runtime sources + bin/agent-bus.
    const portRoot: string = _portRoot();
    const repoRoot: string = path.resolve(portRoot, "..");
    const src: string = src_dir ?? path.join(portRoot, "src");
    const h = createHash("sha256");
    h.update("");
    const targets: string[] = existsSync(src)
        ? readdirSync(src)
              .filter((n: string): boolean => n.endsWith(".ts"))
              .sort()
              .map((n: string): string => path.join(src, n))
        : [];
    const binPath: string = path.join(repoRoot, "bin/agent-bus");
    if (existsSync(binPath)) targets.push(binPath);
    for (const p of targets) {
        let rel: string;
        const relToRoot: string = path.relative(repoRoot, p);
        if (!relToRoot.startsWith("..") && !path.isAbsolute(relToRoot)) {
            rel = relToRoot;
        } else {
            rel = path.basename(p);
        }
        h.update(rel);
        h.update("\0");
        h.update(readFileSync(p));
        h.update("\0");
    }
    return h.digest("hex");
}

let _LOCK_FD: { fd: number } | null = null;

function _lock_payload(flags: Dict): Dict {
    return {
        flags,
        pid: process.pid,
        pid_start: pid_start_time(process.pid) ?? "unknown",
        runtime_hash: runtime_hash(),
        started_at: _nowTs(null),
        version: VERSION,
    };
}

export function read_lock_info(root: string | null = null): Dict | null {
    try {
        const p: string = daemon_lock_path(root ?? null);
        if (!existsSync(p)) return null;
        const data: unknown = JSON.parse(readFileSync(p, "utf8")) as unknown;
        if (typeof data === "object" && data !== null && !Array.isArray(data)) {
            return data as Dict;
        }
        return null;
    } catch {
        return null;
    }
}

export function daemon_status(root: string | null = null): Dict {
    // Read lockfile + pid liveness (no daemon RPC needed).
    const info: Dict | null = read_lock_info(root ?? null);
    if (info === null) return { running: false, reason: "no_lockfile" };
    let alive = false;
    try {
        alive = is_pid_alive(_int(info["pid"] ?? 0), _str(info["pid_start"] ?? "unknown"));
    } catch {
        alive = false;
    }
    const out: Dict = { running: alive, lock: info };
    if (alive) {
        out["version_drift"] = _str(info["runtime_hash"] ?? "") !== runtime_hash();
    } else {
        out["reason"] = "stale_lock";
    }
    return out;
}

export function acquire_lock(root: string | null = null, flags: Dict = {}): boolean {
    // Exclusive lock approximated by the stale-pid check (see header shortcut).
    // True iff this process now holds it.
    if (_LOCK_FD !== null) return false; // this process already holds the lock (flock semantics)
    ensure_root(root ?? null);
    const p: string = daemon_lock_path(root ?? null);
    const fd: number = openSync(p, "a+", 0o600);
    const existing: Dict | null = read_lock_info(root ?? null);
    if (
        existing !== null &&
        _int(existing["pid"] ?? 0) !== process.pid &&
        is_pid_alive(_int(existing["pid"] ?? 0), _str(existing["pid_start"] ?? "unknown"))
    ) {
        closeSync(fd);
        return false;
    }
    _LOCK_FD = { fd };
    const payload: Dict = _lock_payload(flags);
    writeFileSync(p, _dumpsSorted(payload), "utf8");
    return true;
}

export function release_lock(root: string | null = null): void {
    if (_LOCK_FD !== null) {
        try {
            closeSync(_LOCK_FD.fd);
        } catch {
            // already closed
        }
        _LOCK_FD = null;
    }
    try {
        unlinkSync(daemon_lock_path(root ?? null));
    } catch {
        // missing_ok equivalent
    }
}

function _bin_agent_bus(): string {
    return path.join(_portRoot(), "src", "cli.ts");
}

// ---------------------------------------------------------------------------
// start / stop / launchd
// ---------------------------------------------------------------------------

export interface StartDaemonOptions {
    actor_session: string;
    foreground?: boolean | undefined;
    sweep_interval?: number | undefined;
    worktree_idle_ttl?: number | undefined;
    transcript_idle_ttl?: number | undefined;
    probe_logs?: boolean | undefined;
    allow_leader_reap?: boolean | undefined;
    allow_leader_cleanup?: boolean | undefined;
    reap_grace_seconds?: number | undefined;
    stale_target_hours?: number | undefined;
    now?: number | null | undefined;
    root?: string | null | undefined;
    signal?: AbortSignal | undefined;
}

export async function start_daemon(opts: StartDaemonOptions): Promise<Dict> {
    // Human-only start. Background mode self-invokes `agent-bus daemon start --foreground`.
    _require_human_only(opts.actor_session);
    const ts: number = _nowTs(opts.now);
    const root: string | null = opts.root ?? null;
    const sweepInterval: number = _int(opts.sweep_interval ?? _DEFAULT_SWEEP_INTERVAL);
    const worktreeIdleTtl: number = _int(opts.worktree_idle_ttl ?? DEFAULT_WORKTREE_IDLE_TTL);
    const transcriptIdleTtl: number = _int(
        opts.transcript_idle_ttl ?? DEFAULT_TRANSCRIPT_IDLE_TTL,
    );
    const probeLogs: boolean = opts.probe_logs ?? true;
    const allowLeaderReap: boolean = opts.allow_leader_reap ?? false;
    const allowLeaderCleanup: boolean = opts.allow_leader_cleanup ?? false;
    const reapGraceSeconds: number = _int(opts.reap_grace_seconds ?? 10);
    const staleTargetHours: number = _int(opts.stale_target_hours ?? 24);

    if (!(opts.foreground ?? false)) {
        const st0: Dict = daemon_status(root);
        if (st0["running"] === true) {
            return { started: false, already_running: true, status: st0["lock"] ?? null };
        }
        const argv: string[] = [
            _bin_agent_bus(),
            "daemon",
            "start",
            "--foreground",
            "--sweep-interval",
            String(sweepInterval),
            "--worktree-idle-ttl",
            String(worktreeIdleTtl),
            "--transcript-idle-ttl",
            String(transcriptIdleTtl),
        ];
        if (!probeLogs) argv.push("--no-probe-logs");
        if (allowLeaderReap) argv.push("--allow-leader-reap");
        if (allowLeaderCleanup) argv.push("--allow-leader-cleanup");
        argv.push("--reap-grace-seconds", String(reapGraceSeconds));
        argv.push("--stale-target-hours", String(staleTargetHours));
        const env: NodeJS.ProcessEnv = { ...process.env };
        if (root !== null) env["AGENT_BUS_DIR"] = root;
        // shortcut: argv mirrors Python [sys.executable, bin, ...] with the
        // current node as interpreter; the bin entrypoint routes to the TS
        // core at integration (design AGENT_BUS_CORE selector).
        const child = spawn(process.execPath, argv, {
            detached: true,
            stdio: "ignore",
            env,
        });
        child.unref();
        let exited = false;
        let exitCode: number | null = null;
        child.on("exit", (code: number | null): void => {
            exited = true;
            exitCode = code;
        });
        // Poll briefly for the child lockfile (single-instance is the truth).
        const deadline: number = Date.now() + 3000;
        while (Date.now() < deadline) {
            const st: Dict = daemon_status(root);
            if (st["running"] === true) {
                const lock: Dict =
                    typeof st["lock"] === "object" && st["lock"] !== null
                        ? (st["lock"] as Dict)
                        : {};
                return { started: true, background: true, pid: lock["pid"] ?? null };
            }
            if (exited) {
                return { started: false, background: true, exit_code: exitCode };
            }
            await _sleepAbortable(50, opts.signal);
        }
        return {
            started: false,
            background: true,
            pid: child.pid ?? null,
            reason: "lock_timeout",
        };
    }

    const flags: Dict = {
        sweep_interval: sweepInterval,
        worktree_idle_ttl: worktreeIdleTtl,
        transcript_idle_ttl: transcriptIdleTtl,
        probe_logs: probeLogs,
        allow_leader_reap: allowLeaderReap,
        allow_leader_cleanup: allowLeaderCleanup,
        reap_grace_seconds: reapGraceSeconds,
        stale_target_hours: staleTargetHours,
    };
    if (!acquire_lock(root, flags)) {
        const st: Dict = daemon_status(root);
        return { started: false, already_running: true, status: st["lock"] ?? null };
    }
    try {
        await run_sweep_loop({
            sweep_interval: sweepInterval,
            worktree_idle_ttl: worktreeIdleTtl,
            transcript_idle_ttl: transcriptIdleTtl,
            probe_logs: probeLogs,
            allow_leader_reap: allowLeaderReap,
            allow_leader_cleanup: allowLeaderCleanup,
            reap_grace_seconds: reapGraceSeconds,
            stale_target_hours: staleTargetHours,
            root,
            signal: opts.signal,
        });
    } finally {
        release_lock(root);
    }
    return { started: true, foreground: true, stopped_at: ts };
}

export interface StopDaemonOptions {
    actor_session: string;
    root?: string | null | undefined;
}

export function stop_daemon(opts: StopDaemonOptions): Dict {
    // Human-only stop: SIGTERM the pid recorded in the lockfile (pid+start verified).
    _require_human_only(opts.actor_session);
    const root: string | null = opts.root ?? null;
    const info: Dict | null = read_lock_info(root);
    if (info === null) return { stopped: false, reason: "no_lockfile" };
    const pid: number = _int(info["pid"] ?? 0);
    const storedStart: string = _str(info["pid_start"] ?? "unknown");
    if (!is_pid_alive(pid, storedStart)) {
        try {
            unlinkSync(daemon_lock_path(root));
        } catch {
            // already gone
        }
        return { stopped: false, reason: "stale_lock", pid };
    }
    process.kill(pid, "SIGTERM");
    const deadline: number = Date.now() + 3000;
    while (Date.now() < deadline && is_pid_alive(pid, storedStart)) {
        _sleepSync(0.05);
    }
    return { stopped: true, pid };
}

export function launchd_plist(root: string | null = null): string {
    // Stdout-only macOS launchd plist; never embeds --allow-leader-* style flags.
    const bus: string = bus_root(root ?? null);
    return (
        '<?xml version="1.0" encoding="UTF-8"?>\n' +
        '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" ' +
        '"http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
        '<plist version="1.0">\n<dict>\n' +
        "  <key>Label</key><string>com.agent-bus.daemon</string>\n" +
        "  <key>ProgramArguments</key>\n  <array>\n" +
        `    <string>${process.execPath}</string>\n` +
        `    <string>${_bin_agent_bus()}</string>\n` +
        "    <string>daemon</string>\n" +
        "    <string>start</string>\n" +
        "    <string>--foreground</string>\n" +
        "  </array>\n" +
        "  <key>EnvironmentVariables</key><dict>\n" +
        `    <key>AGENT_BUS_DIR</key><string>${bus}</string>\n` +
        "  </dict>\n" +
        "  <key>RunAtLoad</key><true/>\n" +
        "  <key>KeepAlive</key><true/>\n" +
        "</dict>\n</plist>\n"
    );
}

// ---------------------------------------------------------------------------
// daemon_requests queue
// ---------------------------------------------------------------------------

export interface EnqueueRequestOptions {
    project: string;
    requester_session: string;
    action: string;
    payload?: Dict | null | undefined;
    leader_epoch?: number | null | undefined;
    now?: number | null | undefined;
    root?: string | null | undefined;
}

export function enqueue_request(conn: DatabaseSync, opts: EnqueueRequestOptions): Dict {
    const ts: number = _nowTs(opts.now);
    const rid: string = gen_id("dreq");
    const project: string = normalize_project(opts.project);
    immediate_tx(conn, (c: DatabaseSync): void => {
        _run(
            c,
            "INSERT INTO daemon_requests(id, project, requester_session, leader_epoch, action, " +
                "payload_json, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'queued', ?)",
            [
                rid,
                project,
                opts.requester_session,
                opts.leader_epoch ?? null,
                opts.action,
                _dumpsSorted(opts.payload ?? {}),
                ts,
            ],
        );
        record_audit(
            c,
            project,
            "daemon.request_queued",
            opts.requester_session,
            `daemon request ${rid} action=${opts.action} queued`,
            { request_id: rid, action: opts.action },
            ts,
        );
    });
    return { request_id: rid, status: "queued" };
}

function _claim_next(conn: DatabaseSync): Dict | null {
    const row = _q1(
        conn,
        "SELECT * FROM daemon_requests WHERE status = 'queued' ORDER BY created_at, id LIMIT 1",
    );
    if (row === undefined) return null;
    const changed: number = _run(
        conn,
        "UPDATE daemon_requests SET status = 'running' WHERE id = ? AND status = 'queued'",
        [_str(row["id"])],
    );
    if (changed !== 1) return null;
    const claimed = _q1(conn, "SELECT * FROM daemon_requests WHERE id = ?", [_str(row["id"])]);
    return claimed === undefined ? null : ({ ...claimed } as Dict);
}

function _finish_request(
    conn: DatabaseSync,
    opts: {
        request_id: string;
        status: string;
        result?: Dict | null | undefined;
        error_code?: string | null | undefined;
        error_message?: string | null | undefined;
        ts: number;
    },
): void {
    _run(
        conn,
        "UPDATE daemon_requests SET status = ?, result_json = ?, error_code = ?, " +
            "error_message = ?, completed_at = ? WHERE id = ?",
        [
            opts.status,
            opts.result !== null && opts.result !== undefined
                ? _dumpsSorted(opts.result)
                : null,
            opts.error_code ?? null,
            opts.error_message ?? null,
            opts.ts,
            opts.request_id,
        ],
    );
}

function _notify_requester(
    conn: DatabaseSync,
    opts: { req: Dict; status: string; result: Dict | null; ts: number; root: string | null },
): void {
    const req: Dict = opts.req;
    const body: string =
        `daemon request ${_str(req["id"])} action=${_str(req["action"])} -> ${opts.status} ` +
        `result=${_dumpsSorted(opts.result ?? {}).slice(0, 512)}`;
    immediate_tx(conn, (c: DatabaseSync): void => {
        send_message(c, {
            from_session: DAEMON_ACTOR,
            to_target: _str(req["requester_session"]),
            kind: "notice",
            priority: "normal",
            subject: `daemon request ${_str(req["id"])}: ${opts.status}`.slice(0, 160),
            body: body.slice(0, 4096),
            project: _str(req["project"]),
            caller_verified: null,
            allow_offline: true,
            now: opts.ts,
            root: opts.root,
        });
    });
}

function _req_with_payload(req: Dict): Dict {
    let payload: Dict = {};
    try {
        const parsed: unknown = JSON.parse(_str(req["payload_json"] ?? "{}")) as unknown;
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
            payload = parsed as Dict;
        }
    } catch {
        payload = {};
    }
    return { ...req, payload };
}

function _finish_and_notify(
    conn: DatabaseSync,
    opts: {
        req: Dict;
        status: string;
        result: Dict;
        error_code: string | null;
        error_message: string | null;
        ts: number;
        root: string | null;
    },
): void {
    immediate_tx(conn, (c: DatabaseSync): void => {
        _finish_request(c, {
            request_id: _str(opts.req["id"]),
            status: opts.status,
            result: opts.result,
            error_code: opts.error_code,
            error_message: opts.error_message,
            ts: opts.ts,
        });
        record_audit(
            c,
            _str(opts.req["project"]),
            "daemon.request_finished",
            DAEMON_ACTOR,
            `daemon request ${_str(opts.req["id"])} action=${_str(opts.req["action"])} -> ${opts.status}`,
            { request_id: _str(opts.req["id"]), status: opts.status },
            opts.ts,
        );
    });
    try {
        _notify_requester(conn, {
            req: opts.req,
            status: opts.status,
            result: opts.result,
            ts: opts.ts,
            root: opts.root,
        });
    } catch {
        // best-effort notification, mirrors Python
    }
}

// ---------------------------------------------------------------------------
// advance / drain / prune / sweep loop (daemon.py proper)
// ---------------------------------------------------------------------------

export interface AdvancePendingKillsOptions {
    now?: number | null | undefined;
    root?: string | null | undefined;
    signal_fn?: SignalFn | undefined;
    pid_start_fn?: PidStartFn | undefined;
    comm_fn?: CommFn | undefined;
}

export function advance_pending_kills(
    conn: DatabaseSync,
    pending_kills: Array<Dict>,
    opts: AdvancePendingKillsOptions = {},
): Array<Dict> {
    // Due SIGKILL decisions; each outcome finishes + notifies its reap_peer request.
    const ts: number = _nowTs(opts.now);
    const outcomes: Array<Dict> = _hk_advance_pending_kills(conn, pending_kills, {
        now: ts,
        signal_fn: opts.signal_fn,
        pid_start_fn: opts.pid_start_fn,
        comm_fn: opts.comm_fn,
    });
    for (const out of outcomes) {
        const outReq: unknown = out["req"];
        _finish_and_notify(conn, {
            req:
                typeof outReq === "object" && outReq !== null && !Array.isArray(outReq)
                    ? (outReq as Dict)
                    : {},
            status: _str(out["status"]),
            result:
                typeof out["result"] === "object" && out["result"] !== null
                    ? (out["result"] as Dict)
                    : {},
            error_code: _strOrNull(out["error_code"]),
            error_message: _strOrNull(out["error_message"]),
            ts,
            root: opts.root ?? null,
        });
    }
    return outcomes;
}

export interface DrainRequestsOptions {
    now?: number | null | undefined;
    root?: string | null | undefined;
    sweep_fn?: SweepFn | undefined;
    allow_leader_reap?: boolean | undefined;
    allow_leader_cleanup?: boolean | undefined;
    reap_grace_seconds?: number | undefined;
    stale_target_hours?: number | undefined;
    pending_kills?: Array<Dict> | null | undefined;
    signal_fn?: SignalFn | undefined;
    pid_start_fn?: PidStartFn | undefined;
    comm_fn?: CommFn | undefined;
    rmtree_fn?: RmtreeFn | undefined;
}

export function drain_requests(conn: DatabaseSync, opts: DrainRequestsOptions = {}): Dict {
    // Atomically claim queued daemon_requests and execute them (sweep + housekeeping).
    const ts: number = _nowTs(opts.now);
    const root: string | null = opts.root ?? null;
    let handled = 0;
    for (;;) {
        let req: Dict | null = null;
        immediate_tx(conn, (c: DatabaseSync): void => {
            req = _claim_next(c);
        });
        if (req === null) break;
        handled += 1;
        let result: Dict = {};
        let status = "done";
        let errorCode: string | null = null;
        let errorMessage: string | null = null;
        let pending = false;
        try {
            const action: string = _str(req["action"]);
            const fullReq: Dict = _req_with_payload(req);
            if (action === "sweep") {
                result =
                    opts.sweep_fn !== undefined
                        ? opts.sweep_fn(conn, ts, root)
                        : sweep_once(conn, { now: ts, root });
            } else if (action === "reap_peer") {
                result = start_reap_peer(conn, fullReq, {
                    pending_kills: opts.pending_kills ?? [],
                    policy_ok: opts.allow_leader_reap ?? false,
                    grace_seconds: _int(opts.reap_grace_seconds ?? 10),
                    now: ts,
                    signal_fn: opts.signal_fn,
                    pid_start_fn: opts.pid_start_fn,
                    comm_fn: opts.comm_fn,
                });
                pending = result["pending_kill"] === true;
            } else if (action === "prune_worktree") {
                result = prune_worktree(conn, fullReq, {
                    policy_ok: opts.allow_leader_cleanup ?? false,
                    now: ts,
                });
            } else if (action === "prune_targets") {
                result = { ...prune_targets_request(conn, fullReq, {
                    policy_ok: opts.allow_leader_cleanup ?? false,
                    stale_hours: _int(opts.stale_target_hours ?? 24),
                    now: ts,
                    rmtree_fn: opts.rmtree_fn,
                }) };
            } else {
                status = "rejected";
                errorCode = "UNSUPPORTED_ACTION";
                errorMessage = `action ${JSON.stringify(action)} is not supported by daemon`;
            }
        } catch (e: unknown) {
            if (e instanceof HousekeepingError) {
                status = "rejected";
                errorCode = e.code;
                errorMessage = e.message.slice(0, 512);
                result = {};
            } else {
                status = "failed";
                errorCode = e instanceof Error ? e.name : "Error";
                errorMessage = (e instanceof Error ? e.message : String(e)).slice(0, 512);
                result = {};
            }
        }
        if (pending) {
            // SIGTERM sent; request stays 'running' until advance_pending_kills decides SIGKILL.
            continue;
        }
        _finish_and_notify(conn, {
            req,
            status,
            result,
            error_code: errorCode,
            error_message: errorMessage,
            ts,
            root,
        });
    }
    return { handled };
}

export interface PruneCompletedRequestsOptions {
    now?: number | null | undefined;
}

export function prune_completed_requests(
    conn: DatabaseSync,
    opts: PruneCompletedRequestsOptions = {},
): number {
    const ts: number = _nowTs(opts.now);
    const cutoff: number = ts - DAEMON_REQUEST_PRUNE_AFTER;
    let deleted = 0;
    immediate_tx(conn, (c: DatabaseSync): void => {
        deleted = _run(
            c,
            "DELETE FROM daemon_requests WHERE status IN ('done','rejected','failed') " +
                "AND completed_at IS NOT NULL AND completed_at < ?",
            [cutoff],
        );
    });
    return deleted;
}

export interface SweepOnceOptions {
    worktree_idle_ttl?: number | undefined;
    transcript_idle_ttl?: number | undefined;
    probe_logs?: boolean | undefined;
    now?: number | null | undefined;
    root?: string | null | undefined;
}

export function sweep_once(conn: DatabaseSync, opts: SweepOnceOptions = {}): Dict {
    const ts: number = _nowTs(opts.now);
    const root: string | null = opts.root ?? null;
    let reapCounts: Dict = {};
    immediate_tx(conn, (c: DatabaseSync): void => {
        const counts = reap_stale(c, ts);
        reapCounts = { ...counts } as Dict;
    });
    const tombstoned: string[] = tombstone_dead_sessions(conn, {
        stores: SessionStores.from_env(),
        now: ts,
    });
    const nudges: Record<string, Dict> = {};
    let projects: string[] = [];
    try {
        projects = _qall(
            conn,
            "SELECT DISTINCT project FROM sessions WHERE status NOT IN ('offline','stopped')",
        ).map((r: Row): string => _str(r["project"]));
    } catch {
        projects = [];
    }
    for (const proj of projects) {
        try {
            nudges[proj] = emit_stall_nudges(conn, {
                actor_session: DAEMON_ACTOR,
                project: proj,
                now: ts,
                root,
            });
        } catch (e: unknown) {
            const name: string = e instanceof Error ? e.name : "Error";
            const msg: string = e instanceof Error ? e.message : String(e);
            nudges[proj] = { error: `${name}: ${msg}`.slice(0, 256) };
        }
    }
    const health: Dict = probe_worker_health(conn, {
        worktree_idle_ttl: opts.worktree_idle_ttl ?? DEFAULT_WORKTREE_IDLE_TTL,
        transcript_idle_ttl: opts.transcript_idle_ttl ?? DEFAULT_TRANSCRIPT_IDLE_TTL,
        probe_logs: opts.probe_logs ?? true,
        now: ts,
        root,
    });
    const nudgeSummary: Record<string, string> = {};
    for (const [p, v] of Object.entries(nudges)) {
        nudgeSummary[p] = "error" in v ? "error" : "ok";
    }
    return {
        reaped: reapCounts,
        tombstoned,
        nudges: nudgeSummary,
        health,
    };
}

export interface RunSweepLoopOptions {
    sweep_interval?: number | undefined;
    worktree_idle_ttl?: number | undefined;
    transcript_idle_ttl?: number | undefined;
    probe_logs?: boolean | undefined;
    allow_leader_reap?: boolean | undefined;
    allow_leader_cleanup?: boolean | undefined;
    reap_grace_seconds?: number | undefined;
    stale_target_hours?: number | undefined;
    now?: number | null | undefined;
    root?: string | null | undefined;
    signal?: AbortSignal | undefined;
}

export async function run_sweep_loop(opts: RunSweepLoopOptions = {}): Promise<void> {
    const root: string | null = opts.root ?? null;
    const conn: DatabaseSync = open_db(root);
    const pendingKills: Array<Dict> = [];
    try {
        while (opts.signal?.aborted !== true) {
            const ts: number = _nowTs(null);
            advance_pending_kills(conn, pendingKills, { now: ts, root });
            sweep_once(conn, {
                worktree_idle_ttl: opts.worktree_idle_ttl ?? DEFAULT_WORKTREE_IDLE_TTL,
                transcript_idle_ttl: opts.transcript_idle_ttl ?? DEFAULT_TRANSCRIPT_IDLE_TTL,
                probe_logs: opts.probe_logs ?? true,
                now: ts,
                root,
            });
            drain_requests(conn, {
                now: ts,
                root,
                allow_leader_reap: opts.allow_leader_reap ?? false,
                allow_leader_cleanup: opts.allow_leader_cleanup ?? false,
                reap_grace_seconds: opts.reap_grace_seconds ?? 10,
                stale_target_hours: opts.stale_target_hours ?? 24,
                pending_kills: pendingKills,
            });
            prune_completed_requests(conn, { now: ts });
            await _sleepAbortable(
                Math.max(1, _int(opts.sweep_interval ?? _DEFAULT_SWEEP_INTERVAL)) * 1000,
                opts.signal,
            );
        }
    } finally {
        conn.close();
    }
}
