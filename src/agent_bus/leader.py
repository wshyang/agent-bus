"""Per-project master election, PID+TTL liveness, monotonic epoch fencing, and orphan adoption."""

from __future__ import annotations

import sqlite3
import time
from pathlib import Path
from typing import Any

from . import CHECKPOINT_SUMMARY_LIMIT_BYTES, DEFAULT_LEADER_TTL
from .db import gen_id, immediate_tx, record_audit, row_to_dict
from .liveness import check_holder_liveness, reap_stale
from .paths import normalize_project
from .spool import append_spool, build_wake_record

ADOPTABLE_KINDS = (
    "task.result",
    "blocker",
    "decision.needed",
    "handoff",
    "query",
    "reply",
)


class LeaderConflictError(RuntimeError):
    def __init__(self, current: dict[str, Any]) -> None:
        self.current = current
        super().__init__(
            f"Project {current['project']!r} already has live master "
            f"{current['holder_session_id']} (epoch={current['epoch']}, "
            f"ttl_remaining={current['ttl_remaining']}s)"
        )


class StaleEpochError(RuntimeError):
    def __init__(
        self,
        project: str,
        expected_epoch: int,
        actual_epoch: int | None,
        current_holder: str | None,
    ) -> None:
        self.project = project
        self.expected_epoch = expected_epoch
        self.actual_epoch = actual_epoch
        self.current_holder = current_holder
        super().__init__(
            f"STALE_EPOCH on project {project!r}: caller passed epoch={expected_epoch}, "
            f"but current epoch={actual_epoch} (holder={current_holder})"
        )


def _leader_status_row(
    conn: sqlite3.Connection,
    project: str,
    now: int,
) -> dict[str, Any] | None:
    row = conn.execute(
        "SELECT pl.*, s.alias AS holder_alias, s.harness AS holder_harness, s.status AS holder_status "
        "FROM project_leaders pl "
        "LEFT JOIN sessions s ON s.session_id = pl.holder_session_id "
        "WHERE pl.project = ?",
        (project,),
    ).fetchone()
    if row is None:
        return None
    d = row_to_dict(row) or {}
    alive, reason = check_holder_liveness(
        int(d["holder_pid"]), str(d["holder_pid_start"]), int(d["leased_until"]), now
    )
    if d.get("holder_status") in ("offline", "stopped"):
        alive = False
        if reason == "alive":
            reason = f"session_{d['holder_status']}"
    d["alive"] = alive
    d["liveness_reason"] = reason
    d["ttl_remaining"] = max(0, int(d["leased_until"]) - now)
    return d


def get_leader_status(
    conn: sqlite3.Connection,
    project: str,
    now: int | None = None,
) -> dict[str, Any] | None:
    proj = normalize_project(project)
    ts = int(time.time()) if now is None else now
    with immediate_tx(conn):
        reap_stale(conn, ts)
        return _leader_status_row(conn, proj, ts)


def verify_leader_epoch(
    conn: sqlite3.Connection,
    project: str,
    expected_epoch: int,
    now: int | None = None,
) -> None:
    """Reject stale master operations inside an open transaction."""
    ts = int(time.time()) if now is None else now
    row = conn.execute(
        "SELECT holder_session_id, holder_pid, holder_pid_start, epoch, leased_until "
        "FROM project_leaders WHERE project = ?",
        (project,),
    ).fetchone()
    if row is None:
        raise StaleEpochError(project, expected_epoch, None, None)
    actual_epoch = int(row["epoch"])
    if actual_epoch != expected_epoch:
        raise StaleEpochError(
            project, expected_epoch, actual_epoch, str(row["holder_session_id"])
        )
    alive, _ = check_holder_liveness(
        int(row["holder_pid"]), str(row["holder_pid_start"]), int(row["leased_until"]), ts
    )
    if not alive:
        raise StaleEpochError(
            project, expected_epoch, actual_epoch, f"{row['holder_session_id']} (expired)"
        )


