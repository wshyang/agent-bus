/** Pi-only fleet model switch: pi-only rule, leader fencing, confirms, migration, CLI, adapter statics.
 * Mechanical 1:1 port of tests/test_model_switch.py to node:test. */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { DatabaseSync } from "node:sqlite";

import { SCHEMA_VERSION, open_db } from "../src/db.ts";
import * as filters from "../src/filters.ts";
import { FirewallError } from "../src/firewall.ts";
import { StaleEpochError, claim_leader } from "../src/leader.ts";
import {
  confirm_model_applied,
  confirm_model_cleared,
  confirm_model_failed,
  register_session,
  request_model_switch,
} from "../src/messaging.ts";
import { spool_path } from "../src/paths.ts";
import { HUMAN_ONLY_ENV_KEYS } from "../src/trust.ts";

const CLI_PATH = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const ADAPTER_TEXT = fs.readFileSync(new URL("../adapters/pi/index.ts", import.meta.url), "utf8");
const PROJ = "proj-ms";
const LEADER = "pi:leader1";
const WORKER = "pi:w1";
const AGY = "agy:r1";
const MODEL = "openai/gpt-5.4";

type Row = Record<string, unknown>;

class _Case {
  tmp = "";
  base = "";
  root = "";
  conn!: DatabaseSync;
  t0 = 0;

  setUp(): void {
    this.tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ab-ms-"));
    this.base = this.tmp;
    this.root = path.join(this.base, "bus");
    this.conn = open_db(this.root);
    this.t0 = Math.floor(Date.now() / 1000);
  }
  tearDown(): void {
    try { this.conn.close(); } catch { /* ok */ }
    fs.rmSync(this.tmp, { recursive: true, force: true });
  }

  _register(sid: string, opts: Record<string, unknown> = {}): void {
    const reg: Record<string, unknown> = {
      project: PROJ, cwd: this.root, pid: process.pid, now: this.t0, root: this.root, ...opts,
    };
    register_session(this.conn, { session_id: sid, ...reg } as Parameters<typeof register_session>[1]);
  }

  _seed(): void {
    this._register(LEADER, { alias: "orch", mode: "orchestrator" });
    this._register(WORKER, { alias: "worker" });
    this._register(AGY, { alias: "rev" });
    this._register("opencode:o1");
    this._register("claude:c1");
    this._register("claude-headless:ch1");
    this._register("pi:sub1", { role: "subagent" });
  }

  _row(sid: string): Row {
    return this.conn.prepare("SELECT * FROM sessions WHERE session_id = ?").get(sid) as Row;
  }

  _spool_records(sid: string): Array<Record<string, unknown>> {
    const p = spool_path(sid, this.root);
    if (!fs.existsSync(p)) return [];
    return fs.readFileSync(p, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as Record<string, unknown>);
  }

