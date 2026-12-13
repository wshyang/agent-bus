/** Tests for session tombstones: harness session-store lookup and retirement on `peers`.
 * Mechanical 1:1 port of tests/test_session_tombstones.py to node:test.
 * Adaptations: sqlite3.connect (opencode fixture DB) -> node:sqlite DatabaseSync;
 * kwargs -> options objects; assertRaises(FirewallError) -> throws-check on .code. */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, test } from "node:test";
import type { SQLOutputValue } from "node:sqlite";

import { open_db, SCHEMA_VERSION } from "../src/db.ts";
import { FirewallError } from "../src/firewall.ts";
import {
  fanout_tasks,
  list_peers,
  register_session,
  send_message,
} from "../src/messaging.ts";
import { SessionStores, StoreIndex } from "../src/tombstone.ts";

const PROJ = "proj-tomb";
type Dict = Record<string, unknown>;
type Row = Record<string, SQLOutputValue>;

function makeStores(base: string): SessionStores {
  const claude = path.join(base, "claude");
  fs.mkdirSync(path.join(claude, "projects", "-Users-x-repo"), { recursive: true });
  fs.writeFileSync(path.join(claude, "projects", "-Users-x-repo", "c-live.jsonl"), "{}\n");
  const pi = path.join(base, "pi");
  fs.mkdirSync(path.join(pi, "sessions", "--Users-x-repo--"), { recursive: true });
  fs.writeFileSync(
    path.join(pi, "sessions", "--Users-x-repo--", "2026-12-01T00-00-00-000Z_p-live.jsonl"),
    "{}\n",
  );
  const agy_cli = path.join(base, "agy-cli", "conversations");
  const agy_ide = path.join(base, "agy-ide", "conversations");
  fs.mkdirSync(agy_cli, { recursive: true });
  fs.mkdirSync(agy_ide, { recursive: true });
  fs.writeFileSync(path.join(agy_cli, "a-cli.db"), "");
  fs.writeFileSync(path.join(agy_ide, "a-ide.db"), "");
  const oc_db = path.join(base, "opencode", "opencode.db");
  fs.mkdirSync(path.dirname(oc_db), { recursive: true });
  const oc = new DatabaseSync(oc_db);
  oc.exec("CREATE TABLE session_v2 (id TEXT PRIMARY KEY)");
  oc.prepare("INSERT INTO session_v2 VALUES ('ses_live')").run();
  oc.close();
  return new SessionStores({
    claude_dir: claude,
    pi_dir: pi,
    agy_dirs: [agy_cli, agy_ide],
    opencode_db: oc_db,
  });
}

function throwsFirewall(fn: () => unknown, code: string): void {
  let caught: unknown = null;
  try { fn(); } catch (e) { caught = e; }
  assert.ok(caught instanceof FirewallError, String(caught));
  assert.equal((caught as FirewallError).code, code);
}

class StoreIndexTests {
  tmp = "";
  base = "";
  stores!: SessionStores;

  setUp(): void {
    this.tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ab-tomb-stores-"));
    this.base = this.tmp;
    this.stores = makeStores(this.base);
  }

  tearDown(): void {
    fs.rmSync(this.tmp, { recursive: true, force: true });
  }
}

