/** Code-owned source resolution and safe skill-tree materialization.
 *
 * TypeScript port of `src/agent_bus/skill_manager/sources.py`. Public names
 * mirror the Python module 1:1 (snake_case); Python `ValueError` becomes a
 * plain `Error` with the same message, the frozen dataclass becomes a
 * readonly class, `Path` parameters become strings, and keyword-only
 * arguments become a single options object.
 *
 * Node's stdlib has no tar reader, so npm archives are parsed by a small
 * hand-written ustar/PAX/GNU-longname reader over the gunzipped bytes.
 * Selection semantics (member counting, `package/` prefix filtering,
 * subpath matching, size caps, duplicate detection) mirror `_extract_tar_subpath`
 * exactly; pseudo-entries (pax/longname headers) are consumed internally
 * like CPython's `tarfile` rather than yielded as members.
 */

import { createHash } from "node:crypto";
import {
    closeSync,
    constants,
    copyFileSync,
    fstatSync,
    lstatSync,
    mkdirSync,
    openSync,
    readFileSync,
    readSync,
    readdirSync,
    realpathSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

import type { SkillDefinition } from "./catalog.ts";
import { run_command } from "./commands.ts";
import type { CommandPreview } from "./commands.ts";

export const MAX_SKILL_FILES = 1000;
export const MAX_SKILL_BYTES = 25 * 1024 * 1024;
// Markers are excluded from MAX_SKILL_FILES/MAX_SKILL_BYTES but separately bounded,
// so an adversarial destination cannot accumulate unbounded marker entries.
export const MAX_METADATA_ENTRIES = 100;
const _OPAQUE_METADATA: ReadonlySet<string> = new Set([".git", ".DS_Store"]);
const _METADATA_MARKER = Buffer.from("skill-manager-opaque-metadata-v1", "utf8");

export type Confirm = (preview: CommandPreview) => boolean;

export class SourceError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "SourceError";
    }
}

export class UnsupportedSource extends SourceError {
    constructor(message: string) {
        super(message);
        this.name = "UnsupportedSource";
    }
}

export class SourceArtifact {
    readonly path: string;
    readonly revision: string;
    readonly provenance: string;
    readonly full_plugin: boolean;

    constructor(path_: string, revision: string, provenance: string, full_plugin: boolean = false) {
        this.path = path_;
        this.revision = revision;
        this.provenance = provenance;
        this.full_plugin = full_plugin;
    }
}

