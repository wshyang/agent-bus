/** Daemon bounded housekeeping: 3-lock reap, worktree/target prune, human-only gc.
 * Mechanical 1:1 port of tests/test_daemon_housekeeping.py to node:test. */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { DatabaseSync } from "node:sqlite";

import * as daemon from "../src/daemon.ts";
import { gen_id, open_db } from "../src/db.ts";
import * as housekeeping from "../src/housekeeping.ts";
import { HousekeepingError } from "../src/housekeeping.ts";
import { pid_start_time } from "../src/identity.ts";
import { claim_leader } from "../src/leader.ts";
import { heartbeat_session, register_session } from "../src/messaging.ts";
import { SessionStores } from "../src/tombstone.ts";
import { HUMAN_ONLY_ENV_KEYS } from "../src/trust.ts";

const CLI_PATH = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const PROJ = "proj-hk";
const LEADER = "pi:leader1";
const WORKER = "pi:worker1";
const FAKE_PID = 424242;
const FAKE_START = "START1";
const SIGTERM = 15;
const SIGKILL = 9;
const GIT_ENV = { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } as NodeJS.ProcessEnv;

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-C", cwd, ...args], { env: GIT_ENV, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

type Row = Record<string, unknown>;

class _Case {
  tmp = "";
  base = "";
  root = "";
  conn!: DatabaseSync;
  t0 = 0;
  signals: Array<[number, number]> = [];
  starts = new Map<number, string | null>([[FAKE_PID, FAKE_START]]);
  comms = new Map<number, string | null>([[FAKE_PID, "node"]]);
  _pid_seq = 430000;

  setUp(): void {
    this.tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ab-hk-"));
    this.base = this.tmp;
    this.root = path.join(this.base, "bus");
    this.conn = open_db(this.root);
    this.t0 = Math.floor(Date.now() / 1000);
    this.signals = [];
    this.starts = new Map([[FAKE_PID, FAKE_START]]);
    this.comms = new Map([[FAKE_PID, "node"]]);
    this._pid_seq = 430000;
  }

  tearDown(): void {
    try { this.conn.close(); } catch { /* already closed */ }
    fs.rmSync(this.tmp, { recursive: true, force: true });
  }

  _signal = (pid: number, sig: number): void => { this.signals.push([pid, sig]); };
  _start = (pid: number): string | null => this.starts.has(pid) ? (this.starts.get(pid) ?? null) : null;
  _comm = (pid: number): string | null => this.comms.has(pid) ? (this.comms.get(pid) ?? null) : null;
  _seams(): Record<string, unknown> {
    return { signal_fn: this._signal, pid_start_fn: this._start, comm_fn: this._comm };
  }

  _register(sid: string, opts: Record<string, unknown> = {}, fakePid = true): void {
    const { fake_pid: _fp, ...kw } = opts as { fake_pid?: boolean } & Record<string, unknown>;
    const reg: Record<string, unknown> = {
      project: PROJ, cwd: this.root, root: this.root, now: this.t0, ...kw,
    };
    if (!fakePid) reg["pid"] = process.pid;
    if (!("project" in kw)) reg["project"] = PROJ;
    register_session(this.conn, { session_id: sid, ...(reg as object) } as Parameters<typeof register_session>[1]);
    if (fakePid) {
      this._pid_seq += 1;
      const pid = this._pid_seq;
      const start = `START${pid}`;
      this.conn.prepare("UPDATE sessions SET pid = ?, pid_start = ? WHERE session_id = ?").run(pid, start, sid);
      this.starts.set(pid, start);
      this.comms.set(pid, "node");
    }
  }

  _fake_pid(sid: string): number {
    const row = this.conn.prepare("SELECT pid FROM sessions WHERE session_id = ?").get(sid) as Row;
    return Number(row["pid"]);
  }

  _leader(): void {
    this._register(LEADER, { role: "orchestrator", mode: "orchestrator" }, false);
    claim_leader(this.conn, { session_id: LEADER, project: PROJ, ttl: 3600, now: this.t0, root: this.root });
  }

