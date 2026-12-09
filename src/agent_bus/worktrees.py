"""Git Worktree Workspace lifecycle, atomic Lease binding, and safety guards."""

from __future__ import annotations

import json
import os
import re
import shutil
import sqlite3
import stat
import subprocess
import time
from pathlib import Path
from typing import Any

from . import DEFAULT_LEASE_TTL
from .db import gen_id, immediate_tx, record_audit, row_to_dict
from .leases import acquire_leases_tx
from .liveness import reap_stale
from .paths import detect_project, detect_repo_root, normalize_project, worktrees_dir

_WORKTREE_NAME_RE = re.compile(r"^[A-Za-z0-9._-]{1,64}$")
ALLOWED_WORKTREE_MODES = ("share", "branch")


def unshared_lease_ids(conn: sqlite3.Connection, ids: list[str], exclude_worktree_ids: set[str]) -> list[str]:
    """Lease ids not bound by any other active worktree.

    A same-session lease on the same glob is shared by later worktrees (e.g. a wave fix round); keep those.
    """
    still_bound: set[str] = set()
    for other in conn.execute("SELECT id, bound_leases_json FROM worktrees WHERE status = 'active'").fetchall():
        if str(other["id"]) in exclude_worktree_ids:
            continue
        try:
            still_bound.update(json.loads(other["bound_leases_json"] or "[]"))
        except ValueError:
            pass
    return [lid for lid in ids if lid not in still_bound]


class WorktreeError(RuntimeError):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


def _validate_name(name: str) -> str:
    cleaned = name.strip()
    if not _WORKTREE_NAME_RE.match(cleaned) or cleaned in (".", ".."):
        raise WorktreeError(
            "INVALID_WORKTREE_NAME",
            f"Invalid worktree name {name!r}: must match {_WORKTREE_NAME_RE.pattern}",
        )
    return cleaned


GIT_TIMEOUT_SECS = 15
GIT_TIMEOUT_RC = 124


def _run_git(cwd: Path, *args: str) -> subprocess.CompletedProcess[str]:
    cmd = ["git", "-C", str(cwd), *args]
    try:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=GIT_TIMEOUT_SECS, check=False)
    except subprocess.TimeoutExpired:
        # Callers already handle non-zero exits (e.g. integrate aborts the merge); a traceback would not.
        return subprocess.CompletedProcess(cmd, GIT_TIMEOUT_RC, "", f"git {args[0]} timed out after {GIT_TIMEOUT_SECS}s")


def _probe_cleanliness(
    wt_path: Path,
    repo_root: Path,
    base_ref: str,
    merged_into: str | None = None,
) -> dict[str, Any]:
    if not wt_path.exists():
        return {
            "exists": False,
            "clean": True,
            "dirty_files": [],
            "unmerged_commits": 0,
            "changed_files": [],
        }

    status_proc = _run_git(wt_path, "status", "--porcelain", "--untracked-files=normal")
    dirty_files: list[str] = []
    untracked_files: list[str] = []
    if status_proc.returncode == 0:
        for line in status_proc.stdout.splitlines():
            if not line.strip():
                continue
            code = line[:2]
            rel = line[3:].strip()
            if " -> " in rel:
                rel = rel.split(" -> ", 1)[1].strip()
            dirty_files.append(rel)
            if code == "??":
                untracked_files.append(rel)

    unmerged_commits = 0
    head_proc = _run_git(wt_path, "rev-parse", "HEAD")
    # --merged-into: measure unmerged commits against that ref instead of repo_root HEAD.
    main_head_proc = (
        _run_git(repo_root, "rev-parse", "--verify", "-q", f"{merged_into}^{{commit}}")
        if merged_into
        else _run_git(repo_root, "rev-parse", "HEAD")
    )
    if merged_into and main_head_proc.returncode != 0:
        # Fail closed: a typo'd ref must never make unmerged work look clean (removal deletes the branch).
        raise WorktreeError("UNKNOWN_REF", f"--merged-into {merged_into!r} is not a commit in {repo_root}")
    rev_ok = False
    if head_proc.returncode == 0 and main_head_proc.returncode == 0:
        wt_head = head_proc.stdout.strip()
        main_head = main_head_proc.stdout.strip()
        if wt_head and main_head:
            rev_proc = _run_git(repo_root, "rev-list", "--count", f"{main_head}..{wt_head}")
            if rev_proc.returncode == 0 and rev_proc.stdout.strip().isdigit():
                unmerged_commits = int(rev_proc.stdout.strip())
                rev_ok = True
    if merged_into and not rev_ok:
        raise WorktreeError("MERGE_CHECK_FAILED", f"Could not count commits of the worktree not in {merged_into!r}")

    changed_set: set[str] = set(untracked_files)
    diff_proc = _run_git(wt_path, "diff", "--name-only", base_ref)
    if diff_proc.returncode == 0:
        for line in diff_proc.stdout.splitlines():
            p = line.strip()
            if p:
                changed_set.add(p)
    else:
        changed_set.update(dirty_files)

    clean = (len(dirty_files) == 0) and (unmerged_commits == 0)
    return {
        "exists": True,
        "clean": clean,
        "dirty_files": sorted(set(dirty_files)),
        "unmerged_commits": unmerged_commits,
        "changed_files": sorted(changed_set),
    }


