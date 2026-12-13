/** Tests for schema-v11 structured attestation: adapter-minted single-use tokens,
 * send-time sender snapshots, incarnation-bound grants, stale-confirmation refusal.
 * Mechanical 1:1 port of tests/test_attest_v11.py to node:test.
 * Adaptations: assertRaises(FirewallError) -> _throwsFirewall checking .code
 * (Python here asserts class only; port code ATTEST_REFUSED/STALE_CONFIRMATION is the faithful
 * equivalent — ATTEST_REFUSED is what attest_mint throws for foreign/descendant minters);
 * in-process cli.main + stdin/StringIO + ppid re-registration -> spawnSync node ../src/cli.ts
 * (CLI child ppid == this test pid == registered owner pid, i.e. the real adapter path the
 * Python comment describes; --body-file - reads BODY from stdin);
 * subprocess sleeper -> spawn(process.execPath, -e setTimeout);
 * kwargs -> options objects. */

import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { DatabaseSync } from "node:sqlite";
import type { SQLOutputValue } from "node:sqlite";

import { open_db } from "../src/db.ts";
import { FirewallError } from "../src/firewall.ts";
import { deregister_session, register_session, send_message } from "../src/messaging.ts";
import * as trust from "../src/trust.ts";

const CLI_PATH = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const PROJ = "proj-attest";
const A = "claude:sender-a";
const X = "agy:recipient-x";
const BODY = "hello";
type Row = Record<string, SQLOutputValue>;
type Dict = Record<string, unknown>;

function spawnSleeper(): ChildProcess {
  return spawn(process.execPath, ["-e", "setTimeout(()=>{},30000)"], { stdio: "ignore" });
}
async function killChild(child: ChildProcess): Promise<void> {
  if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) child.kill();
  await new Promise<void>((r) => { child.once("exit", () => r()); if (child.exitCode !== null || child.signalCode !== null) r(); });
}

class _AttestCase {
  tmp = "";
  root = "";
  conn!: DatabaseSync;

  setUp(): void {
    this.tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ab-attest-"));
    this.root = path.join(this.tmp, "bus");
    this.conn = open_db(this.root);
    for (const sid of [A, X]) {
      register_session(this.conn, {
        session_id: sid, project: PROJ, cwd: this.root,
        alias: sid.split(":")[1], pid: process.pid, root: this.root,
      });
    }
  }
  tearDown(): void {
    try { this.conn.close(); } catch { /* ok */ }
    fs.rmSync(this.tmp, { recursive: true, force: true });
  }
  _mint_send(body: string = BODY, frm: string = A, to: string = X, kind: string = "query", kw: { now?: number | null } = {}): string {
    const digest = trust.attest_op_digest_send(frm, to, kind, body);
    return trust.attest_mint(this.conn, { session_id: frm, op_digest: digest, minter_pid: process.pid, now: kw.now ?? null });
  }
  _send(token: string | null = null, body: string = BODY, kw: { now?: number | null } = {}): Dict {
    return send_message(this.conn, {
      from_session: A, to_target: X, kind: "query", subject: "s", body,
      project: PROJ, caller_verified: true, attest_token: token, now: kw.now ?? null, root: this.root,
    }) as Dict;
  }
  _row(msgId: string): Row {
    return this.conn.prepare("SELECT * FROM messages WHERE id = ?").get(msgId) as Row;
  }
  _grant_via_token(decision: string = "trust", confirm: string | null = null): unknown {
    const digest = trust.attest_op_digest_trust(X, A, decision);
    const token = trust.attest_mint(this.conn, { session_id: X, op_digest: digest, minter_pid: process.pid });
    return trust.trust_set(this.conn, {
      recipient: X, sender: A, decision: decision === "revoke" ? null : decision,
      caller_verified: true, attest_token: token, confirm_message_id: confirm,
    });
  }
  _throwsFirewall(fn: () => unknown, code: string): FirewallError {
    let caught: unknown = null;
    try { fn(); } catch (e) { caught = e; }
    assert.ok(caught instanceof FirewallError, String(caught));
    assert.equal((caught as FirewallError).code, code);
    return caught as FirewallError;
  }
}

function describeCase(name: string, define: (get: () => _AttestCase) => void): void {
  describe(name, () => {
    const box: { c: _AttestCase } = { c: new _AttestCase() };
    beforeEach(() => { box.c = new _AttestCase(); box.c.setUp(); });
    afterEach(() => box.c.tearDown());
    define(() => box.c);
  });
}

