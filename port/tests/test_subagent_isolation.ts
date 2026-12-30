/** Subagent isolation: peers/broadcast filtering, agy Stop-hook escape, pi non-UI defaults.
 * Mechanical 1:1 port of tests/test_subagent_isolation.py to node:test.
 * Adaptations (per port brief): Python adapters -> port equivalents
 * (adapters/agy/hooks/bus-hook.py -> ../adapters/agy/bus-hook.ts run via node;
 *  repo-root adapters/pi/index.ts -> ../adapters/pi/index.ts driven by the same fake-ExtensionAPI driver);
 * agent-bus shim on PATH: `exec <python> bin/agent-bus` -> `exec node ../src/cli.ts`;
 * subprocess.run -> spawnSync; SessionStores tuple kwargs -> options object;
 * skipUnless(node) -> unconditional (this suite itself runs under node, process.execPath exists). */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { DatabaseSync } from "node:sqlite";
import type { SQLOutputValue } from "node:sqlite";

import { open_db } from "../src/db.ts";
import { list_peers, register_session, send_message, set_listen_mode } from "../src/messaging.ts";
import { SessionStores } from "../src/tombstone.ts";

const CLI_PATH = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const AGY_HOOK = fileURLToPath(new URL("../adapters/agy/bus-hook.ts", import.meta.url));
const CLAUDE_HOOK = fileURLToPath(new URL("../adapters/claude/session-hook.ts", import.meta.url));
const PI_ADAPTER = fileURLToPath(new URL("../adapters/pi/index.ts", import.meta.url));
const PROJ = "proj-iso";
type Row = Record<string, SQLOutputValue>;
type Dict = Record<string, unknown>;

// Drives the real pi adapter with a fake ExtensionAPI; registers via the agent-bus shim.
const PI_DRIVER = `
import { pathToFileURL } from "node:url";
const handlers = {};
const pi = {
  on: (e, h) => { handlers[e] = h; },
  registerCommand: () => {},
  sendMessage: () => {},
`;
const PI_DRIVER_REST = `
const mod = await import(pathToFileURL(process.argv[2]).href);
mod.default(pi);
const ctx = {
  hasUI: process.argv[4] === "ui",
  cwd: process.argv[3],
  sessionManager: { getSessionId: () => process.argv[5] },
  isIdle: () => true,
  hasPendingMessages: () => false,
  ui: { notify: () => {} },
  compact: () => {},
};
await handlers.session_start({}, ctx);
console.log(JSON.stringify({ sessionId: process.env.AGENT_BUS_SESSION_ID }));
process.exit(0);
`;

class SubagentIsolationTests {
  tmp = "";
  base = "";
  root = "";
  conn!: DatabaseSync;
  stores!: SessionStores;
  baseEnv: Record<string, string> = {};
  driver = "";

