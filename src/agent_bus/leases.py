"""Atomic project-scoped leases (file globs, task IDs, named resources) with exact glob overlap."""

from __future__ import annotations

import functools
import sqlite3
import time
from typing import Any

from . import ALLOWED_LEASE_KINDS, DEFAULT_LEASE_TTL
from .db import gen_id, immediate_tx, record_audit, row_to_dict
from .liveness import reap_stale
from .paths import normalize_project


class LeaseConflictError(RuntimeError):
    def __init__(self, conflicts: list[dict[str, Any]]) -> None:
        self.conflicts = conflicts
        summary = "; ".join(
            f"{c['kind']}:{c['requested']} overlaps {c['existing_pattern']} "
            f"(held by {c['holder_session_id']})"
            for c in conflicts
        )
        super().__init__(f"Lease conflict: {summary}")


def normalize_glob(pattern: str) -> str:
    p = pattern.strip().replace("\\", "/")
    while p.startswith("./"):
        p = p[2:]
    while "//" in p:
        p = p.replace("//", "/")
    p = p.rstrip("/")
    return p


@functools.lru_cache(maxsize=4096)
def _segment_overlap(sa: str, sb: str) -> bool:
    """Exact intersection test for two single-segment glob patterns (* and ?)."""
    la, lb = len(sa), len(sb)

    @functools.lru_cache(maxsize=None)
    def dp(i: int, j: int) -> bool:
        if i == la and j == lb:
            return True
        if i < la and sa[i] == "*":
            if dp(i + 1, j):
                return True
            if j < lb and dp(i, j + 1):
                return True
            return False
        if j < lb and sb[j] == "*":
            if dp(i, j + 1):
                return True
            if i < la and dp(i + 1, j):
                return True
            return False
        if i == la or j == lb:
            return False
        if sa[i] == "?" or sb[j] == "?" or sa[i] == sb[j]:
            return dp(i + 1, j + 1)
        return False

    return dp(0, 0)


def globs_overlap(pattern_a: str, pattern_b: str) -> bool:
    """True iff there exists at least one path matching both glob patterns."""
    na = normalize_glob(pattern_a)
    nb = normalize_glob(pattern_b)
    if not na or not nb:
        return False
    if na == nb or na == "**" or nb == "**":
        return True

    segs_a = tuple(na.split("/"))
    segs_b = tuple(nb.split("/"))
    la, lb = len(segs_a), len(segs_b)

    @functools.lru_cache(maxsize=None)
    def dp(i: int, j: int) -> bool:
        if i == la and j == lb:
            return True
        if i < la and segs_a[i] == "**":
            if dp(i + 1, j):
                return True
            if j < lb and dp(i, j + 1):
                return True
            return False
        if j < lb and segs_b[j] == "**":
            if dp(i, j + 1):
                return True
            if i < la and dp(i + 1, j):
                return True
            return False
        if i == la or j == lb:
            return False
        if _segment_overlap(segs_a[i], segs_b[j]):
            return dp(i + 1, j + 1)
        return False

    return dp(0, 0)


def patterns_conflict(kind: str, a: str, b: str) -> bool:
    if kind == "glob":
        return globs_overlap(a, b)
    return a.strip() == b.strip()


def _find_conflicts(
    conn: sqlite3.Connection,
    project: str,
    session_id: str,
    requests: list[tuple[str, str]],
) -> list[dict[str, Any]]:
    conflicts: list[dict[str, Any]] = []
    existing_by_kind: dict[str, list[sqlite3.Row]] = {}
    for kind in {k for k, _ in requests}:
        existing_by_kind[kind] = conn.execute(
            "SELECT l.*, s.alias AS holder_alias "
            "FROM leases l LEFT JOIN sessions s ON s.session_id = l.holder_session_id "
            "WHERE l.project = ? AND l.kind = ?",
            (project, kind),
        ).fetchall()

    for kind, req_pat in requests:
        for row in existing_by_kind.get(kind, []):
            if row["holder_session_id"] == session_id:
                continue
            if patterns_conflict(kind, req_pat, row["pattern"]):
                conflicts.append(
                    {
                        "kind": kind,
                        "requested": req_pat,
                        "existing_id": row["id"],
                        "existing_pattern": row["pattern"],
                        "holder_session_id": row["holder_session_id"],
                        "holder_alias": row["holder_alias"],
                        "leased_until": int(row["leased_until"]),
                    }
                )
    return conflicts


