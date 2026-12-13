/** Claude monitor must follow in-process session-id changes (/clear, /resume) signalled by SessionStart.
 * Mechanical 1:1 port of tests/test_claude_monitor_rebind.py to node:test.
 * Adaptations: Python monitor (adapters/claude/bin/bus_monitor.py) ->
 * spawn node ../adapters/claude/bus-monitor.ts; Python hook
 * (adapters/claude/hooks/session-hook.py) -> spawnSync node
 * ../adapters/claude/session-hook.ts; select()+readline on the monitor pipe ->
 * bounded async poll (30s) over buffered stdout lines; time.sleep(1.0) ->
 * async delay; _wait_registered poll kept, with monitor restart (bounded
 * attempts) because the monitor's one-shot register call carries the
 * Python-parity 5s CLI timeout and a cold TS CLI under load can exceed it
 * (no owner pointer is then written and the monitor can never rebind);
 * the `agent-bus` PATH shim execs node ../src/cli.ts instead of bin/agent-bus. */

import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { DatabaseSync } from "node:sqlite";

import { open_db } from "../src/db.ts";
import {
  register_session,
  send_message,
  set_listen_mode,
} from "../src/messaging.ts";

const CLI_PATH = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const CLAUDE_HOOK = fileURLToPath(new URL("../adapters/claude/session-hook.ts", import.meta.url));
const CLAUDE_MONITOR = fileURLToPath(new URL("../adapters/claude/bus-monitor.ts", import.meta.url));

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

type Dict = Record<string, unknown>;

class ClaudeMonitorRebindTests {
  tmp = "";
  root = "";
  conn!: DatabaseSync;
  env: Record<string, string> = {};
  monitor: ChildProcess | null = null;
  monitorExited = false;
  lines: string[] = [];
  partial = "";
  monitorStderr = "";

  setUp(): void {
    this.tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ab-monitor-"));
    this.root = path.join(this.tmp, "bus");
    this.conn = open_db(this.root);
    const shim_dir = path.join(this.tmp, "shim");
    fs.mkdirSync(shim_dir);
    const shim = path.join(shim_dir, "agent-bus");
    fs.writeFileSync(shim, `#!/bin/sh\nexec ${process.execPath} ${CLI_PATH} "$@"\n`, "utf8");
    fs.chmodSync(shim, 0o755);
    fs.mkdirSync(path.join(this.tmp, "fakehome"));
    this.env = {
      ...(process.env as Record<string, string>),
      AGENT_BUS_DIR: this.root,
      AGENT_BUS_OWNER_PID: String(process.pid), // stands in for the long-lived Claude process
      PATH: `${shim_dir}:${process.env["PATH"] ?? ""}`,
      HOME: path.join(this.tmp, "fakehome"),
    };
    delete this.env["AGENT_BUS_BRIDGE"];
  }

  async tearDown(): Promise<void> {
    await this._stopMonitor();
    try { this.conn.close(); } catch { /* already closed */ }
    fs.rmSync(this.tmp, { recursive: true, force: true });
  }

  async _stopMonitor(): Promise<void> {
    if (this.monitor !== null && !this.monitorExited) {
      this.monitor.kill("SIGTERM");
      const deadline = Date.now() + 10000;
      while (!this.monitorExited && Date.now() < deadline) await sleep(25);
      if (!this.monitorExited) this.monitor.kill("SIGKILL");
    }
    this.monitor = null;
  }

  _registered(session_id: string): boolean {
    return (
      this.conn.prepare("SELECT 1 AS one FROM sessions WHERE session_id = ?").get(session_id) !==
      undefined
    );
  }

