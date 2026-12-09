"""Wave playbook: integration branch + per-slice worktrees, integrate, review, land.

Git plumbing and ledger records only. The bus never runs build or test commands.
"""

from __future__ import annotations

import json
import sqlite3
import time
from pathlib import Path
from typing import Any

from . import ledger
from .db import gen_id, immediate_tx, record_audit, row_to_dict
from .firewall import FirewallError
from .leader import verify_leader_epoch
from .leases import LeaseConflictError, _find_conflicts, patterns_conflict
from .liveness import is_pid_alive
from .paths import detect_project, detect_repo_root, normalize_project
from .worktrees import (
    WorktreeError,
    _run_git,
    create_worktree,
    remove_worktree_tx,
    unshared_lease_ids,
)


def _err(code: str, message: str) -> FirewallError:
    return FirewallError(code, f"{code}: {message}")


def _check_epoch(conn: sqlite3.Connection, project: str, leader_epoch: int | None, ts: int) -> None:
    if leader_epoch is not None:
        verify_leader_epoch(conn, project, leader_epoch, ts)


def get_wave(conn: sqlite3.Connection, wave_id: str) -> dict[str, Any]:
    row = conn.execute("SELECT * FROM swarm_waves WHERE id = ?", (wave_id.strip(),)).fetchone()
    if row is None:
        raise _err("WAVE_NOT_FOUND", f"No wave {wave_id!r}")
    return row_to_dict(row) or {}


def _open_wave(conn: sqlite3.Connection, wave_id: str, leader_epoch: int | None, ts: int) -> dict[str, Any]:
    wave = get_wave(conn, wave_id)
    if wave["state"] != "open":
        raise _err("WAVE_NOT_OPEN", f"Wave {wave['id']} is {wave['state']}")
    _check_epoch(conn, str(wave["project"]), leader_epoch, ts)
    return wave


def _active_worktree(conn: sqlite3.Connection, project: str, name: str | None) -> sqlite3.Row | None:
    if not name:
        return None
    return conn.execute(
        "SELECT * FROM worktrees WHERE project = ? AND name = ? AND status = 'active'",
        (project, name),
    ).fetchone()


def _integration_row(conn: sqlite3.Connection, wave: dict[str, Any]) -> sqlite3.Row:
    row = _active_worktree(conn, str(wave["project"]), wave["integration_worktree"])
    if row is None:
        raise WorktreeError(
            "WORKTREE_NOT_FOUND", f"Wave {wave['id']} has no active integration worktree"
        )
    return row


def _wave_worktree_rows(conn: sqlite3.Connection, wave: dict[str, Any]) -> list[sqlite3.Row]:
    """Active integration + slice worktrees of a wave."""
    names = [wave["integration_worktree"]] + [
        r["worktree_name"]
        for r in conn.execute(
            "SELECT DISTINCT worktree_name FROM swarm_tasks WHERE wave_id = ? AND worktree_name IS NOT NULL",
            (wave["id"],),
        ).fetchall()
    ]
    rows = [_active_worktree(conn, str(wave["project"]), n) for n in names]
    return [r for r in rows if r is not None]


def _release_wave_leases(conn: sqlite3.Connection, wave: dict[str, Any]) -> list[str]:
    released: list[str] = []
    rows = _wave_worktree_rows(conn, wave)
    own = {str(r["id"]) for r in rows}
    for row in rows:
        ids = unshared_lease_ids(conn, json.loads(row["bound_leases_json"] or "[]"), own)
        if ids:
            conn.execute(f"DELETE FROM leases WHERE id IN ({','.join('?' for _ in ids)})", ids)
        conn.execute("UPDATE worktrees SET bound_leases_json = '[]' WHERE id = ?", (row["id"],))
        released.extend(ids)
    return released


def _resolve_base(cwd: Path, base: str) -> str:
    """Resolve `base` to a local branch name (HEAD -> current branch; detached fails closed)."""
    if base == "HEAD":
        proc = _run_git(cwd, "symbolic-ref", "--short", "-q", "HEAD")
        if proc.returncode != 0 or not proc.stdout.strip():
            raise _err("DETACHED_BASE_REF", "HEAD is detached; pass --base <branch>")
        return proc.stdout.strip()
    if _run_git(cwd, "rev-parse", "--verify", "-q", f"refs/heads/{base}").returncode != 0:
        raise _err("INVALID_BASE_REF", f"{base!r} is not a local branch")
    return base