function _expanduser(p: string, home: string | null): string {
    const base = home ?? homedir();
    if (p === "~") return base;
    if (p.startsWith("~/")) return path.join(base, p.slice(2));
    return p;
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

function _is_file_follow(p: string): boolean {
    try {
        return statSync(p).isFile();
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

function _relative_posix(root: string, p: string): string {
    return path.relative(root, p).split(path.sep).join("/");
}

/** `PurePosixPath(text).parts` analogue: split on "/", dropping "" and "." segments. */
function _posix_parts(text: string): string[] {
    return text.split("/").filter((part) => part !== "" && part !== ".");
}

function _parts_equal(a: readonly string[], b: readonly string[]): boolean {
    return a.length === b.length && a.every((part, index) => part === b[index]);
}

function _is_prefix(prefix: readonly string[], parts: readonly string[]): boolean {
    return prefix.length <= parts.length && prefix.every((part, index) => part === parts[index]);
}

function _field(source: Readonly<Record<string, string>>, key: string): string {
    const value = source[key];
    if (value === undefined) {
        throw new Error(`missing field: ${key}`);
    }
    return value;
}

function _field_or_null(source: Readonly<Record<string, string>>, key: string): string | null {
    return source[key] ?? null;
}

function _u64be(n: number): Buffer {
    const buf = Buffer.alloc(8);
    buf.writeBigUInt64BE(BigInt(n));
    return buf;
}

function _stage_root(p: string): string {
    if (!path.isAbsolute(p) || _is_symlink(p) || !_is_dir_follow(p) || !path.basename(p).startsWith("skill-manager-")) {
        throw new SourceError("staging root must be an existing real skill-manager-* directory");
    }
    return realpathSync(p);
}

export function prepare_staging(p: string): string {
    /** Create private, isolated staging subdirectories inside a TemporaryDirectory. */
    const root = _stage_root(p);
    for (const name of ["home", "tmp", "empty-template", "npm"] as const) {
        const child = path.join(root, name);
        if (_is_symlink(child)) {
            throw new SourceError(`staging path is a symlink: ${child}`);
        }
        mkdirSync(child, { mode: 0o700, recursive: true });
        if (!_is_dir_follow(child)) {
            throw new SourceError(`staging path is not a directory: ${child}`);
        }
    }
    return root;
}

function _relative_source(root: string, subpath: string | null): string {
    if (subpath === null || subpath === ".") {
        return root;
    }
    const candidate = path.join(root, ..._posix_parts(subpath));
    const resolved = realpathSync(candidate);
    if (_relative_or_null(realpathSync(root), resolved) === null) {
        throw new SourceError("source subpath escapes its source root");
    }
    return resolved;
}

function _source_path(value: string, repo_root: string, home: string | null = null): string {
    let p: string;
    if (value === "~") {
        p = _expanduser(value, home);
    } else if (value.startsWith("~/")) {
        p = _expanduser(value, home);
    } else if (path.isAbsolute(value)) {
        p = value;
    } else {
        p = path.join(repo_root, value);
    }
    try {
        return realpathSync(p);
    } catch {
        throw new SourceError(`local source does not exist: ${p}`);
    }
}

function _iter_files(root: string, include_ignored: boolean = false): string[] {
    const resolved_root = realpathSync(root);
    const files: string[] = [];
    let regular_count = 0;
    let metadata_count = 0;

    function note_metadata(child: string): void {
        files.push(child);
        metadata_count += 1;
        if (metadata_count > MAX_METADATA_ENTRIES) {
            throw new SourceError(`skill tree exceeds ${MAX_METADATA_ENTRIES} metadata entries`);
        }
    }

    function visit(dir: string): void {
        let names: string[];
        try {
            names = readdirSync(dir);
        } catch {
            throw new SourceError(`skill tree cannot be read safely: ${dir}`);
        }
        names.sort();
        const subdirs: string[] = [];
        const regular_files: string[] = [];
        for (const name of names) {
            const child = path.join(dir, name);
            let lst: ReturnType<typeof lstatSync>;
            try {
                lst = lstatSync(child);
            } catch {
                throw new SourceError(`skill tree cannot be read safely: ${child}`);
            }
            const is_link = lst.isSymbolicLink();
            if (_OPAQUE_METADATA.has(name)) {
                if (include_ignored) {
                    if (lst.isDirectory()) {
                        if (is_link) {
                            throw new SourceError(`skill tree contains a symlink: ${child}`);
                        }
                        note_metadata(child);
                    } else if (lst.isFile()) {
                        if (is_link || !lst.isFile()) {
                            throw new SourceError(`skill tree contains a non-regular file or symlink: ${child}`);
                        }
                        note_metadata(child);
                    } else if (is_link) {
                        // Python classifies symlinked opaque entries by followed kind:
                        // symlink-to-dir -> "contains a symlink"; symlink-to-file -> non-regular.
                        if (_is_dir_follow(child)) {
                            throw new SourceError(`skill tree contains a symlink: ${child}`);
                        }
                        throw new SourceError(`skill tree contains a non-regular file or symlink: ${child}`);
                    } else {
                        throw new SourceError(`skill tree contains a non-regular file or symlink: ${child}`);
                    }
                }
                continue;
            }
            if (lst.isDirectory() && !is_link) {
                subdirs.push(child);
            } else if (lst.isFile() && !is_link) {
                regular_files.push(child);
            } else if (_is_dir_follow(child)) {
                throw new SourceError(`skill tree contains a non-directory or symlink: ${child}`);
            } else {
                throw new SourceError(`skill tree contains a non-regular file or symlink: ${child}`);
            }
        }
        for (const subdir of subdirs) {
            visit(subdir);
        }
        for (const file of regular_files) {
            files.push(file);
            regular_count += 1;
            if (regular_count > MAX_SKILL_FILES) {
                throw new SourceError(`skill tree exceeds ${MAX_SKILL_FILES} files`);
            }
        }
    }

    visit(resolved_root);
    if (files.length === 0) {
        throw new SourceError("skill source contains no files");
    }
    files.sort((a, b) => {
        const ra = _relative_posix(resolved_root, a);
        const rb = _relative_posix(resolved_root, b);
        return ra < rb ? -1 : ra > rb ? 1 : 0;
    });
    return files;
}

export function tree_sha256(p: string, opts: { include_ignored?: boolean } = {}): string {
    /** Hash length-prefixed skill records; include ignored metadata for destination comparisons. */
    const include_ignored = opts.include_ignored ?? false;
    if (_is_symlink(p)) {
        throw new SourceError(`skill tree is a symlink: ${p}`);
    }
    let files: [string, string][];
    if (_is_file_follow(p)) {
        files = [["SKILL.md", p]];
    } else if (_is_dir_follow(p)) {
        const root = realpathSync(p);
        files = _iter_files(root, include_ignored).map((file): [string, string] => [_relative_posix(root, file), file]);
    } else {
        throw new SourceError(`skill tree is not a regular file or directory: ${p}`);
    }
    const regular_count = files.filter(([, file]) => !(include_ignored && _OPAQUE_METADATA.has(path.basename(file)))).length;
    if (regular_count > MAX_SKILL_FILES) {
        throw new SourceError(`skill tree exceeds ${MAX_SKILL_FILES} files`);
    }
    if (!files.some(([name]) => name === "SKILL.md")) {
        throw new SourceError("skill tree must contain SKILL.md at its root");
    }

    const digest = createHash("sha256");
    digest.update(Buffer.from("skill-tree-v2\0", "utf8"));
    digest.update(_u64be(files.length));
    let total = 0;
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    for (const [name, file] of files) {
        const name_bytes = Buffer.from(name, "utf8");
        const file_digest = createHash("sha256");
        let file_size = 0;
        if (include_ignored && _OPAQUE_METADATA.has(path.basename(file))) {
            let lst: ReturnType<typeof lstatSync>;
            try {
                lst = lstatSync(file);
            } catch {
                throw new SourceError(`skill tree metadata cannot be inspected safely: ${file}`);
            }
            if (!lst.isDirectory() && !lst.isFile()) {
                throw new SourceError(`skill tree metadata is not a regular file or directory: ${file}`);
            }
            const marker = Buffer.concat([_METADATA_MARKER, Buffer.from(lst.isDirectory() ? "/directory" : "/file", "utf8")]);
            file_digest.update(marker);
            file_size = marker.length;
            // Marker length is not charged to total: markers are excluded from
            // MAX_SKILL_BYTES and bounded by MAX_METADATA_ENTRIES instead.
        } else {
            let fd: number | null = null;
            try {
                fd = openSync(file, flags);
                if (!fstatSync(fd).isFile()) {
                    throw new SourceError(`skill tree contains a non-regular file: ${file}`);
                }
                const buf = Buffer.alloc(64 * 1024);
                for (;;) {
                    const count = readSync(fd, buf, 0, buf.length, null);
                    if (count <= 0) break;
                    file_size += count;
                    total += count;
                    if (total > MAX_SKILL_BYTES) {
                        throw new SourceError(`skill tree exceeds ${MAX_SKILL_BYTES} bytes`);
                    }
                    file_digest.update(buf.subarray(0, count));
                }
            } catch (exc: unknown) {
                if (exc instanceof SourceError) throw exc;
                throw new SourceError(`skill tree file cannot be read safely: ${file}`);
            } finally {
                if (fd !== null) {
                    try {
                        closeSync(fd);
                    } catch {
                        // already closed
                    }
                }
            }
        }
        if (total > MAX_SKILL_BYTES) {
            throw new SourceError(`skill tree exceeds ${MAX_SKILL_BYTES} bytes`);
        }
        digest.update(_u64be(name_bytes.length));
        digest.update(name_bytes);
        digest.update(_u64be(file_size));
        digest.update(file_digest.digest());
    }
    return digest.digest("hex");
}

function _materialize_skill(source: string, destination: string): string {
    const resolved_source = realpathSync(source);
    if (_exists_follow(destination) || _is_symlink(destination)) {
        throw new SourceError(`staging destination already exists: ${destination}`);
    }
    mkdirSync(destination, { mode: 0o700, recursive: true });
    if (_is_file_follow(resolved_source)) {
        if (lstatSync(resolved_source).size > MAX_SKILL_BYTES) {
            throw new SourceError(`skill source exceeds ${MAX_SKILL_BYTES} bytes`);
        }
        copyFileSync(resolved_source, path.join(destination, "SKILL.md"));
    } else if (_is_dir_follow(resolved_source)) {
        const files = _iter_files(resolved_source);
        let total = 0;
        for (const file of files) {
            total += lstatSync(file).size;
        }
        if (total > MAX_SKILL_BYTES) {
            throw new SourceError(`skill source exceeds ${MAX_SKILL_BYTES} bytes`);
        }
        for (const file of files) {
            const target = path.join(destination, path.relative(resolved_source, file));
            mkdirSync(path.dirname(target), { mode: 0o700, recursive: true });
            copyFileSync(file, target);
        }
    } else {
        throw new SourceError(`skill source is not a regular file or directory: ${resolved_source}`);
    }
    tree_sha256(destination);
    return destination;
}

interface _TarEntry {
    name: string;
    size: number;
    typeflag: string;
    data_offset: number;
}

function _tar_string(field: Buffer): string {
    const nul = field.indexOf(0);
    return field.subarray(0, nul === -1 ? field.length : nul).toString("utf8");
}

function _tar_size(field: Buffer): number {
    const first = field[0] as number;
    if ((first & 0x80) !== 0) {
        // Base-256 (binary) size encoding used for very large members.
        let value = BigInt(first & 0x7f);
        for (let i = 1; i < field.length; i += 1) {
            value = (value << 8n) | BigInt(field[i] as number);
        }
        return Number(value);
    }
    const text = field.toString("ascii").split("\0")[0]?.trim() ?? "";
    if (text === "") return 0;
    const parsed = Number.parseInt(text, 8);
    if (Number.isNaN(parsed) || parsed < 0) {
        throw new Error("invalid tar size field");
    }
    return parsed;
}

function _parse_pax_path(data: Buffer): string | null {
    let result: string | null = null;
    let offset = 0;
    while (offset < data.length) {
        const space = data.indexOf(0x20, offset);
        if (space === -1) break;
        const length = Number.parseInt(data.subarray(offset, space).toString("ascii"), 10);
        if (!Number.isInteger(length) || length <= 0 || offset + length > data.length) break;
        const record = data.subarray(offset, offset + length);
        const eq = record.indexOf(0x3d);
        if (eq !== -1) {
            const key_text = record.subarray(space - offset + 1, eq).toString("utf8");
            if (key_text === "path") {
                let value = record.subarray(eq + 1).toString("utf8");
                if (value.endsWith("\n")) value = value.slice(0, -1);
                result = value;
            }
        }
        offset += length;
    }
    return result;
}

function _parse_tar(data: Buffer): _TarEntry[] {
    const entries: _TarEntry[] = [];
    let offset = 0;
    let long_name: string | null = null;
    let pax_path: string | null = null;
    while (offset + 512 <= data.length) {
        const header = data.subarray(offset, offset + 512);
        if (header.every((byte) => byte === 0)) {
            break;
        }
        let name = _tar_string(header.subarray(0, 100));
        const prefix = _tar_string(header.subarray(345, 500));
        const magic = _tar_string(header.subarray(257, 263));
        if (magic.startsWith("ustar") && prefix !== "") {
            name = `${prefix}/${name}`;
        }
        if (long_name !== null) {
            name = long_name;
            long_name = null;
        }
        if (pax_path !== null) {
            name = pax_path;
            pax_path = null;
        }
        const size = _tar_size(header.subarray(124, 136));
        const typeflag = String.fromCharCode(header[156] as number);
        const data_offset = offset + 512;
        if (data_offset + size > data.length) {
            throw new Error("truncated tar archive");
        }
        if (typeflag === "L") {
            long_name = _tar_string(data.subarray(data_offset, data_offset + size));
        } else if (typeflag === "x") {
            pax_path = _parse_pax_path(data.subarray(data_offset, data_offset + size));
        } else if (typeflag === "g") {
            // Global pax header: CPython applies it as defaults for later
            // members; a global `path` is not a thing, and skill archives
            // carry none. Consume and ignore.
        } else {
            entries.push({ name, size, typeflag, data_offset });
        }
        offset = data_offset + Math.ceil(size / 512) * 512;
    }
    return entries;
}

export function _extract_tar_subpath(archive: string, subpath: string | null, destination: string): string {
    const relative_text = subpath || ".";
    const relative_parts = _posix_parts(relative_text);
    const is_absolute = relative_text.startsWith("/");
    if (is_absolute || relative_parts.includes("..") || relative_text.includes("\\")) {
        throw new SourceError("npm subpath is unsafe");
    }
    const wanted_is_root = relative_text === ".";
    const wanted_parts: readonly string[] = wanted_is_root ? [] : relative_parts;

    let data: Buffer;
    try {
        const raw = readFileSync(archive);
        data = gunzipSync(raw);
    } catch (exc: unknown) {
        if (exc instanceof SourceError) throw exc;
        const code = exc instanceof Error ? (exc as NodeJS.ErrnoException).code : undefined;
        // Python propagates OSError from tarfile.open (e.g. missing archive)
        // unwrapped; only gzip/tar validity failures become SourceError.
        if (code === "ENOENT" || code === "EISDIR" || code === "EACCES" || code === "EPERM") {
            throw exc;
        }
        throw new SourceError(`npm archive is invalid: ${exc instanceof Error ? exc.message : String(exc)}`);
    }

    const seen = new Set<string>();
    const selected: { entry: _TarEntry; rel_parts: string[]; is_dir: boolean }[] = [];
    let total_bytes = 0;
    let member_count = 0;
    let selected_is_file = false;
    let entries: _TarEntry[];
    try {
        entries = _parse_tar(data);
    } catch (exc: unknown) {
        throw new SourceError(`npm archive is invalid: ${exc instanceof Error ? exc.message : String(exc)}`);
    }

    for (const entry of entries) {
        member_count += 1;
        if (member_count > 10000) {
            throw new SourceError("npm archive exceeds 10000 entries");
        }
        if (entry.name.startsWith("/") || _posix_parts(entry.name).includes("..") || entry.name.includes("\\")) {
            throw new SourceError(`npm archive contains unsafe path: ${entry.name}`);
        }
        const name_parts = _posix_parts(entry.name);
        if (name_parts.length === 0 || name_parts[0] !== "package") {
            continue;
        }
        const package_relative = name_parts.slice(1);
        let rel_parts: string[];
        if (wanted_is_root) {
            rel_parts = package_relative;
        } else if (_parts_equal(package_relative, wanted_parts)) {
            if (entry.typeflag === "5") {
                continue;
            }
            selected_is_file = true;
            rel_parts = [package_relative[package_relative.length - 1] as string];
        } else if (_is_prefix(wanted_parts, package_relative)) {
            rel_parts = package_relative.slice(wanted_parts.length);
        } else {
            continue;
        }
        if (rel_parts.length === 0) {
            continue;
        }
        const is_dir = entry.typeflag === "5";
        const is_file = entry.typeflag === "0" || entry.typeflag === "\0" || entry.typeflag === "";
        if (!is_dir && !is_file) {
            throw new SourceError(`npm skill contains an unsupported archive entry: ${entry.name}`);
        }
        const rel_text = rel_parts.join("/");
        if (seen.has(rel_text)) {
            throw new SourceError(`npm archive repeats path: ${rel_text}`);
        }
        seen.add(rel_text);
        if (selected.length >= MAX_SKILL_FILES) {
            throw new SourceError(`npm skill exceeds ${MAX_SKILL_FILES} files and directories`);
        }
        if (is_file) {
            total_bytes += entry.size;
            if (total_bytes > MAX_SKILL_BYTES) {
                throw new SourceError(`npm skill exceeds ${MAX_SKILL_BYTES} bytes`);
            }
        }
        selected.push({ entry, rel_parts, is_dir });
    }
    if (selected.length === 0) {
        throw new SourceError(`npm package does not contain source subpath: ${subpath || "."}`);
    }
    if (_lexists(destination)) {
        const exists_error = new Error(`EEXIST: file already exists, mkdir '${destination}'`) as Error & { code: string };
        exists_error.code = "EEXIST";
        throw exists_error;
    }
    mkdirSync(destination, { mode: 0o700, recursive: true });
    let extracted_bytes = 0;
    for (const { entry, rel_parts, is_dir } of selected) {
        const target = path.join(destination, ...rel_parts);
        if (is_dir) {
            mkdirSync(target, { mode: 0o700, recursive: true });
            continue;
        }
        mkdirSync(path.dirname(target), { mode: 0o700, recursive: true });
        const content = data.subarray(entry.data_offset, entry.data_offset + entry.size);
        if (content.length > entry.size || extracted_bytes + content.length > MAX_SKILL_BYTES) {
            throw new SourceError("npm archive expanded beyond its declared size");
        }
        try {
            writeFileSync(target, content, { flag: "wx" });
        } catch (exc: unknown) {
            const code = exc instanceof Error ? (exc as NodeJS.ErrnoException).code : undefined;
            if (code === "EEXIST") {
                throw new SourceError(`npm archive repeats path: ${rel_parts.join("/")}`);
            }
            throw exc;
        }
        extracted_bytes += content.length;
        if (content.length !== entry.size) {
            throw new SourceError(`npm archive file size mismatch: ${entry.name}`);
        }
    }
    if (wanted_is_root || !selected_is_file) {
        return destination;
    }
    return path.join(destination, relative_parts[relative_parts.length - 1] as string);
}

function _has_symlink_component(p: string, home: string): boolean {
    const relative = _relative_or_null(home, path.resolve(p));
    if (relative === null) {
        return true;
    }
    if (_is_symlink(home)) {
        return true;
    }
    let current = home;
    for (const part of relative.split(path.sep).filter((part) => part !== "" && part !== ".")) {
        current = path.join(current, part);
        if (_is_symlink(current)) {
            return true;
        }
    }
    return false;
}

function _read_regular_capped(p: string, cap: number): Buffer | null {
    let fd: number | null = null;
    try {
        const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
        fd = openSync(p, flags);
        const info = fstatSync(fd);
        if (!info.isFile() || info.size > cap) {
            return null;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        const buf = Buffer.alloc(64 * 1024);
        for (;;) {
            const count = readSync(fd, buf, 0, buf.length, null);
            if (count <= 0) break;
            chunks.push(Buffer.from(buf.subarray(0, count)));
            total += count;
            if (total > cap) {
                return null;
            }
        }
        return Buffer.concat(chunks);
    } catch {
        return null;
    } finally {
        if (fd !== null) {
            try {
                closeSync(fd);
            } catch {
                // already closed
            }
        }
    }
}

function _is_plain_object(value: unknown): boolean {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function _manifest_matches(plugin_root: string, plugin: string, version: string, home: string): boolean {
    if (!_is_dir_follow(plugin_root) || _has_symlink_component(plugin_root, home)) {
        return false;
    }
    for (const manifest of [path.join(plugin_root, "plugin.json"), path.join(plugin_root, ".claude-plugin", "plugin.json")]) {
        if (_has_symlink_component(manifest, home)) {
            continue;
        }
        const raw = _read_regular_capped(manifest, 1024 * 1024);
        if (raw === null) {
            continue;
        }
        let data: unknown;
        try {
            data = JSON.parse(raw.toString("utf8")) as unknown;
        } catch {
            continue;
        }
        if (_is_plain_object(data)) {
            const obj = data as Record<string, unknown>;
            if (obj["name"] === plugin && obj["version"] === version) {
                return true;
            }
        }
    }
    return false;
}

function _resolve_marketplace(
    source: Readonly<Record<string, string>>,
    full_plugin: boolean,
    home: string | null = null,
): [string, string] {
    const home_path = _resolve_lenient(_expanduser(home ?? homedir(), null));
    const provider = _field(source, "provider");
    if (provider === "claude-code") {
        const plugins = path.join(home_path, ".claude", "plugins");
        const cache = path.join(plugins, "cache", _field(source, "marketplace"), _field(source, "plugin"), _field(source, "version"));
        const checkout = path.join(plugins, "marketplaces", _field(source, "marketplace"));
        const plugin_roots = [cache, checkout].filter((plugin_root) =>
            _manifest_matches(plugin_root, _field(source, "plugin"), _field(source, "version"), home_path),
        );
        for (const plugin_root of plugin_roots) {
            if (full_plugin) {
                return [realpathSync(plugin_root), _field(source, "version")];
            }
            const candidate = path.join(plugin_root, "skills", _field(source, "skill"));
            if (_is_dir_follow(candidate) && !_has_symlink_component(candidate, home_path)) {
                return [realpathSync(candidate), _field(source, "version")];
            }
        }
        const kind = full_plugin ? "plugin" : "skill";
        throw new UnsupportedSource(`pinned Claude marketplace ${kind} is not cached locally`);
    }
    if (provider === "antigravity") {
        const plugin = path.join(home_path, ".gemini", "config", "plugins", _field(source, "plugin"));
        if (!_is_dir_follow(plugin) || _has_symlink_component(plugin, home_path)) {
            throw new UnsupportedSource("Antigravity plugin source is not installed as a real directory");
        }
        if (!_manifest_matches(plugin, _field(source, "plugin"), _field(source, "version"), home_path)) {
            throw new UnsupportedSource("Antigravity plugin manifest does not match the pinned name and version");
        }
        const candidate = full_plugin ? plugin : path.join(plugin, "skills", _field(source, "skill"));
        if (!_is_dir_follow(candidate) || _has_symlink_component(candidate, home_path)) {
            throw new UnsupportedSource("Antigravity plugin source entry is unavailable");
        }
        return [realpathSync(candidate), _field(source, "version")];
    }
    throw new UnsupportedSource(`unsupported marketplace provider: ${provider}`);
}

function _rglob_skill_md(base: string): string[] {
    const out: string[] = [];
    const stack: string[] = [base];
    while (stack.length > 0) {
        const dir = stack.pop() as string;
        let names: string[];
        try {
            names = readdirSync(dir);
        } catch {
            continue;
        }
        for (const name of names) {
            const p = path.join(dir, name);
            let lst: ReturnType<typeof lstatSync>;
            try {
                lst = lstatSync(p);
            } catch {
                continue;
            }
            if (lst.isSymbolicLink()) continue;
            if (lst.isDirectory()) {
                stack.push(p);
            } else if (lst.isFile() && name === "SKILL.md") {
                out.push(p);
            }
        }
    }
    out.sort();
    return out;
}

function _materialize_skills_cli(
    source: Readonly<Record<string, string>>,
    target: string,
    root: string,
    confirm: Confirm,
): [string, string] {
    run_command("skills-add", [_field(source, "repository"), _field(source, "skill"), target, root], { confirm });
    const home = path.join(root, "home");
    const candidates = _rglob_skill_md(home);
    const matches = candidates.filter((candidate) => path.basename(path.dirname(candidate)) === _field(source, "skill"));
    const match_dirs = matches.map((candidate) => path.dirname(candidate));
    const unique = [...new Set(match_dirs.filter((p) => !_has_symlink_component(p, root)).map((p) => realpathSync(p)))].sort();
    if (unique.length === 0) {
        throw new SourceError(`skills CLI produced no copy of ${_field(source, "skill")}`);
    }
    for (const candidate of unique) {
        if (tree_sha256(candidate) !== _field(source, "content_sha256")) {
            throw new SourceError("skills CLI content does not match the pinned content_sha256");
        }
    }
    const normalized = _materialize_skill(unique[0] as string, path.join(root, "skill"));
    const digest = tree_sha256(normalized);
    if (digest !== _field(source, "content_sha256")) {
        throw new SourceError("skills CLI content does not match the pinned content_sha256");
    }
    return [normalized, digest];
}

function _default_repo_root(): string {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    return path.resolve(dir, "../../..");
}

export function materialize_source(
    definition: SkillDefinition,
    target: string,
    staging_root: string,
    opts: { confirm: Confirm; repo_root?: string | null | undefined; home?: string | null | undefined },
): SourceArtifact {
    /** Resolve one definition's target-specific source into an isolated skill tree. */
    const root = prepare_staging(staging_root);
    const source = definition.source_for(target);
    const source_type = _field(source, "type");
    const provenance =
        _field_or_null(source, "repo") ||
        _field_or_null(source, "repository") ||
        _field_or_null(source, "package") ||
        _field_or_null(source, "marketplace") ||
        _field_or_null(source, "path") ||
        "";
    const confirm = opts.confirm;
    const home = opts.home ?? null;

    if (definition.install_mode === "full-plugin") {
        if (source_type !== "marketplace") {
            throw new UnsupportedSource("full-plugin mode requires a supported marketplace adapter");
        }
        const [resolved_path, revision] = _resolve_marketplace(source, true, home);
        return new SourceArtifact(resolved_path, revision, provenance, true);
    }

    const artifact_dir = path.join(root, "skill");
    if (source_type === "local") {
        const source_root = _source_path(_field(source, "path"), opts.repo_root ?? _default_repo_root(), home);
        const selected = _relative_source(source_root, _field_or_null(source, "subpath"));
        const resolved_path = _materialize_skill(selected, artifact_dir);
        return new SourceArtifact(resolved_path, tree_sha256(resolved_path), provenance);
    }

    if (source_type === "git") {
        run_command("git-init", [root], { confirm });
        run_command("git-remote", [_field(source, "repo"), root], { confirm });
        run_command("git-fetch", [_field(source, "ref"), root], { confirm });
        run_command("git-checkout", [root], { confirm });
        const checkout = path.join(root, "git");
        const selected = _relative_source(checkout, _field_or_null(source, "subpath"));
        const resolved_path = _materialize_skill(selected, artifact_dir);
        return new SourceArtifact(resolved_path, _field(source, "ref"), provenance);
    }

    if (source_type === "npm") {
        const result = run_command("npm-pack", [_field(source, "package"), _field(source, "version"), root], { confirm });
        let filename: unknown;
        try {
            const pack_info = JSON.parse(result.stdout) as unknown;
            if (!Array.isArray(pack_info) || pack_info.length === 0) {
                throw new Error("npm pack returned invalid JSON metadata");
            }
            const first: unknown = pack_info[0];
            if (!_is_plain_object(first)) {
                throw new Error("npm pack returned invalid JSON metadata");
            }
            filename = (first as Record<string, unknown>)["filename"];
            if (typeof filename !== "string") {
                throw new Error("npm pack returned invalid JSON metadata");
            }
        } catch {
            throw new SourceError("npm pack returned invalid JSON metadata");
        }
        if (typeof filename !== "string" || path.posix.basename(filename) !== filename || !filename.endsWith(".tgz")) {
            throw new SourceError("npm pack returned an unsafe archive name");
        }
        const archive = path.join(root, "npm", filename);
        if (_is_symlink(archive) || !_is_file_follow(archive)) {
            throw new SourceError("npm pack did not produce a regular archive file");
        }
        const selected = _extract_tar_subpath(archive, _field_or_null(source, "subpath"), path.join(root, "npm-selected"));
        const resolved_path = _materialize_skill(selected, artifact_dir);
        return new SourceArtifact(resolved_path, `${_field(source, "package")}@${_field(source, "version")}`, provenance);
    }

    if (source_type === "skills-cli") {
        const [resolved_path, digest] = _materialize_skills_cli(source, target, root, confirm);
        return new SourceArtifact(resolved_path, digest, provenance);
    }

    if (source_type === "marketplace") {
        const [selected, revision] = _resolve_marketplace(source, false, home);
        const resolved_path = _materialize_skill(selected, artifact_dir);
        return new SourceArtifact(resolved_path, revision, provenance);
    }

    throw new UnsupportedSource(`unsupported source adapter: ${source_type}`);
}
