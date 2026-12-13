/** Tests for direct-routing guards: self-reply, offline fail-fast, notice priority.
 * Mechanical 1:1 port of tests/test_direct_routing_guards.py to node:test.
 * Adaptations: assertRaises(FirewallError)+.code -> _throwsFirewall(.code);
 * subprocess.Popen dead pid -> spawnSync-less spawn("node",["-e","setTimeout(...)"]) child killed
 * then pid reused as dead-pid registrant (same intent as Python sleeper);
 * kwargs -> options objects. */

import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import type { DatabaseSync } from "node:sqlite";
import type { SQLOutputValue } from "node:sqlite";

import { open_db } from "../src/db.ts";
import { FirewallError, default_priority_for_kind } from "../src/firewall.ts";
import { claim_leader } from "../src/leader.ts";
import { fetch_inbox, post_board_message, register_session, reply_message, send_message } from "../src/messaging.ts";

const PROJ = "proj-guard";
type Row = Record<string, SQLOutputValue>;
type Dict = Record<string, unknown>;

class DirectRoutingGuardsTests {
  tmp = "";
  root = "";
  conn!: DatabaseSync;
  now = 1_700_000_000;

  setUp(): void {
    this.tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ab-guard-"));
    this.root = path.join(this.tmp, "bus");
    this.conn = open_db(this.root);
    this.now = 1_700_000_000;
  }
  tearDown(): void {
    try { this.conn.close(); } catch { /* ok */ }
    fs.rmSync(this.tmp, { recursive: true, force: true });
  }
  _reg(sid: string, alias: string | null = null, pid: number | null = null): void {
    register_session(this.conn, {
      session_id: sid, project: PROJ, cwd: this.root,
      alias, pid: pid ?? process.pid, now: this.now, root: this.root,
    });
  }
  _set_status(sid: string, status: string): void {
    this.conn.prepare("UPDATE sessions SET status = ? WHERE session_id = ?").run(status, sid);
  }
  _throwsFirewall(fn: () => unknown, code: string): FirewallError {
    let caught: unknown = null;
    try { fn(); } catch (e) { caught = e; }
    assert.ok(caught instanceof FirewallError, String(caught));
    assert.equal((caught as FirewallError).code, code);
    return caught as FirewallError;
  }
  _count(): number {
    return Number((this.conn.prepare("SELECT COUNT(*) AS n FROM messages").get() as Row)["n"]);
  }
}

function spawnSleeper(): ChildProcess {
  return spawn(process.execPath, ["-e", "setTimeout(()=>{},30000)"], { stdio: "ignore" });
}
async function killChild(child: ChildProcess): Promise<void> {
  if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) child.kill();
  await new Promise<void>((r) => { child.once("exit", () => r()); if (child.exitCode !== null || child.signalCode !== null) r(); });
}

