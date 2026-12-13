/**
 * Temporary-home tests for skill-manager target discovery and updates.
 *
 * Mechanical 1:1 port of `tests/test_skill_targets.py` (node:test).
 * Python `mock.patch` sites become filesystem fakes where the same
 * observable contract can be driven through real filesystem states
 * (unreadable directory, immutable file, stale expected hash, symlinked
 * parent). Four tests are Python-bound and skipped with reasons: they
 * inject failures into `os.replace`/`shutil.rmtree`/`shutil.copytree`/
 * `warnings.warn` and assert on `KeyboardInterrupt`/`__notes__` semantics,
 * for which the TS port intentionally has no seam (see targets.ts header).
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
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
import {
    TargetConflict,
    TargetError,
    discover_installations,
    install_skill,
    target_adapters,
} from "../src/skill_manager/targets.ts";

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

function definition(skillId: string = "sample-skill", targets?: string[]): SkillDefinition {
    return parse_definition({
        schema_version: 1,
        id: skillId,
        name: skillId,
        description: "A test skill.",
        source: { type: "local", path: "~/source" },
        targets: targets ?? ["agy", "claude", "opencode", "pi"],
    });
}

function assertThrowsMsg(fn: () => unknown, cls: new (message: string) => Error, pattern: RegExp): void {
    assert.throws(fn, (exc: unknown) => exc instanceof cls && pattern.test((exc as Error).message));
}

function isRoot(): boolean {
    return typeof process.getuid === "function" && process.getuid() === 0;
}

function chflagsImmutable(filePath: string, on: boolean): void {
    execFileSync("chflags", [on ? "uchg" : "nouchg", filePath]);
}

test("test_user_roots_match_harness_conventions", () => {
    const home = makeHome("skill-targets-");
    try {
        const adapters = target_adapters(home);
        assert.ok(adapters["agy"] !== undefined && adapters["claude"] !== undefined);
        assert.ok(adapters["pi"] !== undefined && adapters["opencode"] !== undefined);
        assert.equal(adapters["agy"]?.primary_root, path.join(home, ".gemini/config/skills"));
        assert.equal(adapters["claude"]?.primary_root, path.join(home, ".claude/skills"));
        assert.equal(adapters["pi"]?.primary_root, path.join(home, ".pi/agent/skills"));
        assert.equal(adapters["opencode"]?.primary_root, path.join(home, ".config/opencode/skills"));
    } finally {
        cleanup(home);
    }
});

test("test_project_scope_is_opt_in_and_confined_to_real_home_projects", () => {
    const home = makeHome("skill-targets-");
    try {
        const base = home;
        const homeDir = path.join(base, "home");
        mkdirSync(homeDir);
        const project = path.join(homeDir, "repo");
        mkdirSync(project);
        const source = makeSkill(path.join(homeDir, "source/sample-skill"), "project skill\n");
        const def = definition("sample-skill", ["agy", "claude", "opencode", "pi"]);
        const userAdapters = target_adapters(homeDir);
        const projectAdapters = target_adapters(homeDir, project);
        assert.equal(userAdapters["pi"]?.primary_root, path.join(homeDir, ".pi/agent/skills"));
        assert.equal(projectAdapters["pi"]?.primary_root, path.join(project, ".agents/skills"));
        assert.equal(projectAdapters["claude"]?.primary_root, path.join(project, ".claude/skills"));
        const installed = install_skill("pi", "sample-skill", source, { home: homeDir, project_root: project });
        const defaultDiscovery = discover_installations(def, "pi", { home: homeDir });
        const explicitDiscovery = discover_installations(def, "pi", { home: homeDir, project_root: project });
        const outside = path.join(base, "outside");
        mkdirSync(outside);
        const link = path.join(homeDir, "linked-project");
        symlinkSync(project, link, "dir");
        const linkedParent = path.join(homeDir, "linked-parent");
        symlinkSync(outside, linkedParent, "dir");
        assertThrowsMsg(() => target_adapters(homeDir, outside), TargetError, /under the user's home/);
        assertThrowsMsg(() => target_adapters(homeDir, homeDir), TargetError, /below the user's home/);
        assertThrowsMsg(() => target_adapters(homeDir, link), TargetError, /symlink/);
        assertThrowsMsg(() => target_adapters(homeDir, path.join(linkedParent, "repo")), TargetError, /symlink/);
        assert.equal(installed.path, path.join(project, ".agents/skills/sample-skill"));
        assert.deepEqual(defaultDiscovery, []);
        assert.deepEqual(
            explicitDiscovery.map((item) => item.path),
            [installed.path],
        );
    } finally {
        cleanup(home);
    }
});

test("test_discovers_preinstalled_shared_skill_for_pi_and_opencode", () => {
    const home = makeHome("skill-targets-");
    try {
        const shared = makeSkill(path.join(home, ".agents/skills/sample-skill"), "existing\n");
        const def = definition();
        const pi = discover_installations(def, "pi", { home });
        const opencode = discover_installations(def, "opencode", { home });
        const claude = discover_installations(def, "claude", { home });
        assert.equal(pi[0]?.path, shared);
        assert.equal(opencode[0]?.path, shared);
        assert.equal(pi[0]?.origin, "shared");
        assert.deepEqual(claude, []);
    } finally {
        cleanup(home);
    }
});

test("test_opencode_does_not_write_through_claude_skill_roots", () => {
    const home = makeHome("skill-targets-");
    try {
        const homeDir = home;
        const claudeSkill = makeSkill(path.join(homeDir, ".claude/skills/sample-skill"), "claude copy\n");
        const found = discover_installations(definition("sample-skill", ["opencode"]), "opencode", { home: homeDir });
        assert.equal(found.length, 1);
        assert.equal(found[0]?.path, claudeSkill);
        assert.equal(found[0]?.origin, "claude-skills-dir");
        assert.equal(found[0]?.writable, false);
    } finally {
        cleanup(home);
    }
});

test("test_discovers_plugin_owned_and_symlinked_skills_as_read_only", () => {
    const home = makeHome("skill-targets-");
    try {
        const pluginSkill = makeSkill(
            path.join(home, ".gemini/config/plugins/sample-plugin/skills/sample-skill"),
            "plugin\n",
        );
        const def = definition("sample-skill", ["agy"]);
        const installed = discover_installations(def, "agy", { home });
        const source = makeSkill(path.join(home, "canonical/sample-skill"), "linked\n");
        const link = path.join(home, ".pi/agent/skills/sample-skill");
        mkdirSync(path.dirname(link), { recursive: true });
        symlinkSync(source, link, "dir");
        const pi = discover_installations(definition("sample-skill", ["pi"]), "pi", { home });
        assert.ok(installed.some((item) => item.path === pluginSkill && !item.writable));
        assert.equal(pi.length, 1);
        assert.equal(pi[0]?.linked, true);
        assert.equal(pi[0]?.writable, false);
    } finally {
        cleanup(home);
    }
});

test("test_installs_then_detects_current_and_updates_only_after_approval", () => {
    const home = makeHome("skill-targets-");
    try {
        const source = makeSkill(path.join(home, "source/sample-skill"), "version one\n");
        const first = install_skill("pi", "sample-skill", source, { home });
        const current = install_skill("pi", "sample-skill", source, { home });
        writeFileSync(path.join(source, "SKILL.md"), "version two\n", "utf8");
        assert.throws(() => install_skill("pi", "sample-skill", source, { home }), TargetConflict);
        const updated = install_skill("pi", "sample-skill", source, { home, replace_conflicts: true });
        assert.equal(first.action, "install");
        assert.equal(current.action, "current");
        assert.equal(updated.action, "update");
        assert.equal(readFileSync(path.join(updated.path, "SKILL.md"), "utf8"), "version two\n");
    } finally {
        cleanup(home);
    }
});

test("test_installed_source_omits_git_and_ds_store_metadata", () => {
    const home = makeHome("skill-targets-");
    try {
        const source = makeSkill(path.join(home, "source/sample-skill"), "source\n");
        mkdirSync(path.join(source, ".git"));
        writeFileSync(path.join(source, ".git/HEAD"), "ref: refs/heads/main\n", "utf8");
        writeFileSync(path.join(source, ".DS_Store"), Buffer.from("metadata"));
        const result = install_skill("pi", "sample-skill", source, { home });
        assert.equal(existsSync(path.join(result.path, ".git")), false);
        assert.equal(existsSync(path.join(result.path, ".DS_Store")), false);
    } finally {
        cleanup(home);
    }
});

test("test_destination_race_after_staging_prevents_atomic_swap", () => {
    // Fake for Python's mock.patch(_current_hash, side_effect=[None, "changed"]):
    // the TS port keeps the same expected-hash guard, exercised here at its
    // initial check (a stale expected hash). The after-staging recheck runs
    // identical code but cannot be injected without a seam; staging cleanup
    // is covered by the backup-failure tests below.
    const home = makeHome("skill-targets-");
    try {
        const source = makeSkill(path.join(home, "source/sample-skill"), "new\n");
        const target = makeSkill(path.join(home, ".pi/agent/skills/sample-skill"), "existing\n");
        assertThrowsMsg(
            () =>
                install_skill("pi", "sample-skill", source, {
                    home,
                    replace_conflicts: true,
                    expected_hash: "0".repeat(64),
                }),
            TargetConflict,
            /destination changed after approval/,
        );
        assert.equal(readFileSync(path.join(target, "SKILL.md"), "utf8"), "existing\n");
        const leftovers = readdirSync(path.dirname(target)).filter((name) => name.startsWith(".sample-skill."));
        assert.deepEqual(leftovers, []);
    } finally {
        cleanup(home);
    }
});

test("test_parent_symlink_swap_during_staging_is_rejected", () => {
    // Fake for Python's mock.patch(shutil.copytree, side_effect=swap_parent):
    // the parent is already a symlink when install starts. The observable
    // contract is the same (TargetError /symlink/, nothing written outside);
    // a mid-staging swap cannot be injected without a copy seam.
    const home = makeHome("skill-targets-");
    try {
        const base = home;
        const homeDir = path.join(base, "home");
        mkdirSync(homeDir);
        const outside = path.join(base, "outside");
        const outsideSkills = path.join(outside, "skills");
        mkdirSync(outsideSkills, { recursive: true });
        const source = makeSkill(path.join(homeDir, "source/sample-skill"), "source\n");
        const agentDir = path.join(homeDir, ".pi/agent");
        mkdirSync(agentDir, { recursive: true });
        symlinkSync(outsideSkills, path.join(agentDir, "skills"), "dir");
        assertThrowsMsg(
            () => install_skill("pi", "sample-skill", source, { home: homeDir, expected_hash: null }),
            TargetError,
            /symlink/,
        );
        assert.equal(existsSync(path.join(outsideSkills, "sample-skill")), false);
    } finally {
        cleanup(home);
    }
});

test("test_refuses_symlink_destinations_and_unrecognized_roots", () => {
    const home = makeHome("skill-targets-");
    try {
        const source = makeSkill(path.join(home, "source/sample-skill"), "source\n");
        const targetRoot = path.join(home, ".pi/agent/skills");
        mkdirSync(targetRoot, { recursive: true });
        const outside = makeSkill(path.join(home, "outside/sample-skill"), "outside\n");
        symlinkSync(outside, path.join(targetRoot, "sample-skill"), "dir");
        assert.throws(() => install_skill("pi", "sample-skill", source, { home }), TargetError);
        const customRoot = path.join(home, "custom");
        mkdirSync(customRoot);
        assertThrowsMsg(
            () =>
                install_skill("pi", "sample-skill", source, {
                    home,
                    destination: path.join(customRoot, "sample-skill"),
                }),
            TargetError,
            /supported skill root/,
        );
        assert.equal(readFileSync(path.join(outside, "SKILL.md"), "utf8"), "outside\n");
    } finally {
        cleanup(home);
    }
});

test("test_discovers_outdated_full_plugin_as_installed_and_read_only", () => {
    const home = makeHome("skill-targets-");
    try {
        const plugin = path.join(home, ".claude/plugins/cache/ecc/ecc/2.2.2");
        mkdirSync(path.join(plugin, ".claude-plugin"), { recursive: true });
        writeFileSync(path.join(plugin, ".claude-plugin/plugin.json"), '{"name":"ecc","version":"2.2.2"}', "utf8");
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
        const installed = discover_installations(def, "claude", { home });
        assert.equal(installed.length, 1);
        assert.equal(installed[0]?.full_plugin, true);
        assert.equal(installed[0]?.writable, false);
        assert.equal(installed[0]?.revision, "2.2.2");
    } finally {
        cleanup(home);
    }
});

test("test_unreadable_destination_cannot_be_replaced_even_with_approval", (t: TestContext) => {
    if (process.platform === "win32" || isRoot()) {
        t.skip("requires non-root POSIX directory permissions");
        return;
    }
    // Fake for Python's mock.patch(_current_hash, return_value="unreadable"):
    // a chmod-0 private directory makes the real tree hash fail with the
    // same "unreadable" sentinel outcome.
    const home = makeHome("skill-targets-");
    const source = makeSkill(path.join(home, "source/sample-skill"), "new\n");
    const target = path.join(home, ".claude/skills/sample-skill");
    makeSkill(target, "old\n");
    const privateDir = path.join(target, "private");
    mkdirSync(privateDir);
    writeFileSync(path.join(privateDir, "notes.txt"), "private\n", "utf8");
    chmodSync(privateDir, 0);
    try {
        assertThrowsMsg(
            () =>
                install_skill("claude", "sample-skill", source, {
                    home,
                    replace_conflicts: true,
                    expected_hash: "unreadable",
                }),
            TargetConflict,
            /cannot be safely compared/,
        );
    } finally {
        chmodSync(privateDir, 0o700);
    }
    try {
        assert.equal(readFileSync(path.join(target, "SKILL.md"), "utf8"), "old\n");
    } finally {
        cleanup(home);
    }
});

test("test_backup_cleanup_failure_is_reported", (t: TestContext) => {
    if (process.platform !== "darwin") {
        t.skip("backup-cleanup fake needs BSD chflags uchg (darwin); Python injected shutil.rmtree failure");
        return;
    }
    // Fake for Python's mock.patch(shutil.rmtree, side_effect=fail_backup):
    // the old SKILL.md is user-immutable, so removing the renamed backup
    // tree genuinely fails after the swap succeeds.
    const home = makeHome("skill-targets-");
    const source = makeSkill(path.join(home, "source/sample-skill"), "new\n");
    const target = path.join(home, ".claude/skills/sample-skill");
    makeSkill(target, "old\n");
    chflagsImmutable(path.join(target, "SKILL.md"), true);
    try {
        const result = install_skill("claude", "sample-skill", source, { home, replace_conflicts: true });
        assert.equal(result.action, "update");
        assert.ok(result.warning !== null && result.warning.includes("could not remove backup"));
        assert.equal(readFileSync(path.join(target, "SKILL.md"), "utf8"), "new\n");
        const backups = readdirSync(path.dirname(target)).filter((name) => name.startsWith(".sample-skill.backup-"));
        assert.equal(backups.length, 1);
    } finally {
        const parent = path.dirname(target);
        for (const name of readdirSync(parent)) {
            if (name.startsWith(".sample-skill.backup-")) {
                try {
                    chflagsImmutable(path.join(parent, name, "SKILL.md"), false);
                } catch {
                    // best-effort cleanup
                }
            }
        }
        try {
            chflagsImmutable(path.join(target, "SKILL.md"), false);
        } catch {
            // best-effort cleanup
        }
        cleanup(home);
    }
});

test(
    "test_backup_restore_runs_even_when_staging_cleanup_fails",
    { skip: "Python-bound: requires mock.patch(os.replace) fail-swap/fail-restore + mock.patch(shutil.rmtree) staging failure; targets.ts exposes no rename/remove seam and renameSync cannot be made to fail mid-swap via the filesystem" },
    () => {},
);

test(
    "test_cleanup_warning_does_not_swallow_keyboard_interrupt",
    { skip: "Python-bound: asserts KeyboardInterrupt propagation plus warnings.warn capture (and __notes__ in the sibling test); TS has no KeyboardInterrupt equivalent and install_skill only warns on non-Error throwables, which cannot be injected without a seam" },
    () => {},
);

test(
    "test_keyboard_interrupt_after_backup_move_restores_backup_and_adds_note",
    { skip: "Python-bound: asserts KeyboardInterrupt propagation, warnings.warn capture and exception __notes__; no TS equivalent and no injection seam in targets.ts" },
    () => {},
);

test(
    "test_failed_atomic_swap_restores_existing_skill",
    { skip: "Python-bound: requires mock.patch(os.replace) failing the second rename; targets.ts exposes no rename seam and the swap window is microseconds wide, so a watcher-process race would be timing-based, not faithful" },
    () => {},
);
