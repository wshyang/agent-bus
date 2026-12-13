/** Tests for sender filters: per-session blocklists + PID-attested allow-lists (schema v8).
 * Mechanical 1:1 port of tests/test_sender_filters.py to node:test.
 * Adaptations: assertRaises(FirewallError)+.code -> _throwsFirewall(.code);
 * in-process cli.main()+redirect -> spawnSync node ../src/cli.ts (--bus-dir root;
 * SystemExit code -> proc.status; CLI child ppid == test pid == registered owner so
 * verify_caller passes exactly as in-process did). HUMAN_ONLY_ENV_KEYS stripped from
 * subprocess env by default (= Python mock.patch.dict removing them for human tests;
 * otherwise the pi test-runner env would trip _require_human_only in every CLI call);
 * mock.patch.dict env in-process -> save/delete/restore process.env keys;
 * kwargs -> options objects; filters/trust modules -> named imports (same names). */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { DatabaseSync } from "node:sqlite";
import type { SQLOutputValue } from "node:sqlite";

import { SCHEMA_VERSION, open_db } from "../src/db.ts";
import { FirewallError } from "../src/firewall.ts";
import * as filters from "../src/filters.ts";
import { fanout_tasks, register_session, send_message } from "../src/messaging.ts";
import { spool_path } from "../src/paths.ts";
import { emit_spool_notifications } from "../src/spool.ts";
import * as trust from "../src/trust.ts";
import { build_status, format_status_text } from "../src/watch.ts";

const CLI_PATH = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const PROJ = "proj-filters";
const A = "claude:sender-a";
const X = "agy:recipient-x";
const W = "pi:worker-w";
const B = "pi:peer-b";
const C = "pi:intruder-c";

const ALIAS: Record<string, string> = { [A]: "sender-a", [X]: "recipient-x", [W]: "worker-w", [B]: "peer-b", [C]: "intruder-c" };
const ROLE: Record<string, string> = { [W]: "worker" };

type Row = Record<string, SQLOutputValue>;
type Dict = Record<string, unknown>;

class _FilterCase {
  tmp = "";
  root = "";
  conn!: DatabaseSync;

