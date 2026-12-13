/** Portable Context Packs (--fork), resumable stopped slots, AGY mid-turn Stop wake.
 * Mechanical 1:1 port of tests/test_context_and_resume.py to node:test.
 * Adaptations: tempfile.TemporaryDirectory -> fs.mkdtempSync under os.tmpdir();
 * stage_artifact bytes -> TextEncoder().encode(...); stat.S_IMODE(mode) ->
 * (lstat().mode & 0o7777); os.chmod -> fs.chmodSync; Python `with self.conn:`
 * transaction around reap_stale -> immediate_tx(conn, () => reap_stale(...));
 * time.time() -> Math.floor(Date.now()/1000). The Python module also imports
 * create_worktree without using it — dropped, no behavioural loss. */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import type { DatabaseSync } from "node:sqlite";

import {
  create_context_pack,
  get_context_pack,
  list_context_packs,
  resolve_fork_pack,
} from "../src/context_packs.ts";
import { immediate_tx, open_db } from "../src/db.ts";
import { FirewallError, stage_artifact } from "../src/firewall.ts";
import { reap_stale } from "../src/liveness.ts";
import {
  deregister_session,
  fetch_inbox,
  post_board_message,
  register_session,
  send_message,
} from "../src/messaging.ts";

type Row = Record<string, unknown>;

function simode(p: string): number {
  return fs.lstatSync(p).mode & 0o7777; // Python stat.S_IMODE(...)
}

class _Case {
  tmp = "";
  root = "";
  conn!: DatabaseSync;

  setUp(): void {
    this.tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ab-context-"));
    this.root = path.join(this.tmp, "bus");
    this.conn = open_db(this.root);
  }

  tearDown(): void {
    try { this.conn.close(); } catch { /* already closed */ }
    fs.rmSync(this.tmp, { recursive: true, force: true });
  }
}

describe("ContextAndResumeTests", () => {
  let c: _Case;
  beforeEach(() => { c = new _Case(); c.setUp(); });
  afterEach(() => c.tearDown());

  test("test_context_pack_creation_limits_readonly_and_fork_resolution", () => {
    const proj = "proj-c";
    const base = { project: proj, cwd: c.root, pid: process.pid, root: c.root };
    register_session(c.conn, { ...base, session_id: "pi:res", alias: "researcher" });
    register_session(c.conn, { ...base, session_id: "claude:w1", alias: "worker-1" });

    // Oversized summary > 8192 rejected
    assert.throws(
      () =>
        create_context_pack(c.conn, {
          creator_session: "pi:res",
          name: "too-big",
          summary: "s".repeat(8193),
          project: proj,
          root: c.root,
        }),
      (e: unknown) => {
        assert.ok(e instanceof FirewallError, String(e));
        assert.equal((e as FirewallError).code, "BODY_TOO_LARGE");
        return true;
      },
    );

    // Staged artifact inside bus_root is hardlinked; external workspace file is copied (perms intact!)
    const staged = stage_artifact("notes.md", new TextEncoder().encode("# Notes\nKey seam is db.py\n"), c.root);
    const wsFile = path.join(c.tmp, "workspace_file.py");
    fs.writeFileSync(wsFile, "print('ok')\n", "utf8");
    fs.chmodSync(wsFile, 0o644);

    const pack = create_context_pack(c.conn, {
      creator_session: "pi:res",
      name: "auth-findings",
      summary: "Use SQLite BEGIN IMMEDIATE + epoch fencing.",
      project: proj,
      files: ["src/agent_bus/db.py"],
      artifacts: [staged, wsFile],
      root: c.root,
    });
    assert.equal((pack["artifacts"] as unknown[]).length, 2);
    for (const bundled of pack["artifacts"] as string[]) {
      assert.equal(simode(bundled), 0o400);
    }
    // External workspace file retained writable 0o644!
    assert.equal(simode(wsFile), 0o644);

    assert.equal(get_context_pack(c.conn, pack["id"] as string)["name"], "auth-findings");
    assert.equal(list_context_packs(c.conn, { project: proj }).length, 1);
    assert.equal(
      resolve_fork_pack(c.conn, { fork_ref: "@researcher", project: proj })["id"],
      pack["id"],
    );

    const sent = send_message(c.conn, {
      from_session: "pi:res",
      to_target: "@worker-1",
      kind: "task.assign",
      subject: "Implement from pack",
      body: "Follow attached Context Pack.",
      project: proj,
      fork_ref: "@researcher",
      root: c.root,
    });
    assert.equal(sent["context_pack_id"], pack["id"]);
    assert.equal((sent["artifacts"] as unknown[]).length, 2);
  });

  test("test_stopped_slot_preservation_reclamation_and_purge", () => {
    const now = Math.floor(Date.now() / 1000);
    const proj = "proj-r";
    const base = { project: proj, cwd: c.root, pid: process.pid, root: c.root };
    register_session(c.conn, { ...base, session_id: "pi:orch", alias: "orch", now });
    register_session(c.conn, { ...base, session_id: "claude:old-1", alias: "worker-1", resume_ttl: 600, now });
    const pack = create_context_pack(c.conn, {
      creator_session: "claude:old-1",
      name: "wip",
      summary: "Halfway through API handler",
      project: proj,
      now,
      root: c.root,
    });
    // Deregister without --purge keeps stopped slot
    deregister_session(c.conn, { session_id: "claude:old-1", now: now + 5 });

    // Board mention sent while worker-1 is stopped queues cleanly
    const post = post_board_message(c.conn, {
      from_session: "pi:orch",
      subject: "Resume notice",
      body: "@worker-1 please finish endpoint",
      project: proj,
      now: now + 10,
      root: c.root,
    });

    // Restarted session reclaims @worker-1 slot and receives resume_brief
    const resumed = register_session(c.conn, {
      ...base, session_id: "claude:new-2", alias: "worker-1", now: now + 20,
    });
    const brief = resumed["resume_brief"] as Row;
    assert.ok(brief !== null && brief !== undefined);
    assert.equal(brief["reclaimed_from"], "claude:old-1");
    assert.equal(brief["migrated_mention_count"], 1);
    assert.equal((brief["latest_context_pack"] as Row)["id"], pack["id"]);

    const [msgs] = fetch_inbox(c.conn, { session_id: "claude:new-2", now: now + 20 });
    assert.deepEqual((msgs as Row[]).map((m) => m["id"]), [post["id"]]);

    // Purge releases alias immediately; resume_ttl expiry releases stopped slot
    deregister_session(c.conn, { session_id: "claude:new-2", purge: true, now: now + 30 });
    const rowAfter = c.conn
      .prepare("SELECT status, alias FROM sessions WHERE session_id = 'claude:new-2'")
      .get() as Row;
    assert.equal(rowAfter["status"], "offline");
    assert.equal(rowAfter["alias"], null);

    // Stopped slot expires when resume_ttl elapses
    register_session(c.conn, {
      ...base, session_id: "agy:exp-1", alias: "temp-slot", resume_ttl: 10, now: now + 40,
    });
    deregister_session(c.conn, { session_id: "agy:exp-1", now: now + 41 });
    immediate_tx(c.conn, () => {
      reap_stale(c.conn, now + 100);
    });
    const expRow = c.conn
      .prepare("SELECT status, alias FROM sessions WHERE session_id = 'agy:exp-1'")
      .get() as Row;
    assert.equal(expRow["status"], "offline");
    assert.equal(expRow["alias"], null);
  });
});
