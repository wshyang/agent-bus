"""Human observability: status overview, live audit watch, escalations, and local archive."""

from __future__ import annotations

import hashlib
import json
import os
import sqlite3
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .db import immediate_tx, open_db, row_to_dict
from .daemon import daemon_status as _daemon_status
from .filters import REPEAT_WINDOW_SECONDS, recent_blocked_senders
from .leader import get_leader_status
from .leases import list_leases
from .ledger import get_swarm_status
from .liveness import reap_stale
from .paths import archive_dir, normalize_project
from .worktrees import list_worktrees


def _fmt_ts(ts: int) -> str:
    return datetime.fromtimestamp(ts, tz=timezone.utc).astimezone().strftime("%H:%M:%S")


def _sha256_of(path: Path) -> str | None:
    try:
        return hashlib.sha256(path.read_bytes()).hexdigest()
    except OSError:
        return None


def find_skill_drift(
    *,
    runtime_skill: Path | None = None,
    home: Path | None = None,
) -> list[str]:
    """Read-only: installed harness SKILL.md copies whose digest differs from runtime."""
    home = Path.home() if home is None else Path(home).expanduser()
    runtime = (
        Path(runtime_skill).expanduser()
        if runtime_skill is not None
        else Path(__file__).resolve().parents[2] / "skills/agent-bus/SKILL.md"
    )
    digest = _sha256_of(runtime)
    if digest is None:
        return []
    agy_dir = os.environ.get("AGY_PLUGIN_DIR")
    candidates: list[Path] = [
        Path(agy_dir).expanduser() / "skills/agent-bus/SKILL.md"
        if agy_dir
        else home / ".gemini/config/plugins/agent-bus/skills/agent-bus/SKILL.md",
        home / ".local/lib/agent-bus/adapters/claude/skills/agent-bus/SKILL.md",
        home / ".pi/agent/skills/agent-bus/SKILL.md",
    ]
    candidates.extend(sorted(home.glob(".claude/plugins/*/skills/agent-bus/SKILL.md")))
    drift: list[str] = []
    for cand in candidates:
        if cand == runtime:
            continue
        cand_digest = _sha256_of(cand)
        if cand_digest is not None and cand_digest != digest:
            drift.append(str(cand))
    return drift


def list_escalations(
    conn: sqlite3.Connection,
    *,
    project: str | None = None,
    now: int | None = None,
) -> list[dict[str, Any]]:
    ts = int(time.time()) if now is None else now
    with immediate_tx(conn):
        reap_stale(conn, ts)
        sql = (
            "SELECT id, thread_id, project, kind, priority, from_session, to_target, "
            "resolved_to, subject, state, created_at, artifacts_json "
            "FROM messages WHERE kind IN ('decision.needed','blocker') "
            "AND state IN ('queued','delivered','claimed','orphaned')"
        )
        params: list[Any] = []
        if project:
            sql += " AND project = ?"
            params.append(normalize_project(project))
        sql += " ORDER BY created_at ASC"
        rows = conn.execute(sql, params).fetchall()
        out = [row_to_dict(r) or {} for r in rows]
        for item in out:
            try:
                item["artifacts"] = json.loads(item.get("artifacts_json") or "[]")
            except ValueError:
                item["artifacts"] = []
        return out


