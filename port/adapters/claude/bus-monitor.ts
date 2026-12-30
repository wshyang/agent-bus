/** Claude Code plugin monitor for agent-bus (strictly local, zero network I/O).
 *
 * TS port of adapters/claude/bin/bus_monitor.py. Contract identical to the
 * Python monitor: session id from argv[2] (falling back to
 * CLAUDE_CODE_SESSION_ID), 30s heartbeats while the parent Claude process is
 * alive, tails `/tmp/agent-bus-$UID/spools/claude_<safe_sid>.ndjson`, stays
 * 100% silent (zero stdout) when `listen_mode == 'off'`, emits compact
 * single-line JSON digests (1.5s coalesce window for normal, immediate for
 * urgent). Bus access is via the `agent-bus` CLI subprocess (10s timeout; raised from Python's 5s for TS CLI latency);
 * no direct DB access, mirroring the source.
 *
 * Port note: Python's blocking `time.sleep` + signal handlers map to an
 * awaited timer sleep here — a synchronous sleep would starve Node's signal
 * events and the loop would never observe SIGTERM/SIGINT.
 */

import { execFileSync } from "node:child_process";
import {
    closeSync,
    existsSync,
    mkdirSync,
    openSync,
    readFileSync,
    readSync,
    renameSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

type Dict = Record<string, unknown>;

export const HEARTBEAT_INTERVAL = 30.0;
export const COALESCE_SECS = 1.5;
export const POLL_SECS = 0.25;
const _SAFE_RE = /[^A-Za-z0-9._-]+/g;

function _expanduser(p: string): string {
    // shortcut: "~user" long form is left unexpanded (Node stdlib has no pwd
    // lookup); "~" and "~/..." are covered. Upgrade if a caller passes ~user.
    if (p === "~") return homedir();
    if (p.startsWith("~/")) return path.join(homedir(), p.slice(2));
    return p;
}

function _uid(): number {
    return process.getuid?.() ?? 0;
}

function _is_record(v: unknown): v is Dict {
    return typeof v === "object" && v !== null && !Array.isArray(v);
}

function _parse_record(raw: string): Dict | null {
    try {
        const parsed: unknown = JSON.parse(raw);
        return _is_record(parsed) ? parsed : null;
    } catch {
        return null;
    }
}

/** Python truthiness for JSON values: null/undefined/false/0/""/[]/{} are falsy. */
function _truthy(v: unknown): boolean {
    if (v === null || v === undefined || v === false || v === 0 || v === "") return false;
    if (Array.isArray(v) && v.length === 0) return false;
    if (_is_record(v) && Object.keys(v).length === 0) return false;
    return true;
}

/** Python `str(v or fallback)`. */
function _or_str(v: unknown, fallback: string): string {
    return _truthy(v) ? String(v) : fallback;
}

/** Python `int(v or 0)`; null when int() would raise ValueError/TypeError. */
function _py_int_or_zero(v: unknown): number | null {
    const val: unknown = _truthy(v) ? v : 0;
    if (typeof val === "number") return Number.isFinite(val) ? Math.trunc(val) : null;
    if (typeof val === "boolean") return val ? 1 : 0;
    if (typeof val === "string") {
        // int() also strips whitespace and accepts "1_0"-style underscores;
        // bus JSON emits plain integers, so strict decimal digits are enough.
        const t = val.trim();
        return /^[+-]?\d+$/.test(t) ? Number.parseInt(t, 10) : null;
    }
    return null;
}

/** pid from a `register` JSON reply; null when Python's try/except would bail. */
function _register_pid(raw_register: string | null): number | null {
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw_register || "{}");
    } catch {
        return null;
    }
    if (!_is_record(parsed)) return null;
    return _py_int_or_zero(parsed["pid"]);
}

/** Python f-string interpolation `f"{v}"` for JSON scalars (None/True/False spellings). */
function _py_str(v: unknown): string {
    if (v === null || v === undefined) return "None";
    if (typeof v === "boolean") return v ? "True" : "False";
    if (typeof v === "string") return v;
    if (typeof v === "number" || typeof v === "bigint") return String(v);
    // Python str() of a list/dict is a repr; spool queue-wake records are
    // flat, so JSON is a close-enough rendering for the non-scalar remainder.
    return JSON.stringify(v) ?? "None";
}

function _errno_code(e: unknown): string | undefined {
    if (!(e instanceof Error)) return undefined;
    const code: unknown = Reflect.get(e, "code");
    return typeof code === "string" ? code : undefined;
}

function _monotonic(): number {
    return performance.now() / 1000;
}

function _sleep_secs(secs: number): Promise<void> {
    return new Promise<void>((resolve: () => void): void => {
        setTimeout(resolve, Math.max(0, secs * 1000));
    });
}

export function _bus_bin(): string {
    const candidate = path.join(homedir(), ".local", "bin", "agent-bus");
    return existsSync(candidate) ? candidate : "agent-bus";
}

export function _bus_root(): string {
    const env_dir = (process.env["AGENT_BUS_DIR"] ?? "").trim();
    return env_dir ? _expanduser(env_dir) : path.join("/tmp", `agent-bus-${_uid()}`);
}

