"""Deterministic semantic Coordination Stall detector and cooldown-deduplicated nudger."""

from __future__ import annotations

import hashlib
import re
import sqlite3
import time
from pathlib import Path
from typing import Any

from . import (
    DEFAULT_STALL_ACK_THRESHOLD,
    DEFAULT_STALL_COOLDOWN,
    DEFAULT_STALL_IDLE_THRESHOLD,
    DEFAULT_STALL_QUEUE_THRESHOLD,
)
from .db import immediate_tx, row_to_dict
from .identity import model_matches
from .leader import get_leader_status
from .ledger import review_claimable
from .liveness import reap_stale
from .paths import detect_project, normalize_project


def _make_fingerprint(code: str, entities: list[str]) -> str:
    raw = f"{code}:{'|'.join(sorted(entities))}"
    digest = hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]
    return f"{code}:{digest}"


def _find_wait_cycles(edges: dict[str, str]) -> list[list[str]]:
    """Find directed cycles in `owner_session -> waited_on_session`."""
    cycles: list[list[str]] = []
    seen_canonical: set[tuple[str, ...]] = set()
    for start in sorted(edges):
        path: list[str] = []
        visited_idx: dict[str, int] = {}
        cur: str | None = start
        while cur and cur in edges:
            if cur in visited_idx:
                cyc = path[visited_idx[cur] :]
                if len(cyc) >= 2:
                    min_i = cyc.index(min(cyc))
                    norm = tuple(cyc[min_i:] + cyc[:min_i])
                    if norm not in seen_canonical:
                        seen_canonical.add(norm)
                        cycles.append(list(norm))
                break
            visited_idx[cur] = len(path)
            path.append(cur)
            cur = edges.get(cur)
    return cycles