def _enrich_worktree_row(row: dict[str, Any]) -> dict[str, Any]:
    out = dict(row)
    try:
        out["bound_leases"] = json.loads(out.get("bound_leases_json") or "[]")
    except ValueError:
        out["bound_leases"] = []
    probe = _probe_cleanliness(
        Path(str(out["path"])),
        Path(str(out["repo_root"])),
        str(out["base_ref"]),
    )
    out.update(probe)
    return out


def create_worktree(
    conn: sqlite3.Connection,
    *,
    session_id: str,
    name: str,
    mode: str = "share",
    base_ref: str = "HEAD",
    project: str | None = None,
    cwd: str | Path | None = None,
    globs: list[str] | None = None,
    resources: list[str] | None = None,
    lease_ttl: int = DEFAULT_LEASE_TTL,
    branch_name: str | None = None,
    now: int | None = None,
    root: Path | None = None,
) -> dict[str, Any]:
    clean_name = _validate_name(name)
    if mode not in ALLOWED_WORKTREE_MODES:
        raise WorktreeError(
            "INVALID_MODE",
            f"Invalid worktree mode {mode!r}. Allowed: {', '.join(ALLOWED_WORKTREE_MODES)}",
        )

    eff_cwd = Path(cwd).expanduser().resolve() if cwd else Path.cwd().resolve()
    repo_root = detect_repo_root(eff_cwd)
    if repo_root is None:
        raise WorktreeError(
            "NOT_A_GIT_REPO",
            f"Directory {eff_cwd} is not inside a Git repository",
        )

    proj = normalize_project(project) if project else detect_project(repo_root)
    ts = int(time.time()) if now is None else now

    proj_dir = worktrees_dir(root) / proj
    if proj_dir.is_symlink():
        raise WorktreeError("UNSAFE_PATH", f"Refusing symlinked worktree dir: {proj_dir}")
    proj_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    if stat.S_IMODE(proj_dir.lstat().st_mode) != 0o700:
        os.chmod(proj_dir, 0o700)

    wt_path = proj_dir / clean_name
    if wt_path.is_symlink():
        raise WorktreeError("UNSAFE_PATH", f"Refusing symlinked worktree path: {wt_path}")

    if mode == "branch":
        branch_name = branch_name or f"agent-bus/{proj}/{clean_name}"
    else:
        branch_name = None
    wt_id = gen_id("wt")

    with immediate_tx(conn):
        reap_stale(conn, ts)

        sess = conn.execute(
            "SELECT session_id, status FROM sessions WHERE session_id = ?",
            (session_id,),
        ).fetchone()
        if sess is None:
            raise ValueError(
                f"Session {session_id!r} is not registered. Run `agent-bus register` first."
            )

        existing = conn.execute(
            "SELECT w.*, s.status AS owner_status FROM worktrees w "
            "LEFT JOIN sessions s ON s.session_id = w.owner_session_id "
            "WHERE w.project = ? AND w.name = ? AND w.status = 'active'",
            (proj, clean_name),
        ).fetchone()
        if existing is not None:
            owner_alive = existing["owner_status"] not in (None, "offline")
            if existing["owner_session_id"] == session_id and Path(existing["path"]).exists():
                return _enrich_worktree_row(row_to_dict(existing) or {})
            if owner_alive or Path(existing["path"]).exists():
                raise WorktreeError(
                    "WORKTREE_CONFLICT",
                    f"Worktree {clean_name!r} in project {proj!r} is already active "
                    f"(owner={existing['owner_session_id']})",
                )
            conn.execute(
                "UPDATE worktrees SET status = 'removed', removed_at = ? WHERE id = ?",
                (ts, existing["id"]),
            )

        if wt_path.exists():
            raise WorktreeError(
                "WORKTREE_CONFLICT",
                f"Worktree path already exists on disk: {wt_path}",
            )

        bound_lease_ids: list[str] = []
        if globs or resources:
            granted = acquire_leases_tx(
                conn,
                session_id=session_id,
                project=proj,
                globs=globs,
                resources=resources,
                ttl=lease_ttl,
                now=ts,
            )
            bound_lease_ids = [str(g["id"]) for g in granted]

        if mode == "share":
            proc = _run_git(repo_root, "worktree", "add", "--detach", str(wt_path), base_ref)
        else:
            proc = _run_git(
                repo_root, "worktree", "add", "-b", str(branch_name), str(wt_path), base_ref
            )
        if proc.returncode != 0:
            err_msg = (proc.stderr or proc.stdout or "git worktree add failed").strip()
            code = "WORKTREE_CONFLICT" if "already exists" in err_msg else "GIT_ERROR"
            raise WorktreeError(code, err_msg)

        conn.execute(
            "INSERT INTO worktrees(id, project, name, mode, path, repo_root, base_ref, "
            "branch_name, owner_session_id, bound_leases_json, status, created_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)",
            (
                wt_id,
                proj,
                clean_name,
                mode,
                str(wt_path.resolve()),
                str(repo_root.resolve()),
                base_ref,
                branch_name,
                session_id,
                json.dumps(bound_lease_ids, separators=(",", ":")),
                ts,
            ),
        )
        record_audit(
            conn,
            proj,
            "worktree.created",
            session_id,
            f"{session_id} created {mode} worktree {clean_name} at {wt_path}",
            {
                "id": wt_id,
                "name": clean_name,
                "mode": mode,
                "branch_name": branch_name,
                "bound_leases": bound_lease_ids,
            },
            ts,
        )
        row = conn.execute("SELECT * FROM worktrees WHERE id = ?", (wt_id,)).fetchone()
        return _enrich_worktree_row(row_to_dict(row) or {})