def acquire_leases_tx(
    conn: sqlite3.Connection,
    *,
    session_id: str,
    project: str,
    globs: list[str] | None = None,
    tasks: list[str] | None = None,
    resources: list[str] | None = None,
    ttl: int = DEFAULT_LEASE_TTL,
    leader_epoch: int | None = None,
    now: int | None = None,
) -> list[dict[str, Any]]:
    """Acquire non-overlapping leases inside the caller's open IMMEDIATE transaction."""
    from .leader import verify_leader_epoch

    proj = normalize_project(project)
    ts = int(time.time()) if now is None else now
    if ttl <= 0:
        raise ValueError("Lease TTL must be > 0")

    requests: list[tuple[str, str]] = []
    for g in globs or []:
        ng = normalize_glob(g)
        if ng:
            requests.append(("glob", ng))
    for t in tasks or []:
        nt = t.strip()
        if nt:
            requests.append(("task", nt))
    for r in resources or []:
        nr = r.strip()
        if nr:
            requests.append(("resource", nr))
    if not requests:
        raise ValueError("Specify at least one --glob, --task, or --resource to lease")

    reap_stale(conn, ts)
    if leader_epoch is not None:
        verify_leader_epoch(conn, proj, leader_epoch, ts)

    sess = conn.execute(
        "SELECT session_id, pid, pid_start FROM sessions WHERE session_id = ?",
        (session_id,),
    ).fetchone()
    if sess is None:
        raise ValueError(
            f"Session {session_id!r} is not registered. Run `agent-bus register` first."
        )

    conflicts = _find_conflicts(conn, proj, session_id, requests)
    if conflicts:
        raise LeaseConflictError(conflicts)

    leased_until = ts + ttl
    granted: list[dict[str, Any]] = []
    for kind, pat in requests:
        same = conn.execute(
            "SELECT id FROM leases WHERE project = ? AND kind = ? AND pattern = ? "
            "AND holder_session_id = ?",
            (proj, kind, pat, session_id),
        ).fetchone()
        if same is not None:
            conn.execute(
                "UPDATE leases SET leased_until = ?, holder_pid = ?, holder_pid_start = ?, "
                "leader_epoch = COALESCE(?, leader_epoch) WHERE id = ?",
                (leased_until, sess["pid"], sess["pid_start"], leader_epoch, same["id"]),
            )
            lease_id = same["id"]
        else:
            lease_id = gen_id("lse")
            conn.execute(
                "INSERT INTO leases(id, project, kind, pattern, holder_session_id, "
                "holder_pid, holder_pid_start, leader_epoch, leased_until, created_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    lease_id,
                    proj,
                    kind,
                    pat,
                    session_id,
                    sess["pid"],
                    sess["pid_start"],
                    leader_epoch,
                    leased_until,
                    ts,
                ),
            )
        row = conn.execute("SELECT * FROM leases WHERE id = ?", (lease_id,)).fetchone()
        granted.append(row_to_dict(row) or {})

    record_audit(
        conn,
        proj,
        "lease.acquired",
        session_id,
        f"{session_id} acquired {len(granted)} lease(s): "
        + ", ".join(f"{k}:{p}" for k, p in requests),
        {"lease_ids": [g["id"] for g in granted], "ttl": ttl},
        ts,
    )
    return granted


def acquire_leases(
    conn: sqlite3.Connection,
    *,
    session_id: str,
    project: str,
    globs: list[str] | None = None,
    tasks: list[str] | None = None,
    resources: list[str] | None = None,
    ttl: int = DEFAULT_LEASE_TTL,
    leader_epoch: int | None = None,
    now: int | None = None,
) -> list[dict[str, Any]]:
    with immediate_tx(conn):
        return acquire_leases_tx(
            conn,
            session_id=session_id,
            project=project,
            globs=globs,
            tasks=tasks,
            resources=resources,
            ttl=ttl,
            leader_epoch=leader_epoch,
            now=now,
        )


def check_leases(
    conn: sqlite3.Connection,
    *,
    session_id: str,
    project: str,
    globs: list[str] | None = None,
    tasks: list[str] | None = None,
    resources: list[str] | None = None,
    now: int | None = None,
) -> list[dict[str, Any]]:
    proj = normalize_project(project)
    ts = int(time.time()) if now is None else now
    requests: list[tuple[str, str]] = []
    for g in globs or []:
        ng = normalize_glob(g)
        if ng:
            requests.append(("glob", ng))
    for t in tasks or []:
        if t.strip():
            requests.append(("task", t.strip()))
    for r in resources or []:
        if r.strip():
            requests.append(("resource", r.strip()))

    with immediate_tx(conn):
        reap_stale(conn, ts)
        return _find_conflicts(conn, proj, session_id, requests)


