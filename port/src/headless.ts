/** Headless Claude Code worker: waits for bus orders, runs each through `claude -p`, replies, optionally compacts.
 *
 * TS port of src/agent_bus/headless.py. Public names mirror Python 1:1;
 * Python keyword-only arguments become one options object. This is the one
 * sanctioned place where agent-bus spawns a Harness CLI: the user launches
 * `agent-bus headless claude` explicitly, and the worker owns its `claude`
 * child process via execFile argv only (never a shell).
 *
 * Adaptation notes (behavior preserved, mechanics differ):
 * - Python `_spawn` blocks in communicate() with a keepalive-on-timeout loop;
 *   the TS port is async (cli.ts awaits run_worker) using execFile with a
 *   keepalive interval and a deadline timer that SIGKILLs on timeout.
 * - Python installs a SIGTERM/SIGINT handler raising SystemExit(0); Node
 *   signal handlers cannot interrupt the synchronous wait_for_messages poll,
 *   so the TS port sets a stop flag checked between messages.
 *   shortcut: the flag is only observed between inbox messages, upgrade if a
 *   cancellable wait lands in messaging.ts.
 */

import { execFile } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants as osConstants } from "node:os";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";

import { open_db } from "./db.ts";
import { format_untrusted_message, inline_limit_for_kind, stage_artifact } from "./firewall.ts";
import {
    ack_messages,
    deregister_session,
    heartbeat_session,
    register_session,
    release_claim,
    reply_message,
    wait_for_messages,
} from "./messaging.ts";

/** SQLite connection (Python `sqlite3.Connection` analogue). */
export type DbConn = DatabaseSync;
/** Bindable SQL parameter. */
export type SqlParam = string | number | bigint | null | Uint8Array;
/** One result row (Python `sqlite3.Row` analogue). */
export type Row = Record<string, SQLOutputValue>;
/** Python `dict[str, Any]` return shape. */
export type Dict = Record<string, unknown>;

export const HEADLESS_HARNESS = "claude-headless";
export const DEFAULT_PERMISSION_MODE = "bypassPermissions";
export const DEFAULT_TIMEOUT_SECS = 1800.0;
export const KEEPALIVE_SECS = 30.0;
export const RUN_KINDS: Record<string, string> = { "task.assign": "task.result", query: "reply" };
export const STDERR_TAIL_BYTES = 2000;
export const BLOCKER_LIMIT_BYTES = 4000;
export const TRUNCATION_NOTE_BYTES = 512;
export const _STOP_STATUSES: readonly string[] = ["listen_off", "parent_gone", "already_waiting"];

// Python `from . import DEFAULT_CLAIM_TTL` (package __init__.py: 900); messaging.ts keeps its own private copy.
const DEFAULT_CLAIM_TTL = 900;

// ---------------------------------------------------------------------------
// Local helpers (house style, cf. daemon.ts / health.ts)
// ---------------------------------------------------------------------------

function _q1(conn: DbConn, sql: string, params: readonly SqlParam[] = []): Row | undefined {
    return conn.prepare(sql).get(...params) as Row | undefined;
}

function _str(v: unknown): string {
    return v === null || v === undefined ? "" : String(v);
}

function _int(v: unknown): number {
    if (typeof v === "bigint") return Number(v);
    const n: number = Number(v ?? 0);
    return Number.isFinite(n) ? Math.trunc(n) : 0;
}

function _truthy(v: unknown): boolean {
    // Python truthiness for the scalar shapes DB/JSON rows carry.
    return !(v === null || v === undefined || v === false || v === 0 || v === 0n || v === "");
}

function _removePrefix(text: string, prefix: string): string {
    return text.startsWith(prefix) ? text.slice(prefix.length) : text;
}

function _signalNumber(name: string): number | undefined {
    const signals: Record<string, number> = osConstants.signals as Record<string, number>;
    return signals[name];
}

function _exitCodeString(code: number | null, signal: string | null): string {
    if (code !== null) return String(code);
    if (signal !== null) {
        const n: number | undefined = _signalNumber(signal);
        return n !== undefined ? String(-n) : signal;
    }
    return "1";
}

// ---------------------------------------------------------------------------
// Python dataclasses -> TS classes/interfaces
// ---------------------------------------------------------------------------

