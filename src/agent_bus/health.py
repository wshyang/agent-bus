"""Worker health probes: bounded worktree mtime scan + read-only JSONL error tailer.

Flag-and-notify only: never kills workers, never writes harness stores, never
persists raw transcript text (structured metadata: category, counts, offsets).
"""

from __future__ import annotations

import json
import os
import sqlite3
import time
from pathlib import Path
from typing import Any

from .db import immediate_tx, record_audit, row_to_dict
from .leader import _leader_status_row
from .liveness import is_pid_alive
from .tombstone import SessionStores

DAEMON_ACTOR = "system:daemon"
TRANSCRIPT_TAIL_BYTES = 65536
RETRY_ALERT_THRESHOLD = 3
DEFAULT_WORKTREE_IDLE_TTL = 1800
DEFAULT_TRANSCRIPT_IDLE_TTL = 600
_SKIP_DIRS = {".git", "target", "node_modules", "build", "dist", ".venv"}


def holds_open_work(conn: sqlite3.Connection, session_id: str) -> bool:
    row = conn.execute(
        "SELECT status FROM sessions WHERE session_id = ?", (session_id,)
    ).fetchone()
    if row is not None and row["status"] == "busy":
        return True
    if conn.execute(
        "SELECT 1 FROM messages WHERE claimed_by = ? AND state = 'claimed' LIMIT 1",
        (session_id,),
    ).fetchone():
        return True
    return bool(
        conn.execute(
            "SELECT 1 FROM swarm_tasks "
            "WHERE owner_session_id = ? AND state IN ('working', 'in_review') LIMIT 1",
            (session_id,),
        ).fetchone()
    )


def latest_worktree_mtime(path: str | Path, *, max_depth: int = 3, max_entries: int = 500) -> int | None:
    """Newest file mtime under path (bounded: depth<=3, <=500 visited entries)."""
    root = Path(path)
    if not root.is_dir():
        return None
    latest: int | None = None
    visited = 0
    stack: list[tuple[Path, int]] = [(root, 0)]
    while stack and visited < max_entries:
        cur, depth = stack.pop()
        try:
            entries = list(os.scandir(cur))
        except OSError:
            continue
        for entry in entries:
            if visited >= max_entries:
                break
            visited += 1
            try:
                if entry.is_dir(follow_symlinks=False):
                    if depth < max_depth and entry.name not in _SKIP_DIRS:
                        stack.append((Path(entry.path), depth + 1))
                elif entry.is_file(follow_symlinks=False):
                    mt = int(entry.stat(follow_symlinks=False).st_mtime)
                    if latest is None or mt > latest:
                        latest = mt
            except OSError:
                continue
    return latest


def resolve_bound_worktree(conn: sqlite3.Connection, session_id: str) -> str | None:
    wt = conn.execute(
        "SELECT path FROM worktrees WHERE owner_session_id = ? AND status = 'active' "
        "ORDER BY created_at DESC LIMIT 1",
        (session_id,),
    ).fetchone()
    if wt is not None:
        return str(wt["path"])
    row = conn.execute(
        "SELECT worktree_path FROM sessions WHERE session_id = ?", (session_id,)
    ).fetchone()
    return str(row["worktree_path"]) if row is not None and row["worktree_path"] else None


def transcript_path_for(harness: str, native_id: str, stores: SessionStores) -> Path | None:
    try:
        if harness == "pi" and stores.pi_dir is not None:
            base = stores.pi_dir / "sessions"
            suffix = f"_{native_id}.jsonl"
            for sub in sorted((e.path for e in os.scandir(base) if e.is_dir()), reverse=True):
                for e in os.scandir(sub):
                    if e.is_file() and e.name.endswith(suffix):
                        return Path(e.path)
        elif harness == "claude" and stores.claude_dir is not None:
            cand = stores.claude_dir / "projects"
            for sub in sorted((e.path for e in os.scandir(cand) if e.is_dir()), reverse=True):
                p = Path(sub) / f"{native_id}.jsonl"
                if p.is_file():
                    return p
    except OSError:
        return None
    return None


def classify_error_text(text: str) -> str:
    low = text.lower()
    if "429" in text or "rate limit" in low or "too many requests" in low:
        return "quota_429"
    if "credit" in low or "quota" in low or "billing" in low:
        return "out_of_credits"
    if "timed out" in low or "timeout" in low or "network" in low or "econnreset" in low or "connection" in low:
        return "network_timeout"
    if "500" in text or "502" in text or "503" in text or "520" in text or "internal server" in low or "overloaded" in low:
        return "api_5xx"
    return "harness_error"