def _broadcast_leader_changed(
    conn: sqlite3.Connection,
    *,
    project: str,
    old_holder: str,
    new_holder: str,
    new_epoch: int,
    reason: str,
    checkpoint_path: str | None,
    ts: int,
    root: Path | None,
) -> list[str]:
    peers = conn.execute(
        "SELECT session_id FROM sessions "
        "WHERE project = ? AND status NOT IN ('offline','stopped') AND session_id != ?",
        (project, new_holder),
    ).fetchall()
    if not peers:
        return []

    thread_id = gen_id("thr")
    subject = f"Master changed for {project}: {new_holder} (epoch {new_epoch})"[:160]
    body_lines = [
        f"Project master changed for `{project}`.",
        f"PREVIOUS_MASTER: {old_holder} ({reason})",
        f"NEW_MASTER: {new_holder}",
        f"EPOCH: {new_epoch}",
    ]
    if checkpoint_path:
        body_lines.append(f"CHECKPOINT: {checkpoint_path}")
    body = "\n".join(body_lines)
    body_bytes = len(body.encode("utf-8"))

    notified: list[str] = []
    for p in peers:
        peer_sid = p["session_id"]
        msg_id = gen_id("msg")
        conn.execute(
            "INSERT INTO messages(id, thread_id, reply_to, project, kind, priority, visibility, "
            "from_session, to_target, resolved_to, leader_epoch, subject, body, body_bytes, "
            "artifacts_json, state, created_at, evidence_class) "
            "VALUES (?, ?, NULL, ?, 'leader.changed', 'urgent', 'direct', ?, ?, ?, ?, ?, ?, ?, '[]', 'queued', ?, 'internal')",
            (
                msg_id,
                thread_id,
                project,
                new_holder,
                peer_sid,
                peer_sid,
                new_epoch,
                subject,
                body,
                body_bytes,
                ts,
            ),
        )
        msg_row = row_to_dict(
            conn.execute("SELECT * FROM messages WHERE id = ?", (msg_id,)).fetchone()
        )
        if msg_row:
            append_spool(peer_sid, build_wake_record(msg_row, "direct"), root, conn=conn)
            notified.append(peer_sid)
    return notified


def _collect_swarm_summary_tx(conn: sqlite3.Connection, project: str) -> dict[str, Any] | None:
    run = conn.execute(
        "SELECT * FROM swarm_runs WHERE project = ? AND status = 'active' LIMIT 1",
        (project,),
    ).fetchone()
    if run is None:
        return None
    from .ledger import _compute_rollup

    tasks = [
        row_to_dict(r) or {}
        for r in conn.execute(
            "SELECT * FROM swarm_tasks WHERE run_id = ? ORDER BY created_at ASC",
            (run["id"],),
        ).fetchall()
    ]
    out = row_to_dict(run) or {}
    out["summary"] = _compute_rollup(tasks)
    return out


