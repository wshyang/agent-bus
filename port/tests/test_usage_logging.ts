/** Pi child usage logging (swarm-finding-03): v13 migration, idempotent
 * usage reports, reporter authorisation, dual-metric summary, unknown spawns.
 * Mechanical 1:1 port of tests/test_usage_logging.py to node:test. */

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { DatabaseSync } from "node:sqlite";

import { SCHEMA_VERSION, open_db } from "../src/db.ts";
import { FirewallError } from "../src/firewall.ts";
import { usage_summary } from "../src/ledger.ts";
import { record_usage, register_session } from "../src/messaging.ts";
import { HUMAN_ONLY_ENV_KEYS } from "../src/trust.ts";

const CLI_PATH = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const PROJ = "proj-usage";
const PARENT = "pi:parent1";
const OTHER_PARENT = "pi:otherparent";
const CHILD = "pi:child1";
const CHILD2 = "pi:child2"; // registered under PARENT, never reported
const STRANGER = "pi:stranger1";

type Row = Record<string, unknown>;

class _Case {
  tmp = "";
  root = "";
  conn!: DatabaseSync;
  t0 = 0;

  setUp(): void {
    this.tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ab-usage-"));
    this.root = path.join(this.tmp, "bus");
    this.conn = open_db(this.root);
    this.t0 = Math.floor(Date.now() / 1000);
  }
  tearDown(): void {
    try { this.conn.close(); } catch { /* ok */ }
    fs.rmSync(this.tmp, { recursive: true, force: true });
  }
  _register(sid: string, opts: Record<string, unknown> = {}): Row {
    const reg: Record<string, unknown> = {
      project: PROJ, cwd: this.root, pid: process.pid, now: this.t0, root: this.root, ...opts,
    };
    return register_session(this.conn, { session_id: sid, ...reg } as Parameters<typeof register_session>[1]) as Row;
  }
  _seed(): void {
    this._register(PARENT, { role: "orchestrator" });
    this._register(OTHER_PARENT, { role: "orchestrator" });
    this._register(CHILD, { role: "subagent", listen_mode: "off", parent_session_id: PARENT });
    this._register(CHILD2, { role: "subagent", listen_mode: "off", parent_session_id: PARENT });
    this._register(STRANGER);
  }
  _row(sid: string): Row {
    return this.conn.prepare("SELECT * FROM sessions WHERE session_id = ?").get(sid) as Row;
  }
  _report(opts: Record<string, unknown> = {}): Row {
    const o: Record<string, unknown> = {
      reporter_session: CHILD, parent_session_id: PARENT, spawn_id: "sp1", now: this.t0 + 5, ...opts,
    };
    return record_usage(this.conn, o as Parameters<typeof record_usage>[1]) as Row;
  }
  _cliRun(argv: string[]): [number, string, string] {
    const fullEnv: NodeJS.ProcessEnv = { ...process.env };
    for (const k of HUMAN_ONLY_ENV_KEYS) delete fullEnv[k];
    try {
      const out = execFileSync(process.execPath, [CLI_PATH, "--bus-dir", this.root, ...argv], { env: fullEnv, encoding: "utf8", timeout: 30000 });
      return [0, String(out), ""];
    } catch (e: unknown) {
      const err = e as { status?: number; stdout?: string | Buffer; stderr?: string | Buffer };
      return [typeof err.status === "number" ? err.status : 1, String(err.stdout ?? ""), String(err.stderr ?? "")];
    }
  }
  _throwsFirewall(fn: () => unknown, code: string): void {
    assert.throws(fn, (e: unknown) => {
      assert.ok(e instanceof FirewallError, String(e));
      assert.equal((e as FirewallError).code, code);
      return true;
    });
  }
  _usageCount(): number {
    return Number((this.conn.prepare("SELECT COUNT(*) AS n FROM usage_events").get() as Row)["n"]);
  }
}

describe("RegistrationTests", () => {
  let c: _Case;
  beforeEach(() => { c = new _Case(); c.setUp(); });
  afterEach(() => c.tearDown());

  test("test_parent_linkage_and_unset_default", () => {
    c._seed();
    assert.equal(c._row(CHILD)["parent_session_id"], PARENT);
    assert.equal(c._row(CHILD)["role"], "subagent");
    assert.equal(c._row(CHILD)["listen_mode"], "off");
    assert.equal(c._row(PARENT)["parent_session_id"], null);
  });

  test("test_reregister_without_parent_preserves_link", () => {
    c._seed();
    c._register(CHILD, { role: "subagent", listen_mode: "off" });
    assert.equal(c._row(CHILD)["parent_session_id"], PARENT);
  });
});

