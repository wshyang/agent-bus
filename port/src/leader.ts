/** Per-project master election, PID+TTL liveness, monotonic epoch fencing, and orphan adoption.
 *
 * TS port of `src/agent_bus/leader.py`. Public names mirror Python 1:1;
 * Python keyword-only arguments become one options object, except
 * `get_leader_status` / `verify_leader_epoch`, which keep Python's
 * positional `(conn, project, now?)` / `(conn, project, epoch, now?)`
 * shape (the landed `messaging.ts` calls them positionally).
 * Python `ValueError` / `PermissionError` become plain `Error` with the
 * same message. `DEFAULT_LEADER_TTL` / `CHECKPOINT_SUMMARY_LIMIT_BYTES`
 * mirror `__init__.py` (local-copy precedent, cf. `ledger.ts`).
 *
 * Sibling contracts assumed (parallel slices own them; see `ledger.ts`
 * header for the shared convention):
 * - `./db.ts`: `gen_id(prefix)`, `record_audit`, `row_to_dict`,
 *   `immediate_tx(conn, fn)` callback form.
 * - `./liveness.ts`: `check_holder_liveness(pid, pid_start, leased_until,
 *   now) -> [alive, reason]`, `reap_stale(conn, now)`.
 * - `./spool.ts`: `append_spool(session_id, record, root, { conn })`,
 *   `build_wake_record(msg, target_type)`.
 * - `./ledger.ts`: `_compute_rollup(tasks)`.
 * - `./waves.ts`: `adopt_open_waves_tx(conn, opts)`. Python imports this
 *   lazily (waves imports leader at top level); the TS cycle is static
 *   and safe because both sides only call at invocation time.
 */

import { Buffer } from "node:buffer";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";

import { gen_id, immediate_tx, record_audit, row_to_dict } from "./db.ts";
import { _compute_rollup } from "./ledger.ts";
import { check_holder_liveness, reap_stale } from "./liveness.ts";
import { normalize_project } from "./paths.ts";
import { append_spool, build_wake_record } from "./spool.ts";
import { adopt_open_waves_tx } from "./waves.ts";

export const CHECKPOINT_SUMMARY_LIMIT_BYTES = 2048;
export const DEFAULT_LEADER_TTL = 120;

export const ADOPTABLE_KINDS: readonly string[] = [
  "task.result",
  "blocker",
  "decision.needed",
  "handoff",
  "query",
  "reply",
];

/** SQLite connection (Python `sqlite3.Connection` analogue). */
export type DbConn = DatabaseSync;
/** Bindable SQL parameter. */
export type SqlParam = string | number | bigint | null | Uint8Array;
/** One result row (Python `sqlite3.Row` analogue). */
export type Row = Record<string, SQLOutputValue>;
/** Python `dict[str, Any]` return shape. */
export type Dict = Record<string, unknown>;

export interface ClaimLeaderOptions {
  session_id: string;
  project: string;
  ttl?: number | null | undefined;
  force?: boolean | null | undefined;
  now?: number | null | undefined;
  root?: string | null | undefined;
}

export interface CheckpointLeaderOptions {
  session_id: string;
  project: string;
  ledger_path?: string | null | undefined;
  summary?: string | null | undefined;
  epoch?: number | null | undefined;
  now?: number | null | undefined;
}

export interface ReleaseLeaderOptions {
  session_id: string;
  project: string;
  now?: number | null | undefined;
}

export interface RenewLeaderIfHeldOptions {
  session_id: string;
  ttl?: number | null | undefined;
  now?: number | null | undefined;
}

export interface BroadcastLeaderChangedOptions {
  project: string;
  old_holder: string;
  new_holder: string;
  new_epoch: number;
  reason: string;
  checkpoint_path: string | null;
  ts: number;
  root: string | null;
}

export class LeaderConflictError extends Error {
  current: Dict;

  constructor(current: Dict) {
    super(
      `Project ${py_repr(current["project"])} already has live master ` +
        `${py_str(current["holder_session_id"])} (epoch=${py_str(current["epoch"])}, ` +
        `ttl_remaining=${py_str(current["ttl_remaining"])}s)`,
    );
    this.name = "LeaderConflictError";
    this.current = current;
  }
}

