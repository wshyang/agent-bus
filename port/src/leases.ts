/** Atomic project-scoped leases (file globs, task IDs, named resources) with exact glob overlap.
 *
 * TS port of `src/agent_bus/leases.py`. Public names mirror Python 1:1;
 * Python keyword-only arguments become one options object; Python
 * `ValueError` becomes a plain `Error` with the same message, and
 * `with immediate_tx(conn):` becomes the callback form in `./db.ts`.
 * `DEFAULT_LEASE_TTL` / `ALLOWED_LEASE_KINDS` mirror `__init__.py` (no
 * shared constants module yet — same local-copy precedent as `ledger.ts`).
 *
 * Sibling contracts assumed (parallel slices own them):
 * - `./db.ts`: `gen_id(prefix)`, `record_audit`, `row_to_dict`,
 *   `immediate_tx(conn, fn)` callback form.
 * - `./liveness.ts`: `reap_stale(conn, now)`.
 * - `./leader.ts`: `verify_leader_epoch(conn, project, epoch, now)`.
 */

import type { DatabaseSync, SQLOutputValue } from "node:sqlite";

import { gen_id, immediate_tx, record_audit, row_to_dict } from "./db.ts";
import { verify_leader_epoch } from "./leader.ts";
import { reap_stale } from "./liveness.ts";
import { normalize_project } from "./paths.ts";

export const DEFAULT_LEASE_TTL = 1800;
export const ALLOWED_LEASE_KINDS: readonly string[] = ["glob", "task", "resource"];

/** SQLite connection (Python `sqlite3.Connection` analogue). */
export type DbConn = DatabaseSync;
/** Bindable SQL parameter. */
export type SqlParam = string | number | bigint | null | Uint8Array;
/** One result row (Python `sqlite3.Row` analogue). */
export type Row = Record<string, SQLOutputValue>;
/** Python `dict[str, Any]` return shape. */
export type Dict = Record<string, unknown>;

export interface AcquireLeasesOptions {
  session_id: string;
  project: string;
  globs?: readonly string[] | null | undefined;
  tasks?: readonly string[] | null | undefined;
  resources?: readonly string[] | null | undefined;
  ttl?: number | null | undefined;
  leader_epoch?: number | null | undefined;
  now?: number | null | undefined;
}

export interface CheckLeasesOptions {
  session_id: string;
  project: string;
  globs?: readonly string[] | null | undefined;
  tasks?: readonly string[] | null | undefined;
  resources?: readonly string[] | null | undefined;
  now?: number | null | undefined;
}

export interface RenewLeasesOptions {
  session_id: string;
  lease_ids?: readonly string[] | null | undefined;
  project?: string | null | undefined;
  ttl?: number | null | undefined;
  now?: number | null | undefined;
}

export interface ReleaseLeasesOptions {
  session_id: string;
  lease_ids?: readonly string[] | null | undefined;
  project?: string | null | undefined;
  force?: boolean | null | undefined;
  now?: number | null | undefined;
}

export interface ListLeasesOptions {
  project?: string | null | undefined;
  kind?: string | null | undefined;
  now?: number | null | undefined;
}

/** One conflict entry (Python `_find_conflicts` result item). */
export interface LeaseConflict {
  kind: string;
  requested: string;
  existing_id: string;
  existing_pattern: string;
  holder_session_id: string;
  holder_alias: string | null;
  leased_until: number;
}

export class LeaseConflictError extends Error {
  conflicts: LeaseConflict[];

