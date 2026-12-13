/**
 * Integration tests for selection, preview planning, and safe application.
 *
 * Mechanical 1:1 port of `tests/test_skill_manager.py` (node:test).
 * Python `mock.patch` sites become filesystem fakes where the same
 * observable contract can be driven through real filesystem states
 * (unreadable directory, immutable file, watcher process editing the
 * destination mid-acquisition). One test is Python-bound and skipped with
 * a reason: it requires stubbing `tree_sha256`/`install_skill` inside
 * manager.ts, whose ESM bindings expose no injection seam. Where a fake
 * replaces a mock that also asserted "materialize_source was not called",
 * that internal-call assertion is dropped and noted at the site; the
 * observable contract (failed result, no conflict prompt, files
 * preserved) is still asserted.
 */

import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { parse_definition } from "../src/skill_manager/catalog.ts";
import type { SkillDefinition } from "../src/skill_manager/catalog.ts";
import { apply_plan, build_plan, discover_pairs } from "../src/skill_manager/manager.ts";
import type { ApplyResult, PlanEntry } from "../src/skill_manager/manager.ts";
import { StateStore } from "../src/skill_manager/state.ts";

function makeHome(prefix: string): string {
    return realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
}

function cleanup(home: string): void {
    rmSync(home, { recursive: true, force: true });
}

function makeSkill(dirPath: string, text: string): string {
    mkdirSync(dirPath, { recursive: true });
    writeFileSync(path.join(dirPath, "SKILL.md"), text, "utf8");
    return dirPath;
}

function definition(skillId: string, sourcePath: string, targets?: string[]): SkillDefinition {
    return parse_definition({
        schema_version: 1,
        id: skillId,
        name: skillId,
        description: `Definition for ${skillId}`,
        source: { type: "local", path: sourcePath },
        targets: targets ?? ["pi"],
    });
}

function isRoot(): boolean {
    return typeof process.getuid === "function" && process.getuid() === 0;
}

function chflagsImmutable(filePath: string, on: boolean): void {
    execFileSync("chflags", [on ? "uchg" : "nouchg", filePath]);
}

interface RunApplyOpts {
    conflict?: boolean;
    write?: boolean;
    project_root?: string;
    prompts?: unknown[][];
}

function runApply(plan: PlanEntry[], home: string, state: StateStore, opts: RunApplyOpts = {}): ApplyResult[] {
    const conflict = opts.conflict ?? true;
    const write = opts.write ?? true;
    const prompts = opts.prompts;
    return apply_plan(plan, {
        home,
        state_store: state,
        project_root: opts.project_root ?? null,
        confirm_command: () => true,
        confirm_write: () => write,
        confirm_conflict: (...args: unknown[]) => {
            if (prompts !== undefined) prompts.push(args);
            return conflict;
        },
    });
}

function loadState(home: string, statePath?: string): StateStore {
    return new StateStore(home, statePath ?? path.join(home, "state")).load();
}

test("test_installed_pairs_start_checked_and_missing_pairs_unchecked", () => {
    const home = makeHome("skill-manager-");
    try {
        const source = makeSkill(path.join(home, "source/sample"), "content\n");
        mkdirSync(path.join(home, ".pi/agent/skills"), { recursive: true });
        makeSkill(path.join(home, ".pi/agent/skills/sample"), "old content\n");
        const definitions = [definition("sample", source, ["pi", "claude"])];
        const pairs = discover_pairs(definitions, { home });
        assert.deepEqual(
            pairs.map((pair) => [pair.target, pair.selected]),
            [
                ["claude", false],
                ["pi", true],
            ],
        );
    } finally {
        cleanup(home);
    }
});

test("test_apply_installs_and_records_state", () => {
    const home = makeHome("skill-manager-");
    try {
        const source = makeSkill(path.join(home, "source/sample"), "version one\n");
        const def = definition("sample", source);
        const pairs = discover_pairs([def], { home });
        const first = pairs[0];
        assert.ok(first !== undefined);
        first.selected = true;
        const state = loadState(home);
        const plan = build_plan(pairs, { home });
        const results = runApply(plan, home, state);
        const destination = path.join(home, ".pi/agent/skills/sample");
        assert.equal(results[0]?.action, "install");
        assert.equal(readFileSync(path.join(destination, "SKILL.md"), "utf8"), "version one\n");
        const record = loadState(home).get("pi", "sample", destination);
        assert.ok(record !== null);
    } finally {
        cleanup(home);
    }
});