describe("StoreIndexTests", () => {
  let c: StoreIndexTests;
  beforeEach(() => { c = new StoreIndexTests(); c.setUp(); });
  afterEach(() => c.tearDown());

  test("test_present_and_missing_per_harness", () => {
    const idx = new StoreIndex(c.stores);
    const cases: Array<[string, string, string]> = [
      ["claude", "c-live", "present"],
      ["claude", "c-gone", "missing"],
      ["claude-headless", "c-live", "present"],
      ["pi", "p-live", "present"],
      ["pi", "p-gone", "missing"],
      ["agy", "a-cli", "present"],
      ["agy", "a-ide", "present"],
      ["agy", "a-gone", "missing"],
      ["opencode", "ses_live", "present"],
      ["opencode", "ses_gone", "missing"],
      ["human", "me", "unknown"],
      ["mystery", "x", "unknown"],
    ];
    for (const [harness, native, want] of cases) {
      assert.equal(idx.state(harness, native), want, `${harness}/${native}`);
    }
  });

  test("test_missing_store_roots_are_unknown", () => {
    const empty = path.join(c.base, "nowhere");
    const stores = new SessionStores({
      claude_dir: empty,
      pi_dir: empty,
      agy_dirs: [empty],
      opencode_db: path.join(empty, "x.db"),
    });
    const idx = new StoreIndex(stores);
    for (const harness of ["claude", "pi", "agy", "opencode"]) {
      assert.equal(idx.state(harness, "anything"), "unknown", harness);
    }
  });

  test("test_corrupt_or_unknown_opencode_db_is_unknown", () => {
    const bad = path.join(c.base, "bad.db");
    fs.writeFileSync(bad, Buffer.from("not a database at all".repeat(10), "utf8"));
    assert.equal(
      new StoreIndex(new SessionStores({ opencode_db: bad })).state("opencode", "x"),
      "unknown",
    );
    const other = path.join(c.base, "other.db");
    const oc = new DatabaseSync(other);
    oc.exec("CREATE TABLE something_else (id TEXT)");
    oc.close();
    assert.equal(
      new StoreIndex(new SessionStores({ opencode_db: other })).state("opencode", "x"),
      "unknown",
    );
  });
});

class TombstoneOnPeersTests {
  tmp = "";
  base = "";
  root = "";
  conn!: DatabaseSync;
  stores!: SessionStores;
  now = 0;

  setUp(): void {
    this.tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ab-tomb-"));
    this.base = this.tmp;
    this.root = path.join(this.base, "bus");
    this.conn = open_db(this.root);
    this.stores = makeStores(this.base);
    this.now = Math.floor(Date.now() / 1000);
    this._reg("pi:orch");
  }

  tearDown(): void {
    try { this.conn.close(); } catch { /* already closed */ }
    fs.rmSync(this.tmp, { recursive: true, force: true });
  }

  _reg(sid: string, alias: string | null = null): void {
    register_session(this.conn, {
      session_id: sid,
      project: PROJ,
      cwd: this.base,
      alias: alias ?? undefined,
      pid: process.pid,
      now: this.now,
      root: this.root,
    });
  }

  _set(sid: string, status: string): void {
    this.conn
      .prepare("UPDATE sessions SET status = ?, stopped_at = ? WHERE session_id = ?")
      .run(status, this.now, sid);
  }

  _row(sid: string): Row {
    return this.conn.prepare("SELECT * FROM sessions WHERE session_id = ?").get(sid) as Row;
  }

  _peers(include_offline = false): string[] {
    const rows = list_peers(this.conn, {
      project: PROJ,
      include_offline,
      stores: this.stores,
      now: this.now,
    });
    return rows.map((r: Dict) => String(r["session_id"]));
  }
}