export class WorkerStopped extends Error {
    /** The waiter reported the worker should stop (listen off, parent gone, duplicate waiter). */
    readonly status: string;

    constructor(status: string) {
        super(status);
        this.name = "WorkerStopped";
        this.status = status;
    }
}

export interface HeadlessConfigOptions {
    session_id: string;
    cwd: string;
    claude_bin?: string | undefined;
    permission_mode?: string | undefined;
    timeout?: number | undefined;
    keepalive_secs?: number | undefined;
    extra_args?: readonly string[] | undefined;
    root?: string | null | undefined;
    accept_from?: readonly string[] | null | undefined;
}

export class HeadlessConfig {
    readonly session_id: string;
    readonly cwd: string;
    readonly claude_bin: string;
    readonly permission_mode: string;
    readonly timeout: number;
    readonly keepalive_secs: number;
    readonly extra_args: readonly string[];
    readonly root: string | null;
    /** None = run any sender (legacy, warned). */
    readonly accept_from: readonly string[] | null;

    constructor(opts: HeadlessConfigOptions) {
        this.session_id = opts.session_id;
        this.cwd = opts.cwd;
        this.claude_bin = opts.claude_bin ?? "claude";
        this.permission_mode = opts.permission_mode ?? DEFAULT_PERMISSION_MODE;
        this.timeout = opts.timeout ?? DEFAULT_TIMEOUT_SECS;
        this.keepalive_secs = opts.keepalive_secs ?? KEEPALIVE_SECS;
        this.extra_args = [...(opts.extra_args ?? [])];
        this.root = opts.root ?? null;
        this.accept_from = opts.accept_from === null || opts.accept_from === undefined ? null : [...opts.accept_from];
    }

    get claude_session(): string {
        const idx: number = this.session_id.indexOf(":");
        if (idx === -1) throw new Error("list index out of range");
        return this.session_id.slice(idx + 1);
    }
}

export class ClaudeRun {
    /** None on failure. */
    readonly result: string | null;
    readonly error: string;
    /** claude started, so a session transcript may now exist. */
    readonly spawned: boolean;

    constructor(result: string | null, error: string, spawned: boolean) {
        this.result = result;
        this.error = error;
        this.spawned = spawned;
    }
}

// ---------------------------------------------------------------------------
// Prompt framing + claude -p spawn (execFile argv only, never a shell)
// ---------------------------------------------------------------------------

export function _truncate_utf8(text: string, limit: number): string {
    const buf: Buffer = Buffer.from(text, "utf-8");
    if (buf.length <= limit) return text;
    let end: number = Math.max(0, limit);
    // Drop an incomplete trailing UTF-8 sequence (Python errors="ignore" drops it).
    while (end > 0) {
        const decoded: string = buf.subarray(0, end).toString("utf-8");
        if (!decoded.endsWith("�")) return decoded;
        if (end >= 3 && buf[end - 3] === 0xef && buf[end - 2] === 0xbf && buf[end - 1] === 0xbd) {
            return decoded; // genuinely ends with U+FFFD
        }
        end -= 1;
    }
    return "";
}

export function _build_prompt(msg: Dict): string {
    // The untrusted frame always starts with "[agent-bus ...", so a body can never become a slash command.
    return format_untrusted_message(msg) + "\n";
}

