/** Tombstone bus Sessions whose harness session no longer exists on disk.
 *
 * TS port of src/agent_bus/tombstone.py (172L). Public names mirror Python 1:1;
 * SessionStores construction takes one options object (wave-1 health.ts mirror
 * shape, which daemon.ts already imports against). Read-only on harness
 * stores: we list directory names and open the opencode DB read-only.
 * Lookup is tri-state; only a readable store that lacks the id ("missing")
 * retires a Session.
 */

import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SQLOutputValue } from "node:sqlite";

import { immediate_tx, record_audit } from "./db.ts";

export type FileState = "present" | "missing" | "unknown";

// Index value meaning "store not readable" (Python _UNKNOWN). TS: null.

type Row = Record<string, SQLOutputValue>;
type SqlParam = string | number | bigint | null | Uint8Array;

function _q1(
    conn: DatabaseSync,
    sql: string,
    params: readonly SqlParam[] = [],
): Row | undefined {
    return conn.prepare(sql).get(...params) as Row | undefined;
}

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

export interface SessionStoresOptions {
    claude_dir?: string | null | undefined;
    pi_dir?: string | null | undefined;
    agy_dirs?: readonly string[] | undefined;
    opencode_db?: string | null | undefined;
}

export class SessionStores {
    // Where each harness keeps its sessions. A null store means "cannot tell" (unknown).
    claude_dir: string | null;
    pi_dir: string | null;
    agy_dirs: readonly string[];
    opencode_db: string | null;

    constructor(opts: SessionStoresOptions = {}) {
        this.claude_dir = opts.claude_dir ?? null;
        this.pi_dir = opts.pi_dir ?? null;
        this.agy_dirs = opts.agy_dirs ?? [];
        this.opencode_db = opts.opencode_db ?? null;
    }

    static from_env(): SessionStores {
        const home = homedir();
        const dataHome = process.env["XDG_DATA_HOME"] || path.join(home, ".local", "share");
        return new SessionStores({
            claude_dir: process.env["CLAUDE_CONFIG_DIR"] || path.join(home, ".claude"),
            pi_dir: process.env["PI_CODING_AGENT_DIR"] || path.join(home, ".pi", "agent"),
            agy_dirs: [
                path.join(home, ".gemini", "antigravity-cli", "conversations"),
                path.join(home, ".gemini", "antigravity", "conversations"),
            ],
            opencode_db: path.join(dataHome, "opencode", "opencode.db"),
        });
    }
}

function _subdirFiles(parent: string, suffix: string): string[] | null {
    // File names ending in `suffix` one level below `parent`, or null if `parent` is unreadable.
    let subdirs: string[];
    try {
        subdirs = readdirSync(parent).filter((n: string): boolean => {
            try {
                return statSync(path.join(parent, n)).isDirectory();
            } catch {
                return false;
            }
        });
    } catch {
        return null;
    }
    const names: string[] = [];
    for (const sub of subdirs) {
        let entries: string[];
        try {
            entries = readdirSync(path.join(parent, sub));
        } catch {
            return null;
        }
        for (const e of entries) {
            if (e.endsWith(suffix)) names.push(e);
        }
    }
    return names;
}

function _claudeIds(stores: SessionStores): Set<string> | null {
    if (stores.claude_dir === null) return null;
    const names = _subdirFiles(path.join(stores.claude_dir, "projects"), ".jsonl");
    return names === null
        ? null
        : new Set(names.map((n: string): string => n.slice(0, -".jsonl".length)));
}

function _piIds(stores: SessionStores): Set<string> | null {
    if (stores.pi_dir === null) return null;
    const names = _subdirFiles(path.join(stores.pi_dir, "sessions"), ".jsonl");
    if (names === null) return null;
    // pi names files <timestamp>_<id>.jsonl
    return new Set(
        names.map((n: string): string => {
            const stem = n.slice(0, -".jsonl".length);
            const idx = stem.lastIndexOf("_");
            return idx === -1 ? stem : stem.slice(idx + 1);
        }),
    );
}

function _agyIds(stores: SessionStores): Set<string> | null {
    const found = new Set<string>();
    let readable = false;
    for (const d of stores.agy_dirs) {
        let entries: string[];
        try {
            entries = readdirSync(d);
        } catch {
            continue; // the IDE or CLI may simply not be installed
        }
        readable = true;
        for (const e of entries) {
            if (e.endsWith(".db")) found.add(e.slice(0, -".db".length));
        }
    }
    return readable ? found : null;
}

