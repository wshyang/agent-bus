"""Firewall-bounded portable Context Packs with safe zero-copy read-only artifact bundles."""

from __future__ import annotations

import errno
import json
import os
import re
import shutil
import sqlite3
import stat
import time
from pathlib import Path
from typing import Any

from . import CONTEXT_PACK_LIMIT_BYTES
from .db import gen_id, immediate_tx, record_audit, row_to_dict
from .firewall import FirewallError, validate_artifacts
from .identity import validate_alias
from .paths import context_packs_dir, detect_project, ensure_root, normalize_project

_PACK_NAME_RE = re.compile(r"^[A-Za-z0-9._-]{1,64}$")


def _safe_pack_name(name: str) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9._-]+", "-", name.strip()).strip("-")
    if not cleaned or not _PACK_NAME_RE.match(cleaned[:64]):
        raise FirewallError("INVALID_CONTEXT_PACK", f"Invalid context pack name: {name!r}")
    return cleaned[:64]


def _bundle_file_readonly(src: Path, dst: Path, bus_root_resolved: Path) -> None:
    """Hardlink files already inside bus_root; copy external files so workspace perms stay intact."""
    src_resolved = src.resolve()
    try:
        src_resolved.relative_to(bus_root_resolved)
        inside_bus = True
    except ValueError:
        inside_bus = False

    if inside_bus:
        try:
            os.link(str(src_resolved), str(dst))
        except OSError as exc:
            if exc.errno != errno.EXDEV:
                raise
            shutil.copy2(str(src_resolved), str(dst))
    else:
        shutil.copy2(str(src_resolved), str(dst))
    os.chmod(dst, 0o400)


def _format_pack_row(row: sqlite3.Row | dict[str, Any]) -> dict[str, Any]:
    d = dict(row)
    for key in ("files_json", "artifacts_json"):
        out_key = key[:-5]
        try:
            d[out_key] = json.loads(d.get(key) or "[]")
        except ValueError:
            d[out_key] = []
    return d


def create_context_pack(
    conn: sqlite3.Connection,
    *,
    creator_session: str,
    name: str,
    summary: str,
    project: str | None = None,
    files: list[str] | None = None,
    artifacts: list[str] | None = None,
    now: int | None = None,
    root: Path | None = None,
) -> dict[str, Any]:
    clean_name = _safe_pack_name(name)
    summary_text = summary.strip()
    if not summary_text:
        raise FirewallError("EMPTY_BODY", "Context pack summary cannot be empty")
    summary_bytes = len(summary_text.encode("utf-8"))
    if summary_bytes > CONTEXT_PACK_LIMIT_BYTES:
        raise FirewallError(
            "BODY_TOO_LARGE",
            f"Context pack summary is {summary_bytes} bytes (hard limit: {CONTEXT_PACK_LIMIT_BYTES} bytes).",
        )

    verified_artifacts = validate_artifacts(artifacts)
    clean_files = [str(f).strip() for f in (files or []) if str(f).strip()]
    ts = int(time.time()) if now is None else now
    pack_id = gen_id("ctx")
    bus_resolved = ensure_root(root).resolve()

    pack_dir = context_packs_dir(root) / pack_id
    if pack_dir.is_symlink():
        raise PermissionError(f"Refusing symlinked context pack dir: {pack_dir}")
    pack_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    if stat.S_IMODE(pack_dir.lstat().st_mode) != 0o700:
        os.chmod(pack_dir, 0o700)

    bundled_paths: list[str] = []
    seen_names: set[str] = set()
    try:
        for idx, raw_src in enumerate(verified_artifacts, start=1):
            src = Path(raw_src)
            base = re.sub(r"[^A-Za-z0-9._-]+", "_", src.name) or f"artifact_{idx}"
            target_name = base if base not in seen_names else f"{idx}_{base}"
            seen_names.add(target_name)
            dst = pack_dir / target_name
            _bundle_file_readonly(src, dst, bus_resolved)
            bundled_paths.append(str(dst.resolve()))

        with immediate_tx(conn):
            sess_row = conn.execute(
                "SELECT project FROM sessions WHERE session_id = ?", (creator_session,)
            ).fetchone()
            eff_project = (
                normalize_project(project)
                if project
                else (str(sess_row["project"]) if sess_row else detect_project())
            )
            conn.execute(
                "INSERT INTO context_packs(id, project, name, creator_session, summary, "
                "summary_bytes, files_json, artifacts_json, created_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    pack_id,
                    eff_project,
                    clean_name,
                    creator_session,
                    summary_text,
                    summary_bytes,
                    json.dumps(clean_files, separators=(",", ":")),
                    json.dumps(bundled_paths, separators=(",", ":")),
                    ts,
                ),
            )
            if sess_row is not None:
                conn.execute(
                    "UPDATE sessions SET last_context_pack_id = ? WHERE session_id = ?",
                    (pack_id, creator_session),
                )
            record_audit(
                conn,
                eff_project,
                "context_pack.created",
                creator_session,
                f"{creator_session} created context pack {pack_id} ({clean_name})",
                {"id": pack_id, "summary_bytes": summary_bytes, "artifacts": len(bundled_paths)},
                ts,
            )
            row = conn.execute("SELECT * FROM context_packs WHERE id = ?", (pack_id,)).fetchone()
            return _format_pack_row(row_to_dict(row) or {})
    except Exception:
        shutil.rmtree(pack_dir, ignore_errors=True)
        raise