describe("DirectRoutingGuardsTests", () => {
  let c: DirectRoutingGuardsTests;
  beforeEach(() => { c = new DirectRoutingGuardsTests(); c.setUp(); });
  afterEach(() => c.tearDown());

  test("test_notice_default_priority_is_target_aware", () => {
    assert.equal(default_priority_for_kind("notice", "direct"), "normal");
    assert.equal(default_priority_for_kind("notice", "alias"), "normal");
    assert.equal(default_priority_for_kind("notice", "board"), "low");
    assert.equal(default_priority_for_kind("notice", "project"), "low");
    assert.equal(default_priority_for_kind("notice"), "low");
  });

  test("test_direct_notice_send_defaults_normal", () => {
    c._reg("agy:orch"); c._reg("pi:dep1");
    const sent = send_message(c.conn, {
      from_session: "agy:orch", to_target: "pi:dep1", kind: "notice",
      subject: "Postgres restored", body: "localhost:5433 is back",
      project: PROJ, now: c.now, root: c.root,
    });
    assert.equal(sent["priority"], "normal");
  });

  test("test_project_notice_stays_low", () => {
    c._reg("agy:orch"); c._reg("pi:dep1");
    const sent = send_message(c.conn, {
      from_session: "agy:orch", to_target: `project:${PROJ}`, kind: "notice",
      subject: "FYI", body: "heads up", project: PROJ, now: c.now, root: c.root,
    });
    const ids = (sent["message_ids"] as string[]) ?? [];
    assert.ok(ids.length > 0);
    const marks = ids.map(() => "?").join(",");
    const rows = c.conn.prepare(`SELECT priority FROM messages WHERE id IN (${marks})`).all(...ids) as Row[];
    assert.ok(rows.every((r) => r["priority"] === "low"));
  });

  test("test_followup_reply_to_own_assign_routes_to_counterparty", () => {
    c._reg("agy:orch"); c._reg("pi:dep1");
    const task = send_message(c.conn, {
      from_session: "agy:orch", to_target: "pi:dep1", kind: "task.assign",
      subject: "Do it", body: "work", project: PROJ, now: c.now, root: c.root,
    });
    const follow = reply_message(c.conn, {
      from_session: "agy:orch", parent_msg_id: task["id"] as string,
      kind: "query", body: "status?", now: c.now, root: c.root,
    });
    assert.equal(follow["resolved_to"], "pi:dep1");
    assert.equal(follow["thread_id"], task["thread_id"]);
  });

  test("test_self_reply_fails_unless_allow_self", () => {
    c._reg("agy:orch"); c._reg("pi:dep1");
    const task = send_message(c.conn, {
      from_session: "agy:orch", to_target: "pi:dep1", kind: "task.assign",
      subject: "Do it", body: "work", project: PROJ, now: c.now, root: c.root,
    });
    c._throwsFirewall(() => reply_message(c.conn, {
      from_session: "agy:orch", parent_msg_id: task["id"] as string,
      kind: "reply", body: "note", to_target: "agy:orch", now: c.now, root: c.root,
    }), "SELF_REPLY");

    c.conn.prepare("UPDATE messages SET resolved_to = 'agy:orch', to_target = 'agy:orch' WHERE id = ?").run(task["id"] as string);
    c._throwsFirewall(() => reply_message(c.conn, {
      from_session: "agy:orch", parent_msg_id: task["id"] as string,
      kind: "reply", body: "note", now: c.now, root: c.root,
    }), "SELF_REPLY");

    const ok = reply_message(c.conn, {
      from_session: "agy:orch", parent_msg_id: task["id"] as string,
      kind: "reply", body: "note to self", allow_self: true, now: c.now, root: c.root,
    });
    assert.equal(ok["resolved_to"], "agy:orch");
  });

  test("test_send_to_offline_fails_fast_unless_allow_offline", () => {
    c._reg("agy:orch"); c._reg("claude:rev1");
    c._set_status("claude:rev1", "offline");
    const before = c._count();
    const err = c._throwsFirewall(() => send_message(c.conn, {
      from_session: "agy:orch", to_target: "claude:rev1", kind: "query",
      subject: "Round 2", body: "please review", project: PROJ, now: c.now, root: c.root,
    }), "RECIPIENT_OFFLINE");
    assert.ok(err.message.includes("claude:rev1"), err.message);
    assert.equal(c._count(), before);

    const queued = send_message(c.conn, {
      from_session: "agy:orch", to_target: "claude:rev1", kind: "query",
      subject: "Round 2", body: "please review", allow_offline: true,
      project: PROJ, now: c.now, root: c.root,
    });
    assert.equal(queued["resolved_to"], "claude:rev1");
  });

  test("test_send_to_stopped_alias_fails_fast_unless_allow_offline", () => {
    c._reg("agy:orch"); c._reg("pi:dep1", "dep1");
    c._set_status("pi:dep1", "stopped");
    const before = c._count();
    c._throwsFirewall(() => send_message(c.conn, {
      from_session: "agy:orch", to_target: "@dep1", kind: "query",
      subject: "s", body: "b", project: PROJ, now: c.now, root: c.root,
    }), "RECIPIENT_OFFLINE");
    assert.equal(c._count(), before);

    const queued = send_message(c.conn, {
      from_session: "agy:orch", to_target: "@dep1", kind: "query",
      subject: "s", body: "b", allow_offline: true, project: PROJ, now: c.now, root: c.root,
    });
    assert.equal(queued["resolved_to"], "pi:dep1");
  });

  test("test_reply_to_own_unclaimed_queue_message_is_self_reply", () => {
    c._reg("agy:orch");
    const queued = send_message(c.conn, {
      from_session: "agy:orch", to_target: "queue:any/worker", kind: "task.assign",
      subject: "work", body: "b", project: PROJ, now: c.now, root: c.root,
    });
    const row = c.conn.prepare("SELECT resolved_to FROM messages WHERE id = ?").get(queued["id"] as string) as Row;
    assert.equal(row["resolved_to"], null);
    const before = c._count();
    c._throwsFirewall(() => reply_message(c.conn, {
      from_session: "agy:orch", parent_msg_id: queued["id"] as string,
      kind: "query", body: "anyone?", now: c.now, root: c.root,
    }), "SELF_REPLY");
    assert.equal(c._count(), before);
  });

  test("test_reply_to_offline_sender_fails_fast", () => {
    c._reg("agy:orch"); c._reg("claude:rev1");
    const ping = send_message(c.conn, {
      from_session: "claude:rev1", to_target: "agy:orch", kind: "query",
      subject: "review?", body: "look", project: PROJ, now: c.now, root: c.root,
    });
    c._set_status("claude:rev1", "offline");
    c._throwsFirewall(() => reply_message(c.conn, {
      from_session: "agy:orch", parent_msg_id: ping["id"] as string,
      kind: "reply", body: "Round 2", now: c.now, root: c.root,
    }), "RECIPIENT_OFFLINE");
  });

  test("test_dead_pid_recipient_fails_fast", async () => {
    c._reg("agy:orch");
    const child = spawnSleeper();
    try {
      assert.ok(child.pid !== undefined);
      c._reg("pi:dep1", null, child.pid);
      child.kill();
      await new Promise<void>((r) => child.once("exit", () => r()));
      c._throwsFirewall(() => send_message(c.conn, {
        from_session: "agy:orch", to_target: "pi:dep1", kind: "query",
        subject: "s", body: "b", project: PROJ, now: c.now, root: c.root,
      }), "RECIPIENT_OFFLINE");
    } finally {
      await killChild(child);
    }
  });

  test("test_task_result_reroutes_to_live_leader", () => {
    c._reg("pi:master-1", null, process.pid);
    c._reg("pi:standby-2", null, process.pid);
    c._reg("claude:worker-1", null, process.pid);
    claim_leader(c.conn, { session_id: "pi:standby-2", project: PROJ, ttl: 120, now: c.now, root: c.root });
    const task = send_message(c.conn, {
      from_session: "pi:master-1", to_target: "claude:worker-1", kind: "task.assign",
      subject: "Fix", body: "work", project: PROJ, now: c.now, root: c.root,
    });
    c._set_status("pi:master-1", "offline");
    const rep = reply_message(c.conn, {
      from_session: "claude:worker-1", parent_msg_id: task["id"] as string,
      kind: "task.result", body: "STATUS: done", now: c.now, root: c.root,
    });
    assert.equal(rep["resolved_to"], "pi:standby-2");
    assert.ok(String(rep["body"]).includes("auto-routed"), String(rep["body"]));
    const [inbox] = fetch_inbox(c.conn, { session_id: "pi:standby-2" });
    assert.ok(inbox.some((m) => m["id"] === rep["id"]));
  });

  test("test_board_reply_unaffected_by_guards", () => {
    c._reg("agy:orch"); c._reg("pi:dep1");
    const post = post_board_message(c.conn, {
      from_session: "pi:dep1", subject: "FYI", body: "standup notes",
      project: PROJ, kind: "notice", now: c.now, root: c.root,
    });
    const rep = reply_message(c.conn, {
      from_session: "agy:orch", parent_msg_id: post["id"] as string,
      kind: "reply", body: "ack", now: c.now, root: c.root,
    });
    assert.equal(rep["to_target"], `board:${PROJ}`);
  });
});
