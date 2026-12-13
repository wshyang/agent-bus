/** Git Worktree Workspace lifecycle, atomic Lease binding, and safety guards.
 *
 * TS port of `src/agent_bus/worktrees.py`. Public names mirror Python 1:1;
 * Python keyword-only arguments become one options object; Python `ValueError`
 * becomes a plain `Error` with the same message. Git runs via `execFile`
 * argv only (never a shell), mirroring `subprocess.run(capture_output=True)`.
 */

import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";

import { gen_id, immediate_tx, record_audit, row_to_dict } from "./db.ts";
import { acquire_leases_tx, DEFAULT_LEASE_TTL } from "./leases.ts";
import { reap_stale } from "./liveness.ts";
import { detect_project, detect_repo_root, normalize_project, worktrees_dir } from "./paths.ts";

/** SQLite connection (Python `sqlite3.Connection` analogue). */
export type DbConn = DatabaseSync;
/** Bindable SQL parameter. */
export type SqlParam = string | number | bigint | null | Uint8Array;
/** One result row (Python `sqlite3.Row` analogue). */
export type Row = Record<string, SQLOutputValue>;
/** Python `dict[str, Any]` return shape. */
export type Dict = Record<string, unknown>;

export const ALLOWED_WORKTREE_MODES: readonly string[] = ["share", "branch"];

const _WORKTREE_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;

export class WorktreeError extends Error {
  code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "WorktreeError";
    this.code = code;
  }
}

export const GIT_TIMEOUT_SECS = 15;
export const GIT_TIMEOUT_RC = 124;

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

/** Bindable SQL parameter from an untyped row value (NULL/undefined -> SQL NULL). */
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

function now_ts(now: number | null | undefined): number {
  return now === null || now === undefined ? Math.floor(Date.now() / 1000) : now;
}

/** `Path.expanduser()` for "~" and "~/..." (the forms Python callers pass). */
function _expanduser(p: string): string {
  if (p === "~") {
    return homedir();
  }
  if (p.startsWith("~/")) {
    return path.join(homedir(), p.slice(2));
  }
  return p;
}

