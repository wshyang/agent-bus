/** Tests for the wave playbook: merged-into removal, lifecycle, fanout checks, integrate, review, land, failover.
 * Mechanical 1:1 port of tests/test_waves.py to node:test.
 * Adaptations: subprocess Python CLI -> spawnSync(node, port/src/cli.ts) with
 * AGENT_BUS_DIR (per port brief); _kill_master's Popen/wait -> spawn + await exit;
 * assertRaisesRegex(ValueError) -> assert.throws(fn, /CODE/) (TS throws plain Error
 * with the code in the message for those paths). */

import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { DatabaseSync } from "node:sqlite";

import * as waves from "../src/waves.ts";
import { open_db } from "../src/db.ts";
import { FirewallError } from "../src/firewall.ts";
import { pid_start_time } from "../src/identity.ts";
import { StaleEpochError, claim_leader } from "../src/leader.ts";
import { LeaseConflictError, acquire_leases } from "../src/leases.ts";
import { _independent_of_vendor, get_swarm_status, update_task, verify_task } from "../src/ledger.ts";
import { claim_queue_task, fanout_tasks, register_session } from "../src/messaging.ts";
import { WorktreeError, create_worktree, inspect_worktree, remove_worktree } from "../src/worktrees.ts";

const CLI_PATH = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const PROJ = "wave-app";
type Row = Record<string, unknown>;

function _git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

function _initRepo(repo: string): void {
  fs.mkdirSync(repo, { recursive: true });
  _git(repo, "init", "-b", "main");
  _git(repo, "config", "user.email", "test@local");
  _git(repo, "config", "user.name", "Test User");
  _git(repo, "config", "commit.gpgsign", "false");
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n", "utf8");
  fs.writeFileSync(path.join(repo, "common.py"), "x = 1\n", "utf8");
  _git(repo, "add", ".");
  _git(repo, "commit", "-m", "init");
}

function _commitFile(wtPath: string, name: string, content: string): void {
  fs.writeFileSync(path.join(wtPath, name), content, "utf8");
  _git(wtPath, "add", "-A");
  _git(wtPath, "commit", "-m", `edit ${name}`);
}

function fwCode(code: string): (e: unknown) => boolean {
  return (e: unknown) => e instanceof FirewallError && (e as FirewallError).code === code;
}

class WaveBase {
  tmp = "";
  root = "";
  repo = "";
  conn!: DatabaseSync;
  now = 0;
  epoch = 0;

  setUp(): void {
    this.tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ab-waves-"));
    this.root = path.join(this.tmp, "bus");
    this.repo = path.join(this.tmp, PROJ);
    _initRepo(this.repo);
    this.conn = open_db(this.root);
    this.now = Math.floor(Date.now() / 1000);
    const roster: Array<[string, string, string | null]> = [
      ["pi:master", "orchestrator", "claude-opus-4-6"],
      ["claude:impl1", "worker", "claude-sonnet-4-6"],
      ["agy:impl2", "worker", "gemini-3-pro"],
      ["agy:nomodel", "worker", null],
      ["pi:rev_gpt", "reviewer", "gpt-5.4"],
      ["agy:rev_gemini", "reviewer", "gemini-3-pro"],
      ["claude:other", "peer", "claude-sonnet-4-6"],
    ];
    for (const [sid, role, model] of roster) this._register(sid, role, model);
    this.epoch = Number(claim_leader(this.conn, {
      session_id: "pi:master", project: PROJ, ttl: 3600, now: this.now, root: this.root,
    })["epoch"]);
  }

  tearDown(): void {
    try { this.conn.close(); } catch { /* already closed */ }
    fs.rmSync(this.tmp, { recursive: true, force: true });
  }

  _register(sid: string, role: string, model: string | null): void {
    register_session(this.conn, {
      session_id: sid, project: PROJ, cwd: this.repo, role, model,
      pid: process.pid, now: this.now, root: this.root,
    });
  }

  open(base = "main", kw: Record<string, unknown> = {}): Row {
    return waves.open_wave(this.conn, {
      session_id: "pi:master", base, project: PROJ, cwd: this.repo,
      leader_epoch: this.epoch, root: this.root, ...(kw as object),
    } as Parameters<typeof waves.open_wave>[1]);
  }

  fan(waveId: string, slices: string[], base: string | null = null): Row {
    return fanout_tasks(this.conn, {
      from_session: "pi:master", to_target: "queue:any/worker", subject: "Build",
      slices, wave_id: waveId, worktree_per_slice: true, base,
      leader_epoch: this.epoch, root: this.root,
    } as Parameters<typeof fanout_tasks>[1]);
  }

  finish(taskId: string, owner: string | null = "claude:impl1"): void {
    update_task(this.conn, { task_id: taskId, state: "done", owner_ref: owner, actor_session: "pi:master" });
  }

  wtPath(name: string): string {
    return String(inspect_worktree(this.conn, { name, project: PROJ })["path"]);
  }

  taskRow(taskId: string): Row {
    return this.conn.prepare("SELECT * FROM swarm_tasks WHERE id = ?").get(taskId) as Row;
  }

  count(sql: string, ...params: Array<string | number>): number {
    return Number((this.conn.prepare(sql).get(...params) as Row)["COUNT(*)"] ?? Object.values(this.conn.prepare(sql).get(...params) as Row)[0]);
  }

