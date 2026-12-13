/** Tests for headless BoardAppState, character-grid renderer, Artifact/Locks views, and CLI --dump-frame.
 * Mechanical 1:1 port of tests/test_board_tui.py to node:test.
 * Adaptations: subprocess Python CLI -> spawnSync(node, port/src/cli.ts) with AGENT_BUS_DIR. */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { DatabaseSync } from "node:sqlite";

import { create_context_pack } from "../src/context_packs.ts";
import { open_db } from "../src/db.ts";
import { stage_artifact } from "../src/firewall.ts";
import { claim_leader } from "../src/leader.ts";
import { acquire_leases } from "../src/leases.ts";
import { add_task, init_swarm } from "../src/ledger.ts";
import { post_board_message, register_session, reply_message } from "../src/messaging.ts";
import {
  BoardAppState, _submit_compose, apply_key, dump_board_frame,
  filtered_posts, load_board_snapshot, render_screen,
} from "../src/tui.ts";

const CLI_PATH = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
type Row = Record<string, unknown>;

class BoardTuiTests {
  tmp = "";
  root = "";
  conn!: DatabaseSync;
  p1!: Row;
  p2!: Row;
  p3!: Row;

  setUp(): void {
    this.tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ab-tui-"));
    this.root = path.join(this.tmp, "bus");
    this.conn = open_db(this.root);
    register_session(this.conn, {
      session_id: "pi:orch", project: "proj-tui", cwd: this.root, alias: "orch",
      role: "orchestrator", mode: "orchestrator", model: "gpt-5.4",
      pid: process.pid, root: this.root,
    });
    register_session(this.conn, {
      session_id: "claude:w1", project: "proj-tui", cwd: this.root, alias: "w1",
      role: "worker", model: "claude-sonnet-4-6", pid: process.pid, root: this.root,
    });
    claim_leader(this.conn, { session_id: "pi:orch", project: "proj-tui", root: this.root });
    acquire_leases(this.conn, { session_id: "claude:w1", project: "proj-tui", globs: ["src/auth/**"] });
    init_swarm(this.conn, {
      project: "proj-tui", title: "Swarm UI Sprint", goal: "Build TUI", created_by: "pi:orch",
    });
    add_task(this.conn, { project: "proj-tui", title: "Auth", workstream: "auth", owner_ref: "@w1" });
    const art = stage_artifact("screenshot.png", Buffer.from("PNG"), this.root);
    create_context_pack(this.conn, {
      creator_session: "pi:orch", name: "ui-pack", summary: "Use curses grid.",
      project: "proj-tui", artifacts: [art], root: this.root,
    });
    this.p1 = post_board_message(this.conn, {
      from_session: "pi:orch", subject: "Kickoff", body: "@w1 start auth work",
      project: "proj-tui", artifacts: [art], root: this.root,
    });
    this.p2 = reply_message(this.conn, {
      from_session: "claude:w1", parent_msg_id: this.p1["id"] as string,
      body: "Working on it", root: this.root,
    });
    this.p3 = post_board_message(this.conn, {
      from_session: "pi:orch", subject: "Unrelated", body: "General status update",
      project: "proj-tui", root: this.root,
    });
  }

  tearDown(): void {
    try { this.conn.close(); } catch { /* already closed */ }
    fs.rmSync(this.tmp, { recursive: true, force: true });
  }
}

