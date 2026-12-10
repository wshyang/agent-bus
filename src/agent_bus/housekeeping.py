"""Bounded housekeeping: execution-time 3-lock leader reap + clean/stale-target prune.

Trust boundary is honest: daemon_requests lives in same-UID bus.db, so lock 2 is
a policy gate + execution-time epoch fence, NOT caller authentication. Signals
go to the single registered owner PID only (never killpg); the SIGKILL half of a
reap happens on a later tick after re-verifying positive (pid, start, comm).
"""

from __future__ import annotations

import os
import shutil
import signal
import sqlite3
import time
from pathlib import Path
from typing import Any, Callable

from .db import immediate_tx, record_audit
from .health import DAEMON_ACTOR, probe_worker_health
from .identity import _parent_and_comm, pid_start_time
from .leader import _leader_status_row
from .paths import normalize_project
from .tombstone import SessionStores
from .worktrees import WorktreeError, remove_worktree

REAPABLE_HARNESSES = ("pi", "claude", "opencode")
COMM_ALLOWLIST: dict[str, frozenset[str]] = {
    "pi": frozenset({"pi", "node", "bun"}),
    "claude": frozenset({"claude", "node"}),
    "opencode": frozenset({"opencode", "node", "bun"}),
}
_DEFAULT_SIGNAL: Callable[[int, int], Any] = os.kill
_DEFAULT_PID_START: Callable[[int], Any] = pid_start_time


def _default_comm(pid: int) -> str | None:
    info = _parent_and_comm(pid)
    if info is None:
        return None
    comm = info[1].rsplit("/", 1)[-1].lstrip("-").lower()
    return comm or None


def _norm_comm(comm: Any) -> str | None:
    if not isinstance(comm, str) or not comm.strip():
        return None
    return comm.rsplit("/", 1)[-1].lstrip("-").lower() or None


class HousekeepingError(RuntimeError):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


def verify_leader_housekeeping_request(
    conn: sqlite3.Connection,
    req: dict[str, Any],
    *,
    policy_ok: bool,
    policy_code: str,
    now: int,
    pinned_project: str | None = None,
) -> dict[str, Any]:
    """Locks 1+2 at execution time: daemon opt-in flag, live leader, exact epoch, role."""
    if not policy_ok:
        raise HousekeepingError(policy_code, f"daemon not started with the required opt-in flag ({policy_code})")
    project = normalize_project(str(req["project"]))
    if pinned_project is not None and normalize_project(pinned_project) != project:
        raise HousekeepingError(
            "PROJECT_PIN_MISMATCH", f"daemon pinned to project {pinned_project!r}, request is for {project!r}"
        )
    leader = _leader_status_row(conn, project, now)
    if leader is None or not leader.get("alive"):
        raise HousekeepingError("NO_LIVE_LEADER", f"no live leader for project {project!r}")
    requester = str(req["requester_session"])
    if str(leader["holder_session_id"]) != requester:
        raise HousekeepingError(
            "NOT_LEADER", f"requester {requester!r} is not the live leader of {project!r} (holder={leader['holder_session_id']!r})"
        )
    epoch = req.get("leader_epoch")
    if epoch is None or int(epoch) != int(leader["epoch"]):
        raise HousekeepingError(
            "STALE_EPOCH", f"request epoch {epoch!r} != live leader epoch {leader['epoch']!r} for {project!r}"
        )
    role_row = conn.execute("SELECT role FROM sessions WHERE session_id = ?", (requester,)).fetchone()
    if role_row is not None and str(role_row["role"]) == "subagent":
        raise HousekeepingError("SUBAGENT_REQUESTER", f"subagent {requester!r} may not issue housekeeping requests")
    return leader