export class StaleEpochError extends Error {
  project: string;
  expected_epoch: number;
  actual_epoch: number | null;
  current_holder: string | null;

  constructor(
    project: string,
    expected_epoch: number,
    actual_epoch: number | null,
    current_holder: string | null,
  ) {
    super(
      `STALE_EPOCH on project ${py_repr(project)}: caller passed epoch=${expected_epoch}, ` +
        `but current epoch=${py_str(actual_epoch)} (holder=${py_str(current_holder)})`,
    );
    this.name = "StaleEpochError";
    this.project = project;
    this.expected_epoch = expected_epoch;
    this.actual_epoch = actual_epoch;
    this.current_holder = current_holder;
  }
}

// ---------------------------------------------------------------------------
// DB helpers (single choke point for the `./db.ts` contract)
// ---------------------------------------------------------------------------

function fetch_one(conn: DbConn, sql: string, params: readonly SqlParam[] = []): Row | undefined {
  return conn.prepare(sql).get(...params) as Row | undefined;
}

function fetch_all(conn: DbConn, sql: string, params: readonly SqlParam[] = []): Row[] {
  return conn.prepare(sql).all(...params) as Row[];
}

function run_stmt(conn: DbConn, sql: string, params: readonly SqlParam[] = []): number {
  return Number(conn.prepare(sql).run(...params).changes);
}

function to_dict(row: Row | undefined | null): Dict | null {
  if (row === undefined || row === null) {
    return null;
  }
  return row_to_dict(row) as Dict | null;
}

/** Run `fn` inside a transaction, capturing its return value (see ledger.ts). */
function with_tx<T>(conn: DbConn, fn: (conn: DbConn) => T): T {
  let result: T | undefined;
  let completed: boolean = false;
  immediate_tx(conn, (c: DbConn): void => {
    result = fn(c);
    completed = true;
  });
  if (!completed) {
    throw new Error("immediate_tx did not run its callback");
  }
  return result as T;
}

// ---------------------------------------------------------------------------
// Value narrowing (Python `str()` / `int()` / truthiness on row values)
// ---------------------------------------------------------------------------

/** Python `str(value)` for f-string interpolation (NULL renders as "None"). */
function py_str(value: unknown): string {
  if (value === null || value === undefined) {
    return "None";
  }
  if (typeof value === "string") {
    return value;
  }
  return String(value);
}

/** Python `repr(string)` approximation, for `{value!r}` error messages. */
function py_repr(value: unknown): string {
  if (typeof value !== "string") {
    return py_str(value);
  }
  const quote: string = value.includes("'") && !value.includes('"') ? '"' : "'";
  let out: string = quote;
  for (const ch of value) {
    if (ch === "\\") {
      out += "\\\\";
    } else if (ch === quote) {
      out += "\\" + quote;
    } else if (ch === "\n") {
      out += "\\n";
    } else if (ch === "\r") {
      out += "\\r";
    } else if (ch === "\t") {
      out += "\\t";
    } else {
      out += ch;
    }
  }
  return out + quote;
}

/** Column as string, or null when SQL NULL / absent. Numbers stringify. */
function str_col(row: Row, key: string): string | null {
  const value: SQLOutputValue | undefined = row[key];
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" || typeof value === "bigint") {
    return String(value);
  }
  return null;
}

/** Python `int(value)` for a row/dict value (NULL -> 0). */
function int_val(value: unknown): number {
  if (typeof value === "number") {
    return Math.trunc(value);
  }
  if (typeof value === "bigint") {
    return Number(value);
  }
  if (typeof value === "string") {
    const parsed: number = Number(value);
    return Number.isFinite(parsed) ? Math.trunc(parsed) : 0;
  }
  return 0;
}

function now_ts(now: number | null | undefined): number {
  return now === null || now === undefined ? Math.floor(Date.now() / 1000) : now;
}

/** `Path(p).expanduser().resolve()`: expand ~/..., then canonicalise symlinks
 * when the path exists (macOS /var -> /private/var), else path.resolve. */
function resolve_path(p: string): string {
  let expanded: string = p;
  if (expanded === "~") {
    expanded = homedir();
  } else if (expanded.startsWith("~/")) {
    expanded = path.join(homedir(), expanded.slice(2));
  }
  try {
    return realpathSync(expanded);
  } catch {
    return path.resolve(expanded);
  }
}