  integrate(waveId: string, kw: Record<string, unknown> = {}): Row {
    return waves.integrate_wave(this.conn, {
      wave_id: waveId, session_id: "pi:master", leader_epoch: this.epoch,
      root: this.root, ...(kw as object),
    } as Parameters<typeof waves.integrate_wave>[1]);
  }

  land(waveId: string, kw: Record<string, unknown> = {}): Row {
    return waves.land_wave(this.conn, {
      wave_id: waveId, session_id: "pi:master", leader_epoch: this.epoch, ...(kw as object),
    } as Parameters<typeof waves.land_wave>[1]);
  }

  builtWave(slices: string[] | null = null): [Row, Row] {
    const wave = this.open();
    const res = this.fan(String(wave["id"]), slices ?? ["src/a/**", "src/b/**"]);
    const names = res["worktrees"] as string[];
    const tids = res["swarm_task_ids"] as string[];
    names.forEach((name, i) => {
      _commitFile(this.wtPath(name), `slice${i}.txt`, `slice ${i}\n`);
      this.finish(tids[i] as string);
    });
    return [wave, res];
  }

  claim(sid: string, ttl: number, now: number): Row {
    return claim_leader(this.conn, { session_id: sid, project: PROJ, ttl, now, root: this.root });
  }
}

function suite(name: string, define: (get: () => WaveBase) => void): void {
  describe(name, () => {
    const box = { c: new WaveBase() };
    beforeEach(() => { box.c = new WaveBase(); box.c.setUp(); });
    afterEach(() => { box.c.tearDown(); });
    define(() => box.c);
  });
}

suite("MergedIntoTests", (get) => {
  function branchWt(c: WaveBase, name: string): Row {
    return create_worktree(c.conn, {
      session_id: "pi:master", name, mode: "branch", base_ref: "main",
      project: PROJ, cwd: c.repo, now: c.now, root: c.root,
    });
  }

  test("test_merged_slice_removed", () => {
    const c = get();
    const wt = branchWt(c, "m1");
    _git(c.repo, "branch", "target", "main");
    _commitFile(String(wt["path"]), "m1.txt", "m1\n");
    _git(c.repo, "branch", "-f", "target", "main");
    const tgt = path.join(c.tmp, "target-wt");
    _git(c.repo, "worktree", "add", tgt, "target");
    _git(tgt, "merge", "--no-ff", "-m", "merge m1", String(wt["branch_name"]));
    assert.throws(
      () => remove_worktree(c.conn, { name: "m1", project: PROJ, actor_session: "pi:master" }),
      (e: unknown) => e instanceof WorktreeError && (e as WorktreeError).code === "DIRTY_WORKTREE",
    );
    const res = remove_worktree(c.conn, {
      name: "m1", project: PROJ, actor_session: "pi:master", merged_into: "target",
    });
    assert.equal(res["removed"], true);
  });

  test("test_unmerged_slice_refused", () => {
    const c = get();
    const wt = branchWt(c, "m2");
    _commitFile(String(wt["path"]), "m2.txt", "m2\n");
    assert.throws(
      () => remove_worktree(c.conn, { name: "m2", project: PROJ, actor_session: "pi:master", merged_into: "main" }),
      (e: unknown) => e instanceof WorktreeError && (e as WorktreeError).code === "DIRTY_WORKTREE" && String(e).includes("1 unmerged"),
    );
  });

  test("test_dirty_tree_refused_even_when_merged", () => {
    const c = get();
    const wt = branchWt(c, "m3");
    fs.writeFileSync(path.join(String(wt["path"]), "scratch.txt"), "wip\n", "utf8");
    assert.throws(
      () => remove_worktree(c.conn, { name: "m3", project: PROJ, actor_session: "pi:master", merged_into: "main" }),
      (e: unknown) => String(e).includes("dirty"),
    );
  });

  test("test_unknown_ref_fails_closed", () => {
    const c = get();
    const wt = branchWt(c, "m4");
    _commitFile(String(wt["path"]), "m4.txt", "m4\n");
    assert.throws(
      () => remove_worktree(c.conn, { name: "m4", project: PROJ, actor_session: "pi:master", merged_into: "mian" }),
      (e: unknown) => e instanceof WorktreeError && (e as WorktreeError).code === "UNKNOWN_REF",
    );
    assert.ok(fs.statSync(String(wt["path"])).isDirectory());
    assert.ok(_git(c.repo, "branch", "--list", String(wt["branch_name"])).includes(String(wt["branch_name"])));
  });
});