def _verify_reap_target(
    conn: sqlite3.Connection,
    *,
    project: str,
    requester_session: str,
    target_session: str,
    pid_start_fn: Callable[[int], Any],
    comm_fn: Callable[[int], Any],
) -> dict[str, Any]:
    """Lock 3 (positive identity): same-project reapable peer, unshared PID, start+comm match."""
    row = conn.execute(
        "SELECT session_id, harness, project, status, pid, pid_start FROM sessions WHERE session_id = ?",
        (target_session,),
    ).fetchone()
    if row is None:
        raise HousekeepingError("TARGET_NOT_FOUND", f"target session {target_session!r} is not registered")
    if str(row["project"]) != normalize_project(project):
        raise HousekeepingError(
            "CROSS_PROJECT", f"target {target_session!r} is in project {row['project']!r}, not {project!r}"
        )
    if target_session == requester_session:
        raise HousekeepingError("SELF_TARGET", "requester may not reap itself")
    harness = str(row["harness"])
    if harness not in COMM_ALLOWLIST:
        raise HousekeepingError("TARGET_HARNESS_FORBIDDEN", f"harness {harness!r} is never reaped by the daemon")
    pid = int(row["pid"] or 0)
    stored_start = str(row["pid_start"] or "")
    if pid <= 0:
        raise HousekeepingError("TARGET_PID_UNKNOWN", f"target {target_session!r} has no registered pid")
    if not stored_start or stored_start == "unknown":
        raise HousekeepingError("PID_START_UNVERIFIABLE", f"target {target_session!r} has no verifiable pid_start")
    shared = conn.execute(
        "SELECT session_id FROM sessions WHERE pid = ? AND session_id != ? "
        "AND status NOT IN ('offline', 'stopped') LIMIT 1",
        (pid, target_session),
    ).fetchone()
    if shared is not None:
        raise HousekeepingError(
            "TARGET_PID_SHARED", f"pid {pid} is shared with live session {shared[0]!r}; refusing to signal it"
        )
    current_start = pid_start_fn(pid)
    if current_start is None or str(current_start) != stored_start:
        raise HousekeepingError(
            "PID_START_MISMATCH", f"pid {pid} start {current_start!r} != stored {stored_start!r} (dead or reused)"
        )
    comm = _norm_comm(comm_fn(pid))
    if comm is None:
        raise HousekeepingError("COMM_UNVERIFIABLE", f"could not positively read comm for pid {pid}")
    if comm not in COMM_ALLOWLIST[harness]:
        raise HousekeepingError(
            "COMM_NOT_ALLOWLISTED", f"comm {comm!r} is not allowlisted for harness {harness!r}"
        )
    return {"session_id": target_session, "harness": harness, "pid": pid, "pid_start": stored_start, "comm": comm}


def _mark_offline(conn: sqlite3.Connection, session_id: str, ts: int) -> None:
    conn.execute(
        "UPDATE sessions SET status = 'offline', stopped_at = ? WHERE session_id = ?", (ts, session_id)
    )


def start_reap_peer(
    conn: sqlite3.Connection,
    req: dict[str, Any],
    *,
    pending_kills: list[dict[str, Any]],
    policy_ok: bool,
    grace_seconds: int = 10,
    now: int | None = None,
    pinned_project: str | None = None,
    signal_fn: Callable[[int, int], Any] = _DEFAULT_SIGNAL,
    pid_start_fn: Callable[[int], Any] = _DEFAULT_PID_START,
    comm_fn: Callable[[int], Any] = _default_comm,
) -> dict[str, Any]:
    """Tick 1: verify all locks, SIGTERM the single owner PID, queue the SIGKILL decision."""
    ts = int(time.time()) if now is None else now
    payload = req.get("payload") if isinstance(req.get("payload"), dict) else {}
    target_session = str(payload.get("target_session") or req.get("target_session") or "")
    if not target_session:
        raise HousekeepingError("TARGET_REQUIRED", "reap_peer payload missing target_session")
    verify_leader_housekeeping_request(
        conn, req, policy_ok=policy_ok, policy_code="LEADER_REAP_DISABLED", now=ts, pinned_project=pinned_project
    )
    target = _verify_reap_target(
        conn, project=str(req["project"]), requester_session=str(req["requester_session"]),
        target_session=target_session, pid_start_fn=pid_start_fn, comm_fn=comm_fn,
    )
    try:
        signal_fn(target["pid"], signal.SIGTERM)  # single PID only, never killpg
    except ProcessLookupError:
        with immediate_tx(conn):
            _mark_offline(conn, target_session, ts)
            record_audit(conn, normalize_project(str(req["project"])), "daemon.peer.reaped", DAEMON_ACTOR,
                         f"reaped {target_session} (already exited)", {"session_id": target_session, "pid": target["pid"]}, ts)
        return {"session_id": target_session, "pid": target["pid"], "sigterm_sent": False, "already_exited": True}
    except PermissionError as exc:
        raise HousekeepingError("SIGNAL_FAILED", f"SIGTERM to pid {target['pid']} denied: {exc}") from exc
    entry = {
        "request_id": str(req["id"]),
        "req": {
            "id": str(req["id"]), "project": str(req["project"]),
            "requester_session": str(req["requester_session"]), "action": "reap_peer",
        },
        "session_id": target_session,
        "project": str(req["project"]),
        "harness": target["harness"],
        "pid": target["pid"],
        "pid_start": target["pid_start"],
        "deadline": ts + max(0, int(grace_seconds)),
    }
    pending_kills.append(entry)
    return {"session_id": target_session, "pid": target["pid"], "sigterm_sent": True, "pending_kill": True}


