/** Private per-user manifest used to distinguish updates from local edits.
 *
 * TypeScript port of `src/agent_bus/skill_manager/state.py`. Public names
 * mirror the Python module 1:1 (snake_case); Python `ValueError` becomes a
 * plain `Error` with the same message, the frozen dataclass becomes a
 * readonly class with a `key` getter, and `Path` parameters become strings.
 * JSON is parsed as `unknown` and narrowed field by field (never `as any`);
 * duplicate-key detection reuses the strict parser from `./catalog.ts`.
 * `~user` long-form expansion is left unexpanded (same shortcut as
 * `./paths.ts` in the sibling slices).
 */

import { randomBytes } from "node:crypto";
import {
    chmodSync,
    closeSync,
    constants,
    fchmodSync,
    fstatSync,
    fsyncSync,
    lstatSync,
    mkdirSync,
    openSync,
    readSync,
    realpathSync,
    renameSync,
    statSync,
    unlinkSync,
    writeSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { TextDecoder } from "node:util";

import { _is_printable, parse_json_unique, SUPPORTED_HARNESSES } from "./catalog.ts";

const _SCHEMA_VERSION = 1;
const _MAX_STATE_BYTES = 1024 * 1024;
const _SKILL_ID_RE = /^[\p{L}\p{N}-]+$/u;

export class StateError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "StateError";
    }
}

export class ManagedInstall {
    readonly target: string;
    readonly skill_id: string;
    readonly path: string;
    readonly source_revision: string;
    readonly content_sha256: string;

    constructor(target: string, skill_id: string, path: string, source_revision: string, content_sha256: string) {
        this.target = target;
        this.skill_id = skill_id;
        this.path = path;
        this.source_revision = source_revision;
        this.content_sha256 = content_sha256;
    }

    get key(): string {
        return `${this.target}:${this.skill_id}:${this.path}`;
    }
}

function _expanduser(p: string): string {
    if (p === "~") return homedir();
    if (p.startsWith("~/")) return path.join(homedir(), p.slice(2));
    return p;
}

/** Lexical absolute normalization (Python `os.path.abspath` analogue). */
function _abspath(p: string): string {
    return path.resolve(p);
}

/** Resolve as much of `p` as exists (Python `Path.resolve(strict=False)` analogue). */
function _resolve_lenient(p: string): string {
    const abs = path.resolve(p);
    let current = abs;
    const rest: string[] = [];
    for (;;) {
        try {
            const real = realpathSync(current);
            return rest.length > 0 ? path.join(real, ...rest) : real;
        } catch {
            const parent = path.dirname(current);
            if (parent === current) return abs;
            rest.unshift(path.basename(current));
            current = parent;
        }
    }
}

function _is_symlink(p: string): boolean {
    try {
        return lstatSync(p).isSymbolicLink();
    } catch {
        return false;
    }
}

function _lexists(p: string): boolean {
    try {
        lstatSync(p);
        return true;
    } catch {
        return false;
    }
}

function _exists_follow(p: string): boolean {
    try {
        statSync(p);
        return true;
    } catch {
        return false;
    }
}

function _is_dir_follow(p: string): boolean {
    try {
        return statSync(p).isDirectory();
    } catch {
        return false;
    }
}

/** Relative path from `base` to `target`, or null when `target` escapes `base`. Empty string when equal. */
function _relative_or_null(base: string, target: string): string | null {
    const rel = path.relative(base, target);
    if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
    return rel;
}

function _text(value: unknown, field: string): string {
    if (typeof value !== "string" || !value || [...value].length > 4096 || !_is_printable(value)) {
        throw new StateError(`state ${field} must be a non-empty printable string`);
    }
    return value;
}

