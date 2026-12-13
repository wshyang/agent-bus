/** Optional sidecar daemon core: lockfile lifecycle, daemon_requests, health probes.
 * Mechanical 1:1 port of tests/test_daemon_core.py to node:test.
 * Adaptations: in-process cli.main() + env patch -> spawnSync(node, port/src/cli.ts)
 * with AGENT_BUS_DIR/HUMAN_ONLY env (per port brief); mock.patch.dict -> save/restore
 * process.env; unittest.mock sweep_fn -> hand fake closure; os.waitpid reaping of the
 * background child -> poll daemon_status (child is reparented when the CLI exits);
 * __version__ -> daemon.VERSION; time.sleep -> Atomics.wait blocking sleep. */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { DatabaseSync } from "node:sqlite";

import * as daemon from "../src/daemon.ts";
import { VERSION } from "../src/daemon.ts";
import { SCHEMA_VERSION, open_db } from "../src/db.ts";
import { FirewallError } from "../src/firewall.ts";
import { probe_worker_health, tail_transcript_errors } from "../src/health.ts";
import { pid_start_time } from "../src/identity.ts";
import { claim_leader } from "../src/leader.ts";
import { heartbeat_session, register_session, send_message } from "../src/messaging.ts";
import { daemon_lock_path } from "../src/paths.ts";
import { SessionStores } from "../src/tombstone.ts";
import { HUMAN_ONLY_ENV_KEYS } from "../src/trust.ts";
import { build_status, format_status_text } from "../src/watch.ts";

const CLI_PATH = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const PROJ = "proj-daemon";
const LEADER = "pi:leader1";
const WORKER = "pi:worker1";
const SUCCESS = { type: "message", message: { role: "assistant", stopReason: "stop" } };
const RETRY = { type: "custom", customType: "pi-retry:retry" };
type Row = Record<string, unknown>;

function _term(text: string): Row {
  return { type: "message", message: { role: "assistant", stopReason: "error", errorMessage: text } };
}

function sleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function withEnv(overrides: Record<string, string>, fn: () => void): void {
  const saved = Object.fromEntries(Object.keys(overrides).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(overrides)) process.env[k] = v;
  try {
    fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

class _DaemonCase {
  tmp = "";
  base = "";
  root = "";
  conn!: DatabaseSync;
  piDir = "";
  stores!: SessionStores;
  wt = "";

  setUp(): void {
    this.tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ab-daemon-"));
    this.base = this.tmp;
    this.root = path.join(this.base, "bus");
    this.conn = open_db(this.root);
    this.piDir = path.join(this.base, "piagent");
    fs.mkdirSync(path.join(this.piDir, "sessions", "bucket"), { recursive: true });
    this.stores = new SessionStores({
      pi_dir: this.piDir, claude_dir: path.join(this.base, "claudecfg"),
      agy_dirs: [], opencode_db: null,
    });
    this.wt = path.join(this.base, "wt");
    fs.mkdirSync(this.wt, { recursive: true });
    fs.writeFileSync(path.join(this.wt, "file.txt"), "x\n", "utf8");
  }

  tearDown(): void {
    // Only SIGTERM a foreign (background child) daemon pid; never signal
    // ourselves when the lock was acquired in-process by this test.
    try {
      const info = daemon.read_lock_info(this.root) ?? {};
      const pid = Number(info["pid"] ?? 0);
      if (pid && pid !== process.pid) {
        const env = _DaemonCase._humanEnv();
        withEnv(env, () => { daemon.stop_daemon({ actor_session: "human:tester", root: this.root }); });
      }
    } catch { /* ignore */ }
    try { daemon.release_lock(this.root); } catch { /* ignore */ }
    try { this.conn.close(); } catch { /* already closed */ }
    fs.rmSync(this.tmp, { recursive: true, force: true });
  }

  static _humanEnv(): Record<string, string> {
    return Object.fromEntries(HUMAN_ONLY_ENV_KEYS.map((k) => [k, ""]));
  }

  _cli(argv: string[], env: Record<string, string> = {}): [number, string, string] {
    const proc = spawnSync(process.execPath, [CLI_PATH, "--bus-dir", this.root, ...argv], {
      env: { ...process.env, AGENT_BUS_DIR: this.root, ...env },
      encoding: "utf8",
    });
    return [proc.status ?? -1, proc.stdout ?? "", proc.stderr ?? ""];
  }

  _register(sid: string, kw: Record<string, unknown> = {}): Row {
    return register_session(this.conn, {
      project: PROJ, cwd: this.root, pid: process.pid, root: this.root,
      ...kw, session_id: sid,
    } as Parameters<typeof register_session>[1]);
  }

  _leader(now: number): void {
    this._register(LEADER, { role: "orchestrator", mode: "orchestrator" });
    claim_leader(this.conn, { session_id: LEADER, project: PROJ, ttl: 3600, now, root: this.root });
  }

  _transcript(native = "worker1"): string {
    return path.join(this.piDir, "sessions", "bucket", `2026-01-01T00-00-00-000Z_${native}.jsonl`);
  }

  static _append(p: string, ...records: Row[]): void {
    fs.appendFileSync(p, records.map((r) => `${JSON.stringify(r)}\n`).join(""), "utf8");
  }

  _touch(sid: string, now: number, status: string | null = null): void {
    const row = this.conn.prepare("SELECT 1 FROM sessions WHERE session_id = ?").get(sid);
    if (row !== undefined) {
      heartbeat_session(this.conn, { session_id: sid, status, now });
    }
  }

  _probe(now: number, kw: Record<string, unknown> = {}): Row {
    this._touch(LEADER, now);
    this._touch(WORKER, now, "busy");
    return probe_worker_health(this.conn, {
      stores: this.stores, now, root: this.root,
      worktree_idle_ttl: 1800, transcript_idle_ttl: 600,
      ...(kw as object),
    } as Parameters<typeof probe_worker_health>[1]);
  }

  _health(sid: string): Row {
    const row = this.conn.prepare("SELECT * FROM session_health WHERE session_id = ?").get(sid) as Row | undefined;
    return row ?? {};
  }

  _alerts(prefix: string): number {
    const row = this.conn.prepare(
      "SELECT COUNT(*) AS n FROM messages WHERE resolved_to = ? AND subject LIKE ?",
    ).get(LEADER, `${prefix}%`) as Row;
    return Number(row["n"]);
  }

  _one(sql: string, ...params: Array<string | number>): Row {
    return this.conn.prepare(sql).get(...params) as Row;
  }

  _reqRow(rid: string): Row {
    return this.conn.prepare("SELECT * FROM daemon_requests WHERE id = ?").get(rid) as Row;
  }
}

function suite(name: string, define: (get: () => _DaemonCase) => void): void {
  describe(name, () => {
    const box = { c: new _DaemonCase() };
    beforeEach(() => { box.c = new _DaemonCase(); box.c.setUp(); });
    afterEach(() => { box.c.tearDown(); });
    define(() => box.c);
  });
}

suite("SchemaDaemonTests", (get) => {
  test("test_fresh_db_is_v9_with_daemon_schema", () => {
    const c = get();
    const cols = new Set((c.conn.prepare("PRAGMA table_info(sessions)").all() as Row[]).map((r) => String(r["name"])));
    const tables = new Set((c.conn.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Row[]).map((r) => String(r["name"])));
    const ver = Number((c.conn.prepare("PRAGMA user_version").get() as Row)["user_version"]);
    assert.deepEqual([SCHEMA_VERSION, ver], [14, 14]);
    assert.ok(cols.has("worktree_path"));
    assert.ok(tables.has("daemon_requests"));
    assert.ok(tables.has("session_health"));
  });

  test("test_v8_db_migrates_to_v9", () => {
    const c = get();
    let cols = new Set<string>();
    let tables = new Set<string>();
    let ver = 0;
    const root = path.join(c.tmp, "bus2");
    const conn = open_db(root);
    try {
      conn.exec("DROP TABLE daemon_requests");
      conn.exec("DROP TABLE session_health");
      conn.exec("ALTER TABLE sessions DROP COLUMN worktree_path");
      conn.exec("PRAGMA user_version = 8");
    } finally {
      conn.close();
    }
    const conn2 = open_db(root);
    try {
      cols = new Set((conn2.prepare("PRAGMA table_info(sessions)").all() as Row[]).map((r) => String(r["name"])));
      tables = new Set((conn2.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Row[]).map((r) => String(r["name"])));
      ver = Number((conn2.prepare("PRAGMA user_version").get() as Row)["user_version"]);
    } finally {
      conn2.close();
    }
    assert.equal(ver, SCHEMA_VERSION);
    assert.ok(cols.has("desired_model"));
    assert.ok(cols.has("worktree_path"));
    assert.ok(tables.has("daemon_requests"));
    assert.ok(tables.has("session_health"));
  });
});

suite("DaemonLockTests", (get) => {
  test("test_serverless_when_daemon_off", () => {
    const c = get();
    const st = daemon.daemon_status(c.root);
    assert.equal(st["running"], false);
    c._register(LEADER);
    c._register(WORKER);
    send_message(c.conn, {
      from_session: WORKER, to_target: LEADER, kind: "query",
      subject: "s", body: "b", project: PROJ, root: c.root,
    });
    const [code, out, err] = c._cli(["daemon", "status"]);
    assert.equal(code, 0, err);
    assert.ok(out.includes("running=False"));
  });

  test("test_single_instance_lock", () => {
    const c = get();
    assert.equal(daemon.acquire_lock(c.root, { probe_logs: true }), true);
    assert.equal(daemon.acquire_lock(c.root, {}), false);
    assert.equal(daemon.daemon_status(c.root)["running"], true);
    daemon.release_lock(c.root);
    assert.equal(daemon.daemon_status(c.root)["running"], false);
    assert.equal(daemon.acquire_lock(c.root, {}), true);
  });

  test("test_human_only_start", async () => {
    const c = get();
    await assert.rejects(
      daemon.start_daemon({ actor_session: WORKER, foreground: true, root: c.root }),
      (e: unknown) => e instanceof FirewallError && (e as FirewallError).code === "HUMAN_ONLY",
    );
    const [code, , err] = c._cli(["--session", WORKER, "daemon", "start"]);
    assert.equal(code, 2);
    assert.ok(err.includes("HUMAN_ONLY"));
  });

  test("test_background_start_status_stop_cli", () => {
    const c = get();
    const env = _DaemonCase._humanEnv();
    let [code, out, err] = c._cli(
      ["--session", "human:tester", "daemon", "start", "--sweep-interval", "5"], env,
    );
    assert.equal(code, 0, err);
    assert.ok(out.includes("started=True"));
    const st = daemon.daemon_status(c.root);
    assert.equal(st["running"], true, JSON.stringify(st));
    [code, out, err] = c._cli(["--session", "human:tester", "daemon", "start"], env);
    assert.equal(code, 0, err);
    assert.ok(out.includes("started=False"));
    [code, out, err] = c._cli(["--session", "human:tester", "daemon", "stop"], env);
    assert.equal(code, 0, err);
    assert.ok(out.includes("stopped=True"));
    // The background child is reparented when its CLI parent exits; poll the
    // lockfile status instead of waitpid (Python reaped its own child).
    for (let i = 0; i < 60; i++) {
      if (!daemon.daemon_status(c.root)["running"]) break;
      sleepMs(50);
    }
    assert.equal(daemon.daemon_status(c.root)["running"], false);
  });

  test("test_version_drift_in_status", () => {
    const c = get();
    const payload = {
      pid: process.pid,
      pid_start: pid_start_time(process.pid),
      version: VERSION,
      runtime_hash: "0".repeat(64),
      started_at: Math.floor(Date.now() / 1000),
      flags: {},
    };
    fs.writeFileSync(daemon_lock_path(c.root), JSON.stringify(payload), "utf8");
    let status: Row = {};
    withEnv({ AGENT_BUS_DIR: c.root }, () => {
      status = build_status(c.conn, { project: PROJ });
    });
    const daemonInfo = status["daemon"] as Row;
    assert.equal(daemonInfo["running"], true);
    assert.equal(daemonInfo["version_drift"], true);
    assert.ok(format_status_text(status).includes("DAEMON_VERSION_DRIFT"));
  });

  test("test_launchd_plist_stdout_only", () => {
    const c = get();
    const txt = daemon.launchd_plist(c.root);
    assert.ok(txt.includes("com.agent-bus.daemon"));
    assert.ok(!txt.includes("--install"));
    assert.ok(!txt.includes("allow-leader"));
    const [code, out, err] = c._cli(["daemon", "launchd-plist"]);
    assert.equal(code, 0, err);
    assert.ok(out.includes("<?xml"));
    assert.equal(fs.existsSync(daemon_lock_path(c.root)), false);
  });
});

suite("DaemonRequestsTests", (get) => {
  test("test_drain_sweep_claim_and_notify", () => {
    const c = get();
    c._register(WORKER);
    const rid = daemon.enqueue_request(c.conn, {
      project: PROJ, requester_session: WORKER, action: "sweep",
    })["request_id"] as string;
    const res = daemon.drain_requests(c.conn, { root: c.root, sweep_fn: () => ({ ok: true }) });
    assert.equal(res["handled"], 1);
    const row = c._reqRow(rid);
    assert.equal(row["status"], "done");
    assert.equal((JSON.parse(String(row["result_json"])) as Row)["ok"], true);
    const notices = Number(c._one(
      "SELECT COUNT(*) AS n FROM messages WHERE resolved_to = ? AND from_session = 'system:daemon'",
      WORKER,
    )["n"]);
    assert.equal(notices, 1);
    assert.equal(daemon.drain_requests(c.conn, { root: c.root, sweep_fn: () => ({}) })["handled"], 0);
  });

  test("test_unsupported_action_rejected", () => {
    const c = get();
    c._register(WORKER);
    const rid = daemon.enqueue_request(c.conn, {
      project: PROJ, requester_session: WORKER, action: "nuke",
    })["request_id"] as string;
    daemon.drain_requests(c.conn, { root: c.root });
    const row = c._reqRow(rid);
    assert.deepEqual([row["status"], row["error_code"]], ["rejected", "UNSUPPORTED_ACTION"]);
  });

  test("test_prune_completed_older_than_7d", () => {
    const c = get();
    c._register(WORKER);
    const now = Math.floor(Date.now() / 1000);
    const ids: string[] = [];
    for (let i = 0; i < 2; i++) {
      ids.push(daemon.enqueue_request(c.conn, {
        project: PROJ, requester_session: WORKER, action: "sweep", now,
      })["request_id"] as string);
    }
    daemon.drain_requests(c.conn, { now, root: c.root, sweep_fn: () => ({ ok: true }) });
    c.conn.prepare("UPDATE daemon_requests SET completed_at = ? WHERE id = ?").run(now - 604801, ids[0]);
    assert.equal(daemon.prune_completed_requests(c.conn, { now }), 1);
    const remaining = c.conn.prepare("SELECT id FROM daemon_requests").all() as Row[];
    assert.deepEqual(remaining.map((r) => String(r["id"])), [ids[1]]);
  });
});

suite("WorktreeBindingTests", (get) => {
  test("test_register_explicit_and_heartbeat_rebind", () => {
    const c = get();
    const rec = c._register(WORKER, { worktree_path: c.wt });
    assert.equal(rec["worktree_path"], fs.realpathSync(c.wt));
    heartbeat_session(c.conn, {
      session_id: WORKER, worktree_path: c.root, now: Math.floor(Date.now() / 1000),
    });
    const row = c._one("SELECT worktree_path FROM sessions WHERE session_id = ?", WORKER);
    assert.equal(row["worktree_path"], fs.realpathSync(c.root));
  });

  test("test_cli_register_and_heartbeat_worktree", () => {
    const c = get();
    let [code, , err] = c._cli([
      "--session", WORKER, "register", "--project", PROJ,
      "--cwd", c.root, "--worktree", c.wt,
    ]);
    assert.equal(code, 0, err);
    let row = c._one("SELECT worktree_path FROM sessions WHERE session_id = ?", WORKER);
    assert.equal(row["worktree_path"], fs.realpathSync(c.wt));
    [code, , err] = c._cli(["--session", WORKER, "heartbeat", "--worktree", c.root]);
    assert.equal(code, 0, err);
    row = c._one("SELECT worktree_path FROM sessions WHERE session_id = ?", WORKER);
    assert.equal(row["worktree_path"], fs.realpathSync(c.root));
  });

  // Python: @unittest.skipUnless(shutil.which("git"), ...) — git is a hard
  // prerequisite of this port's test environment (spawnSync asserts below).
  test("test_linked_worktree_autodetected_at_register", () => {
    const c = get();
    const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1" };
    const git = (cwd: string, ...args: string[]): void => {
      const r = spawnSync("git", ["-C", cwd, ...args], { env: gitEnv, encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
    };
    const repo = path.join(c.base, "repo");
    fs.mkdirSync(repo, { recursive: true });
    git(repo, "init", "-q");
    git(repo, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init");
    const linked = path.join(c.base, "linked");
    git(repo, "worktree", "add", "-q", linked);
    c._register("pi:linked1", { cwd: linked });
    c._register("pi:main1", { cwd: repo });
    const rows = Object.fromEntries(
      (c.conn.prepare(
        "SELECT session_id, worktree_path FROM sessions WHERE session_id IN ('pi:linked1','pi:main1')",
      ).all() as Row[]).map((r) => [String(r["session_id"]), r["worktree_path"]]),
    );
    assert.equal(rows["pi:linked1"], fs.realpathSync(linked));
    assert.ok(rows["pi:main1"] === null || rows["pi:main1"] === undefined || rows["pi:main1"] === "");
  });
});

suite("HealthStallTests", (get) => {
  function setupBusyWorker(c: _DaemonCase, t0: number): string {
    c._leader(t0);
    c._register(WORKER, { worktree_path: c.wt });
    const old = t0 - 4000;
    const f = path.join(c.wt, "file.txt");
    fs.utimesSync(f, old, old);
    const p = c._transcript();
    _DaemonCase._append(p, SUCCESS as unknown as Row);
    return p;
  }

  test("test_stalled_edge_triggered_no_spam", () => {
    const c = get();
    const t0 = Math.floor(Date.now() / 1000);
    setupBusyWorker(c, t0);
    let res = c._probe(t0);
    assert.ok(!(res["stalled"] as string[]).includes(WORKER));
    res = c._probe(t0 + 601);
    assert.ok((res["stalled"] as string[]).includes(WORKER));
    assert.equal(c._alerts("WORKER_STALLED:"), 1);
    const h = c._health(WORKER);
    assert.equal(h["stalled_since"], t0 + 601);
    assert.equal(h["stall_alerted"], 1);
    c._probe(t0 + 602);
    assert.equal(c._alerts("WORKER_STALLED:"), 1);
    const text = format_status_text(build_status(c.conn, { project: PROJ, now: t0 + 602 }));
    assert.ok(text.includes("WORKER_STALLED:"));
  });

  test("test_no_false_positive_when_transcript_grows", () => {
    const c = get();
    const t0 = Math.floor(Date.now() / 1000);
    const p = setupBusyWorker(c, t0);
    c._probe(t0);
    _DaemonCase._append(p, SUCCESS as unknown as Row);
    const res = c._probe(t0 + 601);
    assert.ok(!(res["stalled"] as string[]).includes(WORKER));
    assert.equal(c._alerts("WORKER_STALLED:"), 0);
    assert.equal(c._health(WORKER)["stalled_since"] ?? null, null);
  });
});

suite("HealthLogErrorTests", (get) => {
  function setup(c: _DaemonCase, t0: number): string {
    c._leader(t0);
    c._register(WORKER);
    const p = c._transcript();
    _DaemonCase._append(p, SUCCESS as unknown as Row);
    return p;
  }

  test("test_terminal_quota_alert_without_raw_text", () => {
    const c = get();
    const t0 = Math.floor(Date.now() / 1000);
    const p = setup(c, t0);
    c._probe(t0);
    _DaemonCase._append(p, _term("429 rate limit SECRETRAW"));
    const res = c._probe(t0 + 10);
    assert.ok((res["log_errors"] as string[]).includes(WORKER));
    assert.equal(c._alerts("WORKER_LOG_ERROR:"), 1);
    const h = c._health(WORKER);
    assert.deepEqual([h["error_category"], h["error_count"]], ["quota_429", 1]);
    assert.ok(!JSON.stringify(h).includes("SECRETRAW"));
    const body = String(c._one(
      "SELECT body FROM messages WHERE resolved_to = ? AND subject LIKE 'WORKER_LOG_ERROR:%'",
      LEADER,
    )["body"]);
    assert.ok(!body.includes("SECRETRAW"));
    c._probe(t0 + 20);
    assert.equal(c._alerts("WORKER_LOG_ERROR:"), 1);
  });

  test("test_prose_429_ignored", () => {
    const c = get();
    const t0 = Math.floor(Date.now() / 1000);
    const p = setup(c, t0);
    c._probe(t0);
    _DaemonCase._append(
      p,
      { type: "message", message: { role: "user", content: "429 out of credits" } } as Row,
      { type: "message", message: { role: "toolResult", content: "429 out of credits" } } as Row,
    );
    c._probe(t0 + 10);
    assert.equal(c._alerts("WORKER_LOG_ERROR:"), 0);
    assert.equal(c._health(WORKER)["error_count"] ?? 0, 0);
  });

  test("test_partial_line_held_then_counted_and_shrink_resets", () => {
    const c = get();
    c._register(WORKER);
    const p = c._transcript();
    fs.writeFileSync(p, JSON.stringify(_term("503 overloaded")), "utf8");
    let res = tail_transcript_errors(c.conn, {
      session_id: WORKER, project: PROJ, transcript_file: p, now: 1000,
    });
    assert.equal(res["partial"], true);
    assert.equal(c._health(WORKER)["error_count"], 0);
    fs.appendFileSync(p, "\n", "utf8");
    tail_transcript_errors(c.conn, {
      session_id: WORKER, project: PROJ, transcript_file: p, now: 1001,
    });
    assert.equal(c._health(WORKER)["error_count"], 1);
    fs.writeFileSync(p, `${JSON.stringify(SUCCESS)}\n${JSON.stringify(_term("429 x"))}\n`, "utf8");
    res = tail_transcript_errors(c.conn, {
      session_id: WORKER, project: PROJ, transcript_file: p, now: 1002,
    });
    if (res["reset"]) {
      assert.equal(res["offset"], fs.statSync(p).size);
      assert.equal(c._health(WORKER)["error_count"], 1);
    }
  });

  test("test_retry_threshold_reset_on_success_and_realert", () => {
    const c = get();
    const t0 = Math.floor(Date.now() / 1000);
    const p = setup(c, t0);
    _DaemonCase._append(p, RETRY as unknown as Row, RETRY as unknown as Row);
    c._probe(t0);
    assert.equal(c._health(WORKER)["consecutive_retries"], 2);
    assert.equal(c._alerts("WORKER_LOG_ERROR:"), 0);
    _DaemonCase._append(p, RETRY as unknown as Row);
    c._probe(t0 + 10);
    assert.equal(c._alerts("WORKER_LOG_ERROR:"), 1);
    _DaemonCase._append(p, SUCCESS as unknown as Row);
    c._probe(t0 + 20);
    const h = c._health(WORKER);
    assert.deepEqual([h["consecutive_retries"], h["error_alerted"]], [0, 0]);
    _DaemonCase._append(p, RETRY as unknown as Row, RETRY as unknown as Row, RETRY as unknown as Row);
    c._probe(t0 + 30);
    assert.equal(c._alerts("WORKER_LOG_ERROR:"), 2);
  });
});