def advance_pending_kills(
    conn: sqlite3.Connection,
    pending_kills: list[dict[str, Any]],
    *,
    now: int | None = None,
    signal_fn: Callable[[int, int], Any] = _DEFAULT_SIGNAL,
    pid_start_fn: Callable[[int], Any] = _DEFAULT_PID_START,
    comm_fn: Callable[[int], Any] = _default_comm,
) -> list[dict[str, Any]]:
    """Later tick: for each due entry re-verify positive identity, then SIGKILL or abort."""
    ts = int(time.time()) if now is None else now
    outcomes: list[dict[str, Any]] = []
    remaining: list[dict[str, Any]] = []
    for entry in pending_kills:
        if ts < int(entry["deadline"]):
            remaining.append(entry)
            continue
        pid, sid, stored = int(entry["pid"]), str(entry["session_id"]), str(entry["pid_start"])
        base: dict[str, Any] = {
            "request_id": entry["request_id"], "req": entry["req"], "session_id": sid,
            "status": "rejected", "error_code": None, "error_message": None,
            "result": {"session_id": sid, "pid": pid},
        }
        current_start = pid_start_fn(pid)
        if current_start is None:
            # Process exited after SIGTERM (or became unreadable): nothing left to kill.
            with immediate_tx(conn):
                _mark_offline(conn, sid, ts)
                record_audit(conn, normalize_project(str(entry["project"])), "daemon.peer.reaped", DAEMON_ACTOR,
                             f"reaped {sid} (exited after SIGTERM)", {"session_id": sid, "pid": pid, "sigkill": False}, ts)
            outcomes.append({**base, "status": "done", "result": {**base["result"], "sigkill_sent": False, "exited_after_sigterm": True}})
            continue
        if str(current_start) != stored:
            outcomes.append({**base, "error_code": "ABORTED_PID_REUSE",
                             "error_message": f"pid {pid} start changed ({stored!r} -> {current_start!r}); SIGKILL aborted"})
            continue
        comm = _norm_comm(comm_fn(pid))
        if comm is None or comm not in COMM_ALLOWLIST.get(str(entry["harness"]), frozenset()):
            outcomes.append({**base, "error_code": "ABORTED_COMM_UNVERIFIED",
                             "error_message": f"pid {pid} comm {comm!r} not positively allowlisted; SIGKILL aborted"})
            continue
        try:
            signal_fn(pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        except PermissionError as exc:
            outcomes.append({**base, "status": "failed", "error_code": "SIGNAL_FAILED", "error_message": str(exc)[:512]})
            continue
        with immediate_tx(conn):
            _mark_offline(conn, sid, ts)
            record_audit(conn, normalize_project(str(entry["project"])), "daemon.peer.reaped", DAEMON_ACTOR,
                         f"reaped {sid}", {"session_id": sid, "pid": pid, "sigkill": True}, ts)
        outcomes.append({**base, "status": "done", "result": {**base["result"], "sigkill_sent": True}})
    pending_kills[:] = remaining
    return outcomes


def prune_worktree(
    conn: sqlite3.Connection,
    req: dict[str, Any],
    *,
    policy_ok: bool,
    now: int | None = None,
    pinned_project: str | None = None,
) -> dict[str, Any]:
    """Clean, merged linked worktrees only (bus-level force=False); never the primary checkout."""
    ts = int(time.time()) if now is None else now
    payload = req.get("payload") if isinstance(req.get("payload"), dict) else {}
    name = str(payload.get("name") or req.get("name") or "")
    merged_into = payload.get("merged_into") or req.get("merged_into")
    if not name:
        raise HousekeepingError("WORKTREE_NAME_REQUIRED", "prune_worktree payload missing name")
    if not merged_into or not str(merged_into).strip():
        raise HousekeepingError("MERGED_INTO_REQUIRED", "prune_worktree requires a --merged-into ref")
    verify_leader_housekeeping_request(
        conn, req, policy_ok=policy_ok, policy_code="LEADER_CLEANUP_DISABLED", now=ts, pinned_project=pinned_project
    )
    project = normalize_project(str(req["project"]))
    row = conn.execute(
        "SELECT path, repo_root FROM worktrees WHERE project = ? AND name = ? AND status = 'active'",
        (project, name),
    ).fetchone()
    if row is None:
        raise HousekeepingError("WORKTREE_NOT_FOUND", f"no active worktree {name!r} in project {project!r}")
    if Path(str(row["path"])).resolve() == Path(str(row["repo_root"])).resolve():
        raise HousekeepingError("PRIMARY_CHECKOUT_REFUSAL", f"refusing to prune primary checkout {row['path']!r}")
    try:
        removed = remove_worktree(
            conn, name=name, project=project, actor_session=DAEMON_ACTOR,
            force=False, merged_into=str(merged_into), now=ts,
        )
    except WorktreeError as exc:
        code = "WORKTREE_NOT_CLEAN_OR_MERGED" if exc.code == "DIRTY_WORKTREE" else exc.code
        raise HousekeepingError(code, str(exc)) from exc
    with immediate_tx(conn):
        record_audit(conn, project, "daemon.worktree.pruned", DAEMON_ACTOR,
                     f"pruned worktree {name} (merged_into={merged_into})",
                     {"name": name, "merged_into": str(merged_into), "id": removed.get("id")}, ts)
    return {"removed": True, "name": name, "merged_into": str(merged_into), "id": removed.get("id")}


def _linked_worktrees(conn: sqlite3.Connection, project: str) -> list[sqlite3.Row]:
    rows = conn.execute(
        "SELECT name, path, repo_root FROM worktrees WHERE project = ? AND status = 'active' ORDER BY created_at, name",
        (normalize_project(project),),
    ).fetchall()
    return [r for r in rows if Path(str(r["path"])).resolve() != Path(str(r["repo_root"])).resolve()]


def find_stale_targets(
    conn: sqlite3.Connection, project: str, *, now: int, stale_hours: float = 24,
) -> dict[str, Any]:
    """Non-symlink target/ dirs in linked worktrees idle (dir + immediate children) past the cutoff."""
    cutoff = int(now) - int(float(stale_hours) * 3600)
    stale: list[dict[str, Any]] = []
    skipped_symlink: list[str] = []
    for wt in _linked_worktrees(conn, project):
        target = Path(str(wt["path"])) / "target"
        if target.is_symlink():
            skipped_symlink.append(str(target))
            continue
        if not target.is_dir():
            continue
        newest = int(target.stat().st_mtime)
        try:
            for entry in os.scandir(target):
                try:
                    mt = int(entry.stat(follow_symlinks=False).st_mtime)
                except OSError:
                    continue
                newest = max(newest, mt)
        except OSError:
            continue
        if newest < cutoff:
            stale.append({"worktree": str(wt["name"]), "target_path": str(target), "newest_mtime": newest})
    return {"stale": stale, "skipped_symlink": skipped_symlink}


def prune_targets(
    conn: sqlite3.Connection,
    project: str,
    *,
    now: int | None = None,
    stale_hours: float = 24,
    dry_run: bool = False,
    rmtree_fn: Callable[..., Any] = shutil.rmtree,
) -> dict[str, Any]:
    """Delete stale target/ dirs (check-then-rmtree TOCTOU on regenerable artifacts accepted)."""
    ts = int(time.time()) if now is None else now
    found = find_stale_targets(conn, project, now=ts, stale_hours=stale_hours)
    pruned: list[str] = []
    if not dry_run:
        for item in found["stale"]:
            rmtree_fn(item["target_path"])
            pruned.append(item["target_path"])
        if pruned:
            with immediate_tx(conn):
                record_audit(conn, normalize_project(project), "daemon.targets.pruned", DAEMON_ACTOR,
                             f"pruned {len(pruned)} stale target/ dir(s) in {normalize_project(project)}",
                             {"paths": pruned, "stale_hours": stale_hours}, ts)
    return {
        "project": normalize_project(project),
        "dry_run": bool(dry_run),
        "stale": found["stale"],
        "pruned": pruned,
        "skipped_symlink": found["skipped_symlink"],
    }


def prune_targets_request(
    conn: sqlite3.Connection,
    req: dict[str, Any],
    *,
    policy_ok: bool,
    stale_hours: float = 24,
    now: int | None = None,
    pinned_project: str | None = None,
    rmtree_fn: Callable[..., Any] = shutil.rmtree,
) -> dict[str, Any]:
    ts = int(time.time()) if now is None else now
    payload = req.get("payload") if isinstance(req.get("payload"), dict) else {}
    verify_leader_housekeeping_request(
        conn, req, policy_ok=policy_ok, policy_code="LEADER_CLEANUP_DISABLED", now=ts, pinned_project=pinned_project
    )
    return prune_targets(
        conn, str(req["project"]), now=ts, stale_hours=stale_hours,
        dry_run=bool(payload.get("dry_run")), rmtree_fn=rmtree_fn,
    )


def reap_hung(
    conn: sqlite3.Connection,
    *,
    project: str | None = None,
    dry_run: bool = False,
    now: int | None = None,
    root: Path | None = None,
    stores: SessionStores | None = None,
    worktree_idle_ttl: int = 1800,
    transcript_idle_ttl: int = 600,
    signal_fn: Callable[[int, int], Any] = _DEFAULT_SIGNAL,
    pid_start_fn: Callable[[int], Any] = _DEFAULT_PID_START,
    comm_fn: Callable[[int], Any] = _default_comm,
) -> dict[str, Any]:
    """Human-only gc path: run the WORKER_STALLED probe inline, SIGTERM verified stalled peers."""
    ts = int(time.time()) if now is None else now
    probe_worker_health(
        conn, worktree_idle_ttl=worktree_idle_ttl, transcript_idle_ttl=transcript_idle_ttl,
        probe_logs=True, stores=stores, now=ts, root=root,
    )
    sql = (
        "SELECT s.session_id, s.harness, s.project, s.pid, s.pid_start FROM sessions s "
        "JOIN session_health h ON h.session_id = s.session_id "
        "WHERE h.stalled_since IS NOT NULL AND s.status NOT IN ('offline', 'stopped')"
    )
    params: list[Any] = []
    if project:
        sql += " AND s.project = ?"
        params.append(normalize_project(project))
    rows = conn.execute(sql, params).fetchall()
    termed: list[str] = []
    refused: list[dict[str, str]] = []
    for row in rows:
        sid = str(row["session_id"])
        try:
            # No leader requester on the human gc path: empty requester skips the self-target guard only.
            target = _verify_reap_target(
                conn, project=str(row["project"]), requester_session="",
                target_session=sid, pid_start_fn=pid_start_fn, comm_fn=comm_fn,
            )
        except HousekeepingError as exc:
            refused.append({"session_id": sid, "error_code": exc.code})
            continue
        if dry_run:
            termed.append(sid)
            continue
        try:
            signal_fn(target["pid"], signal.SIGTERM)
        except ProcessLookupError:
            termed.append(sid)
            continue
        except PermissionError:
            refused.append({"session_id": sid, "error_code": "SIGNAL_FAILED"})
            continue
        termed.append(sid)
        with immediate_tx(conn):
            record_audit(conn, normalize_project(str(row["project"])), "daemon.peer.reaped", DAEMON_ACTOR,
                         f"reaped hung {sid} via gc --reap-hung (SIGTERM)",
                         {"session_id": sid, "pid": target["pid"], "sigkill": False, "via": "gc"}, ts)
    return {"dry_run": bool(dry_run), "termed": termed, "refused": refused}