suite("WaveLifecycleTests", (get) => {
  test("test_open_creates_branch_worktree_and_run", () => {
    const c = get();
    const wave = c.open();
    assert.equal(wave["state"], "open");
    assert.equal(wave["base_ref"], "main");
    assert.equal(wave["integration_branch"], `wave-${String(wave["id"])}-int`);
    assert.equal(wave["leader_epoch"], c.epoch);
    assert.ok(fs.statSync(String(wave["integration_path"])).isDirectory());
    assert.equal(_git(String(wave["integration_path"]), "branch", "--show-current"), String(wave["integration_branch"]));
    assert.notEqual(get_swarm_status(c.conn, { project: PROJ }), null);
    assert.notEqual(get_swarm_status(c.conn, { project: PROJ }), undefined);
  });

  test("test_open_reuses_active_run_and_honours_branch", () => {
    const c = get();
    const w1 = c.open();
    const w2 = c.open("main", { branch: "custom-int" });
    assert.equal(w1["run_id"], w2["run_id"]);
    assert.equal(w2["integration_branch"], "custom-int");
    assert.equal(c.count("SELECT COUNT(*) FROM swarm_runs"), 1);
  });

  test("test_head_resolves_to_local_branch", () => {
    const c = get();
    assert.equal(c.open("HEAD")["base_ref"], "main");
  });

  test("test_detached_head_fails_closed", () => {
    const c = get();
    _git(c.repo, "checkout", "--detach");
    assert.throws(() => c.open("HEAD"), fwCode("DETACHED_BASE_REF"));
    assert.equal(c.count("SELECT COUNT(*) FROM swarm_waves"), 0);
  });

  test("test_non_branch_base_refused", () => {
    const c = get();
    assert.throws(() => c.open("nope"), fwCode("INVALID_BASE_REF"));
  });

  test("test_stale_leader_fenced_on_every_wave_command", () => {
    const c = get();
    const wave = c.open();
    const wid = String(wave["id"]);
    c.claim("agy:rev_gemini", 60, c.now + 4000);
    const calls: Array<() => unknown> = [
      () => c.open(),
      () => waves.wave_status(c.conn, { wave_id: wid, leader_epoch: c.epoch }),
      () => c.integrate(wid),
      () => c.land(wid),
      () => waves.abandon_wave(c.conn, { wave_id: wid, session_id: "pi:master", leader_epoch: c.epoch }),
    ];
    for (const call of calls) {
      assert.throws(call, StaleEpochError);
    }
    assert.equal(waves.get_wave(c.conn, wid)["state"], "open");
  });

  test("test_abandon_releases_leases_and_keeps_worktrees", () => {
    const c = get();
    const wave = c.open();
    const wid = String(wave["id"]);
    const res = c.fan(wid, ["src/a/**"]);
    assert.equal((c.conn.prepare("SELECT id FROM leases").all() as Row[]).length, 1);
    const out = waves.abandon_wave(c.conn, { wave_id: wid, session_id: "pi:master", leader_epoch: c.epoch });
    assert.equal(out["state"], "abandoned");
    assert.equal(c.count("SELECT COUNT(*) FROM leases"), 0);
    assert.ok(fs.statSync(c.wtPath((res["worktrees"] as string[])[0] as string)).isDirectory());
    assert.throws(() => c.integrate(wid), fwCode("WAVE_NOT_OPEN"));
  });

  test("test_status_lists_slices_and_merged_at", () => {
    const c = get();
    const [wave, res] = c.builtWave();
    const wid = String(wave["id"]);
    const before = waves.wave_status(c.conn, { wave_id: wid });
    assert.deepEqual((before["slices"] as Row[]).map((s) => s["state"]), ["done", "done"]);
    assert.deepEqual((before["slices"] as Row[]).map((s) => s["merged_at"] ?? null), [null, null]);
    assert.equal(before["review"] ?? null, null);
    c.integrate(wid);
    const after = waves.wave_status(c.conn, { wave_id: wid });
    assert.ok((after["slices"] as Row[]).every((s) => Boolean(s["merged_at"])));
    assert.deepEqual(
      new Set((after["slices"] as Row[]).map((s) => String(s["worktree_name"]))),
      new Set(res["worktrees"] as string[]),
    );
  });

  test("test_unknown_wave", () => {
    const c = get();
    assert.throws(() => waves.wave_status(c.conn, { wave_id: "wav_missing" }), fwCode("WAVE_NOT_FOUND"));
  });
});

