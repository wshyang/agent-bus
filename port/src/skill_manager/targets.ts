/** Harness-specific skill discovery and atomic skill-directory updates.
 *
 * TypeScript port of `src/agent_bus/skill_manager/targets.py`. Public names
 * mirror the Python module 1:1 (snake_case); Python `ValueError` becomes a
 * plain `Error` with the same message, the frozen dataclasses become classes,
 * `Path` parameters become strings, and keyword-only arguments become a
 * single options object. The install swap keeps Python's staging/backup
 * dance (including its finally-block cleanup-warning merging); the
 * KeyboardInterrupt-only branch of the Python finally maps to a process
 * warning plus swallow for non-`Error` throwables, which do not occur in
 * normal Node control flow.
 */

import { randomUUID } from "node:crypto";
import {
    chmodSync,
    copyFileSync,
    lstatSync,
    mkdirSync,
    readFileSync,
    readdirSync,
    readlinkSync,
    realpathSync,
    renameSync,
    rmSync,
    statSync,
    symlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import type { SkillDefinition } from "./catalog.ts";
import { SourceError, tree_sha256 } from "./sources.ts";

export class TargetAdapter {
    readonly id: string;
    readonly name: string;
    readonly primary_root: string;
    readonly discovery_roots: readonly (readonly [string, string])[];
    readonly read_only_roots: readonly string[];

    constructor(
        id: string,
        name: string,
        primary_root: string,
        discovery_roots: readonly (readonly [string, string])[],
        read_only_roots: readonly string[] = [],
    ) {
        this.id = id;
        this.name = name;
        this.primary_root = primary_root;
        this.discovery_roots = discovery_roots;
        this.read_only_roots = read_only_roots;
    }
}

export class Installation {
    readonly target: string;
    readonly skill_id: string;
    readonly path: string;
    readonly origin: string;
    readonly linked: boolean;
    readonly writable: boolean;
    readonly full_plugin: boolean;
    readonly revision: string | null;

    constructor(
        target: string,
        skill_id: string,
        path_: string,
        origin: string,
        linked: boolean,
        writable: boolean,
        full_plugin: boolean = false,
        revision: string | null = null,
    ) {
        this.target = target;
        this.skill_id = skill_id;
        this.path = path_;
        this.origin = origin;
        this.linked = linked;
        this.writable = writable;
        this.full_plugin = full_plugin;
        this.revision = revision;
    }
}

export class InstallResult {
    readonly action: string;
    readonly path: string;
    readonly content_sha256: string;
    readonly warning: string | null;

    constructor(action: string, path_: string, content_sha256: string, warning: string | null = null) {
        this.action = action;
        this.path = path_;
        this.content_sha256 = content_sha256;
        this.warning = warning;
    }
}

export class TargetError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "TargetError";
    }
}

export class TargetConflict extends TargetError {
    constructor(message: string) {
        super(message);
        this.name = "TargetConflict";
    }
}

const _UNSET_HASH: unique symbol = Symbol("unset-hash");