def open_wave(
    conn: sqlite3.Connection,
    *,
    session_id: str,
    base: str,
    branch: str | None = None,
    project: str | None = None,
    cwd: str | Path | None = None,
    leader_epoch: int | None = None,
    now: int | None = None,
    root: Path | None = None,
) -> dict[str, Any]:
    ts = int(time.time()) if now is None else now
    eff_cwd = Path(cwd).expanduser().resolve() if cwd else Path.cwd().resolve()
    repo_root = detect_repo_root(eff_cwd)
    if repo_root is None:
        raise WorktreeError("NOT_A_GIT_REPO", f"Directory {eff_cwd} is not inside a Git repository")
    base_branch = _resolve_base(eff_cwd, base)
    srow = conn.execute("SELECT project FROM sessions WHERE session_id = ?", (session_id,)).fetchone()
    proj = (
        normalize_project(project)
        if project
        else (str(srow["project"]) if srow else detect_project(repo_root))
    )
    wave_id = gen_id("wav")
    int_branch = branch or f"wave-{wave_id}-int"
    int_name = f"{wave_id}-int"

    with immediate_tx(conn):
        _check_epoch(conn, proj, leader_epoch, ts)
        run = ledger._get_active_run_row(conn, proj)
        if run is None:
            ledger.init_swarm(
                conn, project=proj, title=f"wave {wave_id}", created_by=session_id, now=ts, root=root
            )
            run = ledger._get_active_run_row(conn, proj)
        wt = create_worktree(
            conn,
            session_id=session_id,
            name=int_name,
            mode="branch",
            base_ref=base_branch,
            project=proj,
            cwd=repo_root,
            branch_name=int_branch,
            now=ts,
            root=root,
        )
        ldr = conn.execute("SELECT epoch FROM project_leaders WHERE project = ?", (proj,)).fetchone()
        conn.execute(
            "INSERT INTO swarm_waves(id, project, run_id, base_ref, integration_branch, "
            "integration_worktree, state, leader_epoch, created_by, created_at, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?)",
            (
                wave_id,
                proj,
                run["id"],
                base_branch,
                int_branch,
                int_name,
                int(ldr["epoch"]) if ldr else None,
                session_id,
                ts,
                ts,
            ),
        )
        record_audit(
            conn,
            proj,
            "wave.opened",
            session_id,
            f"Wave {wave_id} opened on {base_branch} -> {int_branch}",
            {"wave_id": wave_id, "base_ref": base_branch, "integration_branch": int_branch},
            ts,
        )
        out = get_wave(conn, wave_id)
        out["integration_path"] = wt["path"]
        return out


def wave_status(
    conn: sqlite3.Connection, *, wave_id: str, leader_epoch: int | None = None
) -> dict[str, Any]:
    wave = get_wave(conn, wave_id)
    _check_epoch(conn, str(wave["project"]), leader_epoch, int(time.time()))
    tasks = [
        row_to_dict(r) or {}
        for r in conn.execute(
            "SELECT * FROM swarm_tasks WHERE wave_id = ? ORDER BY created_at ASC, rowid ASC",
            (wave["id"],),
        ).fetchall()
    ]
    wave["slices"] = [
        {
            "task_id": t["id"],
            "slice": t["workstream"],
            "state": t["state"],
            "worktree_name": t["worktree_name"],
            "owner_session_id": t["owner_session_id"],
            "merged_at": t["merged_at"],
        }
        for t in tasks
        if t["worktree_name"]
    ]
    reviews = [t for t in tasks if not t["worktree_name"]]
    wave["review"] = (
        {"task_id": reviews[-1]["id"], "state": reviews[-1]["state"]} if reviews else None
    )
    return wave


# ---- fanout --wave --worktree-per-slice ----------------------------------------------------