  setUp(): void {
    this.tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ab-filters-"));
    this.root = path.join(this.tmp, "bus");
    this.conn = open_db(this.root);
    for (const sid of [A, X, W, B, C]) {
      register_session(this.conn, {
        session_id: sid, project: PROJ, cwd: this.root,
        alias: ALIAS[sid], role: ROLE[sid] ?? "peer", pid: process.pid, root: this.root,
      });
    }
  }
  tearDown(): void {
    try { this.conn.close(); } catch { /* ok */ }
    fs.rmSync(this.tmp, { recursive: true, force: true });
  }
  _send(opts: { frm?: string; to?: string; kind?: string; verified?: boolean | null; now?: number | null; priority?: string | null; subject?: string } = {}): Dict {
    return send_message(this.conn, {
      from_session: opts.frm ?? A, to_target: opts.to ?? X, kind: opts.kind ?? "query",
      subject: opts.subject ?? "s", body: "hello", project: PROJ,
      priority: opts.priority ?? null, caller_verified: opts.verified === undefined ? true : opts.verified,
      now: opts.now ?? null, root: this.root,
    }) as Dict;
  }
  _count(): number {
    return Number((this.conn.prepare("SELECT COUNT(*) AS n FROM messages").get() as Row)["n"]);
  }
  _spool(sid: string): string {
    const p = spool_path(sid, this.root);
    return fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "";
  }
  _block(pattern: string, opts: { recipient?: string; reason?: string | null } = {}): unknown {
    const recipient = opts.recipient ?? X;
    return filters.block_add(this.conn, {
      actor_session: recipient, recipient_session: recipient, pattern, reason: opts.reason ?? null,
    });
  }
  _throwsFirewall(fn: () => unknown, code: string): FirewallError {
    let caught: unknown = null;
    try { fn(); } catch (e) { caught = e; }
    assert.ok(caught instanceof FirewallError, String(caught));
    assert.equal((caught as FirewallError).code, code);
    return caught as FirewallError;
  }
  _cli(argv: string[], extraEnv: Record<string, string> = {}): [number, string, string] {
    const env: Record<string, string> = { ...process.env, AGENT_BUS_DIR: this.root, ...extraEnv } as Record<string, string>;
    // Strip human-only keys unless explicitly set via extraEnv (see header).
    for (const k of trust.HUMAN_ONLY_ENV_KEYS) {
      if (!(k in extraEnv)) delete env[k];
    }
    const proc = spawnSync(process.execPath, [CLI_PATH, "--bus-dir", this.root, ...argv], { env, encoding: "utf8" });
    return [proc.status ?? -1, proc.stdout ?? "", proc.stderr ?? ""];
  }
  _withHumanEnv(fn: () => void): void {
    const saved: Record<string, string | undefined> = {};
    for (const k of trust.HUMAN_ONLY_ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
    try { fn(); } finally {
      for (const k of trust.HUMAN_ONLY_ENV_KEYS) {
        if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
      }
    }
  }
}

function cases(name: string, define: (get: () => _FilterCase) => void): void {
  describe(name, () => {
    const box: { c: _FilterCase } = { c: new _FilterCase() };
    beforeEach(() => { box.c = new _FilterCase(); box.c.setUp(); });
    afterEach(() => box.c.tearDown());
    define(() => box.c);
  });
}

cases("BlockTests", (get) => {
  test("test_direct_block_is_synchronous_and_inserts_nothing", () => {
    const c = get();
    c._block(A, { reason: "noisy" });
    const before = c._count();
    const err = c._throwsFirewall(() => c._send({ subject: "BLOCKME-1" }), "RECIPIENT_BLOCKED");
    assert.ok(err.message.includes("Blocked by"), err.message);
    assert.ok(err.message.includes("noisy"), err.message);
    assert.equal(c._count(), before);
    assert.ok(!c._spool(X).includes("BLOCKME-1"));
  });

  test("test_blocked_audit_persisted", () => {
    const c = get();
    c._block(A);
    c._throwsFirewall(() => c._send({ now: 1000 }), "RECIPIENT_BLOCKED");
    const rows = c.conn.prepare(
      "SELECT actor_session, details_json FROM audit_events WHERE event_type = 'message.blocked'",
    ).all() as Row[];
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!["actor_session"], A);
    const details = JSON.parse(String(rows[0]!["details_json"])) as Dict;
    assert.equal(details["target"], X);
    assert.equal(details["mode"], "block");
  });

  test("test_urgent_still_blocked", () => {
    const c = get();
    c._block(A);
    c._throwsFirewall(() => c._send({ kind: "task.assign", priority: "urgent" }), "RECIPIENT_BLOCKED");
    assert.equal(c._count(), 0);
  });

  test("test_alias_target_blocked_by_session_pattern", () => {
    const c = get();
    c._block(A);
    c._throwsFirewall(() => c._send({ to: "@recipient-x" }), "RECIPIENT_BLOCKED");
  });

  test("test_alias_and_role_patterns_match_sender", () => {
    const c = get();
    c._block("@sender-a");
    c._throwsFirewall(() => c._send({ frm: A }), "RECIPIENT_BLOCKED");
    filters.block_remove(c.conn, { actor_session: X, recipient_session: X, pattern: "@sender-a" });
    c._block("role:worker");
    c._throwsFirewall(() => c._send({ frm: W }), "RECIPIENT_BLOCKED");
    // non-worker sender unaffected by the role rule
    c._send({ frm: C });
  });

  test("test_human_sender_never_blocked", () => {
    const c = get();
    c._block(A);
    c._block("role:peer");
    const res = send_message(c.conn, {
      from_session: "human:alice", to_target: X, kind: "query",
      subject: "s", body: "hi", project: PROJ, root: c.root,
    }) as Dict;
    assert.equal(res["priority"], "normal");
  });

  test("test_block_remove_reallows", () => {
    const c = get();
    c._block(A);
    const res = filters.block_remove(c.conn, { actor_session: X, recipient_session: X, pattern: A });
    assert.ok(res["removed"]);
    c._send({ frm: A });
  });
});