// ---------------------------------------------------------------------------
// Leader status / epoch verification
// ---------------------------------------------------------------------------

export function _leader_status_row(conn: DbConn, project: string, now: number): Dict | null {
  const row: Row | undefined = fetch_one(
    conn,
    "SELECT pl.*, s.alias AS holder_alias, s.harness AS holder_harness, s.status AS holder_status " +
      "FROM project_leaders pl " +
      "LEFT JOIN sessions s ON s.session_id = pl.holder_session_id " +
      "WHERE pl.project = ?",
    [project],
  );
  if (row === undefined) {
    return null;
  }
  const d: Dict = to_dict(row) ?? {};
  const holder_pid: number = int_val(d["holder_pid"]);
  const holder_pid_start: string = py_str(d["holder_pid_start"]);
  const leased_until: number = int_val(d["leased_until"]);
  const [checked_alive, checked_reason] = check_holder_liveness(
    holder_pid,
    holder_pid_start,
    leased_until,
    now,
  );
  let alive: boolean = checked_alive;
  let reason: string = checked_reason;
  const holder_status: unknown = d["holder_status"];
  if (holder_status === "offline" || holder_status === "stopped") {
    alive = false;
    if (reason === "alive") {
      reason = `session_${py_str(holder_status)}`;
    }
  }
  d["alive"] = alive;
  d["liveness_reason"] = reason;
  d["ttl_remaining"] = Math.max(0, leased_until - now);
  return d;
}

export function get_leader_status(
  conn: DbConn,
  project: string,
  now: number | null = null,
): Dict | null {
  const proj: string = normalize_project(project);
  const ts: number = now_ts(now);
  return with_tx(conn, (c: DbConn): Dict | null => {
    reap_stale(c, ts);
    return _leader_status_row(c, proj, ts);
  });
}

export function verify_leader_epoch(
  conn: DbConn,
  project: string,
  expected_epoch: number,
  now: number | null = null,
): void {
  /** Reject stale master operations inside an open transaction. */
  const ts: number = now_ts(now);
  const row: Row | undefined = fetch_one(
    conn,
    "SELECT holder_session_id, holder_pid, holder_pid_start, epoch, leased_until " +
      "FROM project_leaders WHERE project = ?",
    [project],
  );
  if (row === undefined) {
    throw new StaleEpochError(project, expected_epoch, null, null);
  }
  const actual_epoch: number = int_val(row["epoch"] ?? null);
  if (actual_epoch !== expected_epoch) {
    throw new StaleEpochError(
      project,
      expected_epoch,
      actual_epoch,
      str_col(row, "holder_session_id"),
    );
  }
  const [alive] = check_holder_liveness(
    int_val(row["holder_pid"] ?? null),
    str_col(row, "holder_pid_start") ?? "",
    int_val(row["leased_until"] ?? null),
    ts,
  );
  if (!alive) {
    throw new StaleEpochError(
      project,
      expected_epoch,
      actual_epoch,
      `${str_col(row, "holder_session_id") ?? ""} (expired)`,
    );
  }
}

// ---------------------------------------------------------------------------
// Takeover side effects
// ---------------------------------------------------------------------------