def _error_category_from_record(rec: dict[str, Any]) -> str | None:
    """Classify ONLY structured terminal/retry records; everything else -> None."""
    # pi: {"type":"message","message":{"role":"assistant","stopReason":"error","errorMessage":...}}
    msg = rec.get("message")
    if isinstance(msg, dict):
        sr = msg.get("stopReason")
        if sr == "error":
            em = msg.get("errorMessage")
            return classify_error_text(em if isinstance(em, str) else "")
        if str(msg.get("role", "")) == "assistant" and sr in ("stop", "length", "toolUse"):
            return ""  # successful assistant turn -> reset signal
    # pi retry: {"customType":"pi-retry:retry", ...}
    if rec.get("customType") == "pi-retry:retry":
        return "__retry__"
    # claude: {"type":"user","isApiErrorMessage":true,"message":{"content":"..."}}
    if rec.get("isApiErrorMessage") is True:
        content = ""
        m = rec.get("message")
        if isinstance(m, dict) and isinstance(m.get("content"), str):
            content = m["content"]
        elif isinstance(rec.get("content"), str):
            content = rec["content"]
        return classify_error_text(content)
    # claude system error subtypes: {"type":"system","subtype":"...error..."}
    if rec.get("type") == "system" and isinstance(rec.get("subtype"), str):
        sub = rec["subtype"].lower()
        if "error" in sub:
            return classify_error_text(str(rec.get("error") or rec.get("message") or sub))
    return None


def _get_health_row(conn: sqlite3.Connection, session_id: str) -> dict[str, Any] | None:
    row = conn.execute(
        "SELECT * FROM session_health WHERE session_id = ?", (session_id,)
    ).fetchone()
    return row_to_dict(row) if row is not None else None


def _upsert_health(
    conn: sqlite3.Connection,
    session_id: str,
    project: str,
    ts: int,
    *,
    transcript_path: str | None = None,
    transcript_offset: int | None = None,
    transcript_last_chg: int | None = None,
    set_stalled_since: bool = False,
    clear_stalled: bool = False,
    stall_alerted: int | None = None,
    error_category: str | None = None,
    error_count: int | None = None,
    consecutive_retries: int | None = None,
    error_alerted: int | None = None,
) -> dict[str, Any]:
    existing = _get_health_row(conn, session_id)
    if existing is None:
        conn.execute(
            "INSERT INTO session_health(session_id, project, transcript_path, transcript_offset, "
            "transcript_last_chg, stalled_since, stall_alerted, error_category, error_count, "
            "consecutive_retries, error_alerted, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                session_id,
                project,
                transcript_path,
                int(transcript_offset or 0),
                transcript_last_chg,
                ts if (set_stalled_since and existing is None) else None,
                int(stall_alerted or 0),
                error_category,
                int(error_count or 0),
                int(consecutive_retries or 0),
                int(error_alerted or 0),
                ts,
            ),
        )
    else:
        sets: list[str] = ["updated_at = ?"]
        params: list[Any] = [ts]
        if transcript_path is not None:
            sets.append("transcript_path = ?")
            params.append(transcript_path)
        if transcript_offset is not None:
            sets.append("transcript_offset = ?")
            params.append(int(transcript_offset))
        if transcript_last_chg is not None:
            sets.append("transcript_last_chg = ?")
            params.append(transcript_last_chg)
        if set_stalled_since and existing.get("stalled_since") is None:
            sets.append("stalled_since = ?")
            params.append(ts)
        if clear_stalled:
            sets.append("stalled_since = NULL")
        if stall_alerted is not None:
            sets.append("stall_alerted = ?")
            params.append(int(stall_alerted))
        if error_category is not None:
            sets.append("error_category = ?")
            params.append(error_category)
        if error_count is not None:
            sets.append("error_count = ?")
            params.append(int(error_count))
        if consecutive_retries is not None:
            sets.append("consecutive_retries = ?")
            params.append(int(consecutive_retries))
        if error_alerted is not None:
            sets.append("error_alerted = ?")
            params.append(int(error_alerted))
        params.append(session_id)
        conn.execute(
            f"UPDATE session_health SET {', '.join(sets)} WHERE session_id = ?", params
        )
    return _get_health_row(conn, session_id) or {"session_id": session_id}


