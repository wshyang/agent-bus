/** CLI ergonomics: global-flag hoisting, stage-artifact default name, SKILL_DRIFT, auto-ack-info.
 * Mechanical 1:1 port of tests/test_cli_ergonomics.py to node:test.
 * Adaptations: in-process cli.main() + stdout capture -> execFileSync/spawnSync of
 * port/src/cli.ts with AGENT_BUS_DIR env (per port brief); SystemExit(2) -> exit code 2;
 * mock.patch("watch.find_skill_drift") -> real stale SKILL.md planted under a fake HOME
 * (node os.homedir() follows $HOME); mock.patch.dict env -> save/restore process.env. */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { DatabaseSync } from "node:sqlite";

import { hoistGlobalFlags } from "../src/cli.ts";
import { open_db } from "../src/db.ts";
import { fetch_inbox, register_session, reply_message, send_message } from "../src/messaging.ts";
import { build_status, find_skill_drift, format_status_text } from "../src/watch.ts";

const CLI_PATH = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const PROJ = "p1";
const SENDER = "pi:sender";
const DEP = "pi:dep1";
const DRIFT_PATH = "/fake/.gemini/config/plugins/agent-bus/skills/agent-bus/SKILL.md";

type Row = Record<string, unknown>;

interface _savedHome { value: string | undefined; }

class _Case {
  tmp = "";
  root = "";
  conn!: DatabaseSync;
  homeSave: _savedHome = { value: undefined };

  setUp(): void {
    this.tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ab-cli-erg-"));
    this.root = path.join(this.tmp, "bus");
    this.conn = open_db(this.root);
    for (const sid of [SENDER, DEP]) {
      register_session(this.conn, {
        session_id: sid, project: PROJ, cwd: this.root, pid: process.pid, root: this.root,
      });
    }
  }

  tearDown(): void {
    try { this.conn.close(); } catch { /* already closed */ }
    fs.rmSync(this.tmp, { recursive: true, force: true });
  }

  setHome(h: string): void {
    this.homeSave = { value: process.env["HOME"] };
    process.env["HOME"] = h;
  }

  restoreHome(): void {
    if (this.homeSave.value === undefined) delete process.env["HOME"];
    else process.env["HOME"] = this.homeSave.value;
  }

  _cli(argv: string[], extraEnv: Record<string, string> = {}, input?: string | Buffer): [number, string, string] {
    const proc = spawnSync(process.execPath, [CLI_PATH, "--bus-dir", this.root, ...argv], {
      env: { ...process.env, AGENT_BUS_DIR: this.root, ...extraEnv },
      encoding: "utf8",
      input,
    });
    return [proc.status ?? -1, proc.stdout ?? "", proc.stderr ?? ""];
  }

  _send(kw: Record<string, unknown>): Row {
    return send_message(this.conn, {
      from_session: SENDER, to_target: DEP, project: PROJ, root: this.root,
      ...(kw as object),
    } as Parameters<typeof send_message>[1]);
  }

  _row(msgId: string): Row {
    return this.conn.prepare("SELECT * FROM messages WHERE id = ?").get(msgId) as Row;
  }

  _seedDep(): [Row, Row] {
    const task = this._send({ kind: "task.assign", subject: "T1", body: "do it" });
    const notice = this._send({ kind: "notice", subject: "FYI", body: "note", priority: "normal" });
    return [task, notice];
  }

  _seedReply(): Row {
    const task = this._send({ kind: "task.assign", subject: "T2", body: "do it too" });
    return reply_message(this.conn, {
      from_session: DEP, parent_msg_id: task["id"] as string, body: "done", root: this.root,
    });
  }
}

function cases(name: string, define: (c: () => _Case) => void): void {
  describe(name, () => {
    const box: { c: _Case } = { c: new _Case() };
    beforeEach(() => { box.c = new _Case(); box.c.setUp(); });
    afterEach(() => { box.c.restoreHome(); box.c.tearDown(); });
    define(() => box.c);
  });
}

