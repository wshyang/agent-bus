/** Tests for compact-on-result: validation, claim filter, post-result spool signal, headless claude worker.
 * Mechanical 1:1 port of tests/test_compact_on_result.py to node:test. */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import type { SQLOutputValue } from "node:sqlite";

import { SCHEMA_VERSION, open_db } from "../src/db.ts";
import { FirewallError } from "../src/firewall.ts";
import { HeadlessConfig, handle_message, run_once, run_worker } from "../src/headless.ts";
import {
  claim_queue_task,
  fanout_tasks,
  handoff_task,
  register_session,
  reply_message,
  send_message,
  set_listen_mode,
  wait_for_messages,
} from "../src/messaging.ts";
import { read_spool_since } from "../src/spool.ts";

const CLI_PATH = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const CLAUDE_HOOK = fileURLToPath(new URL("../adapters/claude/session-hook.ts", import.meta.url));
const PROJ = "proj-compact";
const SESSIONS: Array<[string, string]> = [
  ["pi:orch", "orchestrator"],
  ["pi:w1", "worker"],
  ["opencode:w2", "worker"],
  ["agy:w3", "worker"],
  ["claude:w4", "worker"],
  ["claude-headless:w5", "worker"],
];

type Row = Record<string, SQLOutputValue>;
type Dict = Record<string, unknown>;

class _BusCase {
  tmp = "";
  root = "";
  conn!: DatabaseSync;
  now = 0;

  setUp(): void {
    this.tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ab-compact-"));
    this.root = path.join(this.tmp, "bus");
    this.conn = open_db(this.root);
    this.now = Math.floor(Date.now() / 1000);
    for (const [sid, role] of SESSIONS) {
      register_session(this.conn, {
        session_id: sid, project: PROJ, cwd: this.root, role,
        alias: sid.split(":", 2)[1] ?? sid.split(":")[1] ?? sid,
        listen_mode: "normal", pid: process.pid, now: this.now, root: this.root,
      });
    }
  }
  tearDown(): void {
    try { this.conn.close(); } catch { /* ok */ }
    fs.rmSync(this.tmp, { recursive: true, force: true });
  }
  _send(to: string, opts: { kind?: string; compact?: boolean } = {}): Dict {
    return send_message(this.conn, {
      from_session: "pi:orch", to_target: to, kind: opts.kind ?? "task.assign",
      subject: "Do it", body: "work", project: PROJ, compact: opts.compact ?? true,
      now: this.now, root: this.root,
    }) as Dict;
  }
  _row(msgId: string): Row {
    return this.conn.prepare("SELECT * FROM messages WHERE id = ?").get(msgId) as Row;
  }
  _count(): number {
    return Number((this.conn.prepare("SELECT COUNT(*) AS n FROM messages").get() as Row)["n"]);
  }
  _compact_records(sid: string): Dict[] {
    const [records] = read_spool_since(sid, 0, this.root);
    return records.filter((r) => r["post_action"] === "compact");
  }
  _throwsFirewall(fn: () => unknown, code: string): FirewallError {
    let caught: unknown = null;
    try { fn(); } catch (e) { caught = e; }
    assert.ok(caught instanceof FirewallError, String(caught));
    assert.equal((caught as FirewallError).code, code);
    return caught as FirewallError;
  }
}

