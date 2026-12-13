/**
 * Per-project Swarm Ledger: swarm runs, workstream slice lifecycle, and Verifier Gate.
 *
 * TypeScript port of `src/agent_bus/ledger.py` (schema v14, incl. v13
 * `usage_events` rollup and v14 `depends_on` cycle checks). Public names,
 * option fields, error messages, and return shapes mirror the Python module
 * 1:1 (snake_case); Python keyword-only arguments become a single options
 * object. Python `ValueError` becomes a plain `Error` with the same message.
 *
 * Sibling-module contracts assumed from the Python names (parallel slices
 * mirror them; all adaptation is concentrated in the helpers below so an
 * integrator only has to touch one spot per sibling):
 * - `./db.ts`: `gen_id(prefix)`, `record_audit(conn, project, event_type,
 *   actor, summary, details, ts)`, `row_to_dict(row | null) -> row | null`,
 *   and `immediate_tx(conn, fn)` in callback form (the TS analogue of the
 *   Python context manager; commits after `fn` returns, rolls back and
 *   rethrows on error — see `with_tx`).
 * - Connection objects are `node:sqlite` `DatabaseSync`; statements run via
 *   `prepare(sql).get/all/run` through `fetch_one`/`fetch_all`/`run_stmt`.
 * - `ALLOWED_SWARM_TASK_STATES` is defined here (cf. `__init__.py`); the
 *   landed `cli.ts`/`messaging.ts` slices carry their own copies pending a
 *   shared constants module.
 * - `./identity.ts`: `validate_alias(alias) -> string | null` (throws on a
 *   malformed alias), `model_vendor(model | null) -> string | null`.
 * - `./paths.ts`: `normalize_project(project) -> string` (throws on a bad
 *   slug), `detect_project() -> string`. `root` options are path strings.
 * - `./context_packs.ts`: `create_context_pack(conn, {...}) -> dict` with `id`.
 * - `./spool.ts`: `append_spool(session_id, record, root, { conn })`,
 *   `build_wake_record(msg, target_type)`,
 *   `emit_spool_notifications(conn, msg, target_type, target_info, root)`.
 */

import { Buffer } from "node:buffer";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";

import { create_context_pack } from "./context_packs.ts";
import { gen_id, immediate_tx, record_audit, row_to_dict } from "./db.ts";
import { model_vendor, validate_alias } from "./identity.ts";
import { detect_project, normalize_project } from "./paths.ts";
import { append_spool, build_wake_record, emit_spool_notifications } from "./spool.ts";

// Test seam mirroring the Python module attribute that tests patch
// (`mock.patch.object(ledger, "gen_id", ...)`); production add_task goes
// through this holder so the self-dependency guard stays testable under ESM.
export const _genIdHook: { fn: typeof gen_id } = { fn: gen_id };

/** Swarm task states (Python `agent_bus.ALLOWED_SWARM_TASK_STATES`). */
export const ALLOWED_SWARM_TASK_STATES: readonly string[] = [
  "pending",
  "working",
  "in_review",
  "waiting_on_peer",
  "blocked",
  "done",
  "failed",
  "cancelled",
];

/** SQLite connection (Python `sqlite3.Connection` analogue). */
export type DbConn = DatabaseSync;

/** Bindable SQL parameter (mirrors the values `sqlite3` accepts). */
export type SqlParam = string | number | bigint | null | Uint8Array;

/** One result row as returned by `node:sqlite` (Python `sqlite3.Row` analogue). */
export type Row = Record<string, SQLOutputValue>;

/** Python `dict[str, Any]` return shape used throughout this module. */
export type LedgerDict = Record<string, unknown>;

/** Per-workstream counters inside a rollup (Python `_compute_rollup`). */
export interface WorkstreamRollup {
  total: number;
  done: number;
  blocked: number;
  in_review: number;
}

/** Aggregate task counts for an active run (Python `_compute_rollup` result). */
export interface Rollup {
  total: number;
  active_total: number;
  done: number;
  working: number;
  pending: number;
  in_review: number;
  waiting_on_peer: number;
  blocked: number;
  failed: number;
  cancelled: number;
  by_workstream: Record<string, WorkstreamRollup>;
}

/** One child session with a parent but no usage row (Python `unknown_spawns` entry). */
export interface UnknownSpawn {
  session_id: string;
  parent_session_id: string;
  project: string;
}

/** Dual-metric rollup over `usage_events` (Python `usage_summary` result). */
export interface UsageSummary {
  project: string | null;
  session_id: string | null;
  parent_session_id: string | null;
  reports: number;
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
  events: number;
  fresh_output: number;
  cost_usd: number;
  turns: number;
  unknown_spawns: UnknownSpawn[];
}

export interface InitSwarmOptions {
  project?: string | null | undefined;
  title: string;
  goal?: string | null | undefined;
  verifier_target?: string | null | undefined;
  created_by: string;
  request_text?: string | null | undefined;
  independent_verify?: boolean | null | undefined;
  now?: number | null | undefined;
  root?: string | null | undefined;
}

export interface UpdateSwarmTitleOptions {
  project?: string | null | undefined;
  title?: string | null | undefined;
  goal?: string | null | undefined;
  verifier_target?: string | null | undefined;
  actor_session: string;
  now?: number | null | undefined;
}

export interface CloseSwarmOptions {
  project?: string | null | undefined;
  actor_session: string;
  now?: number | null | undefined;
}

export interface GetSwarmStatusOptions {
  project?: string | null | undefined;
}

export interface AddTaskOptions {
  project?: string | null | undefined;
  title: string;
  workstream?: string | null | undefined;
  owner_ref?: string | null | undefined;
  verifier_target?: string | null | undefined;
  linked_message_id?: string | null | undefined;
  worktree_name?: string | null | undefined;
  context_pack_id?: string | null | undefined;
  artifact_path?: string | null | undefined;
  depends_on?: Iterable<string> | null | undefined;
  actor_session?: string | null | undefined;
  now?: number | null | undefined;
}

export interface UpdateTaskOptions {
  task_id: string;
  state?: string | null | undefined;
  owner_ref?: string | null | undefined;
  waited_on_ref?: string | null | undefined;
  workstream?: string | null | undefined;
  artifact_path?: string | null | undefined;
  notes?: string | null | undefined;
  actor_session?: string | null | undefined;
  now?: number | null | undefined;
}

export interface VerifyTaskOptions {
  task_id: string;
  approve: boolean;
  reason?: string | null | undefined;
  actor_session: string;
  now?: number | null | undefined;
  root?: string | null | undefined;
}

export interface ListTasksOptions {
  project?: string | null | undefined;
  state?: string | null | undefined;
  workstream?: string | null | undefined;
}

export interface SyncTasksOnFanoutOptions {
  project: string;
  subject: string;
  slices: LedgerDict[];
  verifier_target: string | null;
  context_pack_id: string | null;
  ts: number;
}

