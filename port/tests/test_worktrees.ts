/** Tests for Git Worktree Workspace isolation, --git-common-dir project detection, Lease binding, and guards.
 * Mechanical 1:1 port of tests/test_worktrees.py to node:test.
 * Adaptations: real git via execFileSync (same temp repos as Python); assertRaises ->
 * assert.throws checking WorktreeError.code / LeaseConflictError class; Path.exists ->
 * fs.existsSync; subprocess CLI (bin/agent-bus) -> spawnSync(node, ../src/cli.ts)
 * with AGENT_BUS_DIR env (same argv). */

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { DatabaseSync } from "node:sqlite";

import { open_db } from "../src/db.ts";
import { LeaseConflictError, acquire_leases, list_leases } from "../src/leases.ts";
import { deregister_session, register_session } from "../src/messaging.ts";
import { detect_project } from "../src/paths.ts";
import {
  WorktreeError,
  create_worktree,
  detect_worktree_conflicts,
  inspect_worktree,
  list_worktrees,
  remove_worktree,
} from "../src/worktrees.ts";

const CLI_PATH = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
type Dict = Record<string, unknown>;

function _git(repoDir: string, ...args: string[]): void {
  execFileSync("git", ["-C", repoDir, ...args], { encoding: "utf8", timeout: 60000 });
}

