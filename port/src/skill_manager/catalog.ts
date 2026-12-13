/** Strict JSON catalog loading for the standalone skill manager.
 *
 * TypeScript port of `src/agent_bus/skill_manager/catalog.py`. Public names
 * mirror the Python module 1:1 (snake_case); Python `ValueError` becomes a
 * plain `Error` with the same message, frozen dataclasses become readonly
 * classes, and `tuple[...]` returns become TS tuples. JSON is parsed as
 * `unknown` and narrowed field by field (never `as any`).
 *
 * `JSON.parse` cannot detect duplicate object keys (last value wins before
 * any reviver runs), so this module carries a small hand-written strict JSON
 * parser (`parse_json_unique`) that raises on duplicate keys, mirroring
 * Python's `object_pairs_hook=_unique_object`. Nesting deeper than
 * `_MAX_JSON_DEPTH` is reported as "nesting is too deep" (the Python
 * `RecursionError` analogue); the cap is lower than CPython's, which only
 * rejects absurd definitions sooner.
 */

import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync, statSync } from "node:fs";
import { TextDecoder } from "node:util";

export const SUPPORTED_HARNESSES: ReadonlySet<string> = new Set(["agy", "claude", "opencode", "pi"]);
export const SUPPORTED_MARKETPLACE_PROVIDERS: ReadonlySet<string> = new Set(["claude-code", "antigravity"]);
export const SOURCE_FIELDS: Readonly<Record<string, readonly [ReadonlySet<string>, ReadonlySet<string>]>> = {
    local: [new Set(["type", "path"]), new Set(["subpath"])],
    git: [new Set(["type", "repo", "ref"]), new Set(["subpath"])],
    npm: [new Set(["type", "package", "version"]), new Set(["subpath"])],
    "skills-cli": [new Set(["type", "repository", "skill", "content_sha256"]), new Set<string>()],
    marketplace: [new Set(["type", "provider", "marketplace", "plugin", "skill", "version"]), new Set<string>()],
};
export const TOP_LEVEL_REQUIRED: ReadonlySet<string> = new Set(["schema_version", "id", "name", "description", "source", "targets"]);
export const TOP_LEVEL_OPTIONAL: ReadonlySet<string> = new Set(["install_mode", "provenance", "target_sources"]);
export const PROVENANCE_FIELDS: ReadonlySet<string> = new Set(["url", "license", "owner", "generated_by"]);
const _ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const _PACKAGE_RE = /^(?:@[A-Za-z0-9._-]+\/)?[A-Za-z0-9._-]+$/;
const _SKILL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,119}$/;
const _COMMIT_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const _SHA256_RE = /^[0-9a-f]{64}$/;
const _VERSION_RE = /^v?(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const _MAX_DEFINITION_BYTES = 1024 * 1024;
const _MAX_JSON_DEPTH = 500;

export class SkillDefinition {
    readonly id: string;
    readonly name: string;
    readonly description: string;
    readonly source: Record<string, string>;
    readonly targets: readonly string[];
    readonly target_sources: Record<string, Record<string, string>>;
    readonly install_mode: string;
    readonly provenance: Record<string, string>;

    constructor(
        id: string,
        name: string,
        description: string,
        source: Record<string, string>,
        targets: readonly string[],
        target_sources: Record<string, Record<string, string>>,
        install_mode: string,
        provenance: Record<string, string>,
    ) {
        this.id = id;
        this.name = name;
        this.description = description;
        this.source = source;
        this.targets = targets;
        this.target_sources = target_sources;
        this.install_mode = install_mode;
        this.provenance = provenance;
    }

    source_for(target: string): Record<string, string> {
        return this.target_sources[target] ?? this.source;
    }
}

export class CatalogIssue {
    readonly path: string;
    readonly message: string;

    constructor(path: string, message: string) {
        this.path = path;
        this.message = message;
    }
}

class _DuplicateKeyError extends Error {
    constructor(key: string, label: string) {
        super(`${label}: ${key}`);
        this.name = "_DuplicateKeyError";
    }
}

class _JsonTooDeepError extends Error {
    constructor() {
        super("nesting is too deep");
        this.name = "_JsonTooDeepError";
    }
}

/** Returned true when `code_point` is printable in the Python `str.isprintable()` sense (approximation). */
function _is_printable_cp(code_point: number): boolean {
    if (code_point < 0x20) return false;
    if (code_point >= 0x7f && code_point <= 0xa0) return false;
    if (code_point === 0xad) return false;
    if (code_point >= 0x2000 && code_point <= 0x200a) return false;
    if (code_point === 0x2028 || code_point === 0x2029 || code_point === 0x202f || code_point === 0x205f || code_point === 0x3000) return false;
    if (code_point >= 0x200b && code_point <= 0x200f) return false;
    if (code_point >= 0x202a && code_point <= 0x202e) return false;
    if (code_point >= 0x2060 && code_point <= 0x2064) return false;
    if (code_point === 0xfeff) return false;
    if (code_point >= 0xfff0 && code_point <= 0xffff) return false;
    return true;
}

export function _is_printable(text: string): boolean {
    for (const ch of text) {
        const cp = ch.codePointAt(0) ?? 0;
        if (!_is_printable_cp(cp)) return false;
    }
    return true;
}

/** Strict JSON parser with duplicate-key rejection (Python `object_pairs_hook` analogue). */
export function parse_json_unique(text: string, duplicate_label: string = "duplicate JSON key"): unknown {
    let pos = 0;
    const len = text.length;

    function make_error(message: string): SyntaxError {
        let line = 1;
        let column = 1;
        for (let i = 0; i < pos && i < len; i += 1) {
            if (text.charAt(i) === "\n") {
                line += 1;
                column = 1;
            } else {
                column += 1;
            }
        }
        return new SyntaxError(`${message}: line ${line} column ${column} (char ${pos})`);
    }

    function skip_ws(): void {
        while (pos < len) {
            const c = text.charAt(pos);
            if (c === " " || c === "\t" || c === "\n" || c === "\r") {
                pos += 1;
            } else {
                break;
            }
        }
    }

    function expect_literal(literal: string): void {
        if (text.startsWith(literal, pos)) {
            pos += literal.length;
        } else {
            throw make_error("Expecting value");
        }
    }

    function parse_string(): string {
        pos += 1; // opening quote
        let result = "";
        for (;;) {
            if (pos >= len) throw make_error("Unterminated string starting at");
            const c = text.charAt(pos);
            pos += 1;
            if (c === '"') return result;
            if (c === "\\") {
                if (pos >= len) throw make_error("Unterminated string starting at");
                const esc = text.charAt(pos);
                pos += 1;
                if (esc === '"') result += '"';
                else if (esc === "\\") result += "\\";
                else if (esc === "/") result += "/";
                else if (esc === "b") result += "\b";
                else if (esc === "f") result += "\f";
                else if (esc === "n") result += "\n";
                else if (esc === "r") result += "\r";
                else if (esc === "t") result += "\t";
                else if (esc === "u") {
                    const hex = text.slice(pos, pos + 4);
                    if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw make_error("Invalid \\uXXXX escape");
                    pos += 4;
                    result += String.fromCharCode(Number.parseInt(hex, 16));
                } else {
                    throw make_error("Invalid \\escape");
                }
                continue;
            }
            if (c < " ") throw make_error("Invalid control character at");
            result += c;
        }
    }

    function parse_number(): number {
        const match = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(text.slice(pos));
        if (match === null) throw make_error("Expecting value");
        pos += match[0].length;
        return Number(match[0]);
    }

    function parse_object(depth: number): Record<string, unknown> {
        pos += 1; // {
        const result: Record<string, unknown> = {};
        skip_ws();
        if (text.charAt(pos) === "}") {
            pos += 1;
            return result;
        }
        for (;;) {
            skip_ws();
            if (text.charAt(pos) !== '"') throw make_error("Expecting property name enclosed in double quotes");
            const key = parse_string();
            if (Object.prototype.hasOwnProperty.call(result, key)) {
                throw new _DuplicateKeyError(key, duplicate_label);
            }
            skip_ws();
            if (text.charAt(pos) !== ":") throw make_error("Expecting ':' delimiter");
            pos += 1;
            result[key] = parse_value(depth + 1);
            skip_ws();
            const next = text.charAt(pos);
            if (next === ",") {
                pos += 1;
                continue;
            }
            if (next === "}") {
                pos += 1;
                return result;
            }
            throw make_error("Expecting ',' delimiter");
        }
    }

    function parse_array(depth: number): unknown[] {
        pos += 1; // [
        const result: unknown[] = [];
        skip_ws();
        if (text.charAt(pos) === "]") {
            pos += 1;
            return result;
        }
        for (;;) {
            result.push(parse_value(depth + 1));
            skip_ws();
            const next = text.charAt(pos);
            if (next === ",") {
                pos += 1;
                continue;
            }
            if (next === "]") {
                pos += 1;
                return result;
            }
            throw make_error("Expecting ',' delimiter");
        }
    }

    function parse_value(depth: number): unknown {
        if (depth > _MAX_JSON_DEPTH) throw new _JsonTooDeepError();
        skip_ws();
        const c = text.charAt(pos);
        if (c === "{") return parse_object(depth);
        if (c === "[") return parse_array(depth);
        if (c === '"') return parse_string();
        if (c === "t") {
            expect_literal("true");
            return true;
        }
        if (c === "f") {
            expect_literal("false");
            return false;
        }
        if (c === "n") {
            expect_literal("null");
            return null;
        }
        if (c === "-" || (c >= "0" && c <= "9")) return parse_number();
        throw make_error("Expecting value");
    }

    const value = parse_value(0);
    skip_ws();
    if (pos < len) throw make_error("Extra data");
    return value;
}

function _is_plain_object(value: unknown): boolean {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function _check_fields(value: unknown, required: ReadonlySet<string>, optional: ReadonlySet<string>, context: string): Record<string, unknown> {
    if (!_is_plain_object(value)) {
        throw new Error(`${context} must be a JSON object`);
    }
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj);
    const missing = [...required].filter((key) => !Object.prototype.hasOwnProperty.call(obj, key)).sort();
    const unknown_keys = keys.filter((key) => !required.has(key) && !optional.has(key)).sort();
    if (missing.length > 0) {
        throw new Error(`${context} missing fields: ${missing.join(", ")}`);
    }
    if (unknown_keys.length > 0) {
        throw new Error(`${context} has unsupported fields: ${unknown_keys.join(", ")}`);
    }
    return obj;
}

function _text(value: unknown, context: string): string {
    if (typeof value !== "string") {
        throw new Error(`${context} must be a printable string`);
    }
    const stripped = value.trim();
    if (!stripped || [...stripped].length > 4096 || !_is_printable(stripped)) {
        throw new Error(`${context} must be a non-empty printable string of at most 4096 characters`);
    }
    return stripped;
}

function _https_repository(value: string, context: string): string {
    if (!value.startsWith("https://") || /[@?#\\]/.test(value)) {
        throw new Error(`${context} must be an HTTPS URL without credentials, query, or fragment`);
    }
    const host_and_path = value.slice("https://".length);
    const slash = host_and_path.indexOf("/");
    if (slash === -1) {
        throw new Error(`${context} must have a valid HTTPS host and path`);
    }
    const host = host_and_path.slice(0, slash);
    const path_part = host_and_path.slice(slash + 1);
    if (!/^[A-Za-z0-9.-]+(?::[0-9]{1,5})?$/.test(host)) {
        throw new Error(`${context} must have a valid HTTPS host and path`);
    }
    if (!path_part || path_part.startsWith("-") || path_part.split("/").includes("..")) {
        throw new Error(`${context} path is invalid`);
    }
    return value;
}

function _local_path(value: string): string {
    if (
        value.includes("\\") ||
        value.split("/").includes("..") ||
        !(value.startsWith("/") || value === "~" || value.startsWith("~/") || value.startsWith("./"))
    ) {
        throw new Error("source.path must be absolute, home-relative, or repo-relative without parent traversal");
    }
    return value;
}

function _source_name(value: string, context: string): string {
    if (!_SKILL_NAME_RE.test(value)) {
        throw new Error(`${context} contains unsupported characters`);
    }
    return value;
}

function _posix_parts(text: string): string[] {
    return text.split("/").filter((part) => part !== "" && part !== ".");
}

function _safe_subpath(value: unknown): string {
    const text = _text(value, "source.subpath");
    if (text.startsWith("/") || text.includes("\\") || _posix_parts(text).includes("..")) {
        throw new Error("source.subpath must be relative and cannot escape its source");
    }
    return text;
}

function _field(source: Readonly<Record<string, string>>, key: string): string {
    const value = source[key];
    if (value === undefined) {
        throw new Error(`missing field: ${key}`);
    }
    return value;
}

function _parse_source(raw: unknown, context: string): Record<string, string> {
    if (!_is_plain_object(raw)) {
        throw new Error(`${context} must be a JSON object`);
    }
    const raw_obj = raw as Record<string, unknown>;
    const source_type = _text(raw_obj["type"], `${context}.type`);
    const fields = SOURCE_FIELDS[source_type];
    if (fields === undefined) {
        throw new Error(`unknown source adapter: ${source_type}`);
    }
    const [required, optional] = fields;
    const source_obj = _check_fields(raw, required, optional, context);
    const source: Record<string, string> = {};
    for (const [key, entry_value] of Object.entries(source_obj)) {
        source[key] = _text(entry_value, `${context}.${key}`);
    }
    if (Object.prototype.hasOwnProperty.call(source, "subpath")) {
        source["subpath"] = _safe_subpath(source["subpath"]);
    }
    if (source_type === "local") {
        source["path"] = _local_path(_field(source, "path"));
    } else if (source_type === "git") {
        source["repo"] = _https_repository(_field(source, "repo"), `${context}.repo`);
        if (!_COMMIT_RE.test(_field(source, "ref"))) {
            throw new Error(`${context}.ref must be a full 40- or 64-character commit SHA`);
        }
    } else if (source_type === "npm") {
        const pkg = _field(source, "package");
        if (!_PACKAGE_RE.test(pkg) || pkg.startsWith("-")) {
            throw new Error(`${context}.package is invalid`);
        }
        if (!_VERSION_RE.test(_field(source, "version"))) {
            throw new Error(`${context}.version must be an exact semantic version`);
        }
    } else if (source_type === "skills-cli") {
        source["repository"] = _https_repository(_field(source, "repository"), `${context}.repository`);
        _source_name(_field(source, "skill"), `${context}.skill`);
        if (!_SHA256_RE.test(_field(source, "content_sha256"))) {
            throw new Error(`${context}.content_sha256 must be a 64-character lowercase SHA-256`);
        }
    } else if (source_type === "marketplace") {
        const provider = _field(source, "provider");
        if (!SUPPORTED_MARKETPLACE_PROVIDERS.has(provider)) {
            throw new Error(`unsupported marketplace provider: ${provider}`);
        }
        for (const key of ["marketplace", "plugin"] as const) {
            if (!_ID_RE.test(_field(source, key))) {
                throw new Error(`${context}.${key} must be a lowercase kebab-case identifier`);
            }
        }
        _source_name(_field(source, "skill"), `${context}.skill`);
        if (!_VERSION_RE.test(_field(source, "version"))) {
            throw new Error(`${context}.version must be an exact semantic version`);
        }
    }
    return source;
}

export function parse_definition(raw: unknown): SkillDefinition {
    /** Validate one JSON object and return its normalized catalog definition. */
    const data = _check_fields(raw, TOP_LEVEL_REQUIRED, TOP_LEVEL_OPTIONAL, "definition");
    const schema_version = data["schema_version"];
    if (typeof schema_version !== "number" || !Number.isInteger(schema_version) || schema_version !== 1) {
        throw new Error("schema_version must be the integer 1");
    }

    const skill_id = _text(data["id"], "id");
    if (!_ID_RE.test(skill_id)) {
        throw new Error("id must be a lowercase kebab-case identifier");
    }
    const name = _text(data["name"], "name");
    const description = _text(data["description"], "description");
    const source = _parse_source(data["source"], "source");

    const targets_raw = data["targets"];
    if (!Array.isArray(targets_raw) || targets_raw.length === 0) {
        throw new Error("targets must be a non-empty array");
    }
    const targets: string[] = targets_raw.map((target: unknown) => _text(target, "target"));
    const unknown_targets = [...new Set(targets.filter((target) => !SUPPORTED_HARNESSES.has(target)))].sort();
    if (unknown_targets.length > 0) {
        throw new Error(`unknown harness targets: ${unknown_targets.join(", ")}`);
    }
    if (new Set(targets).size !== targets.length) {
        throw new Error("targets must not contain duplicates");
    }

    const target_sources_raw: unknown = Object.prototype.hasOwnProperty.call(data, "target_sources") ? data["target_sources"] : {};
    if (!_is_plain_object(target_sources_raw)) {
        throw new Error("target_sources must be an object keyed by supported target harness");
    }
    const target_sources: Record<string, Record<string, string>> = {};
    for (const [target, target_source] of Object.entries(target_sources_raw as Record<string, unknown>)) {
        if (!targets.includes(target)) {
            throw new Error(`target_sources contains unsupported target: ${target}`);
        }
        target_sources[target] = _parse_source(target_source, `target_sources.${target}`);
    }

    const install_mode = _text(Object.prototype.hasOwnProperty.call(data, "install_mode") ? data["install_mode"] : "skill", "install_mode");
    if (install_mode !== "skill" && install_mode !== "full-plugin") {
        throw new Error("install_mode must be 'skill' or 'full-plugin'");
    }
    if (
        install_mode === "full-plugin" &&
        (_field(source, "type") !== "marketplace" || Object.values(target_sources).some((item) => _field(item, "type") !== "marketplace"))
    ) {
        throw new Error("full-plugin mode is only valid for marketplace sources");
    }

    const provenance_raw: unknown = Object.prototype.hasOwnProperty.call(data, "provenance") ? data["provenance"] : {};
    const provenance_obj = _check_fields(provenance_raw, new Set<string>(), PROVENANCE_FIELDS, "provenance");
    const provenance: Record<string, string> = {};
    for (const [key, entry_value] of Object.entries(provenance_obj)) {
        provenance[key] = _text(entry_value, `provenance.${key}`);
    }

    return new SkillDefinition(skill_id, name, description, source, targets, target_sources, install_mode, provenance);
}

function _is_symlink(p: string): boolean {
    try {
        return lstatSync(p).isSymbolicLink();
    } catch {
        return false;
    }
}

function _is_dir(p: string): boolean {
    try {
        return statSync(p).isDirectory();
    } catch {
        return false;
    }
}

function _read_definition(path: string): Buffer {
    if (_is_symlink(path)) {
        throw new Error("catalog definitions must not be symlinks");
    }
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    const fd = openSync(path, flags);
    try {
        const info = fstatSync(fd);
        if (!info.isFile()) {
            throw new Error("catalog definition must be a regular file");
        }
        if (info.size > _MAX_DEFINITION_BYTES) {
            throw new Error(`definition exceeds ${_MAX_DEFINITION_BYTES} bytes`);
        }
        const chunks: Buffer[] = [];
        let total = 0;
        const buf = Buffer.alloc(64 * 1024);
        for (;;) {
            const count = readSync(fd, buf, 0, buf.length, null);
            if (count <= 0) break;
            chunks.push(Buffer.from(buf.subarray(0, count)));
            total += count;
            if (total > _MAX_DEFINITION_BYTES) {
                throw new Error(`definition exceeds ${_MAX_DEFINITION_BYTES} bytes`);
            }
        }
        return Buffer.concat(chunks);
    } finally {
        closeSync(fd);
    }
}

export function load_catalog(directory: string): [SkillDefinition[], CatalogIssue[]] {
    /** Load valid definitions in stable order and report invalid files independently. */
    if (_is_symlink(directory) || !_is_dir(directory)) {
        return [[], [new CatalogIssue(directory, "catalog directory does not exist or is not a real directory")]];
    }

    const definitions = new Map<string, [SkillDefinition, string]>();
    const duplicate_ids = new Set<string>();
    const issues: CatalogIssue[] = [];
    const names = readdirSync(directory)
        .filter((name) => name.endsWith(".json"))
        .sort();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    for (const name of names) {
        const path = directory.endsWith("/") ? `${directory}${name}` : `${directory}/${name}`;
        let definition: SkillDefinition;
        try {
            const raw_bytes = _read_definition(path);
            const raw = parse_json_unique(decoder.decode(raw_bytes));
            definition = parse_definition(raw);
        } catch (exc: unknown) {
            if (exc instanceof _JsonTooDeepError) {
                issues.push(new CatalogIssue(path, "invalid JSON: nesting is too deep"));
            } else if (exc instanceof _DuplicateKeyError) {
                issues.push(new CatalogIssue(path, exc.message));
            } else if (exc instanceof SyntaxError) {
                issues.push(new CatalogIssue(path, `invalid JSON: ${exc.message}`));
            } else if (exc instanceof Error) {
                issues.push(new CatalogIssue(path, exc.message));
            } else {
                throw exc;
            }
            continue;
        }

        if (duplicate_ids.has(definition.id)) {
            issues.push(new CatalogIssue(path, `duplicate skill id: ${definition.id}`));
            continue;
        }
        const previous = definitions.get(definition.id);
        if (previous !== undefined) {
            definitions.delete(definition.id);
            duplicate_ids.add(definition.id);
            issues.push(new CatalogIssue(previous[1], `duplicate skill id: ${definition.id}`));
            issues.push(new CatalogIssue(path, `duplicate skill id: ${definition.id}`));
            continue;
        }
        definitions.set(definition.id, [definition, path]);
    }

    const sorted = [...definitions.keys()].sort().map((key) => {
        const entry = definitions.get(key);
        if (entry === undefined) throw new Error(`missing catalog entry: ${key}`);
        return entry[0];
    });
    return [sorted, issues];
}
