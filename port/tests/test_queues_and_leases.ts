/** Atomic role-queue claims, TTL requeue, exact glob overlap, project isolation.
 * Mechanical 1:1 port of tests/test_queues_and_leases.py to node:test.
 * Adaptations: concurrent.futures.ThreadPoolExecutor(max_workers=6) competing
 * consumers -> Promise.all over async claim attempts, each opening its own DB
 * connection (mirrors Python `_try_claim`'s per-thread `open_db`); the claim
 * itself runs inside BEGIN IMMEDIATE so exactly one winner is still the
 * invariant under test. time.time() -> Math.floor(Date.now()/1000). */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import type { DatabaseSync } from "node:sqlite";

import { open_db } from "../src/db.ts";
import {
  acquire_leases,
  globs_overlap,
  LeaseConflictError,
  list_leases,
  release_leases,
} from "../src/leases.ts";
import { claim_queue_task, register_session, release_claim, send_message } from "../src/messaging.ts";

type Row = Record<string, unknown>;

class _Case {
  tmp = "";
  root = "";
  conn!: DatabaseSync;

  setUp(): void {
    this.tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ab-queues-"));
    this.root = path.join(this.tmp, "bus");
    this.conn = open_db(this.root);
  }

  tearDown(): void {
    try { this.conn.close(); } catch { /* already closed */ }
    fs.rmSync(this.tmp, { recursive: true, force: true });
  }
}

describe("QueuesAndLeasesTests", () => {
  let c: _Case;
  beforeEach(() => { c = new _Case(); c.setUp(); });
  afterEach(() => c.tearDown());

  test("test_glob_overlap_matrix", () => {
    assert.equal(globs_overlap("web/src/**", "web/src/ui/App.tsx"), true);
    assert.equal(globs_overlap("web/src/ui/**", "web/src/**"), true);
    assert.equal(globs_overlap("**/*.rs", "crates/store/src/lib.rs"), true);
    assert.equal(globs_overlap("src/*/index.ts", "src/auth/index.ts"), true);
    assert.equal(globs_overlap("src/a*.ts", "src/*b.ts"), true);
    assert.equal(globs_overlap("web/src/api/**", "web/src/ui/**"), false);
    assert.equal(globs_overlap("*.md", "docs/readme.md"), false);
    assert.equal(globs_overlap("crates/store/*.rs", "crates/api/*.rs"), false);
  });

  test("test_atomic_multi_glob_and_project_isolation", () => {
    const base = { cwd: c.root, pid: process.pid, root: c.root };
    register_session(c.conn, { ...base, session_id: "pi:o1", project: "repo-a" });
    register_session(c.conn, { ...base, session_id: "agy:o2", project: "repo-a" });
    register_session(c.conn, { ...base, session_id: "opencode:o3", project: "repo-b" });

    acquire_leases(c.conn, {
      session_id: "pi:o1",
      project: "repo-a",
      globs: ["web/src/ui/**"],
      tasks: ["T-10"],
      resources: ["pg:5463"],
    });

    // All-or-nothing: web/src/api/** is free, but web/src/ui/Btn.tsx conflicts -> neither acquired!
    assert.throws(
      () =>
        acquire_leases(c.conn, {
          session_id: "agy:o2",
          project: "repo-a",
          globs: ["web/src/api/**", "web/src/ui/Btn.tsx"],
        }),
      LeaseConflictError,
    );
    assert.deepEqual(
      list_leases(c.conn, { project: "repo-a" })
        .filter((l) => l["holder_session_id"] === "agy:o2")
        .map((l) => l["pattern"]),
      [],
    );

    // Resource conflict in same project rejected
    assert.throws(
      () => acquire_leases(c.conn, { session_id: "agy:o2", project: "repo-a", resources: ["pg:5463"] }),
      LeaseConflictError,
    );

    // Same glob & resource in repo-b succeeds (project isolation)
    const grantedB = acquire_leases(c.conn, {
      session_id: "opencode:o3",
      project: "repo-b",
      globs: ["web/src/ui/**"],
      resources: ["pg:5463"],
    });
    assert.equal(grantedB.length, 2);

    // Disjoint glob in repo-a succeeds
    const grantedA2 = acquire_leases(c.conn, {
      session_id: "agy:o2",
      project: "repo-a",
      globs: ["web/src/api/**"],
    });
    assert.equal(grantedA2.length, 1);

    // Release lets agy:o2 acquire previously held glob
    release_leases(c.conn, { session_id: "pi:o1", project: "repo-a" });
    const grantedAfter = acquire_leases(c.conn, {
      session_id: "agy:o2",
      project: "repo-a",
      globs: ["web/src/ui/Btn.tsx"],
    });
    assert.equal(grantedAfter.length, 1);
  });

  test("test_competing_consumers_atomic_claim_and_ttl_requeue", async () => {
    const proj = "repo-a";
    const base = { project: proj, cwd: c.root, pid: process.pid, root: c.root };
    register_session(c.conn, { ...base, session_id: "pi:orch", role: "orchestrator", mode: "orchestrator" });
    const workers = Array.from({ length: 6 }, (_v, i) => `agy:w${i}`);
    for (const w of workers) {
      register_session(c.conn, { ...base, session_id: w, role: "worker", mode: "subagent-host", listen_mode: "normal" });
    }

    const sent = send_message(c.conn, {
      from_session: "pi:orch",
      to_target: "queue:agy/worker",
      kind: "task.assign",
      subject: "Single task",
      body: "Do lane 1",
      project: proj,
      root: c.root,
    });

    // Python: ThreadPoolExecutor.map(_try_claim, workers), each thread opening
    // its own connection. TS: Promise.all over async attempts, each opening
    // its own connection after a setImmediate yield (the await interleaving
    // point); the atomic BEGIN IMMEDIATE claim still admits exactly one winner.
    const tryClaim = async (sid: string): Promise<string | null> => {
      await new Promise((r) => setImmediate(r));
      const conn = open_db(c.root);
      try {
        const [task] = claim_queue_task(conn, { session_id: sid, project: proj, ttl: 10 });
        return task !== null ? (task as Row)["id"] as string : null;
      } finally {
        conn.close();
      }
    };
    const results = await Promise.all(workers.map(tryClaim));

    const winners = workers.filter((_w, i) => results[i] === sent["id"]);
    assert.equal(winners.length, 1, `Expected exactly 1 winner, got ${winners}`);
    const winner = winners[0];

    // Explicit release returns task to queued so another worker (e.g. opencode on queue:any) can claim
    assert.equal(release_claim(c.conn, { session_id: winner, message_id: sent["id"] as string }), true);

    const now = Math.floor(Date.now() / 1000);
    const [claimed] = claim_queue_task(c.conn, { session_id: "agy:w1", project: proj, ttl: 5, now });
    assert.ok(claimed !== null);

    // Before expiry, agy:w2 gets nothing
    const [noneYet] = claim_queue_task(c.conn, { session_id: "agy:w2", project: proj, ttl: 5, now: now + 2 });
    assert.equal(noneYet, null);

    // After TTL expiry, lazy reaper returns task to queued and agy:w2 claims it
    const [reclaimed] = claim_queue_task(c.conn, { session_id: "agy:w2", project: proj, ttl: 5, now: now + 10 });
    assert.ok(reclaimed !== null);
    assert.equal((reclaimed as Row)["id"], sent["id"]);
  });
});