suite("WaveFanoutTests", (get) => {
  function nothingCreated(c: WaveBase, waveId: string): void {
    assert.equal(c.count("SELECT COUNT(*) FROM leases"), 0);
    assert.equal(c.count("SELECT COUNT(*) FROM worktrees WHERE name != ?", `${waveId}-int`), 0);
    assert.equal(c.count("SELECT COUNT(*) FROM swarm_tasks"), 0);
    assert.equal(c.count("SELECT COUNT(*) FROM messages WHERE kind = 'task.assign'"), 0);
    const listed = _git(c.repo, "worktree", "list", "--porcelain");
    assert.equal(listed.split("worktree ").length - 1, 2);
  }

  test("test_overlapping_slices_create_nothing", () => {
    const c = get();
    const wave = c.open();
    const wid = String(wave["id"]);
    assert.throws(
      () => c.fan(wid, ["src/a/**", "src/a/b.py"]),
      (e: unknown) => e instanceof FirewallError && (e as FirewallError).code === "SLICE_OVERLAP" && String(e).includes("src/a/**,src/a/b.py"),
    );
    nothingCreated(c, wid);
  });

  test("test_other_session_lease_creates_nothing", () => {
    const c = get();
    const wave = c.open();
    const wid = String(wave["id"]);
    acquire_leases(c.conn, { session_id: "claude:other", project: PROJ, globs: ["src/b/**"], now: c.now });
    assert.throws(() => c.fan(wid, ["src/a/**", "src/b/x.py"]), LeaseConflictError);
    assert.equal(c.count("SELECT COUNT(*) FROM leases"), 1);
    assert.equal(c.count("SELECT COUNT(*) FROM worktrees"), 1);
    assert.equal(c.count("SELECT COUNT(*) FROM swarm_tasks"), 0);
  });

  test("test_disjoint_slices_get_worktree_lease_and_task_each", () => {
    const c = get();
    const wave = c.open();
    const wid = String(wave["id"]);
    const res = c.fan(wid, ["src/a/**", "src/b/**", "docs/**"]);
    const names = res["worktrees"] as string[];
    const tids = res["swarm_task_ids"] as string[];
    assert.equal(names.length, 3);
    assert.equal(tids.length, 3);
    assert.equal(c.count("SELECT COUNT(*) FROM leases"), 3);
    const globs = ["src/a/**", "src/b/**", "docs/**"];
    names.forEach((name, i) => {
      assert.ok(fs.statSync(c.wtPath(name)).isDirectory());
      const row = c.taskRow(tids[i] as string);
      assert.deepEqual([row["wave_id"], row["worktree_name"], row["workstream"]], [wid, name, globs[i]]);
    });
    assert.equal(_git(c.wtPath(names[0] as string), "rev-parse", "HEAD"), _git(c.repo, "rev-parse", "main"));
  });

  test("test_fix_round_from_integration_base_gets_fresh_names", () => {
    const c = get();
    const [wave] = c.builtWave(["src/a/**"]);
    const wid = String(wave["id"]);
    c.integrate(wid);
    const fix = c.fan(wid, ["src/a/**"], String(wave["integration_branch"]));
    assert.equal(
      _git(c.wtPath((fix["worktrees"] as string[])[0] as string), "rev-parse", "HEAD"),
      _git(String(wave["integration_path"]), "rev-parse", "HEAD"),
    );
  });

  test("test_cleanup_keeps_lease_shared_with_fix_round_worktree", () => {
    const c = get();
    const [wave] = c.builtWave(["src/a/**"]);
    const wid = String(wave["id"]);
    const fix = c.fan(wid, ["src/a/**"], String(wave["integration_branch"]));
    c.integrate(wid, { cleanup: true });
    const fixLeases = JSON.parse(String(
      (c.conn.prepare("SELECT bound_leases_json FROM worktrees WHERE name = ?").get((fix["worktrees"] as string[])[0]) as Row)["bound_leases_json"],
    )) as string[];
    assert.ok(fixLeases.length > 0);
    const placeholders = fixLeases.map(() => "?").join(",");
    const alive = Number(Object.values(
      c.conn.prepare(`SELECT COUNT(*) AS n FROM leases WHERE id IN (${placeholders})`).get(...fixLeases) as Row,
    )[0]);
    assert.equal(alive, fixLeases.length);
  });

  test("test_later_git_failure_removes_earlier_worktrees", () => {
    const c = get();
    const wave = c.open();
    const wid = String(wave["id"]);
    _git(c.repo, "branch", `agent-bus/${PROJ}/${wid}-2`);
    assert.throws(() => c.fan(wid, ["src/a/**", "src/b/**"]), WorktreeError);
    nothingCreated(c, wid);
    assert.equal(fs.existsSync(path.join(path.dirname(String(wave["integration_path"])), `${wid}-1`)), false);
  });

  test("test_wave_flags_must_pair", () => {
    const c = get();
    const wave = c.open();
    const wid = String(wave["id"]);
    assert.throws(() => fanout_tasks(c.conn, {
      from_session: "pi:master", to_target: "queue:any/worker", subject: "x",
      slices: ["a"], wave_id: wid, root: c.root,
    } as Parameters<typeof fanout_tasks>[1]));
    assert.throws(() => fanout_tasks(c.conn, {
      from_session: "pi:master", to_target: "queue:any/worker", subject: "x",
      slices: ["a"], worktree_per_slice: true, root: c.root,
    } as Parameters<typeof fanout_tasks>[1]));
  });
});