cases("RepeatEscalationTests", (get) => {
  test("test_third_attempt_escalates_and_status_warns", () => {
    const c = get();
    c._block(A, { reason: "spam" });
    for (const ts of [1000, 1010]) {
      const err = c._throwsFirewall(() => c._send({ now: ts }), "RECIPIENT_BLOCKED");
      assert.ok(!err.message.includes("REPEATED_BLOCKED_SEND"), err.message);
    }
    const err3 = c._throwsFirewall(() => c._send({ now: 1020 }), "RECIPIENT_BLOCKED");
    assert.ok(err3.message.includes("REPEATED_BLOCKED_SEND"), err3.message);

    const st = build_status(c.conn, { project: PROJ, now: 1030 });
    const blocked = st["blocked_senders"] as Dict[];
    assert.equal(blocked.length, 1);
    const entry = blocked[0]!;
    assert.equal(entry["sender"], A);
    assert.equal(entry["target"], X);
    assert.equal(entry["count"], 3);
    const text = format_status_text(st);
    assert.ok(text.includes("BLOCKED_SENDER:"), text);
    assert.ok(text.includes(A), text);
  });

  test("test_repeat_counter_resets_after_window", () => {
    const c = get();
    c._block(A);
    for (const ts of [1000, 1010, 1020]) {
      c._throwsFirewall(() => c._send({ now: ts }), "RECIPIENT_BLOCKED");
    }
    const err = c._throwsFirewall(() => c._send({ now: 2000 }), "RECIPIENT_BLOCKED");
    assert.ok(!err.message.includes("REPEATED_BLOCKED_SEND"), err.message);
  });
});

cases("AllowlistTests", (get) => {
  test("test_reject_unverified_spoof_even_when_pattern_matches", () => {
    const c = get();
    filters.allowlist_set(c.conn, { actor_session: X, recipient_session: X, patterns: ["@worker-w"], mode: "reject" });
    c._throwsFirewall(() => c._send({ frm: W, verified: false }), "RECIPIENT_ALLOWLISTED");
    assert.equal(c._count(), 0);
    // verified listed sender passes
    c._send({ frm: W, verified: true });
  });

  test("test_reject_verified_but_unlisted", () => {
    const c = get();
    filters.allowlist_set(c.conn, { actor_session: X, recipient_session: X, patterns: ["@worker-w"], mode: "reject" });
    c._throwsFirewall(() => c._send({ frm: A, verified: true }), "RECIPIENT_ALLOWLISTED");
  });

  test("test_mute_stores_low_priority_without_wake", () => {
    const c = get();
    filters.allowlist_set(c.conn, { actor_session: X, recipient_session: X, patterns: ["@worker-w"], mode: "mute" });
    const res = c._send({ frm: A, kind: "task.assign", subject: "MUTE-ME-1" });
    assert.equal(res["priority"], "low");
    assert.ok(res["muted_by_allowlist"]);
    const row = c.conn.prepare("SELECT * FROM messages WHERE id = ?").get(res["id"] as string) as Row;
    assert.equal(row["priority"], "low");
    assert.ok(!c._spool(X).includes("MUTE-ME-1"));
    assert.deepEqual(res["notified"], []);
  });

  test("test_block_overrides_allowlist_allow", () => {
    const c = get();
    filters.allowlist_set(c.conn, { actor_session: X, recipient_session: X, patterns: [A], mode: "reject" });
    c._block(A);
    c._throwsFirewall(() => c._send({ frm: A, verified: true }), "RECIPIENT_BLOCKED");
  });

  test("test_allowlist_off_reopens", () => {
    const c = get();
    filters.allowlist_set(c.conn, { actor_session: X, recipient_session: X, patterns: ["@worker-w"], mode: "reject" });
    filters.allowlist_off(c.conn, { actor_session: X, recipient_session: X });
    c._send({ frm: A });
    const listing = filters.allowlist_list(c.conn, { actor_session: X, recipient_session: X });
    assert.equal(listing["mode"], "open");
    assert.deepEqual(listing["allow"], []);
  });

  test("test_invalid_patterns_rejected", () => {
    const c = get();
    for (const bad of ["no-colon-here", "role:", "@", "claude:bad id"]) {
      const err = c._throwsFirewall(() => filters.block_add(c.conn, {
        actor_session: X, recipient_session: X, pattern: bad,
      }), "INVALID_FILTER_PATTERN");
      assert.ok(err instanceof FirewallError, bad);
    }
  });
});

