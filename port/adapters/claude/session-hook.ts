/** Claude Code SessionStart / Stop hook for agent-bus (strictly local, zero network I/O).
 *
 * TS port of adapters/claude/hooks/session-hook.py. Contract identical to the
 * Python hook: event name in argv[2] (`session_start` / `user_prompt` /
 * `stop`), JSON payload on stdin, `{}` (or a block decision on urgent stop)
 * on stdout, exit code 0 on every path. Bus access is via the `agent-bus`
 * CLI subprocess (10s timeout; TS CLI register path is slower than Python's under load); no direct DB access, mirroring the source.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

type Dict = Record<string, unknown>;

const _ALLOWED_LISTEN: ReadonlySet<string> = new Set(["off", "normal", "all"]);
const _ALLOWED_MODES: ReadonlySet<string> = new Set(["peer", "orchestrator", "subagent-host"]);
const _SUBAGENT_PAYLOAD_KEYS = [
    "is_subagent",
    "isSubagent",
    "subagent",
    "parent_session_id",
    "parentSessionId",
    "parentConversationId",
    "agent_id",
    "agentId",
    "agent_type",
    "agentType",
    "subagent_type",
    "subagentType",
] as const;
const _PARENT_PAYLOAD_KEYS = [
    "parent_session_id",
    "parentSessionId",
    "parentConversationId",
] as const;

export function _parent_session_id(payload: Dict): string | null {
    const env_parent = (process.env["AGENT_BUS_PARENT_SESSION"] ?? "").trim();
    if (env_parent) return env_parent;
    for (const key of _PARENT_PAYLOAD_KEYS) {
        const val = _or_str(payload[key], "").trim();
        if (val) return val.includes(":") ? val : `claude:${val}`;
    }
    return null;
}

export function _is_subagent(payload: Dict): boolean {
    const flag = (process.env["AGENT_BUS_SUBAGENT"] ?? "").trim().toLowerCase();
    if (flag === "1" || flag === "true" || flag === "yes" || flag === "on") return true;
    if ((process.env["AGENT_BUS_PARENT_SESSION"] ?? "").trim()) return true;
    return _SUBAGENT_PAYLOAD_KEYS.some((key) => _truthy(payload[key]));
}

function _register_args(
    session_id: string,
    cwd: string,
    is_subagent: boolean,
    parent_session_id: string | null,
): string[] {
    const args = ["--session", session_id, "--json", "register", "--cwd", cwd];
    const env_listen = (process.env["AGENT_BUS_LISTEN"] ?? "").trim().toLowerCase();
    if (_ALLOWED_LISTEN.has(env_listen)) {
        args.push("--listen", env_listen);
    } else if (is_subagent) {
        args.push("--listen", "off");
    }
    const env_role = (process.env["AGENT_BUS_ROLE"] ?? "").trim();
    if (env_role) {
        args.push("--role", env_role);
    } else if (is_subagent) {
        args.push("--role", "subagent");
    }
    const env_mode = (process.env["AGENT_BUS_MODE"] ?? "").trim().toLowerCase();
    if (_ALLOWED_MODES.has(env_mode)) {
        args.push("--mode", env_mode);
    }
    if (parent_session_id) {
        args.push("--parent", parent_session_id);
    }
    const env_alias = (process.env["AGENT_BUS_ALIAS"] ?? "").trim();
    if (env_alias) args.push("--alias", env_alias);
    const env_model = (process.env["AGENT_BUS_MODEL"] ?? "").trim();
    if (env_model) args.push("--model", env_model);
    return args;
}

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

export function _bus_bin(): string {
    const candidate = path.join(homedir(), ".local", "bin", "agent-bus");
    return existsSync(candidate) ? candidate : "agent-bus";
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

export function _bus_root(): string {
    const env_dir = (process.env["AGENT_BUS_DIR"] ?? "").trim();
    return env_dir ? _expanduser(env_dir) : path.join("/tmp", `agent-bus-${_uid()}`);
}

export function _write_owner_pointer(raw_register: string | null, session_id: string): void {
    /** Record the current session id for this Claude process so its long-lived monitor can follow
     * /clear and /resume, which change the session id without restarting the monitor. */
    const pid = _register_pid(raw_register);
    if (pid === null || pid <= 1) return;
    const owner_path = path.join(_bus_root(), "owners", `claude-${pid}`);
    try {
        mkdirSync(path.dirname(owner_path), { mode: 0o700, recursive: true });
        const tmp = path.join(
            path.dirname(owner_path),
            `${path.basename(owner_path)}.${process.pid}.tmp`,
        );
        writeFileSync(tmp, session_id, "utf8");
        renameSync(tmp, owner_path);
    } catch {
        // OSError in Python: silently keep going.
    }
}