suite("WaveIntegrateTests", (get) => {
  test("test_merges_only_done_unmerged_slices_in_task_order", () => {
    const c = get();
    const wave = c.open();
    const wid = String(wave["id"]);
    const res = c.fan(wid, ["src/a/**", "src/b/**", "src/c/**"]);
    const names = res["worktrees"] as string[];
    const tids = res["swarm_task_ids"] as string[];
    names.forEach((name, i) => _commitFile(c.wtPath(name), `s${i}.txt`, `${i}\n`));
    c.finish(tids[2] as string);
    c.finish(tids[0] as string);
    const out = c.integrate(wid);
    assert.equal(out["ok"], true);
    assert.deepEqual((out["merged"] as Row[]).map((m) => m["task_id"]), [tids[0], tids[2]]);
    assert.notEqual(c.taskRow(tids[0] as string)["merged_at"], null);
    assert.equal(c.taskRow(tids[1] as string)["merged_at"] ?? null, null);
    const files = _git(String(wave["integration_path"]), "ls-files");
    assert.ok(files.includes("s0.txt"));
    assert.ok(files.includes("s2.txt"));
    assert.ok(!files.includes("s1.txt"));
    assert.equal(_git(String(wave["integration_path"]), "rev-list", "--merges", "HEAD").split("\n").filter(Boolean).length, 2);
  });

  test("test_second_round_skips_merged_and_removed_slices", () => {
    const c = get();
    const [wave, res] = c.builtWave(["src/a/**", "src/b/**"]);
    void res;
    const wid = String(wave["id"]);
    c.integrate(wid, { cleanup: true });
    const fix = c.fan(wid, ["src/a/**"], String(wave["integration_branch"]));
    _commitFile(c.wtPath((fix["worktrees"] as string[])[0] as string), "fix.txt", "fix\n");
    c.finish((fix["swarm_task_ids"] as string[])[0] as string);
    let out = c.integrate(wid);
    assert.deepEqual((out["merged"] as Row[]).map((m) => m["task_id"]), fix["swarm_task_ids"] as string[]);
    const lost = c.fan(wid, ["src/z/**"]);
    c.finish((lost["swarm_task_ids"] as string[])[0] as string);
    remove_worktree(c.conn, {
      name: (lost["worktrees"] as string[])[0] as string, project: PROJ,
      actor_session: "pi:master", force: true,
    });
    out = c.integrate(wid);
    assert.deepEqual(out["merged"], []);
    assert.deepEqual((out["skipped"] as Row[]).map((s) => s["task_id"]), lost["swarm_task_ids"] as string[]);
  });

  test("test_conflict_aborts_cleanly_and_keeps_earlier_merges", () => {
    const c = get();
    const wave = c.open();
    const wid = String(wave["id"]);
    const res = c.fan(wid, ["src/a/**", "src/b/**", "src/c/**"]);
    const names = res["worktrees"] as string[];
    const tids = res["swarm_task_ids"] as string[];
    _commitFile(c.wtPath(names[0] as string), "a.txt", "a\n");
    _commitFile(c.wtPath(names[1] as string), "common.py", "x = 2\n");
    _commitFile(c.wtPath(names[2] as string), "common.py", "x = 3\n");
    for (const tid of tids) c.finish(tid);
    const out = c.integrate(wid);
    assert.equal(out["ok"], false);
    assert.deepEqual((out["merged"] as Row[]).map((m) => m["task_id"]), tids.slice(0, 2));
    assert.equal((out["conflict"] as Row)["task_id"], tids[2]);
    assert.equal(c.taskRow(tids[2] as string)["merged_at"] ?? null, null);
    assert.notEqual(c.taskRow(tids[1] as string)["merged_at"], null);
    const intPath = String(wave["integration_path"]);
    assert.equal(_git(intPath, "status", "--porcelain"), "");
    assert.equal(fs.existsSync(path.join(_git(intPath, "rev-parse", "--git-dir"), "MERGE_HEAD")), false);
    assert.equal(fs.readFileSync(path.join(intPath, "common.py"), "utf8"), "x = 2\n");
  });

  test("test_cleanup_removes_merged_source_worktrees", () => {
    const c = get();
    const [wave, res] = c.builtWave();
    const wid = String(wave["id"]);
    const out = c.integrate(wid, { cleanup: true });
    assert.deepEqual([...(out["cleaned"] as string[])].sort(), [...(res["worktrees"] as string[])].sort());
    for (const name of res["worktrees"] as string[]) {
      assert.equal(fs.existsSync(path.join(path.dirname(String(wave["integration_path"])), name)), false);
    }
    assert.equal(c.count("SELECT COUNT(*) FROM leases"), 0);
  });

  test("test_without_cleanup_worktrees_stay", () => {
    const c = get();
    const [wave, res] = c.builtWave();
    const wid = String(wave["id"]);
    const out = c.integrate(wid);
    assert.deepEqual(out["cleaned"], []);
    assert.ok(fs.statSync(c.wtPath((res["worktrees"] as string[])[0] as string)).isDirectory());
  });
});