function _opencodeIds(stores: SessionStores): Set<string> | null {
    if (stores.opencode_db === null) return null;
    let isFile = false;
    try {
        isFile = statSync(stores.opencode_db).isFile();
    } catch {
        return null;
    }
    if (!isFile) return null;
    let conn: DatabaseSync;
    try {
        conn = new DatabaseSync(stores.opencode_db, { readOnly: true, timeout: 1000 });
    } catch {
        return null;
    }
    try {
        const tables = new Set<string>(
            _qall(conn, "SELECT name FROM sqlite_master WHERE type = 'table'").map(
                (r: Row): string => _str(r["name"]),
            ),
        );
        const known = ["session_v2", "session"].filter((t: string): boolean => tables.has(t));
        if (known.length === 0) return null; // layout changed: never read that as "every session deleted"
        const ids = new Set<string>();
        for (const t of known) {
            for (const r of _qall(conn, `SELECT id FROM ${t}`)) {
                ids.add(_str(r["id"]));
            }
        }
        return ids;
    } catch {
        return null;
    } finally {
        try {
            conn.close();
        } catch {
            // ignore
        }
    }
}

const _STORE_LOADERS: Record<string, (stores: SessionStores) => Set<string> | null> = {
    claude: _claudeIds,
    "claude-headless": _claudeIds,
    pi: _piIds,
    agy: _agyIds,
    opencode: _opencodeIds,
};

export class StoreIndex {
    // Per-call cache: each harness store is scanned at most once.
    private readonly _stores: SessionStores;
    private readonly _ids: Map<string, Set<string> | null> = new Map();

    constructor(stores: SessionStores) {
        this._stores = stores;
    }

    state(harness: string, native_id: string): FileState {
        const loader: ((stores: SessionStores) => Set<string> | null) | undefined =
            _STORE_LOADERS[harness];
        if (loader === undefined) return "unknown";
        if (!this._ids.has(harness)) {
            this._ids.set(harness, loader(this._stores));
        }
        const ids = this._ids.get(harness) ?? null;
        if (ids === null) return "unknown";
        return ids.has(native_id) ? "present" : "missing";
    }
}

export interface TombstoneDeadSessionsOptions {
    stores: SessionStores;
    now: number;
}

export function tombstone_dead_sessions(
    conn: DatabaseSync,
    opts: TombstoneDeadSessionsOptions,
): string[] {
    // Tombstone offline/stopped Sessions whose harness session is gone. Returns tombstoned ids.
    const now = opts.now;
    const rows = _qall(
        conn,
        "SELECT session_id, harness, native_session_id FROM sessions " +
            "WHERE status IN ('offline','stopped') AND tombstoned_at IS NULL",
    );
    const index = new StoreIndex(opts.stores); // scanned outside the write transaction
    const missing = rows.filter(
        (r: Row): boolean =>
            index.state(_str(r["harness"]), _str(r["native_session_id"])) === "missing",
    );
    if (missing.length === 0) return [];

    const done: string[] = [];
    immediate_tx(conn, (c: DatabaseSync): void => {
        for (const r of missing) {
            const sid = _str(r["session_id"]);
            const row = _q1(c, "SELECT project, alias FROM sessions WHERE session_id = ?", [sid]);
            if (row === undefined) continue; // vanished meanwhile; nothing to audit against
            const changed = _run(
                c,
                "UPDATE sessions SET status = 'offline', tombstoned_at = ?, alias = NULL, listen_mode = 'off' " +
                    "WHERE session_id = ? AND status IN ('offline','stopped') AND tombstoned_at IS NULL",
                [now, sid],
            );
            if (changed !== 1) continue; // re-registered meanwhile
            const orphaned = _run(
                c,
                "UPDATE messages SET state = 'orphaned' WHERE resolved_to = ? AND state IN ('queued','delivered')",
                [sid],
            );
            record_audit(
                c,
                _str(row["project"]),
                "session.tombstoned",
                sid,
                `Session ${sid} tombstoned: harness session file is gone`,
                {
                    reason: "session_file_missing",
                    harness: _str(r["harness"]),
                    alias: row["alias"] ?? null,
                    orphaned_messages: orphaned,
                },
                now,
            );
            done.push(sid);
        }
    });
    return done;
}