export function _spool_path(session_id: string): string {
    const safe = session_id.trim().replace(_SAFE_RE, "_");
    return path.join(_bus_root(), "spools", `${safe}.ndjson`);
}

export function _run_bus(args: readonly string[]): string | null {
    try {
        const proc = execFileSync(_bus_bin(), [...args], { encoding: "utf8", timeout: 10000 });
        return proc.trim();
    } catch {
        // Non-zero exit, timeout (10s; raised from Python's 5s for TS CLI latency)
        // and spawn failure (OSError) all map to None in the source.
        return null;
    }
}

export function _owner_pointer_path(raw_register: string | null): string | null {
    /** `<bus>/owners/claude-<owner_pid>`, shared with the SessionStart hook; null if pid unknown. */
    const pid = _register_pid(raw_register);
    return pid !== null && pid > 1
        ? path.join(_bus_root(), "owners", `claude-${pid}`)
        : null;
}

export function _write_text_atomic(file_path: string | null, text: string): void {
    if (file_path === null) return;
    try {
        mkdirSync(path.dirname(file_path), { mode: 0o700, recursive: true });
        const tmp = path.join(
            path.dirname(file_path),
            `${path.basename(file_path)}.${process.pid}.tmp`,
        );
        writeFileSync(tmp, text, "utf8");
        renameSync(tmp, file_path);
    } catch {
        // OSError in Python: silently keep going.
    }
}

export function _read_owner_pointer(file_path: string | null): string | null {
    if (file_path === null) return null;
    let sid: string;
    try {
        sid = readFileSync(file_path, "utf8").trim();
    } catch {
        return null;
    }
    // Only accept a well-formed claude session id (file is local, but never trust content blindly).
    return sid.startsWith("claude:") && sid.length > 7 && sid.length <= 200 && !sid.includes("\n")
        ? sid
        : null;
}

export function _parent_alive(ppid: number): boolean {
    if (ppid <= 1) return false;
    try {
        process.kill(ppid, 0);
        return true;
    } catch (e: unknown) {
        // ProcessLookupError (ESRCH) is the only fatal case; every other
        // OSError (e.g. EPERM) means the process exists, as in Python.
        return _errno_code(e) !== "ESRCH";
    }
}

export function _session_state(session_id: string): [string, string, string] {
    const raw = _run_bus(["--session", session_id, "--json", "whoami"]);
    if (!raw) return ["off", "peer", "peer"];
    const parsed = _parse_record(raw);
    if (parsed === null) return ["off", "peer", "peer"];
    const sess: unknown = parsed["session"];
    if (!_truthy(sess)) return ["off", "peer", "peer"];
    if (!_is_record(sess)) return ["off", "peer", "peer"];
    return [
        _or_str(sess["listen_mode"], "off"),
        _or_str(sess["mode"], "peer"),
        _or_str(sess["role"], "peer"),
    ];
}

