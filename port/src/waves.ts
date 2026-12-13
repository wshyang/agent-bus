/** Wave playbook: integration branch + per-slice worktrees, integrate, review, land.
 *
 * TS port of `src/agent_bus/waves.py`. Git plumbing and ledger records
 * only — the bus never runs build or test commands. Public names mirror
 * Python 1:1; Python keyword-only arguments become one options object;
 * Python `ValueError` becomes a plain `Error` with the same message.
 *
 * Sibling contracts assumed (parallel slices own them):
 * - `./db.ts`: `gen_id(prefix)`, `record_audit`, `row_to_dict`,
 *   `immediate_tx(conn, fn)` callback form.
 * - `./firewall.ts`: `FirewallError(code, message)` with `.code`.
 * - `./leader.ts`: `verify_leader_epoch(conn, project, epoch, now)`.
 * - `./leases.ts`: `LeaseConflictError`, `_find_conflicts`,
 *   `patterns_conflict`.
 * - `./liveness.ts`: `is_pid_alive(pid, pid_start)`.
 * - `./paths.ts`: `detect_project(cwd)`, `detect_repo_root(cwd)`,
 *   `normalize_project(project)`. `root` / `cwd` options are path strings.
 * - `./ledger.ts`: `_get_active_run_row`, `init_swarm`,
 *   `plan_wave_review`, `create_wave_review_task` (options-object form).
 * - `./worktrees.ts`: `WorktreeError(code, message)` with `.code`,
 *   `_run_git(cwd, ...args) -> { returncode, stdout, stderr }`,
 *   `create_worktree(conn, opts) -> dict`, `remove_worktree_tx(conn, { row,
 *   actor_session, merged_into, ts })`, `unshared_lease_ids(conn, ids,
 *   excludeIds)`.
 */

import { homedir } from "node:os";
import path from "node:path";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";

import { gen_id, immediate_tx, record_audit, row_to_dict } from "./db.ts";
import { FirewallError } from "./firewall.ts";
import {
  _get_active_run_row,
  create_wave_review_task,
  init_swarm,
  plan_wave_review,
} from "./ledger.ts";
import { verify_leader_epoch } from "./leader.ts";
import { _find_conflicts, LeaseConflictError, patterns_conflict } from "./leases.ts";
import { is_pid_alive } from "./liveness.ts";
import { detect_project, detect_repo_root, normalize_project } from "./paths.ts";
import {
  _run_git,
  create_worktree,
  remove_worktree_tx,
  unshared_lease_ids,
  WorktreeError,
} from "./worktrees.ts";

/** SQLite connection (Python `sqlite3.Connection` analogue). */
export type DbConn = DatabaseSync;
/** Bindable SQL parameter. */
export type SqlParam = string | number | bigint | null | Uint8Array;
/** One result row (Python `sqlite3.Row` analogue). */
export type Row = Record<string, SQLOutputValue>;
/** Python `dict[str, Any]` return shape. */
export type Dict = Record<string, unknown>;

export interface OpenWaveOptions {
  session_id: string;
  base: string;
  branch?: string | null | undefined;
  project?: string | null | undefined;
  cwd?: string | null | undefined;
  leader_epoch?: number | null | undefined;
  now?: number | null | undefined;
  root?: string | null | undefined;
}

export interface WaveStatusOptions {
  wave_id: string;
  leader_epoch?: number | null | undefined;
}

export interface PrepareWaveFanoutOptions {
  wave_id: string;
  from_session: string;
  project: string;
  slices: readonly string[];
  base: string | null;
  leader_epoch: number | null;
  ts: number;
  root?: string | null | undefined;
}

export interface BindWaveTasksOptions {
  wave_id: string;
  task_ids: readonly string[];
  worktrees: readonly Dict[];
}

export interface IntegrateWaveOptions {
  wave_id: string;
  session_id: string;
  review?: boolean | null | undefined;
  independent?: boolean | null | undefined;
  verifier?: string | null | undefined;
  cleanup?: boolean | null | undefined;
  leader_epoch?: number | null | undefined;
  now?: number | null | undefined;
  root?: string | null | undefined;
}