cases("HoistTests", (get) => {
  test("test_trailing_json_and_session_match_leading", () => {
    const c = get();
    let [code, out, err] = c._cli(["--session", DEP, "--json", "whoami"]);
    assert.equal(code, 0, err);
    const leading = JSON.parse(out) as unknown;
    [code, out, err] = c._cli("whoami --session DEP --json".split(" ").map((s) => s === "DEP" ? DEP : s));
    assert.equal(code, 0, err);
    assert.deepEqual(JSON.parse(out) as unknown, leading);
  });

  test("test_trailing_equals_form_and_bus_dir", () => {
    const c = get();
    const [code, out, err] = c._cli(["whoami", `--session=${DEP}`, "--json"]);
    assert.equal(code, 0, err);
    assert.equal((JSON.parse(out) as Row)["session_id"], DEP);
    const proc = spawnSync(process.execPath, [CLI_PATH, "peers", "--json", "--bus-dir", c.root], {
      env: { ...process.env, AGENT_BUS_DIR: c.root }, encoding: "utf8",
    });
    assert.equal(proc.status, 0, proc.stderr);
    assert.ok(Array.isArray(JSON.parse(proc.stdout) as unknown));
  });

  test("test_hoist_helper_stops_at_double_dash", () => {
    const h = hoistGlobalFlags;
    assert.deepEqual(h(["peers", "--project", "AAI3", "--json"]),
      ["--json", "peers", "--project", "AAI3"]);
    assert.deepEqual(h(["inbox", "--session", "pi:x", "--unread-only"]),
      ["--session", "pi:x", "inbox", "--unread-only"]);
    const tail = ["headless", "claude", "--", "--json", "--session", "pi:x"];
    assert.deepEqual(h(tail), tail);
    assert.deepEqual(h(["--json", "headless", "claude", "--", "--json"]),
      ["--json", "headless", "claude", "--", "--json"]);
    const untouched = ["headless", "claude", "--session-uuid", "abc"];
    assert.deepEqual(h(untouched), untouched);
  });
});

cases("StageArtifactTests", (get) => {
  test("test_from_file_defaults_name_to_basename", () => {
    const c = get();
    const src = path.join(c.tmp, "review-report.md");
    fs.writeFileSync(src, "# report\n", "utf8");
    const [code, out, err] = c._cli(["stage-artifact", "--from-file", src]);
    assert.equal(code, 0, err);
    const dest = out.trim();
    assert.ok(fs.existsSync(dest), out);
    assert.ok(path.basename(dest).endsWith("_review-report.md"), dest);
    assert.equal(fs.readFileSync(dest, "utf8"), "# report\n");
  });

  test("test_stdin_without_name_is_usage_error", () => {
    const c = get();
    // Python: in-process cli.main raises SystemExit(2). TS main() catches UsageError
    // and returns 2, so the subprocess exit code is the faithful equivalent.
    const [code] = c._cli(["stage-artifact"], {}, "payload");
    assert.equal(code, 2);
  });

  test("test_stdin_with_name_still_works", () => {
    const c = get();
    const [code, out, err] = c._cli(["stage-artifact", "--name", "note.txt"], {}, Buffer.from("payload"));
    assert.equal(code, 0, err);
    assert.deepEqual(fs.readFileSync(out.trim()), Buffer.from("payload"));
  });
});

