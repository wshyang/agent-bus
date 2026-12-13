/** Per-project master election, PID+TTL failover, epoch fencing, orphan adoption.
 * Mechanical 1:1 port of tests/test_leader_failover.py to node:test.
 * Adaptations: Python `subprocess.Popen([sys.executable, "-c", "sleep(60)"])`
 * sleeper -> spawn("sleep", ["60"]) (house pattern, see test_peer_trust.ts);
 * child.terminate()/wait(timeout=5) -> SIGTERM + bounded poll `waitFor` on the
 * child `exit` event with the same 5000ms deadline; time.time() -> Math.floor(
 * Date.now()/1000). */

import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import type { DatabaseSync } from "node:sqlite";

import { open_db } from "../src/db.ts";
import {
  checkpoint_leader,
  claim_leader,
  get_leader_status,
  LeaderConflictError,
  StaleEpochError,
} from "../src/leader.ts";
import { acquire_leases, list_leases } from "../src/leases.ts";
import { fetch_inbox, register_session, reply_message, send_message } from "../src/messaging.ts";

type Row = Record<string, unknown>;

/** Bounded poll (mirrors Python `child.wait(timeout=5)` deadlines). */
async function waitFor(pred: () => boolean, timeoutMs = 5000, intervalMs = 10): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  if (!pred()) throw new Error(`waitFor: deadline ${timeoutMs}ms exceeded`);
}

function spawnSleeper(): { child: ChildProcess; exited: () => boolean } {
  const child = spawn("sleep", ["60"], { stdio: "ignore" });
  let done = false;
  child.once("exit", () => {
    done = true;
  });
  return { child, exited: () => done };
}

async function terminateAndWait(child: ChildProcess, exited: () => boolean): Promise<void> {
  child.kill("SIGTERM"); // Python child.terminate()
  await waitFor(exited, 5000); // Python child.wait(timeout=5)
}

class _Case {
  tmp = "";
  root = "";
  conn!: DatabaseSync;

  setUp(): void {
    this.tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ab-leader-"));
    this.root = path.join(this.tmp, "bus");
    this.conn = open_db(this.root);
  }

  tearDown(): void {
    try { this.conn.close(); } catch { /* already closed */ }
    fs.rmSync(this.tmp, { recursive: true, force: true });
  }
}