export function _broadcast_leader_changed(
  conn: DbConn,
  opts: BroadcastLeaderChangedOptions,
): string[] {
  const peers: Row[] = fetch_all(
    conn,
    "SELECT session_id FROM sessions " +
      "WHERE project = ? AND status NOT IN ('offline','stopped') AND session_id != ?",
    [opts.project, opts.new_holder],
  );
  if (peers.length === 0) {
    return [];
  }

  const thread_id: string = gen_id("thr");
  const subject: string =
    `Master changed for ${opts.project}: ${opts.new_holder} (epoch ${opts.new_epoch})`.slice(0, 160);
  const body_lines: string[] = [
    `Project master changed for \`${opts.project}\`.`,
    `PREVIOUS_MASTER: ${opts.old_holder} (${opts.reason})`,
    `NEW_MASTER: ${opts.new_holder}`,
    `EPOCH: ${opts.new_epoch}`,
  ];
  if (opts.checkpoint_path) {
    body_lines.push(`CHECKPOINT: ${opts.checkpoint_path}`);
  }
  const body: string = body_lines.join("\n");
  const body_bytes: number = Buffer.byteLength(body, "utf8");

  const notified: string[] = [];
  for (const p of peers) {
    const peer_sid: string = str_col(p, "session_id") ?? "";
    const msg_id: string = gen_id("msg");
    run_stmt(
      conn,
      "INSERT INTO messages(id, thread_id, reply_to, project, kind, priority, visibility, " +
        "from_session, to_target, resolved_to, leader_epoch, subject, body, body_bytes, " +
        "artifacts_json, state, created_at, evidence_class) " +
        "VALUES (?, ?, NULL, ?, 'leader.changed', 'urgent', 'direct', ?, ?, ?, ?, ?, ?, ?, '[]', 'queued', ?, 'internal')",
      [
        msg_id,
        thread_id,
        opts.project,
        opts.new_holder,
        peer_sid,
        peer_sid,
        opts.new_epoch,
        subject,
        body,
        body_bytes,
        opts.ts,
      ],
    );
    const msg_row: Dict | null = to_dict(
      fetch_one(conn, "SELECT * FROM messages WHERE id = ?", [msg_id]),
    );
    if (msg_row !== null) {
      append_spool(peer_sid, build_wake_record(msg_row, "direct"), opts.root, { conn });
      notified.push(peer_sid);
    }
  }
  return notified;
}

export function _collect_swarm_summary_tx(conn: DbConn, project: string): Dict | null {
  const run: Row | undefined = fetch_one(
    conn,
    "SELECT * FROM swarm_runs WHERE project = ? AND status = 'active' LIMIT 1",
    [project],
  );
  if (run === undefined) {
    return null;
  }
  const run_id: string = str_col(run, "id") ?? "";
  const tasks: Dict[] = fetch_all(
    conn,
    "SELECT * FROM swarm_tasks WHERE run_id = ? ORDER BY created_at ASC",
    [run_id],
  ).map((r: Row): Dict => to_dict(r) ?? {});
  const out: Dict = to_dict(run) ?? {};
  out["summary"] = _compute_rollup(tasks);
  return out;
}

// ---------------------------------------------------------------------------
// Claim / checkpoint / release / renew
// ---------------------------------------------------------------------------