export interface LandWaveOptions {
  wave_id: string;
  session_id: string;
  force?: boolean | null | undefined;
  keep_worktree?: boolean | null | undefined;
  leader_epoch?: number | null | undefined;
  now?: number | null | undefined;
}

export interface AbandonWaveOptions {
  wave_id: string;
  session_id: string;
  leader_epoch?: number | null | undefined;
  now?: number | null | undefined;
}

export interface AdoptOpenWavesTxOptions {
  project: string;
  session_id: string;
  epoch: number;
  ts: number;
  previous_leader?: string | null | undefined;
}

function _err(code: string, message: string): FirewallError {
  return new FirewallError(code, `${code}: ${message}`);
}

function _check_epoch(
  conn: DbConn,
  project: string,
  leader_epoch: number | null,
  ts: number,
): void {
  if (leader_epoch !== null) {
    verify_leader_epoch(conn, project, leader_epoch, ts);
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

/** Python `int(value)` for a row value (NULL -> 0). */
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

function now_ts(now: number | null | undefined): number {
  return now === null || now === undefined ? Math.floor(Date.now() / 1000) : now;
}

/** `Path(p).expanduser().resolve()` approximation (~/... only, cf. paths.ts). */
function resolve_path(p: string): string {
  let expanded: string = p;
  if (expanded === "~") {
    expanded = homedir();
  } else if (expanded.startsWith("~/")) {
    expanded = path.join(homedir(), expanded.slice(2));
  }
  return path.resolve(expanded);
}

/** Parse a JSON string-array column (`bound_leases_json`); throws on malformed JSON. */
function parse_string_array(raw: unknown): string[] {
  const text: string = raw === null || raw === undefined || raw === "" ? "[]" : String(raw);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new Error(`malformed bound_leases_json: ${py_repr(text)}`);
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`malformed bound_leases_json (expected a JSON array): ${py_repr(text)}`);
  }
  return parsed.map((item: unknown): string => String(item));
}

// ---------------------------------------------------------------------------
// Wave row helpers
// ---------------------------------------------------------------------------

export function get_wave(conn: DbConn, wave_id: string): Dict {
  const row: Row | undefined = fetch_one(conn, "SELECT * FROM swarm_waves WHERE id = ?", [
    wave_id.trim(),
  ]);
  if (row === undefined) {
    throw _err("WAVE_NOT_FOUND", `No wave ${py_repr(wave_id)}`);
  }
  return to_dict(row) ?? {};
}

function _open_wave(
  conn: DbConn,
  wave_id: string,
  leader_epoch: number | null,
  ts: number,
): Dict {
  const wave: Dict = get_wave(conn, wave_id);
  if (wave["state"] !== "open") {
    throw _err("WAVE_NOT_OPEN", `Wave ${py_str(wave["id"])} is ${py_str(wave["state"])}`);
  }
  _check_epoch(conn, py_str(wave["project"]), leader_epoch, ts);
  return wave;
}

function _active_worktree(conn: DbConn, project: string, name: string | null): Row | undefined {
  if (!name) {
    return undefined;
  }
  return fetch_one(
    conn,
    "SELECT * FROM worktrees WHERE project = ? AND name = ? AND status = 'active'",
    [project, name],
  );
}

function _integration_row(conn: DbConn, wave: Dict): Row {
  const integ_name: unknown = wave["integration_worktree"];
  const row: Row | undefined = _active_worktree(
    conn,
    py_str(wave["project"]),
    typeof integ_name === "string" ? integ_name : null,
  );
  if (row === undefined) {
    throw new WorktreeError(
      "WORKTREE_NOT_FOUND",
      `Wave ${py_str(wave["id"])} has no active integration worktree`,
    );
  }
  return row;
}

function _wave_worktree_rows(conn: DbConn, wave: Dict): Row[] {
  /** Active integration + slice worktrees of a wave. */
  const names: Array<string | null> = [];
  const integ_name: unknown = wave["integration_worktree"];
  names.push(typeof integ_name === "string" ? integ_name : null);
  for (const r of fetch_all(
    conn,
    "SELECT DISTINCT worktree_name FROM swarm_tasks WHERE wave_id = ? AND worktree_name IS NOT NULL",
    [py_str(wave["id"])],
  )) {
    names.push(str_col(r, "worktree_name"));
  }
  const rows: Row[] = [];
  for (const n of names) {
    const row: Row | undefined = _active_worktree(conn, py_str(wave["project"]), n);
    if (row !== undefined) {
      rows.push(row);
    }
  }
  return rows;
}