def list_worktrees(
    conn: sqlite3.Connection,
    *,
    project: str | None = None,
    include_removed: bool = False,
    now: int | None = None,
) -> list[dict[str, Any]]:
    ts = int(time.time()) if now is None else now
    with immediate_tx(conn):
        reap_stale(conn, ts)
        sql = (
            "SELECT w.*, s.alias AS owner_alias, s.status AS owner_status "
            "FROM worktrees w LEFT JOIN sessions s ON s.session_id = w.owner_session_id "
            "WHERE 1=1"
        )
        params: list[Any] = []
        if project:
            sql += " AND w.project = ?"
            params.append(normalize_project(project))
        if not include_removed:
            sql += " AND w.status = 'active'"
        sql += " ORDER BY w.project, w.created_at ASC"
        rows = conn.execute(sql, params).fetchall()
    return [_enrich_worktree_row(row_to_dict(r) or {}) for r in rows]


def inspect_worktree(
    conn: sqlite3.Connection,
    *,
    name: str,
    project: str | None = None,
) -> dict[str, Any]:
    clean_name = _validate_name(name)
    proj = normalize_project(project) if project else detect_project()
    row = conn.execute(
        "SELECT w.*, s.alias AS owner_alias, s.status AS owner_status "
        "FROM worktrees w LEFT JOIN sessions s ON s.session_id = w.owner_session_id "
        "WHERE w.project = ? AND w.name = ? AND w.status = 'active'",
        (proj, clean_name),
    ).fetchone()
    if row is None:
        raise WorktreeError(
            "WORKTREE_NOT_FOUND",
            f"No active worktree {clean_name!r} in project {proj!r}",
        )
    return _enrich_worktree_row(row_to_dict(row) or {})