cases("MultiRecipientTests", (get) => {
  test("test_project_broadcast_skips_blocked_peer_silently", () => {
    const c = get();
    c._block(A);
    const res = c._send({ to: `project:${PROJ}`, kind: "notice", subject: "BCAST-1" });
    assert.ok(res["broadcast"]);
    const rows = c.conn.prepare("SELECT resolved_to FROM messages").all() as Row[];
    const resolved = new Set(rows.map((r) => r["resolved_to"] as string));
    assert.ok(!resolved.has(X));
    assert.ok(resolved.has(B));
    assert.ok(!c._spool(X).includes("BCAST-1"));
  });

  test("test_board_mention_skips_blocked_recipient", () => {
    const c = get();
    c._block(A);
    const res = send_message(c.conn, {
      from_session: A, to_target: `board:${PROJ}`, kind: "query",
      subject: "s", body: "hi @recipient-x @peer-b", project: PROJ,
      caller_verified: true, root: c.root,
    }) as Dict;
    const mentioned = res["mentioned_sessions"] as string[];
    assert.ok(mentioned.includes(B));
    assert.ok(!mentioned.includes(X));
    const rows = c.conn.prepare("SELECT session_id FROM board_mentions").all() as Row[];
    assert.ok(!new Set(rows.map((r) => r["session_id"] as string)).has(X));
  });

  test("test_board_mention_attested_allowlisted_sender_wakes_recipient", () => {
    const c = get();
    // Regression: board INSERT must persist sender_verified, else the spool
    // re-check silently drops wakes for attested allowlisted senders.
    filters.allowlist_set(c.conn, { actor_session: X, recipient_session: X, patterns: ["@sender-a"], mode: "reject" });
    const res = send_message(c.conn, {
      from_session: A, to_target: `board:${PROJ}`, kind: "query",
      subject: "ALLOW-WAKE-1", body: "hi @recipient-x", project: PROJ,
      caller_verified: true, root: c.root,
    }) as Dict;
    assert.ok((res["mentioned_sessions"] as string[]).includes(X));
    const row = c.conn.prepare("SELECT sender_verified FROM messages WHERE id = ?").get(res["id"] as string) as Row;
    assert.equal(row["sender_verified"], 1);
    const bm = Number((c.conn.prepare(
      "SELECT COUNT(*) AS n FROM board_mentions WHERE message_id = ? AND session_id = ?",
    ).get(res["id"] as string, X) as Row)["n"]);
    assert.equal(bm, 1);
    assert.ok((res["notified"] as string[]).includes(X));
    assert.ok(c._spool(X).includes("ALLOW-WAKE-1"));
  });

  test("test_project_broadcast_stores_sender_verified", () => {
    const c = get();
    const res = c._send({ to: `project:${PROJ}`, kind: "notice", subject: "BCAST-SV-1" });
    assert.ok(res["broadcast"]);
    const rows = c.conn.prepare("SELECT sender_verified FROM messages").all() as Row[];
    assert.ok(rows.length > 0);
    assert.ok(rows.every((r) => r["sender_verified"] === 1));
  });

  test("test_queue_wake_skips_blocked_worker", () => {
    const c = get();
    c._block(A, { recipient: W });
    const res = c._send({ to: "queue:any/worker", kind: "task.assign", subject: "Q-1" });
    assert.ok(!(res["notified"] as string[] | undefined)?.includes(W));
    assert.ok(!c._spool(W).includes("Q-1"));
  });
});

