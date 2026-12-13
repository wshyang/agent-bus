/** Firewall-bounded portable Context Packs with safe zero-copy read-only artifact bundles.
 *
 * TS port of `src/agent_bus/context_packs.py`. Public names mirror Python
 * 1:1; Python keyword-only arguments become one options object.
 * `CONTEXT_PACK_LIMIT_BYTES` mirrors `agent_bus/__init__.py` (landed modules
 * define their own `__init__` constants the same way, e.g. leases.ts).
 */

import { chmodSync, copyFileSync, linkSync, lstatSync, mkdirSync, realpathSync, rmSync, statSync, utimesSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";

import { gen_id, immediate_tx, record_audit, row_to_dict } from "./db.ts";
import { FirewallError, validate_artifacts } from "./firewall.ts";
import { validate_alias } from "./identity.ts";
import { context_packs_dir, detect_project, ensure_root, normalize_project } from "./paths.ts";

/** SQLite connection (Python `sqlite3.Connection` analogue). */
export type DbConn = DatabaseSync;
/** Bindable SQL parameter. */
export type SqlParam = string | number | bigint | null | Uint8Array;
/** One result row (Python `sqlite3.Row` analogue). */
export type Row = Record<string, SQLOutputValue>;
/** Python `dict[str, Any]` return shape. */
export type Dict = Record<string, unknown>;

/** Hard summary-size limit, mirrored from `agent_bus/__init__.py`. */
export const CONTEXT_PACK_LIMIT_BYTES = 8192;

const _PACK_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;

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

// ---------------------------------------------------------------------------
// Pack helpers
// ---------------------------------------------------------------------------

export function _safe_pack_name(name: string): string {
  const cleaned: string = name.trim().replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  if (!cleaned || !_PACK_NAME_RE.test(cleaned.slice(0, 64))) {
    throw new FirewallError("INVALID_CONTEXT_PACK", `Invalid context pack name: ${py_repr(name)}`);
  }
  return cleaned.slice(0, 64);
}

/** `shutil.copy2` analogue: contents plus atime/mtime (mode is forced read-only after). */
function _copy2(src: string, dst: string): void {
  copyFileSync(src, dst);
  const st = statSync(src);
  utimesSync(dst, st.atime, st.mtime);
}

export function _bundle_file_readonly(src: string, dst: string, bus_root_resolved: string): void {
  /** Hardlink files already inside bus_root; copy external files so workspace perms stay intact. */
  const src_resolved: string = _resolve(src);
  const rel: string = path.relative(bus_root_resolved, src_resolved);
  const inside_bus: boolean =
    rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));

  if (inside_bus) {
    try {
      linkSync(src_resolved, dst);
    } catch (e: unknown) {
      const code: string | undefined =
        e instanceof Error ? (e as NodeJS.ErrnoException).code : undefined;
      if (code !== "EXDEV") {
        throw e;
      }
      _copy2(src_resolved, dst);
    }
  } else {
    _copy2(src_resolved, dst);
  }
  chmodSync(dst, 0o400);
}

