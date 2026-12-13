/**
 * Security and persistence tests for the skill-manager state store.
 *
 * Mechanical 1:1 port of `tests/test_skill_state.py` (node:test).
 * Python `assertRaisesRegex(StateError, ...)` -> `assert.throws(fn, /.../)`.
 * The one `mock.patch(os.replace)` failure injection becomes a filesystem
 * fake: `state.json` is replaced by a non-empty directory so the atomic
 * rename genuinely fails (see test_save_failure_does_not_remove_existing_state).
 */

import assert from "node:assert/strict";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    realpathSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { StateStore } from "../src/skill_manager/state.ts";

function makeHome(prefix: string): string {
    return realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
}

function cleanup(home: string): void {
    rmSync(home, { recursive: true, force: true });
}

test("test_state_is_private_atomic_and_round_trips", () => {
    const home = makeHome("skill-state-");
    try {
        const stateHome = path.join(home, "state");
        const installPath = path.join(home, ".pi/agent/skills/sample-skill");
        const store = new StateStore(home, stateHome).load();
        assert.equal(existsSync(store.path), false);
        store.record("pi", "sample-skill", installPath, "local-sha", "a".repeat(64));
        store.save();
        const loaded = new StateStore(home, stateHome).load();
        const record = loaded.get("pi", "sample-skill", installPath);
        assert.ok(record !== null);
        assert.equal(record.source_revision, "local-sha");
        assert.equal(record.content_sha256, "a".repeat(64));
        assert.equal(statSync(loaded.path).mode & 0o777, 0o600);
        assert.equal(statSync(loaded.directory).mode & 0o777, 0o700);
    } finally {
        cleanup(home);
    }
});

test("test_absolute_xdg_state_home_outside_home_is_supported", () => {
    const home = makeHome("skill-state-");
    try {
        const base = home;
        const homeDir = path.join(base, "home");
        mkdirSync(homeDir);
        const stateHome = path.join(base, "custom-state");
        const destination = path.join(homeDir, ".pi/agent/skills/sample");
        const store = new StateStore(homeDir, stateHome).load();
        store.record("pi", "sample", destination, "rev", "a".repeat(64));
        store.save();
        assert.equal(existsSync(path.join(stateHome, "agent-bus/skill-manager/state.json")), true);
    } finally {
        cleanup(home);
    }
});

test("test_rejects_relative_xdg_and_out_of_home_paths", () => {
    const home = makeHome("skill-state-");
    try {
        assert.throws(() => new StateStore(home, "relative-state"), /must be absolute/);
        const store = new StateStore(home, path.join(home, "state"));
        assert.throws(
            () => store.record("pi", "skill", "/tmp/elsewhere", "rev", "b".repeat(64)),
            /under the user's home/,
        );
    } finally {
        cleanup(home);
    }
});

test("test_rejects_symlink_state_file", () => {
    const home = makeHome("skill-state-");
    try {
        const stateHome = path.join(home, "state");
        const directory = path.join(stateHome, "agent-bus/skill-manager");
        mkdirSync(directory, { recursive: true });
        const target = path.join(home, "outside.json");
        writeFileSync(target, "{}", "utf8");
        symlinkSync(target, path.join(directory, "state.json"));
        assert.throws(() => new StateStore(home, stateHome).load(), /must not be a symlink/);
    } finally {
        cleanup(home);
    }
});

test("test_rejects_symlinked_state_parent_directory", () => {
    const base = makeHome("skill-state-");
    const savedXdg = process.env["XDG_STATE_HOME"];
    try {
        // The default state home must resolve under `home` for this test.
        delete process.env["XDG_STATE_HOME"];
        const home = path.join(base, "home");
        mkdirSync(home);
        const outside = path.join(base, "outside");
        mkdirSync(outside);
        symlinkSync(outside, path.join(home, ".local"), "dir");
        assert.throws(() => new StateStore(home).load(), /state directory must not be a symlink/);
    } finally {
        if (savedXdg !== undefined) process.env["XDG_STATE_HOME"] = savedXdg;
        cleanup(base);
    }
});

test("test_shared_destination_records_keep_the_latest_content_hash", () => {
    const home = makeHome("skill-state-");
    try {
        const destination = path.join(home, ".agents/skills/shared-skill");
        const stateHome = path.join(home, "state");
        const store = new StateStore(home, stateHome).load();
        store.record("pi", "shared-skill", destination, "pi-rev", "a".repeat(64));
        store.record("opencode", "shared-skill", destination, "opencode-rev", "b".repeat(64));
        store.save();
        const loaded = new StateStore(home, stateHome).load();
        const pi = loaded.get("pi", "shared-skill", destination);
        const opencode = loaded.get("opencode", "shared-skill", destination);
        assert.ok(pi !== null && opencode !== null);
        assert.equal(pi.content_sha256, "b".repeat(64));
        assert.equal(opencode.content_sha256, "b".repeat(64));
    } finally {
        cleanup(home);
    }
});

test("test_rejects_traversal_records_and_duplicate_keys", () => {
    const home = makeHome("skill-state-");
    try {
        const stateHome = path.join(home, "state");
        const directory = path.join(stateHome, "agent-bus/skill-manager");
        mkdirSync(directory, { recursive: true });
        const filePath = path.join(directory, "state.json");
        const bad = {
            schema_version: 1,
            installations: [
                {
                    target: "pi",
                    skill_id: "skill",
                    path: "../outside",
                    source_revision: "rev",
                    content_sha256: "c".repeat(64),
                },
            ],
        };
        writeFileSync(filePath, JSON.stringify(bad), "utf8");
        assert.throws(() => new StateStore(home, stateHome).load(), /cannot traverse parents/);
        writeFileSync(filePath, '{"schema_version":1,"schema_version":1,"installations":[]}', "utf8");
        assert.throws(() => new StateStore(home, stateHome).load(), /duplicate state key/);
    } finally {
        cleanup(home);
    }
});

test("test_save_failure_does_not_remove_existing_state", () => {
    // Fake for Python's mock.patch(os.replace, side_effect=OSError): the
    // existing state path becomes a non-empty directory, so save()'s atomic
    // rename genuinely fails; the directory must survive and no temp files
    // may be left behind.
    const home = makeHome("skill-state-");
    try {
        const store = new StateStore(home, path.join(home, "state")).load();
        store.record("pi", "skill", path.join(home, ".pi/agent/skills/skill"), "rev", "d".repeat(64));
        store.save();
        const before = readFileSync(store.path);
        assert.ok(before.length > 0);
        store.record("claude", "other", path.join(home, ".claude/skills/other"), "rev", "e".repeat(64));
        rmSync(store.path);
        mkdirSync(store.path);
        const marker = path.join(store.path, "keep.txt");
        writeFileSync(marker, "existing", "utf8");
        assert.throws(() => store.save());
        assert.equal(readFileSync(marker, "utf8"), "existing");
        const leftovers = readdirSync(store.directory).filter((name) => name.startsWith(".state-") && name.endsWith(".tmp"));
        assert.deepEqual(leftovers, []);
    } finally {
        cleanup(home);
    }
});