def claim_leader(
    conn: sqlite3.Connection,
    *,
    session_id: str,
    project: str,
    ttl: int = DEFAULT_LEADER_TTL,
    force: bool = False,
    now: int | None = None,
    root: Path | None = None,
) -> dict[str, Any]:
    from .waves import adopt_open_waves_tx  # waves imports this module

    proj = normalize_project(project)
    ts = int(time.time()) if now is None else now
    if ttl <= 0:
        raise ValueError("Leader TTL must be > 0")

    with immediate_tx(conn):
        reap_stale(conn, ts)

        sess = conn.execute(
            "SELECT session_id, pid, pid_start, status FROM sessions WHERE session_id = ?",
            (session_id,),
        ).fetchone()
        if sess is None:
            raise ValueError(
                f"Session {session_id!r} is not registered. Run `agent-bus register` first."
            )
        if sess["status"] in ("offline", "stopped"):
            conn.execute(
                "UPDATE sessions SET status = 'online', stopped_at = NULL, last_seen = ? WHERE session_id = ?",
                (ts, session_id),
            )

        current = _leader_status_row(conn, proj, ts)
        leased_until = ts + ttl

        # Case 1: No existing leader.
        if current is None:
            conn.execute(
                "INSERT INTO project_leaders(project, holder_session_id, holder_pid, "
                "holder_pid_start, epoch, leased_until, checkpoint_path, checkpoint_summary, updated_at) "
                "VALUES (?, ?, ?, ?, 1, ?, NULL, NULL, ?)",
                (proj, session_id, sess["pid"], sess["pid_start"], leased_until, ts),
            )
            conn.execute(
                "UPDATE swarm_runs SET leader_epoch = 1 WHERE project = ? AND status = 'active'",
                (proj,),
            )
            adopt_open_waves_tx(conn, project=proj, session_id=session_id, epoch=1, ts=ts)
            record_audit(
                conn,
                proj,
                "leader.claimed",
                session_id,
                f"{session_id} became master for {proj} (epoch=1)",
                {"epoch": 1, "ttl": ttl},
                ts,
            )
            return {
                "claimed": True,
                "takeover": False,
                "renewed": False,
                "project": proj,
                "holder_session_id": session_id,
                "epoch": 1,
                "leased_until": leased_until,
                "adopted_messages": [],
                "active_worker_leases": [],
                "active_worktrees": [],
                "swarm_summary": _collect_swarm_summary_tx(conn, proj),
                "notified_sessions": [],
            }

        # Case 2: Same holder renewing while alive.
        if current["holder_session_id"] == session_id and current["alive"] and not force:
            conn.execute(
                "UPDATE project_leaders SET holder_pid = ?, holder_pid_start = ?, "
                "leased_until = ?, updated_at = ? WHERE project = ? AND epoch = ?",
                (sess["pid"], sess["pid_start"], leased_until, ts, proj, current["epoch"]),
            )
            return {
                "claimed": True,
                "takeover": False,
                "renewed": True,
                "project": proj,
                "holder_session_id": session_id,
                "epoch": int(current["epoch"]),
                "leased_until": leased_until,
                "checkpoint_path": current.get("checkpoint_path"),
                "checkpoint_summary": current.get("checkpoint_summary"),
                "adopted_messages": [],
                "active_worker_leases": [],
                "active_worktrees": [],
                "swarm_summary": _collect_swarm_summary_tx(conn, proj),
                "notified_sessions": [],
            }

        # Case 3: Another holder is live and fresh, and force=False -> reject.
        if current["alive"] and not force:
            raise LeaderConflictError(current)

        # Case 4: Takeover (dead PID, expired TTL, offline/stopped, or explicit human force-transfer).
        old_epoch = int(current["epoch"])
        new_epoch = old_epoch + 1
        old_holder = str(current["holder_session_id"])
        reason = "human_transfer" if (force and current["alive"]) else str(current["liveness_reason"])

        cur = conn.execute(
            "UPDATE project_leaders SET holder_session_id = ?, holder_pid = ?, "
            "holder_pid_start = ?, epoch = ?, leased_until = ?, updated_at = ? "
            "WHERE project = ? AND epoch = ?",
            (
                session_id,
                sess["pid"],
                sess["pid_start"],
                new_epoch,
                leased_until,
                ts,
                proj,
                old_epoch,
            ),
        )
        if cur.rowcount != 1:
            raise LeaderConflictError(_leader_status_row(conn, proj, ts) or current)

        conn.execute(
            "UPDATE swarm_runs SET leader_epoch = ? WHERE project = ? AND status = 'active'",
            (new_epoch, proj),
        )
        # reap_stale keeps leases bound to open waves, so they are still here to hand over.
        adopt_open_waves_tx(
            conn, project=proj, session_id=session_id, epoch=new_epoch, ts=ts, previous_leader=old_holder
        )

        # Adopt unacked direct items AND unacked board_mentions addressed to the previous master.
        adopted: list[dict[str, Any]] = []
        if old_holder != session_id:
            qmarks = ",".join("?" for _ in ADOPTABLE_KINDS)
            orphan_rows = conn.execute(
                f"SELECT * FROM messages WHERE project = ? AND resolved_to = ? "
                f"AND state IN ('queued','delivered') AND kind IN ({qmarks}) "
                f"ORDER BY created_at ASC",
                [proj, old_holder, *ADOPTABLE_KINDS],
            ).fetchall()
            for orow in orphan_rows:
                conn.execute(
                    "UPDATE messages SET resolved_to = ?, passcode_ok = NULL, sender_pid = NULL, sender_pid_start = NULL, sender_role = NULL, sender_project = NULL, token_ok = 0, evidence_class = NULL, state = 'queued', delivered_at = NULL "
                    "WHERE id = ?",
                    (session_id, orow["id"]),
                )
                updated = row_to_dict(
                    conn.execute("SELECT * FROM messages WHERE id = ?", (orow["id"],)).fetchone()
                )
                if updated:
                    adopted.append(
                        {
                            "id": updated["id"],
                            "kind": updated["kind"],
                            "from_session": updated["from_session"],
                            "subject": updated["subject"],
                            "visibility": updated.get("visibility", "direct"),
                        }
                    )
                    if updated["priority"] != "low":
                        append_spool(session_id, build_wake_record(updated, "direct"), root, conn=conn)

            mention_orphans = conn.execute(
                f"SELECT m.* FROM board_mentions bm "
                f"JOIN messages m ON m.id = bm.message_id "
                f"WHERE m.project = ? AND bm.session_id = ? "
                f"AND bm.state IN ('queued','delivered') AND m.kind IN ({qmarks}) "
                f"ORDER BY m.created_at ASC",
                [proj, old_holder, *ADOPTABLE_KINDS],
            ).fetchall()
            for mrow in mention_orphans:
                already = conn.execute(
                    "SELECT state FROM board_mentions WHERE message_id = ? AND session_id = ?",
                    (mrow["id"], session_id),
                ).fetchone()
                if already is not None:
                    conn.execute(
                        "DELETE FROM board_mentions WHERE message_id = ? AND session_id = ?",
                        (mrow["id"], old_holder),
                    )
                else:
                    conn.execute(
                        "UPDATE board_mentions SET session_id = ?, state = 'queued', delivered_at = NULL "
                        "WHERE message_id = ? AND session_id = ?",
                        (session_id, mrow["id"], old_holder),
                    )
                m_dict = row_to_dict(mrow)
                if m_dict:
                    adopted.append(
                        {
                            "id": m_dict["id"],
                            "kind": m_dict["kind"],
                            "from_session": m_dict["from_session"],
                            "subject": m_dict["subject"],
                            "visibility": "board",
                        }
                    )
                    if m_dict["priority"] != "low":
                        append_spool(session_id, build_wake_record(m_dict, "board"), root, conn=conn)

            # Release dead master's own leases (live worker leases stay intact).
            if not current["alive"]:
                conn.execute(
                    "DELETE FROM leases WHERE project = ? AND holder_session_id = ?",
                    (proj, old_holder),
                )

        active_leases = [
            row_to_dict(r) or {}
            for r in conn.execute(
                "SELECT id, kind, pattern, holder_session_id, leased_until "
                "FROM leases WHERE project = ? ORDER BY kind, pattern",
                (proj,),
            ).fetchall()
        ]
        active_worktrees = [
            row_to_dict(r) or {}
            for r in conn.execute(
                "SELECT id, name, mode, path, branch_name, owner_session_id "
                "FROM worktrees WHERE project = ? AND status = 'active' ORDER BY created_at ASC",
                (proj,),
            ).fetchall()
        ]
        swarm_summary = _collect_swarm_summary_tx(conn, proj)

        notified = _broadcast_leader_changed(
            conn,
            project=proj,
            old_holder=old_holder,
            new_holder=session_id,
            new_epoch=new_epoch,
            reason=reason,
            checkpoint_path=current.get("checkpoint_path"),
            ts=ts,
            root=root,
        )

        record_audit(
            conn,
            proj,
            "leader.takeover",
            session_id,
            f"Master failover for {proj}: {old_holder} -> {session_id} "
            f"(epoch {old_epoch}->{new_epoch}, reason={reason}, adopted={len(adopted)})",
            {
                "old_holder": old_holder,
                "new_holder": session_id,
                "old_epoch": old_epoch,
                "new_epoch": new_epoch,
                "reason": reason,
                "adopted_count": len(adopted),
            },
            ts,
        )

        return {
            "claimed": True,
            "takeover": True,
            "renewed": False,
            "project": proj,
            "holder_session_id": session_id,
            "previous_holder": old_holder,
            "previous_reason": reason,
            "epoch": new_epoch,
            "leased_until": leased_until,
            "checkpoint_path": current.get("checkpoint_path"),
            "checkpoint_summary": current.get("checkpoint_summary"),
            "adopted_messages": adopted,
            "active_worker_leases": active_leases,
            "active_worktrees": active_worktrees,
            "swarm_summary": swarm_summary,
            "notified_sessions": notified,
        }


