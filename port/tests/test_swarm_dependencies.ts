/** Swarm task dependencies (swarm-plan-dispatch-builder core): schema v14
 * migration, ledger.add_task depends_on validation/cycle check, and the
 * `tasks add --depends-on` / `tasks list` CLI surface.
 * Mechanical 1:1 port of tests/test_swarm_dependencies.py to node:test.
 * Adaptations: conn.execute/fetchone()[0] -> prepare().get() named columns;
 * mock.patch.object(ledger, "gen_id") -> the `_genIdHook` seam in ledger.ts
 * (fake returning the fixed id, restored after); in-process cli.main() with
 * captured streams -> spawnSync(node, ../src/cli.ts, --bus-dir root
 * --session orch ...) with the same argv (per port brief). */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { DatabaseSync } from "node:sqlite";

import { SCHEMA_VERSION, open_db } from "../src/db.ts";
import * as ledger from "../src/ledger.ts";
import {
  add_task,
  close_swarm,
  get_swarm_status,
  init_swarm,
  list_tasks,
} from "../src/ledger.ts";
import { register_session } from "../src/messaging.ts";

const CLI_PATH = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const PROJ = "proj-dep";
const ORCH = "pi:orch";
type Dict = Record<string, unknown>;
type Row = Record<string, unknown>;

class _Case {
  tmp = "";
  root = "";
  conn!: DatabaseSync;
  now = 0;

  setUp(): void {
    this.tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ab-swarmdep-"));
    this.root = path.join(this.tmp, "bus");
    this.conn = open_db(this.root);
    this.now = Math.floor(Date.now() / 1000);
    register_session(this.conn, {
      session_id: ORCH, project: PROJ, cwd: this.root,
      alias: "orch", role: "orchestrator", mode: "orchestrator",
      listen_mode: "normal", pid: process.pid, now: this.now, root: this.root,
    });
    init_swarm(this.conn, {
      project: PROJ, title: "Dep Plan", created_by: ORCH, now: this.now,
    });
  }
  tearDown(): void {
    try { this.conn.close(); } catch { /* ok */ }
    fs.rmSync(this.tmp, { recursive: true, force: true });
  }
  _add(title: string, kw: Record<string, unknown> = {}): Dict {
    return add_task(this.conn, {
      project: PROJ, title, now: this.now, ...kw,
    } as Parameters<typeof add_task>[1]) as Dict;
  }
  _count(): number {
    return Number((this.conn.prepare("SELECT COUNT(*) AS n FROM swarm_tasks").get() as Row)["n"]);
  }
  _raw(taskId: string): string {
    return String(
      (this.conn.prepare("SELECT depends_on_json FROM swarm_tasks WHERE id = ?").get(taskId) as Row)["depends_on_json"],
    );
  }
  _cli(...argv: string[]): [number, string, string] {
    const proc = spawnSync(process.execPath, [
      CLI_PATH, "--bus-dir", this.root, "--session", ORCH, ...argv,
    ], { env: { ...process.env, AGENT_BUS_DIR: this.root }, encoding: "utf8", timeout: 120000 });
    assert.equal(proc.error, undefined, String(proc.error));
    return [proc.status ?? 1, proc.stdout ?? "", proc.stderr ?? ""];
  }
  _cliAdd(title: string, ...extra: string[]): Dict {
    const [code, out, err] = this._cli("--json", "tasks", "add", "--title", title, "--project", PROJ, ...extra);
    assert.equal(code, 0, err);
    return JSON.parse(out) as Dict;
  }
}