def build_status(
    conn: sqlite3.Connection,
    *,
    project: str | None = None,
    include_offline: bool = False,
    now: int | None = None,
) -> dict[str, Any]:
    ts = int(time.time()) if now is None else now
    proj_filter = normalize_project(project) if project else None

    with immediate_tx(conn):
        reap_stale(conn, ts)

        # `doing`: derived from claimed work already on the bus (zero model tokens).
        sess_sql = (
            "SELECT s.*, COALESCE("
            "(SELECT t.title FROM swarm_tasks t WHERE t.owner_session_id = s.session_id "
            "AND t.state = 'working' ORDER BY t.updated_at DESC LIMIT 1), "
            "(SELECT m.subject FROM messages m WHERE m.claimed_by = s.session_id "
            "AND m.state = 'claimed' ORDER BY m.created_at DESC LIMIT 1)"
            ") AS doing FROM sessions s WHERE 1=1"
        )
        sess_params: list[Any] = []
        if proj_filter:
            sess_sql += " AND s.project = ?"
            sess_params.append(proj_filter)
        if not include_offline:
            sess_sql += " AND s.status != 'offline'"
        sess_sql += " ORDER BY s.project, s.harness, s.registered_at"
        sessions = [row_to_dict(r) or {} for r in conn.execute(sess_sql, sess_params).fetchall()]

        proj_rows = conn.execute(
            "SELECT DISTINCT project FROM ("
            "SELECT project FROM sessions UNION "
            "SELECT project FROM project_leaders UNION "
            "SELECT project FROM leases UNION "
            "SELECT project FROM worktrees WHERE status = 'active' UNION "
            "SELECT project FROM swarm_runs WHERE status = 'active' UNION "
            "SELECT project FROM messages WHERE state IN ('queued','claimed','delivered')"
            + (" UNION SELECT project FROM project_trust" if conn.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'project_trust'").fetchone() else "")
            + ") ORDER BY project"
        ).fetchall()
        projects = [r["project"] for r in proj_rows if not proj_filter or r["project"] == proj_filter]

        queue_sql = (
            "SELECT project, to_target, state, COUNT(*) AS cnt "
            "FROM messages WHERE to_target LIKE 'queue:%' AND state IN ('queued','claimed') "
        )
        q_params: list[Any] = []
        if proj_filter:
            queue_sql += "AND project = ? "
            q_params.append(proj_filter)
        queue_sql += "GROUP BY project, to_target, state ORDER BY project, to_target"
        queues = [row_to_dict(r) or {} for r in conn.execute(queue_sql, q_params).fetchall()]

        if conn.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'project_trust'").fetchone():
            pt_sql = "SELECT project, granted_by, granted_at FROM project_trust"
            pt_params: list[Any] = []
            if proj_filter:
                pt_sql += " WHERE project = ?"
                pt_params.append(proj_filter)
            pt_sql += " ORDER BY project"
            project_trust = [row_to_dict(r) or {} for r in conn.execute(pt_sql, pt_params).fetchall()]
        else:
            project_trust = []

        blocked_senders = recent_blocked_senders(
            conn, since=ts - REPEAT_WINDOW_SECONDS, project=proj_filter
        )

        if conn.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_health'").fetchone():
            wh_sql = (
                "SELECT session_id, project, transcript_path, transcript_offset, "
                "transcript_last_chg, stalled_since, stall_alerted, error_category, "
                "error_count, consecutive_retries, error_alerted, updated_at "
                "FROM session_health"
            )
            wh_params: list[Any] = []
            if proj_filter:
                wh_sql += " WHERE project = ?"
                wh_params.append(proj_filter)
            wh_sql += " ORDER BY project, session_id"
            worker_health = [row_to_dict(r) or {} for r in conn.execute(wh_sql, wh_params).fetchall()]
        else:
            worker_health = []

    leaders: dict[str, dict[str, Any] | None] = {}
    swarms: dict[str, dict[str, Any]] = {}
    for p in projects:
        leaders[p] = get_leader_status(conn, p, ts)
        sw = get_swarm_status(conn, project=p)
        if sw is not None:
            swarms[p] = sw

    leases = list_leases(conn, project=proj_filter, now=ts)
    worktrees = list_worktrees(conn, project=proj_filter, include_removed=False, now=ts)
    escalations = list_escalations(conn, project=proj_filter, now=ts)

    return {
        "timestamp": ts,
        "projects": projects,
        "leaders": leaders,
        "swarms": swarms,
        "sessions": sessions,
        "leases": leases,
        "worktrees": worktrees,
        "queues": queues,
        "project_trust": project_trust,
        "blocked_senders": blocked_senders,
        "escalations": escalations,
        "skill_drift": find_skill_drift(),
        "daemon": _daemon_status(),
        "worker_health": worker_health,
    }


def format_status_text(status: dict[str, Any]) -> str:
    lines: list[str] = []
    lines.append(f"=== agent-bus status ({_fmt_ts(status['timestamp'])}) ===")

    lines.append("\n## Project Masters")
    if not status["projects"]:
        lines.append("  (none)")
    else:
        for proj in status["projects"]:
            ldr = status["leaders"].get(proj)
            if not ldr:
                lines.append(f"  {proj}: (no master)")
            else:
                state = "ALIVE" if ldr["alive"] else f"STALE({ldr['liveness_reason']})"
                alias = f" @{ldr['holder_alias']}" if ldr.get("holder_alias") else ""
                ckpt = f" ckpt={ldr['checkpoint_path']}" if ldr.get("checkpoint_path") else ""
                lines.append(
                    f"  {proj}: {ldr['holder_session_id']}{alias} "
                    f"epoch={ldr['epoch']} {state} ttl={ldr['ttl_remaining']}s{ckpt}"
                )

    swarms = status.get("swarms") or {}
    if swarms:
        lines.append(f"\n## Active Swarms ({len(swarms)})")
        for proj, sw in sorted(swarms.items()):
            sm = sw["summary"]
            lines.append(
                f"  [{proj}] {sw['id']} {sw['title']!r} "
                f"{sm['done']}/{sm['active_total']} done "
                f"(working={sm['working']} in_review={sm['in_review']} blocked={sm['blocked']})"
            )

    lines.append(f"\n## Project Trust ({len(status.get('project_trust') or [])})")
    if not status.get("project_trust"):
        lines.append("  (none)")
    else:
        for pt in status["project_trust"]:
            lines.append(f"  {pt['project']}: trusted granted_by={pt['granted_by']} granted_at={pt['granted_at']}")

    lines.append(f"\n## Active Sessions ({len(status['sessions'])})")
    if not status["sessions"]:
        lines.append("  (none)")
    else:
        for s in status["sessions"]:
            alias = f" @{s['alias']}" if s.get("alias") else ""
            model_bit = f" model={s['model']}" if s.get("model") else ""
            desired_bit = f" desired={s['desired_model']}#{s.get('desired_model_gen', 0)}" if s.get("desired_model") else ""
            quota_bit = f" quota={s['quota_reason']}" if s.get("quota_reason") else ""
            doing_bit = f' doing="{s["doing"]}"' if s.get("doing") else ""
            lines.append(
                f"  [{s['project']}] {s['session_id']}{alias} "
                f"role={s['role']} mode={s['mode']} listen={s['listen_mode']} "
                f"status={s['status']}{model_bit}{desired_bit}{quota_bit} pid={s['pid']}{doing_bit}"
            )

    lines.append(f"\n## Active Leases ({len(status['leases'])})")
    if not status["leases"]:
        lines.append("  (none)")
    else:
        for l in status["leases"]:
            lines.append(
                f"  [{l['project']}] {l['id']} {l['kind']}:{l['pattern']} "
                f"holder={l['holder_session_id']} ttl={l['ttl_remaining']}s"
            )

    worktrees = status.get("worktrees") or []
    lines.append(f"\n## Active Worktrees ({len(worktrees)})")
    if not worktrees:
        lines.append("  (none)")
    else:
        for wt in worktrees:
            clean_str = "clean" if wt.get("clean") else "dirty"
            lines.append(
                f"  [{wt['project']}] {wt['name']} ({wt['mode']}) "
                f"owner={wt['owner_session_id']} {clean_str} path={wt['path']}"
            )

    lines.append(f"\n## Role Queues ({len(status['queues'])})")
    if not status["queues"]:
        lines.append("  (empty)")
    else:
        for q in status["queues"]:
            lines.append(f"  [{q['project']}] {q['to_target']} {q['state']}={q['cnt']}")

    lines.append(f"\n## Open Escalations ({len(status['escalations'])})")
    if not status["escalations"]:
        lines.append("  (none)")
    else:
        for e in status["escalations"]:
            lines.append(
                f"  [{e['project']}] {e['id']} ({e['kind']}/{e['state']}) "
                f"{e['from_session']} -> {e['resolved_to'] or e['to_target']}: {e['subject']}"
            )

    drift = status.get("skill_drift") or []
    blocked_senders = status.get("blocked_senders") or []
    daemon_info = status.get("daemon") or {}
    asof_now = int(status.get("timestamp") or 0)
    version_drift = bool(daemon_info.get("running") and daemon_info.get("version_drift"))
    worker_health = status.get("worker_health") or []
    if drift or blocked_senders or version_drift or worker_health or daemon_info.get("running"):
        lines.append("\n## Warnings")
        for path in drift:
            lines.append(f"  SKILL_DRIFT: {path} differs from runtime SKILL.md; run ./install.sh")
        for b in blocked_senders:
            lines.append(
                f"  BLOCKED_SENDER: {b['sender']} -> {b['target']} x{b['count']} in 5m [{b['project']}]"
            )
        lock = daemon_info.get("lock") or {}
        if daemon_info.get("running"):
            lines.append(
                f"  DAEMON: running pid={lock.get('pid')} version={lock.get('version')} "
                f"started_at={lock.get('started_at')}"
            )
        if version_drift:
            lines.append(
                "  DAEMON_VERSION_DRIFT: daemon runtime_hash differs from current "
                "src/agent_bus sources; restart with `agent-bus daemon start`"
            )
        for h in worker_health:
            if h.get("stalled_since") is not None:
                ago = asof_now - int(h["stalled_since"]) if asof_now else 0
                lines.append(
                    f"  WORKER_STALLED: {h['session_id']} stalled {ago}s [{h['project']}]"
                )
            if h.get("error_category") or int(h.get("error_count") or 0) > 0:
                lines.append(
                    f"  WORKER_LOG_ERROR: {h['session_id']} category={h.get('error_category')} "
                    f"errors={h.get('error_count')} retries={h.get('consecutive_retries')} [{h['project']}]"
                )

    return "\n".join(lines)


def watch_events(
    *,
    root: Path | None = None,
    project: str | None = None,
    poll_ms: int = 500,
    since_seq: int = 0,
    as_json: bool = False,
) -> None:
    """Stream audit_events live to stdout until Ctrl-C."""
    proj_filter = normalize_project(project) if project else None
    conn = open_db(root)
    last_seq = since_seq
    try:
        while True:
            sql = "SELECT * FROM audit_events WHERE seq > ?"
            params: list[Any] = [last_seq]
            if proj_filter:
                sql += " AND project = ?"
                params.append(proj_filter)
            sql += " ORDER BY seq ASC LIMIT 100"
            rows = conn.execute(sql, params).fetchall()
            for r in rows:
                last_seq = int(r["seq"])
                if as_json:
                    print(json.dumps(row_to_dict(r), separators=(",", ":")), flush=True)
                else:
                    print(
                        f"[{_fmt_ts(int(r['ts']))}] #{r['seq']} [{r['project']}] "
                        f"{r['event_type']}: {r['summary']}",
                        flush=True,
                    )
            time.sleep(max(0.05, poll_ms / 1000.0))
    except KeyboardInterrupt:
        return
    finally:
        conn.close()


def archive_bus(
    *,
    root: Path | None = None,
    dest_base: Path | None = None,
) -> Path:
    """Safely snapshot SQLite DB (online backup API) and audit JSONL to durable local archive."""
    stamp = datetime.now(tz=timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    out_dir = archive_dir(dest_base) / stamp
    out_dir.mkdir(mode=0o700, parents=True, exist_ok=True)

    src_conn = open_db(root)
    dst_db = out_dir / "bus.db"
    dst_conn = sqlite3.connect(str(dst_db))
    try:
        src_conn.backup(dst_conn)
        events_path = out_dir / "audit_events.jsonl"
        with events_path.open("w", encoding="utf-8") as fh:
            for r in src_conn.execute("SELECT * FROM audit_events ORDER BY seq ASC"):
                fh.write(json.dumps(row_to_dict(r), separators=(",", ":")) + "\n")
    finally:
        dst_conn.close()
        src_conn.close()
    return out_dir