export interface SyncTaskOnClaimOptions {
  message_id: string;
  claimer_session: string;
  worktree_name: string | null;
  context_pack_id: string | null;
  ts: number;
}

export interface SyncTaskOnReplyOptions {
  parent_msg: LedgerDict;
  kind: string;
  responder: string;
  body: string;
  artifacts: string[];
  ts: number;
  root?: string | null | undefined;
}

export interface SyncTasksOnCancelOptions {
  message_ids: string[];
  ts: number;
}

export interface PlanWaveReviewOptions {
  wave: LedgerDict;
  verifier: string | null;
  independent: boolean;
}

export interface CreateWaveReviewTaskOptions {
  wave: LedgerDict;
  master: string;
  verifier: string;
  vendors: string | null;
  independent: boolean;
  ts: number;
  root?: string | null | undefined;
}

export interface UsageSummaryOptions {
  session_id?: string | null | undefined;
  parent_session_id?: string | null | undefined;
  project?: string | null | undefined;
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

function run_stmt(conn: DbConn, sql: string, params: readonly SqlParam[] = []): void {
  conn.prepare(sql).run(...params);
}

function to_dict(row: Row | undefined | null): Row | null {
  if (row === undefined || row === null) {
    return null;
  }
  return row_to_dict(row) as Row | null;
}

/**
 * Run `fn` inside a `BEGIN IMMEDIATE` transaction (Python `immediate_tx`).
 * `./db.ts` exposes the callback form returning void (commit on return,
 * rollback + rethrow on error, post-commit hooks fired after commit), so the
 * callback's value is captured here.
 */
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
  return null; // BLOB columns never occur on the swarm tables.
}

/** Python truthiness of a column value (NULL/0/"" are false). */
function truthy_col(row: Row, key: string): boolean {
  const value: SQLOutputValue | undefined = row[key];
  return value !== undefined && value !== null && value !== 0 && value !== "";
}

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

