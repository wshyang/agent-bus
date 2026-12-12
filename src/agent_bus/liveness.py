"""OS PID + start-time liveness verification and lazy transactional reaping."""

from __future__ import annotations

import json
import os
import sqlite3
import time

from . import DEFAULT_RESUME_TTL, DEFAULT_SESSION_STALE_TTL
from .identity import pid_start_time


def is_pid_alive(pid: int, stored_start: str) -> bool:
    """True iff OS process `pid` exists AND matches its recorded start timestamp."""
    if pid <= 0:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        pass
    except OSError:
        return False

    current_start = pid_start_time(pid)
    if (
        current_start is not None
        and stored_start
        and stored_start != "unknown"
        and current_start != stored_start
    ):
        return False
    return True


def alive_for_exclusion(pid: int, stored_start: str) -> bool:
    """Slot-blocking liveness: unknown start evidence counts as alive (unproven != reusable)."""
    return is_pid_alive(pid, stored_start)


def alive_for_trust(pid: int, stored_start: str | None) -> bool:
    """Trust-grade liveness: positive evidence only. Unknown/unreadable start != trusted."""
    if pid <= 0 or not stored_start or stored_start == "unknown":
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        pass
    except OSError:
        return False
    current_start = pid_start_time(pid)
    return current_start is not None and current_start == stored_start


def check_holder_liveness(
    pid: int,
    pid_start: str,
    leased_until: int,
    now: int | None = None,
) -> tuple[bool, str]:
    """Return (is_alive, reason) where reason is alive|dead_pid|ttl_expired."""
    ts = int(time.time()) if now is None else now
    if not is_pid_alive(pid, pid_start):
        return False, "dead_pid"
    if ts > leased_until:
        return False, "ttl_expired"
    return True, "alive"