def tail_transcript_errors(
    conn: sqlite3.Connection,
    *,
    session_id: str,
    project: str,
    transcript_file: Path,
    now: int | None = None,
) -> dict[str, Any]:
    """Tail one JSONL transcript; update session_health cursor + counters. Never stores raw text."""
    ts = int(time.time()) if now is None else now
    before = _get_health_row(conn, session_id) or {}
    offset = int(before.get("transcript_offset") or 0)
    prev_path = before.get("transcript_path")
    try:
        size = transcript_file.stat().st_size
    except OSError:
        return {"session_id": session_id, "error": "stat_failed"}
    if prev_path and prev_path != str(transcript_file):
        offset = 0  # rotated to a different file
    if size < offset:
        # Compaction/truncation: reset cursor to EOF, do NOT rescan.
        _upsert_health(
            conn, session_id, project, ts,
            transcript_path=str(transcript_file), transcript_offset=size,
        )
        return {"session_id": session_id, "reset": True, "offset": size}
    start = max(offset, size - TRANSCRIPT_TAIL_BYTES)
    grew = size > offset
    try:
        with open(transcript_file, "rb") as fh:
            fh.seek(start)
            data = fh.read(size - start)
    except OSError:
        return {"session_id": session_id, "error": "read_failed"}
    last_nl = data.rfind(b"\n")
    if last_nl < 0:
        # Only a partial line: preserve cursor (except catch up if start > offset).
        new_offset = start if start > offset else offset
        _upsert_health(
            conn, session_id, project, ts,
            transcript_path=str(transcript_file), transcript_offset=new_offset,
        )
        return {"session_id": session_id, "offset": new_offset, "partial": True}
    complete = data[: last_nl + 1].decode("utf-8", errors="ignore")
    new_offset = start + last_nl + 1
    error_count = int(before.get("error_count") or 0)
    retries = int(before.get("consecutive_retries") or 0)
    category: str | None = before.get("error_category")
    events: list[str] = []
    trailing_success = False
    for line in complete.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            rec = json.loads(line)
        except ValueError:
            continue
        if not isinstance(rec, dict):
            continue
        cat = _error_category_from_record(rec)
        if cat is None:
            continue
        if cat == "":
            retries = 0
            trailing_success = True
            continue
        trailing_success = False
        if cat == "__retry__":
            retries += 1
            events.append("retry")
            continue
        error_count += 1
        category = cat
        events.append(cat)
    _upsert_health(
        conn, session_id, project, ts,
        transcript_path=str(transcript_file),
        transcript_offset=new_offset,
        transcript_last_chg=ts if grew else None,
        error_category=category,
        error_count=error_count,
        consecutive_retries=retries,
    )
    return {
        "session_id": session_id,
        "offset": new_offset,
        "events": events,
        "error_count": error_count,
        "consecutive_retries": retries,
        "category": category,
        "trailing_success": trailing_success,
    }


def _live_leader(conn: sqlite3.Connection, project: str, ts: int) -> str | None:
    status = _leader_status_row(conn, project, ts)
    if status and status.get("alive"):
        return str(status["holder_session_id"])
    return None


def _send_leader_alert(
    conn: sqlite3.Connection,
    *,
    project: str,
    leader_session: str,
    subject: str,
    body: str,
    ts: int,
    root: Path | None,
) -> bool:
    from .messaging import send_message

    try:
        with immediate_tx(conn):
            send_message(
                conn,
                from_session=DAEMON_ACTOR,
                to_target=leader_session,
                kind="notice",
                priority="urgent",
                subject=subject[:160],
                body=body[:4096],
                project=project,
                caller_verified=None,
                allow_offline=True,
                # Edge-triggered alerts intentionally re-fire after re-arm;
                # a per-episode key keeps keyless dedupe from swallowing them.
                idempotency_key=f"daemon-alert:{ts}:{subject[:80]}",
                now=ts,
                root=root,
            )
        return True
    except Exception:
        return False