/** Python `int(value or 0)` for aggregate columns. */
function int_val(value: unknown): number {
  if (value === null || value === undefined) {
    return 0;
  }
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

/** Python `float(value or 0.0)` for aggregate columns. */
function float_val(value: unknown): number {
  if (value === null || value === undefined) {
    return 0;
  }
  if (typeof value === "number") {
    return value;
  }
  if (typeof value === "bigint") {
    return Number(value);
  }
  if (typeof value === "string") {
    const parsed: number = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

/** Coerce an untyped dict value into a bindable SQL parameter. */
function sql_param(value: unknown): SqlParam {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === "string" || typeof value === "number" || typeof value === "bigint") {
    return value;
  }
  if (value instanceof Uint8Array) {
    return value;
  }
  return String(value);
}

function now_ts(now: number | null | undefined): number {
  return now === null || now === undefined ? Math.floor(Date.now() / 1000) : now;
}

function utf8_len(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

// ---------------------------------------------------------------------------
// Session helpers
// ---------------------------------------------------------------------------

export function _resolve_session_ref(conn: DbConn, project: string, ref: string | null): string | null {
  if (ref === null) {
    return null;
  }
  const raw: string = ref.trim();
  if (!raw) {
    return null;
  }
  if (raw.startsWith("@")) {
    const alias: string | null = validate_alias(raw);
    if (!alias) {
      throw new Error(`Invalid alias reference: ${py_repr(ref)}`);
    }
    const row: Row | undefined = fetch_one(
      conn,
      "SELECT session_id FROM sessions WHERE project = ? AND alias = ? " +
        "AND status != 'offline' ORDER BY last_seen DESC LIMIT 1",
      [project, alias],
    );
    if (row === undefined) {
      throw new Error(`Unknown session alias @${alias} in project ${py_repr(project)}`);
    }
    return py_str(row["session_id"]);
  }
  return raw;
}

export function _is_human(session_id: string | null | undefined): boolean {
  // Python: bool(session_id) and str(session_id).startswith("human:")
  return session_id !== null && session_id !== undefined && session_id.startsWith("human:");
}

export function _session_vendor(conn: DbConn, session_id: string): string | null {
  const row: Row | undefined = fetch_one(conn, "SELECT model FROM sessions WHERE session_id = ?", [
    session_id,
  ]);
  return row === undefined ? null : model_vendor(str_col(row, "model"));
}

export function _run_is_independent(conn: DbConn, run_id: string): boolean {
  const row: Row | undefined = fetch_one(
    conn,
    "SELECT independent_verify FROM swarm_runs WHERE id = ?",
    [run_id],
  );
  return row !== undefined && truthy_col(row, "independent_verify");
}

export function _independent_of_vendor(
  conn: DbConn,
  implementer_vendor: string | null,
  session_id: string,
): boolean {
  const reviewer_vendor: string | null = _session_vendor(conn, session_id);
  // implementer_vendor is a comma-joined vendor set (1 element for ordinary slices; many for wave reviews).
  // Python: bool(implementer_vendor) and reviewer is not None and reviewer not in split(...)
  return (
    implementer_vendor !== null &&
    implementer_vendor !== "" &&
    reviewer_vendor !== null &&
    !implementer_vendor.split(",").includes(reviewer_vendor)
  );
}

/** Shared claim rule: reviews on independent runs need a vendor-independent claimer. */
export function review_claimable(conn: DbConn, msg_id: string, session_id: string): boolean {
  const row: Row | undefined = fetch_one(
    conn,
    "SELECT t.implementer_vendor FROM swarm_tasks t JOIN swarm_runs r ON r.id = t.run_id " +
      "WHERE t.review_msg_id = ? AND r.independent_verify = 1 LIMIT 1",
    [msg_id],
  );
  return (
    row === undefined || _independent_of_vendor(conn, str_col(row, "implementer_vendor"), session_id)
  );
}

/** True when the message is the open review of a slice on an independent-verify run. */
export function is_review_message(conn: DbConn, msg_id: string): boolean {
  return (
    fetch_one(
      conn,
      "SELECT 1 FROM swarm_tasks t JOIN swarm_runs r ON r.id = t.run_id " +
        "WHERE t.review_msg_id = ? AND r.independent_verify = 1 LIMIT 1",
      [msg_id],
    ) !== undefined
  );
}

export function active_request_pack(conn: DbConn, project: string): string | null {
  const run: Row | undefined = _get_active_run_row(conn, project);
  return run !== undefined && truthy_col(run, "request_pack_id")
    ? py_str(run["request_pack_id"])
    : null;
}

export function _require_queue_verifier(verifier: string | null | undefined): void {
  // Direct/@alias reviews are never claimed, so they could never be ruled on independently.
  if (!verifier || !verifier.startsWith("queue:")) {
    throw new Error(
      "--independent-verify requires a Role Queue verifier (--verifier queue:<harness|any>/<role>)",
    );
  }
}

// ---------------------------------------------------------------------------
// Rollup / run rows
// ---------------------------------------------------------------------------

export function _compute_rollup(tasks: readonly LedgerDict[]): Rollup {
  const counts: Record<string, number> = {};
  for (const st of ALLOWED_SWARM_TASK_STATES) {
    counts[st] = 0;
  }
  const by_workstream: Record<string, WorkstreamRollup> = {};
  for (const t of tasks) {
    const st: string = py_str(t["state"]);
    counts[st] = (counts[st] ?? 0) + 1;
    const wb: unknown = t["workstream"];
    const ws: string = wb ? py_str(wb) : "default";
    const existing: WorkstreamRollup | undefined = by_workstream[ws];
    const ws_map: WorkstreamRollup =
      existing ?? { total: 0, done: 0, blocked: 0, in_review: 0 };
    by_workstream[ws] = ws_map;
    ws_map.total += 1;
    if (st === "done") {
      ws_map.done += 1;
    } else if (st === "blocked" || st === "failed") {
      ws_map.blocked += 1;
    } else if (st === "in_review") {
      ws_map.in_review += 1;
    }
  }
  const active_total: number = tasks.length - (counts["cancelled"] ?? 0);
  return {
    total: tasks.length,
    active_total,
    done: counts["done"] ?? 0,
    working: counts["working"] ?? 0,
    pending: counts["pending"] ?? 0,
    in_review: counts["in_review"] ?? 0,
    waiting_on_peer: counts["waiting_on_peer"] ?? 0,
    blocked: counts["blocked"] ?? 0,
    failed: counts["failed"] ?? 0,
    cancelled: counts["cancelled"] ?? 0,
    by_workstream,
  };
}

export function _get_active_run_row(conn: DbConn, project: string): Row | undefined {
  return fetch_one(conn, "SELECT * FROM swarm_runs WHERE project = ? AND status = 'active' LIMIT 1", [
    project,
  ]);
}

// ---------------------------------------------------------------------------
// Swarm run lifecycle
// ---------------------------------------------------------------------------

export function init_swarm(conn: DbConn, opts: InitSwarmOptions): LedgerDict {
  const proj: string = opts.project ? normalize_project(opts.project) : detect_project();
  const clean_title: string = opts.title.trim();
  if (!clean_title) {
    throw new Error("Swarm title cannot be empty");
  }
  const ts: number = now_ts(opts.now);
  const clean_verifier: string | null = opts.verifier_target ? opts.verifier_target.trim() : null;
  const independent: boolean = Boolean(opts.independent_verify);
  if (independent) {
    _require_queue_verifier(clean_verifier);
  }

  with_tx(conn, (c: DbConn): void => {
    const existing: Row | undefined = _get_active_run_row(c, proj);
    if (existing !== undefined) {
      throw new Error(
        `Project ${py_repr(proj)} already has active swarm run ${py_str(existing["id"])} ` +
          `(${py_repr(py_str(existing["title"]))}). Close it first with \`agent-bus swarm close\`.`,
      );
    }
    let request_pack_id: string | null = null;
    if (opts.request_text !== null && opts.request_text !== undefined) {
      const pack: LedgerDict = create_context_pack(c, {
        creator_session: opts.created_by,
        name: "original-request",
        summary: opts.request_text,
        project: proj,
        now: ts,
        root: opts.root ?? null,
      });
      request_pack_id = py_str(pack["id"]);
    }
    const ldr: Row | undefined = fetch_one(
      c,
      "SELECT epoch FROM project_leaders WHERE project = ?",
      [proj],
    );
    const leader_epoch: number | null = ldr === undefined ? null : int_val(ldr["epoch"]);
    const run_id: string = gen_id("swm");
    run_stmt(
      c,
      "INSERT INTO swarm_runs(id, project, title, goal, verifier_target, leader_epoch, " +
        "request_pack_id, independent_verify, status, created_by, created_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)",
      [
        run_id,
        proj,
        clean_title,
        (opts.goal ?? "").trim(),
        clean_verifier,
        leader_epoch,
        request_pack_id,
        independent ? 1 : 0,
        opts.created_by,
        ts,
      ],
    );
    record_audit(
      c,
      proj,
      "swarm.initialized",
      opts.created_by,
      `Swarm initialized: ${clean_title}`,
      {
        run_id,
        verifier_target: clean_verifier,
        request_pack_id,
        independent_verify: independent,
      },
      ts,
    );
  });
  return get_swarm_status(conn, { project: proj }) ?? {};
}

export function update_swarm_title(conn: DbConn, opts: UpdateSwarmTitleOptions): LedgerDict {
  const proj: string = opts.project ? normalize_project(opts.project) : detect_project();
  const ts: number = now_ts(opts.now);
  with_tx(conn, (c: DbConn): void => {
    const run: Row | undefined = _get_active_run_row(c, proj);
    if (run === undefined) {
      throw new Error(`No active swarm run in project ${py_repr(proj)}`);
    }
    if (
      truthy_col(run, "independent_verify") &&
      opts.verifier_target !== null &&
      opts.verifier_target !== undefined
    ) {
      _require_queue_verifier(opts.verifier_target.trim());
    }
    run_stmt(
      c,
      "UPDATE swarm_runs SET " +
        "title = COALESCE(?, title), " +
        "goal = COALESCE(?, goal), " +
        "verifier_target = COALESCE(?, verifier_target) " +
        "WHERE id = ?",
      [
        opts.title ? opts.title.trim() : null,
        opts.goal !== null && opts.goal !== undefined ? opts.goal.trim() : null,
        opts.verifier_target !== null && opts.verifier_target !== undefined
          ? opts.verifier_target.trim()
          : null,
        py_str(run["id"]),
      ],
    );
    record_audit(c, proj, "swarm.updated", opts.actor_session, `Swarm updated in ${proj}`, {
      run_id: py_str(run["id"]),
    }, ts);
  });
  return get_swarm_status(conn, { project: proj }) ?? {};
}

export function close_swarm(conn: DbConn, opts: CloseSwarmOptions): LedgerDict {
  const proj: string = opts.project ? normalize_project(opts.project) : detect_project();
  const ts: number = now_ts(opts.now);
  const closed: LedgerDict = with_tx(conn, (c: DbConn): LedgerDict => {
    const run: Row | undefined = _get_active_run_row(c, proj);
    if (run === undefined) {
      throw new Error(`No active swarm run in project ${py_repr(proj)}`);
    }
    run_stmt(c, "UPDATE swarm_runs SET status = 'closed', closed_at = ? WHERE id = ?", [
      ts,
      py_str(run["id"]),
    ]);
    record_audit(
      c,
      proj,
      "swarm.closed",
      opts.actor_session,
      `Swarm closed: ${py_str(run["title"])}`,
      { run_id: py_str(run["id"]) },
      ts,
    );
    return to_dict(fetch_one(c, "SELECT * FROM swarm_runs WHERE id = ?", [py_str(run["id"])])) ?? {};
  });
  return closed;
}

// ---------------------------------------------------------------------------
// depends_on (v14)
// ---------------------------------------------------------------------------

export function _parse_depends_on(raw: unknown): string[] {
  if (raw === null || raw === undefined) {
    return [];
  }
  let parsed: unknown;
  try {
    if (typeof raw !== "string") {
      throw new Error("depends_on_json is not a string");
    }
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new Error(`malformed depends_on_json: ${py_repr(raw)}`);
  }
  if (
    !Array.isArray(parsed) ||
    !parsed.every((item: unknown): boolean => typeof item === "string")
  ) {
    throw new Error(
      `malformed depends_on_json (expected a JSON array of strings): ${py_repr(raw)}`,
    );
  }
  return [...(parsed as string[])];
}

export function _surface_depends_on(task: LedgerDict): LedgerDict {
  try {
    task["depends_on"] = _parse_depends_on(task["depends_on_json"] ?? null);
  } catch {
    task["depends_on"] = [];
    task["depends_on_error"] = py_str(task["id"]);
  }
  return task;
}

export function _assert_no_dep_cycle(
  graph: ReadonlyMap<string, readonly string[]>,
  seeds: Iterable<string>,
): void {
  const color: Map<string, number> = new Map(); // absent/0=white, 1=gray (on stack), 2=black (finished)
  interface Frame {
    node: string;
    edges: IterableIterator<string>;
  }
  for (const seed of seeds) {
    if ((color.get(seed) ?? 0) !== 0) {
      continue;
    }
    color.set(seed, 1);
    const stack: Frame[] = [{ node: seed, edges: (graph.get(seed) ?? []).values() }];
    while (stack.length > 0) {
      const top: Frame | undefined = stack[stack.length - 1];
      if (top === undefined) {
        break;
      }
      let descended: boolean = false;
      for (const nxt of top.edges) {
        const state: number = color.get(nxt) ?? 0;
        if (state === 1) {
          throw new Error(`Swarm task dependency cycle detected at task ${nxt}`);
        }
        if (state === 0) {
          color.set(nxt, 1);
          stack.push({ node: nxt, edges: (graph.get(nxt) ?? []).values() });
          descended = true;
          break;
        }
      }
      if (!descended) {
        color.set(top.node, 2);
        stack.pop();
      }
    }
  }
}

export function get_swarm_status(conn: DbConn, opts: GetSwarmStatusOptions = {}): LedgerDict | null {
  const proj: string = opts.project ? normalize_project(opts.project) : detect_project();
  const run: Row | undefined = _get_active_run_row(conn, proj);
  if (run === undefined) {
    return null;
  }
  const rows: Row[] = fetch_all(conn, "SELECT * FROM swarm_tasks WHERE run_id = ? ORDER BY created_at ASC", [
    py_str(run["id"]),
  ]);
  const tasks: LedgerDict[] = rows.map(
    (r: Row): LedgerDict => _surface_depends_on((to_dict(r) ?? {}) as LedgerDict),
  );
  const run_dict: LedgerDict = (to_dict(run) ?? {}) as LedgerDict;
  run_dict["summary"] = _compute_rollup(tasks);
  run_dict["tasks"] = tasks;
  return run_dict;
}

// ---------------------------------------------------------------------------
// Task lifecycle
// ---------------------------------------------------------------------------

export function add_task(conn: DbConn, opts: AddTaskOptions): LedgerDict {
  const proj: string = opts.project ? normalize_project(opts.project) : detect_project();
  const clean_title: string = opts.title.trim();
  if (!clean_title) {
    throw new Error("Task title cannot be empty");
  }
  const ts: number = now_ts(opts.now);
  const workstream_arg: string = opts.workstream ?? "default";

  return with_tx(conn, (c: DbConn): LedgerDict => {
    const run: Row | undefined = _get_active_run_row(c, proj);
    if (run === undefined) {
      throw new Error(
        `No active swarm run in project ${py_repr(proj)}. Run \`agent-bus swarm init\` first.`,
      );
    }
    const run_id: string = py_str(run["id"]);
    const task_id: string = _genIdHook.fn("tsk");
    const deps: string[] = [];
    for (const dep of opts.depends_on ?? []) {
      const clean_dep: string = (typeof dep === "string" ? dep : String(dep)).trim();
      if (clean_dep && !deps.includes(clean_dep)) {
        deps.push(clean_dep);
      }
    }
    if (deps.includes(task_id)) {
      throw new Error(`Swarm task cannot depend on itself: ${task_id}`);
    }
    for (const dep of deps) {
      const dep_row: Row | undefined = fetch_one(c, "SELECT run_id FROM swarm_tasks WHERE id = ?", [
        dep,
      ]);
      if (dep_row === undefined || py_str(dep_row["run_id"]) !== run_id) {
        throw new Error(`Unknown dependency ${py_repr(dep)} in active swarm run ${run_id}`);
      }
    }
    if (deps.length > 0) {
      const graph: Map<string, string[]> = new Map();
      const grows: Row[] = fetch_all(
        c,
        "SELECT id, depends_on_json FROM swarm_tasks WHERE run_id = ?",
        [run_id],
      );
      for (const grow of grows) {
        try {
          graph.set(py_str(grow["id"]), _parse_depends_on(grow["depends_on_json"] ?? null));
        } catch (err: unknown) {
          const detail: string = err instanceof Error ? err.message : String(err);
          throw new Error(
            `Malformed depends_on_json on swarm task ${py_str(grow["id"])}: ${detail}`,
          );
        }
      }
      graph.set(task_id, deps);
      _assert_no_dep_cycle(graph, deps);
    }
    const owner: string | null = _resolve_session_ref(c, proj, opts.owner_ref ?? null);
    const eff_verifier: string | null = opts.verifier_target
      ? opts.verifier_target.trim()
      : truthy_col(run, "verifier_target")
        ? py_str(run["verifier_target"])
        : null;
    const stored_workstream: string = workstream_arg.trim() || "default";
    run_stmt(
      c,
      "INSERT INTO swarm_tasks(id, run_id, project, workstream, title, state, " +
        "owner_session_id, verifier_target, linked_message_id, worktree_name, " +
        "context_pack_id, artifact_path, depends_on_json, created_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [
        task_id,
        run_id,
        proj,
        stored_workstream,
        clean_title,
        owner,
        eff_verifier,
        opts.linked_message_id ?? null,
        opts.worktree_name ?? null,
        opts.context_pack_id ?? null,
        opts.artifact_path ?? null,
        JSON.stringify(deps),
        ts,
        ts,
      ],
    );
    record_audit(c, proj, "swarm.task_added", opts.actor_session ?? null, `Swarm task added: ${clean_title}`, {
      task_id,
      workstream: workstream_arg,
      depends_on: deps,
    }, ts);
    const row: Row | undefined = fetch_one(c, "SELECT * FROM swarm_tasks WHERE id = ?", [task_id]);
    return _surface_depends_on((to_dict(row) ?? {}) as LedgerDict);
  });
}

export function update_task(conn: DbConn, opts: UpdateTaskOptions): LedgerDict {
  const state: string | null = opts.state ?? null;
  if (state !== null && !ALLOWED_SWARM_TASK_STATES.includes(state)) {
    throw new Error(
      `Invalid swarm task state ${py_repr(state)}. Allowed: ${ALLOWED_SWARM_TASK_STATES.join(", ")}`,
    );
  }
  const ts: number = now_ts(opts.now);
  return with_tx(conn, (c: DbConn): LedgerDict => {
    const row: Row | undefined = fetch_one(c, "SELECT * FROM swarm_tasks WHERE id = ?", [
      opts.task_id.trim(),
    ]);
    if (row === undefined) {
      throw new Error(`Swarm task not found: ${opts.task_id}`);
    }
    const row_id: string = py_str(row["id"]);
    const skips_review: boolean =
      state === "done" ||
      (py_str(row["state"]) === "in_review" &&
        (state !== null || (opts.owner_ref !== null && opts.owner_ref !== undefined)));
    if (
      skips_review &&
      !_is_human(opts.actor_session ?? null) &&
      _run_is_independent(c, py_str(row["run_id"]))
    ) {
      throw new Error(
        `REVIEW_REQUIRED: slice ${row_id} is on an independent-verify run; ` +
          "only `agent-bus tasks verify` by an independent reviewer (or a human) may complete it",
      );
    }
    const proj: string = py_str(row["project"]);
    const owner: string | null =
      opts.owner_ref !== null && opts.owner_ref !== undefined
        ? _resolve_session_ref(c, proj, opts.owner_ref)
        : null;
    const waited: string | null =
      opts.waited_on_ref !== null && opts.waited_on_ref !== undefined
        ? _resolve_session_ref(c, proj, opts.waited_on_ref)
        : null;
    const clear_waited: boolean =
      state !== null &&
      state !== "waiting_on_peer" &&
      (opts.waited_on_ref === null || opts.waited_on_ref === undefined);
    run_stmt(
      c,
      "UPDATE swarm_tasks SET " +
        "state = COALESCE(?, state), " +
        "owner_session_id = COALESCE(?, owner_session_id), " +
        "waited_on_session_id = CASE WHEN ? THEN NULL ELSE COALESCE(?, waited_on_session_id) END, " +
        "workstream = COALESCE(?, workstream), " +
        "artifact_path = COALESCE(?, artifact_path), " +
        "notes = COALESCE(?, notes), " +
        "updated_at = ? WHERE id = ?",
      [
        state,
        owner,
        clear_waited ? 1 : 0,
        waited,
        opts.workstream ? opts.workstream.trim() : null,
        opts.artifact_path ?? null,
        opts.notes ?? null,
        ts,
        row_id,
      ],
    );
    const updated: Row | undefined = fetch_one(c, "SELECT * FROM swarm_tasks WHERE id = ?", [row_id]);
    return (to_dict(updated) ?? {}) as LedgerDict;
  });
}

export function verify_task(conn: DbConn, opts: VerifyTaskOptions): LedgerDict {
  const ts: number = now_ts(opts.now);
  const reason: string | null = opts.reason ?? null;
  return with_tx(conn, (c: DbConn): LedgerDict => {
    const row: Row | undefined = fetch_one(c, "SELECT * FROM swarm_tasks WHERE id = ?", [
      opts.task_id.trim(),
    ]);
    if (row === undefined) {
      throw new Error(`Swarm task not found: ${opts.task_id}`);
    }
    const row_state: string = py_str(row["state"]);
    if (row_state !== "in_review") {
      throw new Error(
        `Swarm task ${opts.task_id} is in state ${py_repr(row_state)}; expected 'in_review'`,
      );
    }
    const row_id: string = py_str(row["id"]);
    const proj: string = py_str(row["project"]);
    const review_id: string | null = str_col(row, "review_msg_id");
    if (!_is_human(opts.actor_session) && _run_is_independent(c, py_str(row["run_id"]))) {
      const rev: Row | undefined =
        review_id !== null
          ? fetch_one(c, "SELECT state, claimed_by FROM messages WHERE id = ?", [review_id])
          : undefined;
      // 'acked' too: the reviewer may have acked/replied to its claimed review before ruling.
      if (
        rev === undefined ||
        (py_str(rev["state"]) !== "claimed" && py_str(rev["state"]) !== "acked") ||
        py_str(rev["claimed_by"]) !== opts.actor_session
      ) {
        throw new Error(
          `NOT_REVIEW_CLAIMER: ${opts.actor_session} does not hold the review claim for ${row_id}; ` +
            "claim the review task first",
        );
      }
      if (!_independent_of_vendor(c, str_col(row, "implementer_vendor"), opts.actor_session)) {
        throw new Error(
          `NOT_INDEPENDENT: ${opts.actor_session} shares a model vendor with implementer ` +
            `${py_str(row["owner_session_id"])} (or a model is unknown)`,
        );
      }
    }
    const new_state: string = opts.approve ? "done" : "working";
    run_stmt(
      c,
      "UPDATE swarm_tasks SET state = ?, notes = COALESCE(?, notes), review_msg_id = NULL, " +
        "updated_at = ? WHERE id = ?",
      [new_state, reason, ts, row_id],
    );
    if (review_id !== null) {
      // Ack so liveness reaping cannot requeue a review that has already been ruled on.
      run_stmt(
        c,
        "UPDATE messages SET state = 'acked', acked_at = ? " +
          "WHERE id = ? AND state IN ('queued','claimed','delivered')",
        [ts, review_id],
      );
    }
    let notified_owner: string | null = null;
    if (!opts.approve && truthy_col(row, "owner_session_id")) {
      const owner_sid: string = py_str(row["owner_session_id"]);
      const mid: string = gen_id("msg");
      const tid: string = gen_id("thr");
      const subj: string = `Rework requested for ${py_str(row["title"])}`.slice(0, 160);
      const body: string = (
        `Verifier ${opts.actor_session} returned slice ${row_id} to working.\n` +
        `REASON: ${reason ? reason : "See verifier feedback."}`
      ).slice(0, 4096);
      run_stmt(
        c,
        "INSERT INTO messages(id, thread_id, reply_to, project, kind, priority, visibility, " +
          "from_session, to_target, resolved_to, subject, body, body_bytes, artifacts_json, " +
          "state, created_at, evidence_class) VALUES (?, ?, ?, ?, 'task.assign', 'urgent', 'direct', ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)",
        [
          mid,
          tid,
          str_col(row, "linked_message_id"),
          proj,
          opts.actor_session,
          owner_sid,
          owner_sid,
          subj,
          body,
          utf8_len(body),
          JSON.stringify(truthy_col(row, "artifact_path") ? [py_str(row["artifact_path"])] : []),
          ts,
          "attested",
        ],
      );
      const mrow: Row | null = to_dict(
        fetch_one(c, "SELECT * FROM messages WHERE id = ?", [mid]),
      );
      if (mrow !== null) {
        append_spool(owner_sid, build_wake_record(mrow, "direct"), opts.root ?? null, { conn: c });
        notified_owner = owner_sid;
      }
    }

    record_audit(
      c,
      proj,
      "swarm.task_verified",
      opts.actor_session,
      `Swarm task ${row_id} ${opts.approve ? "approved -> done" : "requeued -> working"}`,
      { task_id: row_id, approve: opts.approve, reason },
      ts,
    );
    const updated: LedgerDict =
      (to_dict(fetch_one(c, "SELECT * FROM swarm_tasks WHERE id = ?", [row_id])) ?? {}) as LedgerDict;
    if (notified_owner !== null) {
      updated["notified_owner"] = notified_owner;
    }
    return updated;
  });
}

export function list_tasks(conn: DbConn, opts: ListTasksOptions = {}): LedgerDict[] {
  const proj: string = opts.project ? normalize_project(opts.project) : detect_project();
  const run: Row | undefined = _get_active_run_row(conn, proj);
  if (run === undefined) {
    return [];
  }
  let sql: string = "SELECT * FROM swarm_tasks WHERE run_id = ?";
  const params: SqlParam[] = [py_str(run["id"])];
  if (opts.state) {
    sql += " AND state = ?";
    params.push(opts.state);
  }
  if (opts.workstream) {
    sql += " AND workstream = ?";
    params.push(opts.workstream);
  }
  sql += " ORDER BY created_at ASC";
  return fetch_all(conn, sql, params).map(
    (r: Row): LedgerDict => _surface_depends_on((to_dict(r) ?? {}) as LedgerDict),
  );
}

// ---------------------------------------------------------------------------
// Messaging sync hooks
// ---------------------------------------------------------------------------

/** Register swarm_tasks inside an open Fanout transaction if an active run exists. */
export function sync_tasks_on_fanout(conn: DbConn, opts: SyncTasksOnFanoutOptions): string[] {
  const run: Row | undefined = _get_active_run_row(conn, opts.project);
  if (run === undefined) {
    return [];
  }
  const eff_verifier: string | null = opts.verifier_target
    ? opts.verifier_target
    : truthy_col(run, "verifier_target")
      ? py_str(run["verifier_target"])
      : null;
  const run_id: string = py_str(run["id"]);
  const created: string[] = [];
  for (const sl of opts.slices) {
    const task_id: string = gen_id("tsk");
    const slice_target: unknown = sl["slice_target"];
    const slice_index: unknown = sl["slice_index"];
    const target: string = slice_target
      ? py_str(slice_target)
      : `slice-${slice_index === undefined ? "1" : py_str(slice_index)}`;
    run_stmt(
      conn,
      "INSERT INTO swarm_tasks(id, run_id, project, workstream, title, state, " +
        "owner_session_id, verifier_target, linked_message_id, context_pack_id, created_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)",
      [
        task_id,
        run_id,
        opts.project,
        target,
        `${opts.subject}: ${target}`,
        sql_param(sl["resolved_to"] ?? null),
        eff_verifier,
        sql_param(sl["id"] ?? null),
        opts.context_pack_id,
        opts.ts,
        opts.ts,
      ],
    );
    created.push(task_id);
  }
  return created;
}

export function sync_task_on_claim(conn: DbConn, opts: SyncTaskOnClaimOptions): void {
  run_stmt(
    conn,
    "UPDATE swarm_tasks SET state = 'working', owner_session_id = ?, " +
      "worktree_name = COALESCE(?, worktree_name), " +
      "context_pack_id = COALESCE(?, context_pack_id), " +
      "updated_at = ? " +
      "WHERE linked_message_id = ? AND state IN ('pending','waiting_on_peer','blocked')",
    [opts.claimer_session, opts.worktree_name, opts.context_pack_id, opts.ts, opts.message_id],
  );
}

export interface EnqueueReviewMessageOptions {
  msg_id: string;
  thread_id: string;
  reply_to: string | null;
  project: string;
  sender: string;
  verifier: string;
  context_pack_id: string | null;
  subject: string;
  body: string;
  artifacts: string[];
  ts: number;
  root: string | null;
}

/** Insert a review task.assign to the verifier (alias/direct/queue) and wake it. */
export function _enqueue_review_message(conn: DbConn, opts: EnqueueReviewMessageOptions): void {
  let resolved: string | null = null;
  if (opts.verifier.startsWith("@")) {
    const alias: string | null = validate_alias(opts.verifier);
    if (alias !== null) {
      const v_sess: Row | undefined = fetch_one(
        conn,
        "SELECT session_id FROM sessions WHERE project = ? AND alias = ? " +
          "AND status != 'offline' ORDER BY last_seen DESC LIMIT 1",
        [opts.project, alias],
      );
      if (v_sess !== undefined) {
        resolved = py_str(v_sess["session_id"]);
      }
    }
  } else if (opts.verifier.includes(":") && !opts.verifier.startsWith("queue:")) {
    resolved = opts.verifier;
  }
  run_stmt(
    conn,
    "INSERT INTO messages(id, thread_id, reply_to, project, kind, priority, visibility, " +
      "from_session, to_target, resolved_to, context_pack_id, subject, body, body_bytes, " +
      "artifacts_json, state, created_at, evidence_class) " +
      "VALUES (?, ?, ?, ?, 'task.assign', 'normal', 'direct', ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)",
    [
      opts.msg_id,
      opts.thread_id,
      opts.reply_to,
      opts.project,
      opts.sender,
      opts.verifier,
      resolved,
      opts.context_pack_id,
      opts.subject,
      opts.body,
      utf8_len(opts.body),
      JSON.stringify(opts.artifacts),
      opts.ts,
      "attested",
    ],
  );
  const v_msg: Row | null = to_dict(
    fetch_one(conn, "SELECT * FROM messages WHERE id = ?", [opts.msg_id]),
  );
  if (v_msg === null) {
    return;
  }
  if (resolved !== null) {
    append_spool(resolved, build_wake_record(v_msg, "direct"), opts.root, { conn });
  } else if (opts.verifier.startsWith("queue:")) {
    const qrest: string = opts.verifier.slice(opts.verifier.indexOf(":") + 1);
    const slash: number = qrest.indexOf("/");
    if (slash < 0) {
      throw new Error("not enough values to unpack (expected 2, got 1)");
    }
    const qh: string = qrest.slice(0, slash);
    const qr: string = qrest.slice(slash + 1);
    emit_spool_notifications(
      conn,
      v_msg,
      "queue",
      { harness: qh, role: qr, canonical: opts.verifier },
      opts.root,
    );
  }
}

export function sync_task_on_reply(conn: DbConn, opts: SyncTaskOnReplyOptions): LedgerDict | null {
  const parent_msg: LedgerDict = opts.parent_msg;
  const parent_id: string = py_str(parent_msg["id"]);
  let row: Row | undefined = fetch_one(
    conn,
    "SELECT * FROM swarm_tasks WHERE linked_message_id = ? LIMIT 1",
    [parent_id],
  );
  if (
    row !== undefined &&
    (!["pending", "working", "blocked", "waiting_on_peer"].includes(py_str(row["state"])) ||
      (truthy_col(row, "owner_session_id") && py_str(row["owner_session_id"]) !== opts.responder))
  ) {
    return null; // only the slice's owner may submit while it is open; never hijack review/done
  }
  if (row === undefined && parent_msg["reply_to"]) {
    // Owner answering the Verifier's rework message (reply_to = slice's linked message).
    row = fetch_one(
      conn,
      "SELECT * FROM swarm_tasks WHERE linked_message_id = ? AND state = 'working' " +
        "AND owner_session_id = ? ORDER BY created_at DESC LIMIT 1",
      [py_str(parent_msg["reply_to"]), opts.responder],
    );
  }
  if (row === undefined) {
    return null;
  }
  const row_id: string = py_str(row["id"]);
  const first_artifact: string | undefined = opts.artifacts[0];
  const art_path: string | null =
    opts.artifacts.length > 0 && first_artifact !== undefined
      ? first_artifact
      : str_col(row, "artifact_path");
  if (opts.kind === "blocker") {
    run_stmt(conn, "UPDATE swarm_tasks SET state = 'blocked', artifact_path = ?, updated_at = ? WHERE id = ?", [
      art_path,
      opts.ts,
      row_id,
    ]);
    return null;
  }
  if (opts.kind !== "task.result") {
    return null;
  }

  const run: Row | undefined = fetch_one(
    conn,
    "SELECT independent_verify, request_pack_id, verifier_target FROM swarm_runs WHERE id = ?",
    [py_str(row["run_id"])],
  );
  const independent: boolean = run !== undefined && truthy_col(run, "independent_verify");
  const row_verifier: string | null = str_col(row, "verifier_target");
  const parent_verifier_raw: unknown = parent_msg["verifier_target"];
  const parent_verifier: string = parent_verifier_raw ? py_str(parent_verifier_raw) : "";
  let verifier: string = (row_verifier ? row_verifier : parent_verifier).trim();
  if (independent && !verifier) {
    verifier = (run === undefined ? "" : (str_col(run, "verifier_target") ?? "")).trim();
  }
  if (independent && !verifier.startsWith("queue:")) {
    run_stmt(
      conn,
      "UPDATE swarm_tasks SET state = 'blocked', owner_session_id = ?, artifact_path = ?, " +
        "notes = ?, updated_at = ? WHERE id = ?",
      [
        opts.responder,
        art_path,
        "INDEPENDENT_VERIFY: no Role Queue verifier; fix --verifier",
        opts.ts,
        row_id,
      ],
    );
    return { task_id: row_id, state: "blocked" };
  }
  if (verifier) {
    const v_mid: string = gen_id("msg");
    run_stmt(
      conn,
      "UPDATE swarm_tasks SET state = 'in_review', owner_session_id = ?, artifact_path = ?, " +
        "review_msg_id = ?, implementer_vendor = ?, updated_at = ? WHERE id = ?",
      [opts.responder, art_path, v_mid, _session_vendor(conn, opts.responder), opts.ts, row_id],
    );
    let review_pack: string | null = str_col(row, "context_pack_id");
    if (independent && review_pack !== null) {
      const creator: Row | undefined = fetch_one(
        conn,
        "SELECT creator_session FROM context_packs WHERE id = ?",
        [review_pack],
      );
      if (creator !== undefined && py_str(creator["creator_session"]) === opts.responder) {
        review_pack = null; // fresh-context rule: reviewer never sees the implementer's own pack
      }
    }
    // Enqueue verification task to verifier_target inside the same transaction.
    const v_body_lines: string[] = [
      `SWARM_TASK_ID: ${row_id}`,
      `OWNER: ${opts.responder}`,
    ];
    if (truthy_col(row, "worktree_name")) {
      v_body_lines.push(`WORKTREE: ${py_str(row["worktree_name"])}`);
    }
    if (run !== undefined && truthy_col(run, "request_pack_id")) {
      v_body_lines.push(`REQUEST_PACK: ${py_str(run["request_pack_id"])}`);
    }
    if (review_pack !== null) {
      v_body_lines.push(`CONTEXT_PACK: ${review_pack}`);
    }
    v_body_lines.push(`${independent ? "CLAIM" : "SUMMARY"}: ${opts.body.slice(0, 1000)}`);
    _enqueue_review_message(conn, {
      msg_id: v_mid,
      thread_id: py_str(parent_msg["thread_id"]),
      reply_to: parent_id,
      project: py_str(row["project"]),
      sender: opts.responder,
      verifier: verifier.trim(),
      context_pack_id: review_pack,
      subject: `Verify ${row_id}: ${py_str(row["title"])}`.slice(0, 160),
      body: v_body_lines.join("\n").slice(0, 4096),
      artifacts: art_path !== null ? [art_path] : [],
      ts: opts.ts,
      root: opts.root ?? null,
    });
    return { task_id: row_id, state: "in_review", review_msg_id: v_mid };
  }

  run_stmt(
    conn,
    "UPDATE swarm_tasks SET state = 'done', owner_session_id = ?, " +
      "artifact_path = ?, updated_at = ? WHERE id = ?",
    [opts.responder, art_path, opts.ts, row_id],
  );
  return { task_id: row_id, state: "done" };
}

export function sync_tasks_on_cancel(conn: DbConn, opts: SyncTasksOnCancelOptions): void {
  if (opts.message_ids.length === 0) {
    return;
  }
  const qm: string = opts.message_ids.map((): string => "?").join(",");
  run_stmt(
    conn,
    `UPDATE swarm_tasks SET state = 'cancelled', updated_at = ? ` +
      `WHERE linked_message_id IN (${qm}) AND state NOT IN ('done','cancelled')`,
    [opts.ts, ...opts.message_ids],
  );
}

// ---------------------------------------------------------------------------
// Wave review
// ---------------------------------------------------------------------------

export function plan_wave_review(
  conn: DbConn,
  opts: PlanWaveReviewOptions,
): [string, string | null] {
  const wave: LedgerDict = opts.wave;
  const wave_id: string = py_str(wave["id"]);
  if (
    fetch_one(
      conn,
      "SELECT 1 FROM swarm_tasks WHERE wave_id = ? AND worktree_name IS NULL AND state = 'in_review'",
      [wave_id],
    ) !== undefined
  ) {
    throw new Error(`REVIEW_PENDING: wave ${wave_id} already has a review in progress`);
  }
  const run: Row | undefined = fetch_one(
    conn,
    "SELECT verifier_target FROM swarm_runs WHERE id = ?",
    [py_str(wave["run_id"])],
  );
  const run_verifier: string | null = run === undefined ? null : str_col(run, "verifier_target");
  const eff_verifier: string = (
    opts.verifier ? py_str(opts.verifier) : run_verifier ? run_verifier : ""
  ).trim();
  if (!eff_verifier) {
    throw new Error("--review requires --verifier (or a swarm run verifier)");
  }
  if (opts.independent) {
    _require_queue_verifier(eff_verifier);
  }
  const vendors: Set<string> = new Set();
  const slices: Row[] = fetch_all(
    conn,
    "SELECT owner_session_id, implementer_vendor FROM swarm_tasks " +
      "WHERE wave_id = ? AND worktree_name IS NOT NULL AND state = 'done'",
    [wave_id],
  );
  for (const sl of slices) {
    const stored: string | null = str_col(sl, "implementer_vendor");
    const vendor: string | null =
      stored !== null && stored !== ""
        ? stored
        : truthy_col(sl, "owner_session_id")
          ? _session_vendor(conn, py_str(sl["owner_session_id"]))
          : null;
    if (vendor) {
      for (const part of vendor.split(",")) {
        vendors.add(part);
      }
    } else if (opts.independent) {
      throw new Error(
        `UNKNOWN_IMPLEMENTER_VENDOR: slice owner ${py_str(sl["owner_session_id"])} has no known model vendor`,
      );
    }
  }
  const joined: string = [...vendors].sort().join(",");
  return [eff_verifier, joined ? joined : null];
}

export function create_wave_review_task(
  conn: DbConn,
  opts: CreateWaveReviewTaskOptions,
): LedgerDict {
  const wave: LedgerDict = opts.wave;
  const wave_id: string = py_str(wave["id"]);
  if (opts.independent) {
    run_stmt(conn, "UPDATE swarm_runs SET independent_verify = 1 WHERE id = ?", [
      py_str(wave["run_id"]),
    ]);
  }
  // A rejected earlier review (back in 'working') is superseded by this one.
  run_stmt(
    conn,
    "UPDATE swarm_tasks SET state = 'cancelled', updated_at = ? " +
      "WHERE wave_id = ? AND worktree_name IS NULL AND state = 'working'",
    [opts.ts, wave_id],
  );
  const task_id: string = gen_id("tsk");
  const msg_id: string = gen_id("msg");
  const title: string = `Review wave ${wave_id} (${py_str(wave["integration_branch"])})`.slice(0, 160);
  const body: string =
    `SWARM_TASK_ID: ${task_id}\nWAVE: ${wave_id}\nBRANCH: ${py_str(wave["integration_branch"])}\n` +
    `BASE: ${py_str(wave["base_ref"])}\nOWNER: ${opts.master}`;
  run_stmt(
    conn,
    "INSERT INTO swarm_tasks(id, run_id, project, workstream, title, state, owner_session_id, " +
      "verifier_target, review_msg_id, implementer_vendor, wave_id, created_at, updated_at) " +
      "VALUES (?, ?, ?, 'review', ?, 'in_review', ?, ?, ?, ?, ?, ?, ?)",
    [
      task_id,
      py_str(wave["run_id"]),
      py_str(wave["project"]),
      title,
      opts.master,
      opts.verifier,
      msg_id,
      opts.vendors,
      wave_id,
      opts.ts,
      opts.ts,
    ],
  );
  _enqueue_review_message(conn, {
    msg_id,
    thread_id: gen_id("thr"),
    reply_to: null,
    project: py_str(wave["project"]),
    sender: opts.master,
    verifier: opts.verifier,
    context_pack_id: null,
    subject: `Verify ${task_id}: ${title}`.slice(0, 160),
    body,
    artifacts: [],
    ts: opts.ts,
    root: opts.root ?? null,
  });
  return { task_id, review_msg_id: msg_id, implementer_vendor: opts.vendors };
}

// ---------------------------------------------------------------------------
// Usage rollup (v13)
// ---------------------------------------------------------------------------

export function usage_summary(conn: DbConn, opts: UsageSummaryOptions = {}): UsageSummary {
  const where: string[] = [];
  const params: SqlParam[] = [];
  const eff_project: string | null = opts.project ? normalize_project(opts.project) : null;
  if (eff_project) {
    where.push("project = ?");
    params.push(eff_project);
  }
  if (opts.session_id) {
    where.push("session_id = ?");
    params.push(String(opts.session_id));
  }
  if (opts.parent_session_id) {
    where.push("parent_session_id = ?");
    params.push(String(opts.parent_session_id));
  }
  const clause: string = where.length > 0 ? ` WHERE ${where.join(" AND ")}` : "";
  const row: Row | undefined = fetch_one(
    conn,
    "SELECT COUNT(*) AS reports, " +
      "COALESCE(SUM(input),0) AS input, COALESCE(SUM(output),0) AS output, " +
      "COALESCE(SUM(cache_read),0) AS cache_read, COALESCE(SUM(cache_write),0) AS cache_write, " +
      "COALESCE(SUM(cost_usd),0.0) AS cost_usd, COALESCE(SUM(turns),0) AS turns " +
      `FROM usage_events${clause}`,
    params,
  );
  const totals: LedgerDict = (to_dict(row) ?? {}) as LedgerDict;
  const inp: number = int_val(totals["input"] ?? 0);
  const outp: number = int_val(totals["output"] ?? 0);
  const cr: number = int_val(totals["cache_read"] ?? 0);
  const cw: number = int_val(totals["cache_write"] ?? 0);

  const u_where: string[] = [
    "s.parent_session_id IS NOT NULL",
    "NOT EXISTS (SELECT 1 FROM usage_events u WHERE u.session_id = s.session_id)",
  ];
  const u_params: SqlParam[] = [];
  if (eff_project) {
    u_where.push("s.project = ?");
    u_params.push(eff_project);
  }
  if (opts.session_id) {
    u_where.push("s.session_id = ?");
    u_params.push(String(opts.session_id));
  }
  if (opts.parent_session_id) {
    u_where.push("s.parent_session_id = ?");
    u_params.push(String(opts.parent_session_id));
  }
  const unknown: UnknownSpawn[] = fetch_all(
    conn,
    "SELECT s.session_id, s.parent_session_id, s.project FROM sessions s " +
      `WHERE ${u_where.join(" AND ")} ORDER BY s.registered_at, s.session_id`,
    u_params,
  ).map(
    (r: Row): UnknownSpawn => ({
      session_id: py_str(r["session_id"]),
      parent_session_id: py_str(r["parent_session_id"]),
      project: py_str(r["project"]),
    }),
  );
  return {
    project: eff_project,
    session_id: opts.session_id ? String(opts.session_id) : null,
    parent_session_id: opts.parent_session_id ? String(opts.parent_session_id) : null,
    reports: int_val(totals["reports"] ?? 0),
    input: inp,
    output: outp,
    cache_read: cr,
    cache_write: cw,
    events: inp + cr + cw + outp,
    fresh_output: inp + outp,
    cost_usd: float_val(totals["cost_usd"] ?? 0),
    turns: int_val(totals["turns"] ?? 0),
    unknown_spawns: unknown,
  };
}
