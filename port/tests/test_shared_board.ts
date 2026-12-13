/** Tests for canonical shared project board, code-safe @mentions, pagination, idempotency, and failover.
 * Mechanical 1:1 port of tests/test_shared_board.py to node:test.
 * Adaptations: subprocess Python CLI (bin/agent-bus) -> spawnSync node ../src/cli.ts;
 * subprocess sleeper -> spawn("sleep", ["60"]) (house pattern, see test_leader_failover.ts);
 * bounded poll on the sleeper exit event for terminate/wait(timeout=5);
 * assertRaises(FirewallError) -> throws-check on .code; kwargs -> options objects. */

import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { DatabaseSync } from "node:sqlite";

import { open_db } from "../src/db.ts";
import { extract_mentions, FirewallError } from "../src/firewall.ts";
import { claim_leader } from "../src/leader.ts";
import {
  ack_messages,
  fetch_inbox,
  list_board_posts,
  post_board_message,
  register_session,
  reply_message,
  wait_for_messages,
} from "../src/messaging.ts";
import { read_spool_since } from "../src/spool.ts";

const CLI_PATH = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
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

function throwsFirewall(fn: () => unknown, code: string): void {
  let caught: unknown = null;
  try { fn(); } catch (e) { caught = e; }
  assert.ok(caught instanceof FirewallError, String(caught));
  assert.equal((caught as FirewallError).code, code);
}

class SharedBoardTests {
  tmp = "";
  root = "";
  conn!: DatabaseSync;

  setUp(): void {
    this.tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ab-board-"));
    this.root = path.join(this.tmp, "bus");
    this.conn = open_db(this.root);
    const base = {
      project: "proj-b",
      cwd: this.root,
      listen_mode: "normal",
      pid: process.pid,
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
      session_id: "claude:wa",
      alias: "worker-a",
      role: "worker",
    });
    register_session(this.conn, {
      ...base,
      session_id: "agy:wb",
      alias: "worker-b",
      role: "worker",
    });
    register_session(this.conn, {
      ...base,
      session_id: "opencode:wc",
      alias: "worker-c",
      role: "worker",
    });
  }

  tearDown(): void {
    try { this.conn.close(); } catch { /* already closed */ }
    fs.rmSync(this.tmp, { recursive: true, force: true });
  }
}