  _worker(sid: string = WORKER): number {
    this._register(sid);
    const pid = this._fake_pid(sid);
    heartbeat_session(this.conn, { session_id: sid, status: "busy", now: this.t0 });
    return pid;
  }

  _req(target: string, opts: { epoch?: number; requester?: string; project?: string } & Record<string, unknown> = {}): Record<string, unknown> {
    const { epoch = 1, requester = LEADER, project = PROJ, ...payload } = opts;
    return {
      id: "dreq_test", project, requester_session: requester,
      leader_epoch: epoch, action: "reap_peer",
      payload: { target_session: target, ...payload },
    };
  }

  _status(sid: string): string {
    const row = this.conn.prepare("SELECT status FROM sessions WHERE session_id = ?").get(sid) as Row;
    return String(row["status"]);
  }

  _cli(...argv: string[]): [number, string, string];
  _cli(argv: string[], env?: Record<string, string>): [number, string, string];
  _cli(a: string | string[], env?: Record<string, string>): [number, string, string] {
    const argv = Array.isArray(a) ? a : [a];
    return this._cliRun(argv, env);
  }
  _cliRun(argv: string[], env?: Record<string, string>): [number, string, string] {
    const fullEnv: NodeJS.ProcessEnv = { ...process.env };
    for (const k of HUMAN_ONLY_ENV_KEYS) delete fullEnv[k];
    if (env) Object.assign(fullEnv, env);
    try {
      const out = execFileSync(process.execPath, [CLI_PATH, "--bus-dir", this.root, ...argv], { env: fullEnv, encoding: "utf8", timeout: 30000 });
      return [0, String(out), ""];
    } catch (e: unknown) {
      const err = e as { status?: number; stdout?: string | Buffer; stderr?: string | Buffer };
      return [typeof err.status === "number" ? err.status : 1, String(err.stdout ?? ""), String(err.stderr ?? "")];
    }
  }

  static _human_env(): Record<string, string> {
    return Object.fromEntries(HUMAN_ONLY_ENV_KEYS.map((k) => [k, ""]));
  }
  _human_env(): Record<string, string> { return _Case._human_env(); }

  _enqueue(action: string, payload: Record<string, unknown>, opts: { epoch?: number; requester?: string } = {}): string {
    const res = daemon.enqueue_request(this.conn, {
      project: PROJ, requester_session: opts.requester ?? LEADER, action,
      leader_epoch: opts.epoch ?? 1, payload, now: this.t0,
    });
    return String(res["request_id"]);
  }

  _req_row(rid: string): Row {
    return this.conn.prepare("SELECT * FROM daemon_requests WHERE id = ?").get(rid) as Row;
  }

  _notices(sid: string): number {
    const row = this.conn.prepare(
      "SELECT COUNT(*) AS n FROM messages WHERE resolved_to = ? AND from_session = 'system:daemon'",
    ).get(sid) as Row;
    return Number(row["n"]);
  }

  _throwsCode(fn: () => unknown, code: string): void {
    assert.throws(fn, (e: unknown) => {
      assert.ok(e instanceof HousekeepingError, String(e));
      assert.equal((e as HousekeepingError).code, code);
      return true;
    });
  }
}

// ---------------------------------------------------------------------------