describe("MigrationTests", () => {
  let c: _Case;
  beforeEach(() => { c = new _Case(); c.setUp(); });
  afterEach(() => c.tearDown());

  test("test_fresh_db_is_v14_with_depends_on_json", () => {
    assert.equal(SCHEMA_VERSION, 14);
    const cols = new Set(
      (c.conn.prepare("PRAGMA table_info(swarm_tasks)").all() as Row[]).map((r) => String(r["name"])),
    );
    assert.ok(cols.has("depends_on_json"));
    assert.equal(Number((c.conn.prepare("PRAGMA user_version").get() as Row)["user_version"]), 14);
  });

  test("test_v13_to_v14_preserves_rows_and_rerun_noop", () => {
    const task = c._add("keep me");
    c.conn.exec("ALTER TABLE swarm_tasks DROP COLUMN depends_on_json");
    c.conn.exec("PRAGMA user_version = 13");
    c.conn.close();

    c.conn = open_db(c.root);
    const row = c.conn.prepare(
      "SELECT title, depends_on_json FROM swarm_tasks WHERE id = ?",
    ).get(String(task["id"])) as Row;
    assert.ok(row !== undefined && row !== null);
    assert.equal(row["title"], "keep me");
    assert.equal(row["depends_on_json"], "[]");
    assert.equal(Number((c.conn.prepare("PRAGMA user_version").get() as Row)["user_version"]), 14);
    c.conn.close();

    c.conn = open_db(c.root);
    assert.equal(c._count(), 1);
    assert.equal(c._raw(String(task["id"])), "[]");
  });
});

describe("AddTaskDependsOnTests", () => {
  let c: _Case;
  beforeEach(() => { c = new _Case(); c.setUp(); });
  afterEach(() => c.tearDown());

  test("test_valid_dep_stored_and_returned_parsed", () => {
    const a = c._add("A");
    const b = c._add("B", { depends_on: [String(a["id"])] });
    assert.deepEqual(b["depends_on"], [a["id"]]);
    assert.deepEqual(JSON.parse(c._raw(String(b["id"]))), [a["id"]]);
    const listed = Object.fromEntries(
      list_tasks(c.conn, { project: PROJ }).map((t) => [String(t["id"]), t]),
    );
    assert.deepEqual(listed[String(b["id"])]!["depends_on"], [a["id"]]);
    assert.deepEqual(listed[String(a["id"])]!["depends_on"], []);
    const status = get_swarm_status(c.conn, { project: PROJ })!;
    const embedded = Object.fromEntries(
      (status["tasks"] as Dict[]).map((t) => [String(t["id"]), t]),
    );
    assert.deepEqual(embedded[String(b["id"])]!["depends_on"], [a["id"]]);
  });

  test("test_no_depends_on_defaults_to_empty", () => {
    const a = c._add("A");
    assert.deepEqual(a["depends_on"], []);
    assert.equal(c._raw(String(a["id"])), "[]");
  });

  test("test_duplicate_and_blank_deps_normalized", () => {
    const a = c._add("A");
    const b = c._add("B", { depends_on: [`  ${String(a["id"])}  `, String(a["id"]), "", "   "] });
    assert.deepEqual(b["depends_on"], [a["id"]]);
    assert.deepEqual(JSON.parse(c._raw(String(b["id"]))), [a["id"]]);
  });

  test("test_unknown_dep_rejected_no_row", () => {
    c._add("A");
    const before = c._count();
    assert.throws(
      () => c._add("B", { depends_on: ["tsk_missing"] }),
      (e: unknown) => e instanceof Error && e.message.includes("tsk_missing"),
    );
    assert.equal(c._count(), before);
  });

  test("test_cross_run_dep_rejected", () => {
    const a = c._add("old run A");
    close_swarm(c.conn, { project: PROJ, actor_session: ORCH, now: c.now + 1 });
    init_swarm(c.conn, {
      project: PROJ, title: "New Plan", created_by: ORCH, now: c.now + 2,
    });
    assert.throws(
      () => c._add("B", { depends_on: [String(a["id"])] }),
      (e: unknown) => e instanceof Error && e.message.includes(String(a["id"])),
    );
    assert.equal(c._count(), 1);
  });

  test("test_self_dep_rejected", () => {
    // Fake for Python's mock.patch.object(ledger, "gen_id", return_value="tsk_self01").
    const orig = ledger._genIdHook.fn;
    ledger._genIdHook.fn = () => "tsk_self01";
    try {
      assert.throws(() => c._add("B", { depends_on: ["tsk_self01"] }));
    } finally {
      ledger._genIdHook.fn = orig;
    }
    assert.equal(c._count(), 0);
  });

  test("test_sql_seeded_cycle_rejected", () => {
    const a = c._add("A");
    const b = c._add("B", { depends_on: [String(a["id"])] });
    // Corrupt A<->B cycle written directly in SQL, bypassing the ledger.
    c.conn.prepare("UPDATE swarm_tasks SET depends_on_json = ? WHERE id = ?")
      .run(JSON.stringify([b["id"]]), String(a["id"]));
    const before = c._count();
    assert.throws(
      () => c._add("C", { depends_on: [String(a["id"])] }),
      (e: unknown) => e instanceof Error && e.message.includes(String(a["id"])),
    );
    assert.equal(c._count(), before);
  });

  test("test_malformed_stored_json_reads_leniently", () => {
    const a = c._add("A");
    const b = c._add("B", { depends_on: [String(a["id"])] });
    c.conn.prepare("UPDATE swarm_tasks SET depends_on_json = 'not-json' WHERE id = ?")
      .run(String(b["id"]));
    const listed = Object.fromEntries(
      list_tasks(c.conn, { project: PROJ }).map((t) => [String(t["id"]), t]),
    );
    assert.deepEqual(listed[String(b["id"])]!["depends_on"], []);
    assert.equal(listed[String(b["id"])]!["depends_on_error"], b["id"]);
  });
});

