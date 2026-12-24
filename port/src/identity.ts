/** Extensible harness + native session identity detection and OS PID fingerprinting.
 *
 * TS port of src/agent_bus/identity.py (406L), slice 8/8. Public names mirror
 * Python 1:1; Python keyword-only args become a trailing options object.
 * `detect_identity` additionally accepts the single-options-object form the
 * cli.ts router uses (`detect_identity({harness, session, allow_human_fallback})`).
 *
 * shortcut: no libproc FFI in Node stdlib, so Darwin pid info comes from
 * `ps -o ppid=,comm=` / `ps -o lstart=` (execFile argv only), and lstart is
 * normalized to "<sec>.000000" (same convention as messaging.ts mirrors).
 * Python's libproc path yields "<sec>.<usec>"; forgiving compare lives in the
 * liveness mirror (health.ts). Upgrade if a native binding ever lands.
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { userInfo } from "node:os";
import type { DatabaseSync } from "node:sqlite";

export const HARNESS_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const NATIVE_ID_RE = /^[A-Za-z0-9._:@/-]{1,128}$/;
export const ALIAS_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/;
export const ROLE_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const MODEL_RE = /^[A-Za-z0-9._:/-]{1,128}$/;
export const MODEL_PATTERN_RE = /^[A-Za-z0-9._:/-]{1,128}(\*)?$/;

const _ENV_HARNESS_MAP: ReadonlyArray<readonly [string, string]> = [
    ["PI_SESSION_ID", "pi"],
    ["CLAUDE_CODE_SESSION_ID", "claude"],
    ["ANTIGRAVITY_CONVERSATION_ID", "agy"],
    ["OPENCODE_SESSION_ID", "opencode"],
];

export function validate_harness(harness: string): string {
    const value = harness.trim().toLowerCase();
    if (!HARNESS_RE.test(value)) {
        throw new Error(`Invalid harness slug ${JSON.stringify(harness)}: must match ${HARNESS_RE.source}`);
    }
    return value;
}

export function validate_native_id(native_id: string): string {
    const value = native_id.trim();
    if (!NATIVE_ID_RE.test(value)) {
        throw new Error(
            `Invalid native session id ${JSON.stringify(native_id)}: must match ${NATIVE_ID_RE.source}`,
        );
    }
    return value;
}

export function validate_alias(alias: string | null | undefined): string | null {
    if (alias === null || alias === undefined) return null;
    const value = alias.trim().replace(/^@+/, "").toLowerCase();
    if (!value) return null;
    if (!ALIAS_RE.test(value)) {
        throw new Error(`Invalid alias ${JSON.stringify(alias)}: must match ${ALIAS_RE.source}`);
    }
    return value;
}

export function validate_role(role: string): string {
    const value = role.trim().toLowerCase();
    if (!ROLE_RE.test(value)) {
        throw new Error(`Invalid role ${JSON.stringify(role)}: must match ${ROLE_RE.source}`);
    }
    return value;
}

export function validate_model(
    model: string | null | undefined,
    opts: { allow_wildcard?: boolean | undefined } = {},
): string | null {
    if (model === null || model === undefined) return null;
    const value = model.trim();
    if (!value) return null;
    const allowWildcard = opts.allow_wildcard ?? false;
    const pat = allowWildcard ? MODEL_PATTERN_RE : MODEL_RE;
    if (!pat.test(value)) {
        throw new Error(
            `Invalid model ${allowWildcard ? "pattern" : "slug"} ${JSON.stringify(model)}: must match ${pat.source}`,
        );
    }
    return value;
}

export function model_matches(
    session_model: string | null | undefined,
    required_model: string | null | undefined,
): boolean {
    // True iff `session_model` satisfies `required_model` (exact or trailing `*` prefix).
    if (!required_model) return true;
    if (!session_model) return false;
    const req = required_model.trim().toLowerCase();
    const actual = session_model.trim().toLowerCase();
    if (req.endsWith("*")) return actual.startsWith(req.slice(0, -1));
    return actual === req;
}

function _vendor_group(keys: readonly string[], vendor: string, out: Record<string, string>): void {
    for (const k of keys) out[k] = vendor;
}

export const MODEL_VENDOR_ALIASES: Record<string, string> = ((): Record<string, string> => {
    const m: Record<string, string> = {};
    _vendor_group(["claude", "opus", "sonnet", "haiku", "fable", "anthropic"], "anthropic", m);
    _vendor_group(["gpt", "chatgpt", "codex", "o", "openai"], "openai", m);
    _vendor_group(["gemini", "gemma", "google"], "google", m);
    _vendor_group(["llama", "meta"], "meta", m);
    _vendor_group(["qwen", "qwq", "alibaba"], "alibaba", m);
    _vendor_group(["mistral", "mixtral", "codestral", "devstral"], "mistral", m);
    _vendor_group(["kimi", "moonshot"], "moonshot", m);
    _vendor_group(["glm", "zhipu"], "zhipu", m);
    _vendor_group(["grok", "xai"], "xai", m);
    m["deepseek"] = "deepseek";
    return m;
})();

export function model_vendor(model: string | null | undefined): string | null {
    // Vendor of a model id (`bedrock.claude-opus-5-5` -> `anthropic`); None when unrecognised.
    for (const token of (model ?? "").toLowerCase().split(/[/.:@_\s-]+/)) {
        const match = /^[a-z]*/.exec(token);
        const prefix = match === null ? "" : match[0];
        const vendor = MODEL_VENDOR_ALIASES[prefix];
        if (vendor !== undefined) return vendor;
    }
    return null;
}