def analyze_stalls(
    conn: sqlite3.Connection,
    *,
    project: str | None = None,
    idle_threshold: int = DEFAULT_STALL_IDLE_THRESHOLD,
    ack_threshold: int = DEFAULT_STALL_ACK_THRESHOLD,
    queue_threshold: int = DEFAULT_STALL_QUEUE_THRESHOLD,
    now: int | None = None,
) -> list[dict[str, Any]]:
    """Pure, deterministic coordination stall inspection across 5 failure classes."""
    proj = normalize_project(project) if project else detect_project()
    ts = int(time.time()) if now is None else now

    with immediate_tx(conn):
        reap_stale(conn, ts)

        ldr = get_leader_status(conn, proj, ts)
        live_master = (
            str(ldr["holder_session_id"])
            if ldr and ldr.get("alive")
            else None
        )

        sessions = [
            row_to_dict(r) or {}
            for r in conn.execute(
                "SELECT * FROM sessions WHERE project = ? AND status NOT IN ('offline','stopped') AND role != 'subagent'",
                (proj,),
            ).fetchall()
        ]
        live_ids = {str(s["session_id"]) for s in sessions}

        findings: list[dict[str, Any]] = []

        # 1. WAIT_CYCLE: circular owner -> waited_on edges in swarm_tasks
        active_run = conn.execute(
            "SELECT * FROM swarm_runs WHERE project = ? AND status = 'active' LIMIT 1",
            (proj,),
        ).fetchone()
        open_tasks: list[dict[str, Any]] = []
        if active_run is not None:
            open_tasks = [
                row_to_dict(r) or {}
                for r in conn.execute(
                    "SELECT * FROM swarm_tasks WHERE run_id = ? "
                    "AND state NOT IN ('done','cancelled','failed')",
                    (active_run["id"],),
                ).fetchall()
            ]
            edges: dict[str, str] = {}
            for t in open_tasks:
                if (
                    t["state"] == "waiting_on_peer"
                    and t.get("owner_session_id")
                    and t.get("waited_on_session_id")
                ):
                    edges[str(t["owner_session_id"])] = str(t["waited_on_session_id"])
            for cyc in _find_wait_cycles(edges):
                findings.append(
                    {
                        "code": "WAIT_CYCLE",
                        "severity": "high",
                        "project": proj,
                        "fingerprint": _make_fingerprint("WAIT_CYCLE", cyc),
                        "summary": f"Circular wait cycle detected across: {' -> '.join(cyc)}",
                        "unstick_target": live_master or cyc[0],
                        "evidence": {"cycle": cyc},
                    }
                )

            # 2. ALL_IDLE_OPEN_WORK: open slices exist, zero busy sessions, past idle_threshold
            busy_count = sum(1 for s in sessions if s["status"] == "busy")
            if open_tasks and busy_count == 0:
                latest_activity = max(
                    [int(t["updated_at"]) for t in open_tasks]
                    + [int(s["last_seen"]) for s in sessions]
                    + [int(active_run["created_at"])]
                )
                idle_age = ts - latest_activity
                # Also allow open pending/working slices when every live session is idle/paused and oldest open task exceeded threshold
                oldest_open = min(int(t["updated_at"]) for t in open_tasks)
                if (ts - oldest_open) >= idle_threshold and (idle_age >= idle_threshold or all(s["status"] in ("idle", "paused_quota") for s in sessions)):
                    findings.append(
                        {
                            "code": "ALL_IDLE_OPEN_WORK",
                            "severity": "medium",
                            "project": proj,
                            "fingerprint": _make_fingerprint(
                                "ALL_IDLE_OPEN_WORK", [str(active_run["id"])]
                            ),
                            "summary": (
                                f"{len(open_tasks)} open swarm task(s) remain while zero sessions are busy "
                                f"(oldest untouched {ts - oldest_open}s)"
                            ),
                            "unstick_target": live_master,
                            "evidence": {
                                "run_id": active_run["id"],
                                "open_tasks": [t["id"] for t in open_tasks],
                                "idle_seconds": ts - oldest_open,
                            },
                        }
                    )

        # 3. UNACKED_DELIVERY: delivered direct messages or board_mentions unacked past ack_threshold
        direct_unacked = conn.execute(
            "SELECT id, resolved_to, delivered_at, subject FROM messages "
            "WHERE project = ? AND state = 'delivered' AND priority != 'low' "
            "AND delivered_at IS NOT NULL AND (? - delivered_at) >= ?",
            (proj, ts, ack_threshold),
        ).fetchall()
        for row in direct_unacked:
            sid = str(row["resolved_to"] or "")
            if sid in live_ids:
                findings.append(
                    {
                        "code": "UNACKED_DELIVERY",
                        "severity": "medium",
                        "project": proj,
                        "fingerprint": _make_fingerprint("UNACKED_DELIVERY", [str(row["id"]), sid]),
                        "summary": (
                            f"Direct message {row['id']} ({row['subject']}) unacked by {sid} "
                            f"for {ts - int(row['delivered_at'])}s"
                        ),
                        "unstick_target": sid,
                        "evidence": {"message_id": row["id"], "session_id": sid},
                    }
                )

        mention_unacked = conn.execute(
            "SELECT bm.message_id, bm.session_id, bm.delivered_at, m.subject "
            "FROM board_mentions bm JOIN messages m ON m.id = bm.message_id "
            "WHERE m.project = ? AND bm.state = 'delivered' AND m.priority != 'low' "
            "AND bm.delivered_at IS NOT NULL AND (? - bm.delivered_at) >= ?",
            (proj, ts, ack_threshold),
        ).fetchall()
        for row in mention_unacked:
            sid = str(row["session_id"])
            if sid in live_ids:
                findings.append(
                    {
                        "code": "UNACKED_DELIVERY",
                        "severity": "medium",
                        "project": proj,
                        "fingerprint": _make_fingerprint(
                            "UNACKED_DELIVERY", [str(row["message_id"]), sid]
                        ),
                        "summary": (
                            f"Board mention {row['message_id']} ({row['subject']}) unacked by {sid} "
                            f"for {ts - int(row['delivered_at'])}s"
                        ),
                        "unstick_target": sid,
                        "evidence": {"message_id": row["message_id"], "session_id": sid},
                    }
                )

        # 4. UNSTAFFED_QUEUE: queued Role Queue tasks past queue_threshold with zero eligible hosts
        queued_q_rows = conn.execute(
            "SELECT id, to_target, required_model, created_at, subject FROM messages "
            "WHERE project = ? AND state = 'queued' AND to_target LIKE 'queue:%' "
            "AND (? - created_at) >= ?",
            (proj, ts, queue_threshold),
        ).fetchall()
        unstaffed_by_queue: dict[str, list[str]] = {}
        for qrow in queued_q_rows:
            target = str(qrow["to_target"])
            _, rest = target.split(":", 1)
            q_harness, q_role = rest.split("/", 1)
            req_model = qrow["required_model"]
            eligible = [
                s
                for s in sessions
                if s["status"] != "paused_quota"
                and (q_harness == "any" or s["harness"] == q_harness)
                and (s["role"] == q_role or s["role"] == "any")
                and model_matches(s.get("model"), req_model)
                and review_claimable(conn, str(qrow["id"]), str(s["session_id"]))
            ]
            if not eligible:
                key = f"{target}|{req_model or ''}"
                unstaffed_by_queue.setdefault(key, []).append(str(qrow["id"]))

        for qkey, mids in sorted(unstaffed_by_queue.items()):
            qname, req_m = qkey.split("|", 1)
            findings.append(
                {
                    "code": "UNSTAFFED_QUEUE",
                    "severity": "high",
                    "project": proj,
                    "fingerprint": _make_fingerprint("UNSTAFFED_QUEUE", [qkey, *mids]),
                    "summary": (
                        f"Queue {qname}"
                        + (f" (model={req_m})" if req_m else "")
                        + f" has {len(mids)} queued task(s) with zero eligible non-paused hosts"
                    ),
                    "unstick_target": live_master,
                    "evidence": {"queue": qname, "required_model": req_m or None, "message_ids": mids},
                }
            )

        # 5. ORPHANED_ESCALATION: open decision.needed/blocker or in_review work with no live Master
        if live_master is None:
            open_esc = conn.execute(
                "SELECT id, kind, subject FROM messages "
                "WHERE project = ? AND kind IN ('decision.needed','blocker') "
                "AND state IN ('queued','delivered','claimed','orphaned')",
                (proj,),
            ).fetchall()
            in_review = [t for t in open_tasks if t["state"] == "in_review"]
            if open_esc or in_review:
                ent = [str(r["id"]) for r in open_esc] + [str(t["id"]) for t in in_review]
                findings.append(
                    {
                        "code": "ORPHANED_ESCALATION",
                        "severity": "critical",
                        "project": proj,
                        "fingerprint": _make_fingerprint("ORPHANED_ESCALATION", ent),
                        "summary": (
                            f"No live Project Master while {len(open_esc)} escalation(s) and "
                            f"{len(in_review)} in_review task(s) await resolution"
                        ),
                        "unstick_target": None,
                        "evidence": {
                            "escalation_ids": [r["id"] for r in open_esc],
                            "in_review_task_ids": [t["id"] for t in in_review],
                        },
                    }
                )

        # 6. STOPPED_UNACKED_TASK: aged assigns held by stopped / recently-offline recipients.
        # Offline rows older than 6h and pre-run assigns are history, not backlog (AAI3 flood guard).
        _run_bound = int(active_run["created_at"]) if active_run is not None else None
        stopped_rows = conn.execute(
            "SELECT m.id, m.kind, m.resolved_to, m.from_session, m.delivered_at, m.created_at, s.status "
            "FROM messages m JOIN sessions s ON s.session_id = m.resolved_to "
            "WHERE m.project = ? AND m.kind IN ('task.assign','handoff') "
            "AND m.state IN ('queued','delivered') AND m.priority != 'low' "
            "AND (? - COALESCE(m.delivered_at, m.created_at)) >= ? "
            "AND (s.status = 'stopped' OR (s.status = 'offline' AND (? - s.last_seen) <= 21600)) "
            "AND (? IS NULL OR m.created_at >= ?) "
            "ORDER BY COALESCE(m.delivered_at, m.created_at) ASC",
            (proj, ts, ack_threshold, ts, _run_bound, _run_bound),
        ).fetchall()
        _total_stopped = len(stopped_rows)
        for _idx, row in enumerate(stopped_rows[:5], start=1):
            _sid = str(row["resolved_to"])
            _assigner = str(row["from_session"])
            _waiting_since = int(row["delivered_at"] or row["created_at"])
            findings.append(
                {
                    "code": "STOPPED_UNACKED_TASK",
                    "severity": "high",
                    "project": proj,
                    "fingerprint": _make_fingerprint("STOPPED_UNACKED_TASK", [str(row["id"]), _sid]),
                    "summary": (
                        f"{_sid} ({row['status']}) holds unacked {row['kind']} {row['id']} "
                        f"from {_assigner} for {ts - _waiting_since}s "
                        f"({_idx} of {_total_stopped} held unacked assigns)"
                    ),
                    "unstick_target": live_master or (_assigner if _assigner in live_ids else None),
                    "evidence": {
                        "session_id": _sid,
                        "status": str(row["status"]),
                        "message_id": str(row["id"]),
                        "assigner": _assigner,
                        "waiting_since": _waiting_since,
                    },
                }
            )

        # 7. SWARM_LEDGER_DRIFT: all tasks still pending while a worker board post
        # claims completion in its subject. Subject-anchored match only; posts by
        # the run creator or current leader (roster/protocol text) never fire it.
        if active_run is not None:
            _all_states = [
                str(r[0])
                for r in conn.execute(
                    "SELECT state FROM swarm_tasks WHERE run_id = ?", (active_run["id"],)
                ).fetchall()
            ]
            if _all_states and all(s == "pending" for s in _all_states):
                _excluded_authors = {str(active_run["created_by"])}
                if live_master:
                    _excluded_authors.add(live_master)
                _drift_re = re.compile(r"^(\[#[^\]]+\]\s*)?(LANDED|VERIFIED)\b", re.IGNORECASE)
                _posts = conn.execute(
                    "SELECT id, subject, from_session FROM messages "
                    "WHERE project = ? AND visibility = 'board' AND created_at >= ? "
                    "ORDER BY created_at ASC",
                    (proj, int(active_run["created_at"])),
                ).fetchall()
                _hits = [
                    str(r["id"])
                    for r in _posts
                    if str(r["from_session"]) not in _excluded_authors
                    and _drift_re.match(str(r["subject"] or ""))
                ]
                if _hits:
                    findings.append(
                        {
                            "code": "SWARM_LEDGER_DRIFT",
                            "severity": "medium",
                            "project": proj,
                            "fingerprint": _make_fingerprint("SWARM_LEDGER_DRIFT", [str(active_run["id"])]),
                            "summary": (
                                f"Swarm run {active_run['id']} still has {len(_all_states)} pending "
                                f"task(s) while board posts already claim completion"
                            ),
                            "unstick_target": live_master,
                            "evidence": {
                                "run_id": str(active_run["id"]),
                                "pending_task_count": len(_all_states),
                                "board_message_ids": _hits[:5],
                            },
                        }
                    )

    findings.sort(key=lambda f: (f["code"], f["fingerprint"]))
    return findings