  async _waitRegistered(session_id: string, timeoutMs = 30000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this._registered(session_id)) return;
      await sleep(100);
    }
    assert.ok(this._registered(session_id), `${session_id} never registered`);
  }

  async _startMonitor(native_id: string): Promise<void> {
    // Bounded restarts: a monitor whose startup register timed out (5s hook
    // parity timeout under load) never writes an owner pointer, so it can
    // never observe a rebind — kill and respawn instead of hanging.
    const deadline = Date.now() + 120000;
    for (;;) {
      this.monitorExited = false;
      this.lines = [];
      this.partial = "";
      this.monitorStderr = "";
      const child = spawn(process.execPath, [CLAUDE_MONITOR], {
        env: { ...this.env, CLAUDE_CODE_SESSION_ID: native_id },
        cwd: this.root,
        stdio: ["ignore", "pipe", "pipe"],
      });
      this.monitor = child;
      child.stdout?.on("data", (d: Buffer) => {
        this.partial += d.toString("utf8");
        let idx = this.partial.indexOf("\n");
        while (idx !== -1) {
          this.lines.push(this.partial.slice(0, idx));
          this.partial = this.partial.slice(idx + 1);
          idx = this.partial.indexOf("\n");
        }
      });
      child.stderr?.on("data", (d: Buffer) => {
        this.monitorStderr += d.toString("utf8");
      });
      child.once("exit", () => {
        this.monitorExited = true;
      });
      try {
        await this._waitRegistered(`claude:${native_id}`, 20000);
        return;
      } catch {
        await this._stopMonitor();
        assert.ok(Date.now() < deadline, `monitor for ${native_id} never registered; stderr=${this.monitorStderr}`);
        await sleep(250);
      }
    }
  }

  async _readEvent(timeoutMs = 30000): Promise<Dict> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const line = this.lines.shift();
      if (line !== undefined && line.trim() !== "") {
        return JSON.parse(line) as Dict;
      }
      assert.ok(!this.monitorExited, `monitor exited early; stderr=${this.monitorStderr}`);
      await sleep(50);
    }
    assert.fail(`monitor emitted nothing within ${timeoutMs}ms; stderr=${this.monitorStderr}`);
    throw new Error("unreachable");
  }

  async _sessionStartHook(native_id: string): Promise<void> {
    // Bounded retry (idempotent): the hook's register CLI call carries a 5s
    // timeout; under load a cold TS CLI can exceed it and no owner pointer is
    // written. Retry until the session row exists (60s bounded).
    const deadline = Date.now() + 60000;
    for (;;) {
      const proc = spawnSync(process.execPath, [CLAUDE_HOOK, "session_start"], {
        input: JSON.stringify({ session_id: native_id, cwd: this.root }),
        capture_output: true,
        encoding: "utf8",
        env: this.env,
      } as never) as unknown as { status: number | null; stderr: string; stdout: string };
      assert.equal(proc.status, 0, proc.stderr);
      if (this._registered(`claude:${native_id}`)) return;
      assert.ok(Date.now() < deadline, `hook never registered claude:${native_id}`);
      await sleep(250);
    }
  }
}

describe("ClaudeMonitorRebindTests", () => {
  let c: ClaudeMonitorRebindTests;
  beforeEach(() => { c = new ClaudeMonitorRebindTests(); c.setUp(); });
  afterEach(async () => { await c.tearDown(); });

  test("test_monitor_pushes_mail_that_was_waiting_before_the_switch", async () => {
    // /resume into a session that already has unread mail: push it on rebind, not on the next message.
    await c._startMonitor("old-1");
    register_session(c.conn, {
      session_id: "claude:resumed-3",
      project: "_global",
      cwd: c.root,
      listen_mode: "normal",
      pid: process.pid,
      root: c.root,
    });
    send_message(c.conn, {
      from_session: "pi:peer",
      to_target: "claude:resumed-3",
      kind: "query",
      subject: "Waiting while away",
      body: "hi",
      priority: "normal",
      project: "_global",
      root: c.root,
    });
    await c._sessionStartHook("resumed-3");
    const event = await c._readEvent();
    assert.equal(event["session_id"], "claude:resumed-3");
    assert.ok(String(event["digest"]).includes("Waiting while away"), String(event["digest"]));
  });

  test("test_monitor_follows_session_id_change_signalled_by_session_start", async () => {
    await c._startMonitor("old-1");

    // /clear: same Claude process, new session id; SessionStart hook fires with the new id.
    await c._sessionStartHook("new-2");
    set_listen_mode(c.conn, { session_id: "claude:new-2", listen_mode: "normal" });
    await sleep(1000); // let the monitor notice the pointer before mail arrives

    send_message(c.conn, {
      from_session: "pi:peer",
      to_target: "claude:new-2",
      kind: "query",
      subject: "Ping after clear",
      body: "still there?",
      priority: "normal",
      project: "_global",
      root: c.root,
    });
    const event = await c._readEvent();
    assert.equal(event["session_id"], "claude:new-2");
    assert.ok(String(event["digest"]).includes("Ping after clear"), String(event["digest"]));
  });
});