function _release_wave_leases(conn: DbConn, wave: Dict): string[] {
  const released: string[] = [];
  const rows: Row[] = _wave_worktree_rows(conn, wave);
  const own: Set<string> = new Set(rows.map((r: Row): string => str_col(r, "id") ?? ""));
  for (const row of rows) {
    const ids: string[] = unshared_lease_ids(
      conn,
      parse_string_array(row["bound_leases_json"] ?? null),
      own,
    );
    if (ids.length > 0) {
      const qmarks: string = ids.map((): string => "?").join(",");
      run_stmt(conn, `DELETE FROM leases WHERE id IN (${qmarks})`, ids);
    }
    run_stmt(conn, "UPDATE worktrees SET bound_leases_json = '[]' WHERE id = ?", [
      str_col(row, "id") ?? "",
    ]);
    released.push(...ids);
  }
  return released;
}

function _resolve_base(cwd: string, base: string): string {
  /** Resolve `base` to a local branch name (HEAD -> current branch; detached fails closed). */
  if (base === "HEAD") {
    const proc = _run_git(cwd, "symbolic-ref", "--short", "-q", "HEAD");
    if (proc.returncode !== 0 || !proc.stdout.trim()) {
      throw _err("DETACHED_BASE_REF", "HEAD is detached; pass --base <branch>");
    }
    return proc.stdout.trim();
  }
  if (_run_git(cwd, "rev-parse", "--verify", "-q", `refs/heads/${base}`).returncode !== 0) {
    throw _err("INVALID_BASE_REF", `${py_repr(base)} is not a local branch`);
  }
  return base;
}

// ---------------------------------------------------------------------------
// Open / status
// ---------------------------------------------------------------------------

export function open_wave(conn: DbConn, opts: OpenWaveOptions): Dict {
  const ts: number = now_ts(opts.now);
  const root: string | null = opts.root ?? null;
  const cwd_opt: string | null = opts.cwd ?? null;
  const eff_cwd: string = cwd_opt ? resolve_path(cwd_opt) : resolve_path(process.cwd());
  const repo_root: string | null = detect_repo_root(eff_cwd);
  if (repo_root === null) {
    throw new WorktreeError(
      "NOT_A_GIT_REPO",
      `Directory ${eff_cwd} is not inside a Git repository`,
    );
  }
  const base_branch: string = _resolve_base(eff_cwd, opts.base);
  const srow: Row | undefined = fetch_one(
    conn,
    "SELECT project FROM sessions WHERE session_id = ?",
    [opts.session_id],
  );
  const project_opt: string | null = opts.project ?? null;
  const proj: string = project_opt
    ? normalize_project(project_opt)
    : srow !== undefined && str_col(srow, "project") !== null
      ? (str_col(srow, "project") as string)
      : detect_project(repo_root);
  const wave_id: string = gen_id("wav");
  const branch_opt: string | null = opts.branch ?? null;
  const int_branch: string = branch_opt ? branch_opt : `wave-${wave_id}-int`;
  const int_name: string = `${wave_id}-int`;
  const leader_epoch: number | null = opts.leader_epoch ?? null;

  return with_tx(conn, (c: DbConn): Dict => {
    _check_epoch(c, proj, leader_epoch, ts);
    let run: Row | undefined = _get_active_run_row(c, proj);
    if (run === undefined) {
      init_swarm(c, {
        project: proj,
        title: `wave ${wave_id}`,
        created_by: opts.session_id,
        now: ts,
        root,
      });
      run = _get_active_run_row(c, proj);
    }
    if (run === undefined) {
      throw new Error(`No active swarm run in project ${py_repr(proj)} after init_swarm`);
    }
    const wt: Dict = create_worktree(c, {
      session_id: opts.session_id,
      name: int_name,
      mode: "branch",
      base_ref: base_branch,
      project: proj,
      cwd: repo_root,
      branch_name: int_branch,
      now: ts,
      root,
    });
    const ldr: Row | undefined = fetch_one(
      c,
      "SELECT epoch FROM project_leaders WHERE project = ?",
      [proj],
    );
    run_stmt(
      c,
      "INSERT INTO swarm_waves(id, project, run_id, base_ref, integration_branch, " +
        "integration_worktree, state, leader_epoch, created_by, created_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?)",
      [
        wave_id,
        proj,
        str_col(run, "id") ?? "",
        base_branch,
        int_branch,
        int_name,
        ldr === undefined ? null : int_col(ldr, "epoch"),
        opts.session_id,
        ts,
        ts,
      ],
    );
    record_audit(
      c,
      proj,
      "wave.opened",
      opts.session_id,
      `Wave ${wave_id} opened on ${base_branch} -> ${int_branch}`,
      { wave_id, base_ref: base_branch, integration_branch: int_branch },
      ts,
    );
    const out: Dict = get_wave(c, wave_id);
    out["integration_path"] = wt["path"] ?? null;
    return out;
  });
}

