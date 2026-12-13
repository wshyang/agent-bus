/** Tests for cross-harness team protocol: request anchor and cross-vendor independent verification.
 * Mechanical 1:1 port of tests/test_team_protocol.py to node:test.
 * Adaptations: sqlite3.Row/fetchone() -> prepare().get() named columns;
 * assertRaises(ValueError) -> assert.throws(Error); assertRaises(PermissionError)
 * -> assert.throws(/cannot hand off its own review/) (the port's handoff_task
 * throws a plain Error for that guard, messaging.ts); FirewallError.code
 * checks preserved. */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import type { DatabaseSync } from "node:sqlite";

import { CONTEXT_PACK_LIMIT_BYTES, create_context_pack } from "../src/context_packs.ts";
import { SCHEMA_VERSION, open_db } from "../src/db.ts";
import { FirewallError } from "../src/firewall.ts";
import { model_vendor } from "../src/identity.ts";
import {
  get_swarm_status,
  init_swarm,
  update_swarm_title,
  update_task,
  verify_task,
} from "../src/ledger.ts";
import {
  ack_messages,
  claim_queue_task,
  fanout_tasks,
  handoff_task,
  register_session,
  reply_message,
} from "../src/messaging.ts";
import { analyze_stalls } from "../src/monitor.ts";

const PROJ = "proj-team";
const SESSIONS: ReadonlyArray<readonly [string, string, string | null]> = [
  ["pi:orch", "orchestrator", "gpt-5.4"],
  ["claude:impl", "worker", "claude-sonnet-4-6"],
  ["agy:rev_claude", "reviewer", "bedrock.claude-opus-5-5"],
  ["pi:rev_gpt", "reviewer", "gpt-5.4"],
  ["agy:nomodel", "reviewer", null],
];
type Dict = Record<string, unknown>;
type Row = Record<string, unknown>;

describe("ModelVendorTests", () => {
  test("test_vendor_parsing", () => {
    const cases: Record<string, string> = {
      "claude-sonnet-4-6": "anthropic",
      "bedrock.claude-opus-5-5": "anthropic",
      "us.anthropic.claude-3-haiku": "anthropic",
      "opus": "anthropic",
      "openrouter/anthropic/claude-3": "anthropic",
      "GPT-5.4": "openai",
      "o3-mini": "openai",
      "gemini-3-pro": "google",
      "qwen2.5-coder": "alibaba",
    };
    for (const [model, vendor] of Object.entries(cases)) {
      assert.equal(model_vendor(model), vendor, model);
    }
    for (const unknown of [null, "  ", "4o", "mylocal-7b"] as Array<string | null>) {
      assert.equal(model_vendor(unknown), null, String(unknown));
    }
  });
});

class TeamProtocolTests {
  tmp = "";
  root = "";
  conn!: DatabaseSync;
  now = 0;

  setUp(): void {
    this.tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ab-team-"));
    this.root = path.join(this.tmp, "bus");
    this.conn = open_db(this.root);
    this.now = Math.floor(Date.now() / 1000);
    for (const [sid, role, model] of SESSIONS) {
      this._register(sid, role, model);
    }
  }
  tearDown(): void {
    try { this.conn.close(); } catch { /* ok */ }
    fs.rmSync(this.tmp, { recursive: true, force: true });
  }
  _register(sid: string, role: string, model: string | null): void {
    register_session(this.conn, {
      session_id: sid, project: PROJ, cwd: this.root, role,
      listen_mode: "normal", model, pid: process.pid, now: this.now, root: this.root,
    });
  }
  _run(kw: Record<string, unknown> = {}): Dict {
    return init_swarm(this.conn, {
      project: PROJ, title: "Team", created_by: "pi:orch", now: this.now, root: this.root, ...kw,
    } as Parameters<typeof init_swarm>[1]) as Dict;
  }
  _deliver(forkPack: string | null = null): [string, Dict] {
    const batch = fanout_tasks(this.conn, {
      from_session: "pi:orch", to_target: "queue:any/worker", subject: "Build",
      slices: ["core"], fork_ref: forkPack, now: this.now, root: this.root,
    });
    const [claimed] = claim_queue_task(this.conn, {
      session_id: "claude:impl", project: PROJ, now: this.now,
    });
    assert.ok(claimed !== null);
    reply_message(this.conn, {
      from_session: "claude:impl", parent_msg_id: String(claimed!["id"]), kind: "task.result",
      body: "Implemented core", now: this.now, root: this.root,
    });
    return [String((batch["swarm_task_ids"] as string[])[0]), claimed!];
  }
  _claim(sid: string, offset = 1): Dict | null {
    const [got] = claim_queue_task(this.conn, {
      session_id: sid, project: PROJ, now: this.now + offset,
    });
    return got;
  }
  _task(taskId: string): Dict {
    const status = get_swarm_status(this.conn, { project: PROJ }) ?? {};
    return (status["tasks"] as Dict[]).find((t) => t["id"] === taskId)!;
  }
  _review(): Row {
    return this.conn.prepare(
      "SELECT * FROM messages WHERE project = ? AND subject LIKE 'Verify %' ORDER BY created_at DESC, rowid DESC",
    ).get(PROJ) as Row;
  }
  _verify(taskId: string, actor: string, approve = true, offset = 2): Dict {
    return verify_task(this.conn, {
      task_id: taskId, approve, reason: "r", actor_session: actor,
      now: this.now + offset, root: this.root,
    }) as Dict;
  }
  _throwsFirewall(fn: () => unknown, code: string): void {
    assert.throws(fn, (e: unknown) => {
      assert.ok(e instanceof FirewallError, String(e));
      assert.equal((e as FirewallError).code, code);
      return true;
    });
  }
}