def get_context_pack(conn: sqlite3.Connection, pack_id: str) -> dict[str, Any]:
    row = conn.execute(
        "SELECT * FROM context_packs WHERE id = ?", (pack_id.strip(),)
    ).fetchone()
    if row is None:
        raise FirewallError("CONTEXT_PACK_NOT_FOUND", f"Context pack not found: {pack_id}")
    return _format_pack_row(row_to_dict(row) or {})


def list_context_packs(
    conn: sqlite3.Connection,
    *,
    project: str | None = None,
    limit: int = 50,
) -> list[dict[str, Any]]:
    sql = "SELECT * FROM context_packs WHERE 1=1"
    params: list[Any] = []
    if project:
        sql += " AND project = ?"
        params.append(normalize_project(project))
    sql += " ORDER BY created_at DESC LIMIT ?"
    params.append(limit)
    rows = conn.execute(sql, params).fetchall()
    return [_format_pack_row(row_to_dict(r) or {}) for r in rows]


def resolve_fork_pack(
    conn: sqlite3.Connection,
    *,
    fork_ref: str,
    project: str,
) -> dict[str, Any]:
    """Resolve `--fork <pack_id|@alias|session_id>` inside an active DB connection."""
    ref = fork_ref.strip()
    if not ref:
        raise FirewallError("INVALID_CONTEXT_PACK", "Fork reference (--fork) cannot be empty")
    proj = normalize_project(project)

    if ref.startswith("ctx_"):
        return get_context_pack(conn, ref)

    target_session: str | None = None
    if ref.startswith("@"):
        alias = validate_alias(ref)
        if not alias:
            raise FirewallError("UNKNOWN_ALIAS", f"Invalid alias in --fork: {fork_ref!r}")
        srow = conn.execute(
            "SELECT session_id, last_context_pack_id FROM sessions "
            "WHERE project = ? AND alias = ? "
            "ORDER BY CASE WHEN status != 'offline' THEN 0 ELSE 1 END, last_seen DESC LIMIT 1",
            (proj, alias),
        ).fetchone()
        if srow is None:
            raise FirewallError(
                "UNKNOWN_ALIAS", f"No session with alias @{alias} in project {proj!r}"
            )
        if srow["last_context_pack_id"]:
            return get_context_pack(conn, str(srow["last_context_pack_id"]))
        target_session = str(srow["session_id"])
    elif ":" in ref:
        srow = conn.execute(
            "SELECT session_id, last_context_pack_id FROM sessions WHERE session_id = ?",
            (ref,),
        ).fetchone()
        if srow and srow["last_context_pack_id"]:
            return get_context_pack(conn, str(srow["last_context_pack_id"]))
        target_session = ref

    if target_session:
        prow = conn.execute(
            "SELECT * FROM context_packs WHERE project = ? AND creator_session = ? "
            "ORDER BY created_at DESC LIMIT 1",
            (proj, target_session),
        ).fetchone()
        if prow is not None:
            return _format_pack_row(row_to_dict(prow) or {})
        ldr = conn.execute(
            "SELECT holder_session_id, checkpoint_path, checkpoint_summary, updated_at "
            "FROM project_leaders WHERE project = ? AND holder_session_id = ?",
            (proj, target_session),
        ).fetchone()
        if ldr and (ldr["checkpoint_summary"] or ldr["checkpoint_path"]):
            arts = [str(ldr["checkpoint_path"])] if ldr["checkpoint_path"] else []
            return {
                "id": f"ckpt:{proj}",
                "project": proj,
                "name": "leader-checkpoint",
                "creator_session": target_session,
                "summary": str(ldr["checkpoint_summary"] or ""),
                "files": [],
                "artifacts": arts,
                "created_at": int(ldr["updated_at"]),
            }

    row = conn.execute("SELECT * FROM context_packs WHERE id = ?", (ref,)).fetchone()
    if row is not None:
        return _format_pack_row(row_to_dict(row) or {})

    raise FirewallError(
        "CONTEXT_PACK_NOT_FOUND",
        f"No context pack or checkpoint found for --fork {fork_ref!r} in project {proj!r}",
    )