test("test_managed_update_is_safe_but_untracked_conflict_requires_approval", () => {
    const home = makeHome("skill-manager-");
    try {
        const source = makeSkill(path.join(home, "source/sample"), "version one\n");
        const def = definition("sample", source);
        const pairs = discover_pairs([def], { home });
        const p0 = pairs[0];
        assert.ok(p0 !== undefined);
        p0.selected = true;
        runApply(build_plan(pairs, { home }), home, loadState(home));

        writeFileSync(path.join(source, "SKILL.md"), "version two\n", "utf8");
        const pairs2 = discover_pairs([def], { home });
        const p1 = pairs2[0];
        assert.ok(p1 !== undefined);
        p1.selected = true;
        const safeUpdate = runApply(build_plan(pairs2, { home }), home, loadState(home), { conflict: false });
        const destination = path.join(home, ".pi/agent/skills/sample");
        assert.equal(safeUpdate[0]?.action, "update");
        assert.equal(readFileSync(path.join(destination, "SKILL.md"), "utf8"), "version two\n");

        writeFileSync(path.join(destination, "SKILL.md"), "user edit\n", "utf8");
        const pairs3 = discover_pairs([def], { home });
        const p2 = pairs3[0];
        assert.ok(p2 !== undefined);
        p2.selected = true;
        const declined = runApply(build_plan(pairs3, { home }), home, loadState(home), { conflict: false });
        assert.equal(declined[0]?.action, "conflict");
        assert.equal(readFileSync(path.join(destination, "SKILL.md"), "utf8"), "user edit\n");

        const pairs4 = discover_pairs([def], { home });
        const p3 = pairs4[0];
        assert.ok(p3 !== undefined);
        p3.selected = true;
        const accepted = runApply(build_plan(pairs4, { home }), home, loadState(home), { conflict: true });
        assert.equal(accepted[0]?.action, "update");
        assert.equal(readFileSync(path.join(destination, "SKILL.md"), "utf8"), "version two\n");
    } finally {
        cleanup(home);
    }
});

test("test_shared_destination_with_harness_specific_sources_fails_closed", () => {
    const home = makeHome("skill-manager-");
    try {
        const piSource = makeSkill(path.join(home, "source/pi"), "pi variant\n");
        const ocSource = makeSkill(path.join(home, "source/opencode"), "opencode variant\n");
        const shared = makeSkill(path.join(home, ".agents/skills/sample"), "pi variant\n");
        const def = parse_definition({
            schema_version: 1,
            id: "sample",
            name: "sample",
            description: "test",
            source: { type: "local", path: piSource },
            targets: ["pi", "opencode"],
            target_sources: { opencode: { type: "local", path: ocSource } },
        });
        const pairs = discover_pairs([def], { home });
        assert.equal(pairs.length, 2);
        const plan = build_plan(pairs, { home });
        assert.deepEqual(
            plan.map((entry) => entry.action),
            ["conflict", "conflict"],
        );
        const results = runApply(plan, home, loadState(home));
        assert.deepEqual(
            results.map((result) => result.action),
            ["conflict", "conflict"],
        );
        assert.equal(readFileSync(path.join(shared, "SKILL.md"), "utf8"), "pi variant\n");
    } finally {
        cleanup(home);
    }
});

test("test_backup_cleanup_warning_reaches_apply_result", (t: TestContext) => {
    if (process.platform !== "darwin") {
        t.skip("backup-cleanup fake needs BSD chflags uchg (darwin); Python mocked install_skill to return a warning");
        return;
    }
    // Fake for Python's mock.patch(manager.install_skill, return_value=
    // InstallResult("update", dest, "a"*64, "backup retained")): the old
    // SKILL.md is user-immutable, so the real install's backup removal
    // genuinely fails and the real warning must reach the apply message.
    const home = makeHome("skill-manager-");
    const source = makeSkill(path.join(home, "source/sample"), "new\n");
    const destination = makeSkill(path.join(home, ".pi/agent/skills/sample"), "old\n");
    const destSkill = path.join(destination, "SKILL.md");
    chflagsImmutable(destSkill, true);
    try {
        const def = definition("sample", source);
        const plan = build_plan(discover_pairs([def], { home }), { home });
        const results = runApply(plan, home, loadState(home));
        assert.equal(results[0]?.action, "update");
        assert.ok(results[0]?.message.includes("warning: could not remove backup"));
        assert.equal(readFileSync(destSkill, "utf8"), "new\n");
    } finally {
        try {
            chflagsImmutable(destSkill, false);
        } catch {
            // installed copy is not immutable; ignore
        }
        const parent = path.dirname(destination);
        for (const name of readdirSync(parent)) {
            if (name.startsWith(".sample.backup-")) {
                try {
                    chflagsImmutable(path.join(parent, name, "SKILL.md"), false);
                } catch {
                    // best-effort cleanup
                }
            }
        }
        cleanup(home);
    }
});