export function make_session_id(harness: string, native_id: string): string {
    return `${validate_harness(harness)}:${validate_native_id(native_id)}`;
}

export function parse_session_id(session_id: string): [string, string] {
    const raw = session_id.trim();
    const idx = raw.indexOf(":");
    if (idx === -1) {
        throw new Error(
            `Session id ${JSON.stringify(session_id)} must have '<harness>:<native_session_id>' format`,
        );
    }
    return [validate_harness(raw.slice(0, idx)), validate_native_id(raw.slice(idx + 1))];
}

function _human_username(): string {
    let raw: string;
    try {
        raw = userInfo().username;
    } catch {
        raw = process.env["USER"] ?? "local";
    }
    const cleaned = raw.trim().replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
    return (cleaned || "local").slice(0, 64);
}

export interface DetectIdentityOptions {
    harness?: string | null | undefined;
    session?: string | null | undefined;
    allow_human_fallback?: boolean | undefined;
}

export function detect_identity(
    harness: string | null | undefined,
    session: string | null | undefined,
    opts?: { allow_human_fallback?: boolean | undefined },
): [string, string, string];
export function detect_identity(opts: DetectIdentityOptions): [string, string, string];
export function detect_identity(
    a?: string | null | DetectIdentityOptions,
    b?: string | null,
    c?: { allow_human_fallback?: boolean | undefined },
): [string, string, string] {
    // Return (session_id, harness, native_session_id) from args or environment.
    let harness: string | null | undefined;
    let session: string | null | undefined;
    let allowHumanFallback = false;
    if (typeof a === "object" && a !== null) {
        harness = a.harness ?? null;
        session = a.session ?? null;
        allowHumanFallback = a.allow_human_fallback ?? false;
    } else {
        harness = a ?? null;
        session = b ?? null;
        allowHumanFallback = c?.allow_human_fallback ?? false;
    }

    if (session) {
        const raw = session.trim();
        if (raw.includes(":") && !harness) {
            const [h, n] = parse_session_id(raw);
            return [`${h}:${n}`, h, n];
        }
        if (harness) {
            const h = validate_harness(harness);
            const nRaw = raw.startsWith(`${h}:`) ? raw.slice(h.length + 1) : raw;
            const n = validate_native_id(nRaw);
            return [`${h}:${n}`, h, n];
        }
        throw new Error(
            `Pass --harness alongside --session ${JSON.stringify(raw)} or use '<harness>:<native_id>'`,
        );
    }

    const explicit = (process.env["AGENT_BUS_SESSION_ID"] ?? "").trim();
    if (explicit && explicit.includes(":")) {
        const [h, n] = parse_session_id(explicit);
        if (harness && validate_harness(harness) !== h) {
            throw new Error(
                `--harness ${JSON.stringify(harness)} conflicts with AGENT_BUS_SESSION_ID=${JSON.stringify(explicit)}`,
            );
        }
        return [`${h}:${n}`, h, n];
    }

    const envHarness = (process.env["AGENT_BUS_HARNESS"] ?? "").trim();
    const envNative = (process.env["AGENT_BUS_NATIVE_SESSION_ID"] ?? "").trim();
    if ((harness || envHarness) && envNative) {
        const h = validate_harness(harness ?? envHarness);
        const n = validate_native_id(envNative);
        return [`${h}:${n}`, h, n];
    }

    for (const [envKey, detectedHarness] of _ENV_HARNESS_MAP) {
        const val = (process.env[envKey] ?? "").trim();
        if (val) {
            if (harness && validate_harness(harness) !== detectedHarness) continue;
            const n = validate_native_id(val);
            return [`${detectedHarness}:${n}`, detectedHarness, n];
        }
    }

    // Generic Command Code / `cmd` harness: Command Code does not export a
    // harness-native *_SESSION_ID to its tool shells (the SessionStart hook
    // learns the id from its JSON payload / COMMANDCODE_SESSION_ID, see
    // adapters/cmd/hooks/cmd-hook.py). A plain agent shell only carries the
    // per-conversation scratchpad path, e.g.
    // /private/tmp/commandcode-<uid>/<session-uuid>/scratchpad. Recover the
    // registered `cmd:<uuid>` identity. This is the lowest-precedence agent
    // identity (explicit --session, AGENT_BUS_SESSION_ID and the four harness
    // env vars all win) but it resolves before the human fallback: a Command
    // Code tool shell is an attested agent tree (owner pid matches the cmd
    // registration), not the bare operator terminal. It only selects the id;
    // pid+start/ancestry attestation is unchanged.
    if (!(harness && validate_harness(harness) !== "cmd")) {
        let ccNative = (process.env["COMMANDCODE_SESSION_ID"] ?? "").trim().replace(/^cmd:/, "");
        if (!ccNative) {
            const scratch = (process.env["COMMANDCODE_SCRATCHPAD"] ?? "").trim();
            if (scratch) {
                const parts = scratch.split(/[\\/]+/).filter((p): boolean => p.length > 0);
                const tail = (parts[parts.length - 1] ?? "").toLowerCase();
                let cand =
                    tail === "scratchpad" && parts.length >= 2 ? (parts[parts.length - 2] ?? "") : "";
                if (!cand) {
                    const m =
                        /([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/.exec(
                            scratch,
                        );
                    cand = m === null ? "" : (m[1] ?? "");
                }
                ccNative = cand.trim();
            }
        }
        if (ccNative) {
            const n = validate_native_id(ccNative);
            return [`cmd:${n}`, "cmd", n];
        }
    }

    if (allowHumanFallback && !harness) {
        const user = _human_username();
        return [`human:${user}`, "human", user];
    }

    throw new Error(
        "Could not auto-detect harness session id. Set PI_SESSION_ID / " +
            "CLAUDE_CODE_SESSION_ID / ANTIGRAVITY_CONVERSATION_ID / OPENCODE_SESSION_ID / " +
            "COMMANDCODE_SESSION_ID / AGENT_BUS_SESSION_ID, or pass --session <harness>:<native_id> " +
            "(Command Code/cmd: the hook registers cmd:<id>; COMMANDCODE_SCRATCHPAD is auto-parsed).",
    );
}

// ---------------------------------------------------------------------------
// OS PID fingerprinting (libproc on macOS in Python; ps//proc here)
// ---------------------------------------------------------------------------

function _ps(args: readonly string[]): string | null {
    try {
        const out = execFileSync("ps", [...args], {
            encoding: "utf8",
            // Python's darwin path uses libproc in-process (no subprocess);
            // `ps` under load can exceed 2s and a timeout here silently
            // degrades attestation (sender_verified=0, dead owner pid).
            timeout: 10000,
            stdio: ["ignore", "pipe", "pipe"],
        });
        const t = out.trim();
        return t ? t : null;
    } catch {
        return null;
    }
}

let _LINUX_BOOT_ID: string | null = null;

function _linux_boot_id(): string {
    if (_LINUX_BOOT_ID === null) {
        try {
            _LINUX_BOOT_ID = readFileSync("/proc/sys/kernel/boot_id", "utf8").trim() || "noboot";
        } catch {
            _LINUX_BOOT_ID = "noboot";
        }
    }
    return _LINUX_BOOT_ID;
}

function _linux_stat_fields(pid: number): string[] | null {
    let raw: string;
    try {
        raw = readFileSync(`/proc/${pid}/stat`, "utf8");
    } catch {
        return null;
    }
    const rparen = raw.lastIndexOf(")");
    if (rparen < 0) return null;
    return raw.slice(rparen + 2).split(/\s+/).filter((s: string): boolean => s.length > 0);
}

function _linux_comm(pid: number): string | null {
    let raw: string;
    try {
        raw = readFileSync(`/proc/${pid}/stat`, "utf8");
    } catch {
        return null;
    }
    const lparen = raw.indexOf("(");
    const rparen = raw.lastIndexOf(")");
    if (lparen < 0 || rparen <= lparen) return null;
    return raw.slice(lparen + 1, rparen).toLowerCase();
}

// shortcut: one `ps -ax` snapshot per process instead of one ps spawn per
// ancestor level (each spawn ~0.3s on macOS; ancestor walks are 16-32 deep
// and pushed CLI register past the adapters' 5s bus timeout, where Python's
// in-process libproc was free). Ancestry is immutable per pid lifetime;
// snapshot misses (pids started after the snapshot) fall back to single-pid ps.
let _PS_SNAPSHOT: Map<number, [number, string]> | null = null;

function _snapshot_parent_and_comm(pid: number): [number, string] | null {
    if (_PS_SNAPSHOT === null) {
        const out = _ps(["-ax", "-o", "pid=,ppid=,comm="]);
        if (out !== null) {
            const map = new Map<number, [number, string]>();
            for (const line of out.split("\n")) {
                const m = /^(\d+)\s+(\d+)\s+(.*)$/.exec(line.trim());
                if (m !== null) {
                    map.set(Number(m[1]), [Number(m[2]), (m[3] ?? "").trim().toLowerCase()]);
                }
            }
            if (map.size > 0) {
                _PS_SNAPSHOT = map;
            }
        }
    }
    return _PS_SNAPSHOT?.get(pid) ?? null;
}

export function pid_parent(pid: number): number | null {
    // Parent pid via /proc stat (Linux) or `ps` fallback (macOS: no libproc in Node).
    if (pid <= 1) {
        return null;
    }
    if (process.platform.startsWith("linux")) {
        const fields = _linux_stat_fields(pid);
        if (fields !== null && fields.length > 1) {
            const v = fields[1];
            return v !== undefined && /^\d+$/.test(v) ? Number(v) : null;
        }
        return null;
    }
    const snapParent = _snapshot_parent_and_comm(pid);
    if (snapParent !== null) return snapParent[0];
    const out = _ps(["-p", String(pid), "-o", "ppid="]);
    if (out === null) return null;
    return /^\d+$/.test(out) ? Number(out) : null;
}

function _parent_and_comm_uncached(pid: number): [number, string] | null {
    // Return (ppid, comm) for `pid` via /proc (Linux) or `ps`, or None if unavailable.
    if (pid <= 1) {
        return null;
    }
    if (process.platform.startsWith("linux")) {
        const fields = _linux_stat_fields(pid);
        const comm = _linux_comm(pid);
        const v = fields === null ? undefined : fields[1];
        if (v === undefined || comm === null || !/^\d+$/.test(v)) return null;
        return [Number(v), comm];
    }
    const snap = _snapshot_parent_and_comm(pid);
    if (snap !== null) return snap;
    const out = _ps(["-p", String(pid), "-o", "ppid=,comm="]);
    if (out === null) return null;
    const sp = out.search(/\s/);
    if (sp === -1) return null;
    const ppidStr = out.slice(0, sp).trim();
    if (!/^\d+$/.test(ppidStr)) return null;
    return [Number(ppidStr), out.slice(sp).trim().toLowerCase()];
}

// Process ancestry and start times are immutable for a pid's lifetime, and a
// single CLI invocation otherwise re-spawns `ps` for the same pids many times
// (10+ per send/status); under load each spawn could burn the 2s ps timeout
// and flip verify_caller to unverified. Cache successes per process.
const _PARENT_COMM_CACHE = new Map<number, [number, string]>();

export function _parent_and_comm(pid: number): [number, string] | null {
    const hit = _PARENT_COMM_CACHE.get(pid);
    if (hit !== undefined) return hit;
    const v = _parent_and_comm_uncached(pid);
    if (v !== null) _PARENT_COMM_CACHE.set(pid, v);
    return v;
}

function _pid_start_time_uncached(pid: number): string | null {
    // Return OS process start timestamp (sandbox-safe: /proc on Linux, `ps` fallback elsewhere).
    if (pid <= 0) {
        return null;
    }
    if (process.platform.startsWith("linux")) {
        const fields = _linux_stat_fields(pid);
        if (fields !== null && fields.length > 19) {
            const v = fields[19];
            if (v !== undefined) return `${_linux_boot_id()}:${v}`;
        }
        return null;
    }
    const out = _ps(["-p", String(pid), "-o", "lstart="]);
    if (out === null) return null;
    const ms = Date.parse(out);
    if (Number.isNaN(ms)) return out;
    return `${Math.floor(ms / 1000)}.000000`;
}

const _PID_START_CACHE = new Map<number, string>();

export function pid_start_time(pid: number): string | null {
    const hit = _PID_START_CACHE.get(pid);
    if (hit !== undefined) return hit;
    const v = _pid_start_time_uncached(pid);
    if (v !== null) _PID_START_CACHE.set(pid, v);
    return v;
}

export interface SessionSnapshot {
    pid: number;
    pid_start: string;
    role: string;
    project: string;
}

export function session_snapshot(conn: DatabaseSync, session_id: string): SessionSnapshot | null {
    // Sender incarnation snapshot from the sessions row (call inside writer tx).
    const row: Record<string, unknown> | undefined = conn
        .prepare("SELECT pid, pid_start, role, project FROM sessions WHERE session_id = ?")
        .get(session_id) as Record<string, unknown> | undefined;
    if (row === undefined) return null;
    return {
        pid: Number(row["pid"] ?? 0),
        pid_start: String(row["pid_start"] ?? ""),
        role: String(row["role"] ?? ""),
        project: String(row["project"] ?? ""),
    };
}

const _SHELL_NAMES: ReadonlySet<string> = new Set([
    "sh",
    "zsh",
    "bash",
    "dash",
    "fish",
    "python",
    "python3",
    "env",
]);

export function find_long_lived_ancestor_pid(harness: string | null = null): number | null {
    // Walk process ancestors to find the enclosing long-lived harness (skipping transient shells).
    const hint = (harness ?? "").trim().toLowerCase();
    let hintTokens: readonly string[] = [];
    if (hint === "agy") hintTokens = ["antigravity", "language_server", "agy"];
    else if (hint === "claude") hintTokens = ["claude"];
    else if (hint === "pi") hintTokens = ["pi", "node"];
    else if (hint === "opencode") hintTokens = ["opencode", "bun", "node"];
    else if (hint) hintTokens = [hint];

    let cur = process.ppid;
    let firstNonShell: number | null = null;
    const visited = new Set<number>();
    for (let i = 0; i < 16; i++) {
        if (cur <= 1 || visited.has(cur)) break;
        visited.add(cur);
        const info = _parent_and_comm(cur);
        if (info === null) break;
        const [ppid, comm] = info;
        const base = (comm.split("/").pop() ?? comm).replace(/^-+/, "");
        if (hintTokens.some((tok: string): boolean => base.includes(tok))) return cur;
        if (firstNonShell === null && !_SHELL_NAMES.has(base)) firstNonShell = cur;
        cur = ppid;
    }
    return firstNonShell;
}

export interface ResolveOwnerPidOptions {
    explicit_pid?: number | null | undefined;
    pid?: number | null | undefined;
    harness?: string | null | undefined;
}

export function resolve_owner_pid(
    explicit_pid?: number | null,
    harness?: string | null,
): [number, string];
export function resolve_owner_pid(opts: ResolveOwnerPidOptions): [number, string];
export function resolve_owner_pid(
    a: number | null | ResolveOwnerPidOptions = null,
    harness: string | null = null,
): [number, string] {
    // Return (pid, pid_start) for the owning harness process.
    let explicitPid: number | null;
    let hint: string | null;
    if (typeof a === "object" && a !== null) {
        explicitPid = a.explicit_pid ?? a.pid ?? null;
        hint = a.harness ?? null;
    } else {
        explicitPid = a ?? null;
        hint = harness;
    }
    let pid: number | null = explicitPid;
    if (pid === null) {
        const envPid = (process.env["AGENT_BUS_OWNER_PID"] ?? "").trim();
        if (/^\d+$/.test(envPid) && Number(envPid) > 0) pid = Number(envPid);
    }
    if (pid === null) pid = find_long_lived_ancestor_pid(hint);
    if (pid === null) {
        const ppid = process.ppid;
        pid = ppid > 1 ? ppid : process.pid;
    }
    let start = pid_start_time(pid);
    if (start === null) {
        pid = process.pid;
        start = pid_start_time(pid) ?? "unknown";
    }
    return [pid, start];
}