describe("ReapLockTests", () => {
  let c: _Case;
  beforeEach(() => { c = new _Case(); c.setUp(); });
  afterEach(() => c.tearDown());

  test("test_disabled_by_default_no_signal", () => {
    c._leader();
    const pid = c._worker();
    c._throwsCode(() => housekeeping.start_reap_peer(c.conn, c._req(WORKER), { pending_kills: [], policy_ok: false, now: c.t0, ...(c._seams() as object) } as Parameters<typeof housekeeping.start_reap_peer>[2]), "LEADER_REAP_DISABLED");
    assert.deepEqual(c.signals, []);
    assert.equal(pid, c._fake_pid(WORKER));
  });

  test("test_disabled_via_drain_rejected_and_notified", () => {
    c._leader();
    c._worker();
    const rid = c._enqueue("reap_peer", { target_session: WORKER });
    daemon.drain_requests(c.conn, { now: c.t0, root: c.root, ...(c._seams() as object) } as Parameters<typeof daemon.drain_requests>[1]);
    const row = c._req_row(rid);
    assert.deepEqual([row["status"], row["error_code"]], ["rejected", "LEADER_REAP_DISABLED"]);
    assert.deepEqual(c.signals, []);
    assert.ok(c._notices(LEADER) >= 1);
  });

  test("test_stale_epoch", () => {
    c._leader(); c._worker();
    c._throwsCode(() => housekeeping.start_reap_peer(c.conn, c._req(WORKER, { epoch: 99 }), { pending_kills: [], policy_ok: true, now: c.t0, ...(c._seams() as object) } as Parameters<typeof housekeeping.start_reap_peer>[2]), "STALE_EPOCH");
    assert.deepEqual(c.signals, []);
  });

  test("test_not_leader", () => {
    c._leader(); c._worker();
    c._throwsCode(() => housekeeping.start_reap_peer(c.conn, c._req(WORKER, { requester: WORKER }), { pending_kills: [], policy_ok: true, now: c.t0, ...(c._seams() as object) } as Parameters<typeof housekeeping.start_reap_peer>[2]), "NOT_LEADER");
    assert.deepEqual(c.signals, []);
  });

  test("test_subagent_requester", () => {
    c._leader(); c._worker();
    c.conn.prepare("UPDATE sessions SET role = 'subagent' WHERE session_id = ?").run(LEADER);
    c._throwsCode(() => housekeeping.start_reap_peer(c.conn, c._req(WORKER), { pending_kills: [], policy_ok: true, now: c.t0, ...(c._seams() as object) } as Parameters<typeof housekeeping.start_reap_peer>[2]), "SUBAGENT_REQUESTER");
    assert.deepEqual(c.signals, []);
  });

  test("test_cross_project_target", () => {
    c._leader();
    c._register("pi:alien1", { project: "otherproj" });
    c._throwsCode(() => housekeeping.start_reap_peer(c.conn, c._req("pi:alien1"), { pending_kills: [], policy_ok: true, now: c.t0, ...(c._seams() as object) } as Parameters<typeof housekeeping.start_reap_peer>[2]), "CROSS_PROJECT");
    assert.deepEqual(c.signals, []);
  });

  test("test_agy_target_refused", () => {
    c._leader();
    c._register("agy:host1");
    c._throwsCode(() => housekeeping.start_reap_peer(c.conn, c._req("agy:host1"), { pending_kills: [], policy_ok: true, now: c.t0, ...(c._seams() as object) } as Parameters<typeof housekeeping.start_reap_peer>[2]), "TARGET_HARNESS_FORBIDDEN");
    assert.deepEqual(c.signals, []);
  });

  test("test_zsh_comm_refused", () => {
    c._leader();
    const pid = c._worker();
    c.comms.set(pid, "zsh");
    c._throwsCode(() => housekeeping.start_reap_peer(c.conn, c._req(WORKER), { pending_kills: [], policy_ok: true, now: c.t0, ...(c._seams() as object) } as Parameters<typeof housekeeping.start_reap_peer>[2]), "COMM_NOT_ALLOWLISTED");
    assert.deepEqual(c.signals, []);
  });

  test("test_undecodable_pid_start_refused", () => {
    c._leader();
    const pid = c._worker();
    c.starts.set(pid, null);
    c._throwsCode(() => housekeeping.start_reap_peer(c.conn, c._req(WORKER), { pending_kills: [], policy_ok: true, now: c.t0, ...(c._seams() as object) } as Parameters<typeof housekeeping.start_reap_peer>[2]), "PID_START_MISMATCH");
    assert.deepEqual(c.signals, []);
  });

  test("test_stored_unknown_start_refused", () => {
    c._leader();
    const pid = c._worker();
    c.conn.prepare("UPDATE sessions SET pid_start = 'unknown' WHERE session_id = ?").run(WORKER);
    c.starts.set(pid, "unknown");
    c._throwsCode(() => housekeeping.start_reap_peer(c.conn, c._req(WORKER), { pending_kills: [], policy_ok: true, now: c.t0, ...(c._seams() as object) } as Parameters<typeof housekeeping.start_reap_peer>[2]), "PID_START_UNVERIFIABLE");
    assert.deepEqual(c.signals, []);
  });

  test("test_shared_pid_refused", () => {
    c._leader();
    const pid = c._worker();
    c._register("pi:other1");
    c.conn.prepare("UPDATE sessions SET pid = ? WHERE session_id = 'pi:other1'").run(pid);
    heartbeat_session(c.conn, { session_id: "pi:other1", now: c.t0 });
    c._throwsCode(() => housekeeping.start_reap_peer(c.conn, c._req(WORKER), { pending_kills: [], policy_ok: true, now: c.t0, ...(c._seams() as object) } as Parameters<typeof housekeeping.start_reap_peer>[2]), "TARGET_PID_SHARED");
    assert.deepEqual(c.signals, []);
  });
});