def checkpoint_leader(
    conn: sqlite3.Connection,
    *,
    session_id: str,
    project: str,
    ledger_path: str | None = None,
    summary: str | None = None,
    epoch: int | None = None,
    now: int | None = None,
) -> dict[str, Any]:
    proj = normalize_project(project)
    ts = int(time.time()) if now is None else now
    if summary is not None and len(summary.encode("utf-8")) > CHECKPOINT_SUMMARY_LIMIT_BYTES:
        raise ValueError(
            f"Checkpoint summary exceeds {CHECKPOINT_SUMMARY_LIMIT_BYTES} bytes"
        )
    resolved_ledger = (
        str(Path(ledger_path).expanduser().resolve()) if ledger_path else None
    )

    with immediate_tx(conn):
        reap_stale(conn, ts)
        current = _leader_status_row(conn, proj, ts)
        if current is None or current["holder_session_id"] != session_id:
            raise PermissionError(
                f"Session {session_id!r} is not the current master of {proj!r}"
            )
        if epoch is not None and int(current["epoch"]) != epoch:
            raise StaleEpochError(
                proj, epoch, int(current["epoch"]), str(current["holder_session_id"])
            )
        conn.execute(
            "UPDATE project_leaders SET "
            "checkpoint_path = COALESCE(?, checkpoint_path), "
            "checkpoint_summary = COALESCE(?, checkpoint_summary), "
            "updated_at = ? WHERE project = ? AND holder_session_id = ?",
            (resolved_ledger, summary, ts, proj, session_id),
        )
        record_audit(
            conn,
            proj,
            "leader.checkpoint",
            session_id,
            f"Checkpoint updated by {session_id} (epoch={current['epoch']})",
            {"checkpoint_path": resolved_ledger},
            ts,
        )
        return _leader_status_row(conn, proj, ts) or {}


def release_leader(
    conn: sqlite3.Connection,
    *,
    session_id: str,
    project: str,
    now: int | None = None,
) -> bool:
    proj = normalize_project(project)
    ts = int(time.time()) if now is None else now
    with immediate_tx(conn):
        cur = conn.execute(
            "DELETE FROM project_leaders WHERE project = ? AND holder_session_id = ?",
            (proj, session_id),
        )
        if cur.rowcount:
            record_audit(
                conn,
                proj,
                "leader.released",
                session_id,
                f"{session_id} voluntarily stepped down as master of {proj}",
                {},
                ts,
            )
            return True
        return False


def renew_leader_if_held(
    conn: sqlite3.Connection,
    *,
    session_id: str,
    ttl: int = DEFAULT_LEADER_TTL,
    now: int | None = None,
) -> int:
    """Renew any project_leaders lease currently held by `session_id` (inside caller's tx)."""
    ts = int(time.time()) if now is None else now
    cur = conn.execute(
        "UPDATE project_leaders SET leased_until = ?, updated_at = ? "
        "WHERE holder_session_id = ?",
        (ts + ttl, ts, session_id),
    )
    return cur.rowcount