describe("CliDependsOnTests", () => {
  let c: _Case;
  beforeEach(() => { c = new _Case(); c.setUp(); });
  afterEach(() => c.tearDown());

  test("test_cli_comma_and_repeated_depends_on", () => {
    const a = c._cliAdd("A");
    const cc = c._cliAdd("C");
    const b = c._cliAdd("B", "--depends-on", `${String(a["id"])},${String(cc["id"])}`);
    const d = c._cliAdd("D", "--depends-on", String(a["id"]), "--depends-on", String(cc["id"]));
    assert.deepEqual(b["depends_on"], [a["id"], cc["id"]]);
    assert.deepEqual(d["depends_on"], [a["id"], cc["id"]]);
  });

  test("test_cli_unknown_dep_exits_nonzero_and_writes_no_row", () => {
    const before = c._count();
    const [code, out, err] = c._cli(
      "tasks", "add", "--title", "B", "--project", PROJ, "--depends-on", "tsk_missing",
    );
    assert.notEqual(code, 0);
    assert.ok((out + err).includes("tsk_missing"), out + err);
    assert.equal(c._count(), before);
  });

  test("test_cli_list_text_and_json_show_deps", () => {
    const a = c._cliAdd("A");
    const cc = c._cliAdd("C");
    const b = c._cliAdd("B", "--depends-on", `${String(a["id"])},${String(cc["id"])}`);
    const [code, out, err] = c._cli("tasks", "list", "--project", PROJ);
    assert.equal(code, 0, err);
    assert.ok(out.includes(`depends=${String(a["id"])},${String(cc["id"])}`), out);
    assert.ok(out.includes("depends=-"), out);
    assert.ok(out.includes(String(b["id"])), out);
    const [code2, out2, err2] = c._cli("--json", "tasks", "list", "--project", PROJ);
    assert.equal(code2, 0, err2);
    const rows = Object.fromEntries(
      (JSON.parse(out2) as Dict[]).map((r) => [String(r["id"]), r]),
    );
    assert.deepEqual(rows[String(b["id"])]!["depends_on"], [a["id"], cc["id"]]);
    assert.deepEqual(rows[String(a["id"])]!["depends_on"], []);
  });
});
