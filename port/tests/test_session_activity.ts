/** Zero-token per-session activity: busy/idle pushes from hooks + derived `doing` label.
 * Mechanical 1:1 port of tests/test_session_activity.py to node:test.
 * Adaptations: Claude hook subprocess (adapters/claude/hooks/session-hook.py) ->
 * spawnSync node ../adapters/claude/session-hook.ts; the `agent-bus` PATH shim
 * execs `node ../src/cli.ts` instead of the Python bin/agent-bus; kwargs ->
 * options objects. */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { DatabaseSync } from "node:sqlite";

import { open_db } from "../src/db.ts";
import { add_task, init_swarm, update_task } from "../src/ledger.ts";
import {
  claim_queue_task,
  heartbeat_session,
  pause_quota,
  register_session,
  send_message,
} from "../src/messaging.ts";
import { build_status, format_status_text } from "../src/watch.ts";

const CLI_PATH = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const CLAUDE_HOOK = fileURLToPath(new URL("../adapters/claude/session-hook.ts", import.meta.url));
const PROJECT = "proj-act";

type Dict = Record<string, unknown>;

class SessionActivityTests {
  tmp = "";
  root = "";
  conn!: DatabaseSync;

  setUp(): void {
    this.tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ab-activity-"));
    this.root = path.join(this.tmp, "bus");
    this.conn = open_db(this.root);
    for (const sid of ["pi:orch", "claude:w1"]) {
      register_session(this.conn, {
        session_id: sid,
        project: PROJECT,
        cwd: this.root,
        pid: process.pid,
        root: this.root,
      });
    }
  }

  tearDown(): void {
    try { this.conn.close(); } catch { /* already closed */ }
    fs.rmSync(this.tmp, { recursive: true, force: true });
  }

  _doing(session_id: string): unknown {
    const sessions = build_status(this.conn, { project: PROJECT })["sessions"] as Dict[];
    const found = sessions.find((s: Dict) => s["session_id"] === session_id);
    assert.ok(found !== undefined, `session ${session_id} in status`);
    return found!["doing"];
  }
}

describe("SessionActivityTests", () => {
  let c: SessionActivityTests;
  beforeEach(() => { c = new SessionActivityTests(); c.setUp(); });
  afterEach(() => c.tearDown());

  test("test_doing_is_none_without_claimed_work", () => {
    assert.equal(c._doing("claude:w1"), null);
  });

  test("test_doing_shows_claimed_queue_message_subject", () => {
    send_message(c.conn, {
      from_session: "pi:orch",
      to_target: "queue:any/worker",
      kind: "task.assign",
      subject: "Fix login redirect",
      body: "details",
      project: PROJECT,
      root: c.root,
    });
    const [claimed] = claim_queue_task(c.conn, {
      session_id: "claude:w1",
      project: PROJECT,
      queues: ["queue:any/worker"],
    });
    assert.ok(claimed !== null);
    assert.equal(c._doing("claude:w1"), "Fix login redirect");
    assert.ok(
      format_status_text(build_status(c.conn, { project: PROJECT })).includes(
        'doing="Fix login redirect"',
      ),
    );
  });

  test("test_doing_prefers_working_swarm_task_title", () => {
    init_swarm(c.conn, { project: PROJECT, title: "Sprint", created_by: "pi:orch", root: c.root });
    const task = add_task(c.conn, {
      project: PROJECT,
      title: "Extract verifier",
      owner_ref: "claude:w1",
    });
    assert.equal(c._doing("claude:w1"), null); // pending is not "doing"
    update_task(c.conn, { task_id: task["id"] as string, state: "working" });
    assert.equal(c._doing("claude:w1"), "Extract verifier");
  });

  test("test_busy_push_does_not_clear_quota_pause", () => {
    pause_quota(c.conn, { session_id: "claude:w1", reason: "rate limit" });
    for (const status of ["busy", "idle"]) {
      const rec = heartbeat_session(c.conn, { session_id: "claude:w1", status });
      assert.equal(rec["status"], "paused_quota");
    }
    assert.equal(heartbeat_session(c.conn, { session_id: "pi:orch", status: "busy" })["status"], "busy");
  });

  test("test_claude_hook_pushes_busy_on_prompt_and_idle_on_stop", async () => {
    const shim_dir = path.join(c.tmp, "shim");
    fs.mkdirSync(shim_dir);
    const shim = path.join(shim_dir, "agent-bus");
    fs.writeFileSync(shim, `#!/bin/sh\nexec ${process.execPath} ${CLI_PATH} "$@"\n`, "utf8");
    fs.chmodSync(shim, 0o755);
    const fakehome = path.join(c.tmp, "fakehome");
    fs.mkdirSync(fakehome);
    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      AGENT_BUS_DIR: c.root,
      AGENT_BUS_OWNER_PID: String(process.pid), // live owner, so reaping keeps the session
      PATH: `${shim_dir}:${process.env["PATH"] ?? ""}`,
      HOME: fakehome,
    };

    const runHook = (event: string, payload: Dict): string => {
      const proc = spawnSync(process.execPath, [CLAUDE_HOOK, event], {
        input: JSON.stringify(payload),
        encoding: "utf8",
        env,
      });
      assert.equal(proc.status, 0, proc.stderr);
      return proc.stdout.trim();
    };

    const status = (): string | null => {
      const row = c.conn
        .prepare("SELECT status FROM sessions WHERE session_id = 'claude:cl-1'")
        .get() as Dict | undefined;
      return row === undefined ? null : String(row["status"]);
    };

    // Bounded poll: the hook's CLI calls carry the Python-parity 5s timeout, and a
    // TS CLI cold start under load can exceed it (the hook then returns `{}` without
    // the bus write landing). Hook events are idempotent, so retry until the DB
    // shows the expected status (60s bounded), asserting `{}` on every attempt.
    const runHookUntil = async (event: string, payload: Dict, want: string | null): Promise<string> => {
      const deadline = Date.now() + 60000;
      let out = "";
      for (;;) {
        out = runHook(event, payload);
        assert.equal(out, "{}");
        if (want === null || status() === want) return out;
        assert.ok(Date.now() < deadline, `${event} never reached status=${want} (got ${String(status())})`);
        await new Promise((r) => setTimeout(r, 250));
      }
    };

    const base: Dict = { session_id: "cl-1", cwd: c.root };
    await runHookUntil("session_start", base, "online");
    // UserPromptSubmit stdout is model context: hook must emit only empty JSON.
    await runHookUntil("user_prompt", base, "busy");
    assert.equal(status(), "busy");
    const stopOut = await runHookUntil("stop", { ...base, stop_hook_active: false }, "idle");
    assert.deepEqual(JSON.parse(stopOut), {});
    assert.equal(status(), "idle");
  });
});