cases("AuthorityTests", (get) => {
  test("test_peer_cannot_edit_another_sessions_filters", () => {
    const c = get();
    c._throwsFirewall(() => filters.block_add(c.conn, {
      actor_session: W, recipient_session: X, pattern: A,
    }), "CALLER_UNVERIFIED");
    c._throwsFirewall(() => filters.allowlist_set(c.conn, {
      actor_session: W, recipient_session: X, patterns: [A],
    }), "CALLER_UNVERIFIED");
  });

  test("test_human_for_override_works", () => {
    const c = get();
    c._withHumanEnv(() => {
      const res = filters.block_add(c.conn, {
        actor_session: "human:alice", recipient_session: X, pattern: A, reason: "ops",
      }) as Dict;
      assert.equal(res["pattern"], A);
    });
    c._throwsFirewall(() => c._send({ frm: A }), "RECIPIENT_BLOCKED");
  });

  test("test_human_blocked_when_agent_env_present", () => {
    const c = get();
    const saved = process.env["AGENT_BUS_SESSION_ID"];
    process.env["AGENT_BUS_SESSION_ID"] = A;
    try {
      c._throwsFirewall(() => filters.block_add(c.conn, {
        actor_session: "human:alice", recipient_session: X, pattern: A,
      }), "HUMAN_ONLY");
    } finally {
      if (saved === undefined) delete process.env["AGENT_BUS_SESSION_ID"];
      else process.env["AGENT_BUS_SESSION_ID"] = saved;
    }
  });
});