describe("TombstoneOnPeersTests", () => {
  let c: TombstoneOnPeersTests;
  beforeEach(() => { c = new TombstoneOnPeersTests(); c.setUp(); });
  afterEach(() => c.tearDown());

  test("test_offline_missing_is_tombstoned_and_hidden", () => {
    c._reg("claude:c-gone", "gone");
    c._set("claude:c-gone", "offline");
    assert.ok(!c._peers().includes("claude:c-gone"));
    assert.ok(c._peers(true).includes("claude:c-gone"));
    const row = c._row("claude:c-gone");
    assert.ok(row["tombstoned_at"] !== null && row["tombstoned_at"] !== undefined);
    assert.equal(row["alias"], null);
    const audit = c.conn
      .prepare(
        "SELECT COUNT(*) AS n FROM audit_events WHERE event_type = 'session.tombstoned' AND actor_session = ?",
      )
      .get("claude:c-gone") as Row;
    assert.equal(Number(audit["n"]), 1);
  });

  test("test_offline_present_untouched", () => {
    c._reg("claude:c-live");
    c._set("claude:c-live", "offline");
    c._peers();
    assert.equal(c._row("claude:c-live")["tombstoned_at"], null);
  });

  test("test_online_missing_untouched", () => {
    c._reg("pi:p-gone");
    c._peers();
    const row = c._row("pi:p-gone");
    assert.equal(row["tombstoned_at"], null);
    assert.equal(row["status"], "online");
  });

  test("test_stopped_slot_tombstoned_and_alias_freed", () => {
    c._reg("agy:a-gone", "worker1");
    c._set("agy:a-gone", "stopped");
    c._peers();
    assert.ok(c._row("agy:a-gone")["tombstoned_at"] !== null);
    c._reg("agy:a-cli", "worker1");
    assert.equal(c._row("agy:a-cli")["alias"], "worker1");
  });

  test("test_queued_mail_orphaned_acked_kept", () => {
    c._reg("opencode:ses_gone", "oc");
    const queued = send_message(c.conn, {
      from_session: "pi:orch",
      to_target: "opencode:ses_gone",
      kind: "query",
      subject: "q",
      body: "b",
      project: PROJ,
      root: c.root,
    });
    const acked = send_message(c.conn, {
      from_session: "pi:orch",
      to_target: "opencode:ses_gone",
      kind: "query",
      subject: "q2",
      body: "b",
      project: PROJ,
      root: c.root,
    });
    c.conn.prepare("UPDATE messages SET state = 'acked' WHERE id = ?").run(acked["id"] as string);
    c._set("opencode:ses_gone", "offline");
    c._peers();
    const stateOf = (m: string): SQLOutputValue =>
      (c.conn.prepare("SELECT state FROM messages WHERE id = ?").get(m) as Row)["state"];
    assert.deepEqual(
      {
        [queued["id"] as string]: stateOf(queued["id"] as string),
        [acked["id"] as string]: stateOf(acked["id"] as string),
      },
      { [queued["id"] as string]: "orphaned", [acked["id"] as string]: "acked" },
    );
  });

  test("test_sends_to_tombstoned_rejected", () => {
    c._reg("pi:p-gone", "old");
    c._set("pi:p-gone", "offline");
    c._peers();
    const before = Number(
      (c.conn.prepare("SELECT COUNT(*) AS n FROM messages").get() as Row)["n"],
    );
    throwsFirewall(
      () =>
        send_message(c.conn, {
          from_session: "pi:orch",
          to_target: "pi:p-gone",
          kind: "query",
          subject: "s",
          body: "b",
          project: PROJ,
          root: c.root,
        }),
      "SESSION_TOMBSTONED",
    );
    throwsFirewall(
      () =>
        fanout_tasks(c.conn, {
          from_session: "pi:orch",
          to_target: "pi:p-gone",
          subject: "s",
          slices: ["a"],
          project: PROJ,
          root: c.root,
        }),
      "SESSION_TOMBSTONED",
    );
    throwsFirewall(
      () =>
        send_message(c.conn, {
          from_session: "pi:orch",
          to_target: "@old",
          kind: "query",
          subject: "s",
          body: "b",
          project: PROJ,
          root: c.root,
        }),
      "UNKNOWN_ALIAS",
    );
    assert.equal(
      Number((c.conn.prepare("SELECT COUNT(*) AS n FROM messages").get() as Row)["n"]),
      before,
    );
  });

  test("test_reregister_revives", () => {
    c._reg("claude:c-gone");
    c._set("claude:c-gone", "offline");
    c._peers();
    c._reg("claude:c-gone");
    const row = c._row("claude:c-gone");
    assert.equal(row["tombstoned_at"], null);
    assert.equal(row["status"], "online");
  });

  test("test_unknown_store_never_tombstones", () => {
    c._reg("claude:c-gone");
    c._set("claude:c-gone", "offline");
    const nowhere = path.join(c.base, "nowhere");
    list_peers(c.conn, {
      project: PROJ,
      stores: new SessionStores({ claude_dir: nowhere }),
      now: c.now,
    });
    assert.equal(c._row("claude:c-gone")["tombstoned_at"], null);
  });
});

describe("MigrationV5Tests", () => {
  test("test_v4_db_gains_tombstoned_at", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ab-tomb-mig-"));
    try {
      const root = path.join(tmp, "bus");
      let conn = open_db(root);
      conn.prepare("ALTER TABLE sessions DROP COLUMN tombstoned_at").run();
      conn.exec("PRAGMA user_version = 4");
      conn.close();
      conn = open_db(root);
      const cols = new Set(
        (conn.prepare("PRAGMA table_info(sessions)").all() as Row[]).map(
          (r: Row) => String(r["name"]),
        ),
      );
      conn.close();
      assert.ok(cols.has("tombstoned_at"));
      assert.ok(SCHEMA_VERSION >= 5);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