def probe_worker_health(
    conn: sqlite3.Connection,
    *,
    worktree_idle_ttl: int = DEFAULT_WORKTREE_IDLE_TTL,
    transcript_idle_ttl: int = DEFAULT_TRANSCRIPT_IDLE_TTL,
    probe_logs: bool = True,
    stores: SessionStores | None = None,
    now: int | None = None,
    root: Path | None = None,
) -> dict[str, Any]:
    """One non-raising sweep over live sessions; edge-triggered alerts to live leaders."""
    ts = int(time.time()) if now is None else now
    stores = stores or SessionStores.from_env()
    result: dict[str, Any] = {"checked": 0, "stalled": [], "log_errors": [], "alerts_sent": 0}
    try:
        sessions = conn.execute(
            "SELECT session_id, harness, native_session_id, project, status, pid, pid_start "
            "FROM sessions WHERE status NOT IN ('offline', 'stopped', 'paused_quota')"
        ).fetchall()
    except Exception:
        return result
    for sess in sessions:
        sid = str(sess["session_id"])
        project = str(sess["project"])
        result["checked"] += 1
        try:
            if not is_pid_alive(int(sess["pid"]), str(sess["pid_start"])):
                continue
        except Exception:
            continue

        # --- transcript tailing (pi/claude JSONL only) ---
        tail_res: dict[str, Any] | None = None
        tpath: Path | None = None
        if probe_logs:
            tpath = transcript_path_for(str(sess["harness"]), str(sess["native_session_id"]), stores)
            if tpath is not None:
                try:
                    with immediate_tx(conn):
                        tail_res = tail_transcript_errors(
                            conn, session_id=sid, project=project,
                            transcript_file=tpath, now=ts,
                        )
                except Exception:
                    tail_res = None

        # --- stall detection ---
        stalled_now = False
        if holds_open_work(conn, sid):
            wt_path = resolve_bound_worktree(conn, sid)
            wt_mtime = latest_worktree_mtime(wt_path) if wt_path else None
            health = _get_health_row(conn, sid) or {}
            last_chg = health.get("transcript_last_chg")
            transcript_idle = (ts - int(last_chg)) if last_chg is not None else 10**9
            if (
                wt_path is not None
                and wt_mtime is not None
                and (ts - wt_mtime) > worktree_idle_ttl
                and transcript_idle > transcript_idle_ttl
            ):
                stalled_now = True

        with immediate_tx(conn):
            health = _get_health_row(conn, sid)
            if stalled_now:
                _upsert_health(conn, sid, project, ts, set_stalled_since=True)
                result["stalled"].append(sid)
            elif health is not None and health.get("stalled_since") is not None:
                _upsert_health(
                    conn, sid, project, ts,
                    clear_stalled=True, stall_alerted=0,
                    set_stalled_since=False,
                )
            health_after = _get_health_row(conn, sid)

        # Edge-triggered stall alert (0 -> 1 only).
        if (
            stalled_now
            and health_after is not None
            and int(health_after.get("stall_alerted") or 0) == 0
        ):
            leader = _live_leader(conn, project, ts)
            sent = False
            if leader:
                sent = _send_leader_alert(
                    conn, project=project, leader_session=leader,
                    subject=f"WORKER_STALLED: {sid}",
                    body=(
                        f"Worker {sid} in project {project} is busy (or holds open work) but its "
                        f"worktree has had no file changes for > {worktree_idle_ttl}s and its "
                        f"transcript has had no growth for > {transcript_idle_ttl}s. "
                        f"Flagged only — no process was killed."
                    ),
                    ts=ts, root=root,
                )
            with immediate_tx(conn):
                _upsert_health(
                    conn, sid, project, ts,
                    stall_alerted=1,
                    error_alerted=int((health_after or {}).get("error_alerted") or 0),
                )
                record_audit(
                    conn, project, "daemon.worker_stalled", DAEMON_ACTOR,
                    f"WORKER_STALLED flagged for {sid} (leader_alert_sent={sent})",
                    {"session_id": sid, "leader_alert_sent": sent}, ts,
                )
            if sent:
                result["alerts_sent"] += 1

        # Edge-triggered log-error alert: trigger on a terminal error in this
        # chunk or on crossing the retry threshold; re-arm on trailing success.
        if tail_res is not None:
            retries = int(tail_res.get("consecutive_retries") or 0)
            errs = int(tail_res.get("error_count") or 0)
            category = tail_res.get("category")
            terminal = [e for e in (tail_res.get("events") or []) if e != "retry"]
            trigger = bool(terminal) or retries >= RETRY_ALERT_THRESHOLD
            with immediate_tx(conn):
                health_now = _get_health_row(conn, sid) or {}
            if trigger and int(health_now.get("error_alerted") or 0) == 0:
                leader = _live_leader(conn, project, ts)
                sent = False
                if leader:
                    sent = _send_leader_alert(
                        conn, project=project, leader_session=leader,
                        subject=f"WORKER_LOG_ERROR: {sid} ({category or 'harness_error'})",
                        body=(
                            f"Worker {sid} in project {project} hit structured harness error "
                            f"category={category or 'harness_error'} (errors={errs}, "
                            f"consecutive_retries={retries}). Metadata only — no transcript text included."
                        ),
                        ts=ts, root=root,
                    )
                with immediate_tx(conn):
                    _upsert_health(
                        conn, sid, project, ts,
                        error_alerted=1,
                        stall_alerted=int(health_now.get("stall_alerted") or 0),
                    )
                    record_audit(
                        conn, project, "daemon.worker_log_error", DAEMON_ACTOR,
                        f"WORKER_LOG_ERROR for {sid}: category={category or 'harness_error'} "
                        f"errors={errs} retries={retries} leader_alert_sent={sent}",
                        {"session_id": sid, "category": category, "errors": errs,
                         "retries": retries, "leader_alert_sent": sent}, ts,
                    )
                if sent:
                    result["alerts_sent"] += 1
                result["log_errors"].append(sid)
            elif (
                int(health_now.get("error_alerted") or 0) == 1
                and tail_res.get("trailing_success")
                and retries < RETRY_ALERT_THRESHOLD
            ):
                with immediate_tx(conn):
                    _upsert_health(conn, sid, project, ts, error_alerted=0)
    return result