export function wave_status(conn: DbConn, opts: WaveStatusOptions): Dict {
  const wave: Dict = get_wave(conn, opts.wave_id);
  _check_epoch(conn, py_str(wave["project"]), opts.leader_epoch ?? null, Math.floor(Date.now() / 1000));
  const tasks: Dict[] = fetch_all(
    conn,
    "SELECT * FROM swarm_tasks WHERE wave_id = ? ORDER BY created_at ASC, rowid ASC",
    [py_str(wave["id"])],
  ).map((r: Row): Dict => to_dict(r) ?? {});
  wave["slices"] = tasks
    .filter((t: Dict): boolean => Boolean(t["worktree_name"]))
    .map(
      (t: Dict): Dict => ({
        task_id: t["id"] ?? null,
        slice: t["workstream"] ?? null,
        state: t["state"] ?? null,
        worktree_name: t["worktree_name"] ?? null,
        owner_session_id: t["owner_session_id"] ?? null,
        merged_at: t["merged_at"] ?? null,
      }),
    );
  const reviews: Dict[] = tasks.filter(
    (t: Dict): boolean => !t["worktree_name"],
  );
  const last_review: Dict | undefined = reviews[reviews.length - 1];
  wave["review"] =
    last_review !== undefined
      ? { task_id: last_review["id"] ?? null, state: last_review["state"] ?? null }
      : null;
  return wave;
}

// ---- fanout --wave --worktree-per-slice ----------------------------------------------------

/** Check slices, then create one branch worktree + glob lease per slice (inside fanout's tx). */
export function prepare_wave_fanout(conn: DbConn, opts: PrepareWaveFanoutOptions): Dict[] {
  const wave: Dict = _open_wave(conn, opts.wave_id, opts.leader_epoch, opts.ts);
  if (py_str(wave["project"]) !== opts.project) {
    throw _err(
      "WAVE_NOT_FOUND",
      `Wave ${py_str(wave["id"])} belongs to project ${py_repr(wave["project"])}`,
    );
  }
  const run: Row | undefined = _get_active_run_row(conn, opts.project);
  if (run === undefined || str_col(run, "id") !== py_str(wave["run_id"])) {
    throw _err("WAVE_RUN_INACTIVE", `Swarm run of wave ${py_str(wave["id"])} is no longer active`);
  }

  const overlaps: string[] = [];
  for (let i = 0; i < opts.slices.length; i += 1) {
    const a: string | undefined = opts.slices[i];
    if (a === undefined) {
      continue;
    }
    for (let j = i + 1; j < opts.slices.length; j += 1) {
      const b: string | undefined = opts.slices[j];
      if (b !== undefined && patterns_conflict("glob", a, b)) {
        overlaps.push(`${a},${b}`);
      }
    }
  }
  if (overlaps.length > 0) {
    throw _err("SLICE_OVERLAP", overlaps.join("; "));
  }
  const requests: Array<[string, string]> = opts.slices.map(
    (s: string): [string, string] => ["glob", s],
  );
  const conflicts = _find_conflicts(conn, opts.project, opts.from_session, requests);
  if (conflicts.length > 0) {
    throw new LeaseConflictError(conflicts);
  }

  const repo_root: string = str_col(_integration_row(conn, wave), "repo_root") ?? "";
  const taken_row: Row | undefined = fetch_one(
    conn,
    "SELECT COUNT(*) AS n FROM swarm_tasks WHERE wave_id = ? AND worktree_name IS NOT NULL",
    [py_str(wave["id"])],
  );
  const taken: number = taken_row === undefined ? 0 : int_col(taken_row, "n");
  const created: Dict[] = [];
  try {
    let idx: number = 0;
    for (const glob of opts.slices) {
      idx += 1;
      created.push(
        create_worktree(conn, {
          session_id: opts.from_session,
          name: `${py_str(wave["id"])}-${taken + idx}`,
          mode: "branch",
          base_ref: opts.base ?? py_str(wave["base_ref"]),
          project: opts.project,
          cwd: repo_root,
          globs: [glob],
          now: opts.ts,
          root: opts.root ?? null,
        }),
      );
    }
  } catch (e: unknown) {
    discard_worktrees(created);
    throw e;
  }
  return created;
}

