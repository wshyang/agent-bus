/** Atomic sharded Fanout, STALE_EPOCH rollback, scoped task cancellation.
 * Mechanical 1:1 port of tests/test_fanout_and_cancel.py to node:test.
 * Adaptations: Python `subprocess.Popen([sys.executable, "-c", "sleep(60)"])`
 * sleeper -> spawn("sleep", ["60"]) (same house pattern as test_peer_trust.ts);
 * child.terminate()/wait(timeout=5) -> SIGTERM + bounded poll `waitFor` on the
 * child `exit` event with the same 5000ms deadline; assertRaises(PermissionError)
 * -> assert.throws on the port's generic Error message ("is not authorized to
 * cancel" — port/src/messaging.ts `cancel_tasks` throws plain Error, there is
 * no PermissionError class in the port); conn.execute COUNT -> prepare().get(). */

import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import type { DatabaseSync } from "node:sqlite";

import { open_db } from "../src/db.ts";
import { FirewallError } from "../src/firewall.ts";
import { claim_leader, StaleEpochError } from "../src/leader.ts";
import {
  cancel_tasks,
  claim_queue_task,
  fanout_tasks,
  fetch_inbox,
  list_board_posts,
  register_session,
  reply_message,
} from "../src/messaging.ts";

const PROJ = "proj-f";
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
    this.tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ab-fanout-"));
    this.root = path.join(this.tmp, "bus");
    this.conn = open_db(this.root);
    const base = { project: PROJ, cwd: this.root, pid: process.pid, root: this.root };
    register_session(this.conn, {
      ...base, session_id: "pi:m1", alias: "m1", role: "orchestrator", mode: "orchestrator", listen_mode: "normal",
    });
    register_session(this.conn, {
      ...base, session_id: "claude:w1", alias: "w1", role: "worker", mode: "subagent-host", listen_mode: "normal",
    });
    register_session(this.conn, {
      ...base, session_id: "agy:w2", alias: "w2", role: "worker", mode: "subagent-host", listen_mode: "normal",
    });
  }

  tearDown(): void {
    try { this.conn.close(); } catch { /* already closed */ }
    fs.rmSync(this.tmp, { recursive: true, force: true });
  }
}

describe("FanoutAndCancelTests", () => {
  let c: _Case;
  beforeEach(() => { c = new _Case(); c.setUp(); });
  afterEach(() => c.tearDown());

  test("test_atomic_fanout_idempotency_and_stale_epoch_rollback", () => {
    claim_leader(c.conn, { session_id: "pi:m1", project: PROJ, root: c.root });
    const fanoutOpts = {
      from_session: "pi:m1",
      to_target: "queue:any/worker",
      subject: "Add unit tests",
      slices: ["src/date.py", "src/currency.py"],
      brief: "# Shared Brief\nUse unittest.",
      verifier_target: "queue:any/reviewer",
      leader_epoch: 1,
      idempotency_key: "fan-1",
      root: c.root,
    };
    const res = fanout_tasks(c.conn, fanoutOpts);
    assert.equal((res["slice_message_ids"] as unknown[]).length, 2);
    assert.ok(fs.existsSync(res["brief_artifact"] as string));
    assert.equal(list_board_posts(c.conn, { project: PROJ })["count"], 1);

    // Idempotent retry replays without duplicating slices
    const replay = fanout_tasks(c.conn, fanoutOpts);
    assert.equal(replay["fanout_id"], res["fanout_id"]);
    assert.ok(replay["idempotent_replay"]);
    const countRow = c.conn
      .prepare("SELECT COUNT(*) AS n FROM messages WHERE fanout_id = ?")
      .get(res["fanout_id"] as string) as Row;
    assert.equal(Number(countRow["n"]), 3); // 1 board post + 2 slices

    // STALE_EPOCH rolls back entire batch and removes newly staged artifact
    const artsBefore = fs.readdirSync(path.join(c.root, "artifacts")).sort();
    assert.throws(
      () =>
        fanout_tasks(c.conn, {
          from_session: "pi:m1",
          to_target: "queue:any/worker",
          subject: "Bad epoch",
          count: 3,
          brief: "# Should vanish",
          leader_epoch: 99,
          root: c.root,
        }),
      StaleEpochError,
    );
    const artsAfter = fs.readdirSync(path.join(c.root, "artifacts")).sort();
    assert.deepEqual(artsAfter, artsBefore);
  });

  test("test_scoped_cancellation_failover_authority_and_reply_guard", async () => {
    const { child, exited } = spawnSleeper();
    try {
      assert.ok(typeof child.pid === "number", "sleeper pid");
      register_session(c.conn, {
        session_id: "pi:dead-m",
        project: PROJ,
        cwd: c.root,
        role: "orchestrator",
        mode: "orchestrator",
        pid: child.pid,
        root: c.root,
      });
      claim_leader(c.conn, { session_id: "pi:dead-m", project: PROJ, root: c.root });
      const batch = fanout_tasks(c.conn, {
        from_session: "pi:dead-m",
        to_target: "queue:any/worker",
        subject: "Batch X",
        slices: ["s1", "s2"],
        leader_epoch: 1,
        root: c.root,
      });

      // Worker w1 claims slice 1; slice 2 remains queued
      const [claimed] = claim_queue_task(c.conn, { session_id: "claude:w1", project: PROJ });
      assert.ok(claimed !== null);

      // Unrelated peer w2 cannot cancel dead-m's batch.
      // Python raises PermissionError; port's cancel_tasks throws a plain
      // Error ("… is not authorized to cancel …"), matched by message.
      assert.throws(
        () =>
          cancel_tasks(c.conn, {
            actor_session: "agy:w2",
            target_id: batch["fanout_id"] as string,
            reason: "unauthorized",
            root: c.root,
          }),
        /is not authorized to cancel/,
      );

      // Master failover to pi:m1 at epoch 2 grants cancel authority over prior master's batch!
      await terminateAndWait(child, exited);
      const tk = claim_leader(c.conn, { session_id: "pi:m1", project: PROJ, root: c.root });
      assert.equal(tk["epoch"], 2);

      const resCancel = cancel_tasks(c.conn, {
        actor_session: "pi:m1",
        target_id: batch["fanout_id"] as string,
        reason: "superseded",
        leader_epoch: 2,
        root: c.root,
      });
      assert.equal((resCancel["cancelled_ids"] as unknown[]).length, 2);
      assert.equal((resCancel["interrupt_message_ids"] as unknown[]).length, 1);

      // Queued slice 2 cannot be claimed anymore
      const [noneLeft] = claim_queue_task(c.conn, { session_id: "agy:w2", project: PROJ });
      assert.equal(noneLeft, null);

      // Worker w1 received urgent task.cancel interrupt
      const [w1Msgs] = fetch_inbox(c.conn, { session_id: "claude:w1", urgent_only: true });
      assert.ok((w1Msgs as Row[]).some((m) => m["kind"] === "task.cancel"));

      // Submitting task.result against cancelled task fails with TASK_CANCELLED
      assert.throws(
        () =>
          reply_message(c.conn, {
            from_session: "claude:w1",
            parent_msg_id: (claimed as Row)["id"] as string,
            kind: "task.result",
            body: "too late",
            root: c.root,
          }),
        (e: unknown) => {
          assert.ok(e instanceof FirewallError, String(e));
          assert.equal((e as FirewallError).code, "TASK_CANCELLED");
          return true;
        },
      );
    } finally {
      if (!exited()) {
        child.kill("SIGKILL"); // Python child.kill()
        await waitFor(exited, 5000); // Python child.wait(timeout=5)
      }
    }
  });
});
