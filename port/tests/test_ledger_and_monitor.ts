/** Tests for Swarm Ledger, Verifier Gate, full-swarm Master failover, and 5 Stall Detectors.
 * Mechanical 1:1 port of tests/test_ledger_and_monitor.py to node:test.
 * Adaptations: subprocess sleeper -> spawn("sleep", ["60"]) (house pattern, see
 * test_leader_failover.ts); child.terminate()/wait(timeout=5) -> SIGTERM + bounded
 * poll on the child exit event; kwargs -> options objects; time.time() ->
 * Math.floor(Date.now()/1000). */

import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import type { DatabaseSync } from "node:sqlite";

import { open_db } from "../src/db.ts";
import { stage_artifact } from "../src/firewall.ts";
import { claim_leader } from "../src/leader.ts";
import {
  add_task,
  close_swarm,
  get_swarm_status,
  init_swarm,
  update_task,
  verify_task,
} from "../src/ledger.ts";
import {
  claim_queue_task,
  fanout_tasks,
  fetch_inbox,
  pause_quota,
  register_session,
  reply_message,
  send_message,
} from "../src/messaging.ts";
import { analyze_stalls, emit_stall_nudges } from "../src/monitor.ts";

type Dict = Record<string, unknown>;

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

class LedgerAndMonitorTests {
  tmp = "";
  root = "";
  conn!: DatabaseSync;
  now = 0;

  setUp(): void {
    this.tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ab-ledger-"));
    this.root = path.join(this.tmp, "bus");
    this.conn = open_db(this.root);
    this.now = Math.floor(Date.now() / 1000);
    const base = {
      project: "proj-m",
      cwd: this.root,
      listen_mode: "normal",
      pid: process.pid,
      now: this.now,
      root: this.root,
    };
    register_session(this.conn, {
      ...base,
      session_id: "pi:orch",
      alias: "orch",
      role: "orchestrator",
      mode: "orchestrator",
    });
    register_session(this.conn, {
      ...base,
      session_id: "claude:w1",
      alias: "w1",
      role: "worker",
      mode: "subagent-host",
    });
    register_session(this.conn, {
      ...base,
      session_id: "agy:w2",
      alias: "w2",
      role: "worker",
      mode: "subagent-host",
    });
    register_session(this.conn, {
      ...base,
      session_id: "opencode:rev",
      alias: "rev",
      role: "reviewer",
      mode: "subagent-host",
    });
  }

  tearDown(): void {
    try { this.conn.close(); } catch { /* already closed */ }
    fs.rmSync(this.tmp, { recursive: true, force: true });
  }

  _summary(): Dict {
    const st = get_swarm_status(this.conn, { project: "proj-m" });
    assert.ok(st !== null, "swarm status present");
    return st!["summary"] as Dict;
  }
}