describeCase("MintTests", (get) => {
  test("test_mint_refuses_foreign_minter_pid", () => {
    const c = get();
    const digest = trust.attest_op_digest_send(A, X, "query", BODY);
    // Python: assertRaises(FirewallError) only -> mapped to .code ATTEST_REFUSED.
    c._throwsFirewall(() => trust.attest_mint(c.conn, {
      session_id: A, op_digest: digest, minter_pid: process.pid + 999_999,
    }), "ATTEST_REFUSED");
  });

  test("test_mint_refuses_descendant_minter", async () => {
    const c = get();
    const child = spawnSleeper();
    try {
      assert.ok(child.pid !== undefined);
      const digest = trust.attest_op_digest_send(A, X, "query", BODY);
      c._throwsFirewall(() => trust.attest_mint(c.conn, {
        session_id: A, op_digest: digest, minter_pid: child.pid as number,
      }), "ATTEST_REFUSED");
    } finally {
      await killChild(child);
    }
  });

  test("test_cli_mint_prints_token_for_direct_child", () => {
    const c = get();
    // Registered owner pid is already process.pid (test process); the spawned CLI
    // child's ppid is this pid, so mint succeeds like the pi adapter path.
    const proc = spawnSync(process.execPath, [
      CLI_PATH, "--bus-dir", c.root,
      "--session", A, "attest", "mint", "--op", "send", "--to", X,
      "--kind", "query", "--body-file", "-",
    ], { env: { ...process.env, AGENT_BUS_DIR: c.root }, encoding: "utf8", input: BODY });
    assert.equal(proc.status, 0, proc.stderr);
    const token = (proc.stdout ?? "").trim();
    assert.ok(token);
    const res = c._send(token);
    assert.ok(res["attest_ok"]);
    assert.equal(c._row(res["id"] as string)["token_ok"], 1);
  });
});

describeCase("SendAttestationTests", (get) => {
  test("test_token_send_structured_with_snapshot", () => {
    const c = get();
    const res = c._send(c._mint_send());
    assert.ok(res["attest_ok"]);
    const row = c._row(res["id"] as string);
    assert.equal(row["token_ok"], 1);
    assert.equal(row["evidence_class"], "structured");
    assert.equal(row["sender_pid"], process.pid);
    assert.equal(row["sender_project"], PROJ);
    assert.ok(row["sender_pid_start"]);
    assert.ok(row["sender_role"]);
  });

  test("test_token_single_use", () => {
    const c = get();
    const token = c._mint_send();
    c._send(token);
    const res2 = c._send(token);
    assert.ok(!res2["attest_ok"]);
    const row = c._row(res2["id"] as string);
    assert.equal(row["token_ok"], 0);
    assert.equal(row["evidence_class"], "attested");
  });

  test("test_token_bound_to_exact_body", () => {
    const c = get();
    const token = c._mint_send(BODY);
    const res = c._send(token, "tampered");
    assert.ok(!res["attest_ok"]);
    assert.equal(c._row(res["id"] as string)["evidence_class"], "attested");
  });

  test("test_expired_token_rejected", () => {
    const c = get();
    const now = Math.floor(Date.now() / 1000);
    const token = c._mint_send(BODY, A, X, "query", { now: now - 60 }); // minted 60s ago, TTL 10s -> expired
    const res = c._send(token, BODY, { now });
    assert.ok(!res["attest_ok"]);
  });
});

describeCase("GrantBindingTests", (get) => {
  test("test_token_grant_renders_trusted", () => {
    const c = get();
    c._grant_via_token();
    const plain = c._send();
    // Tuple match is the separator now (passcodes retired): a plain
    // PID-attested send to a granting recipient renders trusted.
    assert.equal(trust.trust_state(c.conn, c._row(plain["id"] as string) as Dict)["state"], "trusted");
    const attested = c._send(c._mint_send());
    assert.equal(trust.trust_state(c.conn, c._row(attested["id"] as string) as Dict)["state"], "trusted");
  });

  test("test_revoke_via_token", () => {
    const c = get();
    c._grant_via_token();
    const attested = c._send(c._mint_send());
    assert.equal(trust.trust_state(c.conn, c._row(attested["id"] as string) as Dict)["state"], "trusted");
    c._grant_via_token("revoke");
    const attested2 = c._send(c._mint_send());
    assert.notEqual(trust.trust_state(c.conn, c._row(attested2["id"] as string) as Dict)["state"], "trusted");
  });

  test("test_stale_confirmation_refused_after_reregister", async () => {
    const c = get();
    const first = c._send(c._mint_send());
    c._grant_via_token("trust", first["id"] as string);
    const child = spawnSleeper();
    try {
      assert.ok(child.pid !== undefined);
      deregister_session(c.conn, { session_id: A, root: c.root });
      register_session(c.conn, {
        session_id: A, project: PROJ, cwd: c.root, alias: "sender-a", pid: child.pid, root: c.root,
      });
      // Python: assertRaises(FirewallError) only -> mapped to .code STALE_CONFIRMATION.
      c._throwsFirewall(() => c._grant_via_token("trust", first["id"] as string), "STALE_CONFIRMATION");
    } finally {
      await killChild(child);
    }
  });

  test("test_project_trust_needs_matching_tuple", async () => {
    const c = get();
    c.conn.prepare("INSERT INTO project_trust(project, granted_by, granted_at) VALUES (?, 'human:local', 0)").run(PROJ); // rendering-only; human gate covered elsewhere
    const plain = c._send();
    assert.equal(trust.trust_state(c.conn, c._row(plain["id"] as string) as Dict)["state"], "project");
    const child = spawnSleeper();
    try {
      assert.ok(child.pid !== undefined);
      deregister_session(c.conn, { session_id: A, root: c.root });
      register_session(c.conn, {
        session_id: A, project: PROJ, cwd: c.root, alias: "sender-a", pid: child.pid, root: c.root,
      });
      const st = trust.trust_state(c.conn, c._row(plain["id"] as string) as Dict);
      assert.equal(st["state"], "attested");
      assert.ok(st["incarnation_changed"]);
    } finally {
      await killChild(child);
    }
  });
});
