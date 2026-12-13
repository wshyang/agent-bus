/** Selection, conflict planning, and confirmation-gated skill application.
 *
 * TypeScript port of `src/agent_bus/skill_manager/manager.py`. Public names
 * mirror the Python module 1:1 (snake_case); Python `ValueError` becomes a
 * plain `Error` with the same message, the dataclasses become classes
 * (`SkillPair` keeps mutable `selected` plus `installed`/`status` getters),
 * `Path` parameters become strings, and keyword-only arguments become a
 * single options object. Python's `ExitStack` of `TemporaryDirectory`s
 * becomes an explicit temp-root list cleaned in a `finally`.
 *
 * Catch breadth: Python catches named tuples per site (e.g. source
 * acquisition catches `SourceError`/`CommandFailed`/`...`/`ValueError`).
 * Where that tuple includes the broad `ValueError`/`OSError` classes this
 * port catches any `Error`; where Python's tuple is narrow (the
 * `install_skill` call, the state `get` call) the port keeps the narrow
 * predicate (`TargetError` or a Node system error with a string `code`).
 */

import { mkdtempSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

import type { SkillDefinition } from "./catalog.ts";
import { CommandFailed, CommandUnavailable, OperationDeclined } from "./commands.ts";
import type { CommandPreview } from "./commands.ts";
import { SourceError, materialize_source, tree_sha256 } from "./sources.ts";
import type { SourceArtifact } from "./sources.ts";
import { StateError, StateStore } from "./state.ts";
import type { ManagedInstall } from "./state.ts";
import {
    TargetError,
    discover_installations,
    install_skill,
    target_adapters,
} from "./targets.ts";
import type { Installation, TargetAdapter } from "./targets.ts";
import { validate_skill_destination } from "./targets.ts";

export type ConfirmCommand = (preview: CommandPreview) => boolean;
export type ConfirmWrite = (name: string, action: string, destination: string, digest: string) => boolean;
export type ConfirmConflict = (name: string, target: string, destination: string, current: string, desired: string) => boolean;

export class SkillPair {
    definition: SkillDefinition;
    target: string;
    installations: readonly Installation[];
    selected: boolean;

    constructor(definition: SkillDefinition, target: string, installations: readonly Installation[], selected: boolean) {
        this.definition = definition;
        this.target = target;
        this.installations = installations;
        this.selected = selected;
    }

    get installed(): boolean {
        return this.installations.length > 0;
    }

    get status(): string {
        if (this.installations.length === 0) {
            return "not installed";
        }
        if (this.definition.install_mode === "full-plugin") {
            const wanted = _field(this.definition.source_for(this.target), "version");
            const versions = [...new Set(this.installations.map((item) => item.revision ?? "unknown"))].sort();
            return `plugin ${versions.join(", ")}${versions.includes(wanted) ? " (current)" : " (update available)"}`;
        }
        const kinds = [...new Set(this.installations.map((item) => (item.linked ? "linked" : item.origin)))].sort();
        return kinds.join(", ");
    }
}

export class PlanEntry {
    readonly pair: SkillPair;
    readonly action: string;
    readonly destinations: readonly string[];
    readonly source_label: string;
    readonly note: string;

    constructor(pair: SkillPair, action: string, destinations: readonly string[], source_label: string, note: string = "") {
        this.pair = pair;
        this.action = action;
        this.destinations = destinations;
        this.source_label = source_label;
        this.note = note;
    }
}

export class ApplyResult {
    readonly skill_id: string;
    readonly target: string;
    readonly action: string;
    readonly message: string;

    constructor(skill_id: string, target: string, action: string, message: string) {
        this.skill_id = skill_id;
        this.target = target;
        this.action = action;
        this.message = message;
    }
}

function _field(source: Readonly<Record<string, string>>, key: string): string {
    const value = source[key];
    if (value === undefined) {
        throw new Error(`missing field: ${key}`);
    }
    return value;
}

function _adapter(adapters: Readonly<Record<string, TargetAdapter>>, target: string): TargetAdapter {
    const adapter = adapters[target];
    if (adapter === undefined) {
        throw new Error(`unsupported harness target: ${target}`);
    }
    return adapter;
}

function _exists_follow(p: string): boolean {
    try {
        statSync(p);
        return true;
    } catch {
        return false;
    }
}

function _is_system_error(exc: unknown): boolean {
    return exc instanceof Error && typeof (exc as NodeJS.ErrnoException).code === "string";
}

function _error_message(exc: unknown): string {
    return exc instanceof Error ? exc.message : String(exc);
}

/** Stable serialization with sorted object keys (Python `json.dumps(..., sort_keys=True)` analogue). */
function _stable_stringify(value: unknown): string {
    if (value === null || typeof value !== "object") {
        return JSON.stringify(value) ?? "null";
    }
    if (Array.isArray(value)) {
        return `[${value.map(_stable_stringify).join(",")}]`;
    }
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${_stable_stringify(obj[key])}`).join(",")}}`;
}

export function source_label(definition: SkillDefinition, target: string): string {
    const source = definition.source_for(target);
    const kind = _field(source, "type");
    if (kind === "local") {
        return `local:${_field(source, "path")}`;
    }
    if (kind === "git") {
        return `${_field(source, "repo")}@${_field(source, "ref")}`;
    }
    if (kind === "npm") {
        return `${_field(source, "package")}@${_field(source, "version")}`;
    }
    if (kind === "skills-cli") {
        return `skills:${_field(source, "repository")}#${_field(source, "skill")} sha256:${_field(source, "content_sha256").slice(0, 12)}`;
    }
    if (kind === "marketplace") {
        return `${_field(source, "provider")}:${_field(source, "marketplace")}/${_field(source, "plugin")}@${_field(source, "version")}`;
    }
    return kind;
}

export function discover_pairs(
    definitions: Iterable<SkillDefinition>,
    opts: { home?: string | null | undefined; project_root?: string | null | undefined } = {},
): SkillPair[] {
    /** Build one checkbox row per declared skill/harness pair, checked when found. */
    const sorted = [...definitions].sort((a, b) => {
        const an = a.name.toLowerCase();
        const bn = b.name.toLowerCase();
        if (an !== bn) return an < bn ? -1 : 1;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    const pairs: SkillPair[] = [];
    for (const definition of sorted) {
        for (const target of [...definition.targets].sort()) {
            const installations = discover_installations(definition, target, {
                home: opts.home ?? null,
                project_root: opts.project_root ?? null,
            });
            pairs.push(new SkillPair(definition, target, installations, installations.length > 0));
        }
    }
    return pairs;
}

export function build_plan(
    pairs: Iterable<SkillPair>,
    opts: { home?: string | null | undefined; project_root?: string | null | undefined } = {},
): PlanEntry[] {
    const adapters = target_adapters(opts.home ?? null, opts.project_root ?? null);
    const plan: PlanEntry[] = [];
    for (const pair of pairs) {
        if (!pair.selected) {
            continue;
        }
        const label = source_label(pair.definition, pair.target);
        if (pair.definition.install_mode === "full-plugin") {
            const wanted = _field(pair.definition.source_for(pair.target), "version");
            if (pair.installations.some((item) => item.revision === wanted)) {
                plan.push(new PlanEntry(pair, "current", pair.installations.map((item) => item.path), label));
            } else {
                plan.push(
                    new PlanEntry(
                        pair,
                        "unsupported-full-plugin",
                        pair.installations.map((item) => item.path),
                        label,
                        "native plugin install/update is not yet allowlisted for this provider",
                    ),
                );
            }
            continue;
        }
        const writable = pair.installations.filter((item) => item.writable).map((item) => item.path);
        const read_only = pair.installations.filter((item) => !item.writable);
        if (writable.length > 0) {
            const note = read_only.length > 0 ? "read-only package/plugin copies will remain unchanged" : "";
            plan.push(new PlanEntry(pair, "update", writable, label, note));
        } else if (pair.installations.length > 0) {
            const origins = [...new Set(pair.installations.map((item) => item.origin))].sort().join(", ");
            plan.push(
                new PlanEntry(
                    pair,
                    "read-only",
                    pair.installations.map((item) => item.path),
                    label,
                    `installed via ${origins}; manager will not write through links or mutate packages`,
                ),
            );
        } else {
            const destination = path.join(_adapter(adapters, pair.target).primary_root, pair.definition.id);
            plan.push(new PlanEntry(pair, "install", [destination], label));
        }
    }

    const shared = new Map<string, number[]>();
    plan.forEach((entry, index) => {
        if (entry.action !== "install" && entry.action !== "update" && entry.action !== "current" && entry.action !== "read-only") {
            return;
        }
        for (const destination of entry.destinations) {
            const key = path.resolve(destination);
            const indexes = shared.get(key);
            if (indexes === undefined) {
                shared.set(key, [index]);
            } else {
                indexes.push(index);
            }
        }
    });
    for (const [destination, indexes] of shared) {
        if (indexes.length < 2) {
            continue;
        }
        const source_keys = new Set(
            indexes.map((index) => {
                const entry = plan[index] as PlanEntry;
                return _stable_stringify(entry.pair.definition.source_for(entry.pair.target));
            }),
        );
        if (source_keys.size > 1) {
            for (const index of indexes) {
                const entry = plan[index] as PlanEntry;
                plan[index] = new PlanEntry(
                    entry.pair,
                    "conflict",
                    entry.destinations,
                    entry.source_label,
                    `different harness-specific sources share ${destination}; no files will be changed`,
                );
            }
        }
    }
    return plan;
}

export function render_plan(plan: Iterable<PlanEntry>): string[] {
    const lines: string[] = [];
    for (const entry of plan) {
        const paths = entry.destinations.join(", ") || "(no destination)";
        const suffix = entry.note ? ` — ${entry.note}` : "";
        lines.push(`${entry.action.toUpperCase().padEnd(22)} ${entry.pair.definition.name} [${entry.pair.target}] from ${entry.source_label} -> ${paths}${suffix}`);
    }
    return lines.length > 0 ? lines : ["No selected skill/harness pairs."];
}

function _path_hash(p: string): string {
    return tree_sha256(p, { include_ignored: true });
}

function _record_state(store: StateStore, plan_entry: PlanEntry, destination: string, artifact: SourceArtifact, content_sha256: string): void {
    store.record(plan_entry.pair.target, plan_entry.pair.definition.id, destination, artifact.revision, content_sha256);
}

export function apply_plan(
    plan: Iterable<PlanEntry>,
    opts: {
        home?: string | null | undefined;
        state_store?: StateStore | null | undefined;
        project_root?: string | null | undefined;
        confirm_command: ConfirmCommand;
        confirm_write: ConfirmWrite;
        confirm_conflict: ConfirmConflict;
    },
): ApplyResult[] {
    /** Snapshot selected destinations before source acquisition, then apply only unchanged paths. */
    const home_path = opts.home ? path.resolve(opts.home) : homedir();
    const project_root = opts.project_root ?? null;
    const store = (opts.state_store ?? new StateStore(home_path)).load();
    const plan_entries = [...plan];
    const results: ApplyResult[] = [];
    const work: [PlanEntry, SourceArtifact, string[]][] = [];
    const source_cache = new Map<string, SourceArtifact>();
    const destinations_by_entry = new Map<number, string[]>();
    const destination_hashes = new Map<string, string | null>();
    const preflight_errors = new Map<number, string>();

    plan_entries.forEach((entry, index) => {
        if (entry.action !== "install" && entry.action !== "update") {
            return;
        }
        const pair = entry.pair;
        try {
            const destinations = entry.destinations.map((destination) =>
                validate_skill_destination(pair.target, pair.definition.id, {
                    home: home_path,
                    project_root,
                    destination,
                }),
            );
            destinations_by_entry.set(index, destinations);
            for (const destination of destinations) {
                if (!destination_hashes.has(destination)) {
                    destination_hashes.set(destination, _exists_follow(destination) ? _path_hash(destination) : null);
                }
            }
        } catch (exc: unknown) {
            if (exc instanceof Error) {
                preflight_errors.set(index, exc.message);
            } else {
                throw exc;
            }
        }
    });

    const temp_roots: string[] = [];
    try {
        plan_entries.forEach((entry, index) => {
            const pair = entry.pair;
            if (
                entry.action === "current" ||
                entry.action === "read-only" ||
                entry.action === "unsupported-full-plugin" ||
                entry.action === "conflict"
            ) {
                results.push(
                    new ApplyResult(pair.definition.id, pair.target, entry.action, entry.note || "already at the declared version"),
                );
                return;
            }
            const preflight_error = preflight_errors.get(index);
            if (preflight_error !== undefined) {
                results.push(new ApplyResult(pair.definition.id, pair.target, "failed", preflight_error));
                return;
            }
            try {
                const prior = destinations_by_entry.get(index);
                if (prior === undefined) {
                    throw new Error(`missing validated destinations for plan entry ${index}`);
                }
                const destinations = prior.map((destination) =>
                    validate_skill_destination(pair.target, pair.definition.id, {
                        home: home_path,
                        project_root,
                        destination,
                    }),
                );
                const source = pair.definition.source_for(pair.target);
                const source_key = _stable_stringify([
                    pair.definition.install_mode,
                    source,
                    _field(source, "type") === "skills-cli" ? pair.target : null,
                ]);
                let artifact = source_cache.get(source_key);
                if (artifact === undefined) {
                    const temp = mkdtempSync(path.join(tmpdir(), "skill-manager-"));
                    temp_roots.push(temp);
                    artifact = materialize_source(pair.definition, pair.target, temp, {
                        confirm: opts.confirm_command,
                        home: home_path,
                    });
                    source_cache.set(source_key, artifact);
                }
                if (artifact.full_plugin) {
                    results.push(
                        new ApplyResult(
                            pair.definition.id,
                            pair.target,
                            "unsupported-full-plugin",
                            "full plugin source is available but native plugin installation is not allowlisted",
                        ),
                    );
                    return;
                }
                work.push([entry, artifact, destinations]);
            } catch (exc: unknown) {
                if (
                    exc instanceof SourceError ||
                    exc instanceof CommandFailed ||
                    exc instanceof CommandUnavailable ||
                    exc instanceof OperationDeclined ||
                    exc instanceof TargetError ||
                    exc instanceof Error
                ) {
                    results.push(new ApplyResult(pair.definition.id, pair.target, "failed", _error_message(exc)));
                } else {
                    throw exc;
                }
            }
        });

        const grouped = new Map<string, [PlanEntry, SourceArtifact][]>();
        for (const [entry, artifact, destinations] of work) {
            for (const destination of destinations) {
                const operations = grouped.get(destination);
                if (operations === undefined) {
                    grouped.set(destination, [[entry, artifact]]);
                } else {
                    operations.push([entry, artifact]);
                }
            }
        }

        for (const [destination, operations] of grouped) {
            const first = operations[0] as [PlanEntry, SourceArtifact];
            const first_entry = first[0];
            const artifact = first[1];
            try {
                for (const [entry] of operations) {
                    validate_skill_destination(entry.pair.target, entry.pair.definition.id, {
                        home: home_path,
                        project_root,
                        destination,
                    });
                }
            } catch (exc: unknown) {
                if (exc instanceof SourceError || exc instanceof TargetError) {
                    for (const [entry] of operations) {
                        results.push(new ApplyResult(entry.pair.definition.id, entry.pair.target, "failed", _error_message(exc)));
                    }
                    continue;
                }
                throw exc;
            }
            let hashes: Set<string>;
            try {
                hashes = new Set(operations.map(([, operation_artifact]) => tree_sha256(operation_artifact.path)));
            } catch (exc: unknown) {
                if (exc instanceof SourceError || exc instanceof TargetError) {
                    for (const [entry] of operations) {
                        results.push(new ApplyResult(entry.pair.definition.id, entry.pair.target, "failed", _error_message(exc)));
                    }
                    continue;
                }
                throw exc;
            }
            if (hashes.size !== 1) {
                for (const [entry] of operations) {
                    results.push(
                        new ApplyResult(
                            entry.pair.definition.id,
                            entry.pair.target,
                            "conflict",
                            `shared destination has different target-specific source content: ${destination}`,
                        ),
                    );
                }
                continue;
            }
            const source_hash = [...hashes][0] as string;
            let current_hash: string | null;
            try {
                validate_skill_destination(first_entry.pair.target, first_entry.pair.definition.id, {
                    home: home_path,
                    project_root,
                    destination,
                });
                current_hash = _exists_follow(destination) ? _path_hash(destination) : null;
            } catch (exc: unknown) {
                if (exc instanceof SourceError || exc instanceof TargetError || _is_system_error(exc)) {
                    for (const [entry] of operations) {
                        results.push(new ApplyResult(entry.pair.definition.id, entry.pair.target, "failed", _error_message(exc)));
                    }
                    continue;
                }
                throw exc;
            }
            if (!destination_hashes.has(destination)) {
                throw new Error(`missing destination snapshot: ${destination}`);
            }
            if (current_hash !== destination_hashes.get(destination)) {
                for (const [entry] of operations) {
                    results.push(
                        new ApplyResult(
                            entry.pair.definition.id,
                            entry.pair.target,
                            "conflict",
                            "destination changed while source was staged; existing files were preserved",
                        ),
                    );
                }
                continue;
            }

            let allow_replace = false;
            let warning: string | null = null;
            let installed_hash = source_hash;
            let action: string;
            let result_path = destination;
            if (current_hash === source_hash) {
                action = "current";
            } else {
                if (current_hash !== null) {
                    let records: (ManagedInstall | null)[];
                    try {
                        records = operations.map(([entry]) =>
                            store.get(entry.pair.target, entry.pair.definition.id, destination),
                        );
                    } catch (exc: unknown) {
                        if (exc instanceof StateError) {
                            for (const [entry] of operations) {
                                results.push(new ApplyResult(entry.pair.definition.id, entry.pair.target, "failed", _error_message(exc)));
                            }
                            continue;
                        }
                        throw exc;
                    }
                    const known_hashes = new Set(
                        records.filter((record): record is ManagedInstall => record !== null).map((record) => record.content_sha256),
                    );
                    if (known_hashes.size === 1 && known_hashes.has(current_hash)) {
                        allow_replace = true;
                    } else {
                        allow_replace = opts.confirm_conflict(
                            first_entry.pair.definition.name,
                            first_entry.pair.target,
                            destination,
                            current_hash,
                            source_hash,
                        );
                        if (!allow_replace) {
                            for (const [entry] of operations) {
                                results.push(
                                    new ApplyResult(entry.pair.definition.id, entry.pair.target, "conflict", "existing files were preserved"),
                                );
                            }
                            continue;
                        }
                    }
                }
                action = current_hash !== null ? "update" : "install";
                if (!opts.confirm_write(first_entry.pair.definition.name, action, destination, source_hash)) {
                    for (const [entry] of operations) {
                        results.push(
                            new ApplyResult(entry.pair.definition.id, entry.pair.target, "declined", "filesystem change declined"),
                        );
                    }
                    continue;
                }
                try {
                    const installed = install_skill(first_entry.pair.target, first_entry.pair.definition.id, artifact.path, {
                        home: home_path,
                        project_root,
                        destination,
                        replace_conflicts: allow_replace,
                        expected_hash: current_hash,
                    });
                    action = installed.action;
                    result_path = installed.path;
                    warning = installed.warning;
                    installed_hash = installed.content_sha256;
                } catch (exc: unknown) {
                    if (exc instanceof TargetError || _is_system_error(exc)) {
                        for (const [entry] of operations) {
                            results.push(new ApplyResult(entry.pair.definition.id, entry.pair.target, "failed", _error_message(exc)));
                        }
                        continue;
                    }
                    throw exc;
                }
            }
            const warning_suffix = warning !== null ? `; warning: ${warning}` : "";
            const message = `${result_path}${warning_suffix}`;
            for (const [entry, operation_artifact] of operations) {
                try {
                    _record_state(store, entry, result_path, operation_artifact, installed_hash);
                    store.save();
                    results.push(new ApplyResult(entry.pair.definition.id, entry.pair.target, action, message));
                } catch (exc: unknown) {
                    if (exc instanceof StateError || _is_system_error(exc)) {
                        results.push(
                            new ApplyResult(
                                entry.pair.definition.id,
                                entry.pair.target,
                                "installed-state-error",
                                `skill is present at ${result_path}, but manager state was not saved: ${_error_message(exc)}${warning_suffix}`,
                            ),
                        );
                    } else {
                        throw exc;
                    }
                }
            }
        }
    } finally {
        for (const temp of temp_roots) {
            try {
                rmSync(temp, { recursive: true, force: true });
            } catch {
                // best-effort temp cleanup
            }
        }
    }
    return results;
}