/** Remove worktrees/branches created by a failed fanout from disk (the DB rolls back itself). */
export function discard_worktrees(created: readonly Dict[]): void {
  for (const wt of created) {
    const repo_root: string = py_str(wt["repo_root"]);
    _run_git(repo_root, "worktree", "remove", "--force", py_str(wt["path"]));
    _run_git(repo_root, "worktree", "prune");
    if (wt["branch_name"]) {
      _run_git(repo_root, "branch", "-D", py_str(wt["branch_name"]));
    }
  }
}

export function bind_wave_tasks(conn: DbConn, opts: BindWaveTasksOptions): void {
  const n: number = Math.min(opts.task_ids.length, opts.worktrees.length);
  for (let i = 0; i < n; i += 1) {
    const task_id: string | undefined = opts.task_ids[i];
    const wt: Dict | undefined = opts.worktrees[i];
    if (task_id === undefined || wt === undefined) {
      continue;
    }
    run_stmt(conn, "UPDATE swarm_tasks SET wave_id = ?, worktree_name = ? WHERE id = ?", [
      opts.wave_id,
      py_str(wt["name"]),
      task_id,
    ]);
  }
}

// ---- integrate -------------------------------------------------------------------------------

export function integrate_wave(conn: DbConn, opts: IntegrateWaveOptions): Dict {
  const independent: boolean = Boolean(opts.independent);
  const verifier: string | null = opts.verifier ?? null;
  if ((independent || verifier) && !opts.review) {
    throw new Error("--independent/--verifier require --review");
  }
  const ts: number = now_ts(opts.now);
  const review: boolean = Boolean(opts.review);
  const cleanup: boolean = Boolean(opts.cleanup);
  const root: string | null = opts.root ?? null;
  const leader_epoch: number | null = opts.leader_epoch ?? null;

  return with_tx(conn, (c: DbConn): Dict => {
    const wave: Dict = _open_wave(c, opts.wave_id, leader_epoch, ts);
    const proj: string = py_str(wave["project"]);
    const integ: Row = _integration_row(c, wave);
    const integ_path: string = str_col(integ, "path") ?? "";
    const plan: [string, string | null] | null = review
      ? plan_wave_review(c, { wave, verifier, independent })
      : null;

    const merged: Dict[] = [];
    const skipped: Dict[] = [];
    let conflict: Dict | null = null;
    const tasks: Row[] = fetch_all(
      c,
      "SELECT * FROM swarm_tasks WHERE wave_id = ? AND state = 'done' AND merged_at IS NULL " +
        "AND worktree_name IS NOT NULL ORDER BY created_at ASC, rowid ASC",
      [py_str(wave["id"])],
    );
    for (const t of tasks) {
      const src: Row | undefined = _active_worktree(c, proj, str_col(t, "worktree_name"));
      const src_branch: string | null = src === undefined ? null : str_col(src, "branch_name");
      if (src === undefined || src_branch === null || src_branch === "") {
        skipped.push({
          task_id: str_col(t, "id") ?? "",
          slice: str_col(t, "workstream") ?? "",
          reason: "worktree removed",
        });
        continue;
      }
      const proc = _run_git(
        integ_path,
        "merge",
        "--no-ff",
        "-m",
        `Merge ${src_branch} (wave ${py_str(wave["id"])})`,
        src_branch,
      );
      if (proc.returncode !== 0) {
        _run_git(integ_path, "merge", "--abort");
        conflict = {
          task_id: str_col(t, "id") ?? "",
          slice: str_col(t, "workstream") ?? "",
          branch: src_branch,
          output: (proc.stdout + proc.stderr).trim().slice(0, 1000),
        };
        break;
      }
      run_stmt(c, "UPDATE swarm_tasks SET merged_at = ?, updated_at = ? WHERE id = ?", [
        ts,
        ts,
        str_col(t, "id") ?? "",
      ]);
      merged.push({
        task_id: str_col(t, "id") ?? "",
        slice: str_col(t, "workstream") ?? "",
        branch: src_branch,
      });
    }

    const cleaned: string[] = [];
    const cleanup_errors: Array<{ name: string; error: string }> = [];
    if (cleanup) {
      for (const t of fetch_all(
        c,
        "SELECT DISTINCT worktree_name FROM swarm_tasks WHERE wave_id = ? AND merged_at IS NOT NULL " +
          "AND worktree_name IS NOT NULL",
        [py_str(wave["id"])],
      )) {
        const src: Row | undefined = _active_worktree(c, proj, str_col(t, "worktree_name"));
        if (src === undefined) {
          continue;
        }
        try {
          remove_worktree_tx(c, {
            row: src,
            actor_session: opts.session_id,
            merged_into: py_str(wave["integration_branch"]),
            ts,
          });
          cleaned.push(str_col(src, "name") ?? "");
        } catch (e: unknown) {
          if (e instanceof WorktreeError) {
            cleanup_errors.push({
              name: str_col(src, "name") ?? "",
              error: e.message,
            });
          } else {
            throw e;
          }
        }
      }
    }

    let review_rec: Dict | null = null;
    if (plan !== null && conflict === null) {
      const [plan_verifier, plan_vendors] = plan;
      review_rec = create_wave_review_task(c, {
        wave,
        master: opts.session_id,
        verifier: plan_verifier,
        vendors: plan_vendors,
        independent,
        ts,
        root,
      });
    }
    record_audit(
      c,
      proj,
      "wave.integrated",
      opts.session_id,
      `Wave ${py_str(wave["id"])} integrated ${merged.length} slice(s)` +
        (conflict !== null ? `, conflict on ${py_str(conflict["slice"])}` : ""),
      {
        wave_id: wave["id"] ?? null,
        merged: merged.map((m: Dict): unknown => m["task_id"]),
      },
      ts,
    );
    return {
      wave_id: wave["id"] ?? null,
      ok: conflict === null,
      merged,
      skipped,
      conflict,
      cleaned,
      cleanup_errors,
      review: review_rec,
    };
  });
}