test("test_read_only_plugin_and_full_plugin_are_not_mutated", () => {
    const home = makeHome("skill-manager-");
    try {
        const source = makeSkill(path.join(home, "source/rust-patterns"), "skill\n");
        const pluginSkill = makeSkill(
            path.join(home, ".gemini/config/plugins/ecc/skills/rust-patterns"),
            "plugin copy\n",
        );
        const def = definition("rust-patterns", source, ["agy"]);
        const pairs = discover_pairs([def], { home });
        assert.equal(pairs[0]?.selected, true);
        const plan = build_plan(pairs, { home });
        const results = runApply(plan, home, loadState(home));
        assert.equal(results[0]?.action, "read-only");
        assert.equal(readFileSync(path.join(pluginSkill, "SKILL.md"), "utf8"), "plugin copy\n");
    } finally {
        cleanup(home);
    }
});

test("test_project_scope_uses_project_destination_only_when_requested", () => {
    const home = makeHome("skill-manager-");
    try {
        const project = path.join(home, "repo");
        mkdirSync(project);
        const source = makeSkill(path.join(home, "source/sample"), "project skill\n");
        const def = definition("sample", source);
        const userPair = discover_pairs([def], { home })[0];
        assert.ok(userPair !== undefined);
        userPair.selected = true;
        const projectPair = discover_pairs([def], { home, project_root: project })[0];
        assert.ok(projectPair !== undefined);
        projectPair.selected = true;
        assert.notEqual(
            build_plan([userPair], { home })[0]?.destinations[0],
            build_plan([projectPair], { home, project_root: project })[0]?.destinations[0],
        );
        const results = apply_plan(build_plan([projectPair], { home, project_root: project }), {
            home,
            state_store: loadState(home),
            project_root: project,
            confirm_command: () => true,
            confirm_write: () => true,
            confirm_conflict: () => true,
        });
        assert.equal(results[0]?.action, "install");
        assert.equal(
            readFileSync(path.join(project, ".agents/skills/sample/SKILL.md"), "utf8"),
            "project skill\n",
        );
    } finally {
        cleanup(home);
    }
});

test("test_apply_rejects_a_destination_reached_through_symlink", () => {
    const home = makeHome("skill-manager-");
    try {
        const outside = path.join(home, "outside");
        mkdirSync(outside);
        mkdirSync(path.join(home, ".pi"));
        symlinkSync(outside, path.join(home, ".pi/agent"), "dir");
        const source = makeSkill(path.join(home, "source/sample"), "do not write outside\n");
        const def = definition("sample", source);
        const pair = discover_pairs([def], { home })[0];
        assert.ok(pair !== undefined);
        pair.selected = true;
        const results = runApply(build_plan([pair], { home }), home, loadState(home));
        assert.equal(results[0]?.action, "failed");
        assert.equal(existsSync(path.join(outside, "skills/sample")), false);
    } finally {
        cleanup(home);
    }
});

test("test_unreadable_shared_destination_fails_closed_without_replacement", (t: TestContext) => {
    if (process.platform === "win32" || isRoot()) {
        t.skip("requires non-root POSIX directory permissions");
        return;
    }
    // Fake for Python's mock.patch(manager._path_hash, side_effect=
    // SourceError) + mock.patch(materialize_source): a chmod-0 private
    // directory makes the real destination hash fail in preflight, before
    // any acquisition or prompt. The materialize-not-called internal
    // assertion has no TS seam and is dropped; failed/no-prompt/preserved
    // are asserted.
    const home = makeHome("skill-manager-");
    const source = makeSkill(path.join(home, "source/sample"), "source\n");
    const shared = makeSkill(path.join(home, ".agents/skills/sample"), "existing\n");
    const privateDir = path.join(shared, "private");
    mkdirSync(privateDir);
    writeFileSync(path.join(privateDir, "notes.txt"), "private\n", "utf8");
    chmodSync(privateDir, 0);
    try {
        const def = definition("sample", source, ["pi", "opencode"]);
        const plan = build_plan(discover_pairs([def], { home }), { home });
        const prompts: unknown[][] = [];
        const results = runApply(plan, home, loadState(home), { prompts });
        assert.deepEqual(
            results.map((result) => result.action),
            ["failed", "failed"],
        );
        assert.deepEqual(prompts, []);
        assert.equal(readFileSync(path.join(shared, "SKILL.md"), "utf8"), "existing\n");
    } finally {
        chmodSync(privateDir, 0o700);
        cleanup(home);
    }
});