export function _spawn(
    cfg: HeadlessConfig,
    prompt: string,
    session_flag: string,
    keepalive: () => void,
): Promise<ClaudeRun> {
    const argv: string[] = [
        cfg.claude_bin,
        "-p",
        "--output-format",
        "json",
        "--permission-mode",
        cfg.permission_mode,
        session_flag,
        cfg.claude_session,
        ...cfg.extra_args,
    ];
    const env: NodeJS.ProcessEnv = { ...process.env, AGENT_BUS_BRIDGE: "1" };
    return new Promise<ClaudeRun>(
        (resolve: (value: ClaudeRun) => void, reject: (reason?: unknown) => void): void => {
            let child: ChildProcess;
            try {
                child = execFile(cfg.claude_bin, argv.slice(1), {
                    cwd: cfg.cwd,
                    env,
                    shell: false,
                    encoding: "buffer",
                    // shortcut: Python communicate() is unbounded; cap Node buffers at 64 MiB, raise if a claude output ever exceeds it.
                    maxBuffer: 64 * 1024 * 1024,
                });
            } catch (e: unknown) {
                resolve(
                    new ClaudeRun(
                        null,
                        `could not start ${JSON.stringify(cfg.claude_bin)}: ${e instanceof Error ? e.message : String(e)}`,
                        false,
                    ),
                );
                return;
            }
            const stdoutChunks: Buffer[] = [];
            const stderrChunks: Buffer[] = [];
            if (child.stdout !== null) {
                child.stdout.on("data", (chunk: Buffer): void => {
                    stdoutChunks.push(chunk);
                });
            }
            if (child.stderr !== null) {
                child.stderr.on("data", (chunk: Buffer): void => {
                    stderrChunks.push(chunk);
                });
            }
            let settled = false;
            let timedOut = false;
            let hasKeepaliveError = false;
            let keepaliveError: unknown = null;
            const timeoutTimer: NodeJS.Timeout = setTimeout((): void => {
                timedOut = true;
                child.kill("SIGKILL");
            }, Math.max(0, cfg.timeout * 1000));
            const keepaliveTimer: NodeJS.Timeout = setInterval((): void => {
                try {
                    keepalive();
                } catch (e: unknown) {
                    hasKeepaliveError = true;
                    keepaliveError = e;
                    clearInterval(keepaliveTimer);
                    child.kill("SIGKILL");
                }
            }, Math.max(1, cfg.keepalive_secs * 1000));
            if (child.stdin !== null) {
                child.stdin.on("error", (): void => {
                    // EPIPE when the child died before reading: 'close' still resolves the run.
                });
                try {
                    child.stdin.write(prompt);
                    child.stdin.end();
                } catch {
                    // stream already destroyed; 'close'/'error' settle the run.
                }
            }
            child.on("error", (err: Error): void => {
                if (child.pid !== undefined) return; // spawn succeeded; 'close' follows and resolves.
                if (settled) return;
                settled = true;
                clearTimeout(timeoutTimer);
                clearInterval(keepaliveTimer);
                resolve(new ClaudeRun(null, `could not start ${JSON.stringify(cfg.claude_bin)}: ${err.message}`, false));
            });
            child.on("close", (code: number | null, signal: NodeJS.Signals | null): void => {
                if (settled) return;
                settled = true;
                clearTimeout(timeoutTimer);
                clearInterval(keepaliveTimer);
                if (hasKeepaliveError) {
                    reject(keepaliveError);
                    return;
                }
                if (timedOut) {
                    resolve(new ClaudeRun(null, `claude -p timed out after ${cfg.timeout.toFixed(0)}s`, true));
                    return;
                }
                const stdout: string = Buffer.concat(stdoutChunks).toString("utf-8");
                const stderr: string = Buffer.concat(stderrChunks).toString("utf-8");
                const tail: string = stderr.slice(-STDERR_TAIL_BYTES);
                const codeStr: string = _exitCodeString(code, signal);
                let out: unknown = null;
                try {
                    out = JSON.parse(stdout) as unknown;
                } catch {
                    out = null;
                }
                if (typeof out !== "object" || out === null || Array.isArray(out)) {
                    resolve(new ClaudeRun(null, `claude -p exit ${codeStr}, no JSON output. stderr:\n${tail}`, true));
                    return;
                }
                const obj: Dict = out as Dict;
                const rawResult: unknown = obj["result"];
                const result: string = rawResult ? String(rawResult) : "";
                if (code !== 0 || _truthy(obj["is_error"])) {
                    const noTurns: boolean = !_truthy(obj["num_turns"]);
                    const errText: string = result || `claude -p exit ${codeStr}. stderr:\n${tail}`;
                    resolve(new ClaudeRun(null, (noTurns ? "NO_TURNS:" : "") + errText, true));
                    return;
                }
                resolve(new ClaudeRun(result, "", true));
            });
        },
    );
}