export function main(): number {
    // A child of `agent-bus headless claude`: the worker owns bus identity, so stay silent.
    const bridge = (process.env["AGENT_BUS_BRIDGE"] ?? "").trim().toLowerCase();
    if (bridge === "1" || bridge === "true" || bridge === "yes") {
        process.stdout.write("{}\n");
        return 0;
    }
    const event = process.argv[2] ?? "";
    let raw_stdin = "";
    try {
        raw_stdin = readFileSync(0, "utf8");
    } catch {
        raw_stdin = "";
    }
    const payload: Dict = _parse_record(raw_stdin) ?? {};

    const raw_sid = _or_str(
        payload["session_id"],
        process.env["CLAUDE_CODE_SESSION_ID"] ?? "",
    ).trim();
    if (!raw_sid) {
        process.stdout.write("{}\n");
        return 0;
    }

    const session_id = `claude:${raw_sid}`;
    const cwd = _or_str(payload["cwd"], process.cwd());
    const is_subagent = _is_subagent(payload);
    const parent_session_id = _parent_session_id(payload);

    if (event === "session_start") {
        const raw = _run_bus(_register_args(session_id, cwd, is_subagent, parent_session_id));
        if (!is_subagent) {
            _write_owner_pointer(raw, session_id);
        }
        process.stdout.write("{}\n");
        return 0;
    }

    if (event === "user_prompt") {
        // UserPromptSubmit stdout reaches model context: emit only empty JSON.
        _run_bus(["--session", session_id, "heartbeat", "--status", "busy"]);
        process.stdout.write("{}\n");
        return 0;
    }

    if (event === "stop") {
        if (_truthy(payload["stop_hook_active"]) || is_subagent) {
            process.stdout.write("{}\n");
            return 0;
        }
        _run_bus(["--session", session_id, "heartbeat", "--status", "idle"]);
        const raw_who = _run_bus(["--session", session_id, "--json", "whoami"]);
        let listen_mode = "off";
        let role = "peer";
        if (raw_who) {
            const parsed = _parse_record(raw_who);
            const sess: unknown = parsed === null ? undefined : parsed["session"];
            if (_is_record(sess)) {
                listen_mode = _or_str(sess["listen_mode"], "off");
                role = _or_str(sess["role"], "peer");
            }
        }
        if (listen_mode === "off" || role === "subagent") {
            process.stdout.write("{}\n");
            return 0;
        }
        const raw_inbox = _run_bus([
            "--session",
            session_id,
            "--json",
            "inbox",
            "--unread-only",
            "--urgent-only",
            "--auto-ack-info",
        ]);
        if (raw_inbox) {
            const parsed = _parse_record(raw_inbox);
            if (parsed !== null) {
                const count = _py_int_or_zero(parsed["count"]);
                const digest: unknown = parsed["digest"];
                if (count !== null && count > 0 && _truthy(digest)) {
                    process.stdout.write(
                        `${JSON.stringify({
                            decision: "block",
                            reason: `Urgent local agent-bus message arrived:\n\n${_or_str(digest, "")}`,
                        })}\n`,
                    );
                    return 0;
                }
            }
        }
        process.stdout.write("{}\n");
        return 0;
    }

    process.stdout.write("{}\n");
    return 0;
}

const entryArg = process.argv[1];
if (entryArg !== undefined && import.meta.url === pathToFileURL(entryArg).href) {
    process.exitCode = main();
}