describe("CompactValidationTests", () => {
  let c: _BusCase;
  beforeEach(() => { c = new _BusCase(); c.setUp(); });
  afterEach(() => c.tearDown());

  test("test_unsupported_targets_rejected_and_nothing_stored", () => {
    for (const target of ["agy:w3", "claude:w4", "@w3", "@w4", "board", `project:${PROJ}`, "queue:agy/worker"]) {
      const before = c._count();
      c._throwsFirewall(() => c._send(target), "COMPACT_UNSUPPORTED");
      assert.equal(c._count(), before, target);
    }
  });

  test("test_claude_error_hints_headless", () => {
    const err = c._throwsFirewall(() => c._send("claude:w4"), "COMPACT_UNSUPPORTED");
    assert.ok(String(err.message).includes("headless claude"), err.message);
  });

  test("test_supported_targets_store_flag", () => {
    for (const target of ["pi:w1", "opencode:w2", "claude-headless:w5", "@w1", "queue:pi/worker", "queue:any/worker"]) {
      const msg = c._send(target);
      assert.equal(c._row(String(msg["id"]))["compact_after"], 1, target);
    }
  });

  test("test_default_is_off", () => {
    const msg = c._send("agy:w3", { compact: false });
    assert.equal(c._row(String(msg["id"]))["compact_after"], 0);
  });

  test("test_compact_requires_task_assign", () => {
    c._throwsFirewall(() => c._send("pi:w1", { kind: "query" }), "INVALID_COMPACT");
  });

  test("test_fanout_rejects_unsupported_target", () => {
    const before = c._count();
    c._throwsFirewall(() => fanout_tasks(c.conn, {
      from_session: "pi:orch", to_target: "agy:w3", subject: "Build", slices: ["a", "b"],
      project: PROJ, compact: true, now: c.now, root: c.root,
    }), "COMPACT_UNSUPPORTED");
    assert.equal(c._count(), before);
  });

  test("test_fanout_supported_sets_flag_on_every_slice", () => {
    const batch = fanout_tasks(c.conn, {
      from_session: "pi:orch", to_target: "queue:any/worker", subject: "Build", slices: ["a", "b"],
      project: PROJ, compact: true, now: c.now, root: c.root,
    }) as Dict;
    const flags = (batch["slice_message_ids"] as string[]).map((mid) => c._row(mid)["compact_after"]);
    assert.deepEqual(flags, [1, 1]);
  });

  test("test_any_queue_skips_unsupported_claimer", () => {
    c._send("queue:any/worker");
    const [got1] = claim_queue_task(c.conn, { session_id: "agy:w3", project: PROJ, now: c.now });
    assert.equal(got1, null);
    const [got2] = claim_queue_task(c.conn, { session_id: "pi:w1", project: PROJ, now: c.now });
    assert.ok(got2 !== null);
  });

  test("test_handoff_to_unsupported_target_rejected", () => {
    c._send("queue:any/worker");
    const [got] = claim_queue_task(c.conn, { session_id: "pi:w1", project: PROJ, now: c.now });
    assert.ok(got !== null);
    c._throwsFirewall(() => handoff_task(c.conn, {
      session_id: "pi:w1", message_id: String(got!["id"]), to_target: "agy:w3", now: c.now, root: c.root,
    }), "COMPACT_UNSUPPORTED");
  });
});

describe("CompactSignalTests", () => {
  let c: _BusCase;
  beforeEach(() => { c = new _BusCase(); c.setUp(); });
  afterEach(() => c.tearDown());

  test("test_worker_result_emits_self_spool_record", () => {
    const task = c._send("pi:w1");
    reply_message(c.conn, { from_session: "pi:w1", parent_msg_id: String(task["id"]), kind: "task.result", body: "done", now: c.now, root: c.root });
    const recs = c._compact_records("pi:w1");
    assert.equal(recs.length, 1);
    assert.equal(recs[0]!["parent_id"], task["id"]);
  });

  test("test_no_record_without_flag", () => {
    const task = c._send("pi:w1", { compact: false });
    reply_message(c.conn, { from_session: "pi:w1", parent_msg_id: String(task["id"]), kind: "task.result", body: "done", now: c.now, root: c.root });
    assert.deepEqual(c._compact_records("pi:w1"), []);
  });

  test("test_no_record_for_non_assignee_or_non_result", () => {
    const task = c._send("pi:w1");
    reply_message(c.conn, { from_session: "opencode:w2", parent_msg_id: String(task["id"]), kind: "task.result", body: "x", now: c.now, root: c.root });
    reply_message(c.conn, { from_session: "pi:w1", parent_msg_id: String(task["id"]), kind: "reply", body: "ack", now: c.now, root: c.root });
    assert.deepEqual(c._compact_records("opencode:w2"), []);
    assert.deepEqual(c._compact_records("pi:w1"), []);
  });
});