def prepare_wave_fanout(
    conn: sqlite3.Connection,
    *,
    wave_id: str,
    from_session: str,
    project: str,
    slices: list[str],
    base: str | None,
    leader_epoch: int | None,
    ts: int,
    root: Path | None = None,
) -> list[dict[str, Any]]:
    """Check slices, then create one branch worktree + glob lease per slice (inside fanout's tx).

    Nothing is created unless every check passes; a later git failure removes what this call created.
    """
    wave = _open_wave(conn, wave_id, leader_epoch, ts)
    if wave["project"] != project:
        raise _err("WAVE_NOT_FOUND", f"Wave {wave['id']} belongs to project {wave['project']!r}")
    run = ledger._get_active_run_row(conn, project)
    if run is None or run["id"] != wave["run_id"]:
        raise _err("WAVE_RUN_INACTIVE", f"Swarm run of wave {wave['id']} is no longer active")

    overlaps = [
        f"{a},{b}"
        for i, a in enumerate(slices)
        for b in slices[i + 1 :]
        if patterns_conflict("glob", a, b)
    ]
    if overlaps:
        raise _err("SLICE_OVERLAP", "; ".join(overlaps))
    conflicts = _find_conflicts(conn, project, from_session, [("glob", s) for s in slices])
    if conflicts:
        raise LeaseConflictError(conflicts)

    repo_root = Path(str(_integration_row(conn, wave)["repo_root"]))
    taken = conn.execute(
        "SELECT COUNT(*) FROM swarm_tasks WHERE wave_id = ? AND worktree_name IS NOT NULL",
        (wave["id"],),
    ).fetchone()[0]
    created: list[dict[str, Any]] = []
    try:
        for idx, glob in enumerate(slices, start=1):
            created.append(
                create_worktree(
                    conn,
                    session_id=from_session,
                    name=f"{wave['id']}-{taken + idx}",
                    mode="branch",
                    base_ref=base or str(wave["base_ref"]),
                    project=project,
                    cwd=repo_root,
                    globs=[glob],
                    now=ts,
                    root=root,
                )
            )
    except Exception:
        discard_worktrees(created)
        raise
    return created


def discard_worktrees(created: list[dict[str, Any]]) -> None:
    """Remove worktrees/branches created by a failed fanout from disk (the DB rolls back itself)."""
    for wt in created:
        repo_root = Path(str(wt["repo_root"]))
        _run_git(repo_root, "worktree", "remove", "--force", str(wt["path"]))
        _run_git(repo_root, "worktree", "prune")
        if wt.get("branch_name"):
            _run_git(repo_root, "branch", "-D", str(wt["branch_name"]))


def bind_wave_tasks(
    conn: sqlite3.Connection, *, wave_id: str, task_ids: list[str], worktrees: list[dict[str, Any]]
) -> None:
    for task_id, wt in zip(task_ids, worktrees):
        conn.execute(
            "UPDATE swarm_tasks SET wave_id = ?, worktree_name = ? WHERE id = ?",
            (wave_id, wt["name"], task_id),
        )


# ---- integrate -------------------------------------------------------------------------------


def integrate_wave(
    conn: sqlite3.Connection,
    *,
    wave_id: str,
    session_id: str,
    review: bool = False,
    independent: bool = False,
    verifier: str | None = None,
    cleanup: bool = False,
    leader_epoch: int | None = None,
    now: int | None = None,
    root: Path | None = None,
) -> dict[str, Any]:
    if (independent or verifier) and not review:
        raise ValueError("--independent/--verifier require --review")
    ts = int(time.time()) if now is None else now
    with immediate_tx(conn):
        wave = _open_wave(conn, wave_id, leader_epoch, ts)
        proj = str(wave["project"])
        integ = _integration_row(conn, wave)
        plan = (
            ledger.plan_wave_review(conn, wave=wave, verifier=verifier, independent=independent)
            if review
            else None
        )

        merged: list[dict[str, Any]] = []
        skipped: list[dict[str, Any]] = []
        conflict: dict[str, Any] | None = None
        tasks = conn.execute(
            "SELECT * FROM swarm_tasks WHERE wave_id = ? AND state = 'done' AND merged_at IS NULL "
            "AND worktree_name IS NOT NULL ORDER BY created_at ASC, rowid ASC",
            (wave["id"],),
        ).fetchall()
        for t in tasks:
            src = _active_worktree(conn, proj, t["worktree_name"])
            if src is None or not src["branch_name"]:
                skipped.append({"task_id": t["id"], "slice": t["workstream"], "reason": "worktree removed"})
                continue
            proc = _run_git(
                Path(str(integ["path"])),
                "merge", "--no-ff", "-m", f"Merge {src['branch_name']} (wave {wave['id']})",
                str(src["branch_name"]),
            )
            if proc.returncode != 0:
                _run_git(Path(str(integ["path"])), "merge", "--abort")
                conflict = {
                    "task_id": t["id"],
                    "slice": t["workstream"],
                    "branch": src["branch_name"],
                    "output": (proc.stdout + proc.stderr).strip()[:1000],
                }
                break
            conn.execute(
                "UPDATE swarm_tasks SET merged_at = ?, updated_at = ? WHERE id = ?", (ts, ts, t["id"])
            )
            merged.append({"task_id": t["id"], "slice": t["workstream"], "branch": src["branch_name"]})

        cleaned: list[str] = []
        cleanup_errors: list[dict[str, str]] = []
        if cleanup:
            for t in conn.execute(
                "SELECT DISTINCT worktree_name FROM swarm_tasks WHERE wave_id = ? AND merged_at IS NOT NULL "
                "AND worktree_name IS NOT NULL",
                (wave["id"],),
            ).fetchall():
                src = _active_worktree(conn, proj, t["worktree_name"])
                if src is None:
                    continue
                try:
                    remove_worktree_tx(
                        conn,
                        row=src,
                        actor_session=session_id,
                        merged_into=str(wave["integration_branch"]),
                        ts=ts,
                    )
                    cleaned.append(str(src["name"]))
                except WorktreeError as exc:
                    cleanup_errors.append({"name": str(src["name"]), "error": str(exc)})

        review_rec = None
        if plan is not None and conflict is None:
            review_rec = ledger.create_wave_review_task(
                conn,
                wave=wave,
                master=session_id,
                verifier=plan[0],
                vendors=plan[1],
                independent=independent,
                ts=ts,
                root=root,
            )
        record_audit(
            conn,
            proj,
            "wave.integrated",
            session_id,
            f"Wave {wave['id']} integrated {len(merged)} slice(s)"
            + (f", conflict on {conflict['slice']}" if conflict else ""),
            {"wave_id": wave["id"], "merged": [m["task_id"] for m in merged]},
            ts,
        )
        return {
            "wave_id": wave["id"],
            "ok": conflict is None,
            "merged": merged,
            "skipped": skipped,
            "conflict": conflict,
            "cleaned": cleaned,
            "cleanup_errors": cleanup_errors,
            "review": review_rec,
        }