export async function _run_claude(
    cfg: HeadlessConfig,
    prompt: string,
    opts: { started: boolean; keepalive: () => void },
): Promise<ClaudeRun> {
    if (!opts.started) {
        const run: ClaudeRun = await _spawn(cfg, prompt, "--session-id", opts.keepalive);
        return new ClaudeRun(run.result, _removePrefix(run.error, "NO_TURNS:"), run.spawned);
    }
    let run: ClaudeRun = await _spawn(cfg, prompt, "--resume", opts.keepalive);
    const resumeNeverStarted: boolean =
        run.result === null &&
        run.spawned &&
        (run.error.startsWith("NO_TURNS:") || run.error.includes("no JSON output"));
    if (resumeNeverStarted) {
        // Session missing (first run died before creating it, or bad --session-uuid): start it fresh.
        run = await _spawn(cfg, prompt, "--session-id", opts.keepalive);
    }
    return new ClaudeRun(run.result, _removePrefix(run.error, "NO_TURNS:"), run.spawned);
}

export function _fit_result(
    msg_id: string,
    text: string,
    limit: number,
    root: string | null,
): [string, string[]] {
    const data: Buffer = Buffer.from(text, "utf-8");
    if (data.length <= limit) {
        return [text || "(empty result)", []];
    }
    const staged: string = stage_artifact(`${msg_id}-result.md`, data, root);
    const head: string = _truncate_utf8(text, limit - TRUNCATION_NOTE_BYTES);
    return [`${head}\n\n[truncated; full result (${data.length} bytes) in artifact ${staged}]`, [staged]];
}

// ---------------------------------------------------------------------------
// Bus glue
// ---------------------------------------------------------------------------

export function _keepalive_for(conn: DbConn, cfg: HeadlessConfig, msg: Dict): () => void {
    return (): void => {
        heartbeat_session(conn, { session_id: cfg.session_id });
        conn.prepare(
            "UPDATE messages SET claim_expires_at = ? WHERE id = ? AND claimed_by = ? AND state = 'claimed'",
        ).run(Math.floor(Date.now() / 1000) + DEFAULT_CLAIM_TTL, _str(msg["id"]), cfg.session_id);
    };
}

export function _reply(
    conn: DbConn,
    cfg: HeadlessConfig,
    msg: Dict,
    kind: string,
    body: string,
    artifacts: string[],
): void {
    reply_message(conn, {
        from_session: cfg.session_id,
        parent_msg_id: _str(msg["id"]),
        kind,
        body,
        artifacts: artifacts.length > 0 ? artifacts : null,
        root: cfg.root,
    });
}

export function _rejection(conn: DbConn, cfg: HeadlessConfig, msg: Dict): string | null {
    // Why --accept-from refuses this message, or None to run it.
    //
    // Gate (passcodes retired, schema v12): sender in --accept-from, PID-attested
    // at send time, and the send-time snapshot tuple (pid, pid_start) still matches
    // the sender's current registration — a restarted or re-registered sender
    // incarnation never executes.
    if (cfg.accept_from === null) {
        return null;
    }
    const sender: string = _str(msg["from_session"]);
    if (!cfg.accept_from.includes(sender) || _int(msg["sender_verified"]) !== 1) {
        return `UNTRUSTED_SENDER: ${sender} is not a PID-attested sender in --accept-from`;
    }
    const row: Row | undefined = _q1(conn, "SELECT pid, pid_start FROM sessions WHERE session_id = ?", [sender]);
    if (
        row === undefined ||
        msg["sender_pid"] === null ||
        msg["sender_pid"] === undefined ||
        _int(msg["sender_pid"]) !== _int(row["pid"]) ||
        _str(msg["sender_pid_start"]) !== _str(row["pid_start"])
    ) {
        return `UNTRUSTED_SENDER: ${sender} snapshot does not match its current pid/start incarnation`;
    }
    return null;
}

