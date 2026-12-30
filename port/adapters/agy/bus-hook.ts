/**
 * Antigravity (agy) native lifecycle hook for agent-bus (strictly local, zero network I/O).
 *
 * TypeScript port of adapters/agy/hooks/bus-hook.py. Contract preserved 1:1:
 * camelCase protojson payload read from stdin, `AGENT_BUS_*` /
 * `ANTIGRAVITY_CONVERSATION_ID` env channels, bus binary resolved as
 * `~/.local/bin/agent-bus` when it exists else `agent-bus` on PATH, bus
 * subcommands run with a 30s timeout (stdout stripped, non-zero exit -> null;
 * raised from Python's 5s because a cold TS CLI start under load legitimately
 * exceeds 5s, whereas the Python CLI's libproc path did not),
 * one JSON line on stdout, exit code 0 on every handled path.
 *
 * Handles SessionStart, PreInvocation, and Stop events:
 * - SessionStart: registers `agy:<conversationId>` with workspace `cwd` and optional AGENT_BUS_* env.
 *   Subagent conversations (payload `isSubagent`/`parentConversationId`/`subagent`, or
 *   `AGENT_BUS_SUBAGENT=1`) register as `--role subagent --listen off` unless explicitly
 *   overridden via `AGENT_BUS_ROLE` / `AGENT_BUS_LISTEN`.
 * - PreInvocation: refreshes heartbeat; if `listen_mode != 'off'`, drains unread mail as one
 *   coalesced `injectSteps` systemMessage (`--urgent-only` mid-turn or when a background
 *   `agent-bus wait` holds the session flock; urgent+normal at turn start otherwise; never `low`).
 * - Stop: never traps subagents — subagent payloads, `role == 'subagent'`, and
 *   `listen_mode == 'off'` all return `{}` immediately. Otherwise, if `!continuationActive`:
 *   1. Delivers unread mail arriving during the turn (`--urgent-only` if waiter is active,
 *      urgent+normal otherwise) via `{"decision": "continue", ...}`.
 *   2. On clean `NO_TOOL_CALL` completion with no active background waiter, prompts `agy` once
 *      to arm `agent-bus wait --once --heartbeat --coalesce-ms 1500` so idle push wakes work
 *      proactively via kernel kqueue with zero polling.
 *
 * Importing this module must be side-effect free (no stdin read, no bus call);
 * the hook only runs when the file itself is the entry point.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

export const _ALLOWED_LISTEN: ReadonlySet<string> = new Set(["off", "normal", "all"]);
export const _ALLOWED_MODES: ReadonlySet<string> = new Set(["peer", "orchestrator", "subagent-host"]);
const _SAFE_CONV_ID_RE = /^[A-Za-z0-9._-]+$/;
const _SUBAGENT_PAYLOAD_KEYS = [
    "isSubagent",
    "is_subagent",
    "parentConversationId",
    "parent_conversation_id",
    "parentSessionId",
    "parent_session_id",
    "subagent",
    "subagentDescriptor",
    "agent_id",
    "agentId",
    "agent_type",
    "agentType",
    "subagent_type",
    "subagentType",
] as const;
const _PARENT_PAYLOAD_KEYS = [
    "parentConversationId",
    "parent_conversation_id",
    "parentSessionId",
    "parent_session_id",
] as const;

type Rec = Record<string, unknown>;

function _env(name: string): string {
    return process.env[name] ?? "";
}

// Python truthiness over JSON values ({} / [] / 0 / "" / null / false are falsy).
function _truthy(value: unknown): boolean {
    if (value === null || value === undefined) return false;
    if (typeof value === "boolean") return value;
    if (typeof value === "number") return value !== 0 && !Number.isNaN(value);
    if (typeof value === "bigint") return value !== 0n;
    if (typeof value === "string") return value.length > 0;
    if (Array.isArray(value)) return value.length > 0;
    if (typeof value === "object") return Object.keys(value).length > 0;
    return true;
}

function _record(value: unknown): Rec {
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
        return value as Rec;
    }
    return {};
}

// Python str() over JSON scalars; containers fall back to JSON (unreachable for bus fields).
function _py_str(value: unknown): string {
    if (typeof value === "string") return value;
    if (value === null || value === undefined) return "None";
    if (typeof value === "boolean") return value ? "True" : "False";
    if (typeof value === "number" || typeof value === "bigint") return String(value);
    return JSON.stringify(value) ?? "None";
}

// Python `str(value or fallback)`.
function _or_str(value: unknown, fallback: string): string {
    return _truthy(value) ? _py_str(value) : fallback;
}

// Python int(): bool -> 0/1, float truncates, str allows sign/whitespace/underscores.
// Bad literal -> RangeError (ValueError analogue); wrong type -> TypeError (as in Python).
function _py_int(value: unknown): number {
    if (typeof value === "boolean") return value ? 1 : 0;
    if (typeof value === "number") {
        if (Number.isNaN(value)) {
            throw new RangeError("cannot convert float NaN to integer");
        }
        return Math.trunc(value);
    }
    if (typeof value === "string") {
        const trimmed = value.trim();
        if (/^[+-]?\d(?:_?\d)*$/.test(trimmed)) {
            return Number.parseInt(trimmed.replaceAll("_", ""), 10);
        }
        throw new RangeError(`invalid literal for int() with base 10: ${value}`);
    }
    throw new TypeError(`int() argument must be a string, a bytes-like object or a real number, not '${typeof value}'`);
}

// Python json.dumps() with default separators (", ", ": ") and ensure_ascii=True.
function _dump_str(value: string): string {
    let out = '"';
    for (let i = 0; i < value.length; i += 1) {
        const ch = value[i] ?? "";
        const code = value.charCodeAt(i);
        if (ch === '"') out += '\\"';
        else if (ch === "\\") out += "\\\\";
        else if (ch === "\n") out += "\\n";
        else if (ch === "\r") out += "\\r";
        else if (ch === "\t") out += "\\t";
        else if (ch === "\b") out += "\\b";
        else if (ch === "\f") out += "\\f";
        else if (code < 0x20 || code > 0x7e) out += `\\u${code.toString(16).padStart(4, "0")}`;
        else out += ch;
    }
    return `${out}"`;
}

function _json_dumps(value: unknown): string {
    if (value === null || value === undefined) return "null";
    if (typeof value === "string") return _dump_str(value);
    if (typeof value === "boolean") return value ? "true" : "false";
    if (typeof value === "number") return JSON.stringify(value) ?? "null";
    if (Array.isArray(value)) {
        return `[${value.map((item: unknown): string => _json_dumps(item)).join(", ")}]`;
    }
    if (typeof value === "object") {
        const rec = _record(value);
        const parts: string[] = [];
        for (const key of Object.keys(rec)) {
            parts.push(`${_dump_str(key)}: ${_json_dumps(rec[key])}`);
        }
        return `{${parts.join(", ")}}`;
    }
    return _dump_str(_py_str(value));
}

function _print(value: unknown): void {
    process.stdout.write(`${_json_dumps(value)}\n`);
}

export function _bus_bin(): string {
    const candidate = join(homedir(), ".local", "bin", "agent-bus");
    return existsSync(candidate) ? candidate : "agent-bus";
}

export function _run_bus(args: readonly string[]): string | null {
    try {
        const out: string = execFileSync(_bus_bin(), [...args], {
            encoding: "utf8",
            timeout: 30_000,
            stdio: ["ignore", "pipe", "pipe"],
        });
        return out.trim();
    } catch {
        return null;
    }
}

function _expand_home(raw: string): string {
    if (raw === "~") return homedir();
    if (raw.startsWith("~/")) return join(homedir(), raw.slice(2));
    return raw;
}

function _is_dir(p: string): boolean {
    try {
        return statSync(p).isDirectory();
    } catch {
        return false;
    }
}

function _is_file(p: string): boolean {
    try {
        return statSync(p).isFile();
    } catch {
        return false;
    }
}

function _brain_roots(payload: Rec, conv_id: string): string[] {
    const roots: string[] = [];
    const seen = new Set<string>();
    const add = (candidate: string | null): void => {
        if (!candidate || seen.has(candidate) || !_is_dir(candidate)) return;
        seen.add(candidate);
        roots.push(candidate);
    };

    const artifact_dir = _or_str(payload["artifactDirectoryPath"], "").trim();
    if (artifact_dir) {
        const expanded = _expand_home(artifact_dir);
        if (basename(expanded) === conv_id) add(dirname(expanded));
    }
    const transcript = _or_str(payload["transcriptPath"], "").trim();
    if (transcript) {
        let cur = dirname(_expand_home(transcript));
        while (true) {
            if (basename(cur) === conv_id) {
                add(dirname(cur));
                break;
            }
            const up = dirname(cur);
            if (up === cur) break;
            cur = up;
        }
    }
    const env_brain = _env("AGENT_BUS_AGY_BRAIN_DIR").trim();
    if (env_brain) add(_expand_home(env_brain));
    if (roots.length === 0) {
        for (const app_dir of ["antigravity-cli", "antigravity", "antigravity-ide"]) {
            add(join(homedir(), ".gemini", app_dir, "brain"));
        }
    }
    return roots;
}

export function _find_agy_parent(payload: Rec, conv_id: string): string | null {
    const env_parent = _env("AGENT_BUS_PARENT_SESSION").trim();
    if (env_parent) return env_parent;
    for (const key of _PARENT_PAYLOAD_KEYS) {
        const val = _or_str(payload[key], "").trim();
        if (val) return val.includes(":") ? val : `agy:${val}`;
    }
    if (!conv_id || !_SAFE_CONV_ID_RE.test(conv_id)) return null;
    const marker = `${conv_id}.json`;
    for (const root of _brain_roots(payload, conv_id)) {
        try {
            for (const entry of readdirSync(root, { withFileTypes: true })) {
                if (entry.name === conv_id || entry.isSymbolicLink() || !entry.isDirectory()) {
                    continue;
                }
                const sub_path = join(root, entry.name, ".system_generated", "subagents", marker);
                if (_is_file(sub_path)) {
                    return `agy:${entry.name}`;
                }
            }
        } catch {
            continue;
        }
    }
    return null;
}

export function _is_subagent(payload: Rec, conv_id: string = ""): boolean {
    const env_flag = _env("AGENT_BUS_SUBAGENT").trim().toLowerCase();
    if (env_flag === "1" || env_flag === "true" || env_flag === "yes" || env_flag === "on") {
        return true;
    }
    if (_env("AGENT_BUS_PARENT_SESSION").trim()) {
        return true;
    }
    for (const key of _SUBAGENT_PAYLOAD_KEYS) {
        if (_truthy(payload[key])) return true;
    }
    return _find_agy_parent(payload, conv_id) !== null;
}

export function _register_args(
    session_id: string,
    cwd: string,
    is_subagent: boolean = false,
    parent_session_id: string | null = null,
): string[] {
    const reg_args: string[] = ["--session", session_id, "register", "--cwd", cwd];
    const env_listen = _env("AGENT_BUS_LISTEN").trim().toLowerCase();
    if (_ALLOWED_LISTEN.has(env_listen)) {
        reg_args.push("--listen", env_listen);
    } else if (is_subagent && !env_listen) {
        reg_args.push("--listen", "off");
    }
    const env_role = _env("AGENT_BUS_ROLE").trim();
    if (env_role) {
        reg_args.push("--role", env_role);
    } else if (is_subagent) {
        reg_args.push("--role", "subagent");
    }
    const env_mode = _env("AGENT_BUS_MODE").trim().toLowerCase();
    if (_ALLOWED_MODES.has(env_mode)) {
        reg_args.push("--mode", env_mode);
    }
    if (parent_session_id) {
        reg_args.push("--parent", parent_session_id);
    }
    const env_alias = _env("AGENT_BUS_ALIAS").trim();
    if (env_alias) {
        reg_args.push("--alias", env_alias);
    }
    const env_model = _env("AGENT_BUS_MODEL").trim();
    if (env_model) {
        reg_args.push("--model", env_model);
    }
    return reg_args;
}

export function _session_state(session_id: string): [string, string, string, boolean] {
    const raw = _run_bus(["--session", session_id, "--json", "whoami"]);
    if (!raw) {
        return ["off", "peer", "peer", false];
    }
    try {
        const parsed: unknown = JSON.parse(raw);
        const parsed_rec = _record(parsed);
        const sess = _record(parsed_rec["session"]);
        return [
            _or_str(sess["listen_mode"], "off"),
            _or_str(sess["mode"], "peer"),
            _or_str(sess["role"], "peer"),
            _truthy(parsed_rec["waiter_active"]),
        ];
    } catch {
        return ["off", "peer", "peer", false];
    }
}

export function _wait_command(mode: string, session_id: string): string {
    // Pin the waiter to this conversation: process-level env ids can go stale when agy switches conversations.
    const cmd = `agent-bus --session ${session_id} wait --once --heartbeat --coalesce-ms 1500`;
    return mode === "subagent-host" ? `${cmd} --queues` : cmd;
}

export function _auto_wait_enabled(): boolean {
    const raw = (process.env["AGENT_BUS_AGY_AUTO_WAIT"] ?? "1").trim().toLowerCase();
    return raw !== "0" && raw !== "false" && raw !== "no" && raw !== "off";
}

function _read_payload(): Rec {
    try {
        const parsed: unknown = JSON.parse(readFileSync(0, "utf8"));
        return _record(parsed);
    } catch {
        return {};
    }
}

// Mirror of the Python inbox blocks: returns the digest text iff count > 0 and digest
// is truthy. Bad count literal (ValueError) -> null; bad count type (TypeError) propagates.
function _inbox_digest(raw_inbox: string | null): string | null {
    if (!raw_inbox) {
        return null;
    }
    try {
        const parsed: unknown = JSON.parse(raw_inbox);
        const parsed_rec = _record(parsed);
        const count_raw: unknown = "count" in parsed_rec ? parsed_rec["count"] : 0;
        const digest: unknown = parsed_rec["digest"];
        if (_py_int(count_raw) > 0 && _truthy(digest)) {
            return _py_str(digest);
        }
        return null;
    } catch (err: unknown) {
        if (err instanceof RangeError) {
            return null;
        }
        throw err;
    }
}

export function main(): number {
    const bridge = _env("AGENT_BUS_BRIDGE").trim().toLowerCase();
    if (bridge === "1" || bridge === "true" || bridge === "yes") {
        _print({});
        return 0;
    }

    const payload = _read_payload();

    const conv_raw: unknown = payload["conversationId"];
    const conv_env = _env("ANTIGRAVITY_CONVERSATION_ID");
    const conv_id = _py_str(_truthy(conv_raw) ? conv_raw : conv_env).trim();
    if (!conv_id) {
        _print({});
        return 0;
    }

    const session_id = `agy:${conv_id}`;
    const event = _or_str(payload["hookEventName"], "");
    const cwd_raw: unknown = payload["cwd"];
    const cwd = _truthy(cwd_raw) ? _py_str(cwd_raw) : process.cwd();
    const parent_session_id = _find_agy_parent(payload, conv_id);
    const is_subagent = _is_subagent(payload, conv_id) || parent_session_id !== null;

    if (event === "SessionStart") {
        _run_bus(_register_args(session_id, cwd, is_subagent, parent_session_id));
        _print({});
        return 0;
    }

    if (event === "PreInvocation") {
        // Register lazily if SessionStart did not run (e.g., resumed conversation).
        if (_run_bus(["--session", session_id, "heartbeat", "--status", "busy"]) === null) {
            _run_bus(_register_args(session_id, cwd, is_subagent, parent_session_id));
        }
        const state = _session_state(session_id);
        const listen_mode = state[0] ?? "off";
        const role = state[2] ?? "peer";
        const waiter_active = state[3] ?? false;
        if (listen_mode === "off" || role === "subagent" || (is_subagent && !_env("AGENT_BUS_LISTEN").trim())) {
            _print({});
            return 0;
        }
        let invocation_num = 0;
        try {
            const inv_raw: unknown = payload["invocationNum"];
            invocation_num = _py_int(_truthy(inv_raw) ? inv_raw : 0);
        } catch {
            invocation_num = 0;
        }
        const inbox_args: string[] = ["--session", session_id, "--json", "inbox", "--unread-only", "--auto-ack-info"];
        // Mid-turn or while a background waiter is armed, preempt only on urgent mail so
        // normal mail stays coalesced cleanly for turn-end / waiter delivery.
        if (waiter_active || invocation_num > 1) {
            inbox_args.push("--urgent-only");
        }
        const digest = _inbox_digest(_run_bus(inbox_args));
        if (digest !== null) {
            _print({
                injectSteps: [
                    {
                        systemMessage: {
                            systemMessage: digest,
                        },
                    },
                ],
            });
            return 0;
        }
        _print({});
        return 0;
    }

    if (event === "Stop") {
        if (_truthy(payload["continuationActive"]) || is_subagent) {
            // Never trap a subagent in the Stop hook; let it terminate.
            _print({});
            return 0;
        }
        _run_bus(["--session", session_id, "heartbeat", "--status", "idle"]);
        const state = _session_state(session_id);
        const listen_mode = state[0] ?? "off";
        const mode = state[1] ?? "peer";
        const role = state[2] ?? "peer";
        const waiter_active = state[3] ?? false;
        if (listen_mode === "off" || role === "subagent") {
            _print({});
            return 0;
        }

        const inbox_args: string[] = ["--session", session_id, "--json", "inbox", "--unread-only", "--auto-ack-info"];
        if (waiter_active) {
            inbox_args.push("--urgent-only");
        }
        const digest = _inbox_digest(_run_bus(inbox_args));
        if (digest !== null) {
            let reason = `Local agent-bus message arrived:\n\n${digest}`;
            if (!waiter_active && _auto_wait_enabled()) {
                const cmd = _wait_command(mode, session_id);
                reason +=
                    `\n\nBefore ending your turn, arm \`${cmd}\` in the background via ` +
                    "run_command (WaitMsBeforeAsync=500, IsDaemon=false, BypassSandbox=false, " +
                    "omit NotificationTimeoutSeconds) for proactive zero-polling push.";
            }
            _print({ decision: "continue", reason });
            return 0;
        }

        const term_reason = _or_str(payload["terminationReason"], "");
        if (!waiter_active && _auto_wait_enabled() && term_reason === "NO_TOOL_CALL") {
            const cmd = _wait_command(mode, session_id);
            _print({
                decision: "continue",
                reason:
                    `agent-bus live listening is enabled (listen=${listen_mode}) with no active ` +
                    `background waiter. Start \`${cmd}\` in the background using run_command ` +
                    "(WaitMsBeforeAsync=500, IsDaemon=false, BypassSandbox=false, omit " +
                    "NotificationTimeoutSeconds) so incoming peer messages wake this session " +
                    "proactively via kernel kqueue with zero polling, then end your turn briefly. " +
                    "(Run `agent-bus listen off` to disable live listening.)",
            });
            return 0;
        }

        _print({});
        return 0;
    }

    _print({});
    return 0;
}

// ---------------------------------------------------------------------------
// entry point (guarded: importing this module must be side-effect free)
// ---------------------------------------------------------------------------

const entry_arg = process.argv[1];
if (entry_arg !== undefined && import.meta.url === pathToFileURL(entry_arg).href) {
    try {
        process.exitCode = main();
    } catch (err: unknown) {
        process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
        process.exitCode = 1;
    }
}