function _is_plain_object(value: unknown): boolean {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function _keys_equal(obj: Record<string, unknown>, expected: readonly string[]): boolean {
    const keys = Object.keys(obj).sort();
    const wanted = [...expected].sort();
    return keys.length === wanted.length && keys.every((key, index) => key === wanted[index]);
}

/** Escape non-ASCII inside JSON strings so output bytes match Python `json.dumps(..., ensure_ascii=True)`. */
function _escape_non_ascii(text: string): string {
    let result = "";
    let in_string = false;
    let escaped = false;
    for (let i = 0; i < text.length; i += 1) {
        const ch = text.charAt(i);
        if (in_string && !escaped && ch.charCodeAt(0) > 0x7e) {
            result += `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`;
            continue;
        }
        result += ch;
        if (escaped) {
            escaped = false;
        } else if (in_string && ch === "\\") {
            escaped = true;
        } else if (ch === '"') {
            in_string = !in_string;
        }
    }
    return result;
}

export class StateStore {
    readonly home: string;
    readonly state_home: string;
    readonly directory: string;
    readonly path: string;
    private _installs: Map<string, ManagedInstall> = new Map<string, ManagedInstall>();

    constructor(home: string, state_home: string | null = null) {
        this.home = _resolve_lenient(_expanduser(home));
        let configured: string;
        if (state_home) {
            configured = state_home;
        } else if (process.env["XDG_STATE_HOME"]) {
            configured = process.env["XDG_STATE_HOME"] as string;
        } else {
            configured = path.join(this.home, ".local", "state");
        }
        configured = _expanduser(configured);
        if (!path.isAbsolute(configured)) {
            throw new StateError("XDG_STATE_HOME must be absolute");
        }
        this.state_home = _abspath(configured);
        this.directory = path.join(this.state_home, "agent-bus", "skill-manager");
        this.path = path.join(this.directory, "state.json");
    }

    private _decode(raw: unknown): Map<string, ManagedInstall> {
        if (!_is_plain_object(raw) || !_keys_equal(raw as Record<string, unknown>, ["schema_version", "installations"])) {
            throw new StateError("state file has unsupported fields");
        }
        const obj = raw as Record<string, unknown>;
        const schema_version = obj["schema_version"];
        if (typeof schema_version !== "number" || !Number.isInteger(schema_version) || schema_version !== 1) {
            throw new StateError("state schema version is unsupported");
        }
        const installs = obj["installations"];
        if (!Array.isArray(installs)) {
            throw new StateError("state installations must be an array");
        }
        const result = new Map<string, ManagedInstall>();
        for (const item of installs as unknown[]) {
            if (!_is_plain_object(item) || !_keys_equal(item as Record<string, unknown>, ["target", "skill_id", "path", "source_revision", "content_sha256"])) {
                throw new StateError("state installation record has unsupported fields");
            }
            const record = item as Record<string, unknown>;
            const install = new ManagedInstall(
                _text(record["target"], "target"),
                _text(record["skill_id"], "skill_id"),
                _text(record["path"], "path"),
                _text(record["source_revision"], "source_revision"),
                _text(record["content_sha256"], "content_sha256"),
            );
            if (!SUPPORTED_HARNESSES.has(install.target)) {
                throw new StateError(`unsupported state target: ${install.target}`);
            }
            if (!_SKILL_ID_RE.test(install.skill_id)) {
                throw new StateError("state skill_id is invalid");
            }
            if (install.path.startsWith("/") || install.path.split("/").includes("..") || install.path.includes("\\")) {
                throw new StateError("state path must be relative and cannot traverse parents");
            }
            if (install.content_sha256.length !== 64 || !/^[0-9a-f]+$/.test(install.content_sha256)) {
                throw new StateError("state content_sha256 must be lowercase SHA-256");
            }
            if (result.has(install.key)) {
                throw new StateError(`duplicate state installation: ${install.key}`);
            }
            result.set(install.key, install);
        }
        return result;
    }

    load(): this {
        this._check_directories(false);
        if (!_exists_follow(this.path) && !_is_symlink(this.path)) {
            this._installs = new Map<string, ManagedInstall>();
            return this;
        }
        if (_is_symlink(this.path)) {
            throw new StateError("state file must not be a symlink");
        }
        const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
        let fd: number | null = null;
        try {
            fd = openSync(this.path, flags);
            const info = fstatSync(fd);
            if (!info.isFile()) {
                throw new StateError("state path is not a regular file");
            }
            if (info.size > _MAX_STATE_BYTES) {
                throw new StateError("state file exceeds size limit");
            }
            const chunks: Buffer[] = [];
            let total = 0;
            const buf = Buffer.alloc(64 * 1024);
            for (;;) {
                const count = readSync(fd, buf, 0, buf.length, null);
                if (count <= 0) break;
                chunks.push(Buffer.from(buf.subarray(0, count)));
                total += count;
                if (total > _MAX_STATE_BYTES) {
                    throw new StateError("state file exceeds size limit");
                }
            }
            const raw_text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
            const raw = parse_json_unique(raw_text, "duplicate state key");
            this._installs = this._decode(raw);
        } catch (exc: unknown) {
            if (exc instanceof StateError) throw exc;
            if (exc instanceof Error) throw new StateError(`could not read state file: ${exc.message}`);
            throw exc;
        } finally {
            if (fd !== null) {
                try {
                    closeSync(fd);
                } catch {
                    // already closed
                }
            }
        }
        return this;
    }

    relative_path(p: string): string {
        const abs = _abspath(p);
        const rel = _relative_or_null(this.home, abs);
        if (rel === null) {
            throw new StateError("managed installation path must be under the user's home");
        }
        if (rel === "") return ".";
        if (rel.split(path.sep).includes("..")) {
            throw new StateError("managed installation path is invalid");
        }
        return rel.split(path.sep).join("/");
    }

    get(target: string, skill_id: string, p: string): ManagedInstall | null {
        const relative = this.relative_path(p);
        const exact = this._installs.get(`${target}:${skill_id}:${relative}`);
        if (exact !== undefined) return exact;
        for (const item of this._installs.values()) {
            if (item.skill_id === skill_id && item.path === relative) return item;
        }
        return null;
    }

    record(target: string, skill_id: string, p: string, source_revision: string, content_sha256: string): void {
        const install = new ManagedInstall(
            _text(target, "target"),
            _text(skill_id, "skill_id"),
            this.relative_path(p),
            _text(source_revision, "source_revision"),
            _text(content_sha256, "content_sha256"),
        );
        if (install.content_sha256.length !== 64 || !/^[0-9a-f]+$/.test(install.content_sha256)) {
            throw new StateError("content_sha256 must be lowercase SHA-256");
        }
        for (const [key, current] of [...this._installs.entries()]) {
            if (current.skill_id === install.skill_id && current.path === install.path) {
                this._installs.set(
                    key,
                    new ManagedInstall(current.target, current.skill_id, current.path, current.source_revision, install.content_sha256),
                );
            }
        }
        this._installs.set(install.key, install);
    }

    private _check_directories(create: boolean): void {
        if (_is_symlink(this.home) || !_is_dir_follow(this.home)) {
            throw new StateError("user home must be a real directory");
        }
        let current = this.home;
        let relative_parts: string[];
        const rel = _relative_or_null(this.home, this.state_home);
        if (rel === null) {
            current = this.state_home;
            if (_is_symlink(current)) {
                throw new StateError(`state directory must not be a symlink: ${current}`);
            }
            if (!_exists_follow(current)) {
                if (!create) return;
                mkdirSync(current, { mode: 0o700, recursive: true });
            } else if (!_is_dir_follow(current)) {
                throw new StateError(`state path is not a directory: ${current}`);
            }
            relative_parts = ["agent-bus", "skill-manager"];
        } else {
            relative_parts = [...rel.split(path.sep).filter((part) => part !== "" && part !== "."), "agent-bus", "skill-manager"];
        }
        for (const part of relative_parts) {
            current = path.join(current, part);
            if (_is_symlink(current)) {
                throw new StateError(`state directory must not be a symlink: ${current}`);
            }
            if (_lexists(current)) {
                if (!_is_dir_follow(current)) {
                    throw new StateError(`state path is not a directory: ${current}`);
                }
            } else if (create) {
                mkdirSync(current, { mode: 0o700 });
            }
        }
        if (current === this.directory && _exists_follow(current)) {
            chmodSync(current, 0o700);
        }
    }

    private _ensure_directory(): void {
        this._check_directories(true);
    }

    save(): void {
        this._ensure_directory();
        if (_is_symlink(this.path)) {
            throw new StateError("state file must not be a symlink");
        }
        const installations = [...this._installs.entries()]
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(([, item]) => ({
                content_sha256: item.content_sha256,
                path: item.path,
                skill_id: item.skill_id,
                source_revision: item.source_revision,
                target: item.target,
            }));
        const payload = { installations, schema_version: _SCHEMA_VERSION };
        const encoded_text = `${_escape_non_ascii(JSON.stringify(payload, null, 2))}\n`;
        const encoded = Buffer.from(encoded_text, "utf8");
        if (encoded.length > _MAX_STATE_BYTES) {
            throw new StateError("state file exceeds size limit");
        }
        let temp_name = "";
        let fd: number | null = null;
        for (let attempt = 0; attempt < 10 && fd === null; attempt += 1) {
            temp_name = path.join(this.directory, `.state-${randomBytes(8).toString("hex")}.tmp`);
            try {
                fd = openSync(temp_name, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
            } catch (exc: unknown) {
                const code = exc instanceof Error ? (exc as NodeJS.ErrnoException).code : undefined;
                if (code !== "EEXIST" || attempt === 9) throw exc;
            }
        }
        if (fd === null) {
            throw new StateError("could not create temporary state file");
        }
        try {
            fchmodSync(fd, 0o600);
            let written = 0;
            while (written < encoded.length) {
                written += writeSync(fd, encoded, written, encoded.length - written, null);
            }
            fsyncSync(fd);
            closeSync(fd);
            fd = null;
            renameSync(temp_name, this.path);
            const directory_fd = openSync(this.directory, constants.O_RDONLY);
            try {
                fsyncSync(directory_fd);
            } finally {
                closeSync(directory_fd);
            }
        } catch (exc: unknown) {
            if (fd !== null) {
                try {
                    closeSync(fd);
                } catch {
                    // already closed
                }
            }
            try {
                unlinkSync(temp_name);
            } catch {
                // temp file may already be gone
            }
            throw exc;
        }
    }
}