// ---- land / abandon --------------------------------------------------------------------------

function _checked_out_branch(repo_root: string): string | null {
  const proc = _run_git(repo_root, "symbolic-ref", "--short", "-q", "HEAD");
  return proc.returncode === 0 ? proc.stdout.trim() || null : null;
}

function _fast_forward_base(repo_root: string, base: string, integration: string): void {
  /** ff-only `base` to `integration`; never forces. */
  let proc: { returncode: number; stdout: string; stderr: string };
  if (_checked_out_branch(repo_root) === base) {
    const status = _run_git(repo_root, "status", "--porcelain");
    if (status.returncode !== 0 || status.stdout.trim()) {
      throw _err("LAND_REFUSED", `${base} is checked out in ${repo_root} with a dirty tree`);
    }
    proc = _run_git(repo_root, "merge", "--ff-only", integration);
  } else {
    proc = _run_git(repo_root, "fetch", ".", `${integration}:${base}`);
  }
  if (proc.returncode !== 0) {
    const lines: string[] = (proc.stderr || proc.stdout || "git refused").trim().split("\n");
    const last_line: string | undefined = lines[lines.length - 1];
    throw _err(
      "LAND_REFUSED",
      `cannot fast-forward ${base} to ${integration}: ${last_line ?? ""}`,
    );
  }
}

