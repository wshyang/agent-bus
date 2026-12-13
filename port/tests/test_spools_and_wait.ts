/** Tests for priority spool tiers, coalescing waiter, and agy/claude hook adapters.
 * Mechanical 1:1 port of tests/test_spools_and_wait.py to node:test.
 * Adaptations: Python threads driving a blocking wait_for_messages ->
 * `agent-bus wait` child process (spawn node ../src/cli.ts ... --json wait)
 * with bounded async polls on is_waiter_active / child exit (the port's
 * wait_for_messages is synchronous, so it cannot run on a thread); file-watch
 * timing -> bounded polls with the same deadlines/assertions;
 * hook subprocesses (adapters/agy|claude/hooks/*.py) -> spawnSync node
 * ../adapters/{agy/bus-hook,claude/session-hook}.ts via the same PATH shim
 * (shim execs node ../src/cli.ts), re-invoking the idempotent hook until the
 * expected output lands (60s bounded) because the hooks' Python-parity 5s CLI
 * timeout can trip on a cold TS CLI under load; SpoolWatcher.uses_kqueue is
 * always false in the port (polling watcher), asserted as such;
 * kwargs -> options objects. */

import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { DatabaseSync } from "node:sqlite";

import { immediate_tx, open_db } from "../src/db.ts";
import {
  fetch_inbox,
  register_session,
  send_message,
  set_listen_mode,
  wait_for_messages,
} from "../src/messaging.ts";
import {
  acquire_waiter_lock,
  append_spool,
  is_waiter_active,
  read_spool_since,
  release_waiter_lock,
  SpoolWatcher,
} from "../src/spool.ts";

const CLI_PATH = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const AGY_HOOK = fileURLToPath(new URL("../adapters/agy/bus-hook.ts", import.meta.url));
const CLAUDE_HOOK = fileURLToPath(new URL("../adapters/claude/session-hook.ts", import.meta.url));

type Dict = Record<string, unknown>;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Bounded poll until pred() holds (file-watch timing substitute). */
async function pollUntil(
  pred: () => boolean,
  timeoutMs: number,
  what: string,
  intervalMs = 25,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await sleep(intervalMs);
  }
  assert.ok(pred(), `${what} not satisfied within ${timeoutMs}ms`);
}

interface WaitChild {
  child: ChildProcess;
  result: Promise<Dict>;
  stderrText: () => string;
}

function spawnCliWait(session_id: string, root: string, timeoutSecs: number, coalesceMs: number): WaitChild {
  const child = spawn(
    process.execPath,
    [
      CLI_PATH,
      "--bus-dir",
      root,
      "--session",
      session_id,
      "--json",
      "wait",
      "--timeout",
      String(timeoutSecs),
      "--coalesce-ms",
      String(coalesceMs),
    ],
    {
      env: { ...process.env, AGENT_BUS_DIR: root },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (d: Buffer) => { stdout += d.toString("utf8"); });
  child.stderr?.on("data", (d: Buffer) => { stderr += d.toString("utf8"); });
  const result = new Promise<Dict>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => {
      try {
        resolve(JSON.parse(stdout.trim() || "{}") as Dict);
      } catch {
        reject(new Error(`wait child exit=${String(code)} unparseable stdout=${stdout} stderr=${stderr}`));
      }
    });
  });
  // Avoid unhandled rejection if a test fails before awaiting.
  result.catch(() => undefined);
  return { child, result, stderrText: () => stderr };
}