def emit_stall_nudges(
    conn: sqlite3.Connection,
    *,
    actor_session: str,
    project: str | None = None,
    idle_threshold: int = DEFAULT_STALL_IDLE_THRESHOLD,
    ack_threshold: int = DEFAULT_STALL_ACK_THRESHOLD,
    queue_threshold: int = DEFAULT_STALL_QUEUE_THRESHOLD,
    cooldown: int = DEFAULT_STALL_COOLDOWN,
    now: int | None = None,
    root: Path | None = None,
) -> dict[str, Any]:
    """Run `analyze_stalls` and emit at most one Board Post `@mention` nudge per fingerprint/cooldown."""
    from .messaging import post_board_message

    proj = normalize_project(project) if project else detect_project()
    ts = int(time.time()) if now is None else now
    findings = analyze_stalls(
        conn,
        project=proj,
        idle_threshold=idle_threshold,
        ack_threshold=ack_threshold,
        queue_threshold=queue_threshold,
        now=ts,
    )

    nudged: list[dict[str, Any]] = []
    suppressed: list[str] = []
    for f in findings:
        target = f.get("unstick_target")
        if not target:
            continue
        fp = str(f["fingerprint"])
        prev = conn.execute(
            "SELECT last_notified_at FROM stall_nudges WHERE project = ? AND fingerprint = ?",
            (proj, fp),
        ).fetchone()
        if prev is not None and (ts - int(prev["last_notified_at"])) < cooldown:
            suppressed.append(fp)
            continue

        subj = f"Stall alert [{f['code']}]"[:160]
        body = f"@{target} {f['summary']}\nSTALL_FINGERPRINT: {fp}"[:4096]
        posted = post_board_message(
            conn,
            from_session=actor_session,
            subject=subj,
            body=body,
            project=proj,
            kind="notice",
            priority="normal",
            mentions=[str(target)],
            now=ts,
            root=root,
        )
        with immediate_tx(conn):
            conn.execute(
                "INSERT INTO stall_nudges(project, fingerprint, last_notified_at, last_msg_id) "
                "VALUES (?, ?, ?, ?) "
                "ON CONFLICT(project, fingerprint) DO UPDATE SET "
                "last_notified_at = excluded.last_notified_at, last_msg_id = excluded.last_msg_id",
                (proj, fp, ts, posted["id"]),
            )
        nudged.append(
            {
                "fingerprint": fp,
                "code": f["code"],
                "target": target,
                "message_id": posted["id"],
            }
        )

    return {
        "project": proj,
        "findings": findings,
        "nudged": nudged,
        "suppressed": suppressed,
    }