export function claim_leader(conn: DbConn, opts: ClaimLeaderOptions): Dict {
  const proj: string = normalize_project(opts.project);
  const ts: number = now_ts(opts.now);
  const ttl: number = opts.ttl ?? DEFAULT_LEADER_TTL;
  const force: boolean = Boolean(opts.force);
  const root: string | null = opts.root ?? null;
  if (ttl <= 0) {
    throw new Error("Leader TTL must be > 0");
  }

  return with_tx(conn, (c: DbConn): Dict => {
    reap_stale(c, ts);

    const sess: Row | undefined = fetch_one(
      c,
      "SELECT session_id, pid, pid_start, status FROM sessions WHERE session_id = ?",
      [opts.session_id],
    );
    if (sess === undefined) {
      throw new Error(
        `Session ${py_repr(opts.session_id)} is not registered. Run \`agent-bus register\` first.`,
      );
    }
    const sess_status: string | null = str_col(sess, "status");
    if (sess_status === "offline" || sess_status === "stopped") {
      run_stmt(
        c,
        "UPDATE sessions SET status = 'online', stopped_at = NULL, last_seen = ? WHERE session_id = ?",
        [ts, opts.session_id],
      );
    }

    const current: Dict | null = _leader_status_row(c, proj, ts);
    const leased_until: number = ts + ttl;

    // Case 1: No existing leader.
    if (current === null) {
      run_stmt(
        c,
        "INSERT INTO project_leaders(project, holder_session_id, holder_pid, " +
          "holder_pid_start, epoch, leased_until, checkpoint_path, checkpoint_summary, updated_at) " +
          "VALUES (?, ?, ?, ?, 1, ?, NULL, NULL, ?)",
        [
          proj,
          opts.session_id,
          sess["pid"] ?? null,
          sess["pid_start"] ?? null,
          leased_until,
          ts,
        ],
      );
      run_stmt(
        c,
        "UPDATE swarm_runs SET leader_epoch = 1 WHERE project = ? AND status = 'active'",
        [proj],
      );
      adopt_open_waves_tx(c, {
        project: proj,
        session_id: opts.session_id,
        epoch: 1,
        ts,
      });
      record_audit(
        c,
        proj,
        "leader.claimed",
        opts.session_id,
        `${opts.session_id} became master for ${proj} (epoch=1)`,
        { epoch: 1, ttl },
        ts,
      );
      return {
        claimed: true,
        takeover: false,
        renewed: false,
        project: proj,
        holder_session_id: opts.session_id,
        epoch: 1,
        leased_until,
        adopted_messages: [],
        active_worker_leases: [],
        active_worktrees: [],
        swarm_summary: _collect_swarm_summary_tx(c, proj),
        notified_sessions: [],
      };
    }

    const current_holder: string = py_str(current["holder_session_id"]);
    const current_alive: boolean = current["alive"] === true;
    const current_epoch: number = int_val(current["epoch"]);

    // Case 2: Same holder renewing while alive.
    if (current_holder === opts.session_id && current_alive && !force) {
      run_stmt(
        c,
        "UPDATE project_leaders SET holder_pid = ?, holder_pid_start = ?, " +
          "leased_until = ?, updated_at = ? WHERE project = ? AND epoch = ?",
        [sess["pid"] ?? null, sess["pid_start"] ?? null, leased_until, ts, proj, current_epoch],
      );
      return {
        claimed: true,
        takeover: false,
        renewed: true,
        project: proj,
        holder_session_id: opts.session_id,
        epoch: current_epoch,
        leased_until,
        checkpoint_path: current["checkpoint_path"] ?? null,
        checkpoint_summary: current["checkpoint_summary"] ?? null,
        adopted_messages: [],
        active_worker_leases: [],
        active_worktrees: [],
        swarm_summary: _collect_swarm_summary_tx(c, proj),
        notified_sessions: [],
      };
    }

    // Case 3: Another holder is live and fresh, and force=False -> reject.
    if (current_alive && !force) {
      throw new LeaderConflictError(current);
    }

    // Case 4: Takeover (dead PID, expired TTL, offline/stopped, or explicit human force-transfer).
    const old_epoch: number = current_epoch;
    const new_epoch: number = old_epoch + 1;
    const old_holder: string = current_holder;
    const reason: string =
      force && current_alive ? "human_transfer" : py_str(current["liveness_reason"]);

    const updated: number = run_stmt(
      c,
      "UPDATE project_leaders SET holder_session_id = ?, holder_pid = ?, " +
        "holder_pid_start = ?, epoch = ?, leased_until = ?, updated_at = ? " +
        "WHERE project = ? AND epoch = ?",
      [
        opts.session_id,
        sess["pid"] ?? null,
        sess["pid_start"] ?? null,
        new_epoch,
        leased_until,
        ts,
        proj,
        old_epoch,
      ],
    );
    if (updated !== 1) {
      throw new LeaderConflictError(_leader_status_row(c, proj, ts) ?? current);
    }

    run_stmt(
      c,
      "UPDATE swarm_runs SET leader_epoch = ? WHERE project = ? AND status = 'active'",
      [new_epoch, proj],
    );
    // reap_stale keeps leases bound to open waves, so they are still here to hand over.
    adopt_open_waves_tx(c, {
      project: proj,
      session_id: opts.session_id,
      epoch: new_epoch,
      ts,
      previous_leader: old_holder,
    });

    // Adopt unacked direct items AND unacked board_mentions addressed to the previous master.
    const adopted: Dict[] = [];
    if (old_holder !== opts.session_id) {
      const qmarks: string = ADOPTABLE_KINDS.map((): string => "?").join(",");
      const orphan_rows: Row[] = fetch_all(
        c,
        `SELECT * FROM messages WHERE project = ? AND resolved_to = ? ` +
          `AND state IN ('queued','delivered') AND kind IN (${qmarks}) ` +
          `ORDER BY created_at ASC`,
        [proj, old_holder, ...ADOPTABLE_KINDS],
      );
      for (const orow of orphan_rows) {
        run_stmt(
          c,
          "UPDATE messages SET resolved_to = ?, passcode_ok = NULL, sender_pid = NULL, sender_pid_start = NULL, sender_role = NULL, sender_project = NULL, token_ok = 0, evidence_class = NULL, state = 'queued', delivered_at = NULL " +
            "WHERE id = ?",
          [opts.session_id, str_col(orow, "id") ?? ""],
        );
        const updated_row: Dict | null = to_dict(
          fetch_one(c, "SELECT * FROM messages WHERE id = ?", [str_col(orow, "id") ?? ""]),
        );
        if (updated_row !== null) {
          adopted.push({
            id: updated_row["id"] ?? null,
            kind: updated_row["kind"] ?? null,
            from_session: updated_row["from_session"] ?? null,
            subject: updated_row["subject"] ?? null,
            visibility: updated_row["visibility"] ?? "direct",
          });
          if (updated_row["priority"] !== "low") {
            append_spool(
              opts.session_id,
              build_wake_record(updated_row, "direct"),
              root,
              { conn: c },
            );
          }
        }
      }

      const mention_orphans: Row[] = fetch_all(
        c,
        `SELECT m.* FROM board_mentions bm ` +
          `JOIN messages m ON m.id = bm.message_id ` +
          `WHERE m.project = ? AND bm.session_id = ? ` +
          `AND bm.state IN ('queued','delivered') AND m.kind IN (${qmarks}) ` +
          `ORDER BY m.created_at ASC`,
        [proj, old_holder, ...ADOPTABLE_KINDS],
      );
      for (const mrow of mention_orphans) {
        const already: Row | undefined = fetch_one(
          c,
          "SELECT state FROM board_mentions WHERE message_id = ? AND session_id = ?",
          [str_col(mrow, "id") ?? "", opts.session_id],
        );
        if (already !== undefined) {
          run_stmt(
            c,
            "DELETE FROM board_mentions WHERE message_id = ? AND session_id = ?",
            [str_col(mrow, "id") ?? "", old_holder],
          );
        } else {
          run_stmt(
            c,
            "UPDATE board_mentions SET session_id = ?, state = 'queued', delivered_at = NULL " +
              "WHERE message_id = ? AND session_id = ?",
            [opts.session_id, str_col(mrow, "id") ?? "", old_holder],
          );
        }
        const m_dict: Dict | null = to_dict(mrow);
        if (m_dict !== null) {
          adopted.push({
            id: m_dict["id"] ?? null,
            kind: m_dict["kind"] ?? null,
            from_session: m_dict["from_session"] ?? null,
            subject: m_dict["subject"] ?? null,
            visibility: "board",
          });
          if (m_dict["priority"] !== "low") {
            append_spool(opts.session_id, build_wake_record(m_dict, "board"), root, { conn: c });
          }
        }
      }

      // Release dead master's own leases (live worker leases stay intact).
      if (!current_alive) {
        run_stmt(c, "DELETE FROM leases WHERE project = ? AND holder_session_id = ?", [
          proj,
          old_holder,
        ]);
      }
    }

    const active_leases: Dict[] = fetch_all(
      c,
      "SELECT id, kind, pattern, holder_session_id, leased_until " +
        "FROM leases WHERE project = ? ORDER BY kind, pattern",
      [proj],
    ).map((r: Row): Dict => to_dict(r) ?? {});
    const active_worktrees: Dict[] = fetch_all(
      c,
      "SELECT id, name, mode, path, branch_name, owner_session_id " +
        "FROM worktrees WHERE project = ? AND status = 'active' ORDER BY created_at ASC",
      [proj],
    ).map((r: Row): Dict => to_dict(r) ?? {});
    const swarm_summary: Dict | null = _collect_swarm_summary_tx(c, proj);

    const notified: string[] = _broadcast_leader_changed(c, {
      project: proj,
      old_holder,
      new_holder: opts.session_id,
      new_epoch,
      reason,
      checkpoint_path:
        typeof current["checkpoint_path"] === "string" ? current["checkpoint_path"] : null,
      ts,
      root,
    });

    record_audit(
      c,
      proj,
      "leader.takeover",
      opts.session_id,
      `Master failover for ${proj}: ${old_holder} -> ${opts.session_id} ` +
        `(epoch ${old_epoch}->${new_epoch}, reason=${reason}, adopted=${adopted.length})`,
      {
        old_holder,
        new_holder: opts.session_id,
        old_epoch,
        new_epoch,
        reason,
        adopted_count: adopted.length,
      },
      ts,
    );

    return {
      claimed: true,
      takeover: true,
      renewed: false,
      project: proj,
      holder_session_id: opts.session_id,
      previous_holder: old_holder,
      previous_reason: reason,
      epoch: new_epoch,
      leased_until,
      checkpoint_path: current["checkpoint_path"] ?? null,
      checkpoint_summary: current["checkpoint_summary"] ?? null,
      adopted_messages: adopted,
      active_worker_leases: active_leases,
      active_worktrees,
      swarm_summary,
      notified_sessions: notified,
    };
  });
}