export async function handle_message(
    conn: DbConn,
    cfg: HeadlessConfig,
    msg: Dict,
    opts: { started: boolean },
): Promise<boolean> {
    // Process one inbox message. Returns whether the claude session may now exist.
    const replyKind: string | undefined = RUN_KINDS[_str(msg["kind"])];
    if (replyKind === undefined || msg["visibility"] === "board") {
        // Board posts are public and come from anyone; never execute them, never answer on the board.
        ack_messages(conn, { session_id: cfg.session_id, message_ids: [_str(msg["id"])] });
        return opts.started;
    }
    const rejection: string | null = _rejection(conn, cfg, msg);
    if (rejection !== null) {
        _reply(conn, cfg, msg, "blocker", rejection, []);
        return opts.started;
    }

    const keepalive: () => void = _keepalive_for(conn, cfg, msg);
    const run: ClaudeRun = await _run_claude(cfg, _build_prompt(msg), { started: opts.started, keepalive });
    let started: boolean = opts.started || run.spawned;
    if (run.result === null) {
        const body: string = _truncate_utf8(
            `Headless claude worker failed:\n${run.error}`,
            BLOCKER_LIMIT_BYTES,
        );
        _reply(conn, cfg, msg, "blocker", body, []);
        return started;
    }

    const fitted: [string, string[]] = _fit_result(
        _str(msg["id"]),
        run.result,
        inline_limit_for_kind(replyKind),
        cfg.root,
    );
    _reply(conn, cfg, msg, replyKind, fitted[0], fitted[1]);
    const selfRow: Row | undefined = _q1(
        conn,
        "SELECT auto_compact FROM sessions WHERE session_id = ?",
        [cfg.session_id],
    );
    const selfAutoCompact: boolean =
        selfRow !== undefined && "auto_compact" in selfRow && _int(selfRow["auto_compact"]) === 1;
    if (_truthy(msg["compact_after"]) || selfAutoCompact) {
        const compact: ClaudeRun = await _run_claude(cfg, "/compact\n", { started: true, keepalive });
        if (compact.result === null) {
            process.stderr.write(`agent-bus headless: /compact failed: ${compact.error}\n`);
        }
    }
    return started;
}

export function _requeue(conn: DbConn, cfg: HeadlessConfig, msg: Dict): void {
    const msgId: string = _str(msg["id"]);
    if (msg["claimed_by"] === cfg.session_id) {
        release_claim(conn, { session_id: cfg.session_id, message_id: msgId });
        return;
    }
    conn.prepare(
        "UPDATE messages SET state = 'queued', delivered_at = NULL " +
            "WHERE id = ? AND state = 'delivered' AND resolved_to = ?",
    ).run(msgId, cfg.session_id);
}

export async function run_once(
    conn: DbConn,
    cfg: HeadlessConfig,
    opts: { started: boolean; timeout?: number | undefined; queues?: boolean | undefined },
): Promise<boolean> {
    const timeout: number = opts.timeout ?? 0;
    const queues: boolean = opts.queues ?? false;
    const res: Dict = wait_for_messages({
        session_id: cfg.session_id,
        timeout,
        heartbeat_interval: Math.trunc(cfg.keepalive_secs),
        include_queues: queues,
        auto_claim: queues,
        root: cfg.root,
    });
    const status: string = _str(res["status"]);
    if (_STOP_STATUSES.includes(status)) {
        throw new WorkerStopped(status);
    }
    const batch: Dict[] = [];
    const claimed: unknown = res["claimed_task"];
    if (
        typeof claimed === "object" &&
        claimed !== null &&
        !Array.isArray(claimed) &&
        Object.keys(claimed).length > 0
    ) {
        batch.push(claimed as Dict);
    }
    const messages: unknown = res["messages"];
    if (Array.isArray(messages)) {
        for (const item of messages) {
            if (typeof item === "object" && item !== null && !Array.isArray(item)) {
                batch.push(item as Dict);
            }
        }
    }
    let started: boolean = opts.started;
    let done = 0;
    try {
        for (const msg of batch) {
            try {
                started = await handle_message(conn, cfg, msg, { started });
            } catch (e: unknown) {
                // one bad message (cancelled, too large, ...) must not kill the worker
                process.stderr.write(
                    `agent-bus headless: message ${_str(msg["id"])} failed: ${e instanceof Error ? e.message : String(e)}\n`,
                );
                started = true; // claude may have run before the failure; --resume falls back if not
            }
            done += 1;
        }
    } finally {
        for (const msg of batch.slice(done)) {
            // interrupted mid-batch: hand undone work back to the bus
            _requeue(conn, cfg, msg);
        }
    }
    return started;
}

