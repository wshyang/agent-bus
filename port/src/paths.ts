/** Filesystem paths and project detection for agent-bus (strictly local, sandbox-safe). */

import { execFileSync } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const _SAFE_NAME_RE = /[^A-Za-z0-9._-]+/g;
const _PROJECT_RE = /^[A-Za-z0-9._-]{1,128}$/;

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

function _is_symlink(p: string): boolean {
    try {
        return lstatSync(p).isSymbolicLink();
    } catch {
        return false;
    }
}

function _mode(p: string): number {
    return lstatSync(p).mode & 0o7777;
}

function _resolve_path(p: string): string {
    try {
        return realpathSync(p);
    } catch {
        return path.resolve(p);
    }
}

export function bus_root(override: string | null = null): string {
    if (override !== null) return _expanduser(override);
    const env_dir = (process.env["AGENT_BUS_DIR"] ?? "").trim();
    if (env_dir) return _expanduser(env_dir);
    return path.join("/tmp", `agent-bus-${_uid()}`);
}

export function ensure_root(override: string | null = null): string {
    const root = bus_root(override);
    if (_is_symlink(root)) {
        throw new Error(`Refusing symlinked bus root: ${root}`);
    }
    mkdirSync(root, { mode: 0o700, recursive: true });
    const st = lstatSync(root);
    if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error(`Bus root is not a regular directory: ${root}`);
    }
    if (st.uid !== _uid()) {
        throw new Error(
            `Bus root ${root} is owned by uid ${st.uid}, expected ${_uid()}`,
        );
    }
    if ((st.mode & 0o7777) !== 0o700) {
        chmodSync(root, 0o700);
    }
    for (const sub of ["spools", "waiters", "artifacts", "worktrees", "context-packs"]) {
        const sub_path = path.join(root, sub);
        if (_is_symlink(sub_path)) {
            throw new Error(`Refusing symlinked bus subdirectory: ${sub_path}`);
        }
        try {
            mkdirSync(sub_path, { mode: 0o700 });
        } catch (e: unknown) {
            const code = e instanceof Error ? (e as NodeJS.ErrnoException).code : undefined;
            if (code !== "EEXIST") throw e;
        }
        if (_mode(sub_path) !== 0o700) {
            chmodSync(sub_path, 0o700);
        }
    }
    return root;
}

export function db_path(root: string | null = null): string {
    return path.join(ensure_root(root), "bus.db");
}

export function spools_dir(root: string | null = null): string {
    return path.join(ensure_root(root), "spools");
}

export function waiters_dir(root: string | null = null): string {
    return path.join(ensure_root(root), "waiters");
}

export function artifacts_dir(root: string | null = null): string {
    return path.join(ensure_root(root), "artifacts");
}

export function worktrees_dir(root: string | null = null): string {
    return path.join(ensure_root(root), "worktrees");
}

export function context_packs_dir(root: string | null = null): string {
    return path.join(ensure_root(root), "context-packs");
}

export function archive_dir(override: string | null = null): string {
    if (override !== null) return _expanduser(override);
    return path.join(homedir(), ".local", "state", "agent-bus", "archive");
}

export function safe_spool_name(session_id: string): string {
    const cleaned = session_id.trim().replace(_SAFE_NAME_RE, "_");
    if (!cleaned) {
        throw new Error("Empty session_id cannot map to spool filename");
    }
    return `${cleaned}.ndjson`;
}

export function spool_path(session_id: string, root: string | null = null): string {
    return path.join(spools_dir(root), safe_spool_name(session_id));
}

export function waiter_lock_path(session_id: string, root: string | null = null): string {
    const cleaned = session_id.trim().replace(_SAFE_NAME_RE, "_");
    if (!cleaned) {
        throw new Error("Empty session_id cannot map to waiter lock filename");
    }
    return path.join(waiters_dir(root), `${cleaned}.lock`);
}

export function daemon_lock_path(root: string | null = null): string {
    return path.join(ensure_root(root), "daemon.lock");
}

export function normalize_project(project: string): string {
    const cleaned = project.trim();
    if (!cleaned || !_PROJECT_RE.test(cleaned)) {
        throw new Error(
            `Invalid project slug ${JSON.stringify(project)}: must match ${_PROJECT_RE.source}`,
        );
    }
    return cleaned;
}

function _git_stdout(target: string, args: string[]): string | null {
    try {
        const proc = execFileSync("git", ["-C", target, ...args], {
            encoding: "utf8",
            timeout: 2000,
        });
        const val = proc.trim();
        return val ? val : null;
    } catch {
        return null;
    }
}

function _resolve_git_common_dir(target: string): string | null {
    const raw = _git_stdout(target, ["rev-parse", "--git-common-dir"]);
    if (!raw) {
        return null;
    }
    let p = raw;
    if (!path.isAbsolute(p)) {
        p = path.join(target, p);
    }
    return _resolve_path(p);
}

export function detect_repo_root(cwd: string | null = null): string | null {
    /** Return the canonical main repository root across linked Git worktrees. */
    const target = cwd ? _resolve_path(_expanduser(cwd)) : process.cwd();
    const common = _resolve_git_common_dir(target);
    if (common !== null && path.basename(common) === ".git") {
        return path.dirname(common);
    }
    const top = _git_stdout(target, ["rev-parse", "--show-toplevel"]);
    if (top) {
        return _resolve_path(top);
    }
    return null;
}

export function detect_project(cwd: string | null = null): string {
    const target = cwd ? _resolve_path(_expanduser(cwd)) : process.cwd();
    const common = _resolve_git_common_dir(target);
    if (common !== null) {
        let raw_name: string | null = null;
        const common_name = path.basename(common);
        if (common_name === ".git") {
            raw_name = path.basename(path.dirname(common));
        } else if (common_name.endsWith(".git") && common_name.length > 4) {
            raw_name = common_name.slice(0, common_name.length - 4);
        }
        if (raw_name) {
            const slug = raw_name.replace(_SAFE_NAME_RE, "_").replace(/^_+|_+$/g, "");
            if (slug) {
                return slug.slice(0, 128);
            }
        }
    }
    const top = _git_stdout(target, ["rev-parse", "--show-toplevel"]);
    if (top) {
        const slug = path.basename(top).replace(_SAFE_NAME_RE, "_").replace(/^_+|_+$/g, "");
        if (slug) {
            return slug.slice(0, 128);
        }
    }
    return "_global";
}