def detect_worktree_conflicts(
    conn: sqlite3.Connection,
    *,
    project: str | None = None,
) -> list[dict[str, Any]]:
    proj = normalize_project(project) if project else detect_project()
    active = list_worktrees(conn, project=proj, include_removed=False)
    by_file: dict[str, set[str]] = {}
    for wt in active:
        if not wt.get("exists"):
            continue
        for rel in wt.get("changed_files") or []:
            by_file.setdefault(str(rel), set()).add(str(wt["name"]))
    conflicts: list[dict[str, Any]] = []
    for file_path in sorted(by_file):
        owners = sorted(by_file[file_path])
        if len(owners) >= 2:
            conflicts.append({"file": file_path, "worktrees": owners})
    return conflicts


def remove_worktree_tx(
    conn: sqlite3.Connection,
    *,
    row: sqlite3.Row,
    actor_session: str | None,
    force: bool = False,
    merged_into: str | None = None,
    ts: int,
) -> dict[str, Any]:
    wt_path = Path(str(row["path"]))
    repo_root = Path(str(row["repo_root"]))
    probe = _probe_cleanliness(wt_path, repo_root, str(row["base_ref"]), merged_into)
    if not probe["clean"] and not force:
        reasons: list[str] = []
        if probe["dirty_files"]:
            reasons.append(f"{len(probe['dirty_files'])} dirty file(s)")
        if probe["unmerged_commits"]:
            reasons.append(f"{probe['unmerged_commits']} unmerged commit(s)")
        raise WorktreeError(
            "DIRTY_WORKTREE",
            f"Refusing to remove dirty/unmerged worktree {row['name']!r} ({', '.join(reasons)}). "
            "Commit/stash changes or pass --force.",
        )

    if wt_path.exists():
        proc = _run_git(repo_root, "worktree", "remove", "--force", str(wt_path))
        if proc.returncode != 0 and wt_path.exists():
            shutil.rmtree(wt_path, ignore_errors=False)
    _run_git(repo_root, "worktree", "prune")

    if row["mode"] == "branch" and row["branch_name"]:
        _run_git(repo_root, "branch", "-D", str(row["branch_name"]))

    try:
        bound_ids = json.loads(row["bound_leases_json"] or "[]")
    except ValueError:
        bound_ids = []
    bound_ids = unshared_lease_ids(conn, bound_ids, {str(row["id"])})
    if bound_ids:
        qm = ",".join("?" for _ in bound_ids)
        conn.execute(f"DELETE FROM leases WHERE id IN ({qm})", bound_ids)

    conn.execute(
        "UPDATE worktrees SET status = 'removed', removed_at = ? WHERE id = ?",
        (ts, row["id"]),
    )
    record_audit(
        conn,
        str(row["project"]),
        "worktree.removed",
        actor_session,
        f"Removed worktree {row['name']} (forced={force})",
        {"id": row["id"], "name": row["name"], "forced": force},
        ts,
    )
    return {
        "removed": True,
        "id": row["id"],
        "name": row["name"],
        "project": row["project"],
        "forced": force,
        "released_leases": bound_ids,
    }


def remove_worktree(
    conn: sqlite3.Connection,
    *,
    name: str,
    project: str | None = None,
    actor_session: str | None = None,
    force: bool = False,
    merged_into: str | None = None,
    now: int | None = None,
) -> dict[str, Any]:
    clean_name = _validate_name(name)
    proj = normalize_project(project) if project else detect_project()
    ts = int(time.time()) if now is None else now
    with immediate_tx(conn):
        row = conn.execute(
            "SELECT * FROM worktrees WHERE project = ? AND name = ? AND status = 'active'",
            (proj, clean_name),
        ).fetchone()
        if row is None:
            raise WorktreeError(
                "WORKTREE_NOT_FOUND",
                f"No active worktree {clean_name!r} in project {proj!r}",
            )
        return remove_worktree_tx(
            conn, row=row, actor_session=actor_session, force=force, merged_into=merged_into, ts=ts
        )