export function _format_pack_row(row: Row | Dict): Dict {
  const d: Dict = { ...row };
  for (const key of ["files_json", "artifacts_json"] as const) {
    const out_key: string = key.slice(0, -5);
    const raw: unknown = d[key];
    const text: string = typeof raw === "string" && raw ? raw : "[]";
    try {
      d[out_key] = JSON.parse(text) as unknown;
    } catch {
      d[out_key] = [];
    }
  }
  return d;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export interface CreateContextPackOptions {
  creator_session: string;
  name: string;
  summary: string;
  project?: string | null | undefined;
  files?: readonly string[] | null | undefined;
  artifacts?: readonly string[] | null | undefined;
  now?: number | null | undefined;
  root?: string | null | undefined;
}

export interface ListContextPacksOptions {
  project?: string | null | undefined;
  limit?: number | null | undefined;
}

export interface ResolveForkPackOptions {
  fork_ref: string;
  project: string;
}

export function create_context_pack(conn: DbConn, opts: CreateContextPackOptions): Dict {
  const clean_name: string = _safe_pack_name(opts.name);
  const summary_text: string = opts.summary.trim();
  if (!summary_text) {
    throw new FirewallError("EMPTY_BODY", "Context pack summary cannot be empty");
  }
  const summary_bytes: number = new TextEncoder().encode(summary_text).length;
  if (summary_bytes > CONTEXT_PACK_LIMIT_BYTES) {
    throw new FirewallError(
      "BODY_TOO_LARGE",
      `Context pack summary is ${summary_bytes} bytes (hard limit: ${CONTEXT_PACK_LIMIT_BYTES} bytes).`,
    );
  }

  const artifacts_opt: string[] | null = opts.artifacts ? [...opts.artifacts] : null;
  const verified_artifacts: string[] = validate_artifacts(artifacts_opt);
  const clean_files: string[] = (opts.files ?? [])
    .map((f: string): string => String(f).trim())
    .filter((f: string): boolean => f.length > 0);
  const ts: number = now_ts(opts.now);
  const pack_id: string = gen_id("ctx");
  const root: string | null = opts.root ?? null;
  const bus_resolved: string = _resolve(ensure_root(root));

  const pack_dir: string = path.join(context_packs_dir(root), pack_id);
  if (_is_symlink(pack_dir)) {
    throw new Error(`Refusing symlinked context pack dir: ${pack_dir}`);
  }
  mkdirSync(pack_dir, { mode: 0o700, recursive: true });
  if ((lstatSync(pack_dir).mode & 0o7777) !== 0o700) {
    chmodSync(pack_dir, 0o700);
  }

  const bundled_paths: string[] = [];
  const seen_names = new Set<string>();
  try {
    let idx: number = 0;
    for (const raw_src of verified_artifacts) {
      idx += 1;
      const src: string = raw_src;
      const base: string = path.basename(src).replace(/[^A-Za-z0-9._-]+/g, "_") || `artifact_${idx}`;
      const target_name: string = !seen_names.has(base) ? base : `${idx}_${base}`;
      seen_names.add(target_name);
      const dst: string = path.join(pack_dir, target_name);
      _bundle_file_readonly(src, dst, bus_resolved);
      bundled_paths.push(_resolve(dst));
    }

    return with_tx(conn, (c: DbConn): Dict => {
      const sess_row: Row | undefined = fetch_one(
        c,
        "SELECT project FROM sessions WHERE session_id = ?",
        [opts.creator_session],
      );
      const project_opt: string | null = opts.project ?? null;
      const eff_project: string = project_opt
        ? normalize_project(project_opt)
        : sess_row !== undefined
          ? py_str(sess_row["project"])
          : detect_project();
      run_stmt(
        c,
        "INSERT INTO context_packs(id, project, name, creator_session, summary, " +
          "summary_bytes, files_json, artifacts_json, created_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [
          pack_id,
          eff_project,
          clean_name,
          opts.creator_session,
          summary_text,
          summary_bytes,
          JSON.stringify(clean_files),
          JSON.stringify(bundled_paths),
          ts,
        ],
      );
      if (sess_row !== undefined) {
        run_stmt(c, "UPDATE sessions SET last_context_pack_id = ? WHERE session_id = ?", [
          pack_id,
          opts.creator_session,
        ]);
      }
      record_audit(
        c,
        eff_project,
        "context_pack.created",
        opts.creator_session,
        `${opts.creator_session} created context pack ${pack_id} (${clean_name})`,
        { id: pack_id, summary_bytes, artifacts: bundled_paths.length },
        ts,
      );
      const row: Row | undefined = fetch_one(c, "SELECT * FROM context_packs WHERE id = ?", [pack_id]);
      return _format_pack_row(to_dict(row) ?? {});
    });
  } catch (e: unknown) {
    rmSync(pack_dir, { recursive: true, force: true });
    throw e;
  }
}

export function get_context_pack(conn: DbConn, pack_id: string): Dict {
  const row: Row | undefined = fetch_one(conn, "SELECT * FROM context_packs WHERE id = ?", [
    pack_id.trim(),
  ]);
  if (row === undefined) {
    throw new FirewallError("CONTEXT_PACK_NOT_FOUND", `Context pack not found: ${pack_id}`);
  }
  return _format_pack_row(to_dict(row) ?? {});
}