  setUp(): void {
    this.tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ab-iso-"));
    this.base = this.tmp;
    this.root = path.join(this.base, "bus");
    this.conn = open_db(this.root);
    // Empty harness stores so list_peers tombstone scans stay hermetic.
    for (const name of ["claude", "pi", "agy-cli", "agy-ide"]) {
      fs.mkdirSync(path.join(this.base, name), { recursive: true });
    }
    this.stores = new SessionStores({
      claude_dir: path.join(this.base, "claude"),
      pi_dir: path.join(this.base, "pi"),
      agy_dirs: [path.join(this.base, "agy-cli"), path.join(this.base, "agy-ide")],
      opencode_db: path.join(this.base, "opencode", "opencode.db"),
    });
    const shimDir = path.join(this.base, "shim");
    fs.mkdirSync(shimDir);
    const shim = path.join(shimDir, "agent-bus");
    fs.writeFileSync(shim, `#!/bin/sh\nexec ${process.execPath} ${CLI_PATH} "$@"\n`, "utf8");
    fs.chmodSync(shim, 0o755);
    fs.mkdirSync(path.join(this.base, "fakehome"));
    this.baseEnv = { ...(process.env as Record<string, string>) };
    this.baseEnv["AGENT_BUS_DIR"] = this.root;
    this.baseEnv["PATH"] = `${shimDir}:${process.env["PATH"] ?? ""}`;
    this.baseEnv["HOME"] = path.join(this.base, "fakehome");
    for (const key of [
      "AGENT_BUS_SESSION_ID", "AGENT_BUS_PARENT_SESSION", "AGENT_BUS_SUBAGENT",
      "AGENT_BUS_LISTEN", "AGENT_BUS_ROLE", "AGENT_BUS_MODE", "AGENT_BUS_ALIAS",
      "AGENT_BUS_BRIDGE", "AGENT_BUS_AGY_AUTO_WAIT", "AGENT_BUS_AGY_BRAIN_DIR",
    ]) {
      delete this.baseEnv[key];
    }
    this.driver = path.join(this.base, "pi_driver.mjs");
    fs.writeFileSync(this.driver, PI_DRIVER + "};\n" + PI_DRIVER_REST, "utf8");
  }
  tearDown(): void {
    try { this.conn.close(); } catch { /* ok */ }
    fs.rmSync(this.tmp, { recursive: true, force: true });
  }
  _row(sessionId: string): Row | undefined {
    return this.conn.prepare("SELECT * FROM sessions WHERE session_id = ?").get(sessionId) as Row | undefined;
  }
  _register_core_peers(): void {
    register_session(this.conn, {
      session_id: "pi:peer1", project: PROJ, cwd: this.root,
      role: "peer", listen_mode: "normal", pid: process.pid, root: this.root,
    });
    register_session(this.conn, {
      session_id: "pi:peer2", project: PROJ, cwd: this.root,
      role: "peer", listen_mode: "normal", pid: process.pid, root: this.root,
    });
    register_session(this.conn, {
      session_id: "pi:sub1", project: PROJ, cwd: this.root,
      role: "subagent", listen_mode: "off", pid: process.pid, root: this.root,
    });
    register_session(this.conn, {
      session_id: "agy:quiet", project: PROJ, cwd: this.root,
      role: "peer", listen_mode: "off", pid: process.pid, root: this.root,
    });
  }
  _run_agy_hook(payload: Dict, extraEnv: Record<string, string> = {}): Dict {
    const env = { ...this.baseEnv, ...extraEnv };
    const proc = spawnSync(process.execPath, [AGY_HOOK], {
      input: JSON.stringify(payload), env, encoding: "utf8", timeout: 30_000,
    });
    assert.equal(proc.status, 0, proc.stderr);
    return JSON.parse(proc.stdout ?? "{}") as Dict;
  }
  _run_pi_adapter(opts: { has_ui: boolean; native_id: string; extra_env?: Record<string, string> }): Dict {
    const env = { ...this.baseEnv, ...(opts.extra_env ?? {}) };
    const proc = spawnSync(process.execPath, [
      this.driver, PI_ADAPTER, this.root,
      opts.has_ui ? "ui" : "noui", opts.native_id,
    ], { env, encoding: "utf8", timeout: 60_000 });
    assert.equal(proc.status, 0, proc.stderr);
    const lines = (proc.stdout ?? "").trim().split("\n");
    return JSON.parse(lines[lines.length - 1] ?? "{}") as Dict;
  }
}