export function checkpoint_leader(conn: DbConn, opts: CheckpointLeaderOptions): Dict {
  const proj: string = normalize_project(opts.project);
  const ts: number = now_ts(opts.now);
  const summary: string | null = opts.summary ?? null;
  if (summary !== null && Buffer.byteLength(summary, "utf8") > CHECKPOINT_SUMMARY_LIMIT_BYTES) {
    throw new Error(`Checkpoint summary exceeds ${CHECKPOINT_SUMMARY_LIMIT_BYTES} bytes`);
  }
  const ledger_path: string | null = opts.ledger_path ?? null;
  const resolved_ledger: string | null = ledger_path ? resolve_path(ledger_path) : null;

  return with_tx(conn, (c: DbConn): Dict => {
    reap_stale(c, ts);
    const current: Dict | null = _leader_status_row(c, proj, ts);
    if (current === null || py_str(current["holder_session_id"]) !== opts.session_id) {
      throw new Error(`Session ${py_repr(opts.session_id)} is not the current master of ${py_repr(proj)}`);
    }
    const epoch: number | null = opts.epoch ?? null;
    const current_epoch: number = int_val(current["epoch"]);
    if (epoch !== null && current_epoch !== epoch) {
      throw new StaleEpochError(proj, epoch, current_epoch, py_str(current["holder_session_id"]));
    }
    run_stmt(
      c,
      "UPDATE project_leaders SET " +
        "checkpoint_path = COALESCE(?, checkpoint_path), " +
        "checkpoint_summary = COALESCE(?, checkpoint_summary), " +
        "updated_at = ? WHERE project = ? AND holder_session_id = ?",
      [resolved_ledger, summary, ts, proj, opts.session_id],
    );
    record_audit(
      c,
      proj,
      "leader.checkpoint",
      opts.session_id,
      `Checkpoint updated by ${opts.session_id} (epoch=${py_str(current["epoch"])})`,
      { checkpoint_path: resolved_ledger },
      ts,
    );
    return _leader_status_row(c, proj, ts) ?? {};
  });
}

export function release_leader(conn: DbConn, opts: ReleaseLeaderOptions): boolean {
  const proj: string = normalize_project(opts.project);
  const ts: number = now_ts(opts.now);
  return with_tx(conn, (c: DbConn): boolean => {
    const deleted: number = run_stmt(
      c,
      "DELETE FROM project_leaders WHERE project = ? AND holder_session_id = ?",
      [proj, opts.session_id],
    );
    if (deleted) {
      record_audit(
        c,
        proj,
        "leader.released",
        opts.session_id,
        `${opts.session_id} voluntarily stepped down as master of ${proj}`,
        {},
        ts,
      );
      return true;
    }
    return false;
  });
}

export function renew_leader_if_held(conn: DbConn, opts: RenewLeaderIfHeldOptions): number {
  /** Renew any project_leaders lease currently held by `session_id` (inside caller's tx). */
  const ts: number = now_ts(opts.now);
  const ttl: number = opts.ttl ?? DEFAULT_LEADER_TTL;
  return run_stmt(
    conn,
    "UPDATE project_leaders SET leased_until = ?, updated_at = ? WHERE holder_session_id = ?",
    [ts + ttl, ts, opts.session_id],
  );
}