# ---- land / abandon ----------------------------------------------------------------------------


def _checked_out_branch(repo_root: Path) -> str | None:
    proc = _run_git(repo_root, "symbolic-ref", "--short", "-q", "HEAD")
    return proc.stdout.strip() or None if proc.returncode == 0 else None


def _fast_forward_base(repo_root: Path, base: str, integration: str) -> None:
    """ff-only `base` to `integration`; never forces."""
    if _checked_out_branch(repo_root) == base:
        status = _run_git(repo_root, "status", "--porcelain")
        if status.returncode != 0 or status.stdout.strip():
            raise _err("LAND_REFUSED", f"{base} is checked out in {repo_root} with a dirty tree")
        proc = _run_git(repo_root, "merge", "--ff-only", integration)
    else:
        proc = _run_git(repo_root, "fetch", ".", f"{integration}:{base}")
    if proc.returncode != 0:
        reason = (proc.stderr or proc.stdout or "git refused").strip().splitlines()
        raise _err("LAND_REFUSED", f"cannot fast-forward {base} to {integration}: {reason[-1] if reason else ''}")


def land_wave(
    conn: sqlite3.Connection,
    *,
    wave_id: str,
    session_id: str,
    force: bool = False,
    keep_worktree: bool = False,
    leader_epoch: int | None = None,
    now: int | None = None,
) -> dict[str, Any]:
    ts = int(time.time()) if now is None else now
    with immediate_tx(conn):
        wave = _open_wave(conn, wave_id, leader_epoch, ts)
        proj = str(wave["project"])
        review = conn.execute(
            "SELECT id, state, created_at FROM swarm_tasks WHERE wave_id = ? AND worktree_name IS NULL "
            "ORDER BY created_at DESC, rowid DESC LIMIT 1",
            (wave["id"],),
        ).fetchone()
        if review is not None and review["state"] != "done" and not force:
            raise _err("REVIEW_PENDING", f"Review {review['id']} is {review['state']}; pass --force to override")
        last_merge = conn.execute(
            "SELECT MAX(merged_at) FROM swarm_tasks WHERE wave_id = ? AND worktree_name IS NOT NULL", (wave["id"],)
        ).fetchone()[0]
        if review is not None and last_merge is not None and last_merge > review["created_at"] and not force:
            raise _err("REVIEW_PENDING", f"Review {review['id']} predates later merges; re-run integrate --review")
        unmerged = conn.execute(
            "SELECT COUNT(*) FROM swarm_tasks WHERE wave_id = ? AND worktree_name IS NOT NULL "
            "AND state = 'done' AND merged_at IS NULL",
            (wave["id"],),
        ).fetchone()[0]
        if unmerged and not force:
            raise _err("LAND_REFUSED", f"{unmerged} done slice(s) are not merged; integrate first or pass --force")
        integ = _integration_row(conn, wave)
        _fast_forward_base(
            Path(str(integ["repo_root"])), str(wave["base_ref"]), str(wave["integration_branch"])
        )
        conn.execute(
            "UPDATE swarm_waves SET state = 'landed', updated_at = ? WHERE id = ?", (ts, wave["id"])
        )
        released = _release_wave_leases(conn, wave)
        removed, remove_error = False, None
        if not keep_worktree:
            try:
                remove_worktree_tx(
                    conn,
                    row=integ,
                    actor_session=session_id,
                    merged_into=str(wave["base_ref"]),
                    ts=ts,
                )
                removed = True
            except WorktreeError as exc:
                remove_error = str(exc)
        record_audit(
            conn,
            proj,
            "wave.landed",
            session_id,
            f"Wave {wave['id']} landed: {wave['base_ref']} <- {wave['integration_branch']}",
            {"wave_id": wave["id"], "forced": force},
            ts,
        )
        return {
            "wave_id": wave["id"],
            "state": "landed",
            "base_ref": wave["base_ref"],
            "worktree_removed": removed,
            "worktree_remove_error": remove_error,
            "released_leases": released,
        }


