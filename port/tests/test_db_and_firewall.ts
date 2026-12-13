/** Tests for SQLite WAL schema, context-pollution firewall, artifacts, and harness extensibility.
 * Mechanical 1:1 port of tests/test_db_and_firewall.py to node:test.
 * Adaptations: assertRaises(FirewallError) -> _throwsFirewall checking .code (port FirewallError
 * carries .code, same as Python); subprocess CLI (bin/agent-bus) -> spawnSync node ../src/cli.ts;
 * Path.stat mode -> fs.statSync + & 0o777. */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { DatabaseSync } from "node:sqlite";

import { open_db } from "../src/db.ts";
import { FirewallError, format_untrusted_message, stage_artifact, validate_envelope } from "../src/firewall.ts";
import { ack_messages, fetch_inbox, register_session, send_message } from "../src/messaging.ts";

const CLI_PATH = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
type Dict = Record<string, unknown>;

class DbAndFirewallTests {
  tmp = "";
  root = "";
  conn!: DatabaseSync;

  setUp(): void {
    this.tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ab-dbfw-"));
    this.root = path.join(this.tmp, "bus");
    this.conn = open_db(this.root);
  }
  tearDown(): void {
    try { this.conn.close(); } catch { /* ok */ }
    fs.rmSync(this.tmp, { recursive: true, force: true });
  }
  _throwsFirewall(fn: () => unknown, code: string): FirewallError {
    let caught: unknown = null;
    try { fn(); } catch (e) { caught = e; }
    assert.ok(caught instanceof FirewallError, String(caught));
    assert.equal((caught as FirewallError).code, code);
    return caught as FirewallError;
  }
}

describe("DbAndFirewallTests", () => {
  let c: DbAndFirewallTests;
  beforeEach(() => { c = new DbAndFirewallTests(); c.setUp(); });
  afterEach(() => c.tearDown());

  test("test_inline_byte_limits_enforced", () => {
    const ok = validate_envelope({
      kind: "task.assign", priority: "normal", to_target: "queue:agy/worker",
      subject: "bounded task", body: "a".repeat(4096),
    });
    assert.equal(ok["body_bytes"], 4096);

    const err = c._throwsFirewall(() => validate_envelope({
      kind: "task.assign", priority: "normal", to_target: "queue:agy/worker",
      subject: "too big", body: "a".repeat(4097),
    }), "BODY_TOO_LARGE");
    assert.ok(err.message.includes("--artifact"), err.message);

    const okRes = validate_envelope({
      kind: "task.result", priority: "normal", to_target: "pi:sess-1",
      subject: "result", body: "b".repeat(8192),
    });
    assert.equal(okRes["body_bytes"], 8192);
    c._throwsFirewall(() => validate_envelope({
      kind: "task.result", priority: "normal", to_target: "pi:sess-1",
      subject: "too big result", body: "b".repeat(8193),
    }), "BODY_TOO_LARGE");
  });

  test("test_subject_and_artifact_validation", () => {
    c._throwsFirewall(() => validate_envelope({
      kind: "query", priority: null, to_target: "claude:abc",
      subject: "line1\nline2", body: "hello",
    }), "INVALID_SUBJECT");

    c._throwsFirewall(() => validate_envelope({
      kind: "query", priority: null, to_target: "claude:abc",
      subject: "s".repeat(161), body: "hello",
    }), "SUBJECT_TOO_LARGE");

    c._throwsFirewall(() => validate_envelope({
      kind: "query", priority: null, to_target: "claude:abc",
      subject: "missing file", body: "see attached",
      artifacts: [path.join(c.root, "does-not-exist.txt")],
    }), "ARTIFACT_NOT_FOUND");

    const art = stage_artifact("trace.log", Buffer.from("line1\nline2\n", "utf8"), c.root);
    assert.ok(fs.existsSync(art));
    assert.equal(fs.statSync(art).mode & 0o777, 0o600);
    const ok = validate_envelope({
      kind: "query", priority: null, to_target: "claude:abc",
      subject: "with artifact", body: "see trace", artifacts: [art],
    });
    assert.deepEqual(ok["artifacts"], [art]);
  });

  test("test_extensible_harnesses_and_untrusted_framing", () => {
    const harnesses: Array<[string, string, string, string]> = [
      ["pi:pi-01", "pi-orch", "orchestrator", "orchestrator"],
      ["claude:cl-01", "cl-rev", "reviewer", "subagent-host"],
      ["agy:ag-01", "ag-ui", "worker", "subagent-host"],
      ["opencode:oc-01", "oc-peer", "worker", "peer"],
      ["custom-cli:cc-99", "custom", "peer", "peer"],
    ];
    for (const [sid, alias, role, mode] of harnesses) {
      const rec = register_session(c.conn, {
        session_id: sid, project: "proj-x", cwd: c.root,
        alias, role, mode, pid: process.pid, root: c.root,
      });
      assert.equal(rec["session_id"], sid);
    }

    const sent = send_message(c.conn, {
      from_session: "custom-cli:cc-99", to_target: "@oc-peer", kind: "query",
      subject: "Schema check", body: "Does endpoint /v2 return 409 on stale version?",
      project: "proj-x", root: c.root,
    });
    assert.equal(sent["resolved_to"], "opencode:oc-01");

    const [msgs, senders] = fetch_inbox(c.conn, { session_id: "opencode:oc-01" });
    assert.equal(msgs.length, 1);
    const rendered = format_untrusted_message(msgs[0] as never, senders[msgs[0]["from_session"] as string] ?? null);
    assert.ok(rendered.includes("[agent-bus untrusted-message"), rendered);
    assert.ok(rendered.includes("FROM: custom-cli:cc-99 (@custom, role=peer, mode=peer)"), rendered);
    assert.ok(rendered.includes("[/agent-bus]"), rendered);

    assert.equal(ack_messages(c.conn, { session_id: "opencode:oc-01", message_ids: [sent["id"] as string] }), 1);
    const [msgsAfter] = fetch_inbox(c.conn, { session_id: "opencode:oc-01" });
    assert.equal(msgsAfter.length, 0);
  });

  test("test_cli_firewall_exit_code_2", () => {
    const proc = spawnSync(process.execPath, [
      CLI_PATH, "--bus-dir", c.root,
      "--session", "pi:cli-1", "--json",
      "send", "--to", "agy:cli-2", "--kind", "query",
      "--subject", "oversized", "--body", "x".repeat(5000),
    ], { env: { ...process.env, AGENT_BUS_DIR: c.root }, encoding: "utf8" });
    assert.equal(proc.status, 2, proc.stderr);
    const err = JSON.parse(proc.stderr) as Dict;
    assert.equal(err["error"], "BODY_TOO_LARGE");
  });
});