describe("LedgerAndMonitorTests", () => {
  let c: LedgerAndMonitorTests;
  beforeEach(() => { c = new LedgerAndMonitorTests(); c.setUp(); });
  afterEach(() => c.tearDown());

  test("test_swarm_lifecycle_verifier_gate_and_coordinator_failover", async () => {
    const { child, exited } = spawnSleeper();
    try {
      assert.ok(typeof child.pid === "number", "sleeper pid");
      register_session(c.conn, {
        session_id: "pi:lead1",
        project: "proj-m",
        cwd: c.root,
        role: "orchestrator",
        mode: "orchestrator",
        pid: child.pid,
        now: c.now,
        root: c.root,
      });
      claim_leader(c.conn, { session_id: "pi:lead1", project: "proj-m", now: c.now, root: c.root });
      const sw = init_swarm(c.conn, {
        project: "proj-m",
        title: "Auth Refactor",
        goal: "Extract verifier",
        verifier_target: "queue:any/reviewer",
        created_by: "pi:lead1",
        now: c.now,
      });
      assert.equal(sw["leader_epoch"], 1);

      const batch = fanout_tasks(c.conn, {
        from_session: "pi:lead1",
        to_target: "queue:any/worker",
        subject: "Refactor",
        slices: ["auth"],
        leader_epoch: 1,
        now: c.now,
        root: c.root,
      });
      const swarmTaskIds = batch["swarm_task_ids"] as string[];
      const task_id = swarmTaskIds[0] as string;
      assert.equal(c._summary()["pending"], 1);

      // Claim -> working
      const [claimed] = claim_queue_task(c.conn, {
        session_id: "claude:w1",
        project: "proj-m",
        now: c.now,
      });
      assert.equal(c._summary()["working"], 1);

      // Reply task.result -> in_review + review task enqueued for Verifier
      const art = stage_artifact("diff.patch", new TextEncoder().encode("+ok\n"), c.root);
      const rep = reply_message(c.conn, {
        from_session: "claude:w1",
        parent_msg_id: claimed!["id"] as string,
        kind: "task.result",
        body: "Implemented auth refactor",
        artifacts: [art],
        now: c.now,
        root: c.root,
      });
      assert.equal((rep["swarm_task"] as Dict)["state"], "in_review");
      const [rev_task] = claim_queue_task(c.conn, {
        session_id: "opencode:rev",
        project: "proj-m",
        now: c.now,
      });
      assert.ok(rev_task !== null, "review task claimed");

      // Master failover mid-swarm transfers swarm_runs.leader_epoch & reports swarm_summary
      // Python: child.terminate(); child.wait(timeout=5)
      await terminateAndWait(child, exited);
      const tk = claim_leader(c.conn, {
        session_id: "pi:orch",
        project: "proj-m",
        now: c.now + 1,
        root: c.root,
      });
      assert.equal(tk["epoch"], 2);
      assert.equal((tk["swarm_summary"] as Dict)["leader_epoch"], 2);
      assert.equal(((tk["swarm_summary"] as Dict)["summary"] as Dict)["in_review"], 1);

      // Verifier requeues -> back to working + wake owner
      verify_task(c.conn, {
        task_id,
        approve: false,
        reason: "missing edge test",
        actor_session: "opencode:rev",
        now: c.now + 2,
        root: c.root,
      });
      assert.equal(c._summary()["working"], 1);
      const [w1_inbox] = fetch_inbox(c.conn, { session_id: "claude:w1", now: c.now + 2 });
      assert.ok(w1_inbox.some((m: Dict) => String(m["body"]).includes("missing edge test")));

      // Second submission + Verifier approve -> done
      update_task(c.conn, { task_id, state: "in_review", now: c.now + 3 });
      verify_task(c.conn, {
        task_id,
        approve: true,
        actor_session: "opencode:rev",
        now: c.now + 4,
      });
      assert.equal(c._summary()["done"], 1);
      close_swarm(c.conn, { project: "proj-m", actor_session: "pi:orch", now: c.now + 5 });
    } finally {
      if (!exited()) {
        child.kill("SIGKILL");
        await waitFor(exited, 5000).catch(() => undefined);
      }
    }
  });

  test("test_five_stall_detectors_and_cooldown_nudges", () => {
    // No master initially -> ORPHANED_ESCALATION once escalation exists
    send_message(c.conn, {
      from_session: "claude:w1",
      to_target: "pi:orch",
      kind: "decision.needed",
      subject: "Need schema choice",
      body: "A or B?",
      project: "proj-m",
      now: c.now,
      root: c.root,
    });
    // Deliver message to claude:w1 and let ack_threshold pass -> UNACKED_DELIVERY
    send_message(c.conn, {
      from_session: "pi:orch",
      to_target: "claude:w1",
      kind: "query",
      subject: "Status ping",
      body: "Are you alive?",
      project: "proj-m",
      now: c.now,
      root: c.root,
    });
    fetch_inbox(c.conn, { session_id: "claude:w1", now: c.now });

    // Unstaffed queue: send to queue:claude/worker while claude:w1 is paused_quota
    pause_quota(c.conn, { session_id: "claude:w1", reason: "429", now: c.now });
    send_message(c.conn, {
      from_session: "pi:orch",
      to_target: "queue:claude/worker",
      kind: "task.assign",
      subject: "Claude-only job",
      body: "Needs claude",
      project: "proj-m",
      now: c.now,
      root: c.root,
    });

    // Swarm with WAIT_CYCLE + ALL_IDLE_OPEN_WORK
    init_swarm(c.conn, {
      project: "proj-m",
      title: "Cycle Test",
      created_by: "pi:orch",
      now: c.now,
    });
    const t1 = add_task(c.conn, {
      project: "proj-m",
      title: "Slice 1",
      owner_ref: "@w1",
      actor_session: "pi:orch",
      now: c.now,
    });
    const t2 = add_task(c.conn, {
      project: "proj-m",
      title: "Slice 2",
      owner_ref: "@w2",
      actor_session: "pi:orch",
      now: c.now,
    });
    update_task(c.conn, {
      task_id: t1["id"] as string,
      state: "waiting_on_peer",
      waited_on_ref: "@w2",
      now: c.now,
    });
    update_task(c.conn, {
      task_id: t2["id"] as string,
      state: "waiting_on_peer",
      waited_on_ref: "@w1",
      now: c.now,
    });

    // Check at now + 200 (still fresh sessions via heartbeat=now+190) -> all 5 detectors fire!
    c.conn
      .prepare(
        "UPDATE sessions SET last_seen = ?, status = 'idle' WHERE project = 'proj-m' AND status != 'paused_quota'",
      )
      .run(c.now + 190);
    const findings = analyze_stalls(c.conn, {
      project: "proj-m",
      idle_threshold: 100,
      ack_threshold: 100,
      queue_threshold: 100,
      now: c.now + 200,
    });
    const codes = new Set(findings.map((f: Dict) => String(f["code"])));
    assert.deepEqual(codes, new Set([
      "WAIT_CYCLE",
      "ALL_IDLE_OPEN_WORK",
      "UNACKED_DELIVERY",
      "UNSTAFFED_QUEUE",
      "ORPHANED_ESCALATION",
    ]));

    // Claim master so WAIT_CYCLE/UNSTAFFED_QUEUE have unstick_target = pi:orch, then test cooldown deduplication
    claim_leader(c.conn, { session_id: "pi:orch", project: "proj-m", now: c.now + 200, root: c.root });
    const n1 = emit_stall_nudges(c.conn, {
      actor_session: "pi:orch",
      project: "proj-m",
      idle_threshold: 100,
      ack_threshold: 100,
      queue_threshold: 100,
      cooldown: 600,
      now: c.now + 205,
      root: c.root,
    });
    assert.ok((n1["nudged"] as unknown[]).length >= 3);
    const n2 = emit_stall_nudges(c.conn, {
      actor_session: "pi:orch",
      project: "proj-m",
      idle_threshold: 100,
      ack_threshold: 100,
      queue_threshold: 100,
      cooldown: 600,
      now: c.now + 250,
      root: c.root,
    });
    assert.deepEqual(n2["nudged"], []);
    assert.equal((n2["suppressed"] as unknown[]).length, (n1["nudged"] as unknown[]).length);

    // After cooldown expires, nudges fire again
    c.conn.prepare("UPDATE sessions SET last_seen = ? WHERE project = 'proj-m'").run(c.now + 900);
    const n3 = emit_stall_nudges(c.conn, {
      actor_session: "pi:orch",
      project: "proj-m",
      idle_threshold: 100,
      ack_threshold: 100,
      queue_threshold: 100,
      cooldown: 600,
      now: c.now + 905,
      root: c.root,
    });
    assert.ok((n3["nudged"] as unknown[]).length >= 1);
  });
});