describe("MigrationTests", () => {
  test("test_v12_to_v13_preserves_rows_and_rerun_noop", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ab-usage-mig-"));
    try {
      const root = path.join(tmp, "bus");
      let conn = open_db(root);
      assert.equal(SCHEMA_VERSION, 14);
      register_session(conn, {
        session_id: PARENT, project: PROJ, cwd: tmp, pid: process.pid, root,
      });
      conn.exec("DROP INDEX IF EXISTS idx_sessions_project_parent");
      conn.exec("ALTER TABLE sessions DROP COLUMN parent_session_id");
      conn.exec("DROP TABLE usage_events");
      conn.exec("PRAGMA user_version = 12");
      conn.close();

      conn = open_db(root);
      const cols = new Set((conn.prepare("PRAGMA table_info(sessions)").all() as Row[]).map((r) => String(r["name"])));
      assert.ok(cols.has("parent_session_id"));
      const row = conn.prepare("SELECT session_id FROM sessions WHERE session_id = ?").get(PARENT);
      assert.ok(row !== undefined && row !== null);
      assert.ok(conn.prepare("SELECT 1 AS one FROM sqlite_master WHERE type='table' AND name='usage_events'").get() !== undefined);
      assert.equal(Number((conn.prepare("PRAGMA user_version").get() as Row)["user_version"]), 14);
      conn.close();

      conn = open_db(root);
      assert.ok(conn.prepare("SELECT 1 AS one FROM sessions WHERE session_id = ?").get(PARENT) !== undefined);
      assert.equal(usage_summary(conn, { parent_session_id: PARENT }).reports, 0);
      conn.close();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("ReportTests", () => {
  let c: _Case;
  beforeEach(() => { c = new _Case(); c.setUp(); c._seed(); });
  afterEach(() => c.tearDown());

  test("test_self_report_and_duplicate_no_double_count", () => {
    const first = c._report({
      input_tokens: 100, output_tokens: 40, cache_read: 30,
      cache_write: 10, cost_usd: 0.25, turns: 3, context_tokens: 500,
    });
    assert.equal(first["source"], "self");
    assert.equal(first["session_id"], CHILD);
    assert.equal("idempotent_replay" in first, false);
    const again = c._report({
      reporter_session: PARENT, session_id: CHILD, source: "parent",
      input_tokens: 999, output_tokens: 999,
    });
    assert.equal(again["idempotent_replay"], true);
    assert.equal(again["id"], first["id"]);
    assert.equal(again["input"], 100);
    const summary = usage_summary(c.conn, { parent_session_id: PARENT });
    assert.equal(summary.reports, 1);
  });

  test("test_parent_report_acceptance_fixture", () => {
    const rec = c._report({
      reporter_session: PARENT, session_id: CHILD, source: "parent",
      spawn_id: "sp-parent", input_tokens: 10, output_tokens: 5, cost_usd: 0.1, turns: 1,
    });
    assert.equal(rec["source"], "parent");
    assert.equal(rec["parent_session_id"], PARENT);
    const summary = usage_summary(c.conn, { parent_session_id: PARENT });
    assert.equal(summary.reports, 1);
    assert.equal(summary.input, 10);
  });

  test("test_unrelated_reporter_rejected", () => {
    c._throwsFirewall(
      () => c._report({ reporter_session: STRANGER, session_id: CHILD, source: "self" }),
      "USAGE_REPORTER_UNAUTHORISED",
    );
    assert.equal(c._usageCount(), 0);
  });

  test("test_descendant_shell_reporter_rejected", () => {
    const sleeper = spawn("sleep", ["30"], { stdio: "ignore" });
    try {
      assert.ok(typeof sleeper.pid === "number");
      c._register("pi:foreignchild", {
        role: "subagent", listen_mode: "off", parent_session_id: PARENT, pid: sleeper.pid,
      });
      c._throwsFirewall(
        () => record_usage(c.conn, {
          reporter_session: "pi:foreignchild", parent_session_id: PARENT,
          spawn_id: "sp-foreign", input_tokens: 1, now: c.t0 + 5,
        }),
        "USAGE_REPORTER_UNAUTHORISED",
      );
    } finally {
      sleeper.kill();
    }
  });

  test("test_other_parent_cannot_report_under_foreign_parent", () => {
    c._throwsFirewall(
      () => c._report({ reporter_session: OTHER_PARENT, session_id: CHILD, source: "parent" }),
      "USAGE_REPORTER_UNAUTHORISED",
    );
    c._throwsFirewall(
      () => record_usage(c.conn, {
        reporter_session: OTHER_PARENT, parent_session_id: OTHER_PARENT,
        session_id: CHILD, spawn_id: "sp-other", source: "parent", input_tokens: 1, now: c.t0 + 5,
      }),
      "USAGE_REPORTER_UNAUTHORISED",
    );
  });

  test("test_negative_and_noninteger_counts_rejected", () => {
    const cases: Array<Record<string, unknown>> = [
      { input_tokens: -1 }, { output_tokens: -5 }, { cache_read: 1.5 },
      { turns: true }, { cost_usd: -0.5 },
    ];
    for (const kw of cases) {
      c._throwsFirewall(() => c._report(kw), "USAGE_INVALID");
    }
    assert.equal(c._usageCount(), 0);
  });

  test("test_summary_dual_metric_math_and_unknown_spawns", () => {
    c._report({ input_tokens: 100, output_tokens: 40, cache_read: 30, cache_write: 10, cost_usd: 0.25, turns: 3 });
    const summary = usage_summary(c.conn, { parent_session_id: PARENT });
    assert.equal(summary.events, 180);
    assert.equal(summary.fresh_output, 140);
    assert.equal(summary.cost_usd, 0.25);
    assert.equal(summary.turns, 3);
    assert.deepEqual(summary.unknown_spawns.map((u) => u.session_id), [CHILD2]);
  });

  test("test_session_and_project_filters", () => {
    c._report({ input_tokens: 7, output_tokens: 3 });
    const bySession = usage_summary(c.conn, { session_id: CHILD });
    assert.equal(bySession.reports, 1);
    assert.equal(bySession.events, 10);
    const byProject = usage_summary(c.conn, { project: PROJ });
    assert.equal(byProject.reports, 1);
    assert.deepEqual(byProject.unknown_spawns.map((u) => u.session_id), [CHILD2]);
  });
});

describe("CliTests", () => {
  let c: _Case;
  beforeEach(() => { c = new _Case(); c.setUp(); c._seed(); });
  afterEach(() => c.tearDown());

  test("test_cli_report_summary_and_replay", () => {
    const [code1, out1] = c._cliRun([
      "--session", PARENT, "--json", "usage", "report",
      "--spawn-id", "sp-cli", "--parent", PARENT, "--source", "parent",
      "--child", CHILD, "--input", "100", "--output", "40",
      "--cache-read", "30", "--cache-write", "10", "--cost", "0.25", "--turns", "3",
    ]);
    assert.equal(code1, 0);
    const first = JSON.parse(out1) as Row;
    assert.equal(first["source"], "parent");

    const [code2, out2] = c._cliRun([
      "--session", PARENT, "--json", "usage", "report",
      "--spawn-id", "sp-cli", "--parent", PARENT, "--source", "parent",
      "--child", CHILD, "--input", "999",
    ]);
    assert.equal(code2, 0);
    assert.equal((JSON.parse(out2) as Row)["idempotent_replay"], true);

    const [code3, out3] = c._cliRun(["--json", "usage", "summary", "--parent", PARENT]);
    assert.equal(code3, 0);
    const summary = JSON.parse(out3) as Row;
    assert.equal(summary["reports"], 1);
    assert.equal(summary["events"], 180);
    assert.equal(summary["fresh_output"], 140);
    assert.deepEqual((summary["unknown_spawns"] as Row[]).map((u) => u["session_id"]), [CHILD2]);
  });

  test("test_cli_negative_count_exit_nonzero_no_row", () => {
    const [code, , err] = c._cliRun([
      "--session", CHILD, "--json", "usage", "report",
      "--spawn-id", "sp-neg", "--parent", PARENT, "--input", "-5",
    ]);
    assert.equal(code, 2);
    assert.ok(err.includes("USAGE_INVALID"), err);
    assert.equal(c._usageCount(), 0);
  });

  test("test_cli_register_parent_flag", () => {
    const [code, out] = c._cliRun([
      "--session", "pi:newchild", "--json", "register",
      "--project", PROJ, "--cwd", c.root, "--role", "subagent",
      "--listen", "off", "--parent", PARENT,
    ]);
    assert.equal(code, 0);
    assert.equal((JSON.parse(out) as Row)["parent_session_id"], PARENT);
  });
});