cases("CliTests", (get) => {
  test("test_cli_block_then_send_exit_2", () => {
    const c = get();
    let [code, , err] = c._cli(["--session", X, "block", "add", A, "--reason", "cli spam"]);
    assert.equal(code, 0, err);
    [code, , err] = c._cli(["--session", X, "block", "list"]);
    assert.equal(code, 0, err);
    const [, out] = c._cli(["--session", X, "block", "list"]);
    assert.ok(out.includes(A), out);
    assert.ok(out.includes("cli spam"), out);
    assert.equal(c._count(), 0);
    [code, , err] = c._cli(["--session", A, "send", "--to", X, "--kind", "query",
      "--subject", "s", "--body", "b", "--project", PROJ]);
    assert.equal(code, 2, err);
    assert.ok(err.includes("RECIPIENT_BLOCKED"), err);
    assert.equal(c._count(), 0);
  });

  test("test_fanout_direct_blocked_by_recipient", () => {
    const c = get();
    c._block(A);
    const before = c._count();
    c._throwsFirewall(() => fanout_tasks(c.conn, {
      from_session: A, to_target: X, subject: "s", slices: ["a"], project: PROJ, root: c.root,
    }), "RECIPIENT_BLOCKED");
    assert.equal(c._count(), before);
  });

  test("test_spool_direct_wake_skips_blocked_sender", () => {
    const c = get();
    const res = c._send();
    c._block(A);
    const row = c.conn.prepare("SELECT * FROM messages WHERE id = ?").get(res["id"] as string) as Row;
    const notified = emit_spool_notifications(c.conn, row as Dict, "direct", {}, c.root);
    assert.deepEqual(notified, []);
  });

  test("test_cli_trust_list_requires_caller", () => {
    const c = get();
    let [code, , err] = c._cli(["--session", "pi:ghost-404", "trust", "list"]);
    assert.equal(code, 2, err);
    assert.ok(err.includes("CALLER_UNVERIFIED"), err);
    [code, , err] = c._cli(["--session", X, "trust", "list"]);
    assert.equal(code, 0, err);
  });

  test("test_cli_allowlist_mute_stderr_notice", () => {
    const c = get();
    let [code, , err] = c._cli(["--session", X, "allowlist", "set", "@worker-w", "--mode", "mute"]);
    assert.equal(code, 0, err);
    [code, , err] = c._cli(["--session", A, "send", "--to", X, "--kind", "query",
      "--subject", "s", "--body", "b", "--project", PROJ]);
    assert.equal(code, 0, err);
    assert.ok(err.includes("mute mode"), err);
    const row = c.conn.prepare("SELECT priority FROM messages").get() as Row;
    assert.equal(row["priority"], "low");
  });

  test("test_trust_deny_block_synergy", () => {
    const c = get();
    const [code, , err] = c._cli(["--session", X, "trust", "deny", "--from", A, "--block"]);
    assert.equal(code, 0, err);
    const rows = filters.block_list(c.conn, { actor_session: X, recipient_session: X });
    assert.deepEqual(rows.map((r) => r["pattern"]), [A]);
    c._throwsFirewall(() => c._send({ frm: A }), "RECIPIENT_BLOCKED");
  });

  test("test_cli_post_attested_allowlisted_wakes_recipient", () => {
    const c = get();
    filters.allowlist_set(c.conn, { actor_session: X, recipient_session: X, patterns: ["@sender-a"], mode: "reject" });
    const [code, , err] = c._cli(["--session", A, "post", "--subject", "CLI-WAKE-1",
      "--body", "hi @recipient-x", "--project", PROJ]);
    assert.equal(code, 0, err);
    assert.ok(c._spool(X).includes("CLI-WAKE-1"));
  });

  test("test_cli_human_for_override", () => {
    const c = get();
    const [code, , err] = c._cli(["--session", "human:alice", "block", "add", A, "--for", X]);
    assert.equal(code, 0, err);
    const rows = filters.block_list(c.conn, { actor_session: X, recipient_session: X });
    assert.deepEqual(rows.map((r) => r["pattern"]), [A]);
  });
});

describe("SchemaMigrationTests", () => {
  test("test_fresh_db_is_v9_with_filter_schema", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ab-filt-schema-"));
    try {
      const conn = open_db(path.join(tmp, "bus"));
      const ver = Number((conn.prepare("PRAGMA user_version").get() as Row)["user_version"]);
      const cols = new Set((conn.prepare("PRAGMA table_info(sessions)").all() as Row[]).map((r) => String(r["name"])));
      const hasTable = conn.prepare(
        "SELECT 1 AS one FROM sqlite_master WHERE type='table' AND name='session_filters'",
      ).get() !== undefined;
      conn.close();
      assert.equal(SCHEMA_VERSION, 14);
      assert.equal(ver, 14);
      assert.ok(cols.has("filter_mode"));
      assert.ok(hasTable);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("test_v7_db_gains_filter_schema", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ab-filt-schema7-"));
    try {
      const root = path.join(tmp, "bus");
      let conn = open_db(root);
      conn.exec("ALTER TABLE sessions DROP COLUMN filter_mode");
      conn.exec("DROP TABLE session_filters");
      conn.exec("PRAGMA user_version = 7");
      conn.close();
      conn = open_db(root);
      const cols = new Set((conn.prepare("PRAGMA table_info(sessions)").all() as Row[]).map((r) => String(r["name"])));
      const ver = Number((conn.prepare("PRAGMA user_version").get() as Row)["user_version"]);
      const hasTable = conn.prepare(
        "SELECT 1 AS one FROM sqlite_master WHERE type='table' AND name='session_filters'",
      ).get() !== undefined;
      conn.close();
      assert.ok(cols.has("filter_mode"));
      assert.ok(hasTable);
      assert.equal(ver, SCHEMA_VERSION);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
