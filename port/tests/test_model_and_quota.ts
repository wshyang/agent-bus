/** Tests for v1->v2 migration, Session model metadata, Quota Pause, and grounded Worktree/Lease handoff.
 * Mechanical 1:1 port of tests/test_model_and_quota.py to node:test.
 * Adaptations: raw sqlite3.connect+executescript -> node:sqlite DatabaseSync
 * with the same v1 DDL/DML verbatim; fetchone()[0] -> prepare().get() named
 * columns; claim tuple unpack -> array destructuring; the Python
 * `conn_check` no-op context manager -> a direct reap_stale call. Real git
 * repo via execFileSync, same as Python. */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, test } from "node:test";

import { create_context_pack } from "../src/context_packs.ts";
import { SCHEMA_VERSION, open_db } from "../src/db.ts";
import { list_leases } from "../src/leases.ts";
import { reap_stale } from "../src/liveness.ts";
import {
  claim_queue_task,
  handoff_task,
  heartbeat_session,
  pause_quota,
  register_session,
  resume_quota,
  send_message,
  set_listen_mode,
} from "../src/messaging.ts";
import { read_spool_since } from "../src/spool.ts";
import { create_worktree, inspect_worktree } from "../src/worktrees.ts";

type Row = Record<string, unknown>;

function _git(repoDir: string, ...args: string[]): void {
  execFileSync("git", ["-C", repoDir, ...args], { encoding: "utf8", timeout: 60000 });
}

function _initGitRepo(repoDir: string): void {
  fs.mkdirSync(repoDir, { recursive: true });
  _git(repoDir, "init");
  _git(repoDir, "config", "user.email", "t@local");
  _git(repoDir, "config", "user.name", "T");
  _git(repoDir, "config", "commit.gpgsign", "false");
  fs.writeFileSync(path.join(repoDir, "app.py"), "v = 1\n", "utf8");
  _git(repoDir, "add", ".");
  _git(repoDir, "commit", "-m", "init");
}

class ModelAndQuotaTests {
  tmp = "";
  root = "";

  setUp(): void {
    this.tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ab-modelquota-"));
    this.root = path.join(this.tmp, "bus");
  }
  tearDown(): void {
    fs.rmSync(this.tmp, { recursive: true, force: true });
  }
}