function _initGitRepo(repoDir: string): void {
  fs.mkdirSync(repoDir, { recursive: true });
  _git(repoDir, "init");
  _git(repoDir, "config", "user.email", "test@local");
  _git(repoDir, "config", "user.name", "Test User");
  _git(repoDir, "config", "commit.gpgsign", "false");
  fs.writeFileSync(path.join(repoDir, "README.md"), "hello\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "common.py"), "x = 1\n", "utf8");
  _git(repoDir, "add", ".");
  _git(repoDir, "commit", "-m", "init");
}

class WorktreeIsolationTests {
  tmp = "";
  root = "";
  repo = "";
  conn!: DatabaseSync;

  setUp(): void {
    this.tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ab-worktrees-"));
    this.root = path.join(this.tmp, "bus");
    this.repo = path.join(this.tmp, "my-app");
    _initGitRepo(this.repo);
    this.conn = open_db(this.root);
    register_session(this.conn, {
      session_id: "pi:w1", project: "my-app", cwd: this.repo,
      alias: "w1", pid: process.pid, root: this.root,
    });
    register_session(this.conn, {
      session_id: "claude:w2", project: "my-app", cwd: this.repo,
      alias: "w2", pid: process.pid, root: this.root,
    });
  }
  tearDown(): void {
    try { this.conn.close(); } catch { /* ok */ }
    fs.rmSync(this.tmp, { recursive: true, force: true });
  }
  _throwsWorktree(fn: () => unknown, code: string): WorktreeError {
    let caught: unknown = null;
    try { fn(); } catch (e) { caught = e; }
    assert.ok(caught instanceof WorktreeError, String(caught));
    assert.equal((caught as WorktreeError).code, code);
    return caught as WorktreeError;
  }
}

describe("WorktreeIsolationTests", () => {
  let c: WorktreeIsolationTests;
  beforeEach(() => { c = new WorktreeIsolationTests(); c.setUp(); });
  afterEach(() => c.tearDown());

  test("test_common_dir_project_detection_across_worktrees", () => {
    const wt = create_worktree(c.conn, {
      session_id: "pi:w1", name: "ui-slice", mode: "share", cwd: c.repo, root: c.root,
    });
    assert.equal(detect_project(c.repo), "my-app");
    assert.equal(detect_project(String(wt["path"])), "my-app");
    assert.equal(detect_project(c.tmp), "_global");
  });

  test("test_share_branch_and_lease_binding_atomicity", () => {
    acquire_leases(c.conn, {
      session_id: "claude:w2", project: "my-app", resources: ["pg:5463"],
    });
    // Conflicting lease prevents stray worktree directory creation.
    assert.throws(() => create_worktree(c.conn, {
      session_id: "pi:w1", name: "db-wt", mode: "share", cwd: c.repo,
      globs: ["src/db/**"], resources: ["pg:5463"], root: c.root,
    }), LeaseConflictError);
    assert.equal(fs.existsSync(path.join(c.root, "worktrees", "my-app", "db-wt")), false);

    // Successful creation binds glob lease and releases it on clean removal.
    const wt = create_worktree(c.conn, {
      session_id: "pi:w1", name: "api-wt", mode: "branch", cwd: c.repo,
      globs: ["src/api/**"], root: c.root,
    });
    assert.equal(wt["branch_name"], "agent-bus/my-app/api-wt");
    assert.equal((wt["bound_leases"] as unknown[]).length, 1);

    c._throwsWorktree(() => create_worktree(c.conn, {
      session_id: "claude:w2", name: "api-wt", mode: "share", cwd: c.repo, root: c.root,
    }), "WORKTREE_CONFLICT");

    const removed = remove_worktree(c.conn, {
      name: "api-wt", project: "my-app", actor_session: "pi:w1",
    });
    assert.equal(removed["removed"], true);
    assert.equal(fs.existsSync(String(wt["path"])), false);
    // Bound lease on src/api/** was released on removal; pg:5463 remains held by w2.
    const remaining = list_leases(c.conn, { project: "my-app" }).map((l: Dict) => l["pattern"]);
    assert.deepEqual(remaining, ["pg:5463"]);
  });

  test("test_dirty_unmerged_guards_and_conflict_detection", () => {
    const wt1 = create_worktree(c.conn, {
      session_id: "pi:w1", name: "wt-1", mode: "share", cwd: c.repo, root: c.root,
    });
    const wt2 = create_worktree(c.conn, {
      session_id: "claude:w2", name: "wt-2", mode: "branch", cwd: c.repo, root: c.root,
    });
    const p1 = String(wt1["path"]);
    const p2 = String(wt2["path"]);

    // Untracked/modified overlap in common.py
    fs.writeFileSync(path.join(p1, "common.py"), "x = 2\n", "utf8");
    fs.writeFileSync(path.join(p2, "common.py"), "x = 3\n", "utf8");
    const overlaps = detect_worktree_conflicts(c.conn, { project: "my-app" });
    assert.deepEqual(overlaps, [{ file: "common.py", worktrees: ["wt-1", "wt-2"] }]);

    // Dirty tracked file blocks removal -> exit code 7 via CLI
    c._throwsWorktree(() => remove_worktree(c.conn, {
      name: "wt-1", project: "my-app", actor_session: "pi:w1",
    }), "DIRTY_WORKTREE");
    assert.equal(fs.existsSync(p1), true);

    const proc = spawnSync(process.execPath, [
      CLI_PATH, "--json", "worktree", "remove", "wt-1", "--project", "my-app",
    ], { env: { ...process.env, AGENT_BUS_DIR: c.root }, encoding: "utf8", timeout: 60000 });
    assert.equal(proc.status, 7, `stdout=${proc.stdout} stderr=${proc.stderr}`);
    assert.equal(JSON.parse(proc.stderr)["error"], "DIRTY_WORKTREE");

    // Unmerged commit on branch worktree wt-2 blocks removal without --force
    _git(p2, "add", "common.py");
    _git(p2, "commit", "-m", "unmerged");
    const info2 = inspect_worktree(c.conn, { name: "wt-2", project: "my-app" });
    assert.equal(info2["clean"], false);
    assert.equal(info2["unmerged_commits"], 1);
    c._throwsWorktree(() => remove_worktree(c.conn, {
      name: "wt-2", project: "my-app", actor_session: "claude:w2",
    }), "DIRTY_WORKTREE");

    // Default deregister preserves active dirty worktrees
    deregister_session(c.conn, { session_id: "pi:w1", prune_worktrees: true });
    assert.equal(fs.existsSync(p1), true);
    assert.equal(list_worktrees(c.conn, { project: "my-app" }).length, 2);

    // Force removal succeeds
    const resForce = remove_worktree(c.conn, {
      name: "wt-1", project: "my-app", actor_session: "pi:w1", force: true,
    });
    assert.equal(resForce["forced"], true);
    assert.equal(fs.existsSync(p1), false);
  });
});