export function land_wave(conn: DbConn, opts: LandWaveOptions): Dict {
  const ts: number = now_ts(opts.now);
  const force: boolean = Boolean(opts.force);
  const keep_worktree: boolean = Boolean(opts.keep_worktree);
  const leader_epoch: number | null = opts.leader_epoch ?? null;

  return with_tx(conn, (c: DbConn): Dict => {
    const wave: Dict = _open_wave(c, opts.wave_id, leader_epoch, ts);
    const proj: string = py_str(wave["project"]);
    const review: Row | undefined = fetch_one(
      c,
      "SELECT id, state, created_at FROM swarm_tasks WHERE wave_id = ? AND worktree_name IS NULL " +
        "ORDER BY created_at DESC, rowid DESC LIMIT 1",
      [py_str(wave["id"])],
    );
    if (review !== undefined && str_col(review, "state") !== "done" && !force) {
      throw _err(
        "REVIEW_PENDING",
        `Review ${str_col(review, "id") ?? ""} is ${str_col(review, "state") ?? ""}; pass --force to override`,
      );
    }
    const last_merge_row: Row | undefined = fetch_one(
      c,
      "SELECT MAX(merged_at) AS max_merged_at FROM swarm_tasks WHERE wave_id = ? AND worktree_name IS NOT NULL",
      [py_str(wave["id"])],
    );
    const last_merge: number | null =
      last_merge_row === undefined
        ? null
        : typeof last_merge_row["max_merged_at"] === "number" ||
            typeof last_merge_row["max_merged_at"] === "bigint"
          ? int_col(last_merge_row, "max_merged_at")
          : null;
    if (
      review !== undefined &&
      last_merge !== null &&
      last_merge > int_col(review, "created_at") &&
      !force
    ) {
      throw _err(
        "REVIEW_PENDING",
        `Review ${str_col(review, "id") ?? ""} predates later merges; re-run integrate --review`,
      );
    }
    const unmerged_row: Row | undefined = fetch_one(
      c,
      "SELECT COUNT(*) AS n FROM swarm_tasks WHERE wave_id = ? AND worktree_name IS NOT NULL " +
        "AND state = 'done' AND merged_at IS NULL",
      [py_str(wave["id"])],
    );
    const unmerged: number = unmerged_row === undefined ? 0 : int_col(unmerged_row, "n");
    if (unmerged && !force) {
      throw _err(
        "LAND_REFUSED",
        `${unmerged} done slice(s) are not merged; integrate first or pass --force`,
      );
    }
    const integ: Row = _integration_row(c, wave);
    _fast_forward_base(
      str_col(integ, "repo_root") ?? "",
      py_str(wave["base_ref"]),
      py_str(wave["integration_branch"]),
    );
    run_stmt(c, "UPDATE swarm_waves SET state = 'landed', updated_at = ? WHERE id = ?", [
      ts,
      py_str(wave["id"]),
    ]);
    const released: string[] = _release_wave_leases(c, wave);
    let removed: boolean = false;
    let remove_error: string | null = null;
    if (!keep_worktree) {
      try {
        remove_worktree_tx(c, {
          row: integ,
          actor_session: opts.session_id,
          merged_into: py_str(wave["base_ref"]),
          ts,
        });
        removed = true;
      } catch (e: unknown) {
        if (e instanceof WorktreeError) {
          remove_error = e.message;
        } else {
          throw e;
        }
      }
    }
    record_audit(
      c,
      proj,
      "wave.landed",
      opts.session_id,
      `Wave ${py_str(wave["id"])} landed: ${py_str(wave["base_ref"])} <- ${py_str(wave["integration_branch"])}`,
      { wave_id: wave["id"] ?? null, forced: force },
      ts,
    );
    return {
      wave_id: wave["id"] ?? null,
      state: "landed",
      base_ref: wave["base_ref"] ?? null,
      worktree_removed: removed,
      worktree_remove_error: remove_error,
      released_leases: released,
    };
  });
}