async function awaitWaitChild(w: WaitChild, timeoutMs: number): Promise<Dict> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      w.child.kill("SIGKILL");
      reject(new Error(`wait child did not exit within ${timeoutMs}ms; stderr=${w.stderrText()}`));
    }, timeoutMs);
  });
  try {
    return await Promise.race([w.result, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

class SpoolsWaitAndHooksTests {
  tmp = "";
  root = "";
  conn!: DatabaseSync;

  setUp(): void {
    this.tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ab-spools-"));
    this.root = path.join(this.tmp, "bus");
    this.conn = open_db(this.root);
  }

  tearDown(): void {
    try { this.conn.close(); } catch { /* already closed */ }
    fs.rmSync(this.tmp, { recursive: true, force: true });
  }

  _shimEnv(shimDirName: string, homeName: string): { env: Record<string, string>; shimDir: string } {
    const shim_dir = path.join(this.tmp, shimDirName);
    fs.mkdirSync(shim_dir);
    const shim = path.join(shim_dir, "agent-bus");
    fs.writeFileSync(shim, `#!/bin/sh\nexec ${process.execPath} ${CLI_PATH} "$@"\n`, "utf8");
    fs.chmodSync(shim, 0o755);
    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      AGENT_BUS_DIR: this.root,
      PATH: `${shim_dir}:${process.env["PATH"] ?? ""}`,
      HOME: path.join(this.tmp, homeName),
    };
    fs.mkdirSync(env["HOME"] as string, { recursive: true });
    return { env, shimDir: shim_dir };
  }

  _runHookOnce(
    script: string,
    args: string[],
    payload: Dict,
    env: Record<string, string>,
  ): Dict {
    const proc = spawnSync(process.execPath, [script, ...args], {
      input: JSON.stringify(payload),
      encoding: "utf8",
      env,
    });
    assert.equal(proc.status, 0, proc.stderr);
    return JSON.parse(proc.stdout) as Dict;
  }

  /** Idempotent-hook retry under load: re-invoke until `pred` accepts the output (60s bounded). */
  async _runHookUntil(
    script: string,
    args: string[],
    payload: Dict,
    env: Record<string, string>,
    pred: (out: Dict) => boolean,
    what: string,
  ): Promise<Dict> {
    const deadline = Date.now() + 60000;
    for (;;) {
      const out = this._runHookOnce(script, args, payload, env);
      if (pred(out)) return out;
      assert.ok(Date.now() < deadline, `${what}: hook never produced expected output`);
      await sleep(250);
    }
  }
}

describe("SpoolsWaitAndHooksTests", () => {
  let c: SpoolsWaitAndHooksTests;
  beforeEach(() => { c = new SpoolsWaitAndHooksTests(); c.setUp(); });
  afterEach(() => c.tearDown());

  test("test_low_priority_never_spools_or_auto_injects", () => {
    register_session(c.conn, { session_id: "pi:s1", project: "p1", cwd: c.root, pid: process.pid, root: c.root });
    register_session(c.conn, {
      session_id: "agy:s2", project: "p1", cwd: c.root, listen_mode: "normal", pid: process.pid, root: c.root,
    });

    send_message(c.conn, {
      from_session: "pi:s1",
      to_target: "agy:s2",
      kind: "notice", // explicit low priority stays pull-only
      priority: "low",
      subject: "FYI only",
      body: "Background status",
      project: "p1",
      root: c.root,
    });

    const [recs] = read_spool_since("agy:s2", 0, c.root);
    assert.deepEqual(recs, [], "low-priority message must never enter push spool");

    const [default_inbox] = fetch_inbox(c.conn, { session_id: "agy:s2" });
    assert.deepEqual(default_inbox, []);

    const [all_inbox] = fetch_inbox(c.conn, { session_id: "agy:s2", include_low: true });
    assert.equal(all_inbox.length, 1);
    assert.equal(all_inbox[0]!["priority"], "low");
  });

  test("test_direct_notice_defaults_normal_and_spools", () => {
    register_session(c.conn, { session_id: "pi:s1", project: "p1", cwd: c.root, pid: process.pid, root: c.root });
    register_session(c.conn, {
      session_id: "agy:s2", project: "p1", cwd: c.root, listen_mode: "normal", pid: process.pid, root: c.root,
    });

    const sent = send_message(c.conn, {
      from_session: "pi:s1",
      to_target: "agy:s2",
      kind: "notice", // direct notice defaults to normal now
      subject: "FYI only",
      body: "Background status",
      project: "p1",
      root: c.root,
    });
    assert.equal(sent["priority"], "normal");
    const [recs] = read_spool_since("agy:s2", 0, c.root);
    assert.equal(recs.length, 1, "direct notice must enter push spool");
  });

  test("test_wait_coalesces_normal_burst_and_urgent_wakes_immediately", async () => {
    register_session(c.conn, { session_id: "pi:s1", project: "p1", cwd: c.root, pid: process.pid, root: c.root });
    register_session(c.conn, {
      session_id: "agy:s2", project: "p1", cwd: c.root, listen_mode: "normal", pid: process.pid, root: c.root,
    });

    // Python: sender thread sleeps 0.15s then sends Q1, +0.05s Q2, while the
    // main thread blocks in wait_for_messages(coalesce_ms=250). Port: the wait
    // runs in a CLI child; senders run here once the waiter lock is held.
    const w = spawnCliWait("agy:s2", c.root, 5, 250);
    try {
      await pollUntil(() => is_waiter_active("agy:s2", c.root), 30000, "waiter lock held");
      await sleep(150);
      send_message(c.conn, {
        from_session: "pi:s1", to_target: "agy:s2", kind: "query",
        subject: "Q1", body: "First", project: "p1", root: c.root,
      });
      await sleep(50);
      send_message(c.conn, {
        from_session: "pi:s1", to_target: "agy:s2", kind: "query",
        subject: "Q2", body: "Second", project: "p1", root: c.root,
      });
      const res = await awaitWaitChild(w, 10000);
      assert.equal(res["status"], "received");
      assert.equal((res["messages"] as unknown[]).length, 2);
      assert.ok(String(res["digest"]).includes("coalesced-digest count=2"), String(res["digest"]));
    } finally {
      if (w.child.exitCode === null) w.child.kill("SIGKILL");
    }

    // Urgent breaks immediately even with a huge coalesce window.
    // Python measures from wait entry; the port measures from the waiter lock
    // being held (CLI cold start excluded, same staging point).
    const w2 = spawnCliWait("agy:s2", c.root, 5, 3000);
    try {
      await pollUntil(() => is_waiter_active("agy:s2", c.root), 30000, "waiter lock held (urgent)");
      const start = Date.now();
      await sleep(100);
      send_message(c.conn, {
        from_session: "pi:s1", to_target: "agy:s2", kind: "blocker",
        subject: "Stop", body: "Blocked now", project: "p1", root: c.root,
      });
      const res_u = await awaitWaitChild(w2, 10000);
      const elapsed = (Date.now() - start) / 1000;
      assert.equal(res_u["status"], "received");
      assert.ok(elapsed < 1.5, `Urgent message must bypass normal coalesce window (took ${elapsed}s)`);
    } finally {
      if (w2.child.exitCode === null) w2.child.kill("SIGKILL");
    }
  });

  test("test_agy_and_claude_hooks_end_to_end", async () => {
    const { env } = c._shimEnv("shim", "fakehome");

    // 1. agy SessionStart registers session (listen_mode=normal by default).
    const out = await c._runHookUntil(
      AGY_HOOK, [],
      { hookEventName: "SessionStart", conversationId: "conv-1", cwd: c.root },
      env,
      (o) => Object.keys(o).length === 0 &&
        c.conn.prepare("SELECT 1 AS one FROM sessions WHERE session_id = 'agy:conv-1'").get() !== undefined,
      "agy SessionStart registers",
    );
    assert.deepEqual(out, {});

    register_session(c.conn, { session_id: "pi:sender", project: "_global", cwd: c.root, pid: process.pid, root: c.root });
    send_message(c.conn, {
      from_session: "pi:sender", to_target: "agy:conv-1", kind: "query",
      subject: "Hi", body: "Hello agy", project: "_global", root: c.root,
    });

    // After opting out (listen_mode=off), PreInvocation stays completely silent (zero pollution).
    set_listen_mode(c.conn, { session_id: "agy:conv-1", listen_mode: "off" });
    const out_silent = await c._runHookUntil(
      AGY_HOOK, [],
      { hookEventName: "PreInvocation", conversationId: "conv-1", cwd: c.root },
      env,
      (o) => Object.keys(o).length === 0,
      "agy PreInvocation silent when off",
    );
    assert.deepEqual(out_silent, {});

    // Enable listening -> PreInvocation injects coalesced digest.
    set_listen_mode(c.conn, { session_id: "agy:conv-1", listen_mode: "normal" });
    const out_inj = await c._runHookUntil(
      AGY_HOOK, [],
      { hookEventName: "PreInvocation", conversationId: "conv-1", cwd: c.root },
      env,
      (o) => "injectSteps" in o,
      "agy PreInvocation injects",
    );
    assert.ok("injectSteps" in out_inj);
    assert.ok(
      String(((out_inj["injectSteps"] as Dict[])[0]!["systemMessage"] as Dict)["systemMessage"]).includes("Hello agy"),
    );

    // Urgent message during turn -> Stop returns continue (unless continuationActive=True).
    send_message(c.conn, {
      from_session: "pi:sender", to_target: "agy:conv-1", kind: "blocker",
      subject: "Urgent!", body: "Hold fire", project: "_global", root: c.root,
    });
    const out_stop_skip = await c._runHookUntil(
      AGY_HOOK, [],
      { hookEventName: "Stop", conversationId: "conv-1", continuationActive: true, cwd: c.root },
      env,
      (o) => Object.keys(o).length === 0,
      "agy Stop skipped when continuationActive",
    );
    assert.deepEqual(out_stop_skip, {});
    const out_stop = await c._runHookUntil(
      AGY_HOOK, [],
      { hookEventName: "Stop", conversationId: "conv-1", continuationActive: false, cwd: c.root },
      env,
      (o) => o["decision"] === "continue",
      "agy Stop continues on urgent",
    );
    assert.equal(out_stop["decision"], "continue");
    assert.ok(String(out_stop["reason"]).includes("Hold fire"), String(out_stop["reason"]));

    // Mid-turn normal message -> Stop also wakes agy when continuationActive=False.
    send_message(c.conn, {
      from_session: "pi:sender", to_target: "agy:conv-1", kind: "query",
      subject: "Midturn", body: "Normal ping", project: "_global", root: c.root,
    });
    const out_stop_norm = await c._runHookUntil(
      AGY_HOOK, [],
      { hookEventName: "Stop", conversationId: "conv-1", continuationActive: false, cwd: c.root },
      env,
      (o) => o["decision"] === "continue" && String(o["reason"]).includes("Normal ping"),
      "agy Stop continues on normal",
    );
    assert.equal(out_stop_norm["decision"], "continue");
    assert.ok(String(out_stop_norm["reason"]).includes("Normal ping"));

    // 2. Claude hook SessionStart + Stop urgent check.
    const out_cl = await c._runHookUntil(
      CLAUDE_HOOK, ["session_start"],
      { session_id: "cl-99", cwd: c.root },
      env,
      (o) => Object.keys(o).length === 0 &&
        c.conn.prepare("SELECT 1 AS one FROM sessions WHERE session_id = 'claude:cl-99'").get() !== undefined,
      "claude SessionStart registers",
    );
    assert.deepEqual(out_cl, {});
    set_listen_mode(c.conn, { session_id: "claude:cl-99", listen_mode: "normal" });
    send_message(c.conn, {
      from_session: "pi:sender", to_target: "claude:cl-99", kind: "blocker",
      subject: "Urgent claude", body: "Check this", project: "_global", root: c.root,
    });
    const out_cl_stop = await c._runHookUntil(
      CLAUDE_HOOK, ["stop"],
      { session_id: "cl-99", stop_hook_active: false, cwd: c.root },
      env,
      (o) => o["decision"] === "block",
      "claude Stop blocks on urgent",
    );
    assert.equal(out_cl_stop["decision"], "block");
    assert.ok(String(out_cl_stop["reason"]).includes("Check this"), String(out_cl_stop["reason"]));
  });

  test("test_post_commit_spool_rollback_and_kqueue_watcher", () => {
    register_session(c.conn, { session_id: "agy:rb", project: "p1", cwd: c.root, pid: process.pid, root: c.root });
    // Rolled-back transaction must NOT emit phantom wake records to the spool.
    try {
      immediate_tx(c.conn, () => {
        append_spool("agy:rb", { id: "phantom", priority: "urgent" }, c.root, { conn: c.conn });
        throw new Error("boom");
      });
    } catch (e) {
      assert.ok(e instanceof Error && e.message === "boom", String(e));
    }
    const [recs] = read_spool_since("agy:rb", 0, c.root);
    assert.deepEqual(recs, []);

    const watcher = new SpoolWatcher("agy:rb", c.root);
    try {
      // Python asserts uses_kqueue on kqueue platforms; the port watcher is
      // polling-based (no kqueue in Node stdlib), so uses_kqueue stays False.
      assert.equal(watcher.uses_kqueue, false);
    } finally {
      watcher.close();
    }
  });

  test("test_waiter_flock_exclusivity_and_instant_listen_off_wake", async () => {
    register_session(c.conn, { session_id: "pi:s1", project: "p1", cwd: c.root, pid: process.pid, root: c.root });
    register_session(c.conn, {
      session_id: "agy:w1", project: "p1", cwd: c.root, listen_mode: "normal", pid: process.pid, root: c.root,
    });
    assert.equal(is_waiter_active("agy:w1", c.root), false);

    // Python: waiter thread + bounded poll on is_waiter_active. Port: CLI child.
    const w = spawnCliWait("agy:w1", c.root, 10, 200);
    try {
      await pollUntil(() => is_waiter_active("agy:w1", c.root), 30000, "waiter lock held");
      assert.ok(is_waiter_active("agy:w1", c.root));

      // Second concurrent waiter must immediately report already_waiting.
      const dup = wait_for_messages({ session_id: "agy:w1", timeout: 5.0, heartbeat_interval: 0, root: c.root });
      assert.equal(dup["status"], "already_waiting");

      // Toggling listen_mode=off bumps spool mtime (zero bytes appended) and wakes the waiter immediately.
      const [spool_before] = read_spool_since("agy:w1", 0, c.root);
      const t0 = Date.now();
      set_listen_mode(c.conn, { session_id: "agy:w1", listen_mode: "off", root: c.root });
      const res = await awaitWaitChild(w, 15000);
      const elapsed = (Date.now() - t0) / 1000;
      assert.equal(res["status"], "listen_off");
      assert.ok(elapsed < 1.5, `listen_off wake must be instant (took ${elapsed}s)`);
      assert.equal(is_waiter_active("agy:w1", c.root), false);
      const [spool_after] = read_spool_since("agy:w1", 0, c.root);
      assert.deepEqual(spool_before, spool_after);
    } finally {
      if (w.child.exitCode === null) w.child.kill("SIGKILL");
    }
  });

  test("test_wait_ignores_empty_drain_race_and_keeps_waiting", async () => {
    register_session(c.conn, { session_id: "pi:s1", project: "p1", cwd: c.root, pid: process.pid, root: c.root });
    register_session(c.conn, {
      session_id: "agy:race", project: "p1", cwd: c.root, listen_mode: "normal", pid: process.pid, root: c.root,
    });

    const w = spawnCliWait("agy:race", c.root, 5, 250);
    try {
      await pollUntil(() => is_waiter_active("agy:race", c.root), 30000, "waiter lock held");
      await sleep(100);
      // Message 1 starts wait's coalesce window, then PreInvocation steals it before coalesce ends.
      send_message(c.conn, {
        from_session: "pi:s1", to_target: "agy:race", kind: "query",
        subject: "Stolen", body: "Drained by hook", project: "p1", root: c.root,
      });
      await sleep(80);
      const [stolen] = fetch_inbox(c.conn, {
        session_id: "agy:race", include_delivered: false, mark_delivered: true,
      });
      assert.equal(stolen.length, 1);
      // After coalesce window passes, send Message 2 — waiter must still be alive to deliver it.
      await sleep(350);
      send_message(c.conn, {
        from_session: "pi:s1", to_target: "agy:race", kind: "query",
        subject: "Real", body: "Delivered by wait", project: "p1", root: c.root,
      });
      const res = await awaitWaitChild(w, 15000);
      assert.equal(res["status"], "received");
      assert.equal((res["messages"] as Dict[]).length, 1);
      assert.equal((res["messages"] as Dict[])[0]!["subject"], "Real");
    } finally {
      if (w.child.exitCode === null) w.child.kill("SIGKILL");
    }
  });

  test("test_agy_hook_waiter_coordination_and_auto_rearm_guard", async () => {
    const { env: base_env } = c._shimEnv("shim2", "fakehome2");

    const runHook = async (
      payload: Dict,
      pred: (out: Dict) => boolean,
      what: string,
      extra_env: Record<string, string> | null = null,
    ): Promise<Dict> => {
      const env = extra_env === null ? base_env : { ...base_env, ...extra_env };
      return c._runHookUntil(AGY_HOOK, [], payload, env, pred, what);
    };

    // Env-var parity on SessionStart.
    await runHook(
      { hookEventName: "SessionStart", conversationId: "conv-w", cwd: c.root },
      () =>
        c.conn.prepare("SELECT model FROM sessions WHERE session_id = 'agy:conv-w'").get() !== undefined &&
        (c.conn.prepare("SELECT model FROM sessions WHERE session_id = 'agy:conv-w'").get() as Dict)["model"] ===
          "gemini-3-pro",
      "agy SessionStart env parity",
      {
        AGENT_BUS_LISTEN: "normal",
        AGENT_BUS_ROLE: "worker",
        AGENT_BUS_MODE: "subagent-host",
        AGENT_BUS_ALIAS: "agy-w",
        AGENT_BUS_MODEL: "gemini-3-pro",
      },
    );
    const row = c.conn.prepare("SELECT * FROM sessions WHERE session_id = 'agy:conv-w'").get() as Dict;
    assert.ok(row !== undefined);
    assert.equal(row["role"], "worker");
    assert.equal(row["mode"], "subagent-host");
    assert.equal(row["alias"], "agy-w");
    assert.equal(row["model"], "gemini-3-pro");

    // Stop on clean NO_TOOL_CALL without waiter prompts to arm background waiter (--queues for subagent-host).
    const out_rearm = await runHook(
      {
        hookEventName: "Stop",
        conversationId: "conv-w",
        continuationActive: false,
        terminationReason: "NO_TOOL_CALL",
        cwd: c.root,
      },
      (o) => o["decision"] === "continue",
      "agy Stop rearm prompt",
    );
    assert.equal(out_rearm["decision"], "continue");
    // Waiter is pinned to this conversation so a stale process-level env id cannot hijack it.
    assert.ok(
      String(out_rearm["reason"]).includes(
        "agent-bus --session agy:conv-w wait --once --heartbeat --coalesce-ms 1500 --queues",
      ),
      String(out_rearm["reason"]),
    );

    // USER_CANCELED or AGENT_BUS_AGY_AUTO_WAIT=0 must never trap the user.
    const out_cancel = await runHook(
      {
        hookEventName: "Stop",
        conversationId: "conv-w",
        continuationActive: false,
        terminationReason: "USER_CANCELED",
        cwd: c.root,
      },
      (o) => Object.keys(o).length === 0,
      "agy Stop USER_CANCELED silent",
    );
    assert.deepEqual(out_cancel, {});
    const out_disabled = await runHook(
      {
        hookEventName: "Stop",
        conversationId: "conv-w",
        continuationActive: false,
        terminationReason: "NO_TOOL_CALL",
        cwd: c.root,
      },
      (o) => Object.keys(o).length === 0,
      "agy Stop auto-wait disabled silent",
      { AGENT_BUS_AGY_AUTO_WAIT: "0" },
    );
    assert.deepEqual(out_disabled, {});

    // When waiter flock IS held: Stop returns {}, PreInvocation leaves normal mail for waiter,
    // but still injects urgent mail immediately.
    register_session(c.conn, { session_id: "pi:sender2", project: "_global", cwd: c.root, pid: process.pid, root: c.root });
    const lock_fd = acquire_waiter_lock("agy:conv-w", c.root);
    assert.ok(lock_fd !== null && lock_fd !== undefined);
    try {
      const out_stop_armed = await runHook(
        {
          hookEventName: "Stop",
          conversationId: "conv-w",
          continuationActive: false,
          terminationReason: "NO_TOOL_CALL",
          cwd: c.root,
        },
        (o) => Object.keys(o).length === 0,
        "agy Stop silent while waiter armed",
      );
      assert.deepEqual(out_stop_armed, {});

      send_message(c.conn, {
        from_session: "pi:sender2", to_target: "agy:conv-w", kind: "query",
        subject: "Normal while armed", body: "Waiter should get this", project: "_global", root: c.root,
      });
      const out_pre_norm = await runHook(
        { hookEventName: "PreInvocation", conversationId: "conv-w", invocationNum: 1, cwd: c.root },
        (o) => Object.keys(o).length === 0,
        "agy PreInvocation leaves normal mail for waiter",
      );
      assert.deepEqual(out_pre_norm, {});

      send_message(c.conn, {
        from_session: "pi:sender2", to_target: "agy:conv-w", kind: "blocker",
        subject: "Urgent while armed", body: "Preempt immediately", project: "_global", root: c.root,
      });
      const out_pre_urg = await runHook(
        { hookEventName: "PreInvocation", conversationId: "conv-w", invocationNum: 1, cwd: c.root },
        (o) => "injectSteps" in o,
        "agy PreInvocation injects urgent while armed",
      );
      assert.ok("injectSteps" in out_pre_urg);
      const msg_text = String(
        ((out_pre_urg["injectSteps"] as Dict[])[0]!["systemMessage"] as Dict)["systemMessage"],
      );
      assert.ok(msg_text.includes("Preempt immediately"), msg_text);
      assert.ok(!msg_text.includes("Waiter should get this"), msg_text);
    } finally {
      release_waiter_lock(lock_fd);
    }

    // Mid-turn PreInvocation (invocationNum > 1) without waiter also ignores normal mail.
    const out_mid = await runHook(
      { hookEventName: "PreInvocation", conversationId: "conv-w", invocationNum: 2, cwd: c.root },
      (o) => Object.keys(o).length === 0,
      "agy mid-turn PreInvocation silent",
    );
    assert.deepEqual(out_mid, {});

    // AGENT_BUS_BRIDGE=1 silences the hook completely.
    const out_bridge = await runHook(
      { hookEventName: "PreInvocation", conversationId: "conv-w", invocationNum: 1, cwd: c.root },
      (o) => Object.keys(o).length === 0,
      "agy bridge silent",
      { AGENT_BUS_BRIDGE: "1" },
    );
    assert.deepEqual(out_bridge, {});
  });
});