def abandon_wave(
    conn: sqlite3.Connection,
    *,
    wave_id: str,
    session_id: str,
    leader_epoch: int | None = None,
    now: int | None = None,
) -> dict[str, Any]:
    ts = int(time.time()) if now is None else now
    with immediate_tx(conn):
        wave = _open_wave(conn, wave_id, leader_epoch, ts)
        conn.execute(
            "UPDATE swarm_waves SET state = 'abandoned', updated_at = ? WHERE id = ?", (ts, wave["id"])
        )
        released = _release_wave_leases(conn, wave)
        record_audit(
            conn,
            str(wave["project"]),
            "wave.abandoned",
            session_id,
            f"Wave {wave['id']} abandoned",
            {"wave_id": wave["id"]},
            ts,
        )
        return {"wave_id": wave["id"], "state": "abandoned", "released_leases": released}


# ---- failover ----------------------------------------------------------------------------------


def adopt_open_waves_tx(
    conn: sqlite3.Connection, *, project: str, session_id: str, epoch: int, ts: int,
    previous_leader: str | None = None,
) -> list[str]:
    """Move open waves' epoch, integration worktree owner and leases to the new leader."""
    sess = conn.execute(
        "SELECT pid, pid_start FROM sessions WHERE session_id = ?", (session_id,)
    ).fetchone()
    adopted: list[str] = []
    for wave in conn.execute(
        "SELECT * FROM swarm_waves WHERE project = ? AND state = 'open'", (project,)
    ).fetchall():
        wave_d = row_to_dict(wave) or {}
        conn.execute(
            "UPDATE swarm_waves SET leader_epoch = ?, updated_at = ? WHERE id = ?",
            (epoch, ts, wave["id"]),
        )
        integ = _active_worktree(conn, project, wave["integration_worktree"])
        if integ is None or sess is None:
            continue
        previous = str(integ["owner_session_id"])
        if previous == session_id:
            continue
        prev_row = conn.execute(
            "SELECT pid, pid_start FROM sessions WHERE session_id = ?", (previous,)
        ).fetchone()
        prev_alive = prev_row is not None and is_pid_alive(int(prev_row["pid"]), str(prev_row["pid_start"]))
        if prev_alive and previous != previous_leader:
            continue  # a live non-leader wave owner keeps its wave
        # The departed master's integration worktree, plus slice worktrees it still owns, move over.
        for row in _wave_worktree_rows(conn, wave_d):
            if row["owner_session_id"] != previous:
                continue
            conn.execute(
                "UPDATE worktrees SET owner_session_id = ? WHERE id = ?", (session_id, row["id"])
            )
            ids = json.loads(row["bound_leases_json"] or "[]")
            if ids:
                conn.execute(
                    f"UPDATE leases SET holder_session_id = ?, holder_pid = ?, holder_pid_start = ?, "
                    f"leader_epoch = ? WHERE id IN ({','.join('?' for _ in ids)})",
                    [session_id, sess["pid"], sess["pid_start"], epoch, *ids],
                )
        adopted.append(str(wave["id"]))
        record_audit(
            conn,
            project,
            "wave.adopted",
            session_id,
            f"{session_id} adopted wave {wave['id']} from {previous}",
            {"wave_id": wave["id"], "epoch": epoch},
            ts,
        )
    return adopted