describe("LeaderFailoverTests", () => {
  let c: _Case;
  beforeEach(() => { c = new _Case(); c.setUp(); });
  afterEach(() => c.tearDown());

  test("test_dead_pid_instant_failover_orphan_adoption_and_fencing", async () => {
    // Spawn a real sleeper child process to stand in for master orchestrator M1.
    const { child, exited } = spawnSleeper();
    try {
      assert.ok(typeof child.pid === "number", "sleeper pid");
      const proj = "proj-z";
      register_session(c.conn, {
        session_id: "pi:master-1", project: proj, cwd: c.root,
        role: "orchestrator", mode: "orchestrator", pid: child.pid, root: c.root,
      });
      register_session(c.conn, {
        session_id: "opencode:standby-2", project: proj, cwd: c.root,
        role: "orchestrator", mode: "orchestrator", pid: process.pid, root: c.root,
      });
      register_session(c.conn, {
        session_id: "claude:worker-1", project: proj, cwd: c.root,
        role: "worker", mode: "subagent-host", pid: process.pid, root: c.root,
      });

      const c1 = claim_leader(c.conn, { session_id: "pi:master-1", project: proj, ttl: 120, root: c.root });
      assert.equal(c1["epoch"], 1);
      assert.equal(c1["takeover"], false);

      const ledgerFile = path.join(c.root, "ledger.md");
      fs.writeFileSync(ledgerFile, "# Ledger\nL1 running\n", "utf8");
      checkpoint_leader(c.conn, {
        session_id: "pi:master-1",
        project: proj,
        ledger_path: ledgerFile,
        summary: "L1 dispatched to claude:worker-1",
        epoch: 1,
      });

      // Live master blocks standby takeover.
      assert.throws(
        () => claim_leader(c.conn, { session_id: "opencode:standby-2", project: proj, ttl: 120, root: c.root }),
        LeaderConflictError,
      );

      // Worker holds an active lease and sends a decision.needed to master-1.
      acquire_leases(c.conn, { session_id: "claude:worker-1", project: proj, globs: ["src/auth/**"] });
      const task = send_message(c.conn, {
        from_session: "pi:master-1",
        to_target: "claude:worker-1",
        kind: "task.assign",
        subject: "Fix auth",
        body: "Implement CAS check",
        project: proj,
        leader_epoch: 1,
        root: c.root,
      });
      const esc = send_message(c.conn, {
        from_session: "claude:worker-1",
        to_target: "pi:master-1",
        kind: "decision.needed",
        subject: "Need owner decision on 409 payload",
        body: "Option A vs Option B",
        project: proj,
        root: c.root,
      });

      // Kill master-1 process -> instant dead-PID detection even though TTL=120s hasn't expired.
      await terminateAndWait(child, exited);

      const c2 = claim_leader(c.conn, { session_id: "opencode:standby-2", project: proj, ttl: 120, root: c.root });
      assert.equal(c2["takeover"], true);
      assert.equal(c2["epoch"], 2);
      assert.equal(c2["previous_holder"], "pi:master-1");
      assert.equal(c2["previous_reason"], "dead_pid");
      assert.equal(c2["checkpoint_path"], fs.realpathSync(ledgerFile));
      assert.deepEqual(
        (c2["adopted_messages"] as Row[]).map((m) => m["id"]),
        [esc["id"]],
      );
      // Active worker lease survived intact!
      assert.equal((c2["active_worker_leases"] as unknown[]).length, 1);
      assert.equal((c2["active_worker_leases"] as Row[])[0]["holder_session_id"], "claude:worker-1");
      assert.equal(list_leases(c.conn, { project: proj }).length, 1);
      // Worker received urgent leader.changed broadcast.
      assert.ok((c2["notified_sessions"] as string[]).includes("claude:worker-1"));
      const [wMsgs] = fetch_inbox(c.conn, { session_id: "claude:worker-1", urgent_only: true });
      assert.ok((wMsgs as Row[]).some((m) => m["kind"] === "leader.changed"));

      // New master has the adopted decision.needed in its own inbox.
      const [m2Msgs] = fetch_inbox(c.conn, { session_id: "opencode:standby-2" });
      assert.ok((m2Msgs as Row[]).some((m) => m["id"] === esc["id"]));

      // Fencing: if zombie master-1 wakes up and tries epoch=1 dispatch or lease -> STALE_EPOCH!
      assert.throws(
        () =>
          send_message(c.conn, {
            from_session: "pi:master-1",
            to_target: "claude:worker-1",
            kind: "task.assign",
            subject: "Zombie task",
            body: "Should fail",
            project: proj,
            leader_epoch: 1,
            root: c.root,
          }),
        StaleEpochError,
      );
      assert.throws(
        () =>
          acquire_leases(c.conn, {
            session_id: "pi:master-1",
            project: proj,
            globs: ["src/other/**"],
            leader_epoch: 1,
          }),
        StaleEpochError,
      );

      // Worker replying to dead master's original task auto-routes to live master (standby-2).
      const rep = reply_message(c.conn, {
        from_session: "claude:worker-1",
        parent_msg_id: task["id"] as string,
        kind: "task.result",
        body: "STATUS: done",
        root: c.root,
      });
      assert.equal(rep["resolved_to"], "opencode:standby-2");
      assert.ok((rep["body"] as string).includes("auto-routed"));
    } finally {
      if (!exited()) {
        child.kill("SIGKILL"); // Python child.kill()
        await waitFor(exited, 5000); // Python child.wait(timeout=5)
      }
    }
  });

  test("test_ttl_expiry_pid_reuse_and_human_transfer", () => {
    const now = Math.floor(Date.now() / 1000);
    const proj = "proj-t";
    const regOpts = { project: proj, cwd: c.root, role: "orchestrator", mode: "orchestrator", pid: process.pid, now, root: c.root };
    register_session(c.conn, { ...regOpts, session_id: "pi:m1" });
    register_session(c.conn, { ...regOpts, session_id: "agy:m2" });

    claim_leader(c.conn, { session_id: "pi:m1", project: proj, ttl: 30, now, root: c.root });

    // TTL expired while PID is still alive -> agy:m2 takes over epoch=2.
    const res2 = claim_leader(c.conn, { session_id: "agy:m2", project: proj, ttl: 60, now: now + 45, root: c.root });
    assert.equal(res2["epoch"], 2);
    assert.equal(res2["previous_reason"], "ttl_expired");

    // PID-reuse simulation: corrupt stored holder_pid_start -> treated as dead_pid immediately.
    c.conn.prepare("UPDATE project_leaders SET holder_pid_start = 'Thu Jan  1 00:00:00 1970' WHERE project = 'proj-t'").run();
    const st = get_leader_status(c.conn, proj, now + 50);
    assert.ok(st !== null);
    assert.equal((st as Row)["alive"], false);
    assert.equal((st as Row)["liveness_reason"], "dead_pid");

    const res3 = claim_leader(c.conn, { session_id: "pi:m1", project: proj, ttl: 60, now: now + 50, root: c.root });
    assert.equal(res3["epoch"], 3);

    // Human force transfer while pi:m1 is alive -> epoch=4.
    const res4 = claim_leader(c.conn, { session_id: "agy:m2", project: proj, ttl: 60, force: true, now: now + 55, root: c.root });
    assert.equal(res4["epoch"], 4);
    assert.equal(res4["previous_reason"], "human_transfer");
  });
});