describe("TwoTickReapTests", () => {
  let c: _Case;
  beforeEach(() => { c = new _Case(); c.setUp(); });
  afterEach(() => c.tearDown());

  function drainTerm(): [string, number, Array<Record<string, unknown>>] {
    c._leader();
    const pid = c._worker();
    const rid = c._enqueue("reap_peer", { target_session: WORKER });
    const pending: Array<Record<string, unknown>> = [];
    daemon.drain_requests(c.conn, { now: c.t0, root: c.root, allow_leader_reap: true, reap_grace_seconds: 10, pending_kills: pending, ...(c._seams() as object) } as Parameters<typeof daemon.drain_requests>[1]);
    return [rid, pid, pending];
  }

  test("test_two_tick_sigterm_then_sigkill", () => {
    const [rid, pid, pending] = drainTerm();
    assert.deepEqual(c.signals, [[pid, SIGTERM]]);
    assert.equal(c._req_row(rid)["status"], "running");
    assert.equal(pending.length, 1);
    daemon.advance_pending_kills(c.conn, pending, { now: c.t0 + 5, root: c.root, ...(c._seams() as object) } as Parameters<typeof daemon.advance_pending_kills>[2]);
    assert.deepEqual(c.signals, [[pid, SIGTERM]]);
    assert.equal(c._req_row(rid)["status"], "running");
    daemon.advance_pending_kills(c.conn, pending, { now: c.t0 + 10, root: c.root, ...(c._seams() as object) } as Parameters<typeof daemon.advance_pending_kills>[2]);
    assert.deepEqual(c.signals, [[pid, SIGTERM], [pid, SIGKILL]]);
    assert.deepEqual(pending, []);
    const row = c._req_row(rid);
    assert.equal(row["status"], "done");
    assert.equal((JSON.parse(String(row["result_json"]))).sigkill_sent, true);
    assert.equal(c._status(WORKER), "offline");
    assert.ok(c._notices(LEADER) >= 1);
    const audits = (c.conn.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event_type = 'daemon.peer.reaped'").get() as Row)["n"];
    assert.equal(Number(audits), 1);
  });

  test("test_pid_reuse_aborts_before_sigkill", () => {
    const [rid, pid, pending] = drainTerm();
    c.starts.set(pid, "REUSED");
    daemon.advance_pending_kills(c.conn, pending, { now: c.t0 + 10, root: c.root, ...(c._seams() as object) } as Parameters<typeof daemon.advance_pending_kills>[2]);
    assert.deepEqual(c.signals, [[pid, SIGTERM]]);
    const row = c._req_row(rid);
    assert.deepEqual([row["status"], row["error_code"]], ["rejected", "ABORTED_PID_REUSE"]);
  });

  test("test_exited_after_sigterm_no_sigkill", () => {
    const [rid, pid, pending] = drainTerm();
    c.starts.set(pid, null);
    daemon.advance_pending_kills(c.conn, pending, { now: c.t0 + 10, root: c.root, ...(c._seams() as object) } as Parameters<typeof daemon.advance_pending_kills>[2]);
    assert.deepEqual(c.signals, [[pid, SIGTERM]]);
    assert.equal(c._req_row(rid)["status"], "done");
    assert.equal(c._status(WORKER), "offline");
  });
});

const hasGit = (() => { try { execFileSync("git", ["--version"], { encoding: "utf8" }); return true; } catch { return false; } })();

describe("PruneTests", { skip: hasGit ? false : "git not installed" }, () => {
  let c: _Case;
  let repo = "";
  beforeEach(() => {
    c = new _Case(); c.setUp();
    repo = path.join(c.base, "repo");
    fs.mkdirSync(repo);
    git(repo, "init", "-q");
    git(repo, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init");
    c._leader();
  });
  afterEach(() => c.tearDown());

  function linked(name: string): string {
    const wt = path.join(c.base, name);
    git(repo, "worktree", "add", "-q", "--detach", wt, "HEAD");
    c.conn.prepare(
      "INSERT INTO worktrees(id, project, name, mode, path, repo_root, base_ref, branch_name, owner_session_id, bound_leases_json, status, created_at) VALUES (?, ?, ?, 'share', ?, ?, 'HEAD', NULL, ?, '[]', 'active', ?)",
    ).run(gen_id("wt"), PROJ, name, fs.realpathSync(wt), fs.realpathSync(repo), LEADER, c.t0);
    return wt;
  }
  function row(name: string, p: string): void {
    c.conn.prepare(
      "INSERT INTO worktrees(id, project, name, mode, path, repo_root, base_ref, branch_name, owner_session_id, bound_leases_json, status, created_at) VALUES (?, ?, ?, 'share', ?, ?, 'HEAD', NULL, ?, '[]', 'active', ?)",
    ).run(gen_id("wt"), PROJ, name, fs.realpathSync(p), fs.realpathSync(repo), LEADER, c.t0);
  }
  function staleTarget(wt: string, age = 90000): string {
    const target = path.join(wt, "target", "debug");
    fs.mkdirSync(target, { recursive: true });
    const f = path.join(target, "build.txt");
    fs.writeFileSync(f, "x\n", "utf8");
    const old = new Date((c.t0 - age) * 1000);
    fs.utimesSync(f, old, old);
    fs.utimesSync(target, old, old);
    fs.utimesSync(path.join(wt, "target"), old, old);
    return path.join(wt, "target");
  }
  function pruneReq(payload: Record<string, unknown> = {}): Record<string, unknown> {
    return { id: "dreq_test", project: PROJ, requester_session: LEADER, leader_epoch: 1, payload };
  }

  test("test_stale_target_pruned_linked_only", () => {
    const linkedWt = linked("wt-link");
    const target = staleTarget(linkedWt);
    const primaryTarget = staleTarget(repo);
    const resolvedTarget = fs.realpathSync(target); // capture before prune deletes it (Python resolve() is non-strict)
    const res = housekeeping.prune_targets_request(c.conn, pruneReq(), { policy_ok: true, stale_hours: 24, now: c.t0 });
    assert.deepEqual(res.pruned, [resolvedTarget]);
    assert.equal(fs.existsSync(target), false);
    assert.equal(fs.existsSync(primaryTarget), true);
    const audits = (c.conn.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event_type = 'daemon.targets.pruned'").get() as Row)["n"];
    assert.equal(Number(audits), 1);
  });

  test("test_fresh_target_kept", () => {
    const linkedWt = linked("wt-fresh");
    const target = staleTarget(linkedWt, 10);
    const res = housekeeping.prune_targets(c.conn, PROJ, { now: c.t0, stale_hours: 24 });
    assert.deepEqual(res.pruned, []);
    assert.equal(fs.existsSync(target), true);
  });

  test("test_symlink_target_refused", () => {
    const linkedWt = linked("wt-sym");
    const real = path.join(c.base, "real-target");
    fs.mkdirSync(real);
    fs.writeFileSync(path.join(real, "f.txt"), "x\n", "utf8");
    const old = new Date((c.t0 - 90000) * 1000);
    fs.utimesSync(path.join(real, "f.txt"), old, old);
    fs.utimesSync(real, old, old);
    fs.symlinkSync(real, path.join(linkedWt, "target"), "dir");
    const res = housekeeping.prune_targets(c.conn, PROJ, { now: c.t0, stale_hours: 24 });
    assert.deepEqual(res.pruned, []);
    assert.deepEqual(res.skipped_symlink, [path.join(fs.realpathSync(linkedWt), "target")]);
    assert.equal(fs.existsSync(path.join(real, "f.txt")), true);
  });

  test("test_prune_targets_dry_run_keeps_dir", () => {
    const linkedWt = linked("wt-dry");
    const target = staleTarget(linkedWt);
    const res = housekeeping.prune_targets_request(c.conn, pruneReq({ dry_run: true }), { policy_ok: true, stale_hours: 24, now: c.t0 });
    assert.equal(res.dry_run, true);
    assert.deepEqual(res.pruned, []);
    assert.equal(res.stale.length, 1);
    assert.equal(fs.existsSync(target), true);
  });

  test("test_cleanup_disabled", () => {
    linked("wt-off");
    c._throwsCode(() => housekeeping.prune_targets_request(c.conn, pruneReq(), { policy_ok: false, stale_hours: 24, now: c.t0 }), "LEADER_CLEANUP_DISABLED");
  });

  test("test_prune_worktree_clean_merged", () => {
    const linkedWt = linked("wt-clean");
    const res = housekeeping.prune_worktree(c.conn, pruneReq({ name: "wt-clean", merged_into: "HEAD" }), { policy_ok: true, now: c.t0 });
    assert.equal(res["removed"], true);
    assert.equal(fs.existsSync(linkedWt), false);
    const status = (c.conn.prepare("SELECT status FROM worktrees WHERE name = 'wt-clean'").get() as Row)["status"];
    assert.equal(status, "removed");
  });

  test("test_prune_worktree_dirty_refused", () => {
    const linkedWt = linked("wt-dirty");
    fs.writeFileSync(path.join(linkedWt, "dirty.txt"), "x\n", "utf8");
    c._throwsCode(() => housekeeping.prune_worktree(c.conn, pruneReq({ name: "wt-dirty", merged_into: "HEAD" }), { policy_ok: true, now: c.t0 }), "WORKTREE_NOT_CLEAN_OR_MERGED");
    assert.equal(fs.existsSync(linkedWt), true);
  });

  test("test_prune_worktree_unmerged_refused", () => {
    const linkedWt = linked("wt-unmerged");
    git(linkedWt, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "wip");
    c._throwsCode(() => housekeeping.prune_worktree(c.conn, pruneReq({ name: "wt-unmerged", merged_into: "HEAD" }), { policy_ok: true, now: c.t0 }), "WORKTREE_NOT_CLEAN_OR_MERGED");
    assert.equal(fs.existsSync(linkedWt), true);
  });

  test("test_prune_worktree_primary_refused", () => {
    row("wt-primary", repo);
    c._throwsCode(() => housekeeping.prune_worktree(c.conn, pruneReq({ name: "wt-primary", merged_into: "HEAD" }), { policy_ok: true, now: c.t0 }), "PRIMARY_CHECKOUT_REFUSAL");
    assert.equal(fs.existsSync(repo), true);
  });
});

describe("GcAndCliTests", { skip: hasGit ? false : "git not installed" }, () => {
  let c: _Case;
  let repo = "";
  let linkedWt = "";
  beforeEach(() => {
    c = new _Case(); c.setUp();
    repo = path.join(c.base, "repo");
    fs.mkdirSync(repo);
    git(repo, "init", "-q");
    git(repo, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init");
    linkedWt = path.join(c.base, "wt-link");
    git(repo, "worktree", "add", "-q", "--detach", linkedWt, "HEAD");
    c.conn.prepare(
      "INSERT INTO worktrees(id, project, name, mode, path, repo_root, base_ref, branch_name, owner_session_id, bound_leases_json, status, created_at) VALUES (?, ?, 'wt-link', 'share', ?, ?, 'HEAD', NULL, 'pi:leader1', '[]', 'active', ?)",
    ).run(gen_id("wt"), PROJ, fs.realpathSync(linkedWt), fs.realpathSync(repo), c.t0);
    const target = path.join(linkedWt, "target");
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, "f.txt"), "x\n", "utf8");
    const old = new Date((c.t0 - 90000) * 1000);
    fs.utimesSync(path.join(target, "f.txt"), old, old);
    fs.utimesSync(target, old, old);
  });
  afterEach(() => c.tearDown());

  test("test_agent_gc_reap_hung_human_only", () => {
    const [code, , err] = c._cliRun(["--session", "pi:someone", "gc", "--reap-hung"]);
    assert.equal(code, 2);
    assert.ok(err.includes("HUMAN_ONLY"), err);
  });

  test("test_agent_gc_prune_targets_human_only", () => {
    const [code, , err] = c._cliRun(["--session", "pi:someone", "gc", "--prune-targets", "--project", PROJ]);
    assert.equal(code, 2);
    assert.ok(err.includes("HUMAN_ONLY"), err);
    assert.equal(fs.existsSync(path.join(linkedWt, "target")), true);
  });

  test("test_human_gc_prune_targets_dry_run", () => {
    const [code, out, err] = c._cliRun(
      ["--session", "human:tester", "gc", "--prune-targets", "--project", PROJ, "--dry-run"],
      c._human_env(),
    );
    assert.equal(code, 0, err);
    assert.ok(out.includes(fs.realpathSync(path.join(linkedWt, "target"))), out);
    assert.equal(fs.existsSync(path.join(linkedWt, "target")), true);
  });

  test("test_human_gc_prune_targets_requires_project", () => {
    const [code, , err] = c._cliRun(
      ["--session", "human:tester", "gc", "--prune-targets"],
      c._human_env(),
    );
    assert.equal(code, 2);
    assert.ok(err.includes("--project"), err);
  });

  test("test_reap_hung_unit_sigterms_stalled_only", () => {
    const wt = path.join(c.base, "wt");
    fs.mkdirSync(wt);
    fs.writeFileSync(path.join(wt, "file.txt"), "x\n", "utf8");
    const old = new Date((c.t0 - 4000) * 1000);
    fs.utimesSync(path.join(wt, "file.txt"), old, old);
    c._register(WORKER, { worktree_path: wt }, false);
    const pid = c._fake_pid(WORKER);
    c.starts.set(pid, pid_start_time(pid));
    c.comms.set(pid, "node");
    heartbeat_session(c.conn, { session_id: WORKER, status: "busy", now: c.t0 });
    const stores = new SessionStores({ pi_dir: path.join(c.base, "piagent"), claude_dir: null, agy_dirs: [], opencode_db: null });
    const res1 = housekeeping.reap_hung(c.conn, { project: PROJ, dry_run: true, now: c.t0, root: c.root, stores, ...(c._seams() as object) } as Parameters<typeof housekeeping.reap_hung>[1]);
    assert.deepEqual(res1.termed, [WORKER]);
    assert.deepEqual(c.signals, []);
    const res2 = housekeeping.reap_hung(c.conn, { project: PROJ, now: c.t0, root: c.root, stores, ...(c._seams() as object) } as Parameters<typeof housekeeping.reap_hung>[1]);
    assert.deepEqual(res2.termed, [WORKER]);
    assert.deepEqual(c.signals, [[pid, SIGTERM]]);
  });

  test("test_cli_daemon_reap_peer_enqueues", () => {
    c._leader();
    c._worker();
    const [code, out, err] = c._cliRun(["--session", LEADER, "daemon", "reap-peer", WORKER, "--epoch", "1", "--project", PROJ]);
    assert.equal(code, 0, err);
    assert.ok(out.includes("queued dreq"), out);
    const row = c.conn.prepare("SELECT action, status, payload_json FROM daemon_requests").get() as Row;
    assert.deepEqual([row["action"], row["status"]], ["reap_peer", "queued"]);
    assert.equal((JSON.parse(String(row["payload_json"]))).target_session, WORKER);
  });

  test("test_cli_daemon_prune_targets_enqueues", () => {
    c._leader();
    const [code, out, err] = c._cliRun(["--session", LEADER, "daemon", "prune-targets", "--project", PROJ, "--epoch", "1", "--dry-run"]);
    assert.equal(code, 0, err);
    assert.ok(out.includes("queued dreq"), out);
    const row = c.conn.prepare("SELECT action, payload_json FROM daemon_requests").get() as Row;
    assert.equal(row["action"], "prune_targets");
    assert.equal((JSON.parse(String(row["payload_json"]))).dry_run, true);
  });
});