def renew_leases(
    conn: sqlite3.Connection,
    *,
    session_id: str,
    lease_ids: list[str] | None = None,
    project: str | None = None,
    ttl: int = DEFAULT_LEASE_TTL,
    now: int | None = None,
) -> int:
    ts = int(time.time()) if now is None else now
    leased_until = ts + ttl
    with immediate_tx(conn):
        reap_stale(conn, ts)
        if lease_ids:
            qmarks = ",".join("?" for _ in lease_ids)
            cur = conn.execute(
                f"UPDATE leases SET leased_until = ? "
                f"WHERE holder_session_id = ? AND id IN ({qmarks})",
                [leased_until, session_id, *lease_ids],
            )
            return cur.rowcount
        if project:
            proj = normalize_project(project)
            cur = conn.execute(
                "UPDATE leases SET leased_until = ? WHERE holder_session_id = ? AND project = ?",
                (leased_until, session_id, proj),
            )
            return cur.rowcount
        cur = conn.execute(
            "UPDATE leases SET leased_until = ? WHERE holder_session_id = ?",
            (leased_until, session_id),
        )
        return cur.rowcount


def release_leases(
    conn: sqlite3.Connection,
    *,
    session_id: str,
    lease_ids: list[str] | None = None,
    project: str | None = None,
    force: bool = False,
    now: int | None = None,
) -> int:
    ts = int(time.time()) if now is None else now
    with immediate_tx(conn):
        reap_stale(conn, ts)
        if lease_ids:
            qmarks = ",".join("?" for _ in lease_ids)
            if force:
                rows = conn.execute(
                    f"SELECT id, project FROM leases WHERE id IN ({qmarks})",
                    lease_ids,
                ).fetchall()
                cur = conn.execute(
                    f"DELETE FROM leases WHERE id IN ({qmarks})", lease_ids
                )
            else:
                rows = conn.execute(
                    f"SELECT id, project FROM leases WHERE holder_session_id = ? AND id IN ({qmarks})",
                    [session_id, *lease_ids],
                ).fetchall()
                cur = conn.execute(
                    f"DELETE FROM leases WHERE holder_session_id = ? AND id IN ({qmarks})",
                    [session_id, *lease_ids],
                )
            for proj in {r["project"] for r in rows}:
                record_audit(
                    conn,
                    proj,
                    "lease.released",
                    session_id,
                    f"Released {cur.rowcount} lease(s)",
                    {"lease_ids": [r["id"] for r in rows if r["project"] == proj]},
                    ts,
                )
            return cur.rowcount

        if project:
            proj = normalize_project(project)
            cur = conn.execute(
                "DELETE FROM leases WHERE holder_session_id = ? AND project = ?",
                (session_id, proj),
            )
            if cur.rowcount:
                record_audit(
                    conn, proj, "lease.released", session_id, f"Released {cur.rowcount} lease(s)", {}, ts
                )
            return cur.rowcount

        cur = conn.execute("DELETE FROM leases WHERE holder_session_id = ?", (session_id,))
        return cur.rowcount


def list_leases(
    conn: sqlite3.Connection,
    *,
    project: str | None = None,
    kind: str | None = None,
    now: int | None = None,
) -> list[dict[str, Any]]:
    ts = int(time.time()) if now is None else now
    if kind and kind not in ALLOWED_LEASE_KINDS:
        raise ValueError(f"Invalid lease kind {kind!r}")
    with immediate_tx(conn):
        reap_stale(conn, ts)
        sql = (
            "SELECT l.*, s.alias AS holder_alias, s.harness AS holder_harness "
            "FROM leases l LEFT JOIN sessions s ON s.session_id = l.holder_session_id "
            "WHERE 1=1"
        )
        params: list[Any] = []
        if project:
            sql += " AND l.project = ?"
            params.append(normalize_project(project))
        if kind:
            sql += " AND l.kind = ?"
            params.append(kind)
        sql += " ORDER BY l.project, l.kind, l.pattern"
        rows = conn.execute(sql, params).fetchall()
        result: list[dict[str, Any]] = []
        for row in rows:
            d = row_to_dict(row) or {}
            d["ttl_remaining"] = max(0, int(d["leased_until"]) - ts)
            result.append(d)
        return result