export async function main(): Promise<number> {
    // A child of `agent-bus headless claude`: the worker owns bus identity, so never register.
    const bridge = (process.env["AGENT_BUS_BRIDGE"] ?? "").trim().toLowerCase();
    if (bridge === "1" || bridge === "true" || bridge === "yes") {
        return 0;
    }
    let sid_raw = (process.argv[2] ?? "").trim();
    if (!sid_raw || sid_raw.includes("${")) {
        sid_raw = (process.env["CLAUDE_CODE_SESSION_ID"] ?? "").trim();
    }
    if (!sid_raw || sid_raw.includes("${")) {
        // No session id available: idle cleanly until terminated.
        let idle_stop = false;
        const _stop = (_sig: NodeJS.Signals): void => {
            idle_stop = true;
        };
        process.on("SIGTERM", _stop);
        process.on("SIGINT", _stop);
        const ppid = process.ppid;
        while (!idle_stop && _parent_alive(ppid)) {
            await _sleep_secs(2.0);
        }
        return 0;
    }

    let session_id = `claude:${sid_raw}`;
    const parent_pid = process.ppid;
    let stop = false;

    const _on_signal = (_sig: NodeJS.Signals): void => {
        stop = true;
    };
    process.on("SIGTERM", _on_signal);
    process.on("SIGINT", _on_signal);

    // Register; the CLI resolves the owning Claude process (our direct parent is a wrapper shell).
    const reg_args: string[] = [
        "--session",
        session_id,
        "--json",
        "register",
        "--cwd",
        process.cwd(),
    ];
    const env_model = (process.env["AGENT_BUS_MODEL"] ?? "").trim();
    if (env_model) {
        reg_args.push("--model", env_model);
    }
    const owner_ptr = _owner_pointer_path(_run_bus(reg_args));
    // Claim the pointer so a stale file from a recycled PID cannot redirect us.
    _write_text_atomic(owner_ptr, session_id);

    let sp = _spool_path(session_id);
    let offset = existsSync(sp) ? statSync(sp).size : 0;
    let carry = "";
    const seen_ids = new Set<string>();
    let last_hb = _monotonic();
    let coalesce_deadline: number | null = null;
    let pending_urgent = false;
    let pending_queues: Dict[] = [];

    function _flush(): void {
        coalesce_deadline = null;
        const urgent = pending_urgent;
        pending_urgent = false;
        const q_wakes = pending_queues;
        pending_queues = [];

        const [listen_mode, mode, role] = _session_state(session_id);
        if (role === "subagent" || listen_mode === "off") {
            return;
        }

        const raw = _run_bus([
            "--session",
            session_id,
            "--json",
            "inbox",
            "--unread-only",
            "--auto-ack-info",
        ]);
        let digest = "";
        if (raw) {
            const parsed = _parse_record(raw);
            if (parsed !== null) {
                const count = _py_int_or_zero(parsed["count"]);
                if (count !== null && count > 0) {
                    digest = _or_str(parsed["digest"], "");
                }
            }
        }

        if (!digest && q_wakes.length > 0 && mode === "subagent-host") {
            const items = q_wakes.map((q: Dict): string => {
                const priority: unknown = "priority" in q ? q["priority"] : "normal";
                return `- [${_py_str(priority)}] ${_py_str(q["to_target"])}: ${_py_str(q["subject"])} (id=${_py_str(q["id"])})`;
            });
            digest =
                `[agent-bus queue-wake count=${q_wakes.length}]\n` +
                "New queued task(s) match your subagent-host role. Run `agent-bus claim` to claim atomically.\n" +
                items.join("\n") +
                "\n[/agent-bus]";
        }

        if (digest) {
            // Emit one compact single-line JSON record so line-oriented monitors push atomically.
            process.stdout.write(
                `${JSON.stringify({
                    source: "agent-bus",
                    session_id: session_id,
                    urgent: urgent,
                    digest: digest,
                })}\n`,
            );
        }
    }

    while (!stop && _parent_alive(parent_pid)) {
        // /clear and /resume change the session id in-process; SessionStart hook updates the pointer.
        const current = _read_owner_pointer(owner_ptr);
        if (current && current !== session_id) {
            session_id = current;
            sp = _spool_path(session_id);
            offset = existsSync(sp) ? statSync(sp).size : 0;
            carry = "";
            // Python sets last_hb = 0.0 (its monotonic epoch is far past);
            // performance.now() starts near 0 at process start, so force
            // the heartbeat due by back-dating one full interval instead.
            last_hb = _monotonic() - HEARTBEAT_INTERVAL;
            // Flush now: unread mail that arrived before the switch is pushed via `inbox --unread-only`
            // (replaying the old spool would resurrect stale queue wakes).
            coalesce_deadline = _monotonic();
        }

        const now = _monotonic();
        if (now - last_hb >= HEARTBEAT_INTERVAL) {
            _run_bus(["--session", session_id, "heartbeat"]);
            last_hb = now;
        }

        if (existsSync(sp)) {
            try {
                const size = statSync(sp).size;
                if (size < offset) {
                    offset = 0;
                    carry = "";
                }
                if (size > offset) {
                    const fd = openSync(sp, "r");
                    let chunk: string;
                    try {
                        const buf = Buffer.alloc(size - offset);
                        const bytes_read = readSync(fd, buf, 0, buf.length, offset);
                        chunk = buf.subarray(0, bytes_read).toString("utf8");
                        offset += bytes_read;
                    } finally {
                        closeSync(fd);
                    }
                    const lines = (carry + chunk).split("\n");
                    carry = lines.pop() ?? "";
                    for (const raw_line of lines) {
                        const line = raw_line.trim();
                        if (!line) continue;
                        let rec_unknown: unknown;
                        try {
                            rec_unknown = JSON.parse(line);
                        } catch {
                            continue;
                        }
                        if (!_is_record(rec_unknown)) continue;
                        const rec: Dict = rec_unknown;
                        if (rec["priority"] === "low") continue;
                        const mid = _or_str(rec["id"], "");
                        if (mid) {
                            if (seen_ids.has(mid)) continue;
                            seen_ids.add(mid);
                        }
                        if (rec["target_type"] === "queue") {
                            pending_queues.push(rec);
                        }
                        if (_truthy(rec["interrupt"]) || rec["priority"] === "urgent") {
                            pending_urgent = true;
                            _flush();
                        } else if (coalesce_deadline === null) {
                            coalesce_deadline = _monotonic() + COALESCE_SECS;
                        }
                    }
                }
            } catch {
                // OSError in Python: spool raced away/truncated mid-read.
            }
        }

        if (coalesce_deadline !== null && _monotonic() >= coalesce_deadline) {
            _flush();
        }

        await _sleep_secs(POLL_SECS);
    }

    _run_bus(["--session", session_id, "deregister"]);
    return 0;
}

const entryArg = process.argv[1];
if (entryArg !== undefined && import.meta.url === pathToFileURL(entryArg).href) {
    main().then(
        (code: number): void => {
            process.exitCode = code;
        },
        (err: unknown): void => {
            process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
            process.exitCode = 1;
        },
    );
}