cases("SkillDriftTests", (get) => {
  function runtime(c: _Case, home: string): string {
    const rt = path.join(home, "runtime", "SKILL.md");
    fs.mkdirSync(path.dirname(rt), { recursive: true });
    fs.writeFileSync(rt, "v2\n", "utf8");
    return rt;
  }

  test("test_missing_fresh_and_stale", () => {
    const c = get();
    const home = path.join(c.tmp, "home");
    fs.mkdirSync(home, { recursive: true });
    const rt = runtime(c, home);
    assert.deepEqual(find_skill_drift({ runtime_skill: rt, home }), []);
    const installed = path.join(home, ".gemini/config/plugins/agent-bus/skills/agent-bus/SKILL.md");
    fs.mkdirSync(path.dirname(installed), { recursive: true });
    fs.writeFileSync(installed, "v2\n", "utf8");
    assert.deepEqual(find_skill_drift({ runtime_skill: rt, home }), []);
    fs.writeFileSync(installed, "v1-stale\n", "utf8");
    assert.deepEqual(find_skill_drift({ runtime_skill: rt, home }), [installed]);
  });

  test("test_all_known_locations_and_env_override", () => {
    const c = get();
    const home = path.join(c.tmp, "home2");
    fs.mkdirSync(home, { recursive: true });
    const rt = runtime(c, home);
    const spots = [
      path.join(home, ".pi/agent/skills/agent-bus/SKILL.md"),
      path.join(home, ".claude/plugins/market-x/skills/agent-bus/SKILL.md"),
      path.join(home, ".local/lib/agent-bus/adapters/claude/skills/agent-bus/SKILL.md"),
    ];
    for (const spot of spots) {
      fs.mkdirSync(path.dirname(spot), { recursive: true });
      fs.writeFileSync(spot, "stale\n", "utf8");
    }
    assert.deepEqual(
      [...find_skill_drift({ runtime_skill: rt, home })].sort(),
      [...spots].sort(),
    );
    const custom = path.join(c.tmp, "agy-custom");
    fs.mkdirSync(path.join(custom, "skills/agent-bus"), { recursive: true });
    fs.writeFileSync(path.join(custom, "skills/agent-bus/SKILL.md"), "stale\n", "utf8");
    const prev = process.env["AGY_PLUGIN_DIR"];
    process.env["AGY_PLUGIN_DIR"] = custom;
    let drift: string[];
    try {
      drift = find_skill_drift({ runtime_skill: rt, home });
    } finally {
      if (prev === undefined) delete process.env["AGY_PLUGIN_DIR"];
      else process.env["AGY_PLUGIN_DIR"] = prev;
    }
    assert.ok(drift.includes(path.join(custom, "skills/agent-bus/SKILL.md")));
  });

  test("test_status_surfaces_drift_text_and_json", () => {
    const c = get();
    // Adaptation: plant a real stale installed copy so build_status's internal
    // find_skill_drift() reports a drift path, instead of mocking the function.
    const home = path.join(c.tmp, "home3");
    const installed = path.join(home, ".gemini/config/plugins/agent-bus/skills/agent-bus/SKILL.md");
    fs.mkdirSync(path.dirname(installed), { recursive: true });
    fs.writeFileSync(installed, "v1-stale\n", "utf8");
    c.setHome(home);
    const st = build_status(c.conn, { project: PROJ });
    c.restoreHome();
    assert.deepEqual(st["skill_drift"], [installed]);
    const text = format_status_text(st);
    assert.ok(text.includes("SKILL_DRIFT"));
    assert.ok(text.includes(installed));
    assert.ok(text.includes("./install.sh"));
    let [code, out, err] = c._cli(["--json", "status", "--project", PROJ], { HOME: home });
    assert.equal(code, 0, err);
    assert.deepEqual((JSON.parse(out) as Row)["skill_drift"], [installed]);
    [code, out, err] = c._cli(["status", "--project", PROJ], { HOME: home });
    assert.equal(code, 0, err);
    assert.ok(out.includes("SKILL_DRIFT"));
    void DRIFT_PATH;
  });
});

cases("AutoAckInfoTests", (get) => {
  test("test_fetch_auto_ack_info_acks_reply_and_notice_only", () => {
    const c = get();
    const [task, notice] = c._seedDep();
    const [msgs] = fetch_inbox(c.conn, { session_id: DEP, project: PROJ, auto_ack_info: true });
    const byId = Object.fromEntries(msgs.map((m) => [m["id"] as string, m]));
    assert.equal(byId[task["id"] as string]?.["state"], "delivered");
    assert.equal(byId[notice["id"] as string]?.["state"], "acked");
    assert.equal(c._row(notice["id"] as string)["state"], "acked");
    assert.notEqual(c._row(notice["id"] as string)["acked_at"], null);
    assert.notEqual(c._row(notice["id"] as string)["acked_at"], undefined);
    assert.equal(c._row(task["id"] as string)["state"], "delivered");

    const reply = c._seedReply();
    const [msgs2] = fetch_inbox(c.conn, { session_id: SENDER, project: PROJ, auto_ack_info: true });
    assert.equal(msgs2[0]?.["id"], reply["id"]);
    assert.equal(msgs2[0]?.["state"], "acked");
    assert.equal(c._row(reply["id"] as string)["state"], "acked");
  });

  test("test_fetch_without_flag_leaves_reply_delivered", () => {
    const c = get();
    const [, notice] = c._seedDep();
    fetch_inbox(c.conn, { session_id: DEP, project: PROJ });
    assert.equal(c._row(notice["id"] as string)["state"], "delivered");
    const reply = c._seedReply();
    fetch_inbox(c.conn, { session_id: SENDER, project: PROJ });
    assert.equal(c._row(reply["id"] as string)["state"], "delivered");
    assert.equal(c._row(reply["id"] as string)["acked_at"] ?? null, null);
  });

  test("test_cli_inbox_auto_ack_info_drain", () => {
    const c = get();
    const [task, notice] = c._seedDep();
    const [code, out, err] = c._cli(["--session", DEP, "--json", "inbox", "--unread-only", "--auto-ack-info", "--project", PROJ]);
    assert.equal(code, 0, err);
    const byId = Object.fromEntries(((JSON.parse(out) as Row)["messages"] as Row[]).map((m) => [m["id"] as string, m]));
    assert.equal(byId[notice["id"] as string]?.["state"], "acked");
    assert.equal(byId[task["id"] as string]?.["state"], "delivered");
  });
});