  _withHumanEnv<T>(fn: () => T): T {
    const saved = new Map<string, string | undefined>();
    for (const k of HUMAN_ONLY_ENV_KEYS) { saved.set(k, process.env[k]); process.env[k] = ""; }
    try { return fn(); } finally {
      for (const k of HUMAN_ONLY_ENV_KEYS) {
        const v = saved.get(k);
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
    }
  }

  _human(opts: Record<string, unknown>): Record<string, unknown> {
    const o: Record<string, unknown> = {
      from_session: "human:tester", project: PROJ, now: this.t0 + 10, root: this.root, ...opts,
    };
    return this._withHumanEnv(() =>
      request_model_switch(this.conn, o as Parameters<typeof request_model_switch>[1]),
    ) as Record<string, unknown>;
  }

  _audit(eventType: string, actor?: string): Row[] {
    const rows = this.conn.prepare("SELECT * FROM audit_events WHERE event_type = ?").all(eventType) as Row[];
    return actor ? rows.filter((r) => r["actor_session"] === actor) : rows;
  }

  _desired(sid: string, model: string = MODEL): Row {
    this._human({ model, to: sid });
    return this._row(sid);
  }

  _agent(opts: Record<string, unknown>): Record<string, unknown> {
    const o: Record<string, unknown> = { now: this.t0 + 10, root: this.root, ...opts };
    return request_model_switch(this.conn, o as Parameters<typeof request_model_switch>[1]) as Record<string, unknown>;
  }

  _cliRun(argv: string[], env?: Record<string, string>): [number, string, string] {
    const fullEnv: NodeJS.ProcessEnv = { ...process.env };
    for (const k of HUMAN_ONLY_ENV_KEYS) delete fullEnv[k];
    if (env) Object.assign(fullEnv, env);
    try {
      const out = execFileSync(process.execPath, [CLI_PATH, "--bus-dir", this.root, ...argv], { env: fullEnv, encoding: "utf8", timeout: 30000 });
      return [0, String(out), ""];
    } catch (e: unknown) {
      const err = e as { status?: number; stdout?: string | Buffer; stderr?: string | Buffer };
      return [typeof err.status === "number" ? err.status : 1, String(err.stdout ?? ""), String(err.stderr ?? "")];
    }
  }

  static _human_env(): Record<string, string> {
    return Object.fromEntries(HUMAN_ONLY_ENV_KEYS.map((k) => [k, ""]));
  }
  _human_env(): Record<string, string> { return _Case._human_env(); }

  _throwsFirewall(fn: () => unknown, code: string): void {
    assert.throws(fn, (e: unknown) => {
      assert.ok(e instanceof FirewallError, String(e));
      assert.equal((e as FirewallError).code, code);
      return true;
    });
  }
  _throwsStale(fn: () => unknown): void {
    assert.throws(fn, (e: unknown) => e instanceof StaleEpochError);
  }
  _claimLeader(): Record<string, unknown> {
    return claim_leader(this.conn, { session_id: LEADER, project: PROJ, ttl: 3600, now: this.t0, root: this.root }) as Record<string, unknown>;
  }
}

// ---------------------------------------------------------------------------
describe("ExplicitRejectionTests", () => {
  let c: _Case;
  beforeEach(() => { c = new _Case(); c.setUp(); c._seed(); });
  afterEach(() => c.tearDown());

  test("test_non_pi_harnesses_rejected_store_nothing", () => {
    for (const sid of [AGY, "opencode:o1", "claude:c1", "claude-headless:ch1"]) {
      c._throwsFirewall(() => c._human({ model: MODEL, to: sid }), "MODEL_SWITCH_UNSUPPORTED");
      const row = c._row(sid);
      assert.equal(row["desired_model"], null, sid);
      assert.equal(Number(row["desired_model_gen"]), 0, sid);
      assert.deepEqual(c._spool_records(sid).filter((r) => r["post_action"] === "set_model"), [], sid);
    }
  });

  test("test_pi_subagent_rejected", () => {
    c._throwsFirewall(() => c._human({ model: MODEL, to: "pi:sub1" }), "MODEL_SWITCH_UNSUPPORTED");
    assert.equal(c._row("pi:sub1")["desired_model"], null);
  });

  test("test_alias_to_non_pi_rejected", () => {
    c._throwsFirewall(() => c._human({ model: MODEL, to: "@rev" }), "MODEL_SWITCH_UNSUPPORTED");
    assert.equal(c._row(AGY)["desired_model"], null);
  });

  test("test_bare_model_invalid_before_any_write", () => {
    c._throwsFirewall(() => c._human({ model: "gpt-5.4", to: WORKER }), "INVALID_MODEL");
    const row = c._row(WORKER);
    assert.equal(row["desired_model"], null);
    assert.equal(Number(row["desired_model_gen"]), 0);
    assert.deepEqual(c._spool_records(WORKER), []);
  });

  test("test_unknown_target_unreachable", () => {
    c._throwsFirewall(() => c._human({ model: MODEL, to: "pi:nope" }), "MODEL_SWITCH_UNREACHABLE");
  });

  test("test_explicit_pi_records_desired_spool_audit_model_unchanged", () => {
    const res = c._human({ model: "openai/gpt-5.4:high", to: WORKER });
    const entry = (res["targets"] as Row[])[0]!;
    assert.deepEqual([entry["session"], entry["status"], entry["generation"]], [WORKER, "queued", 1]);
    const row = c._row(WORKER);
    assert.equal(row["desired_model"], "openai/gpt-5.4:high");
    assert.equal(row["model"], null);
    const recs = c._spool_records(WORKER).filter((r) => r["post_action"] === "set_model");
    assert.equal(recs.length, 1);
    assert.equal(recs[0]!["id"], `${WORKER}:modelset:1`);
    assert.equal(recs[0]!["model"], "openai/gpt-5.4:high");
    assert.ok(c._audit("model.set_requested", "human:tester").length > 0);
  });

  test("test_second_request_supersedes_by_generation", () => {
    c._human({ model: MODEL, to: WORKER });
    c._human({ model: "openai/gpt-5.5", to: WORKER });
    const row = c._row(WORKER);
    assert.equal(row["desired_model"], "openai/gpt-5.5");
    assert.equal(Number(row["desired_model_gen"]), 2);
  });
});

describe("FleetTests", () => {
  let c: _Case;
  beforeEach(() => { c = new _Case(); c.setUp(); c._seed(); });
  afterEach(() => c.tearDown());

  test("test_human_fleet_mixed_project", () => {
    const res = c._human({ model: MODEL });
    const bySid = Object.fromEntries((res["targets"] as Row[]).map((t) => [t["session"], t]));
    assert.equal(bySid[WORKER]!["status"], "queued");
    assert.equal(bySid[LEADER]!["status"], "queued");
    for (const sid of [AGY, "opencode:o1", "claude:c1", "claude-headless:ch1", "pi:sub1"]) {
      assert.equal(bySid[sid]!["status"], "rejected", sid);
      assert.equal(bySid[sid]!["code"], "MODEL_SWITCH_UNSUPPORTED", sid);
      assert.equal(c._row(sid)["desired_model"], null);
    }
  });

  test("test_pending_resume_stopped_and_listen_off", () => {
    c._register("pi:stopped1", { alias: "stop1" });
    c.conn.prepare("UPDATE sessions SET status = 'stopped' WHERE session_id = 'pi:stopped1'").run();
    c._register("pi:quiet1");
    c.conn.prepare("UPDATE sessions SET listen_mode = 'off' WHERE session_id = 'pi:quiet1'").run();
    const res = c._human({ model: MODEL });
    const bySid = Object.fromEntries((res["targets"] as Row[]).map((t) => [t["session"], t]));
    assert.equal(bySid["pi:stopped1"]!["status"], "pending_resume");
    assert.equal(bySid["pi:quiet1"]!["status"], "pending_resume");
    assert.equal(c._row("pi:stopped1")["desired_model"], MODEL);
  });

  test("test_offline_pi_rejected", () => {
    c._register("pi:off1");
    c.conn.prepare("UPDATE sessions SET status = 'offline' WHERE session_id = 'pi:off1'").run();
    const res = c._human({ model: MODEL });
    const bySid = Object.fromEntries((res["targets"] as Row[]).map((t) => [t["session"], t]));
    assert.equal(bySid["pi:off1"]!["status"], "rejected");
    assert.equal(bySid["pi:off1"]!["code"], "MODEL_SWITCH_UNREACHABLE");
    c._throwsFirewall(() => c._human({ model: MODEL, to: "pi:off1" }), "MODEL_SWITCH_UNREACHABLE");
  });

  test("test_zero_pi_fleet_all_rejected", () => {
    const res = c._human({ model: MODEL, project: "proj-empty" });
    assert.deepEqual(res["targets"], []);
  });
});

describe("AuthTests", () => {
  let c: _Case;
  beforeEach(() => { c = new _Case(); c.setUp(); c._seed(); });
  afterEach(() => c.tearDown());

  test("test_unattested_caller_refused", () => {
    c._throwsFirewall(() => c._agent({ from_session: WORKER, model: MODEL, to: WORKER, caller_verified: false }), "MODEL_SWITCH_FORBIDDEN");
    assert.equal(c._row(WORKER)["desired_model"], null);
  });

  test("test_attested_self_switch_without_leader", () => {
    const res = c._agent({ from_session: WORKER, model: MODEL, to: WORKER, caller_verified: true });
    assert.equal((res["targets"] as Row[])[0]!["status"], "queued");
    assert.equal(c._row(WORKER)["desired_model"], MODEL);
  });

  test("test_orchestrator_mode_without_lease_refused_for_others", () => {
    c._throwsFirewall(() => c._agent({ from_session: LEADER, model: MODEL, caller_verified: true }), "MODEL_SWITCH_FORBIDDEN");
    c._throwsFirewall(() => c._agent({ from_session: LEADER, model: MODEL, to: WORKER, caller_verified: true }), "MODEL_SWITCH_FORBIDDEN");
    assert.equal(c._row(WORKER)["desired_model"], null);
  });

  test("test_stale_and_missing_epoch_under_leader", () => {
    const claim = c._claimLeader();
    const epoch = Number(claim["epoch"]);
    c._throwsStale(() => c._agent({ from_session: LEADER, model: MODEL, epoch: epoch + 9, caller_verified: true }));
    c._throwsStale(() => c._agent({ from_session: LEADER, model: MODEL, caller_verified: true }));
    assert.equal(c._row(WORKER)["desired_model"], null);
  });

  test("test_leader_with_correct_epoch_fleet_ok", () => {
    const claim = c._claimLeader();
    const res = c._agent({ from_session: LEADER, model: MODEL, epoch: Number(claim["epoch"]), caller_verified: true });
    const bySid = Object.fromEntries((res["targets"] as Row[]).map((t) => [t["session"], t]));
    assert.equal(bySid[WORKER]!["status"], "queued");
    assert.equal(bySid[AGY]!["status"], "rejected");
  });

  test("test_non_leader_with_live_leader_elsewhere_stale_epoch", () => {
    const claim = c._claimLeader();
    c._throwsStale(() => c._agent({ from_session: WORKER, model: MODEL, epoch: Number(claim["epoch"]), caller_verified: true }));
  });

  test("test_human_bypasses_leader_gate", () => {
    c._claimLeader();
    const res = c._human({ model: MODEL });
    const bySid = Object.fromEntries((res["targets"] as Row[]).map((t) => [t["session"], t]));
    assert.equal(bySid[WORKER]!["status"], "queued");
  });

  test("test_cross_project_agent_refused", () => {
    c._register("pi:other1", { project: "proj-other" });
    c._throwsFirewall(() => c._agent({ from_session: WORKER, model: MODEL, project: "proj-other", caller_verified: true }), "CROSS_PROJECT");
  });

  test("test_blocked_sender_target_untouched_in_fleet", () => {
    filters.block_add(c.conn, { actor_session: WORKER, recipient_session: WORKER, pattern: LEADER });
    const claim = c._claimLeader();
    const res = c._agent({ from_session: LEADER, model: MODEL, epoch: Number(claim["epoch"]), caller_verified: true });
    const bySid = Object.fromEntries((res["targets"] as Row[]).map((t) => [t["session"], t]));
    assert.equal(bySid[WORKER]!["status"], "rejected");
    assert.equal(bySid[WORKER]!["code"], "FILTERED");
    assert.equal(c._row(WORKER)["desired_model"], null);
    assert.equal(bySid[LEADER]!["status"], "queued");
  });
});

describe("ConfirmTests", () => {
  let c: _Case;
  beforeEach(() => { c = new _Case(); c.setUp(); c._seed(); c._desired(WORKER); });
  afterEach(() => c.tearDown());

  test("test_apply_sets_model_clears_desired_audits", () => {
    const out = confirm_model_applied(c.conn, { session_id: WORKER, generation: 1, model: "openai/gpt-5.4", caller_verified: true, now: c.t0 + 20 }) as Row;
    assert.equal(out["status"], "applied");
    const row = c._row(WORKER);
    assert.equal(row["model"], "openai/gpt-5.4");
    assert.equal(row["desired_model"], null);
    assert.ok(c._audit("model.applied", WORKER).length > 0);
  });

  test("test_apply_without_model_uses_desired_base", () => {
    c._desired(WORKER, "openai/gpt-5.4:high");
    confirm_model_applied(c.conn, { session_id: WORKER, generation: 2, caller_verified: true, now: c.t0 + 20 });
    assert.equal(c._row(WORKER)["model"], "openai/gpt-5.4");
  });

  test("test_stale_generation_noop", () => {
    c._human({ model: "openai/gpt-5.5", to: WORKER });
    const out = confirm_model_applied(c.conn, { session_id: WORKER, generation: 1, caller_verified: true, now: c.t0 + 20 }) as Row;
    assert.equal(out["status"], "stale");
    assert.equal(c._row(WORKER)["desired_model"], "openai/gpt-5.5");
  });

  test("test_future_generation_errors", () => {
    c._throwsFirewall(() => confirm_model_applied(c.conn, { session_id: WORKER, generation: 9, caller_verified: true, now: c.t0 + 20 }), "MODEL_SWITCH_STALE");
    assert.equal(c._row(WORKER)["desired_model"], MODEL);
  });

  test("test_failed_retains_desired_records_failed_gen", () => {
    const out = confirm_model_failed(c.conn, { session_id: WORKER, generation: 1, reason: "MODEL_NOT_FOUND", caller_verified: true, now: c.t0 + 20 }) as Row;
    assert.equal(out["status"], "failed");
    const row = c._row(WORKER);
    assert.equal(row["desired_model"], MODEL);
    assert.equal(Number(row["desired_model_failed_gen"]), 1);
    const audits = c._audit("model.failed", WORKER);
    assert.ok(audits.length > 0);
    assert.ok(JSON.stringify(audits).includes("MODEL_NOT_FOUND"));
  });

  test("test_cleared_clears_desired_audits_manual_override", () => {
    const out = confirm_model_cleared(c.conn, { session_id: WORKER, generation: 1, caller_verified: true, now: c.t0 + 20 }) as Row;
    assert.equal(out["status"], "cleared");
    const row = c._row(WORKER);
    assert.equal(row["desired_model"], null);
    assert.equal(Number(row["desired_model_gen"]), 1);
    assert.ok(c._audit("model.manual_override", WORKER).length > 0);
  });

  test("test_unattested_confirm_refused", () => {
    const cases: Array<[typeof confirm_model_applied, Record<string, unknown>]> = [
      [confirm_model_applied, {}],
      [confirm_model_failed, { reason: "MODEL_NOT_FOUND" }],
      [confirm_model_cleared, {}],
    ];
    for (const [fn, extra] of cases) {
      c._throwsFirewall(() => (fn as (conn: DatabaseSync, o: Record<string, unknown>) => unknown)(c.conn, { session_id: WORKER, generation: 1, caller_verified: false, now: c.t0 + 20, ...extra }), "CALLER_UNVERIFIED");
    }
    assert.equal(c._row(WORKER)["desired_model"], MODEL);
  });
});

describe("MigrationPreserveTests", () => {
  let c: _Case;
  beforeEach(() => { c = new _Case(); c.setUp(); });
  afterEach(() => c.tearDown());

  test("test_fresh_db_columns", () => {
    const cols = new Set((c.conn.prepare("PRAGMA table_info(sessions)").all() as Row[]).map((r) => String(r["name"])));
    assert.ok(["desired_model", "desired_model_gen", "desired_model_failed_gen"].every((x) => cols.has(x)));
    assert.equal(SCHEMA_VERSION, 14);
  });

  test("test_pre_change_db_migrates_rows_intact", () => {
    c._register(WORKER, { alias: "worker" });
    c.conn.exec("ALTER TABLE sessions DROP COLUMN desired_model");
    c.conn.exec("ALTER TABLE sessions DROP COLUMN desired_model_gen");
    c.conn.exec("ALTER TABLE sessions DROP COLUMN desired_model_failed_gen");
    c.conn.exec("PRAGMA user_version = 9");
    c.conn.close();
    c.conn = open_db(c.root);
    const cols = new Set((c.conn.prepare("PRAGMA table_info(sessions)").all() as Row[]).map((r) => String(r["name"])));
    assert.ok(["desired_model", "desired_model_gen", "desired_model_failed_gen"].every((x) => cols.has(x)));
    const row = c._row(WORKER);
    assert.equal(row["desired_model"], null);
    assert.equal(Number(row["desired_model_gen"]), 0);
    assert.equal(Number((c.conn.prepare("PRAGMA user_version").get() as Row)["user_version"]), SCHEMA_VERSION);
  });

  test("test_reregister_preserves_desired_state", () => {
    c._seed();
    c._desired(WORKER);
    confirm_model_failed(c.conn, { session_id: WORKER, generation: 1, reason: "NO_AUTH", caller_verified: true, now: c.t0 + 20 });
    c._register(WORKER, { alias: "worker" });
    const row = c._row(WORKER);
    assert.equal(row["desired_model"], MODEL);
    assert.equal(Number(row["desired_model_gen"]), 1);
    assert.equal(Number(row["desired_model_failed_gen"]), 1);
  });

  test("test_alias_reclaim_carries_desired_state", () => {
    c._register("pi:old1", { alias: "slot1" });
    c._desired("pi:old1");
    c.conn.prepare("UPDATE sessions SET status = 'stopped' WHERE session_id = 'pi:old1'").run();
    c._register("pi:new1", { alias: "slot1" });
    const row = c._row("pi:new1");
    assert.equal(row["desired_model"], MODEL);
    assert.equal(Number(row["desired_model_gen"]), 1);
  });
});

describe("CliTests", () => {
  let c: _Case;
  beforeEach(() => { c = new _Case(); c.setUp(); c._seed(); });
  afterEach(() => c.tearDown());

  test("test_cli_explicit_agy_exit2_unsupported", () => {
    const [code, , err] = c._cliRun(["--session", "human:tester", "model", "set", MODEL, "--to", AGY, "--project", PROJ], c._human_env());
    assert.equal(code, 2);
    assert.ok(err.includes("MODEL_SWITCH_UNSUPPORTED"), err);
    assert.equal(c._row(AGY)["desired_model"], null);
  });

  test("test_cli_pi_target_exit0_report", () => {
    const [code, out, err] = c._cliRun(["--session", "human:tester", "model", "set", MODEL, "--to", WORKER, "--project", PROJ], c._human_env());
    assert.equal(code, 0, err);
    assert.ok(out.includes(WORKER), out);
    assert.ok(out.includes("queued"), out);
  });

  test("test_cli_fleet_exit0_with_rejected_entries", () => {
    const [code, out, err] = c._cliRun(["--session", "human:tester", "--json", "model", "set", MODEL, "--project", PROJ], c._human_env());
    assert.equal(code, 0, err);
    const payload = JSON.parse(out) as Row;
    const bySid = Object.fromEntries((payload["targets"] as Row[]).map((t) => [t["session"], t]));
    assert.equal(bySid[WORKER]!["status"], "queued");
    assert.equal(bySid[AGY]!["code"], "MODEL_SWITCH_UNSUPPORTED");
  });

  test("test_cli_zero_pi_fleet_exit2", () => {
    const [code, out, err] = c._cliRun(["--session", "human:tester", "model", "set", MODEL, "--project", "proj-empty"], c._human_env());
    assert.equal(code, 2, err);
    assert.ok(out.includes("model="), out);
  });

  test("test_cli_stale_epoch_exit6", () => {
    const claim = c._claimLeader();
    const [code, , err] = c._cliRun(["--session", LEADER, "model", "set", MODEL, "--epoch", String(Number(claim["epoch"]) + 5)]);
    assert.equal(code, 6);
    assert.ok(err.includes("STALE_EPOCH"), err);
  });

  test("test_cli_confirm_by_other_session_refused", () => {
    c._desired(WORKER);
    const [code, , err] = c._cliRun(["--session", LEADER, "model", "applied", "--generation", "1"]);
    assert.equal(code, 2);
    assert.ok(err.includes("MODEL_SWITCH_STALE"), err);
    assert.equal(c._row(WORKER)["desired_model"], MODEL);
  });

  test("test_cli_human_confirm_refused", () => {
    c._desired(WORKER);
    const [code, , err] = c._cliRun(["--session", "human:tester", "model", "applied", "--generation", "1"], c._human_env());
    assert.equal(code, 2);
    assert.ok(err.includes("MODEL_SWITCH_FORBIDDEN"), err);
  });

  test("test_cli_self_apply_exit0", () => {
    c._desired(WORKER);
    const [code, , err] = c._cliRun(["--session", WORKER, "model", "applied", "--generation", "1", "--model", "openai/gpt-5.4"]);
    assert.equal(code, 0, err);
    assert.equal(c._row(WORKER)["model"], "openai/gpt-5.4");
    assert.equal(c._row(WORKER)["desired_model"], null);
  });
});

describe("AdapterStaticTests", () => {
  const text = ADAPTER_TEXT;
  test("test_handles_set_model_and_setmodel", () => {
    assert.ok(text.includes('"set_model"'));
    assert.ok(text.includes("setModel("));
    assert.ok(text.includes("modelRegistry.find"));
    assert.ok(text.includes("setThinkingLevel"));
  });
  test("test_latest_generation_guard_and_failed_attempt", () => {
    assert.ok(text.includes("pendingModel.generation"));
    assert.ok(text.includes("failedModelGen"));
    assert.ok(text.includes("MODEL_NOT_FOUND"));
    assert.ok(text.includes("NO_AUTH"));
  });
  test("test_reconcile_on_session_start_and_bus_listen", () => {
    assert.ok(text.includes("reconcileDesiredModel"));
    const start = text.indexOf('pi.on("session_start"');
    assert.ok(start >= 0);
    assert.ok(text.indexOf("reconcileDesiredModel(ctx)", start) > start);
    const listen = text.indexOf('"bus-listen"');
    assert.ok(listen >= 0);
    assert.ok(text.indexOf("reconcileDesiredModel(ctx)", listen) > listen);
  });
  test("test_manual_override_sends_cleared", () => {
    assert.ok(text.includes('pi.on("model_select"'));
    assert.ok(text.includes('"model", "cleared"'));
    assert.ok(text.includes("modelSwitchInFlight"));
  });
  test("test_register_prefers_live_ctx_model", () => {
    assert.ok(text.includes("ctx.model.provider"));
  });
});