describe("SubagentIsolationTests", () => {
  let c: SubagentIsolationTests;
  beforeEach(() => { c = new SubagentIsolationTests(); c.setUp(); });
  afterEach(() => c.tearDown());

  test("test_default_peers_exclude_subagents_but_all_includes_them", () => {
    c._register_core_peers();
    const defaultIds = new Set(list_peers(c.conn, { project: PROJ, stores: c.stores }).map((r) => r["session_id"] as string));
    assert.ok(!defaultIds.has("pi:sub1"));
    assert.ok(defaultIds.has("pi:peer1"));
    assert.ok(defaultIds.has("pi:peer2"));

    const allIds = new Set(list_peers(c.conn, { project: PROJ, include_offline: true, stores: c.stores }).map((r) => r["session_id"] as string));
    assert.ok(allIds.has("pi:sub1"));
  });

  test("test_project_broadcast_skips_subagents_and_listen_off", () => {
    c._register_core_peers();
    const res = send_message(c.conn, {
      from_session: "pi:peer1", to_target: `project:${PROJ}`, kind: "query",
      subject: "Team ping", body: "Hello team", project: PROJ, root: c.root,
    }) as Dict;
    assert.ok(res["broadcast"]);
    const ids = res["message_ids"] as string[];
    const marks = ids.map(() => "?").join(",");
    const rows = c.conn.prepare(`SELECT resolved_to FROM messages WHERE id IN (${marks})`).all(...ids) as Row[];
    assert.deepEqual(new Set(rows.map((r) => r["resolved_to"] as string)), new Set(["pi:peer2"]));
  });

  test("test_agy_subagent_registration_and_stop_never_traps", () => {
    // Payload-marked subagent registers subagent/off and exits cleanly on Stop.
    const out = c._run_agy_hook({
      hookEventName: "SessionStart", conversationId: "sub-agy-1", isSubagent: true, cwd: c.root,
    });
    assert.deepEqual(out, {});
    const row = c._row("agy:sub-agy-1");
    assert.ok(row !== undefined);
    assert.equal(row!["role"], "subagent");
    assert.equal(row!["listen_mode"], "off");

    const outStop = c._run_agy_hook({
      hookEventName: "Stop", conversationId: "sub-agy-1", isSubagent: true,
      continuationActive: false, terminationReason: "NO_TOOL_CALL", cwd: c.root,
    });
    assert.deepEqual(outStop, {});

    // Even with listen flipped back on, a role=subagent row is never trapped.
    set_listen_mode(c.conn, { session_id: "agy:sub-agy-1", listen_mode: "normal" });
    const outStop2 = c._run_agy_hook({
      hookEventName: "Stop", conversationId: "sub-agy-1", continuationActive: false,
      terminationReason: "NO_TOOL_CALL", cwd: c.root,
    });
    assert.deepEqual(outStop2, {});

    // parentConversationId payload and AGENT_BUS_SUBAGENT=1 env both detect subagents.
    c._run_agy_hook({
      hookEventName: "SessionStart", conversationId: "sub-agy-2",
      parentConversationId: "parent-conv", cwd: c.root,
    });
    const row2 = c._row("agy:sub-agy-2");
    assert.deepEqual([row2!["role"], row2!["listen_mode"]], ["subagent", "off"]);

    c._run_agy_hook(
      { hookEventName: "SessionStart", conversationId: "sub-agy-3", cwd: c.root },
      { AGENT_BUS_SUBAGENT: "1" },
    );
    const row3 = c._row("agy:sub-agy-3");
    assert.deepEqual([row3!["role"], row3!["listen_mode"]], ["subagent", "off"]);

    // Explicit env overrides win registration, but a subagent Stop payload still escapes.
    c._run_agy_hook(
      { hookEventName: "SessionStart", conversationId: "agy-worker", isSubagent: true, cwd: c.root },
      { AGENT_BUS_LISTEN: "normal", AGENT_BUS_ROLE: "worker" },
    );
    const row4 = c._row("agy:agy-worker");
    assert.deepEqual([row4!["role"], row4!["listen_mode"]], ["worker", "normal"]);

    const outStopSub = c._run_agy_hook({
      hookEventName: "Stop", conversationId: "agy-worker", isSubagent: true,
      continuationActive: false, terminationReason: "NO_TOOL_CALL", cwd: c.root,
    });
    assert.deepEqual(outStopSub, {});

    // The same worker without a subagent payload keeps normal Stop re-arm behavior.
    const outStopNormal = c._run_agy_hook({
      hookEventName: "Stop", conversationId: "agy-worker",
      continuationActive: false, terminationReason: "NO_TOOL_CALL", cwd: c.root,
    });
    assert.equal(outStopNormal["decision"], "continue");
  });

  test("test_pi_non_ui_defaults_to_subagent_off_and_env_overrides", () => {
    const out = c._run_pi_adapter({ has_ui: false, native_id: "pisub1" });
    assert.equal(out["sessionId"], "pi:pisub1");
    const row = c._row("pi:pisub1");
    assert.ok(row !== undefined);
    assert.deepEqual([row!["role"], row!["listen_mode"]], ["subagent", "off"]);

    c._run_pi_adapter({
      has_ui: false, native_id: "piwork1",
      extra_env: { AGENT_BUS_LISTEN: "normal", AGENT_BUS_ROLE: "worker" },
    });
    const row2 = c._row("pi:piwork1");
    assert.deepEqual([row2!["role"], row2!["listen_mode"]], ["worker", "normal"]);

    c._run_pi_adapter({ has_ui: true, native_id: "piui1" });
    const row3 = c._row("pi:piui1");
    assert.deepEqual([row3!["role"], row3!["listen_mode"]], ["peer", "normal"]);

    c._run_pi_adapter({ has_ui: true, native_id: "piuissub", extra_env: { AGENT_BUS_SUBAGENT: "1" } });
    const row4 = c._row("pi:piuissub");
    assert.deepEqual([row4!["role"], row4!["listen_mode"]], ["subagent", "off"]);

    c._run_pi_adapter({
      has_ui: true,
      native_id: "pichild1",
      extra_env: { AGENT_BUS_PARENT_SESSION: "pi:piui1" },
    });
    const row5 = c._row("pi:pichild1");
    assert.deepEqual([row5!["role"], row5!["listen_mode"]], ["subagent", "off"]);
    assert.equal(row5!["parent_session_id"], "pi:piui1");
  });

  test("test_agy_detects_subagent_from_brain_descriptor_without_false_positives", () => {
    const brain = path.join(c.base, "agy-brain");
    const parentId = "parent-conv-1";
    const childId = "child-conv-1";
    const siblingId = "sibling-conv-2";
    const subDir = path.join(brain, parentId, ".system_generated", "subagents");
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(subDir, `${childId}.json`), JSON.stringify({ conversationId: childId }), "utf8");
    fs.mkdirSync(path.join(brain, childId, ".system_generated", "logs"), { recursive: true });
    fs.mkdirSync(path.join(brain, siblingId), { recursive: true });

    const out = c._run_agy_hook({
      hookEventName: "SessionStart",
      conversationId: childId,
      artifactDirectoryPath: path.join(brain, childId),
      cwd: c.root,
    });
    assert.deepEqual(out, {});
    const row = c._row(`agy:${childId}`);
    assert.ok(row !== undefined);
    assert.deepEqual([row!["role"], row!["listen_mode"]], ["subagent", "off"]);
    assert.equal(row!["parent_session_id"], `agy:${parentId}`);

    const outStop = c._run_agy_hook({
      hookEventName: "Stop",
      conversationId: childId,
      transcriptPath: path.join(brain, childId, ".system_generated", "logs", "transcript.jsonl"),
      continuationActive: false,
      terminationReason: "NO_TOOL_CALL",
      cwd: c.root,
    });
    assert.deepEqual(outStop, {});

    c._run_agy_hook({
      hookEventName: "SessionStart",
      conversationId: siblingId,
      artifactDirectoryPath: path.join(brain, siblingId),
      cwd: c.root,
    });
    const sib = c._row(`agy:${siblingId}`);
    assert.deepEqual([sib!["role"], sib!["listen_mode"]], ["peer", "normal"]);
    assert.equal(sib!["parent_session_id"], null);
  });

  test("test_claude_ts_subagent_isolates_and_preserves_owner_pointer", () => {
    const runClaude = (event: string, payload: Dict): Dict => {
      const proc = spawnSync(process.execPath, [CLAUDE_HOOK, event], {
        input: JSON.stringify(payload), env: c.baseEnv, encoding: "utf8", timeout: 30_000,
      });
      assert.equal(proc.status, 0, proc.stderr);
      return JSON.parse(proc.stdout ?? "{}") as Dict;
    };
    runClaude("session_start", { session_id: "claude-main", cwd: c.root });
    const ownersDir = path.join(c.root, "owners");
    const owners = fs.readdirSync(ownersDir).filter((n) => n.startsWith("claude-"));
    assert.equal(owners.length, 1);
    const ownerFile = path.join(ownersDir, owners[0]!);
    assert.equal(fs.readFileSync(ownerFile, "utf8").trim(), "claude:claude-main");

    runClaude("session_start", {
      session_id: "claude-sub-1",
      parent_session_id: "claude-main",
      agent_type: "Explore",
      cwd: c.root,
    });
    const subRow = c._row("claude:claude-sub-1");
    assert.ok(subRow !== undefined);
    assert.deepEqual([subRow!["role"], subRow!["listen_mode"]], ["subagent", "off"]);
    assert.equal(subRow!["parent_session_id"], "claude:claude-main");
    assert.equal(fs.readFileSync(ownerFile, "utf8").trim(), "claude:claude-main");

    set_listen_mode(c.conn, { session_id: "claude:claude-sub-1", listen_mode: "normal" });
    send_message(c.conn, {
      from_session: "claude:claude-main",
      to_target: "claude:claude-sub-1",
      kind: "blocker",
      priority: "urgent",
      subject: "Urgent ping",
      body: "Do not trap subagent",
      project: String(subRow!["project"]),
      allow_offline: true,
      root: c.root,
    });
    const outStop = runClaude("stop", { session_id: "claude-sub-1", cwd: c.root });
    assert.deepEqual(outStop, {});
  });
});