describe("BoardTuiTests", () => {
  const c = new BoardTuiTests();
  // Re-create per test via shared instance fields reset in setUp.
  beforeEach(() => { c.setUp(); });
  afterEach(() => { c.tearDown(); });

  test("test_navigation_filtering_views_and_responsive_rendering", () => {
    const snap = load_board_snapshot(c.conn, { project: "proj-tui" });
    let state = new BoardAppState();

    const frame = render_screen(state, snap, 100, 30);
    assert.equal(frame.length, 30);
    assert.ok(frame.every((line) => line.length === 100));
    const joined = frame.join("\n");
    assert.ok(joined.includes("Swarm UI Sprint"));
    assert.ok(joined.includes("claude-sonnet-4-6"));
    assert.ok(joined.includes("Kickoff"));

    const compact = render_screen(state, snap, 80, 20);
    assert.equal(compact.length, 20);
    assert.ok(compact.join("\n").includes("Overview collapsed"));

    const tiny = render_screen(state, snap, 30, 10);
    assert.equal(tiny.length, 10);
    assert.ok(tiny.join("\n").includes("Terminal too small"));

    [state] = apply_key(state, snap, "\t");
    [state] = apply_key(state, snap, "p");
    assert.notEqual(state.filter_session, null);
    assert.equal(filtered_posts(state, snap).length, 2);
    [state] = apply_key(state, snap, "p");
    assert.equal(state.filter_session, null);
    assert.equal(filtered_posts(state, snap).length, 3);

    [state] = apply_key(state, snap, "f");
    assert.equal(state.follow_thread, c.p1["thread_id"]);
    assert.equal(filtered_posts(state, snap).length, 2);
    [state] = apply_key(state, snap, "\n");
    assert.equal(state.inspector_open, true);
    [state] = apply_key(state, snap, "]");
    assert.equal(state.post_cursor, 1);
    const inspFrame = render_screen(state, snap, 100, 30).join("\n");
    assert.ok(inspFrame.includes("Inspector"));

    [state] = apply_key(state, snap, "a");
    assert.equal(state.active_view, "artifacts");
    const artFrame = render_screen(state, snap, 100, 30).join("\n");
    assert.ok(artFrame.includes("Artifact & Context Pack Timeline"));
    assert.ok(artFrame.includes("screenshot.png"));

    [state] = apply_key(state, snap, "l");
    assert.equal(state.active_view, "locks");
    const locksFrame = render_screen(state, snap, 100, 30).join("\n");
    assert.ok(locksFrame.includes("src/auth/**"));
    assert.ok(locksFrame.includes("epoch=1"));
  });

  test("test_inline_compose_reply_and_cli_guards", () => {
    const snap = load_board_snapshot(c.conn, { project: "proj-tui" });
    let state = new BoardAppState();
    let sub: unknown;
    [state, sub] = apply_key(state, snap, "c");
    assert.equal(state.compose_mode, "post");
    [state, sub] = apply_key(state, snap, "ESC");
    assert.equal(state.compose_mode, null);
    assert.equal(sub, null);

    [state] = apply_key(state, snap, "r");
    for (const ch of "@w1 use WAL") {
      [state] = apply_key(state, snap, ch);
    }
    let submission: unknown;
    [state, submission] = apply_key(state, snap, "\n");
    assert.notEqual(submission, null);
    assert.notEqual(submission, undefined);
    const msg = _submit_compose(c.conn, {
      project: "proj-tui",
      submission: submission as Parameters<typeof _submit_compose>[1]["submission"],
      root: c.root,
    });
    assert.ok(msg.startsWith("Replied msg_"));

    const env = { ...process.env, AGENT_BUS_DIR: c.root };
    const ok = spawnSync(process.execPath, [
      CLI_PATH, "board", "--project", "proj-tui", "--dump-frame", "100x28", "--view", "locks",
    ], { env, encoding: "utf8" });
    assert.equal(ok.status, 0, ok.stderr);
    assert.ok((ok.stdout ?? "").includes("src/auth/**"));

    const tty = spawnSync(process.execPath, [
      CLI_PATH, "board", "--project", "proj-tui", "--tui",
    ], { env, encoding: "utf8" });
    assert.equal(tty.status, 1);
    assert.ok((tty.stderr ?? "").includes("--dump-frame"));

    assert.ok(dump_board_frame(c.conn, { project: "proj-tui", width: 100, height: 28 }).includes("Swarm UI Sprint"));
  });
});