describe("CompactQueueAndSignalExtraTests", () => {
  let c: _BusCase;
  beforeEach(() => { c = new _BusCase(); c.setUp(); });
  afterEach(() => c.tearDown());

  test("test_unsupported_waiter_is_not_woken_by_compact_queue_task", () => {
    register_session(c.conn, {
      session_id: "agy:host", project: PROJ, cwd: c.root, role: "worker",
      mode: "subagent-host", listen_mode: "normal", pid: process.pid, root: c.root,
    });
    c._send("queue:any/worker");
    const res = wait_for_messages({
      session_id: "agy:host", timeout: 0.5, include_queues: true, heartbeat_interval: 0, root: c.root,
    });
    assert.equal(res["status"], "timeout");
    const [records] = read_spool_since("agy:host", 0, c.root);
    assert.deepEqual(records, []);
  });

  test("test_claimed_task_result_emits_record_once", () => {
    c._send("queue:any/worker");
    const [got] = claim_queue_task(c.conn, { session_id: "opencode:w2", project: PROJ, now: c.now });
    assert.ok(got !== null);
    for (let i = 0; i < 2; i++) {
      reply_message(c.conn, { from_session: "opencode:w2", parent_msg_id: String(got!["id"]), kind: "task.result", body: "d", now: c.now, root: c.root });
    }
    assert.equal(c._compact_records("opencode:w2").length, 1);
  });

  test("test_idempotent_replay_with_compact", () => {
    const opts = {
      from_session: "pi:orch", to_target: "pi:w1", kind: "task.assign", subject: "s", body: "b",
      project: PROJ, compact: true, idempotency_key: "k1", now: c.now, root: c.root,
    };
    const a = send_message(c.conn, opts) as Dict;
    const b = send_message(c.conn, opts) as Dict;
    assert.equal(a["id"], b["id"]);
  });

  test("test_claude_queue_rejected", () => {
    const err = c._throwsFirewall(() => c._send("queue:claude/worker"), "COMPACT_UNSUPPORTED");
    assert.ok(String(err.message).includes("claude-headless"), err.message);
  });
});