function _expanduser(p: string): string {
    if (p === "~") return homedir();
    if (p.startsWith("~/")) return path.join(homedir(), p.slice(2));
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

function _parts_of(relative: string): string[] {
    return relative === "" ? [] : relative.split(path.sep).filter((part) => part !== "" && part !== ".");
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

function _join_segments(base: string, ...segments: string[]): string {
    const kept = segments.filter((segment) => segment !== "" && segment !== ".");
    return kept.length > 0 ? path.join(base, ...kept) : base;
}

const _ALNUM_RE = /^[\p{L}\p{N}-]+$/u;

export function target_adapters(home: string | null = null, project_root: string | null = null): Record<string, TargetAdapter> {
    const home_input = _expanduser(home ?? homedir());
    const home_lexical = path.resolve(home_input);
    const resolved_home = _resolve_lenient(home_input);
    let project: string | null = null;
    if (project_root !== null) {
        const candidate = path.resolve(_expanduser(project_root));
        const relative = _relative_or_null(home_lexical, candidate);
        if (relative === null) {
            throw new TargetError("project root must be under the user's home directory");
        }
        if (relative === "" || _resolve_lenient(candidate) === resolved_home) {
            throw new TargetError("project root must be a directory below the user's home");
        }
        if (!_is_dir_follow(candidate)) {
            throw new TargetError("project root must be an existing real directory without symlink components");
        }
        let current = home_lexical;
        for (const part of _parts_of(relative)) {
            current = path.join(current, part);
            if (_is_symlink(current)) {
                throw new TargetError("project root must be an existing real directory without symlink components");
            }
        }
        project = realpathSync(candidate);
        if (_relative_or_null(resolved_home, project) === null) {
            throw new TargetError("project root must be under the user's home directory");
        }
    }

    const agents = path.join(resolved_home, ".agents", "skills");
    const claude = path.join(resolved_home, ".claude", "skills");
    const project_agents = project !== null ? path.join(project, ".agents", "skills") : null;
    const project_claude = project !== null ? path.join(project, ".claude", "skills") : null;
    const agy_roots: [string, string][] = [
        [path.join(resolved_home, ".gemini", "config", "skills"), "user"],
        [path.join(resolved_home, ".gemini", "antigravity", "skills"), "app"],
    ];
    const pi_roots: [string, string][] = [
        [path.join(resolved_home, ".pi", "agent", "skills"), "user"],
        [agents, "shared"],
    ];
    const opencode_roots: [string, string][] = [
        [path.join(resolved_home, ".config", "opencode", "skills"), "user"],
        [agents, "shared"],
        [claude, "claude-skills-dir"],
    ];
    const opencode_read_only: string[] = [claude];
    if (project_agents !== null) {
        agy_roots.push([project_agents, "project"]);
        pi_roots.push([project_agents, "project"]);
        opencode_roots.push([project_agents, "project"]);
    }
    if (project_claude !== null) {
        opencode_roots.push([project_claude, "project-claude-skills"]);
        opencode_read_only.push(project_claude);
    }

    return {
        agy: new TargetAdapter(
            "agy",
            "Agy",
            project_agents ?? path.join(resolved_home, ".gemini", "config", "skills"),
            agy_roots,
        ),
        claude: new TargetAdapter(
            "claude",
            "Claude Code",
            project_claude ?? claude,
            project_claude !== null ? [[claude, "user"], [project_claude, "project"]] : [[claude, "user"]],
        ),
        pi: new TargetAdapter(
            "pi",
            "Pi",
            project_agents ?? path.join(resolved_home, ".pi", "agent", "skills"),
            pi_roots,
        ),
        opencode: new TargetAdapter(
            "opencode",
            "OpenCode",
            project_agents ?? path.join(resolved_home, ".config", "opencode", "skills"),
            opencode_roots,
            opencode_read_only,
        ),
    };
}

function _has_symlink_component(p: string, stop: string): boolean {
    let current = p;
    while (current !== stop && path.dirname(current) !== current) {
        if (_is_symlink(current)) return true;
        current = path.dirname(current);
    }
    return _is_symlink(stop);
}

type _Candidate = readonly [string, string, boolean, boolean];

function _plugin_installations(definition: SkillDefinition, target: string, home: string): _Candidate[] {
    const source = definition.source_for(target);
    if (_field(source, "type") !== "marketplace") {
        return [];
    }
    const provider = _field(source, "provider");
    const skill_id = _field(source, "skill");
    if (provider === "claude-code" && target === "claude") {
        const plugins = path.join(home, ".claude", "plugins");
        if (definition.install_mode === "full-plugin") {
            const cache_root = path.join(plugins, "cache", _field(source, "marketplace"), _field(source, "plugin"));
            if (!_is_dir_follow(cache_root) || _is_symlink(cache_root)) {
                return [];
            }
            let names: string[];
            try {
                names = readdirSync(cache_root);
            } catch {
                return [];
            }
            names.sort();
            const out: _Candidate[] = [];
            for (const name of names) {
                const candidate = path.join(cache_root, name);
                if (_is_dir_follow(candidate) && !_is_symlink(candidate)) {
                    out.push([candidate, "plugin", true, false]);
                }
            }
            return out;
        }
        return [
            [path.join(plugins, "cache", _field(source, "marketplace"), _field(source, "plugin"), _field(source, "version"), "skills", skill_id), "plugin", false, false],
            [path.join(plugins, "marketplaces", _field(source, "marketplace"), "skills", skill_id), "plugin-source", false, false],
        ];
    }
    if (provider === "antigravity" && target === "agy") {
        const plugin = path.join(home, ".gemini", "config", "plugins", _field(source, "plugin"));
        const full = definition.install_mode === "full-plugin";
        return [[full ? plugin : path.join(plugin, "skills", skill_id), "plugin", full, false]];
    }
    return [];
}

function _package_installations(definition: SkillDefinition, target: string, home: string): _Candidate[] {
    const source = definition.source_for(target);
    if (_field(source, "type") !== "npm") {
        return [];
    }
    const package_parts = _field(source, "package").split("/");
    const package_path = path.join(...package_parts);
    const subpath = _field_or_null(source, "subpath") ?? "";
    const candidates: string[] = [];
    if (target === "pi") {
        candidates.push(_join_segments(path.join(home, ".pi", "agent", "npm", "node_modules"), package_path, subpath));
    }
    if (target === "agy") {
        candidates.push(_join_segments(path.join(home, ".gemini", "config", "plugins"), package_parts[package_parts.length - 1] as string, subpath));
    }
    return candidates.map((candidate): _Candidate => [candidate, "package", false, false]);
}

function _is_plain_object(value: unknown): boolean {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function _manifest_data(plugin_root: string): Record<string, unknown> | null {
    for (const manifest of [path.join(plugin_root, "plugin.json"), path.join(plugin_root, ".claude-plugin", "plugin.json")]) {
        let lst: ReturnType<typeof lstatSync>;
        try {
            lst = lstatSync(manifest);
        } catch {
            continue;
        }
        if (lst.isSymbolicLink() || !lst.isFile() || lst.size > 1024 * 1024) {
            continue;
        }
        let data: unknown;
        try {
            data = JSON.parse(readFileSync(manifest, "utf8")) as unknown;
        } catch {
            continue;
        }
        if (_is_plain_object(data)) {
            return data as Record<string, unknown>;
        }
    }
    return null;
}

function _installed_plugin_version(p: string, source: Readonly<Record<string, string>>, full_plugin: boolean = false): string | null {
    if (source["type"] !== "marketplace") {
        return null;
    }
    const root = full_plugin ? p : path.dirname(path.dirname(p));
    const data = _manifest_data(root);
    if (data === null || data["name"] !== _field(source, "plugin")) {
        return null;
    }
    const version = data["version"];
    if (typeof version !== "string") {
        return null;
    }
    if (source["provider"] === "claude-code") {
        const parent_name = path.basename(path.dirname(root));
        const grandparent_name = path.basename(path.dirname(path.dirname(root)));
        if (parent_name === _field(source, "plugin") && grandparent_name === _field(source, "marketplace")) {
            return path.basename(root) === version ? version : null;
        }
        if (parent_name === "marketplaces" && path.basename(root) === _field(source, "marketplace")) {
            return version;
        }
    } else if (source["provider"] === "antigravity" && path.basename(root) === _field(source, "plugin")) {
        return version;
    }
    return null;
}

function _full_plugin_version(p: string, source: Readonly<Record<string, string>>): string | null {
    return _installed_plugin_version(p, source, true);
}

function _plugin_revision(p: string, source: Readonly<Record<string, string>>, full_plugin: boolean): string | null {
    const version = _installed_plugin_version(p, source, full_plugin);
    if (version !== null) {
        return version;
    }
    const root = full_plugin ? p : path.dirname(path.dirname(p));
    const data = _manifest_data(root);
    if (data !== null && typeof data["version"] === "string") {
        return data["version"];
    }
    if (!full_plugin && p.split(path.sep).includes("cache")) {
        return path.basename(path.dirname(path.dirname(p)));
    }
    return null;
}

/** One `<base>/<entry>/<leaf>` glob level, sorted by entry name (Python one-level glob analogue). */
function _glob_star(base: string, leaf: string): string[] {
    let names: string[];
    try {
        names = readdirSync(base);
    } catch {
        return [];
    }
    names.sort();
    const out: string[] = [];
    for (const name of names) {
        const candidate = path.join(base, name, leaf);
        if (_lexists(candidate)) {
            out.push(candidate);
        }
    }
    return out;
}

export function discover_installations(
    definition: SkillDefinition,
    target: string,
    opts: { home?: string | null | undefined; project_root?: string | null | undefined } = {},
): Installation[] {
    /** Find declared user-level and explicitly requested project skill copies. */
    const adapters = target_adapters(opts.home ?? null, opts.project_root ?? null);
    const adapter = adapters[target];
    if (adapter === undefined || !definition.targets.includes(target)) {
        return [];
    }
    const home_path = _resolve_lenient(opts.home ?? homedir());

    const candidates: _Candidate[] = [];
    if (definition.install_mode !== "full-plugin") {
        for (const [root, origin] of adapter.discovery_roots) {
            candidates.push([path.join(root, definition.id), origin, false, !adapter.read_only_roots.includes(root)]);
        }
    }
    candidates.push(..._plugin_installations(definition, target, home_path));
    if (target === "agy") {
        for (const candidate of _glob_star(path.join(home_path, ".gemini", "config", "plugins"), `skills/${definition.id}`)) {
            candidates.push([candidate, "plugin", false, false]);
        }
    } else if (target === "claude") {
        const source = definition.source_for(target);
        if (_field(source, "type") === "marketplace" && _field(source, "provider") === "claude-code") {
            const skill_id = _field(source, "skill");
            const plugins = path.join(home_path, ".claude", "plugins");
            for (const candidate of _glob_star(path.join(plugins, "cache", _field(source, "marketplace"), _field(source, "plugin")), `skills/${skill_id}`)) {
                candidates.push([candidate, "plugin", false, false]);
            }
            const marketplace_skill = path.join(plugins, "marketplaces", _field(source, "marketplace"), "skills", skill_id);
            if (_lexists(marketplace_skill)) {
                candidates.push([marketplace_skill, "plugin-source", false, false]);
            }
        }
    }
    candidates.push(..._package_installations(definition, target, home_path));

    const found: Installation[] = [];
    const resolved_paths = new Set<string>();
    for (const [candidate_path, origin, full_plugin, writable_flag] of candidates) {
        const source = definition.source_for(target);
        let valid: boolean;
        let linked: boolean;
        if (_is_symlink(candidate_path)) {
            valid = _is_dir_follow(candidate_path) && !full_plugin && _is_file_follow(path.join(candidate_path, "SKILL.md"));
            linked = true;
        } else {
            valid = full_plugin
                ? _full_plugin_version(candidate_path, source) !== null
                : (_is_dir_follow(candidate_path) && _is_file_follow(path.join(candidate_path, "SKILL.md"))) ||
                  (origin === "package" && _is_file_follow(candidate_path) && path.extname(candidate_path).toLowerCase() === ".md");
            linked = _has_symlink_component(candidate_path, home_path);
        }
        let revision: string | null = null;
        if (valid && (origin === "plugin" || origin === "plugin-source")) {
            revision = _plugin_revision(candidate_path, source, full_plugin);
        }
        const writable = writable_flag && !linked;
        if (!valid) {
            continue;
        }
        const resolved = realpathSync(candidate_path);
        if (resolved_paths.has(resolved)) {
            for (let index = 0; index < found.length; index += 1) {
                const current = found[index] as Installation;
                if (realpathSync(current.path) === resolved && writable && !current.writable) {
                    found[index] = new Installation(target, definition.id, candidate_path, origin, linked, true, full_plugin, revision);
                    break;
                }
            }
            continue;
        }
        resolved_paths.add(resolved);
        found.push(new Installation(target, definition.id, candidate_path, origin, linked, writable, full_plugin, revision));
    }
    return found;
}

export function validate_skill_destination(
    target: string,
    skill_id: string,
    opts: { destination: string; home?: string | null | undefined; project_root?: string | null | undefined },
): string {
    const adapters = target_adapters(opts.home ?? null, opts.project_root ?? null);
    const adapter = adapters[target];
    if (adapter === undefined) {
        throw new TargetError(`unsupported harness target: ${target}`);
    }
    if (!_ALNUM_RE.test(skill_id)) {
        throw new TargetError("skill id contains unsupported characters");
    }
    const home_path = _resolve_lenient(opts.home ?? homedir());
    const target_path = path.resolve(opts.destination);
    const allowed_roots = new Set<string>([adapter.primary_root]);
    for (const [root] of adapter.discovery_roots) {
        if (!adapter.read_only_roots.includes(root)) {
            allowed_roots.add(root);
        }
    }
    if (path.basename(target_path) !== skill_id || !allowed_roots.has(path.dirname(target_path))) {
        throw new TargetError("destination is not a supported skill root for this harness");
    }
    if (_has_symlink_component(target_path, home_path)) {
        throw new TargetError(`refusing to write through symlink: ${target_path}`);
    }
    return target_path;
}

function _ensure_real_directory(p: string, home: string): void {
    const relative = _relative_or_null(home, p);
    if (relative === null) {
        throw new TargetError("target directory must be under the user's home");
    }
    if (_is_symlink(home) || !_is_dir_follow(home)) {
        throw new TargetError("user home must be a real directory");
    }
    let current = home;
    for (const part of _parts_of(relative)) {
        current = path.join(current, part);
        if (_is_symlink(current)) {
            throw new TargetError(`refusing to write through symlink: ${current}`);
        }
        if (_lexists(current)) {
            if (!_is_dir_follow(current)) {
                throw new TargetError(`target path is not a directory: ${current}`);
            }
        } else {
            mkdirSync(current, { mode: 0o700 });
        }
    }
}

function _current_hash(p: string): string | null {
    if (!_exists_follow(p) && !_is_symlink(p)) {
        return null;
    }
    if (_is_symlink(p)) {
        return "unreadable";
    }
    try {
        return tree_sha256(p, { include_ignored: true });
    } catch (exc: unknown) {
        if (exc instanceof SourceError) return "unreadable";
        throw exc;
    }
}

/** `shutil.copytree(..., symlinks=True, ignore={.git,.DS_Store})` analogue, preserving modes like `copystat`. */
function _copy_tree(source: string, staging: string): void {
    mkdirSync(staging, { mode: 0o700 });
    const names = readdirSync(source).sort();
    for (const name of names) {
        if (name === ".git" || name === ".DS_Store") continue;
        const src = path.join(source, name);
        const dst = path.join(staging, name);
        const lst = lstatSync(src);
        if (lst.isSymbolicLink()) {
            symlinkSync(readlinkSync(src), dst);
        } else if (lst.isDirectory()) {
            _copy_tree(src, dst);
            try {
                chmodSync(dst, lst.mode & 0o7777);
            } catch {
                // mode is best-effort, mirroring copystat tolerance
            }
        } else {
            copyFileSync(src, dst);
            try {
                chmodSync(dst, lst.mode & 0o7777);
            } catch {
                // mode is best-effort, mirroring copystat tolerance
            }
        }
    }
}

function _error_message(exc: unknown): string {
    return exc instanceof Error ? exc.message : String(exc);
}

export function install_skill(
    target: string,
    skill_id: string,
    source: string,
    opts: {
        home?: string | null | undefined;
        project_root?: string | null | undefined;
        destination?: string | null | undefined;
        replace_conflicts?: boolean;
        expected_hash?: string | null | typeof _UNSET_HASH;
    } = {},
): InstallResult {
    /** Install or atomically update a skill directory after caller confirmation. */
    const home_opt = opts.home ?? null;
    const project_root = opts.project_root ?? null;
    const replace_conflicts = opts.replace_conflicts ?? false;
    const expected_hash: string | null | typeof _UNSET_HASH = opts.expected_hash === undefined ? _UNSET_HASH : opts.expected_hash;

    const adapters = target_adapters(home_opt, project_root);
    const adapter = adapters[target];
    if (adapter === undefined) {
        throw new TargetError(`unsupported harness target: ${target}`);
    }
    const home_path = _resolve_lenient(home_opt ?? homedir());
    const target_path = validate_skill_destination(target, skill_id, {
        home: home_path,
        project_root,
        destination: opts.destination ?? path.join(adapter.primary_root, skill_id),
    });
    _ensure_real_directory(path.dirname(target_path), home_path);

    const resolved_source = realpathSync(source);
    let source_hash: string;
    try {
        source_hash = tree_sha256(resolved_source);
    } catch (exc: unknown) {
        if (exc instanceof SourceError) {
            throw new TargetError(exc.message);
        }
        throw exc;
    }
    const current_hash = _current_hash(target_path);
    if (expected_hash !== _UNSET_HASH && current_hash !== expected_hash) {
        throw new TargetConflict(`destination changed after approval: ${target_path}`);
    }
    if (_exists_follow(target_path)) {
        if (_is_symlink(target_path) || !_is_dir_follow(target_path)) {
            throw new TargetError(`existing installation is not a real skill directory: ${target_path}`);
        }
        if (current_hash === "unreadable") {
            throw new TargetConflict(`existing skill cannot be safely compared: ${target_path}`);
        }
        if (current_hash === source_hash) {
            return new InstallResult("current", target_path, source_hash);
        }
        if (!replace_conflicts) {
            throw new TargetConflict(`existing skill differs from source: ${target_path}`);
        }
    }

    const had_previous = _exists_follow(target_path);
    const staging = path.join(path.dirname(target_path), `.${skill_id}.stage-${randomUUID().replace(/-/g, "")}`);
    const backup = path.join(path.dirname(target_path), `.${skill_id}.backup-${randomUUID().replace(/-/g, "")}`);
    let warning: string | null = null;
    let action = "";
    let has_active_error = false;
    let active_error: unknown = null;
    let restore_failed = false;
    try {
        _copy_tree(resolved_source, staging);
        const copied_hash = tree_sha256(staging);
        if (copied_hash !== source_hash) {
            throw new TargetError("staged skill content changed while copying");
        }
        validate_skill_destination(target, skill_id, { home: home_path, project_root, destination: target_path });
        _ensure_real_directory(path.dirname(target_path), home_path);
        if (expected_hash !== _UNSET_HASH && _current_hash(target_path) !== expected_hash) {
            throw new TargetConflict(`destination changed after approval: ${target_path}`);
        }
        validate_skill_destination(target, skill_id, { home: home_path, project_root, destination: target_path });
        if (had_previous) {
            renameSync(target_path, backup);
        }
        try {
            renameSync(staging, target_path);
        } catch (exc: unknown) {
            if (had_previous && _lexists(backup)) {
                try {
                    renameSync(backup, target_path);
                } catch (restore_error: unknown) {
                    restore_failed = true;
                    throw new TargetError(`${_error_message(exc)}; could not restore backup ${backup}: ${_error_message(restore_error)}`);
                }
            }
            throw exc;
        }
        if (_lexists(backup)) {
            try {
                rmSync(backup, { recursive: true });
            } catch (exc: unknown) {
                warning = `could not remove backup ${backup}: ${_error_message(exc)}`;
            }
        }
        action = had_previous ? "update" : "install";
    } catch (exc: unknown) {
        active_error = exc;
        has_active_error = true;
        throw exc;
    } finally {
        const cleanup_errors: string[] = [];
        if (_lexists(staging)) {
            try {
                rmSync(staging, { recursive: true });
            } catch (exc: unknown) {
                cleanup_errors.push(`could not remove staging directory ${staging}: ${_error_message(exc)}`);
            }
        }
        try {
            if (_lexists(backup) && !_lexists(target_path)) {
                renameSync(backup, target_path);
            }
        } catch (exc: unknown) {
            if (!restore_failed) {
                cleanup_errors.push(`could not restore backup ${backup}: ${_error_message(exc)}`);
            }
        }
        if (cleanup_errors.length > 0) {
            const cleanup_warning = cleanup_errors.join("; ");
            if (active_error instanceof TargetConflict) {
                throw new TargetConflict(`${active_error.message}; cleanup also failed: ${cleanup_warning}`);
            }
            if (active_error instanceof Error) {
                throw new TargetError(`${active_error.message}; cleanup also failed: ${cleanup_warning}`);
            }
            if (has_active_error) {
                process.emitWarning(`${_error_message(active_error)}; cleanup also failed: ${cleanup_warning}`);
            } else {
                warning = warning !== null ? `${warning}; ${cleanup_warning}` : cleanup_warning;
            }
        }
    }
    return new InstallResult(action, target_path, source_hash, warning);
}