def reap_stale(
    conn: sqlite3.Connection,
    now: int | None = None,
    session_stale_ttl: int = DEFAULT_SESSION_STALE_TTL,
) -> dict[str, int]:
    """Sweep dead/stale sessions, quota auto-resumes, expired leases, and stale claims inside a tx."""
    ts = int(time.time()) if now is None else now
    counts = {
        "sessions_offlined": 0,
        "sessions_stopped": 0,
        "sessions_resumed_quota": 0,
        "leases_expired": 0,
        "claims_requeued": 0,
    }

    # 1. Auto-resume paused_quota sessions whose cooldown has elapsed.
    paused_rows = conn.execute(
        "SELECT session_id, project, resume_after FROM sessions "
        "WHERE status = 'paused_quota' AND resume_after IS NOT NULL AND resume_after <= ?",
        (ts,),
    ).fetchall()
    for prow in paused_rows:
        conn.execute(
            "UPDATE sessions SET status = 'idle', quota_reason = NULL, "
            "paused_at = NULL, resume_after = NULL WHERE session_id = ?",
            (prow["session_id"],),
        )
        counts["sessions_resumed_quota"] += 1
        conn.execute(
            "INSERT INTO audit_events(ts, project, event_type, actor_session, summary, details_json) "
            "VALUES (?, ?, 'session.quota_resumed', ?, ?, ?)",
            (
                ts,
                prow["project"],
                prow["session_id"],
                f"Session {prow['session_id']} auto-resumed after quota cooldown",
                '{"auto":true}',
            ),
        )

    # 2. Expire stopped alias slots past resume_ttl.
    stopped_rows = conn.execute(
        "SELECT session_id, project, alias, stopped_at, resume_ttl FROM sessions "
        "WHERE status = 'stopped'",
    ).fetchall()
    for srow in stopped_rows:
        stopped_at = srow["stopped_at"]
        rttl = int(srow["resume_ttl"] or DEFAULT_RESUME_TTL)
        if stopped_at is not None and ts > (int(stopped_at) + rttl):
            conn.execute(
                "UPDATE sessions SET status = 'offline', alias = NULL, listen_mode = 'off' "
                "WHERE session_id = ?",
                (srow["session_id"],),
            )
            counts["sessions_offlined"] += 1
            conn.execute(
                "INSERT INTO audit_events(ts, project, event_type, actor_session, summary, details_json) "
                "VALUES (?, ?, 'session.offline', ?, ?, ?)",
                (
                    ts,
                    srow["project"],
                    srow["session_id"],
                    f"Stopped slot {srow['session_id']} (@{srow['alias']}) expired",
                    '{"reason":"resume_ttl_expired"}',
                ),
            )

    # 3. Stop/offline live sessions with dead PIDs or stale heartbeats.
    live_rows = conn.execute(
        "SELECT session_id, project, alias, pid, pid_start, last_seen FROM sessions "
        "WHERE status NOT IN ('offline','stopped')"
    ).fetchall()
    dead_sessions: set[str] = set()
    for row in live_rows:
        pid_ok = is_pid_alive(row["pid"], row["pid_start"])
        stale = (ts - int(row["last_seen"])) > session_stale_ttl
        if not pid_ok or stale:
            reason = "dead_pid" if not pid_ok else "stale_heartbeat"
            dead_sessions.add(row["session_id"])
            if row["alias"]:
                conn.execute(
                    "UPDATE sessions SET status = 'stopped', stopped_at = COALESCE(stopped_at, ?) "
                    "WHERE session_id = ?",
                    (ts, row["session_id"]),
                )
                counts["sessions_stopped"] += 1
                conn.execute(
                    "INSERT INTO audit_events(ts, project, event_type, actor_session, summary, details_json) "
                    "VALUES (?, ?, 'session.stopped', ?, ?, ?)",
                    (
                        ts,
                        row["project"],
                        row["session_id"],
                        f"Session {row['session_id']} (@{row['alias']}) moved to stopped ({reason})",
                        json.dumps({"reason": reason, "alias": row["alias"]}, separators=(",", ":")),
                    ),
                )
            else:
                conn.execute(
                    "UPDATE sessions SET status = 'offline' WHERE session_id = ?",
                    (row["session_id"],),
                )
                counts["sessions_offlined"] += 1
                conn.execute(
                    "INSERT INTO audit_events(ts, project, event_type, actor_session, summary, details_json) "
                    "VALUES (?, ?, 'session.offline', ?, ?, ?)",
                    (
                        ts,
                        row["project"],
                        row["session_id"],
                        f"Session {row['session_id']} marked offline ({reason})",
                        json.dumps({"reason": reason}, separators=(",", ":")),
                    ),
                )

    # 4. Expire leases whose TTL passed or whose holder PID died.
    # Leases bound to an open wave's worktrees are kept until land/abandon so failover can adopt them.
    wave_bound = {
        str(r[0])
        for r in conn.execute(
            "SELECT j.value FROM worktrees w, json_each(w.bound_leases_json) j "
            "WHERE w.status = 'active' AND ("
            " w.name IN (SELECT integration_worktree FROM swarm_waves WHERE state = 'open' AND project = w.project)"
            " OR w.name IN (SELECT t.worktree_name FROM swarm_tasks t JOIN swarm_waves sw ON sw.id = t.wave_id"
            "  WHERE sw.state = 'open' AND sw.project = w.project))"
        ).fetchall()
    }
    lease_rows = conn.execute(
        "SELECT id, project, kind, pattern, holder_session_id, holder_pid, holder_pid_start, leased_until "
        "FROM leases"
    ).fetchall()
    for row in lease_rows:
        if str(row["id"]) in wave_bound:
            continue
        alive, reason = check_holder_liveness(
            row["holder_pid"], row["holder_pid_start"], int(row["leased_until"]), ts
        )
        if not alive:
            conn.execute("DELETE FROM leases WHERE id = ?", (row["id"],))
            counts["leases_expired"] += 1
            conn.execute(
                "INSERT INTO audit_events(ts, project, event_type, actor_session, summary, details_json) "
                "VALUES (?, ?, 'lease.expired', ?, ?, ?)",
                (
                    ts,
                    row["project"],
                    row["holder_session_id"],
                    f"Lease {row['kind']}:{row['pattern']} expired ({reason})",
                    json.dumps({"lease_id": row["id"], "reason": reason}, separators=(",", ":")),
                ),
            )

    # 5. Re-queue claimed tasks whose claim TTL expired or whose claimer died/stopped.
    claimed_rows = conn.execute(
        "SELECT m.id, m.project, m.to_target, m.claimed_by, m.claim_expires_at, "
        "s.pid, s.pid_start, s.status AS claimer_status "
        "FROM messages m LEFT JOIN sessions s ON s.session_id = m.claimed_by "
        "WHERE m.state = 'claimed'"
    ).fetchall()
    for row in claimed_rows:
        expired = row["claim_expires_at"] is not None and ts > int(row["claim_expires_at"])
        claimer_dead = (
            row["claimed_by"] in dead_sessions
            or row["claimer_status"] in ("offline", "stopped")
            or (
                row["pid"] is not None
                and not is_pid_alive(int(row["pid"]), str(row["pid_start"] or ""))
            )
        )
        if expired or claimer_dead:
            reason = "claim_expired" if expired else "claimer_dead"
            conn.execute(
                "UPDATE messages SET state = 'queued', claimed_by = NULL, "
                "resolved_to = NULL, claim_expires_at = NULL WHERE id = ?",
                (row["id"],),
            )
            counts["claims_requeued"] += 1
            conn.execute(
                "INSERT INTO audit_events(ts, project, event_type, actor_session, summary, details_json) "
                "VALUES (?, ?, 'task.requeued', ?, ?, ?)",
                (
                    ts,
                    row["project"],
                    row["claimed_by"],
                    f"Task {row['id']} returned to {row['to_target']} ({reason})",
                    json.dumps({"message_id": row["id"], "reason": reason}, separators=(",", ":")),
                ),
            )

    return counts
