/** Per-session append-only NDJSON wake spools, spool watcher, and waiter locks.
 *
 * TS port of src/agent_bus/spool.py (379L), slice 8/8. Public names mirror
 * Python 1:1; Python keyword-only `conn=` becomes a trailing options object
 * (`append_spool(sid, rec, root, { conn })`, the form leader.ts/ledger.ts use).
 *
 * shortcut: Node stdlib has no flock/kqueue (same limits messaging.ts notes).
 * Waiter locks use wx-create lockfiles (unlinked on release; Python unlinks
 * never and unlocks the flock — a crashed holder's stale lockfile is detected
 * by pid liveness in is_waiter_active). SpoolWatcher polls size/mtime with
 * uses_kqueue=false. Upgrade if a native binding ever lands.
 */

import {
    closeSync,
    existsSync,
    openSync,
    readFileSync,
    statSync,
    unlinkSync,
    utimesSync,
    writeSync,
} from "node:fs";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";

import { after_commit } from "./db.ts";
import { evaluate_sender_filter } from "./filters.ts";
import { compact_claimable } from "./firewall.ts";
import { model_matches } from "./identity.ts";
import { spool_path, waiter_lock_path } from "./paths.ts";

type Dict = Record<string, unknown>;
type Row = Record<string, SQLOutputValue>;
type SqlParam = string | number | bigint | null | Uint8Array;

function _qall(conn: DatabaseSync, sql: string, params: readonly SqlParam[] = []): Row[] {
    return conn.prepare(sql).all(...params) as Row[];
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

function _errnoCode(e: unknown): string | undefined {
    return e instanceof Error ? (e as NodeJS.ErrnoException).code : undefined;
}

function _sleepSync(seconds: number): void {
    const ms = Math.max(0, Math.floor(seconds * 1000));
    if (ms > 0) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    }
}