describe("SharedBoardTests", () => {
  let c: SharedBoardTests;
  beforeEach(() => { c = new SharedBoardTests(); c.setUp(); });
  afterEach(() => c.tearDown());

  test("test_code_safe_mention_extraction", () => {
    const body =
      "Please review @worker-a and @agy:wb.\n" +
      "Ignore `@decorator` and dev@example.com.\n" +
      "```python\n" +
      "@pytest.fixture\n" +
      "def f(): pass\n" +
      "```\n";
    assert.deepEqual(extract_mentions(body), ["@worker-a", "agy:wb"]);
  });

  test("test_selective_mention_wake_late_joiner_visibility_and_public_reply", () => {
    const post = post_board_message(c.conn, {
      from_session: "pi:orch",
      subject: "Sprint Brief",
      body: "@worker-a and @worker-b own auth & ui slices.",
      project: "proj-b",
      root: c.root,
    });
    assert.equal(post["visibility"], "board");
    assert.deepEqual(new Set(post["notified"] as string[]), new Set(["claude:wa", "agy:wb"]));

    // worker-c received zero spool wakes and empty inbox
    assert.deepEqual(read_spool_since("opencode:wc", 0, c.root)[0], []);
    const [wc_msgs] = fetch_inbox(c.conn, { session_id: "opencode:wc" });
    assert.deepEqual(wc_msgs, []);

    // worker-a wakes via wait_for_messages, sees board visibility, and replies publicly
    const wa_wake = wait_for_messages({
      session_id: "claude:wa",
      project: "proj-b",
      timeout: 2.0,
      coalesce_ms: 10,
      heartbeat_interval: 0,
      root: c.root,
    });
    assert.equal(wa_wake["status"], "received");
    assert.ok(String(wa_wake["digest"]).includes("visibility=board"), String(wa_wake["digest"]));

    const rep = reply_message(c.conn, {
      from_session: "claude:wa",
      parent_msg_id: post["id"] as string,
      body: "Auth done! @worker-b ready for UI integration.",
      root: c.root,
    });
    assert.equal(rep["visibility"], "board");
    assert.equal(rep["thread_id"], post["thread_id"]);
    // Public reply auto-mentioned parent author (@orch) + @worker-b
    assert.deepEqual(new Set(rep["notified"] as string[]), new Set(["pi:orch", "agy:wb"]));

    // Late-joining session sees full public board history
    register_session(c.conn, {
      session_id: "pi:late",
      project: "proj-b",
      cwd: c.root,
      alias: "late",
      pid: process.pid,
      root: c.root,
    });
    const feed = list_board_posts(c.conn, { project: "proj-b" });
    assert.equal(feed["count"], 2);

    // Private reply opts out of board visibility (and auto-acks post["id"] mention for agy:wb)
    const priv = reply_message(c.conn, {
      from_session: "agy:wb",
      parent_msg_id: post["id"] as string,
      body: "Private note for orch",
      private: true,
      root: c.root,
    });
    assert.equal(priv["visibility"], "direct");
    assert.equal(list_board_posts(c.conn, { project: "proj-b" })["count"], 2);

    // Unknown mention fails closed by default
    throwsFirewall(
      () =>
        post_board_message(c.conn, {
          from_session: "pi:orch",
          subject: "Typo",
          body: "Ping @nonexistent",
          project: "proj-b",
          root: c.root,
        }),
      "UNKNOWN_ALIAS",
    );

    // post["id"] was already auto-acked by reply_message; rep["id"] acks cleanly now
    assert.equal(
      ack_messages(c.conn, {
        session_id: "agy:wb",
        message_ids: [post["id"] as string, rep["id"] as string],
      }),
      1,
    );
  });

  test("test_idempotency_pagination_and_human_cli_fallback", () => {
    const r1 = post_board_message(c.conn, {
      from_session: "pi:orch",
      subject: "Brief",
      body: "@worker-a start",
      project: "proj-b",
      idempotency_key: "brief-v1",
      root: c.root,
    });
    const r2 = post_board_message(c.conn, {
      from_session: "pi:orch",
      subject: "Brief",
      body: "@worker-a start",
      project: "proj-b",
      idempotency_key: "brief-v1",
      root: c.root,
    });
    assert.equal(r1["id"], r2["id"]);
    assert.ok(r2["idempotent_replay"]);

    throwsFirewall(
      () =>
        post_board_message(c.conn, {
          from_session: "pi:orch",
          subject: "Brief",
          body: "@worker-a changed",
          project: "proj-b",
          idempotency_key: "brief-v1",
          root: c.root,
        }),
      "IDEMPOTENCY_KEY_REUSED",
    );

    // Human CLI post without Harness env vars
    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      AGENT_BUS_DIR: c.root,
    };
    for (const k of [
      "PI_SESSION_ID",
      "CLAUDE_CODE_SESSION_ID",
      "ANTIGRAVITY_CONVERSATION_ID",
      "OPENCODE_SESSION_ID",
      "AGENT_BUS_SESSION_ID",
      "AGENT_BUS_OWNER_PID",
    ]) {
      delete env[k];
    }
    const proc = spawnSync(
      process.execPath,
      [
        CLI_PATH,
        "post",
        "--project",
        "proj-b",
        "--subject",
        "Human Note",
        "--body",
        "@orch prioritize tests",
      ],
      { capture_output: true, encoding: "utf8", env } as never,
    ) as unknown as { status: number | null; stderr: string; stdout: string };
    assert.equal(proc.status, 0, proc.stderr);
    const page1 = list_board_posts(c.conn, { project: "proj-b", limit: 1 });
    assert.equal(page1["count"], 1);
    assert.ok(page1["has_more"]);
    const page2 = list_board_posts(c.conn, {
      project: "proj-b",
      after_seq: page1["next_after_seq"] as number,
      limit: 5,
    });
    assert.equal(page2["count"], 1);
    assert.ok(
      String((page2["posts"] as Dict[])[0]!["from_session"]).startsWith("human:"),
      JSON.stringify(page2["posts"]),
    );
  });

  test("test_master_failover_adopts_unacked_board_mentions", async () => {
    const { child, exited } = spawnSleeper();
    try {
      assert.ok(typeof child.pid === "number", "sleeper pid");
      register_session(c.conn, {
        session_id: "pi:m1",
        project: "proj-b",
        cwd: c.root,
        alias: "m1",
        role: "orchestrator",
        mode: "orchestrator",
        pid: child.pid,
        root: c.root,
      });
      claim_leader(c.conn, { session_id: "pi:m1", project: "proj-b", root: c.root });
      const esc = post_board_message(c.conn, {
        from_session: "claude:wa",
        subject: "Schema blocker",
        body: "@m1 need owner decision on column type",
        kind: "decision.needed",
        project: "proj-b",
        root: c.root,
      });
      await terminateAndWait(child, exited);

      const takeover = claim_leader(c.conn, { session_id: "pi:orch", project: "proj-b", root: c.root });
      assert.ok(takeover["takeover"]);
      assert.ok(
        (takeover["adopted_messages"] as Dict[]).some((m: Dict) => m["id"] === esc["id"]),
        JSON.stringify(takeover["adopted_messages"]),
      );
      const [orch_msgs] = fetch_inbox(c.conn, { session_id: "pi:orch", project: "proj-b" });
      assert.ok(
        orch_msgs.some((m: Dict) => m["id"] === esc["id"] && m["visibility"] === "board"),
      );
    } finally {
      if (!exited()) {
        child.kill("SIGKILL");
        await waitFor(exited, 5000).catch(() => undefined);
      }
    }
  });
});