describe("TeamProtocolTests", () => {
  let c: TeamProtocolTests;
  beforeEach(() => { c = new TeamProtocolTests(); c.setUp(); });
  afterEach(() => c.tearDown());

  const colsOf = (table: string): Set<string> => new Set(
    (c.conn.prepare(`PRAGMA table_info(${table})`).all() as Row[]).map((r) => String(r["name"])),
  );

  test("test_schema_v3_columns", () => {
    assert.ok(SCHEMA_VERSION >= 3);
    const runCols = colsOf("swarm_runs");
    const taskCols = colsOf("swarm_tasks");
    assert.ok(["request_pack_id", "independent_verify"].every((x) => runCols.has(x)));
    assert.ok(taskCols.has("review_msg_id"));
  });

  test("test_implementer_vendor_snapshot_survives_reregister", () => {
    c._run({ verifier_target: "queue:any/reviewer", independent_verify: true });
    const [taskId] = c._deliver();
    assert.equal(c._task(taskId)["implementer_vendor"], "anthropic");
    c._register("claude:impl", "worker", "gpt-5.4"); // implementer switches vendor after submitting
    assert.equal(c._claim("agy:rev_claude"), null);
    assert.notEqual(c._claim("pi:rev_gpt"), null); // judged against the snapshot, not the new model
  });

  test("test_non_owner_result_cannot_hijack_slice", () => {
    c._run({ verifier_target: "queue:any/reviewer", independent_verify: true });
    const [taskId, claimed] = c._deliver();
    const before = c._task(taskId);
    reply_message(c.conn, {
      from_session: "pi:rev_gpt", parent_msg_id: String(claimed["id"]), kind: "task.result",
      body: "I did it", now: c.now + 1, root: c.root,
    });
    const after = c._task(taskId);
    assert.equal(after["owner_session_id"], "claude:impl");
    assert.equal(after["review_msg_id"], before["review_msg_id"]);
  });

  test("test_independent_run_needs_queue_verifier", () => {
    assert.throws(() => c._run({ verifier_target: "@orch", independent_verify: true }));
    c._run({ verifier_target: "queue:any/reviewer", independent_verify: true });
    for (const bad of ["", "  ", "@orch"]) {
      assert.throws(() => update_swarm_title(c.conn, {
        project: PROJ, verifier_target: bad, actor_session: "pi:orch",
      }));
    }
  });

  test("test_independent_result_without_queue_verifier_blocks", () => {
    c._run({ verifier_target: "queue:any/reviewer", independent_verify: true });
    c.conn.exec("UPDATE swarm_runs SET verifier_target = NULL"); // simulate a run with no verifier left
    const batch = fanout_tasks(c.conn, {
      from_session: "pi:orch", to_target: "queue:any/worker", subject: "Build",
      slices: ["core"], verifier_target: "@orch", now: c.now, root: c.root,
    });
    const claimed = c._claim("claude:impl", 0);
    reply_message(c.conn, {
      from_session: "claude:impl", parent_msg_id: String(claimed!["id"]), kind: "task.result",
      body: "done", now: c.now + 1, root: c.root,
    });
    assert.equal(c._task(String((batch["swarm_task_ids"] as string[])[0]))["state"], "blocked");
  });

  test("test_reviewer_ack_before_verify_still_allowed", () => {
    c._run({ verifier_target: "queue:any/reviewer", independent_verify: true });
    const [taskId] = c._deliver();
    const review = c._claim("pi:rev_gpt")!;
    ack_messages(c.conn, { session_id: "pi:rev_gpt", message_ids: [String(review["id"])], now: c.now + 1 });
    c._verify(taskId, "pi:rev_gpt");
    assert.equal(c._task(taskId)["state"], "done");
  });

  test("test_human_may_update_independent_slice", () => {
    c._run({ verifier_target: "queue:any/reviewer", independent_verify: true });
    const [taskId] = c._deliver();
    update_task(c.conn, { task_id: taskId, state: "done", actor_session: "human:owner", now: c.now + 1 });
    assert.equal(c._task(taskId)["state"], "done");
  });

  test("test_implementer_cannot_hand_off_own_review", () => {
    c._run({ verifier_target: "queue:any/reviewer", independent_verify: true });
    const [taskId] = c._deliver();
    // Python raises PermissionError; port's handoff_task throws a plain Error.
    assert.throws(() => handoff_task(c.conn, {
      session_id: "claude:impl", message_id: String(c._task(taskId)["review_msg_id"]),
      to_target: "queue:any/reviewer", now: c.now + 1, root: c.root,
    }), /cannot hand off its own review/);
  });

  test("test_empty_request_rejected", () => {
    c._throwsFirewall(() => c._run({ request_text: "   " }), "EMPTY_BODY");
    assert.equal(get_swarm_status(c.conn, { project: PROJ }), null);
  });

  test("test_request_pack_rides_on_fanout_and_review", () => {
    const packId = c._run({
      request_text: "Build a CSV exporter.", verifier_target: "queue:any/reviewer",
    })["request_pack_id"];
    assert.ok(packId);
    c._deliver();
    const sliceBody = String(
      (c.conn.prepare(
        "SELECT body FROM messages WHERE project = ? AND slice_index = 1",
      ).get(PROJ) as Row)["body"],
    );
    assert.ok(sliceBody.includes(`REQUEST_PACK: ${String(packId)}`), sliceBody);
    assert.ok(String(c._review()["body"]).includes(`REQUEST_PACK: ${String(packId)}`));
  });

  test("test_oversized_request_rejected_without_run", () => {
    c._throwsFirewall(
      () => c._run({ request_text: "x".repeat(CONTEXT_PACK_LIMIT_BYTES + 1) }),
      "BODY_TOO_LARGE",
    );
    assert.equal(get_swarm_status(c.conn, { project: PROJ }), null);
  });

  test("test_independent_requires_verifier", () => {
    assert.throws(() => c._run({ independent_verify: true }));
    assert.equal(get_swarm_status(c.conn, { project: PROJ }), null);
  });

  test("test_claim_filters_by_vendor", () => {
    c._run({ verifier_target: "queue:any/reviewer", independent_verify: true });
    c._deliver();
    assert.equal(c._claim("agy:rev_claude"), null);
    assert.equal(c._claim("agy:nomodel"), null);
    assert.notEqual(c._claim("pi:rev_gpt"), null);
  });

  test("test_verify_bound_to_independent_claimer", () => {
    c._run({ verifier_target: "queue:any/reviewer", independent_verify: true });
    const [taskId] = c._deliver();
    assert.throws(
      () => c._verify(taskId, "pi:rev_gpt"),
      (e: unknown) => e instanceof Error && e.message.includes("NOT_REVIEW_CLAIMER"),
    );

    assert.notEqual(c._claim("pi:rev_gpt"), null);
    c._register("pi:rev_gpt", "reviewer", "claude-opus-4-6"); // switched vendor after claiming
    assert.throws(
      () => c._verify(taskId, "pi:rev_gpt"),
      (e: unknown) => e instanceof Error && e.message.includes("NOT_INDEPENDENT"),
    );
    assert.equal(c._task(taskId)["state"], "in_review");

    c._register("pi:rev_gpt", "reviewer", "gpt-5.4");
    const reviewId = String(c._task(taskId)["review_msg_id"]);
    c._verify(taskId, "pi:rev_gpt");
    assert.equal(c._task(taskId)["state"], "done");
    const state = (c.conn.prepare("SELECT state FROM messages WHERE id = ?").get(reviewId) as Row)["state"];
    assert.equal(state, "acked");
  });

  test("test_human_may_verify", () => {
    c._run({ verifier_target: "queue:any/reviewer", independent_verify: true });
    const [taskId] = c._deliver();
    c._verify(taskId, "human:owner");
    assert.equal(c._task(taskId)["state"], "done");
  });

  test("test_update_cannot_skip_review", () => {
    c._run({ verifier_target: "queue:any/reviewer", independent_verify: true });
    const [taskId] = c._deliver();
    assert.throws(() => update_task(c.conn, {
      task_id: taskId, state: "done", actor_session: "claude:impl", now: c.now + 1,
    }));
    assert.throws(() => update_task(c.conn, {
      task_id: taskId, owner_ref: "pi:rev_gpt", actor_session: "claude:impl",
    }));
    assert.equal(c._task(taskId)["state"], "in_review");
  });

  test("test_rework_reply_reenters_review", () => {
    c._run({ verifier_target: "queue:any/reviewer" });
    const [taskId] = c._deliver();
    assert.notEqual(c._claim("pi:rev_gpt"), null);
    const firstReview = c._task(taskId)["review_msg_id"];
    c._verify(taskId, "pi:rev_gpt", false);
    assert.equal(c._task(taskId)["state"], "working");
    const rework = c.conn.prepare(
      "SELECT id FROM messages WHERE subject LIKE 'Rework requested%' AND resolved_to = 'claude:impl'",
    ).get() as Row;
    reply_message(c.conn, {
      from_session: "claude:impl", parent_msg_id: String(rework["id"]), kind: "task.result",
      body: "Fixed edge", now: c.now + 3, root: c.root,
    });
    const t = c._task(taskId);
    assert.equal(t["state"], "in_review");
    assert.notEqual(t["review_msg_id"], firstReview);
  });

  test("test_fresh_context_drops_implementer_pack_only", () => {
    const implPack = create_context_pack(c.conn, {
      creator_session: "claude:impl", name: "impl-notes", summary: "my notes",
      project: PROJ, now: c.now, root: c.root,
    });
    c._run({ verifier_target: "queue:any/reviewer", independent_verify: true });
    c._deliver(String(implPack["id"]));
    const rev = c._review();
    assert.equal(rev["context_pack_id"], null);
    assert.ok(!String(rev["body"]).includes("CONTEXT_PACK:"), String(rev["body"]));
    assert.ok(String(rev["body"]).includes("CLAIM: Implemented core"), String(rev["body"]));
  });

  test("test_fresh_context_keeps_dispatcher_pack", () => {
    const specPack = create_context_pack(c.conn, {
      creator_session: "pi:orch", name: "spec", summary: "the spec",
      project: PROJ, now: c.now, root: c.root,
    });
    c._run({ verifier_target: "queue:any/reviewer", independent_verify: true });
    c._deliver(String(specPack["id"]));
    assert.equal(c._review()["context_pack_id"], specPack["id"]);
  });

  test("test_monitor_flags_missing_independent_reviewer", () => {
    c.conn.exec("DELETE FROM sessions WHERE session_id = 'pi:rev_gpt'");
    c._run({ verifier_target: "queue:any/reviewer", independent_verify: true });
    c._deliver();
    const findings = analyze_stalls(c.conn, { project: PROJ, queue_threshold: 0, now: c.now + 5 });
    assert.ok(findings.some(
      (f) => f["code"] === "UNSTAFFED_QUEUE" && String(f["summary"]).includes("queue:any/reviewer"),
    ), JSON.stringify(findings));
  });

  test("test_legacy_run_unchanged", () => {
    c._run({ verifier_target: "queue:any/reviewer" });
    const [taskId] = c._deliver();
    assert.notEqual(c._claim("agy:rev_claude"), null);
    c._verify(taskId, "agy:rev_claude");
    assert.equal(c._task(taskId)["state"], "done");
    assert.ok(String(c._review()["body"]).includes("SUMMARY: Implemented core"));
  });
});