export function list_context_packs(conn: DbConn, opts: ListContextPacksOptions = {}): Dict[] {
  let sql: string = "SELECT * FROM context_packs WHERE 1=1";
  const params: SqlParam[] = [];
  const project_opt: string | null = opts.project ?? null;
  if (project_opt) {
    sql += " AND project = ?";
    params.push(normalize_project(project_opt));
  }
  sql += " ORDER BY created_at DESC LIMIT ?";
  params.push(opts.limit ?? 50);
  const rows: Row[] = fetch_all(conn, sql, params);
  return rows.map((r: Row): Dict => _format_pack_row(to_dict(r) ?? {}));
}

export function resolve_fork_pack(conn: DbConn, opts: ResolveForkPackOptions): Dict {
  /** Resolve `--fork <pack_id|@alias|session_id>` inside an active DB connection. */
  const fork_ref: string = opts.fork_ref;
  const ref: string = fork_ref.trim();
  if (!ref) {
    throw new FirewallError("INVALID_CONTEXT_PACK", "Fork reference (--fork) cannot be empty");
  }
  const proj: string = normalize_project(opts.project);

  if (ref.startsWith("ctx_")) {
    return get_context_pack(conn, ref);
  }

  let target_session: string | null = null;
  if (ref.startsWith("@")) {
    const alias: string | null = validate_alias(ref);
    if (!alias) {
      throw new FirewallError("UNKNOWN_ALIAS", `Invalid alias in --fork: ${py_repr(fork_ref)}`);
    }
    const srow: Row | undefined = fetch_one(
      conn,
      "SELECT session_id, last_context_pack_id FROM sessions " +
        "WHERE project = ? AND alias = ? " +
        "ORDER BY CASE WHEN status != 'offline' THEN 0 ELSE 1 END, last_seen DESC LIMIT 1",
      [proj, alias],
    );
    if (srow === undefined) {
      throw new FirewallError(
        "UNKNOWN_ALIAS",
        `No session with alias @${alias} in project ${py_repr(proj)}`,
      );
    }
    const last_pack: string | null = str_col(srow, "last_context_pack_id");
    if (last_pack) {
      return get_context_pack(conn, last_pack);
    }
    target_session = str_col(srow, "session_id") ?? "";
  } else if (ref.includes(":")) {
    const srow: Row | undefined = fetch_one(
      conn,
      "SELECT session_id, last_context_pack_id FROM sessions WHERE session_id = ?",
      [ref],
    );
    const last_pack: string | null = srow !== undefined ? str_col(srow, "last_context_pack_id") : null;
    if (srow !== undefined && last_pack) {
      return get_context_pack(conn, last_pack);
    }
    target_session = ref;
  }

  if (target_session) {
    const prow: Row | undefined = fetch_one(
      conn,
      "SELECT * FROM context_packs WHERE project = ? AND creator_session = ? " +
        "ORDER BY created_at DESC LIMIT 1",
      [proj, target_session],
    );
    if (prow !== undefined) {
      return _format_pack_row(to_dict(prow) ?? {});
    }
    const ldr: Row | undefined = fetch_one(
      conn,
      "SELECT holder_session_id, checkpoint_path, checkpoint_summary, updated_at " +
        "FROM project_leaders WHERE project = ? AND holder_session_id = ?",
      [proj, target_session],
    );
    if (ldr !== undefined && (str_col(ldr, "checkpoint_summary") || str_col(ldr, "checkpoint_path"))) {
      const checkpoint_path: string | null = str_col(ldr, "checkpoint_path");
      const updated: SQLOutputValue | undefined = ldr["updated_at"];
      return {
        id: `ckpt:${proj}`,
        project: proj,
        name: "leader-checkpoint",
        creator_session: target_session,
        summary: str_col(ldr, "checkpoint_summary") ?? "",
        files: [],
        artifacts: checkpoint_path ? [checkpoint_path] : [],
        created_at: typeof updated === "number" ? Math.trunc(updated) : Number(updated ?? 0),
      };
    }
  }

  const row: Row | undefined = fetch_one(conn, "SELECT * FROM context_packs WHERE id = ?", [ref]);
  if (row !== undefined) {
    return _format_pack_row(to_dict(row) ?? {});
  }

  throw new FirewallError(
    "CONTEXT_PACK_NOT_FOUND",
    `No context pack or checkpoint found for --fork ${py_repr(fork_ref)} in project ${py_repr(proj)}`,
  );
}