suite("WaveReviewTests", (get) => {
  const VERIFIER = "queue:any/reviewer";

  function reviewedWave(c: WaveBase, owners: string[], independent = true): [Row, Row, Row] {
    const wave = c.open();
    const wid = String(wave["id"]);
    const slices = owners.map((_, i) => `src/${"abcdef"[i]}/**`);
    const res = c.fan(wid, slices);
    const names = res["worktrees"] as string[];
    const tids = res["swarm_task_ids"] as string[];
    owners.forEach((owner, i) => {
      _commitFile(c.wtPath(names[i] as string), `s${i}.txt`, `${i}\n`);
      c.finish(tids[i] as string, owner);
    });
    const out = c.integrate(wid, { review: true, independent, verifier: VERIFIER });
    return [wave, res, out];
  }

  test("test_review_task_has_vendor_set_and_master_owner", () => {
    const c = get();
    const [wave, , out] = reviewedWave(c, ["claude:impl1", "agy:impl2"]);
    const wid = String(wave["id"]);
    const task = c.taskRow(String((out["review"] as Row)["task_id"]));
    assert.equal(task["implementer_vendor"], "anthropic,google");
    assert.deepEqual([task["state"], task["owner_session_id"], task["worktree_name"] ?? null], ["in_review", "pi:master", null]);
    assert.equal(task["wave_id"], wid);
    assert.equal(Number(Object.values(c.conn.prepare("SELECT independent_verify FROM swarm_runs").get() as Row)[0]), 1);
    const msg = c.conn.prepare("SELECT * FROM messages WHERE id = ?").get(task["review_msg_id"]) as Row;
    assert.deepEqual([msg["kind"], msg["to_target"]], ["task.assign", VERIFIER]);
    assert.ok(String(msg["body"]).includes(String(wave["integration_branch"])));
    assert.equal((waves.wave_status(c.conn, { wave_id: wid })["review"] as Row)["state"], "in_review");
  });

  test("test_same_vendor_reviewer_refused", () => {
    const c = get();
    const [, , out] = reviewedWave(c, ["claude:impl1", "agy:impl2"]);
    const tid = String((out["review"] as Row)["task_id"]);
    const [got1] = claim_queue_task(c.conn, { session_id: "agy:rev_gemini", project: PROJ, now: c.now + 1 });
    assert.equal(got1, null);
    const [got2] = claim_queue_task(c.conn, { session_id: "pi:rev_gpt", project: PROJ, now: c.now + 1 });
    assert.notEqual(got2, null);
    c._register("pi:rev_gpt", "reviewer", "gemini-3-pro");
    assert.throws(
      () => verify_task(c.conn, { task_id: tid, approve: true, actor_session: "pi:rev_gpt", now: c.now + 2, root: c.root }),
      /NOT_INDEPENDENT/,
    );
    assert.equal(c.taskRow(tid)["state"], "in_review");
  });

  test("test_independent_reviewer_approves_and_land_proceeds", () => {
    const c = get();
    const [wave, , out] = reviewedWave(c, ["claude:impl1", "agy:impl2"]);
    const wid = String(wave["id"]);
    assert.throws(() => c.land(wid), fwCode("REVIEW_PENDING"));
    const [got] = claim_queue_task(c.conn, { session_id: "pi:rev_gpt", project: PROJ, now: c.now + 1 });
    assert.notEqual(got, null);
    verify_task(c.conn, {
      task_id: String((out["review"] as Row)["task_id"]), approve: true,
      actor_session: "pi:rev_gpt", now: c.now + 2, root: c.root,
    });
    assert.equal(c.land(wid)["state"], "landed");
  });

  test("test_unknown_slice_vendor_fails_closed", () => {
    const c = get();
    const wave = c.open();
    const wid = String(wave["id"]);
    const res = c.fan(wid, ["src/a/**", "src/b/**"]);
    const names = res["worktrees"] as string[];
    const tids = res["swarm_task_ids"] as string[];
    const owners = ["claude:impl1", "agy:nomodel"];
    names.forEach((name, i) => {
      _commitFile(c.wtPath(name), `s${i}.txt`, "x\n");
      c.finish(tids[i] as string, owners[i]);
    });
    assert.throws(
      () => c.integrate(wid, { review: true, independent: true, verifier: VERIFIER }),
      /UNKNOWN_IMPLEMENTER_VENDOR/,
    );
    assert.equal(c.count("SELECT COUNT(*) FROM swarm_tasks WHERE worktree_name IS NULL"), 0);
    assert.equal(Number(Object.values(c.conn.prepare("SELECT independent_verify FROM swarm_runs").get() as Row)[0]), 0);
    assert.equal(c.count("SELECT COUNT(*) FROM swarm_tasks WHERE merged_at IS NOT NULL"), 0);
  });

  test("test_requeue_notifies_master_and_rereview_supersedes", () => {
    const c = get();
    const [wave, , out] = reviewedWave(c, ["claude:impl1", "agy:impl2"], false);
    const wid = String(wave["id"]);
    const tid = String((out["review"] as Row)["task_id"]);
    const done = verify_task(c.conn, {
      task_id: tid, approve: false, reason: "fix x", actor_session: "pi:rev_gpt", now: c.now + 2, root: c.root,
    });
    assert.deepEqual([done["state"], done["notified_owner"]], ["working", "pi:master"]);
    const again = c.integrate(wid, { review: true, verifier: VERIFIER });
    assert.notEqual(String((again["review"] as Row)["task_id"]), tid);
    assert.equal(c.taskRow(tid)["state"], "cancelled");
    assert.throws(() => c.integrate(wid, { review: true, verifier: VERIFIER }), /REVIEW_PENDING/);
  });

  test("test_independent_requires_review_flag", () => {
    const c = get();
    const wave = c.open();
    assert.throws(() => c.integrate(String(wave["id"]), { independent: true }));
  });

  test("test_vendor_set_membership", () => {
    const c = get();
    const legacy = (impl: string | null, rev: string): boolean => _independent_of_vendor(c.conn, impl, rev);
    assert.equal(legacy("anthropic", "claude:impl1"), false);
    assert.equal(legacy("anthropic", "agy:impl2"), true);
    assert.equal(legacy("anthropic,google", "agy:impl2"), false);
    assert.equal(legacy("anthropic,google", "pi:rev_gpt"), true);
    assert.equal(legacy("anthropic", "agy:nomodel"), false);
    assert.equal(legacy(null, "pi:rev_gpt"), false);
  });
});