describe("ModelAndQuotaTests", () => {
  // Each test owns its tmp/root (Python setUp/tearDown per test) and tears
  // down in a finally block, matching the Python try/finally around conn use.
  const fresh = (): ModelAndQuotaTests => {
    const h = new ModelAndQuotaTests();
    h.setUp();
    return h;
  };

  test("test_v1_to_v2_migration_preserves_rows_and_foreign_keys", () => {
    const h = fresh();
    try {
      fs.mkdirSync(h.root, { recursive: true });
      fs.mkdirSync(path.join(h.root, "spools"), { mode: 0o700, recursive: true });
      fs.mkdirSync(path.join(h.root, "artifacts"), { mode: 0o700, recursive: true });
      const dbFile = path.join(h.root, "bus.db");
      const now = Math.floor(Date.now() / 1000);
      const c1 = new DatabaseSync(dbFile);
      c1.exec(`
            PRAGMA user_version = 1;
            PRAGMA foreign_keys = ON;
            CREATE TABLE sessions (
                session_id TEXT PRIMARY KEY,
                harness TEXT NOT NULL,
                native_session_id TEXT NOT NULL,
                alias TEXT,
                role TEXT NOT NULL DEFAULT 'peer',
                mode TEXT NOT NULL DEFAULT 'peer',
                project TEXT NOT NULL,
                cwd TEXT NOT NULL,
                pid INTEGER NOT NULL,
                pid_start TEXT NOT NULL,
                listen_mode TEXT NOT NULL DEFAULT 'off',
                status TEXT NOT NULL DEFAULT 'online' CHECK (status IN ('online','idle','busy','offline')),
                last_seen INTEGER NOT NULL,
                registered_at INTEGER NOT NULL,
                meta_json TEXT NOT NULL DEFAULT '{}'
            );
            CREATE TABLE project_leaders (
                project TEXT PRIMARY KEY,
                holder_session_id TEXT NOT NULL REFERENCES sessions(session_id),
                holder_pid INTEGER NOT NULL,
                holder_pid_start TEXT NOT NULL,
                epoch INTEGER NOT NULL DEFAULT 1,
                leased_until INTEGER NOT NULL,
                checkpoint_path TEXT,
                checkpoint_summary TEXT,
                updated_at INTEGER NOT NULL
            );
            CREATE TABLE messages (
                id TEXT PRIMARY KEY,
                thread_id TEXT NOT NULL,
                reply_to TEXT,
                project TEXT NOT NULL,
                kind TEXT NOT NULL CHECK (kind IN ('task.assign','task.result','query','reply','handoff','blocker','decision.needed','notice','leader.changed')),
                priority TEXT NOT NULL DEFAULT 'normal',
                from_session TEXT NOT NULL,
                to_target TEXT NOT NULL,
                resolved_to TEXT,
                leader_epoch INTEGER,
                subject TEXT NOT NULL,
                body TEXT NOT NULL,
                body_bytes INTEGER NOT NULL,
                artifacts_json TEXT NOT NULL DEFAULT '[]',
                state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','claimed','delivered','acked','expired','orphaned')),
                claimed_by TEXT,
                claim_expires_at INTEGER,
                created_at INTEGER NOT NULL,
                delivered_at INTEGER,
                acked_at INTEGER
            );
            CREATE TABLE leases (
                id TEXT PRIMARY KEY, project TEXT NOT NULL, kind TEXT NOT NULL, pattern TEXT NOT NULL,
                holder_session_id TEXT NOT NULL, holder_pid INTEGER NOT NULL, holder_pid_start TEXT NOT NULL,
                leader_epoch INTEGER, leased_until INTEGER NOT NULL, created_at INTEGER NOT NULL
            );
            CREATE TABLE audit_events (
                seq INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, project TEXT NOT NULL,
                event_type TEXT NOT NULL, actor_session TEXT, summary TEXT NOT NULL, details_json TEXT NOT NULL DEFAULT '{}'
            );
            INSERT INTO sessions VALUES ('pi:old','pi','old','orch','orchestrator','orchestrator','p1','/tmp',${process.pid},'unknown','normal','online',${now},${now},'{}');
            INSERT INTO project_leaders VALUES ('p1','pi:old',${process.pid},'unknown',1,${now + 100},NULL,NULL,${now});
            INSERT INTO messages VALUES ('msg_v1','thr_v1',NULL,'p1','query','normal','pi:old','pi:old','pi:old',1,'Hi','Body',4,'[]','queued',NULL,NULL,${now},NULL,NULL);
            `);
      c1.close();

      const conn = open_db(h.root);
      try {
        assert.equal(Number((conn.prepare("PRAGMA user_version").get() as Row)["user_version"]), SCHEMA_VERSION);
        assert.equal(Number((conn.prepare("SELECT COUNT(*) AS n FROM sessions").get() as Row)["n"]), 1);
        assert.equal(Number((conn.prepare("SELECT COUNT(*) AS n FROM messages").get() as Row)["n"]), 1);
        assert.deepEqual(conn.prepare("PRAGMA foreign_key_check").all(), []);
        // New paused_quota status works cleanly on migrated DB
        const res = pause_quota(conn, { session_id: "pi:old", reason: "429", now: now + 1 });
        assert.equal(res["status"], "paused_quota");
      } finally {
        conn.close();
      }
    } finally {
      h.tearDown();
    }
  });

  test("test_model_pinning_quota_pause_and_auto_resume", () => {
    const h = fresh();
    try {
      const conn = open_db(h.root);
      try {
        const now = Math.floor(Date.now() / 1000);
        register_session(conn, {
          session_id: "pi:orch", project: "proj-q", cwd: h.root,
          role: "orchestrator", mode: "orchestrator",
          pid: process.pid, now, root: h.root,
        });
        register_session(conn, {
          session_id: "claude:w1", project: "proj-q", cwd: h.root,
          role: "worker", mode: "subagent-host", listen_mode: "normal",
          model: "claude-sonnet-4-6", pid: process.pid, now, root: h.root,
        });
        register_session(conn, {
          session_id: "agy:w2", project: "proj-q", cwd: h.root,
          role: "worker", mode: "subagent-host", listen_mode: "normal",
          model: "gemini-3.1-pro", pid: process.pid, now, root: h.root,
        });

        // Model-pinned task wakes and matches only gemini-*
        const tGem = send_message(conn, {
          from_session: "pi:orch", to_target: "queue:any/worker", kind: "task.assign",
          subject: "Gemini review", body: "Check UI", project: "proj-q",
          required_model: "gemini-*", now, root: h.root,
        });
        assert.deepEqual(read_spool_since("claude:w1", 0, h.root)[0], []);
        assert.equal(read_spool_since("agy:w2", 0, h.root)[0].length, 1);

        const [cCl] = claim_queue_task(conn, { session_id: "claude:w1", project: "proj-q", now });
        assert.equal(cCl, null);
        const [cAg] = claim_queue_task(conn, { session_id: "agy:w2", project: "proj-q", now });
        assert.equal(cAg!["id"], tGem["id"]);

        // Quota pause with --requeue-claimed returns task and skips claude:w1
        pause_quota(conn, {
          session_id: "agy:w2", reason: "daily limit", resume_after: 60,
          requeue_claimed: true, now: now + 10,
        });
        // Heartbeat before cooldown preserves paused_quota
        const hb = heartbeat_session(conn, { session_id: "agy:w2", now: now + 30 });
        assert.equal(hb["status"], "paused_quota");
        // Paused session cannot claim
        const [cPaused] = claim_queue_task(conn, { session_id: "agy:w2", project: "proj-q", now: now + 30 });
        assert.equal(cPaused, null);

        // After resume_after elapses, heartbeat/reap auto-resumes to idle
        const hbAfter = heartbeat_session(conn, { session_id: "agy:w2", now: now + 80 });
        assert.equal(hbAfter["status"], "idle");

        // Explicit resume can update model
        const resExplicit = resume_quota(conn, {
          session_id: "claude:w1", model: "claude-opus-4-6", now: now + 85,
        });
        assert.equal(resExplicit["model"], "claude-opus-4-6");
        set_listen_mode(conn, {
          session_id: "claude:w1", listen_mode: "normal", model: "claude-sonnet-4-6",
        });
        reap_stale(conn, now + 90);
      } finally {
        conn.close();
      }
    } finally {
      h.tearDown();
    }
  });

  test("test_grounded_handoff_transfers_worktree_leases_and_context_pack", () => {
    const h = fresh();
    try {
      const repo = path.join(h.tmp, "repo-h");
      _initGitRepo(repo);
      const conn = open_db(h.root);
      try {
        const now = Math.floor(Date.now() / 1000);
        register_session(conn, {
          session_id: "pi:orch", project: "repo-h", cwd: repo,
          role: "orchestrator", mode: "orchestrator",
          pid: process.pid, now, root: h.root,
        });
        register_session(conn, {
          session_id: "claude:w1", project: "repo-h", cwd: repo,
          role: "worker", mode: "subagent-host", model: "claude-sonnet-4-6",
          pid: process.pid, now, root: h.root,
        });
        register_session(conn, {
          session_id: "pi:w2", project: "repo-h", cwd: repo,
          role: "worker", mode: "subagent-host", model: "gpt-5.4",
          pid: process.pid, now, root: h.root,
        });

        const task = send_message(conn, {
          from_session: "pi:orch", to_target: "queue:any/worker", kind: "task.assign",
          subject: "Build endpoint", body: "Edit app.py", project: "repo-h",
          now, root: h.root,
        });
        const [claimed] = claim_queue_task(conn, { session_id: "claude:w1", project: "repo-h", now });
        assert.equal(claimed!["id"], task["id"]);

        const wt = create_worktree(conn, {
          session_id: "claude:w1", name: "wt-api", mode: "share", cwd: repo,
          globs: ["app.py"], now, root: h.root,
        });
        // Uncommitted edit on disk in wt-api
        fs.writeFileSync(path.join(String(wt["path"]), "app.py"), "v = 2  # WIP\n", "utf8");

        const pack = create_context_pack(conn, {
          creator_session: "claude:w1", name: "handoff-notes",
          summary: "Edited app.py in wt-api; needs tests.",
          project: "repo-h", now, root: h.root,
        });
        pause_quota(conn, { session_id: "claude:w1", reason: "429", now });
        handoff_task(conn, {
          session_id: "claude:w1", message_id: String(task["id"]),
          to_target: "queue:any/worker", required_model: "gpt-*",
          worktree_name: "wt-api", fork_ref: String(pack["id"]), now, root: h.root,
        });

        // pi:w2 claims handed-off task and inherits wt-api + bound Lease + Context Pack!
        const [claimed2] = claim_queue_task(conn, { session_id: "pi:w2", project: "repo-h", now: now + 1 });
        assert.notEqual(claimed2, null);
        assert.equal(claimed2!["context_pack_id"], pack["id"]);
        const wtAfter = inspect_worktree(conn, { name: "wt-api", project: "repo-h" });
        assert.equal(wtAfter["owner_session_id"], "pi:w2");
        assert.equal(fs.readFileSync(path.join(String(wt["path"]), "app.py"), "utf8"), "v = 2  # WIP\n");
        const leases = list_leases(conn, { project: "repo-h" });
        assert.equal(leases[0]!["holder_session_id"], "pi:w2");
      } finally {
        conn.close();
      }
    } finally {
      h.tearDown();
    }
  });
});