test("test_unreadable_nested_destination_fails_before_prompt_or_acquisition", (t: TestContext) => {
    if (process.platform === "win32" || isRoot()) {
        t.skip("requires non-root POSIX directory permissions");
        return;
    }
    // Same chmod-0 fake as the shared-destination test above (Python
    // mocked materialize_source to assert it was never called; no TS seam).
    const home = makeHome("skill-manager-");
    const source = makeSkill(path.join(home, "source/sample"), "replacement\n");
    const destination = makeSkill(path.join(home, ".pi/agent/skills/sample"), "existing\n");
    const privateDir = path.join(destination, "private");
    mkdirSync(privateDir);
    writeFileSync(path.join(privateDir, "notes.txt"), "private\n", "utf8");
    chmodSync(privateDir, 0);
    try {
        const def = definition("sample", source);
        const plan = build_plan(discover_pairs([def], { home }), { home });
        const prompts: unknown[][] = [];
        const results = runApply(plan, home, loadState(home), { prompts });
        assert.deepEqual(
            results.map((result) => result.action),
            ["failed"],
        );
        assert.deepEqual(prompts, []);
        assert.equal(readFileSync(path.join(destination, "SKILL.md"), "utf8"), "existing\n");
    } finally {
        chmodSync(privateDir, 0o700);
        cleanup(home);
    }
});

test("test_ignored_metadata_in_destination_requires_conflict_approval", () => {
    const home = makeHome("skill-manager-");
    const statePath = path.join(home, "state");
    const source = makeSkill(path.join(home, "source/sample"), "source\n");
    const def = definition("sample", source);
    const pairs = discover_pairs([def], { home });
    const p0 = pairs[0];
    assert.ok(p0 !== undefined);
    p0.selected = true;
    const first = runApply(build_plan(pairs, { home }), home, loadState(home, statePath));
    const destination = path.join(home, ".pi/agent/skills/sample");
    const gitDir = path.join(destination, ".git");
    mkdirSync(gitDir);
    writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n", "utf8");
    const privateDir = path.join(gitDir, "private");
    mkdirSync(privateDir);
    writeFileSync(path.join(privateDir, "notes.txt"), "unreadable metadata\n", "utf8");
    chmodSync(privateDir, 0);
    writeFileSync(path.join(destination, ".DS_Store"), Buffer.from("metadata"));
    const pairs2 = discover_pairs([def], { home });
    const p1 = pairs2[0];
    assert.ok(p1 !== undefined);
    p1.selected = true;
    const prompts: unknown[][] = [];
    let results: ApplyResult[];
    try {
        results = runApply(build_plan(pairs2, { home }), home, loadState(home, statePath), {
            conflict: false,
            prompts,
        });
    } finally {
        chmodSync(privateDir, 0o700);
    }
    try {
        assert.equal(first[0]?.action, "install");
        assert.equal(results[0]?.action, "conflict");
        assert.equal(prompts.length, 1);
        assert.equal(readFileSync(path.join(gitDir, "HEAD"), "utf8"), "ref: refs/heads/main\n");
        assert.equal(readFileSync(path.join(destination, ".DS_Store"), "utf8"), "metadata");
    } finally {
        cleanup(home);
    }
});

test(
    "test_state_record_uses_verified_install_digest_without_rehash",
    {
        skip: "Python-bound: requires mock.patch(manager.tree_sha256, side_effect=[digest, SourceError]) plus mock.patch(manager.install_skill) returning a sentinel digest, to prove the state record uses the verified install digest without rehashing; manager.ts imports both as ESM bindings with no injection seam",
    },
    () => {},
);