suite("WaveLandTests", (get) => {
  test("test_checked_out_clean_base_fast_forwards", () => {
    const c = get();
    const [wave] = c.builtWave();
    const wid = String(wave["id"]);
    c.integrate(wid);
    const intHead = _git(String(wave["integration_path"]), "rev-parse", "HEAD");
    const out = c.land(wid);
    assert.equal(out["state"], "landed");
    assert.equal(_git(c.repo, "rev-parse", "main"), intHead);
    assert.ok(fs.existsSync(path.join(c.repo, "slice0.txt")));
    assert.equal(waves.get_wave(c.conn, wid)["state"], "landed");
  });

  test("test_integration_worktree_removed_and_leases_released", () => {
    const c = get();
    const [wave] = c.builtWave();
    const wid = String(wave["id"]);
    c.integrate(wid);
    const out = c.land(wid);
    assert.equal(out["worktree_removed"], true);
    assert.equal(fs.existsSync(String(wave["integration_path"])), false);
    const st = (c.conn.prepare("SELECT status FROM worktrees WHERE name = ?").get(`${wid}-int`) as Row)["status"];
    assert.equal(st, "removed");
    assert.equal(c.count("SELECT COUNT(*) FROM leases"), 0);
  });

  test("test_unmerged_done_slice_blocks_land", () => {
    const c = get();
    const [wave] = c.builtWave(["src/a/**", "src/b/**"]);
    const wid = String(wave["id"]);
    c.integrate(wid);
    const lost = c.fan(wid, ["src/z/**"]);
    _commitFile(c.wtPath((lost["worktrees"] as string[])[0] as string), "z.txt", "z\n");
    c.finish((lost["swarm_task_ids"] as string[])[0] as string);
    assert.throws(() => c.land(wid), fwCode("LAND_REFUSED"));
  });

  test("test_keep_worktree", () => {
    const c = get();
    const [wave] = c.builtWave();
    const wid = String(wave["id"]);
    c.integrate(wid);
    const out = c.land(wid, { keep_worktree: true });
    assert.equal(out["worktree_removed"], false);
    assert.ok(fs.statSync(String(wave["integration_path"])).isDirectory());
  });

  test("test_dirty_checkout_refused", () => {
    const c = get();
    const [wave] = c.builtWave();
    const wid = String(wave["id"]);
    c.integrate(wid);
    const before = _git(c.repo, "rev-parse", "main");
    fs.writeFileSync(path.join(c.repo, "README.md"), "dirty\n", "utf8");
    assert.throws(() => c.land(wid), fwCode("LAND_REFUSED"));
    assert.equal(_git(c.repo, "rev-parse", "main"), before);
    assert.equal(waves.get_wave(c.conn, wid)["state"], "open");
  });

  test("test_not_checked_out_base_fast_forwarded_via_fetch", () => {
    const c = get();
    _git(c.repo, "branch", "trunk");
    const wave = c.open("trunk");
    const wid = String(wave["id"]);
    const res = c.fan(wid, ["src/a/**"]);
    _commitFile(c.wtPath((res["worktrees"] as string[])[0] as string), "t.txt", "t\n");
    c.finish((res["swarm_task_ids"] as string[])[0] as string);
    c.integrate(wid);
    const intHead = _git(String(wave["integration_path"]), "rev-parse", "HEAD");
    c.land(wid);
    assert.equal(_git(c.repo, "rev-parse", "trunk"), intHead);
    assert.equal(_git(c.repo, "branch", "--show-current"), "main");
    assert.equal(waves.get_wave(c.conn, wid)["state"], "landed");
  });

  test("test_non_fast_forward_refused_in_both_modes", () => {
    const c = get();
    _git(c.repo, "branch", "trunk");
    for (const base of ["main", "trunk"]) {
      const wave = c.open(base);
      const wid = String(wave["id"]);
      const res = c.fan(wid, [`src/${base}/**`]);
      _commitFile(c.wtPath((res["worktrees"] as string[])[0] as string), `${base}.txt`, "w\n");
      c.finish((res["swarm_task_ids"] as string[])[0] as string);
      c.integrate(wid);
      if (base === "main") {
        fs.writeFileSync(path.join(c.repo, "other.txt"), "o\n", "utf8");
        _git(c.repo, "add", "other.txt");
        _git(c.repo, "commit", "-m", "diverge");
      } else {
        const tw = path.join(c.tmp, "tw");
        _git(c.repo, "worktree", "add", tw, "trunk");
        _commitFile(tw, "other.txt", "o\n");
        _git(c.repo, "worktree", "remove", "--force", tw);
      }
      const before = _git(c.repo, "rev-parse", base);
      assert.throws(() => c.land(wid), fwCode("LAND_REFUSED"), base);
      assert.equal(_git(c.repo, "rev-parse", base), before);
      assert.equal(waves.get_wave(c.conn, wid)["state"], "open");
      waves.abandon_wave(c.conn, { wave_id: wid, session_id: "pi:master", leader_epoch: c.epoch });
    }
  });

  test("test_review_pending_blocks_unless_forced", () => {
    const c = get();
    const [wave] = c.builtWave();
    const wid = String(wave["id"]);
    c.integrate(wid, { review: true, verifier: "queue:any/reviewer" });
    assert.throws(() => c.land(wid), fwCode("REVIEW_PENDING"));
    assert.equal(waves.get_wave(c.conn, wid)["state"], "open");
    assert.equal(c.land(wid, { force: true })["state"], "landed");
  });
});