// ---------------------------------------------------------------------------
// Worker entry point
// ---------------------------------------------------------------------------

function _normalizeUuid(input: string): string {
    let hex: string = input;
    if (hex.startsWith("{") && hex.endsWith("}")) {
        hex = hex.slice(1, -1);
    }
    if (hex.slice(0, 9).toLowerCase() === "urn:uuid:") {
        hex = hex.slice(9);
    }
    const digits: string = hex.replace(/-/g, "");
    if (!/^[0-9a-fA-F]{32}$/.test(digits)) {
        throw new Error(`--session-uuid must be a UUID, got ${JSON.stringify(input)}`);
    }
    const d: string = digits.toLowerCase();
    return `${d.slice(0, 8)}-${d.slice(8, 12)}-${d.slice(12, 16)}-${d.slice(16, 20)}-${d.slice(20, 32)}`;
}

export interface RunWorkerOptions {
    session_uuid?: string | null | undefined;
    cwd?: string | undefined;
    project?: string | null | undefined;
    alias?: string | null | undefined;
    role?: string | undefined;
    claude_bin?: string | undefined;
    permission_mode?: string | undefined;
    timeout?: number | undefined;
    queues?: boolean | undefined;
    extra_args?: readonly string[] | undefined;
    root?: string | null | undefined;
    accept_from?: readonly string[] | null | undefined;
}

export async function run_worker(opts: RunWorkerOptions): Promise<number> {
    const sessionUuid: string | null = opts.session_uuid ?? null;
    const native: string = sessionUuid ? _normalizeUuid(sessionUuid) : randomUUID();
    const cwd: string = opts.cwd ?? process.cwd();
    const queues: boolean = opts.queues ?? false;
    const cfg: HeadlessConfig = new HeadlessConfig({
        session_id: `${HEADLESS_HARNESS}:${native}`,
        cwd,
        claude_bin: opts.claude_bin ?? "claude",
        permission_mode: opts.permission_mode ?? DEFAULT_PERMISSION_MODE,
        timeout: opts.timeout ?? DEFAULT_TIMEOUT_SECS,
        extra_args: opts.extra_args ?? [],
        root: opts.root ?? null,
        // Python: tuple(accept_from) if accept_from else None (empty list also means any sender).
        accept_from:
            opts.accept_from !== null && opts.accept_from !== undefined && opts.accept_from.length > 0
                ? [...opts.accept_from]
                : null,
    });
    if (cfg.permission_mode === "bypassPermissions" && cfg.accept_from === null) {
        process.stderr.write(
            "agent-bus headless: WARNING permission mode bypassPermissions - any session that can " +
                "message this worker can run commands as you. Pass --accept-from <session> and prefer " +
                "running inside an agent-bus worktree.\n",
        );
    }
    const conn: DatabaseSync = open_db(cfg.root);
    let stopRequested = false;
    const onSignal = (): void => {
        stopRequested = true;
    };
    process.on("SIGTERM", onSignal);
    process.on("SIGINT", onSignal);
    register_session(conn, {
        session_id: cfg.session_id,
        project: opts.project ?? null,
        cwd,
        alias: opts.alias ?? null,
        role: opts.role ?? "worker",
        mode: queues ? "subagent-host" : "peer",
        listen_mode: "normal",
        pid: process.pid,
        root: cfg.root,
    });
    process.stderr.write(`agent-bus headless: registered ${cfg.session_id}\n`);
    let started: boolean = sessionUuid !== null; // explicit uuid: try --resume first (falls back if missing)
    try {
        while (!stopRequested) {
            started = await run_once(conn, cfg, { started, queues });
        }
    } catch (e: unknown) {
        if (e instanceof WorkerStopped) {
            process.stderr.write(`agent-bus headless: stopping (${e.message})\n`);
        } else {
            throw e;
        }
    } finally {
        process.off("SIGTERM", onSignal);
        process.off("SIGINT", onSignal);
        conn.close();
        // Fresh connection: a signal may have interrupted an open transaction on the old one.
        const final: DatabaseSync = open_db(cfg.root);
        try {
            deregister_session(final, { session_id: cfg.session_id, root: cfg.root });
        } finally {
            final.close();
        }
    }
    return 0;
}