test("test_destination_change_during_source_acquisition_is_preserved", async () => {
    // Fake for Python's mock.patch(materialize_source, side_effect=
    // edit_destination): a watcher process polls tmpdir for the fresh
    // skill-manager-* staging root created by apply_plan and edits the
    // destination mid-acquisition (the source carries ~800 bulk files so
    // the copy+hash window is wide relative to the watcher's 5ms poll).
    const home = makeHome("skill-manager-");
    const watcherPath = path.join(home, "watcher.mjs");
    writeFileSync(
        watcherPath,
        [
            'import * as fs from "node:fs";',
            'import * as os from "node:os";',
            "const destFile = process.argv[2];",
            "const tmp = os.tmpdir();",
            "const before = new Set(fs.readdirSync(tmp));",
            "const deadline = Date.now() + 60000;",
            "while (Date.now() < deadline) {",
            '  const fresh = fs.readdirSync(tmp).filter((n) => n.startsWith("skill-manager-") && !before.has(n));',
            "  if (fresh.length > 0) {",
            '    fs.writeFileSync(destFile, "concurrent edit\\n");',
            "    process.exit(0);",
            "  }",
            "  await new Promise((r) => setTimeout(r, 5));",
            "}",
            "process.exit(2);",
            "",
        ].join("\n"),
        "utf8",
    );
    const source = makeSkill(path.join(home, "source/sample"), "source\n");
    const bulk = Buffer.alloc(16 * 1024, "x");
    for (let d = 0; d < 20; d += 1) {
        const dir = path.join(source, `bulk-${d}`);
        mkdirSync(dir, { recursive: true });
        for (let f = 0; f < 40; f += 1) {
            writeFileSync(path.join(dir, `file-${f}.txt`), bulk);
        }
    }
    const destination = makeSkill(path.join(home, ".pi/agent/skills/sample"), "before acquisition\n");
    const destSkill = path.join(destination, "SKILL.md");
    const def = definition("sample", source);
    const plan = build_plan(discover_pairs([def], { home }), { home });
    const prompts: unknown[][] = [];
    let watcher: ChildProcess | null = null;
    try {
        watcher = spawn(process.execPath, [watcherPath, destSkill], { stdio: "ignore" });
        // Give the watcher time to snapshot the pre-existing tmpdir entries.
        await new Promise((resolve) => setTimeout(resolve, 300));
        const results = runApply(plan, home, loadState(home), { prompts });
        assert.equal(results[0]?.action, "conflict");
        assert.ok(results[0]?.message.includes("changed while source was staged"));
        assert.equal(readFileSync(destSkill, "utf8"), "concurrent edit\n");
        assert.deepEqual(prompts, []);
    } finally {
        if (watcher !== null && watcher.exitCode === null) {
            watcher.kill();
        }
        cleanup(home);
    }
});

test("test_full_plugin_pair_displays_installed_and_available_versions", () => {
    const home = makeHome("skill-manager-");
    try {
        for (const version of ["2.2.2", "2.2.3"]) {
            const plugin = path.join(home, `.claude/plugins/cache/ecc/ecc/${version}`);
            mkdirSync(path.join(plugin, ".claude-plugin"), { recursive: true });
            writeFileSync(
                path.join(plugin, ".claude-plugin/plugin.json"),
                `{"name":"ecc","version":"${version}"}`,
                "utf8",
            );
        }
        const def = parse_definition({
            schema_version: 1,
            id: "ecc-rust-reviewer-plugin",
            name: "ECC bundle",
            description: "Full plugin",
            source: {
                type: "marketplace",
                provider: "claude-code",
                marketplace: "ecc",
                plugin: "ecc",
                skill: "rust-reviewer",
                version: "2.2.3",
            },
            targets: ["claude"],
            install_mode: "full-plugin",
        });
        const pair = discover_pairs([def], { home })[0];
        assert.ok(pair !== undefined);
        const plan = build_plan([pair], { home });
        assert.equal(pair.selected, true);
        assert.equal(pair.status, "plugin 2.2.2, 2.2.3 (current)");
        assert.equal(plan[0]?.action, "current");
    } finally {
        cleanup(home);
    }
});

test("test_declined_filesystem_write_does_not_create_destination", () => {
    const home = makeHome("skill-manager-");
    try {
        const source = makeSkill(path.join(home, "source/sample"), "content\n");
        const def = definition("sample", source);
        const pair = discover_pairs([def], { home })[0];
        assert.ok(pair !== undefined);
        pair.selected = true;
        const destination = path.join(home, ".pi/agent/skills/sample");
        const results = runApply(build_plan([pair], { home }), home, loadState(home), { write: false });
        assert.equal(results[0]?.action, "declined");
        assert.equal(existsSync(destination), false);
    } finally {
        cleanup(home);
    }
});