suite("WaveFailoverTests", (get) => {
  async function killMaster(c: WaveBase): Promise<void> {
    const child = spawn("sleep", ["30"], { stdio: "ignore" });
    const start = pid_start_time(child.pid as number);
    child.kill();
    await new Promise<void>((resolve) => { child.once("exit", () => resolve()); });
    const pid = child.pid as number;
    c.conn.prepare("UPDATE sessions SET pid = ?, pid_start = ? WHERE session_id = 'pi:master'").run(pid, start);
    c.conn.prepare("UPDATE project_leaders SET holder_pid = ?, holder_pid_start = ?").run(pid, start);
    c.conn.prepare("UPDATE leases SET holder_pid = ?, holder_pid_start = ? WHERE holder_session_id = 'pi:master'").run(pid, start);
  }

  test("test_new_leader_owns_integration_worktree_and_leases", () => {
    const c = get();
    const wave = c.open();
    const wid = String(wave["id"]);
    const res = c.fan(wid, ["src/a/**"]);
    c.claim("pi:master", 60, c.now);
    const res2 = c.claim("agy:rev_gemini", 60, c.now + 100);
    assert.equal(res2["takeover"], true);
    assert.equal(res2["previous_reason"], "ttl_expired");
    const w = waves.get_wave(c.conn, wid);
    assert.equal(w["leader_epoch"], res2["epoch"]);
    const owners = Object.fromEntries(
      (c.conn.prepare("SELECT name, owner_session_id FROM worktrees").all() as Row[]).map((r) => [String(r["name"]), String(r["owner_session_id"])]),
    );
    assert.equal(owners[`${wid}-int`], "agy:rev_gemini");
    assert.equal(owners[(res["worktrees"] as string[])[0] as string], "agy:rev_gemini");
    const holders = new Set((c.conn.prepare("SELECT holder_session_id FROM leases").all() as Row[]).map((r) => String(r["holder_session_id"])));
    assert.deepEqual(holders, new Set(["agy:rev_gemini"]));
    waves.wave_status(c.conn, { wave_id: wid, leader_epoch: Number(res2["epoch"]) });
    assert.throws(
      () => waves.abandon_wave(c.conn, { wave_id: wid, session_id: "pi:master", leader_epoch: c.epoch }),
      StaleEpochError,
    );
  });

  test("test_dead_master_wave_leases_survive_reap_and_move", async () => {
    const c = get();
    const wave = c.open();
    c.fan(String(wave["id"]), ["src/a/**"]);
    await killMaster(c);
    const res = c.claim("agy:rev_gemini", 60, c.now + 5);
    assert.equal(res["takeover"], true);
    const holders = (c.conn.prepare("SELECT holder_session_id FROM leases").all() as Row[]).map((r) => String(r["holder_session_id"]));
    assert.deepEqual(holders, ["agy:rev_gemini"]);
  });

  test("test_expired_wave_leases_survive_reap", () => {
    const c = get();
    const wave = c.open();
    c.fan(String(wave["id"]), ["src/a/**"]);
    c.claim("agy:rev_gemini", 60, c.now + 7200);
    assert.equal(c.count("SELECT COUNT(*) FROM leases"), 1);
  });

  test("test_landed_waves_are_not_adopted", () => {
    const c = get();
    const [wave] = c.builtWave();
    const wid = String(wave["id"]);
    c.integrate(wid);
    c.land(wid);
    c.claim("agy:rev_gemini", 60, c.now + 4000);
    assert.equal(waves.get_wave(c.conn, wid)["leader_epoch"], c.epoch);
  });
});

suite("WaveCliTests", (get) => {
  function cli(c: WaveBase, args: string[]): { status: number; stdout: string; stderr: string } {
    const proc = spawnSync(process.execPath, [CLI_PATH, "--json", "--session", "pi:master", ...args], {
      env: { ...process.env, AGENT_BUS_DIR: c.root },
      cwd: c.repo,
      encoding: "utf8",
    });
    return { status: proc.status ?? -1, stdout: proc.stdout ?? "", stderr: proc.stderr ?? "" };
  }

  test("test_open_status_abandon_and_stale_epoch", () => {
    const c = get();
    let proc = cli(c, ["wave", "open", "--base", "HEAD", "--epoch", String(c.epoch)]);
    assert.equal(proc.status, 0, proc.stderr);
    const wave = JSON.parse(proc.stdout) as Row;
    assert.equal(wave["base_ref"], "main");
    proc = cli(c, ["wave", "status", String(wave["id"])]);
    assert.deepEqual((JSON.parse(proc.stdout) as Row)["slices"], []);
    proc = cli(c, ["wave", "abandon", String(wave["id"]), "--epoch", String(c.epoch + 1)]);
    assert.equal(proc.status, 6);
    assert.equal((JSON.parse(proc.stderr) as Row)["error"], "STALE_EPOCH");
    proc = cli(c, ["wave", "abandon", String(wave["id"]), "--epoch", String(c.epoch)]);
    assert.equal((JSON.parse(proc.stdout) as Row)["state"], "abandoned");
  });

  test("test_error_codes_surface", () => {
    const c = get();
    const proc = cli(c, ["wave", "land", "wav_nope"]);
    assert.equal(proc.status, 2);
    assert.equal((JSON.parse(proc.stderr) as Row)["error"], "WAVE_NOT_FOUND");
  });
});