export function abandon_wave(conn: DbConn, opts: AbandonWaveOptions): Dict {
  const ts: number = now_ts(opts.now);
  const leader_epoch: number | null = opts.leader_epoch ?? null;
  return with_tx(conn, (c: DbConn): Dict => {
    const wave: Dict = _open_wave(c, opts.wave_id, leader_epoch, ts);
    run_stmt(c, "UPDATE swarm_waves SET state = 'abandoned', updated_at = ? WHERE id = ?", [
      ts,
      py_str(wave["id"]),
    ]);
    const released: string[] = _release_wave_leases(c, wave);
    record_audit(
      c,
      py_str(wave["project"]),
      "wave.abandoned",
      opts.session_id,
      `Wave ${py_str(wave["id"])} abandoned`,
      { wave_id: wave["id"] ?? null },
      ts,
    );
    return { wave_id: wave["id"] ?? null, state: "abandoned", released_leases: released };
  });
}

// ---- failover --------------------------------------------------------------------------------

/** Move open waves' epoch, integration worktree owner and leases to the new leader. */
export function adopt_open_waves_tx(conn: DbConn, opts: AdoptOpenWavesTxOptions): string[] {
  const previous_leader: string | null = opts.previous_leader ?? null;
  const sess: Row | undefined = fetch_one(
    conn,
    "SELECT pid, pid_start FROM sessions WHERE session_id = ?",
    [opts.session_id],
  );
  const adopted: string[] = [];
  for (const wave of fetch_all(
    conn,
    "SELECT * FROM swarm_waves WHERE project = ? AND state = 'open'",
    [opts.project],
  )) {
    const wave_d: Dict = to_dict(wave) ?? {};
    run_stmt(conn, "UPDATE swarm_waves SET leader_epoch = ?, updated_at = ? WHERE id = ?", [
      opts.epoch,
      opts.ts,
      str_col(wave, "id") ?? "",
    ]);
    const integ_name: unknown = wave_d["integration_worktree"];
    const integ: Row | undefined = _active_worktree(
      conn,
      opts.project,
      typeof integ_name === "string" ? integ_name : null,
    );
    if (integ === undefined || sess === undefined) {
      continue;
    }
    const previous: string = str_col(integ, "owner_session_id") ?? "";
    if (previous === opts.session_id) {
      continue;
    }
    const prev_row: Row | undefined = fetch_one(
      conn,
      "SELECT pid, pid_start FROM sessions WHERE session_id = ?",
      [previous],
    );
    const prev_alive: boolean =
      prev_row !== undefined &&
      is_pid_alive(int_col(prev_row, "pid"), str_col(prev_row, "pid_start") ?? "");
    if (prev_alive && previous !== previous_leader) {
      continue; // a live non-leader wave owner keeps its wave
    }
    // The departed master's integration worktree, plus slice worktrees it still owns, move over.
    for (const row of _wave_worktree_rows(conn, wave_d)) {
      if (str_col(row, "owner_session_id") !== previous) {
        continue;
      }
      run_stmt(conn, "UPDATE worktrees SET owner_session_id = ? WHERE id = ?", [
        opts.session_id,
        str_col(row, "id") ?? "",
      ]);
      const ids: string[] = parse_string_array(row["bound_leases_json"] ?? null);
      if (ids.length > 0) {
        const qmarks: string = ids.map((): string => "?").join(",");
        run_stmt(
          conn,
          `UPDATE leases SET holder_session_id = ?, holder_pid = ?, holder_pid_start = ?, ` +
            `leader_epoch = ? WHERE id IN (${qmarks})`,
          [
            opts.session_id,
            sess["pid"] ?? null,
            sess["pid_start"] ?? null,
            opts.epoch,
            ...ids,
          ],
        );
      }
    }
    adopted.push(str_col(wave, "id") ?? "");
    record_audit(
      conn,
      opts.project,
      "wave.adopted",
      opts.session_id,
      `${opts.session_id} adopted wave ${str_col(wave, "id") ?? ""} from ${previous}`,
      { wave_id: str_col(wave, "id") ?? "", epoch: opts.epoch },
      opts.ts,
    );
  }
  return adopted;
}