describe("MigrationTests", () => {
  test("test_v3_db_gains_compact_after", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ab-compact-mig-"));
    try {
      const root = path.join(tmp, "bus");
      let conn = open_db(root);
      conn.exec("ALTER TABLE messages DROP COLUMN compact_after");
      conn.exec("PRAGMA user_version = 3");
      conn.close();
      conn = open_db(root);
      const cols = new Set((conn.prepare("PRAGMA table_info(messages)").all() as Row[]).map((r) => String(r["name"])));
      const ver = Number((conn.prepare("PRAGMA user_version").get() as Row)["user_version"]);
      conn.close();
      assert.ok(cols.has("compact_after"));
      assert.equal(ver, SCHEMA_VERSION);
      assert.ok(SCHEMA_VERSION >= 4);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// Node rewrite of the Python FAKE_CLAUDE fixture (same argv/stdin/marker/crash semantics).
const FAKE_CLAUDE = `#!/usr/bin/env node
const fs = require("fs");
const { DatabaseSync } = require("node:sqlite");
async function main() {
  const argv = process.argv.slice(2);
  const prompt = fs.readFileSync(0, "utf8");
  const log = process.env["FAKE_CLAUDE_LOG"];
  fs.appendFileSync(log, JSON.stringify({ argv, stdin: prompt, bridge: process.env["AGENT_BUS_BRIDGE"] ?? null }) + "\\n");
  const flag = argv.includes("--resume") ? "--resume" : "--session-id";
  const marker = log + ".sess-" + argv[argv.indexOf(flag) + 1];
  if (flag === "--resume" && !fs.existsSync(marker)) { process.stderr.write("No conversation found\\n"); process.exit(1); }
  if (flag === "--session-id" && fs.existsSync(marker)) { console.log(JSON.stringify({ result: "Session ID already in use", is_error: true, num_turns: 0 })); process.exit(1); }
  if (prompt.includes("EARLYCRASH")) process.exit(3);
  fs.appendFileSync(marker, "");
  if (prompt.includes("CRASH")) { process.stderr.write("boom\\n"); process.exit(3); }
  if (prompt.includes("SLOW")) await new Promise((r) => setTimeout(r, 1200));
  if (prompt.includes("CANCELME")) {
    const m = prompt.match(/id=(msg_\\S+)/);
    const db = new DatabaseSync(process.env["FAKE_BUS_DB"]);
    db.prepare("UPDATE messages SET state = 'cancelled' WHERE id = ?").run(m[1]);
    db.close();
  }
  let out;
  if (prompt.trim() === "/compact") out = { result: "", is_error: false, num_turns: 1 };
  else if (prompt.includes("FAIL")) out = { result: "model refused", is_error: true, num_turns: 1 };
  else if (prompt.includes("BIG")) out = { result: "x".repeat(20000), is_error: false, num_turns: 1 };
  else if (prompt.includes("MID")) out = { result: "y".repeat(6000), is_error: false, num_turns: 1 };
  else out = { result: "fake result", is_error: false, num_turns: 1 };
  console.log(JSON.stringify(out));
}
main();
`;

const HEADLESS_SID = "claude-headless:11111111-2222-3333-4444-555555555555";

class _HeadlessCase {
  tmp = "";
  base = "";
  root = "";
  conn!: DatabaseSync;
  log = "";
  cfg!: HeadlessConfig;
  _oldLog: string | undefined;
  _oldDb: string | undefined;

  setUp(): void {
    this.tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ab-headless-"));
    this.base = this.tmp;
    this.root = path.join(this.base, "bus");
    this.conn = open_db(this.root);
    this.log = path.join(this.base, "claude.log");
    const fake = path.join(this.base, "claude");
    fs.writeFileSync(fake, FAKE_CLAUDE, "utf8");
    fs.chmodSync(fake, 0o755);
    this._oldLog = process.env["FAKE_CLAUDE_LOG"];
    this._oldDb = process.env["FAKE_BUS_DB"];
    process.env["FAKE_CLAUDE_LOG"] = this.log;
    process.env["FAKE_BUS_DB"] = path.join(this.root, "bus.db");
    for (const sid of ["pi:orch", HEADLESS_SID]) {
      register_session(this.conn, {
        session_id: sid, project: PROJ, cwd: this.base, role: "worker",
        pid: process.pid, root: this.root,
      });
    }
    this.cfg = new HeadlessConfig({
      session_id: HEADLESS_SID, cwd: this.base, claude_bin: fake,
      timeout: 30, keepalive_secs: 0.2, root: this.root,
    });
  }
  tearDown(): void {
    if (this._oldLog === undefined) delete process.env["FAKE_CLAUDE_LOG"]; else process.env["FAKE_CLAUDE_LOG"] = this._oldLog;
    if (this._oldDb === undefined) delete process.env["FAKE_BUS_DB"]; else process.env["FAKE_BUS_DB"] = this._oldDb;
    try { this.conn.close(); } catch { /* ok */ }
    fs.rmSync(this.tmp, { recursive: true, force: true });
  }
  _assign(body: string, opts: { compact?: boolean; kind?: string } = {}): Row {
    const sent = send_message(this.conn, {
      from_session: "pi:orch", to_target: HEADLESS_SID, kind: opts.kind ?? "task.assign",
      subject: "Job", body, project: PROJ, compact: opts.compact ?? false, root: this.root,
    }) as Dict;
    return this.conn.prepare("SELECT * FROM messages WHERE id = ?").get(String(sent["id"])) as Row;
  }
  _calls(): Dict[] {
    if (!fs.existsSync(this.log)) return [];
    return fs.readFileSync(this.log, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as Dict);
  }
  _reply_to(msgId: string): Row | undefined {
    return this.conn.prepare("SELECT * FROM messages WHERE reply_to = ?").get(msgId) as Row | undefined;
  }
  _state(msgId: string): SQLOutputValue {
    return (this.conn.prepare("SELECT state FROM messages WHERE id = ?").get(msgId) as Row)["state"];
  }
}

describe("HeadlessWorkerTests", () => {
  let h: _HeadlessCase;
  beforeEach(() => { h = new _HeadlessCase(); h.setUp(); });
  afterEach(() => h.tearDown());

  test("test_task_then_compact_reuses_session", async () => {
    const first = h._assign("/etc/passwd please list files", { compact: true });
    const started = await handle_message(h.conn, h.cfg, first as Dict, { started: false });
    assert.equal(started, true);
    const second = h._assign("again");
    await handle_message(h.conn, h.cfg, second as Dict, { started });

    const calls = h._calls();
    assert.equal(calls.length, 3);
    const uuid = HEADLESS_SID.split(":")[1]!;
    const argv0 = calls[0]!["argv"] as string[];
    assert.equal(argv0[argv0.indexOf("--session-id") + 1], uuid);
    assert.ok(argv0.includes("bypassPermissions"));
    assert.equal(calls[0]!["bridge"], "1");
    const stdin0 = String(calls[0]!["stdin"]);
    assert.equal(stdin0.startsWith("/"), false, "body must never become a slash command");
    assert.ok(stdin0.includes("/etc/passwd please list files"));
    assert.equal(String(calls[1]!["stdin"]).trim(), "/compact");
    assert.ok((calls[1]!["argv"] as string[]).includes("--resume"));
    assert.ok((calls[2]!["argv"] as string[]).includes("--resume"));
    assert.equal((calls[2]!["stdin"] as string).trim() === "/compact", false);
    assert.ok(!calls.slice(2).map((cc) => String(cc["stdin"]).trim()).includes("/compact"));

    const reply = h._reply_to(String(first["id"]))!;
    assert.equal(reply["kind"], "task.result");
    assert.equal(reply["body"], "fake result");
  });

  test("test_query_gets_reply_kind", async () => {
    const msg = h._assign("what?", { kind: "query" });
    await handle_message(h.conn, h.cfg, msg as Dict, { started: false });
    assert.equal(h._reply_to(String(msg["id"]))!["kind"], "reply");
  });

  test("test_is_error_and_crash_become_blocker", async () => {
    for (const body of ["FAIL now", "CRASH now"]) {
      const msg = h._assign(body, { compact: true });
      await handle_message(h.conn, h.cfg, msg as Dict, { started: false });
      assert.equal(h._reply_to(String(msg["id"]))!["kind"], "blocker", body);
    }
    assert.ok(!h._calls().map((cc) => String(cc["stdin"]).trim()).includes("/compact"));
  });

  test("test_oversize_result_goes_to_artifact", async () => {
    const msg = h._assign("BIG output");
    await handle_message(h.conn, h.cfg, msg as Dict, { started: false });
    const reply = h._reply_to(String(msg["id"]))!;
    const artifacts = JSON.parse(String(reply["artifacts_json"])) as string[];
    assert.equal(artifacts.length, 1);
    assert.equal(fs.readFileSync(artifacts[0]!, "utf8").length, 20000);
    assert.equal(fs.statSync(artifacts[0]!).mode & 0o777, 0o600);
  });

  test("test_other_kinds_acked_without_running_claude", async () => {
    const sent = send_message(h.conn, {
      from_session: "pi:orch", to_target: HEADLESS_SID, kind: "notice",
      subject: "FYI", body: "hi", project: PROJ, root: h.root,
    }) as Dict;
    const msg = h.conn.prepare("SELECT * FROM messages WHERE id = ?").get(String(sent["id"])) as Row;
    const started = await handle_message(h.conn, h.cfg, msg as Dict, { started: false });
    assert.equal(started, false);
    assert.deepEqual(h._calls(), []);
    assert.equal(h._state(String(sent["id"])), "acked");
  });

  test("test_query_reply_uses_reply_size_limit", async () => {
    const msg = h._assign("MID output", { kind: "query" });
    await handle_message(h.conn, h.cfg, msg as Dict, { started: false });
    const reply = h._reply_to(String(msg["id"]))!;
    assert.equal(reply["kind"], "reply");
    assert.equal((JSON.parse(String(reply["artifacts_json"])) as string[]).length, 1);
  });

  test("test_crash_after_session_created_switches_to_resume", async () => {
    const started = await handle_message(h.conn, h.cfg, h._assign("CRASH now") as Dict, { started: false });
    assert.equal(started, true);
    const msg = h._assign("again");
    await handle_message(h.conn, h.cfg, msg as Dict, { started });
    assert.ok((h._calls().at(-1)!["argv"] as string[]).includes("--resume"));
    assert.equal(h._reply_to(String(msg["id"]))!["kind"], "task.result");
  });

  test("test_missing_session_on_resume_falls_back_to_session_id", async () => {
    const started = await handle_message(h.conn, h.cfg, h._assign("EARLYCRASH") as Dict, { started: false });
    const msg = h._assign("again");
    await handle_message(h.conn, h.cfg, msg as Dict, { started });
    const flags = h._calls().map((cc) => ((cc["argv"] as string[]).includes("--resume") ? "--resume" : "--session-id"));
    assert.deepEqual(flags, ["--session-id", "--resume", "--session-id"]);
    assert.equal(h._reply_to(String(msg["id"]))!["kind"], "task.result");
  });

  test("test_keepalive_heartbeats_and_renews_claim_during_long_run", async () => {
    send_message(h.conn, {
      from_session: "pi:orch", to_target: "queue:claude-headless/worker", kind: "task.assign",
      subject: "Job", body: "SLOW work", project: PROJ, root: h.root,
    });
    const [claimed] = claim_queue_task(h.conn, { session_id: HEADLESS_SID, project: PROJ });
    assert.ok(claimed !== null);
    h.conn.prepare("UPDATE sessions SET last_seen = 1 WHERE session_id = ?").run(HEADLESS_SID);
    h.conn.prepare("UPDATE messages SET claim_expires_at = 1 WHERE id = ?").run(String(claimed!["id"]));
    await handle_message(h.conn, h.cfg, claimed as Dict, { started: false });
    const row = h.conn.prepare("SELECT last_seen FROM sessions WHERE session_id = ?").get(HEADLESS_SID) as Row;
    assert.ok(Number(row["last_seen"]) > 1);
    const exp = (h.conn.prepare("SELECT claim_expires_at FROM messages WHERE id = ?").get(String(claimed!["id"])) as Row)["claim_expires_at"];
    assert.ok(Number(exp) > Math.floor(Date.now() / 1000));
    assert.equal(h._reply_to(String(claimed!["id"]))!["kind"], "task.result");
  });

  test("test_timeout_becomes_blocker", async () => {
    const cfg = new HeadlessConfig({
      session_id: h.cfg.session_id, cwd: h.cfg.cwd, claude_bin: h.cfg.claude_bin,
      permission_mode: h.cfg.permission_mode, timeout: 0.5, keepalive_secs: h.cfg.keepalive_secs,
      extra_args: h.cfg.extra_args, root: h.cfg.root,
    });
    const msg = h._assign("SLOW work");
    await handle_message(h.conn, cfg, msg as Dict, { started: false });
    const reply = h._reply_to(String(msg["id"]))!;
    assert.equal(reply["kind"], "blocker");
    assert.ok(String(reply["body"]).includes("timed out"), String(reply["body"]));
  });

  test("test_cancelled_task_does_not_stop_batch", async () => {
    const first = h._assign("CANCELME");
    const second = h._assign("next");
    await run_once(h.conn, h.cfg, { started: false, timeout: 5 });
    assert.equal(h._reply_to(String(first["id"])), undefined);
    assert.equal(h._reply_to(String(second["id"]))!["kind"], "task.result");
  });

  test(
    "test_interrupt_requeues_unprocessed_batch",
    { skip: "Python mock.patch of module-internal handle_message (side_effect=SystemExit) has no TS equivalent: run_once calls the module-local binding with no injection seam in HeadlessConfig, and ESM imports are immutable." },
    async () => { /* skipped: see reason above */ },
  );

  test("test_board_task_is_not_executed", async () => {
    const msg = { ...(h._assign("rm -rf") as Dict), visibility: "board" };
    await handle_message(h.conn, h.cfg, msg, { started: false });
    assert.deepEqual(h._calls(), []);
  });

  test("test_no_self_spool_record_for_headless", async () => {
    await handle_message(h.conn, h.cfg, h._assign("work", { compact: true }) as Dict, { started: false });
    const [records] = read_spool_since(HEADLESS_SID, 0, h.root);
    assert.equal(records.filter((r) => r["post_action"] === "compact").length, 0);
  });

  test("test_invalid_session_uuid_rejected", async () => {
    await assert.rejects(
      run_worker({
        session_uuid: "--dangerous", cwd: ".", project: PROJ, alias: null, role: "worker",
        claude_bin: "claude", permission_mode: "default", timeout: 1, queues: false, extra_args: [], root: h.root,
      }),
      /--session-uuid must be a UUID/,
    );
  });

  test("test_run_once_processes_waiting_task", async () => {
    const msg = h._assign("hello");
    const started = await run_once(h.conn, h.cfg, { started: false, timeout: 5 });
    assert.equal(started, true);
    assert.equal(h._reply_to(String(msg["id"]))!["kind"], "task.result");
  });
});

describe("ClaudeHookBridgeTests", () => {
  function runHook(tmp: string, bridge: boolean, sid: string): void {
    const shimDir = path.join(tmp, "shim");
    fs.mkdirSync(shimDir, { recursive: true });
    const shim = path.join(shimDir, "agent-bus");
    fs.writeFileSync(shim, `#!/bin/sh\nexec ${process.execPath} ${CLI_PATH} "$@"\n`, "utf8");
    fs.chmodSync(shim, 0o755);
    fs.mkdirSync(path.join(tmp, "home"), { recursive: true });
    const env: NodeJS.ProcessEnv = {
      ...process.env, AGENT_BUS_DIR: path.join(tmp, "bus"), HOME: path.join(tmp, "home"),
      PATH: `${shimDir}:${process.env["PATH"] ?? ""}`,
    };
    delete env["AGENT_BUS_BRIDGE"];
    if (bridge) env["AGENT_BUS_BRIDGE"] = "1";
    const proc = spawnSync(process.execPath, [CLAUDE_HOOK, "session_start"], {
      input: JSON.stringify({ session_id: sid, cwd: tmp }),
      encoding: "utf8", env, timeout: 30000,
    });
    assert.equal(proc.status, 0, String(proc.stderr));
    assert.deepEqual(JSON.parse(String(proc.stdout)), {});
  }
  function registered(tmp: string, sid: string): boolean {
    const db = path.join(tmp, "bus", "bus.db");
    if (!fs.existsSync(db)) return false;
    const conn = new DatabaseSync(db);
    try {
      return conn.prepare("SELECT 1 AS one FROM sessions WHERE session_id = ?").get(sid) !== undefined;
    } finally {
      conn.close();
    }
  }

  test("test_bridge_env_skips_registration", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ab-hook-"));
    try {
      runHook(tmp, false, "plain");
      assert.equal(registered(tmp, "claude:plain"), true, "control: hook registers without bridge");
      runHook(tmp, true, "bridged");
      assert.equal(registered(tmp, "claude:bridged"), false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("AutoCompactTests", () => {
  let c: _BusCase;
  beforeEach(() => { c = new _BusCase(); c.setUp(); });
  afterEach(() => c.tearDown());

  function enable(sid: string): void {
    register_session(c.conn, {
      session_id: sid, project: PROJ, cwd: c.root, role: "worker",
      alias: sid.split(":")[1] ?? sid, listen_mode: "normal", pid: process.pid,
      now: c.now, auto_compact: true, root: c.root,
    });
  }

  test("test_auto_compact_result_without_task_flag_emits_record", () => {
    enable("pi:w1");
    const task = c._send("pi:w1", { compact: false });
    reply_message(c.conn, { from_session: "pi:w1", parent_msg_id: String(task["id"]), kind: "task.result", body: "done", now: c.now, root: c.root });
    const recs = c._compact_records("pi:w1");
    assert.equal(recs.length, 1);
    assert.equal(recs[0]!["parent_id"], task["id"]);
  });

  test("test_auto_compact_dedupes_repeat_replies", () => {
    enable("pi:w1");
    const task = c._send("pi:w1", { compact: false });
    for (let i = 0; i < 2; i++) {
      reply_message(c.conn, { from_session: "pi:w1", parent_msg_id: String(task["id"]), kind: "task.result", body: "done", now: c.now, root: c.root });
    }
    assert.equal(c._compact_records("pi:w1").length, 1);
  });

  test("test_unsupported_harness_rejects_auto_compact", () => {
    c._throwsFirewall(() => enable("agy:w3"), "COMPACT_UNSUPPORTED");
    c._throwsFirewall(() => enable("claude:w4"), "COMPACT_UNSUPPORTED");
  });

  test("test_listen_toggle_preserves_and_clears", () => {
    enable("pi:w1");
    set_listen_mode(c.conn, { session_id: "pi:w1", listen_mode: "normal", root: c.root });
    let row = c.conn.prepare("SELECT auto_compact FROM sessions WHERE session_id = 'pi:w1'").get() as Row;
    assert.equal(Number(row["auto_compact"]), 1);
    set_listen_mode(c.conn, { session_id: "pi:w1", listen_mode: "normal", auto_compact: false, root: c.root });
    row = c.conn.prepare("SELECT auto_compact FROM sessions WHERE session_id = 'pi:w1'").get() as Row;
    assert.equal(Number(row["auto_compact"]), 0);
    c._throwsFirewall(() => set_listen_mode(c.conn, { session_id: "agy:w3", listen_mode: "normal", auto_compact: true, root: c.root }), "COMPACT_UNSUPPORTED");
  });

  test("test_reregister_without_flag_preserves", () => {
    enable("pi:w1");
    register_session(c.conn, {
      session_id: "pi:w1", project: PROJ, cwd: c.root, role: "worker",
      alias: "w1", listen_mode: "normal", pid: process.pid, now: c.now, root: c.root,
    });
    const row = c.conn.prepare("SELECT auto_compact FROM sessions WHERE session_id = 'pi:w1'").get() as Row;
    assert.equal(Number(row["auto_compact"]), 1);
  });
});