  constructor(conflicts: LeaseConflict[]) {
    const summary: string = conflicts
      .map(
        (c: LeaseConflict): string =>
          `${c.kind}:${c.requested} overlaps ${c.existing_pattern} ` +
          `(held by ${c.holder_session_id})`,
      )
      .join("; ");
    super(`Lease conflict: ${summary}`);
    this.name = "LeaseConflictError";
    this.conflicts = conflicts;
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

/** Python `int(value)` for a column value (NULL -> 0). */
function int_col(row: Row, key: string): number {
  const value: SQLOutputValue | undefined = row[key];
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

// ---------------------------------------------------------------------------
// Glob overlap (exact intersection; Python uses lru_cache'd DP recursion)
// ---------------------------------------------------------------------------

export function normalize_glob(pattern: string): string {
  let p: string = pattern.trim().replaceAll("\\", "/");
  while (p.startsWith("./")) {
    p = p.slice(2);
  }
  while (p.includes("//")) {
    p = p.replaceAll("//", "/");
  }
  p = p.replace(/\/+$/, "");
  return p;
}

// shortcut: module-level memo mirrors Python's lru_cache(maxsize=4096); the
// map is cleared wholesale past the cap instead of LRU-evicted (keys are
// short segment pairs, so the difference is unobservable in practice).
const _SEGMENT_OVERLAP_CACHE: Map<string, boolean> = new Map();

export function _segment_overlap(sa: string, sb: string): boolean {
  const cache_key: string = sa + "\0" + sb;
  const cached: boolean | undefined = _SEGMENT_OVERLAP_CACHE.get(cache_key);
  if (cached !== undefined) {
    return cached;
  }
  const result: boolean = _segment_overlap_dp(sa, sb);
  if (_SEGMENT_OVERLAP_CACHE.size >= 4096) {
    _SEGMENT_OVERLAP_CACHE.clear();
  }
  _SEGMENT_OVERLAP_CACHE.set(cache_key, result);
  return result;
}

/** Exact intersection test for two single-segment glob patterns (`*` and `?`). */
function _segment_overlap_dp(sa: string, sb: string): boolean {
  const la: number = sa.length;
  const lb: number = sb.length;
  const memo: Map<string, boolean> = new Map();
  const dp = (i: number, j: number): boolean => {
    const key: string = `${i},${j}`;
    const hit: boolean | undefined = memo.get(key);
    if (hit !== undefined) {
      return hit;
    }
    let result: boolean;
    if (i === la && j === lb) {
      result = true;
    } else if (i < la && sa[i] === "*") {
      result = dp(i + 1, j) || (j < lb && dp(i, j + 1));
    } else if (j < lb && sb[j] === "*") {
      result = dp(i, j + 1) || (i < la && dp(i + 1, j));
    } else if (i === la || j === lb) {
      result = false;
    } else if (sa[i] === "?" || sb[j] === "?" || sa[i] === sb[j]) {
      result = dp(i + 1, j + 1);
    } else {
      result = false;
    }
    memo.set(key, result);
    return result;
  };
  return dp(0, 0);
}

/** True iff there exists at least one path matching both glob patterns. */
export function globs_overlap(pattern_a: string, pattern_b: string): boolean {
  const na: string = normalize_glob(pattern_a);
  const nb: string = normalize_glob(pattern_b);
  if (!na || !nb) {
    return false;
  }
  if (na === nb || na === "**" || nb === "**") {
    return true;
  }

  const segs_a: string[] = na.split("/");
  const segs_b: string[] = nb.split("/");
  const la: number = segs_a.length;
  const lb: number = segs_b.length;
  const memo: Map<string, boolean> = new Map();
  const dp = (i: number, j: number): boolean => {
    const key: string = `${i},${j}`;
    const hit: boolean | undefined = memo.get(key);
    if (hit !== undefined) {
      return hit;
    }
    let result: boolean;
    if (i === la && j === lb) {
      result = true;
    } else if (i < la && segs_a[i] === "**") {
      result = dp(i + 1, j) || (j < lb && dp(i, j + 1));
    } else if (j < lb && segs_b[j] === "**") {
      result = dp(i, j + 1) || (i < la && dp(i + 1, j));
    } else if (i === la || j === lb) {
      result = false;
    } else {
      const seg_a: string | undefined = segs_a[i];
      const seg_b: string | undefined = segs_b[j];
      result =
        seg_a !== undefined && seg_b !== undefined && _segment_overlap(seg_a, seg_b)
          ? dp(i + 1, j + 1)
          : false;
    }
    memo.set(key, result);
    return result;
  };
  return dp(0, 0);
}

export function patterns_conflict(kind: string, a: string, b: string): boolean {
  if (kind === "glob") {
    return globs_overlap(a, b);
  }
  return a.trim() === b.trim();
}

// ---------------------------------------------------------------------------
// Conflict scan / acquire
// ---------------------------------------------------------------------------

export function _find_conflicts(
  conn: DbConn,
  project: string,
  session_id: string,
  requests: readonly (readonly [string, string])[],
): LeaseConflict[] {
  const conflicts: LeaseConflict[] = [];
  const existing_by_kind: Map<string, Row[]> = new Map();
  const kinds: Set<string> = new Set();
  for (const [kind] of requests) {
    kinds.add(kind);
  }
  for (const kind of kinds) {
    existing_by_kind.set(
      kind,
      fetch_all(
        conn,
        "SELECT l.*, s.alias AS holder_alias " +
          "FROM leases l LEFT JOIN sessions s ON s.session_id = l.holder_session_id " +
          "WHERE l.project = ? AND l.kind = ?",
        [project, kind],
      ),
    );
  }

  for (const [kind, req_pat] of requests) {
    for (const row of existing_by_kind.get(kind) ?? []) {
      if (str_col(row, "holder_session_id") === session_id) {
        continue;
      }
      const existing_pattern: string = str_col(row, "pattern") ?? "";
      if (patterns_conflict(kind, req_pat, existing_pattern)) {
        conflicts.push({
          kind,
          requested: req_pat,
          existing_id: str_col(row, "id") ?? "",
          existing_pattern,
          holder_session_id: str_col(row, "holder_session_id") ?? "",
          holder_alias: str_col(row, "holder_alias"),
          leased_until: int_col(row, "leased_until"),
        });
      }
    }
  }
  return conflicts;
}

function _collect_requests(opts: {
  globs?: readonly string[] | null | undefined;
  tasks?: readonly string[] | null | undefined;
  resources?: readonly string[] | null | undefined;
}): Array<[string, string]> {
  const requests: Array<[string, string]> = [];
  for (const g of opts.globs ?? []) {
    const ng: string = normalize_glob(g);
    if (ng) {
      requests.push(["glob", ng]);
    }
  }
  for (const t of opts.tasks ?? []) {
    const nt: string = t.trim();
    if (nt) {
      requests.push(["task", nt]);
    }
  }
  for (const r of opts.resources ?? []) {
    const nr: string = r.trim();
    if (nr) {
      requests.push(["resource", nr]);
    }
  }
  return requests;
}

/** Acquire non-overlapping leases inside the caller's open IMMEDIATE transaction. */
export function acquire_leases_tx(conn: DbConn, opts: AcquireLeasesOptions): Dict[] {
  const proj: string = normalize_project(opts.project);
  const ts: number = now_ts(opts.now);
  const ttl: number = opts.ttl ?? DEFAULT_LEASE_TTL;
  if (ttl <= 0) {
    throw new Error("Lease TTL must be > 0");
  }

  const requests: Array<[string, string]> = _collect_requests(opts);
  if (requests.length === 0) {
    throw new Error("Specify at least one --glob, --task, or --resource to lease");
  }

  reap_stale(conn, ts);
  const leader_epoch: number | null = opts.leader_epoch ?? null;
  if (leader_epoch !== null) {
    verify_leader_epoch(conn, proj, leader_epoch, ts);
  }

  const sess: Row | undefined = fetch_one(
    conn,
    "SELECT session_id, pid, pid_start FROM sessions WHERE session_id = ?",
    [opts.session_id],
  );
  if (sess === undefined) {
    throw new Error(
      `Session ${py_repr(opts.session_id)} is not registered. Run \`agent-bus register\` first.`,
    );
  }

  const conflicts: LeaseConflict[] = _find_conflicts(conn, proj, opts.session_id, requests);
  if (conflicts.length > 0) {
    throw new LeaseConflictError(conflicts);
  }

  const leased_until: number = ts + ttl;
  const granted: Dict[] = [];
  for (const [kind, pat] of requests) {
    const same: Row | undefined = fetch_one(
      conn,
      "SELECT id FROM leases WHERE project = ? AND kind = ? AND pattern = ? " +
        "AND holder_session_id = ?",
      [proj, kind, pat, opts.session_id],
    );
    let lease_id: string;
    if (same !== undefined) {
      run_stmt(
        conn,
        "UPDATE leases SET leased_until = ?, holder_pid = ?, holder_pid_start = ?, " +
          "leader_epoch = COALESCE(?, leader_epoch) WHERE id = ?",
        [
          leased_until,
          sql_param(sess["pid"] ?? null),
          sql_param(sess["pid_start"] ?? null),
          leader_epoch,
          sql_param(same["id"] ?? null),
        ],
      );
      lease_id = str_col(same, "id") ?? "";
    } else {
      lease_id = gen_id("lse");
      run_stmt(
        conn,
        "INSERT INTO leases(id, project, kind, pattern, holder_session_id, " +
          "holder_pid, holder_pid_start, leader_epoch, leased_until, created_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [
          lease_id,
          proj,
          kind,
          pat,
          opts.session_id,
          sql_param(sess["pid"] ?? null),
          sql_param(sess["pid_start"] ?? null),
          leader_epoch,
          leased_until,
          ts,
        ],
      );
    }
    const row: Row | undefined = fetch_one(conn, "SELECT * FROM leases WHERE id = ?", [lease_id]);
    granted.push(to_dict(row) ?? {});
  }

  record_audit(
    conn,
    proj,
    "lease.acquired",
    opts.session_id,
    `${opts.session_id} acquired ${granted.length} lease(s): ` +
      requests.map(([k, p]: [string, string]): string => `${k}:${p}`).join(", "),
    { lease_ids: granted.map((g: Dict): unknown => g["id"]), ttl },
    ts,
  );
  return granted;
}

export function acquire_leases(conn: DbConn, opts: AcquireLeasesOptions): Dict[] {
  return with_tx(conn, (c: DbConn): Dict[] => acquire_leases_tx(c, opts));
}

export function check_leases(conn: DbConn, opts: CheckLeasesOptions): LeaseConflict[] {
  const proj: string = normalize_project(opts.project);
  const ts: number = now_ts(opts.now);
  const requests: Array<[string, string]> = _collect_requests(opts);
  return with_tx(conn, (c: DbConn): LeaseConflict[] => {
    reap_stale(c, ts);
    return _find_conflicts(c, proj, opts.session_id, requests);
  });
}

export function renew_leases(conn: DbConn, opts: RenewLeasesOptions): number {
  const ts: number = now_ts(opts.now);
  const ttl: number = opts.ttl ?? DEFAULT_LEASE_TTL;
  const leased_until: number = ts + ttl;
  const lease_ids: readonly string[] | null | undefined = opts.lease_ids;
  return with_tx(conn, (c: DbConn): number => {
    reap_stale(c, ts);
    if (lease_ids !== null && lease_ids !== undefined && lease_ids.length > 0) {
      const qmarks: string = lease_ids.map((): string => "?").join(",");
      return run_stmt(
        c,
        `UPDATE leases SET leased_until = ? WHERE holder_session_id = ? AND id IN (${qmarks})`,
        [leased_until, opts.session_id, ...lease_ids],
      );
    }
    if (opts.project) {
      const proj: string = normalize_project(opts.project);
      return run_stmt(
        c,
        "UPDATE leases SET leased_until = ? WHERE holder_session_id = ? AND project = ?",
        [leased_until, opts.session_id, proj],
      );
    }
    return run_stmt(c, "UPDATE leases SET leased_until = ? WHERE holder_session_id = ?", [
      leased_until,
      opts.session_id,
    ]);
  });
}

export function release_leases(conn: DbConn, opts: ReleaseLeasesOptions): number {
  const ts: number = now_ts(opts.now);
  const lease_ids: readonly string[] | null | undefined = opts.lease_ids;
  const force: boolean = Boolean(opts.force);
  return with_tx(conn, (c: DbConn): number => {
    reap_stale(c, ts);
    if (lease_ids !== null && lease_ids !== undefined && lease_ids.length > 0) {
      const qmarks: string = lease_ids.map((): string => "?").join(",");
      let rows: Row[];
      let deleted: number;
      if (force) {
        rows = fetch_all(c, `SELECT id, project FROM leases WHERE id IN (${qmarks})`, lease_ids);
        deleted = run_stmt(c, `DELETE FROM leases WHERE id IN (${qmarks})`, lease_ids);
      } else {
        rows = fetch_all(
          c,
          `SELECT id, project FROM leases WHERE holder_session_id = ? AND id IN (${qmarks})`,
          [opts.session_id, ...lease_ids],
        );
        deleted = run_stmt(
          c,
          `DELETE FROM leases WHERE holder_session_id = ? AND id IN (${qmarks})`,
          [opts.session_id, ...lease_ids],
        );
      }
      const projects: string[] = [];
      for (const r of rows) {
        const p: string = str_col(r, "project") ?? "";
        if (!projects.includes(p)) {
          projects.push(p);
        }
      }
      for (const proj of projects) {
        record_audit(
          c,
          proj,
          "lease.released",
          opts.session_id,
          `Released ${deleted} lease(s)`,
          {
            lease_ids: rows
              .filter((r: Row): boolean => (str_col(r, "project") ?? "") === proj)
              .map((r: Row): string => str_col(r, "id") ?? ""),
          },
          ts,
        );
      }
      return deleted;
    }

    if (opts.project) {
      const proj: string = normalize_project(opts.project);
      const deleted: number = run_stmt(
        c,
        "DELETE FROM leases WHERE holder_session_id = ? AND project = ?",
        [opts.session_id, proj],
      );
      if (deleted) {
        record_audit(
          c, proj, "lease.released", opts.session_id, `Released ${deleted} lease(s)`, {}, ts,
        );
      }
      return deleted;
    }

    return run_stmt(c, "DELETE FROM leases WHERE holder_session_id = ?", [opts.session_id]);
  });
}

export function list_leases(conn: DbConn, opts: ListLeasesOptions = {}): Dict[] {
  const ts: number = now_ts(opts.now);
  const kind: string | null = opts.kind ?? null;
  if (kind && !ALLOWED_LEASE_KINDS.includes(kind)) {
    throw new Error(`Invalid lease kind ${py_repr(kind)}`);
  }
  return with_tx(conn, (c: DbConn): Dict[] => {
    reap_stale(c, ts);
    let sql: string =
      "SELECT l.*, s.alias AS holder_alias, s.harness AS holder_harness " +
      "FROM leases l LEFT JOIN sessions s ON s.session_id = l.holder_session_id " +
      "WHERE 1=1";
    const params: SqlParam[] = [];
    if (opts.project) {
      sql += " AND l.project = ?";
      params.push(normalize_project(opts.project));
    }
    if (kind) {
      sql += " AND l.kind = ?";
      params.push(kind);
    }
    sql += " ORDER BY l.project, l.kind, l.pattern";
    const result: Dict[] = [];
    for (const row of fetch_all(c, sql, params)) {
      const d: Dict = to_dict(row) ?? {};
      const until_raw: unknown = d["leased_until"];
      const until: number =
        typeof until_raw === "number"
          ? Math.trunc(until_raw)
          : typeof until_raw === "bigint"
            ? Number(until_raw)
            : 0;
      d["ttl_remaining"] = Math.max(0, until - ts);
      result.push(d);
    }
    return result;
  });
}