// Python json.dumps(..., separators=(",", ":"), sort_keys=True) with default
// ensure_ascii=True: sort keys recursively, escape non-ASCII as \uXXXX.
function _jsonString(s: string): string {
    return JSON.stringify(s).replace(/[\u0080-\uFFFF]/g, (c: string): string =>
        `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
    );
}

function _dumpsSorted(value: unknown): string {
    if (value === null) return "null";
    if (typeof value === "string") return _jsonString(value);
    if (typeof value === "number" || typeof value === "boolean") return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map((v: unknown): string => _dumpsSorted(v)).join(",")}]`;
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
// Spool append / touch
// ---------------------------------------------------------------------------

function _write_spool(session_id: string, record: Dict, root: string | null = null): string {
    const p = spool_path(session_id, root);
    const payload = `${_dumpsSorted(record)}\n`;
    const fd = openSync(p, "a", 0o600);
    try {
        writeSync(fd, payload);
    } finally {
        closeSync(fd);
    }
    return p;
}

export interface AppendSpoolOptions {
    conn?: DatabaseSync | null | undefined;
}

export function append_spool(
    session_id: string,
    record: Dict,
    root: string | null | undefined = null,
    opts: AppendSpoolOptions = {},
): string {
    const p = spool_path(session_id, root ?? null);
    const conn = opts.conn ?? null;
    if (conn !== null) {
        const recCopy: Dict = { ...record };
        after_commit(conn, (): void => {
            _write_spool(session_id, recCopy, root ?? null);
        });
        return p;
    }
    return _write_spool(session_id, record, root ?? null);
}

export interface TouchSpoolOptions {
    conn?: DatabaseSync | null | undefined;
}

export function touch_spool(
    session_id: string,
    root: string | null | undefined = null,
    opts: TouchSpoolOptions = {},
): void {
    // Bump spool mtime (triggers watchers) without appending bytes.
    const doTouch = (): void => {
        const p = spool_path(session_id, root ?? null);
        try {
            if (existsSync(p)) utimesSync(p, new Date(), new Date());
        } catch {
            // best-effort, mirrors Python spool.touch_spool
        }
    };
    const conn = opts.conn ?? null;
    if (conn !== null) {
        after_commit(conn, doTouch);
    } else {
        doTouch();
    }
}

// ---------------------------------------------------------------------------
// Waiter locks (wx-create shortcut; see header)
// ---------------------------------------------------------------------------

const _WAITER_LOCK_PATHS = new Map<number, string>();

export function acquire_waiter_lock(
    session_id: string,
    root: string | null | undefined = null,
): number | null {
    // Acquire exclusive waiter lock for an active `agent-bus wait` process.
    // Returns an open fd to hold until exit, or null if another waiter holds it.
    const p = waiter_lock_path(session_id, root ?? null);
    try {
        const fd = openSync(p, "wx", 0o600);
        try {
            writeSync(fd, `${process.pid}\n`);
        } catch {
            // pid stamping is best-effort
        }
        _WAITER_LOCK_PATHS.set(fd, p);
        return fd;
    } catch (e: unknown) {
        if (_errnoCode(e) === "EEXIST") return null;
        throw e;
    }
}

export function release_waiter_lock(fd: number | null | undefined): void {
    // Release an acquired waiter lock descriptor (shortcut: also unlinks).
    if (fd === null || fd === undefined || fd < 0) return;
    const p = _WAITER_LOCK_PATHS.get(fd);
    _WAITER_LOCK_PATHS.delete(fd);
    try {
        closeSync(fd);
    } catch {
        // already closed
    }
    if (p !== undefined) {
        try {
            unlinkSync(p);
        } catch {
            // already gone
        }
    }
}

function _pidAliveAtLeast(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (e: unknown) {
        return _errnoCode(e) === "EPERM";
    }
}

export function is_waiter_active(
    session_id: string,
    root: string | null | undefined = null,
): boolean {
    // True iff an active `agent-bus wait` holds the session's waiter lock.
    // shortcut: wx lockfile existence + stamped-pid liveness approximates
    // Python's flock probe (a crashed holder leaves a stale file behind).
    const p = waiter_lock_path(session_id, root ?? null);
    let raw: string;
    try {
        raw = readFileSync(p, "utf8");
    } catch {
        return false;
    }
    const pid = Number.parseInt(raw.trim(), 10);
    if (Number.isInteger(pid) && pid > 0) return _pidAliveAtLeast(pid);
    return true;
}

// ---------------------------------------------------------------------------
// Spool watcher (polling shortcut; uses_kqueue stays False)
// ---------------------------------------------------------------------------

export class SpoolWatcher {
    // Zero-polling kernel watcher in Python (kqueue); polling here.
    uses_kqueue = false;
    _path: string;
    _size: number;
    _mtimeMs: number;

    constructor(session_id: string, root: string | null | undefined = null) {
        this._path = spool_path(session_id, root ?? null);
        const fd = openSync(this._path, "a", 0o600);
        closeSync(fd);
        const st = statSync(this._path);
        this._size = st.size;
        this._mtimeMs = st.mtimeMs;
    }

    wait(timeout: number): [boolean, boolean] {
        // Block up to `timeout` seconds for spool activity.
        // Returns (event_fired, content_written).
        const waitS = Math.max(0.01, timeout);
        const deadline = Date.now() + waitS * 1000;
        while (Date.now() < deadline) {
            _sleepSync(Math.min(0.2, Math.max(0.01, (deadline - Date.now()) / 1000)));
            let st: ReturnType<typeof statSync>;
            try {
                st = statSync(this._path);
            } catch {
                return [true, true];
            }
            if (st.size !== this._size || st.mtimeMs !== this._mtimeMs) {
                const written = st.size > this._size;
                this._size = st.size;
                this._mtimeMs = st.mtimeMs;
                return [true, written];
            }
        }
        return [false, false];
    }

    close(): void {
        this.uses_kqueue = false;
    }
}

// ---------------------------------------------------------------------------
// Spool reads + wake records
// ---------------------------------------------------------------------------

export function read_spool_since(
    session_id: string,
    offset: number = 0,
    root: string | null | undefined = null,
): [Array<Record<string, unknown>>, number] {
    const p = spool_path(session_id, root ?? null);
    let size: number;
    try {
        size = statSync(p).size;
    } catch {
        return [[], 0];
    }
    let off = offset;
    if (size < off) off = 0;
    if (size === off) return [[], off];

    const buf: Buffer = readFileSync(p);
    const raw: Buffer = buf.subarray(off);
    const lastNl = raw.lastIndexOf(0x0a);
    if (lastNl === -1) return [[], off];

    const consumed: Buffer = raw.subarray(0, lastNl + 1);
    const newOffset = off + consumed.length;
    const records: Array<Record<string, unknown>> = [];
    for (const line of consumed.toString("utf8").split("\n")) {
        const t = line.trim();
        if (!t) continue;
        try {
            const obj: unknown = JSON.parse(t) as unknown;
            if (typeof obj === "object" && obj !== null && !Array.isArray(obj)) {
                records.push(obj as Record<string, unknown>);
            }
        } catch {
            continue;
        }
    }
    return [records, newOffset];
}

export function build_wake_record(msg: Dict, target_type: string): Dict {
    return {
        id: msg["id"],
        thread_id: msg["thread_id"],
        kind: msg["kind"],
        priority: msg["priority"],
        interrupt: msg["priority"] === "urgent",
        project: msg["project"],
        from_session: msg["from_session"],
        to_target: msg["to_target"],
        subject: msg["subject"],
        created_at: msg["created_at"],
        target_type,
    };
}

export function emit_spool_notifications(
    conn: DatabaseSync,
    msg: Dict,
    target_type: string,
    target_info: Dict,
    root: string | null | undefined = null,
): string[] {
    // Write wake records to recipient spool(s). Never pushes `low` priority messages.
    if (msg["priority"] === "low") return [];

    const notified: string[] = [];
    const rec = build_wake_record(msg, target_type);
    const senderVerified = _int(msg["sender_verified"]) === 1;
    const project = _strOrNull(msg["project"]);
    const createdAt = _int(msg["created_at"] ?? 0);
    const fromSession = _str(msg["from_session"]);

    const allowed = (recipient: string): boolean =>
        evaluate_sender_filter(conn, {
            recipient_session: recipient,
            sender_session: fromSession,
            sender_verified: senderVerified,
            project,
            now: createdAt,
        }).action === "allow";

    if (target_type === "direct" || target_type === "alias") {
        const recipient = _strOrNull(msg["resolved_to"]);
        if (recipient !== null && recipient !== "" && allowed(recipient)) {
            append_spool(recipient, rec, root ?? null, { conn });
            notified.push(recipient);
        }
        return notified;
    }

    if (target_type === "board") {
        const recipientsRaw: unknown = target_info["recipients"];
        const recipients: string[] = Array.isArray(recipientsRaw)
            ? recipientsRaw.map((x: unknown): string => String(x))
            : [];
        for (const sid of recipients) {
            if (sid !== fromSession && allowed(sid)) {
                append_spool(sid, rec, root ?? null, { conn });
                notified.push(sid);
            }
        }
        return notified;
    }

    if (target_type === "queue") {
        const qHarness = _str(target_info["harness"]);
        const qRole = _str(target_info["role"]);
        const reqModel = _strOrNull(msg["required_model"]);
        const rows = _qall(
            conn,
            "SELECT session_id, harness, role, mode, listen_mode, status, model " +
                "FROM sessions WHERE project = ? AND status NOT IN ('offline','stopped','paused_quota') " +
                "AND session_id != ?",
            [_strOrNull(msg["project"]), fromSession],
        );
        for (const row of rows) {
            if (qHarness !== "any" && _str(row["harness"]) !== qHarness) continue;
            const rowRole = _str(row["role"]);
            if (rowRole !== qRole && rowRole !== "any") continue;
            if (!model_matches(_strOrNull(row["model"]), reqModel)) continue;
            if (!compact_claimable(msg["compact_after"] ?? null, _str(row["harness"]))) continue;
            if (_str(row["mode"]) === "subagent-host" || _str(row["listen_mode"]) !== "off") {
                const sid = _str(row["session_id"]);
                if (!allowed(sid)) continue;
                append_spool(sid, rec, root ?? null, { conn });
                notified.push(sid);
            }
        }
        return notified;
    }

    if (target_type === "project") {
        const rows = _qall(
            conn,
            "SELECT session_id FROM sessions " +
                "WHERE project = ? AND status NOT IN ('offline','stopped') AND session_id != ?",
            [_strOrNull(msg["project"]), fromSession],
        );
        for (const row of rows) {
            const sid = _str(row["session_id"]);
            if (!allowed(sid)) continue;
            append_spool(sid, rec, root ?? null, { conn });
            notified.push(sid);
        }
        return notified;
    }

    return notified;
}