/** Non-strict `Path.resolve()`: realpath when possible, lexical otherwise. */
function _resolve(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function _is_symlink(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Parse a JSON string-array column; malformed / non-array values read as []. */
function _parse_id_list(raw: unknown): string[] {
  const text: string = typeof raw === "string" ? raw : "";
  try {
    const parsed: unknown = JSON.parse(text || "[]") as unknown;
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.map((v: unknown): string => py_str(v));
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Lease sharing
// ---------------------------------------------------------------------------

export function unshared_lease_ids(
  conn: DbConn,
  ids: readonly string[],
  exclude_worktree_ids: ReadonlySet<string>,
): string[] {
  /** Lease ids not bound by any other active worktree.
   *
   * A same-session lease on the same glob is shared by later worktrees
   * (e.g. a wave fix round); keep those.
   */
  const still_bound = new Set<string>();
  for (const other of fetch_all(
    conn,
    "SELECT id, bound_leases_json FROM worktrees WHERE status = 'active'",
  )) {
    if (exclude_worktree_ids.has(py_str(other["id"]))) {
      continue;
    }
    for (const lid of _parse_id_list(other["bound_leases_json"] ?? null)) {
      still_bound.add(lid);
    }
  }
  return ids.filter((lid: string): boolean => !still_bound.has(lid));
}

// ---------------------------------------------------------------------------
// Name + git plumbing
// ---------------------------------------------------------------------------

export function _validate_name(name: string): string {
  const cleaned: string = name.trim();
  if (!_WORKTREE_NAME_RE.test(cleaned) || cleaned === "." || cleaned === "..") {
    throw new WorktreeError(
      "INVALID_WORKTREE_NAME",
      `Invalid worktree name ${py_repr(name)}: must match ${_WORKTREE_NAME_RE.source}`,
    );
  }
  return cleaned;
}

/** Python `subprocess.CompletedProcess[str]` analogue (fields waves.ts reads). */
export interface GitResult {
  returncode: number;
  stdout: string;
  stderr: string;
}

function _to_text(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (value instanceof Uint8Array) {
    return new TextDecoder().decode(value);
  }
  return "";
}

export function _run_git(cwd: string, ...args: string[]): GitResult {
  try {
    const stdout: string = execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      timeout: GIT_TIMEOUT_SECS * 1000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { returncode: 0, stdout, stderr: "" };
  } catch (e: unknown) {
    const err = e as NodeJS.ErrnoException & {
      status?: unknown;
      stdout?: unknown;
      stderr?: unknown;
      killed?: unknown;
    };
    if (err.killed === true || err.code === "ETIMEDOUT") {
      // Callers already handle non-zero exits (e.g. integrate aborts the merge); a traceback would not.
      const first: string | undefined = args[0];
      return {
        returncode: GIT_TIMEOUT_RC,
        stdout: "",
        stderr: `git ${first ?? ""} timed out after ${GIT_TIMEOUT_SECS}s`,
      };
    }
    return {
      returncode: typeof err.status === "number" ? err.status : 1,
      stdout: _to_text(err.stdout),
      stderr: _to_text(err.stderr),
    };
  }
}

// ---------------------------------------------------------------------------
// Cleanliness probe
// ---------------------------------------------------------------------------

export interface WorktreeProbe {
  exists: boolean;
  clean: boolean;
  dirty_files: string[];
  unmerged_commits: number;
  changed_files: string[];
}

export function _probe_cleanliness(
  wt_path: string,
  repo_root: string,
  base_ref: string,
  merged_into: string | null = null,
): WorktreeProbe {
  if (!existsSync(wt_path)) {
    return {
      exists: false,
      clean: true,
      dirty_files: [],
      unmerged_commits: 0,
      changed_files: [],
    };
  }

  const status_proc: GitResult = _run_git(wt_path, "status", "--porcelain", "--untracked-files=normal");
  const dirty_files: string[] = [];
  const untracked_files: string[] = [];
  if (status_proc.returncode === 0) {
    for (const line of status_proc.stdout.split("\n")) {
      if (!line.trim()) {
        continue;
      }
      const code: string = line.slice(0, 2);
      let rel: string = line.slice(3).trim();
      if (rel.includes(" -> ")) {
        rel = (rel.split(" -> ")[1] ?? rel).trim();
      }
      dirty_files.push(rel);
      if (code === "??") {
        untracked_files.push(rel);
      }
    }
  }

  let unmerged_commits: number = 0;
  const head_proc: GitResult = _run_git(wt_path, "rev-parse", "HEAD");
  // --merged-into: measure unmerged commits against that ref instead of repo_root HEAD.
  const main_head_proc: GitResult = merged_into
    ? _run_git(repo_root, "rev-parse", "--verify", "-q", `${merged_into}^{commit}`)
    : _run_git(repo_root, "rev-parse", "HEAD");
  if (merged_into && main_head_proc.returncode !== 0) {
    // Fail closed: a typo'd ref must never make unmerged work look clean (removal deletes the branch).
    throw new WorktreeError(
      "UNKNOWN_REF",
      `--merged-into ${py_repr(merged_into)} is not a commit in ${repo_root}`,
    );
  }
  let rev_ok: boolean = false;
  if (head_proc.returncode === 0 && main_head_proc.returncode === 0) {
    const wt_head: string = head_proc.stdout.trim();
    const main_head: string = main_head_proc.stdout.trim();
    if (wt_head && main_head) {
      const rev_proc: GitResult = _run_git(repo_root, "rev-list", "--count", `${main_head}..${wt_head}`);
      if (rev_proc.returncode === 0 && /^\d+$/.test(rev_proc.stdout.trim())) {
        unmerged_commits = Number(rev_proc.stdout.trim());
        rev_ok = true;
      }
    }
  }
  if (merged_into && !rev_ok) {
    throw new WorktreeError(
      "MERGE_CHECK_FAILED",
      `Could not count commits of the worktree not in ${py_repr(merged_into)}`,
    );
  }

  const changed_set = new Set<string>(untracked_files);
  const diff_proc: GitResult = _run_git(wt_path, "diff", "--name-only", base_ref);
  if (diff_proc.returncode === 0) {
    for (const line of diff_proc.stdout.split("\n")) {
      const p: string = line.trim();
      if (p) {
        changed_set.add(p);
      }
    }
  } else {
    for (const f of dirty_files) {
      changed_set.add(f);
    }
  }

  const clean: boolean = dirty_files.length === 0 && unmerged_commits === 0;
  return {
    exists: true,
    clean,
    dirty_files: [...new Set(dirty_files)].sort(),
    unmerged_commits,
    changed_files: [...changed_set].sort(),
  };
}

export function _enrich_worktree_row(row: Dict): Dict {
  const out: Dict = { ...row };
  out["bound_leases"] = _parse_id_list(out["bound_leases_json"] ?? null);
  const probe: WorktreeProbe = _probe_cleanliness(
    py_str(out["path"]),
    py_str(out["repo_root"]),
    py_str(out["base_ref"]),
  );
  return { ...out, ...probe };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export interface CreateWorktreeOptions {
  session_id: string;
  name: string;
  mode?: string | null | undefined;
  base_ref?: string | null | undefined;
  project?: string | null | undefined;
  cwd?: string | null | undefined;
  globs?: readonly string[] | null | undefined;
  resources?: readonly string[] | null | undefined;
  lease_ttl?: number | null | undefined;
  branch_name?: string | null | undefined;
  now?: number | null | undefined;
  root?: string | null | undefined;
}

export interface ListWorktreesOptions {
  project?: string | null | undefined;
  include_removed?: boolean | null | undefined;
  now?: number | null | undefined;
}

export interface InspectWorktreeOptions {
  name: string;
  project?: string | null | undefined;
}

export interface DetectWorktreeConflictsOptions {
  project?: string | null | undefined;
}

export interface RemoveWorktreeTxOptions {
  row: Row;
  actor_session: string | null | undefined;
  force?: boolean | null | undefined;
  merged_into?: string | null | undefined;
  ts: number;
}

export interface RemoveWorktreeOptions {
  name: string;
  project?: string | null | undefined;
  actor_session?: string | null | undefined;
  force?: boolean | null | undefined;
  merged_into?: string | null | undefined;
  now?: number | null | undefined;
}

export function create_worktree(conn: DbConn, opts: CreateWorktreeOptions): Dict {
  const clean_name: string = _validate_name(opts.name);
  const mode: string = opts.mode ?? "share";
  if (!ALLOWED_WORKTREE_MODES.includes(mode)) {
    throw new WorktreeError(
      "INVALID_MODE",
      `Invalid worktree mode ${py_repr(mode)}. Allowed: ${ALLOWED_WORKTREE_MODES.join(", ")}`,
    );
  }

  const cwd_opt: string | null = opts.cwd ?? null;
  const eff_cwd: string = cwd_opt ? _resolve(_expanduser(cwd_opt)) : _resolve(process.cwd());
  const repo_root: string | null = detect_repo_root(eff_cwd);
  if (repo_root === null) {
    throw new WorktreeError("NOT_A_GIT_REPO", `Directory ${eff_cwd} is not inside a Git repository`);
  }

  const project_opt: string | null = opts.project ?? null;
  const proj: string = project_opt ? normalize_project(project_opt) : detect_project(repo_root);
  const ts: number = now_ts(opts.now);
  const base_ref: string = opts.base_ref ?? "HEAD";
  const root: string | null = opts.root ?? null;

  const proj_dir: string = path.join(worktrees_dir(root), proj);
  if (_is_symlink(proj_dir)) {
    throw new WorktreeError("UNSAFE_PATH", `Refusing symlinked worktree dir: ${proj_dir}`);
  }
  mkdirSync(proj_dir, { mode: 0o700, recursive: true });
  if ((lstatSync(proj_dir).mode & 0o7777) !== 0o700) {
    chmodSync(proj_dir, 0o700);
  }

  const wt_path: string = path.join(proj_dir, clean_name);
  if (_is_symlink(wt_path)) {
    throw new WorktreeError("UNSAFE_PATH", `Refusing symlinked worktree path: ${wt_path}`);
  }

  let branch_name: string | null = null;
  if (mode === "branch") {
    const branch_opt: string | null = opts.branch_name ?? null;
    branch_name = branch_opt ? branch_opt : `agent-bus/${proj}/${clean_name}`;
  }
  const wt_id: string = gen_id("wt");

  return with_tx(conn, (c: DbConn): Dict => {
    reap_stale(c, ts);

    const sess: Row | undefined = fetch_one(
      c,
      "SELECT session_id, status FROM sessions WHERE session_id = ?",
      [opts.session_id],
    );
    if (sess === undefined) {
      throw new Error(
        `Session ${py_repr(opts.session_id)} is not registered. Run \`agent-bus register\` first.`,
      );
    }

    const existing: Row | undefined = fetch_one(
      c,
      "SELECT w.*, s.status AS owner_status FROM worktrees w " +
        "LEFT JOIN sessions s ON s.session_id = w.owner_session_id " +
        "WHERE w.project = ? AND w.name = ? AND w.status = 'active'",
      [proj, clean_name],
    );
    if (existing !== undefined) {
      const owner_status: string | null = str_col(existing, "owner_status");
      const owner_alive: boolean = owner_status !== null && owner_status !== "offline";
      const existing_path: string = py_str(existing["path"]);
      if (str_col(existing, "owner_session_id") === opts.session_id && existsSync(existing_path)) {
        return _enrich_worktree_row(to_dict(existing) ?? {});
      }
      if (owner_alive || existsSync(existing_path)) {
        throw new WorktreeError(
          "WORKTREE_CONFLICT",
          `Worktree ${py_repr(clean_name)} in project ${py_repr(proj)} is already active ` +
            `(owner=${py_str(existing["owner_session_id"])})`,
        );
      }
      run_stmt(c, "UPDATE worktrees SET status = 'removed', removed_at = ? WHERE id = ?", [
        ts,
        sql_param(existing["id"]),
      ]);
    }

    if (existsSync(wt_path)) {
      throw new WorktreeError("WORKTREE_CONFLICT", `Worktree path already exists on disk: ${wt_path}`);
    }

    let bound_lease_ids: string[] = [];
    const globs_opt: readonly string[] | null = opts.globs ?? null;
    const resources_opt: readonly string[] | null = opts.resources ?? null;
    if ((globs_opt !== null && globs_opt.length > 0) || (resources_opt !== null && resources_opt.length > 0)) {
      const granted: Dict[] = acquire_leases_tx(c, {
        session_id: opts.session_id,
        project: proj,
        globs: globs_opt,
        resources: resources_opt,
        ttl: opts.lease_ttl ?? DEFAULT_LEASE_TTL,
        now: ts,
      });
      bound_lease_ids = granted.map((g: Dict): string => py_str(g["id"]));
    }

    const proc: GitResult =
      mode === "share"
        ? _run_git(repo_root, "worktree", "add", "--detach", wt_path, base_ref)
        : _run_git(repo_root, "worktree", "add", "-b", branch_name ?? "", wt_path, base_ref);
    if (proc.returncode !== 0) {
      const err_msg: string = (proc.stderr || proc.stdout || "git worktree add failed").trim();
      const code: string = err_msg.includes("already exists") ? "WORKTREE_CONFLICT" : "GIT_ERROR";
      throw new WorktreeError(code, err_msg);
    }

    run_stmt(
      c,
      "INSERT INTO worktrees(id, project, name, mode, path, repo_root, base_ref, " +
        "branch_name, owner_session_id, bound_leases_json, status, created_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)",
      [
        wt_id,
        proj,
        clean_name,
        mode,
        _resolve(wt_path),
        _resolve(repo_root),
        base_ref,
        branch_name,
        opts.session_id,
        JSON.stringify(bound_lease_ids),
        ts,
      ],
    );
    record_audit(
      c,
      proj,
      "worktree.created",
      opts.session_id,
      `${opts.session_id} created ${mode} worktree ${clean_name} at ${wt_path}`,
      {
        id: wt_id,
        name: clean_name,
        mode,
        branch_name,
        bound_leases: bound_lease_ids,
      },
      ts,
    );
    const row: Row | undefined = fetch_one(c, "SELECT * FROM worktrees WHERE id = ?", [wt_id]);
    return _enrich_worktree_row(to_dict(row) ?? {});
  });
}

export function list_worktrees(conn: DbConn, opts: ListWorktreesOptions = {}): Dict[] {
  const ts: number = now_ts(opts.now);
  const rows: Row[] = with_tx(conn, (c: DbConn): Row[] => {
    reap_stale(c, ts);
    let sql: string =
      "SELECT w.*, s.alias AS owner_alias, s.status AS owner_status " +
      "FROM worktrees w LEFT JOIN sessions s ON s.session_id = w.owner_session_id " +
      "WHERE 1=1";
    const params: SqlParam[] = [];
    const project_opt: string | null = opts.project ?? null;
    if (project_opt) {
      sql += " AND w.project = ?";
      params.push(normalize_project(project_opt));
    }
    if (!opts.include_removed) {
      sql += " AND w.status = 'active'";
    }
    sql += " ORDER BY w.project, w.created_at ASC";
    return fetch_all(c, sql, params);
  });
  return rows.map((r: Row): Dict => _enrich_worktree_row(to_dict(r) ?? {}));
}

export function inspect_worktree(conn: DbConn, opts: InspectWorktreeOptions): Dict {
  const clean_name: string = _validate_name(opts.name);
  const project_opt: string | null = opts.project ?? null;
  const proj: string = project_opt ? normalize_project(project_opt) : detect_project();
  const row: Row | undefined = fetch_one(
    conn,
    "SELECT w.*, s.alias AS owner_alias, s.status AS owner_status " +
      "FROM worktrees w LEFT JOIN sessions s ON s.session_id = w.owner_session_id " +
      "WHERE w.project = ? AND w.name = ? AND w.status = 'active'",
    [proj, clean_name],
  );
  if (row === undefined) {
    throw new WorktreeError(
      "WORKTREE_NOT_FOUND",
      `No active worktree ${py_repr(clean_name)} in project ${py_repr(proj)}`,
    );
  }
  return _enrich_worktree_row(to_dict(row) ?? {});
}

export function detect_worktree_conflicts(
  conn: DbConn,
  opts: DetectWorktreeConflictsOptions = {},
): Dict[] {
  const project_opt: string | null = opts.project ?? null;
  const proj: string = project_opt ? normalize_project(project_opt) : detect_project();
  const active: Dict[] = list_worktrees(conn, { project: proj, include_removed: false });
  const by_file = new Map<string, Set<string>>();
  for (const wt of active) {
    if (!wt["exists"]) {
      continue;
    }
    const changed: unknown = wt["changed_files"];
    if (!Array.isArray(changed)) {
      continue;
    }
    for (const rel of changed as unknown[]) {
      const file_path: string = py_str(rel);
      let owners: Set<string> | undefined = by_file.get(file_path);
      if (owners === undefined) {
        owners = new Set<string>();
        by_file.set(file_path, owners);
      }
      owners.add(py_str(wt["name"]));
    }
  }
  const conflicts: Dict[] = [];
  for (const file_path of [...by_file.keys()].sort()) {
    const owners: Set<string> | undefined = by_file.get(file_path);
    const sorted: string[] = owners !== undefined ? [...owners].sort() : [];
    if (sorted.length >= 2) {
      conflicts.push({ file: file_path, worktrees: sorted });
    }
  }
  return conflicts;
}

export function remove_worktree_tx(conn: DbConn, opts: RemoveWorktreeTxOptions): Dict {
  const row: Row = opts.row;
  const force: boolean = Boolean(opts.force ?? false);
  const merged_into: string | null = opts.merged_into ?? null;
  const ts: number = opts.ts;
  const wt_path: string = py_str(row["path"]);
  const repo_root: string = py_str(row["repo_root"]);
  const probe: WorktreeProbe = _probe_cleanliness(wt_path, repo_root, py_str(row["base_ref"]), merged_into);
  if (!probe.clean && !force) {
    const reasons: string[] = [];
    if (probe.dirty_files.length > 0) {
      reasons.push(`${probe.dirty_files.length} dirty file(s)`);
    }
    if (probe.unmerged_commits > 0) {
      reasons.push(`${probe.unmerged_commits} unmerged commit(s)`);
    }
    throw new WorktreeError(
      "DIRTY_WORKTREE",
      `Refusing to remove dirty/unmerged worktree ${py_repr(py_str(row["name"]))} (${reasons.join(", ")}). ` +
        "Commit/stash changes or pass --force.",
    );
  }

  if (existsSync(wt_path)) {
    const proc: GitResult = _run_git(repo_root, "worktree", "remove", "--force", wt_path);
    if (proc.returncode !== 0 && existsSync(wt_path)) {
      rmSync(wt_path, { recursive: true });
    }
  }
  _run_git(repo_root, "worktree", "prune");

  const branch_name: string | null = str_col(row, "branch_name");
  if (py_str(row["mode"]) === "branch" && branch_name) {
    _run_git(repo_root, "branch", "-D", branch_name);
  }

  let bound_ids: string[] = _parse_id_list(row["bound_leases_json"] ?? null);
  bound_ids = unshared_lease_ids(conn, bound_ids, new Set<string>([py_str(row["id"])]));
  if (bound_ids.length > 0) {
    const qm: string = bound_ids.map((): string => "?").join(",");
    run_stmt(conn, `DELETE FROM leases WHERE id IN (${qm})`, bound_ids);
  }

  run_stmt(conn, "UPDATE worktrees SET status = 'removed', removed_at = ? WHERE id = ?", [
    ts,
    sql_param(row["id"]),
  ]);
  record_audit(
    conn,
    py_str(row["project"]),
    "worktree.removed",
    opts.actor_session ?? null,
    `Removed worktree ${py_str(row["name"])} (forced=${force ? "True" : "False"})`,
    { id: sql_param(row["id"]), name: sql_param(row["name"]), forced: force },
    ts,
  );
  return {
    removed: true,
    id: row["id"] ?? null,
    name: row["name"] ?? null,
    project: row["project"] ?? null,
    forced: force,
    released_leases: bound_ids,
  };
}

export function remove_worktree(conn: DbConn, opts: RemoveWorktreeOptions): Dict {
  const clean_name: string = _validate_name(opts.name);
  const project_opt: string | null = opts.project ?? null;
  const proj: string = project_opt ? normalize_project(project_opt) : detect_project();
  const ts: number = now_ts(opts.now);
  return with_tx(conn, (c: DbConn): Dict => {
    const row: Row | undefined = fetch_one(
      c,
      "SELECT * FROM worktrees WHERE project = ? AND name = ? AND status = 'active'",
      [proj, clean_name],
    );
    if (row === undefined) {
      throw new WorktreeError(
        "WORKTREE_NOT_FOUND",
        `No active worktree ${py_repr(clean_name)} in project ${py_repr(proj)}`,
      );
    }
    return remove_worktree_tx(c, {
      row,
      actor_session: opts.actor_session ?? null,
      force: opts.force ?? false,
      merged_into: opts.merged_into ?? null,
      ts,
    });
  });
}
