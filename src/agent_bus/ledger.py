"""Per-project Swarm Ledger: swarm runs, workstream slice lifecycle, and Verifier Gate."""

from __future__ import annotations

import json
import sqlite3
import time
from collections.abc import Iterable
from pathlib import Path
from typing import Any, Iterator

from . import ALLOWED_SWARM_TASK_STATES
from .context_packs import create_context_pack
from .db import gen_id, immediate_tx, record_audit, row_to_dict
from .identity import model_vendor, validate_alias
from .liveness import reap_stale
from .paths import detect_project, normalize_project
from .spool import append_spool, build_wake_record


def _resolve_session_ref(
    conn: sqlite3.Connection,
    project: str,
    ref: str | None,
) -> str | None:
    if ref is None:
        return None
    raw = ref.strip()
    if not raw:
        return None
    if raw.startswith("@"):
        alias = validate_alias(raw)
        if not alias:
            raise ValueError(f"Invalid alias reference: {ref!r}")
        row = conn.execute(
            "SELECT session_id FROM sessions WHERE project = ? AND alias = ? "
            "AND status != 'offline' ORDER BY last_seen DESC LIMIT 1",
            (project, alias),
        ).fetchone()
        if row is None:
            raise ValueError(f"Unknown session alias @{alias} in project {project!r}")
        return str(row["session_id"])
    return raw


def _is_human(session_id: str | None) -> bool:
    return bool(session_id) and str(session_id).startswith("human:")


def _session_vendor(conn: sqlite3.Connection, session_id: str) -> str | None:
    row = conn.execute("SELECT model FROM sessions WHERE session_id = ?", (session_id,)).fetchone()
    return model_vendor(row["model"]) if row else None


def _run_is_independent(conn: sqlite3.Connection, run_id: str) -> bool:
    row = conn.execute("SELECT independent_verify FROM swarm_runs WHERE id = ?", (run_id,)).fetchone()
    return bool(row and row["independent_verify"])


def _independent_of_vendor(conn: sqlite3.Connection, implementer_vendor: str | None, session_id: str) -> bool:
    reviewer_vendor = _session_vendor(conn, session_id)
    # implementer_vendor is a comma-joined vendor set (1 element for ordinary slices; many for wave reviews).
    return (
        bool(implementer_vendor)
        and reviewer_vendor is not None
        and reviewer_vendor not in implementer_vendor.split(",")
    )


def review_claimable(conn: sqlite3.Connection, msg_id: str, session_id: str) -> bool:
    """Shared claim rule: reviews on independent runs need a vendor-independent claimer."""
    row = conn.execute(
        "SELECT t.implementer_vendor FROM swarm_tasks t JOIN swarm_runs r ON r.id = t.run_id "
        "WHERE t.review_msg_id = ? AND r.independent_verify = 1 LIMIT 1",
        (msg_id,),
    ).fetchone()
    return row is None or _independent_of_vendor(conn, row["implementer_vendor"], session_id)


def is_review_message(conn: sqlite3.Connection, msg_id: str) -> bool:
    """True when the message is the open review of a slice on an independent-verify run."""
    return (
        conn.execute(
            "SELECT 1 FROM swarm_tasks t JOIN swarm_runs r ON r.id = t.run_id "
            "WHERE t.review_msg_id = ? AND r.independent_verify = 1 LIMIT 1",
            (msg_id,),
        ).fetchone()
        is not None
    )


def active_request_pack(conn: sqlite3.Connection, project: str) -> str | None:
    run = _get_active_run_row(conn, project)
    return str(run["request_pack_id"]) if run is not None and run["request_pack_id"] else None


def _require_queue_verifier(verifier: str | None) -> None:
    # Direct/@alias reviews are never claimed, so they could never be ruled on independently.
    if not verifier or not verifier.startswith("queue:"):
        raise ValueError(
            "--independent-verify requires a Role Queue verifier (--verifier queue:<harness|any>/<role>)"
        )


def _compute_rollup(tasks: list[dict[str, Any]]) -> dict[str, Any]:
    counts: dict[str, int] = {st: 0 for st in ALLOWED_SWARM_TASK_STATES}
    by_workstream: dict[str, dict[str, int]] = {}
    for t in tasks:
        st = str(t["state"])
        counts[st] = counts.get(st, 0) + 1
        ws = str(t.get("workstream") or "default")
        ws_map = by_workstream.setdefault(ws, {"total": 0, "done": 0, "blocked": 0, "in_review": 0})
        ws_map["total"] += 1
        if st == "done":
            ws_map["done"] += 1
        elif st in ("blocked", "failed"):
            ws_map["blocked"] += 1
        elif st == "in_review":
            ws_map["in_review"] += 1
    active_total = len(tasks) - counts.get("cancelled", 0)
    return {
        "total": len(tasks),
        "active_total": active_total,
        "done": counts.get("done", 0),
        "working": counts.get("working", 0),
        "pending": counts.get("pending", 0),
        "in_review": counts.get("in_review", 0),
        "waiting_on_peer": counts.get("waiting_on_peer", 0),
        "blocked": counts.get("blocked", 0),
        "failed": counts.get("failed", 0),
        "cancelled": counts.get("cancelled", 0),
        "by_workstream": by_workstream,
    }


def _get_active_run_row(conn: sqlite3.Connection, project: str) -> sqlite3.Row | None:
    return conn.execute(
        "SELECT * FROM swarm_runs WHERE project = ? AND status = 'active' LIMIT 1",
        (project,),
    ).fetchone()


def init_swarm(
    conn: sqlite3.Connection,
    *,
    project: str | None = None,
    title: str,
    goal: str = "",
    verifier_target: str | None = None,
    created_by: str,
    request_text: str | None = None,
    independent_verify: bool = False,
    now: int | None = None,
    root: Path | None = None,
) -> dict[str, Any]:
    proj = normalize_project(project) if project else detect_project()
    clean_title = title.strip()
    if not clean_title:
        raise ValueError("Swarm title cannot be empty")
    ts = int(time.time()) if now is None else now
    clean_verifier = verifier_target.strip() if verifier_target else None
    if independent_verify:
        _require_queue_verifier(clean_verifier)

    with immediate_tx(conn):
        existing = _get_active_run_row(conn, proj)
        if existing is not None:
            raise ValueError(
                f"Project {proj!r} already has active swarm run {existing['id']} ({existing['title']!r}). "
                "Close it first with `agent-bus swarm close`."
            )
        request_pack_id = None
        if request_text is not None:
            request_pack_id = create_context_pack(
                conn,
                creator_session=created_by,
                name="original-request",
                summary=request_text,
                project=proj,
                now=ts,
                root=root,
            )["id"]
        ldr = conn.execute(
            "SELECT epoch FROM project_leaders WHERE project = ?", (proj,)
        ).fetchone()
        leader_epoch = int(ldr["epoch"]) if ldr else None
        run_id = gen_id("swm")
        conn.execute(
            "INSERT INTO swarm_runs(id, project, title, goal, verifier_target, leader_epoch, "
            "request_pack_id, independent_verify, status, created_by, created_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)",
            (
                run_id,
                proj,
                clean_title,
                goal.strip(),
                clean_verifier,
                leader_epoch,
                request_pack_id,
                1 if independent_verify else 0,
                created_by,
                ts,
            ),
        )
        record_audit(
            conn,
            proj,
            "swarm.initialized",
            created_by,
            f"Swarm initialized: {clean_title}",
            {
                "run_id": run_id,
                "verifier_target": clean_verifier,
                "request_pack_id": request_pack_id,
                "independent_verify": bool(independent_verify),
            },
            ts,
        )
    return get_swarm_status(conn, project=proj) or {}


def update_swarm_title(
    conn: sqlite3.Connection,
    *,
    project: str | None = None,
    title: str | None = None,
    goal: str | None = None,
    verifier_target: str | None = None,
    actor_session: str,
    now: int | None = None,
) -> dict[str, Any]:
    proj = normalize_project(project) if project else detect_project()
    ts = int(time.time()) if now is None else now
    with immediate_tx(conn):
        run = _get_active_run_row(conn, proj)
        if run is None:
            raise ValueError(f"No active swarm run in project {proj!r}")
        if run["independent_verify"] and verifier_target is not None:
            _require_queue_verifier(verifier_target.strip())
        conn.execute(
            "UPDATE swarm_runs SET "
            "title = COALESCE(?, title), "
            "goal = COALESCE(?, goal), "
            "verifier_target = COALESCE(?, verifier_target) "
            "WHERE id = ?",
            (
                title.strip() if title else None,
                goal.strip() if goal is not None else None,
                verifier_target.strip() if verifier_target is not None else None,
                run["id"],
            ),
        )
        record_audit(
            conn,
            proj,
            "swarm.updated",
            actor_session,
            f"Swarm updated in {proj}",
            {"run_id": run["id"]},
            ts,
        )
    return get_swarm_status(conn, project=proj) or {}


def close_swarm(
    conn: sqlite3.Connection,
    *,
    project: str | None = None,
    actor_session: str,
    now: int | None = None,
) -> dict[str, Any]:
    proj = normalize_project(project) if project else detect_project()
    ts = int(time.time()) if now is None else now
    with immediate_tx(conn):
        run = _get_active_run_row(conn, proj)
        if run is None:
            raise ValueError(f"No active swarm run in project {proj!r}")
        conn.execute(
            "UPDATE swarm_runs SET status = 'closed', closed_at = ? WHERE id = ?",
            (ts, run["id"]),
        )
        record_audit(
            conn,
            proj,
            "swarm.closed",
            actor_session,
            f"Swarm closed: {run['title']}",
            {"run_id": run["id"]},
            ts,
        )
        closed = row_to_dict(
            conn.execute("SELECT * FROM swarm_runs WHERE id = ?", (run["id"],)).fetchone()
        )
    return closed or {}


def _parse_depends_on(raw: Any) -> list[str]:
    if raw is None:
        return []
    try:
        parsed = json.loads(raw)
    except (TypeError, json.JSONDecodeError) as exc:
        raise ValueError(f"malformed depends_on_json: {raw!r}") from exc
    if not isinstance(parsed, list) or not all(isinstance(item, str) for item in parsed):
        raise ValueError(f"malformed depends_on_json (expected a JSON array of strings): {raw!r}")
    return list(parsed)


def _surface_depends_on(task: dict[str, Any]) -> dict[str, Any]:
    try:
        task["depends_on"] = _parse_depends_on(task.get("depends_on_json"))
    except ValueError:
        task["depends_on"] = []
        task["depends_on_error"] = str(task.get("id"))
    return task


def _assert_no_dep_cycle(graph: dict[str, list[str]], seeds: Iterable[str]) -> None:
    color: dict[str, int] = {}  # absent/0=white, 1=gray (on stack), 2=black (finished)
    for seed in seeds:
        if color.get(seed, 0) != 0:
            continue
        color[seed] = 1
        stack: list[tuple[str, Iterator[str]]] = [(seed, iter(graph.get(seed, [])))]
        while stack:
            node, edges = stack[-1]
            descended = False
            for nxt in edges:
                state = color.get(nxt, 0)
                if state == 1:
                    raise ValueError(f"Swarm task dependency cycle detected at task {nxt}")
                if state == 0:
                    color[nxt] = 1
                    stack.append((nxt, iter(graph.get(nxt, []))))
                    descended = True
                    break
            if not descended:
                color[node] = 2
                stack.pop()


def get_swarm_status(
    conn: sqlite3.Connection,
    *,
    project: str | None = None,
) -> dict[str, Any] | None:
    proj = normalize_project(project) if project else detect_project()
    run = _get_active_run_row(conn, proj)
    if run is None:
        return None
    rows = conn.execute(
        "SELECT * FROM swarm_tasks WHERE run_id = ? ORDER BY created_at ASC",
        (run["id"],),
    ).fetchall()
    tasks = [_surface_depends_on(row_to_dict(r) or {}) for r in rows]
    run_dict = row_to_dict(run) or {}
    run_dict["summary"] = _compute_rollup(tasks)
    run_dict["tasks"] = tasks
    return run_dict


def add_task(
    conn: sqlite3.Connection,
    *,
    project: str | None = None,
    title: str,
    workstream: str = "default",
    owner_ref: str | None = None,
    verifier_target: str | None = None,
    linked_message_id: str | None = None,
    worktree_name: str | None = None,
    context_pack_id: str | None = None,
    artifact_path: str | None = None,
    depends_on: Iterable[str] | None = None,
    actor_session: str | None = None,
    now: int | None = None,
) -> dict[str, Any]:
    proj = normalize_project(project) if project else detect_project()
    clean_title = title.strip()
    if not clean_title:
        raise ValueError("Task title cannot be empty")
    ts = int(time.time()) if now is None else now

    with immediate_tx(conn):
        run = _get_active_run_row(conn, proj)
        if run is None:
            raise ValueError(
                f"No active swarm run in project {proj!r}. Run `agent-bus swarm init` first."
            )
        task_id = gen_id("tsk")
        deps: list[str] = []
        for dep in depends_on or []:
            clean_dep = dep.strip() if isinstance(dep, str) else str(dep).strip()
            if clean_dep and clean_dep not in deps:
                deps.append(clean_dep)
        if task_id in deps:
            raise ValueError(f"Swarm task cannot depend on itself: {task_id}")
        for dep in deps:
            dep_row = conn.execute(
                "SELECT run_id FROM swarm_tasks WHERE id = ?", (dep,)
            ).fetchone()
            if dep_row is None or str(dep_row["run_id"]) != str(run["id"]):
                raise ValueError(f"Unknown dependency {dep!r} in active swarm run {run['id']}")
        if deps:
            graph: dict[str, list[str]] = {}
            for grow in conn.execute(
                "SELECT id, depends_on_json FROM swarm_tasks WHERE run_id = ?", (run["id"],)
            ).fetchall():
                try:
                    graph[str(grow["id"])] = _parse_depends_on(grow["depends_on_json"])
                except ValueError as exc:
                    raise ValueError(
                        f"Malformed depends_on_json on swarm task {grow['id']}: {exc}"
                    ) from exc
            graph[task_id] = deps
            _assert_no_dep_cycle(graph, deps)
        owner = _resolve_session_ref(conn, proj, owner_ref)
        eff_verifier = (
            verifier_target.strip()
            if verifier_target
            else (str(run["verifier_target"]) if run["verifier_target"] else None)
        )
        conn.execute(
            "INSERT INTO swarm_tasks(id, run_id, project, workstream, title, state, "
            "owner_session_id, verifier_target, linked_message_id, worktree_name, "
            "context_pack_id, artifact_path, depends_on_json, created_at, updated_at) "
            "VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                task_id,
                run["id"],
                proj,
                workstream.strip() or "default",
                clean_title,
                owner,
                eff_verifier,
                linked_message_id,
                worktree_name,
                context_pack_id,
                artifact_path,
                json.dumps(deps, separators=(",", ":")),
                ts,
                ts,
            ),
        )
        record_audit(
            conn,
            proj,
            "swarm.task_added",
            actor_session,
            f"Swarm task added: {clean_title}",
            {"task_id": task_id, "workstream": workstream, "depends_on": deps},
            ts,
        )
        row = conn.execute("SELECT * FROM swarm_tasks WHERE id = ?", (task_id,)).fetchone()
        return _surface_depends_on(row_to_dict(row) or {})


def update_task(
    conn: sqlite3.Connection,
    *,
    task_id: str,
    state: str | None = None,
    owner_ref: str | None = None,
    waited_on_ref: str | None = None,
    workstream: str | None = None,
    artifact_path: str | None = None,
    notes: str | None = None,
    actor_session: str | None = None,
    now: int | None = None,
) -> dict[str, Any]:
    if state is not None and state not in ALLOWED_SWARM_TASK_STATES:
        raise ValueError(
            f"Invalid swarm task state {state!r}. Allowed: {', '.join(ALLOWED_SWARM_TASK_STATES)}"
        )
    ts = int(time.time()) if now is None else now
    with immediate_tx(conn):
        row = conn.execute(
            "SELECT * FROM swarm_tasks WHERE id = ?", (task_id.strip(),)
        ).fetchone()
        if row is None:
            raise ValueError(f"Swarm task not found: {task_id}")
        skips_review = state == "done" or (
            row["state"] == "in_review" and (state is not None or owner_ref is not None)
        )
        if skips_review and not _is_human(actor_session) and _run_is_independent(conn, str(row["run_id"])):
            raise ValueError(
                f"REVIEW_REQUIRED: slice {row['id']} is on an independent-verify run; "
                "only `agent-bus tasks verify` by an independent reviewer (or a human) may complete it"
            )
        proj = str(row["project"])
        owner = _resolve_session_ref(conn, proj, owner_ref) if owner_ref is not None else None
        waited = (
            _resolve_session_ref(conn, proj, waited_on_ref)
            if waited_on_ref is not None
            else None
        )
        clear_waited = state is not None and state != "waiting_on_peer" and waited_on_ref is None
        conn.execute(
            "UPDATE swarm_tasks SET "
            "state = COALESCE(?, state), "
            "owner_session_id = COALESCE(?, owner_session_id), "
            "waited_on_session_id = CASE WHEN ? THEN NULL ELSE COALESCE(?, waited_on_session_id) END, "
            "workstream = COALESCE(?, workstream), "
            "artifact_path = COALESCE(?, artifact_path), "
            "notes = COALESCE(?, notes), "
            "updated_at = ? WHERE id = ?",
            (
                state,
                owner,
                1 if clear_waited else 0,
                waited,
                workstream.strip() if workstream else None,
                artifact_path,
                notes,
                ts,
                row["id"],
            ),
        )
        updated = conn.execute(
            "SELECT * FROM swarm_tasks WHERE id = ?", (row["id"],)
        ).fetchone()
        return row_to_dict(updated) or {}


def verify_task(
    conn: sqlite3.Connection,
    *,
    task_id: str,
    approve: bool,
    reason: str | None = None,
    actor_session: str,
    now: int | None = None,
    root: Path | None = None,
) -> dict[str, Any]:
    ts = int(time.time()) if now is None else now
    with immediate_tx(conn):
        row = conn.execute(
            "SELECT * FROM swarm_tasks WHERE id = ?", (task_id.strip(),)
        ).fetchone()
        if row is None:
            raise ValueError(f"Swarm task not found: {task_id}")
        if row["state"] != "in_review":
            raise ValueError(
                f"Swarm task {task_id} is in state {row['state']!r}; expected 'in_review'"
            )
        proj = str(row["project"])
        review_id = row["review_msg_id"]
        if not _is_human(actor_session) and _run_is_independent(conn, str(row["run_id"])):
            rev = (
                conn.execute("SELECT state, claimed_by FROM messages WHERE id = ?", (review_id,)).fetchone()
                if review_id
                else None
            )
            # 'acked' too: the reviewer may have acked/replied to its claimed review before ruling.
            if rev is None or rev["state"] not in ("claimed", "acked") or rev["claimed_by"] != actor_session:
                raise ValueError(
                    f"NOT_REVIEW_CLAIMER: {actor_session} does not hold the review claim for {row['id']}; "
                    "claim the review task first"
                )
            if not _independent_of_vendor(conn, row["implementer_vendor"], actor_session):
                raise ValueError(
                    f"NOT_INDEPENDENT: {actor_session} shares a model vendor with implementer "
                    f"{row['owner_session_id']} (or a model is unknown)"
                )
        new_state = "done" if approve else "working"
        conn.execute(
            "UPDATE swarm_tasks SET state = ?, notes = COALESCE(?, notes), review_msg_id = NULL, "
            "updated_at = ? WHERE id = ?",
            (new_state, reason, ts, row["id"]),
        )
        if review_id:
            # Ack so liveness reaping cannot requeue a review that has already been ruled on.
            conn.execute(
                "UPDATE messages SET state = 'acked', acked_at = ? "
                "WHERE id = ? AND state IN ('queued','claimed','delivered')",
                (ts, review_id),
            )
        notified_owner: str | None = None
        if not approve and row["owner_session_id"]:
            owner_sid = str(row["owner_session_id"])
            mid = gen_id("msg")
            tid = gen_id("thr")
            subj = f"Rework requested for {row['title']}"[:160]
            body = (
                f"Verifier {actor_session} returned slice {row['id']} to working.\n"
                f"REASON: {reason or 'See verifier feedback.'}"
            )[:4096]
            conn.execute(
                "INSERT INTO messages(id, thread_id, reply_to, project, kind, priority, visibility, "
                "from_session, to_target, resolved_to, subject, body, body_bytes, artifacts_json, "
                "state, created_at, evidence_class) VALUES (?, ?, ?, ?, 'task.assign', 'urgent', 'direct', ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)",
                (
                    mid,
                    tid,
                    row["linked_message_id"],
                    proj,
                    actor_session,
                    owner_sid,
                    owner_sid,
                    subj,
                    body,
                    len(body.encode("utf-8")),
                    json.dumps([row["artifact_path"]] if row["artifact_path"] else []),
                    ts,
                    "attested",
                ),
            )
            mrow = row_to_dict(conn.execute("SELECT * FROM messages WHERE id = ?", (mid,)).fetchone())
            if mrow:
                append_spool(owner_sid, build_wake_record(mrow, "direct"), root, conn=conn)
                notified_owner = owner_sid

        record_audit(
            conn,
            proj,
            "swarm.task_verified",
            actor_session,
            f"Swarm task {row['id']} {'approved -> done' if approve else 'requeued -> working'}",
            {"task_id": row["id"], "approve": approve, "reason": reason},
            ts,
        )
        updated = row_to_dict(
            conn.execute("SELECT * FROM swarm_tasks WHERE id = ?", (row["id"],)).fetchone()
        ) or {}
        if notified_owner:
            updated["notified_owner"] = notified_owner
        return updated


def list_tasks(
    conn: sqlite3.Connection,
    *,
    project: str | None = None,
    state: str | None = None,
    workstream: str | None = None,
) -> list[dict[str, Any]]:
    proj = normalize_project(project) if project else detect_project()
    run = _get_active_run_row(conn, proj)
    if run is None:
        return []
    sql = "SELECT * FROM swarm_tasks WHERE run_id = ?"
    params: list[Any] = [run["id"]]
    if state:
        sql += " AND state = ?"
        params.append(state)
    if workstream:
        sql += " AND workstream = ?"
        params.append(workstream)
    sql += " ORDER BY created_at ASC"
    return [_surface_depends_on(row_to_dict(r) or {}) for r in conn.execute(sql, params).fetchall()]


def sync_tasks_on_fanout(
    conn: sqlite3.Connection,
    *,
    project: str,
    subject: str,
    slices: list[dict[str, Any]],
    verifier_target: str | None,
    context_pack_id: str | None,
    ts: int,
) -> list[str]:
    """Register swarm_tasks inside an open Fanout transaction if an active run exists."""
    run = _get_active_run_row(conn, project)
    if run is None:
        return []
    eff_verifier = verifier_target or (str(run["verifier_target"]) if run["verifier_target"] else None)
    created: list[str] = []
    for sl in slices:
        task_id = gen_id("tsk")
        target = str(sl.get("slice_target") or f"slice-{sl.get('slice_index', 1)}")
        conn.execute(
            "INSERT INTO swarm_tasks(id, run_id, project, workstream, title, state, "
            "owner_session_id, verifier_target, linked_message_id, context_pack_id, created_at, updated_at) "
            "VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)",
            (
                task_id,
                run["id"],
                project,
                target,
                f"{subject}: {target}",
                sl.get("resolved_to"),
                eff_verifier,
                sl["id"],
                context_pack_id,
                ts,
                ts,
            ),
        )
        created.append(task_id)
    return created


def sync_task_on_claim(
    conn: sqlite3.Connection,
    *,
    message_id: str,
    claimer_session: str,
    worktree_name: str | None,
    context_pack_id: str | None,
    ts: int,
) -> None:
    conn.execute(
        "UPDATE swarm_tasks SET state = 'working', owner_session_id = ?, "
        "worktree_name = COALESCE(?, worktree_name), "
        "context_pack_id = COALESCE(?, context_pack_id), "
        "updated_at = ? "
        "WHERE linked_message_id = ? AND state IN ('pending','waiting_on_peer','blocked')",
        (claimer_session, worktree_name, context_pack_id, ts, message_id),
    )


def _enqueue_review_message(
    conn: sqlite3.Connection,
    *,
    msg_id: str,
    thread_id: str,
    reply_to: str | None,
    project: str,
    sender: str,
    verifier: str,
    context_pack_id: str | None,
    subject: str,
    body: str,
    artifacts: list[str],
    ts: int,
    root: Path | None,
) -> None:
    """Insert a review task.assign to the verifier (alias/direct/queue) and wake it."""
    resolved: str | None = None
    if verifier.startswith("@"):
        alias = validate_alias(verifier)
        v_sess = conn.execute(
            "SELECT session_id FROM sessions WHERE project = ? AND alias = ? "
            "AND status != 'offline' ORDER BY last_seen DESC LIMIT 1",
            (project, alias),
        ).fetchone()
        if v_sess:
            resolved = str(v_sess["session_id"])
    elif ":" in verifier and not verifier.startswith("queue:"):
        resolved = verifier
    conn.execute(
        "INSERT INTO messages(id, thread_id, reply_to, project, kind, priority, visibility, "
        "from_session, to_target, resolved_to, context_pack_id, subject, body, body_bytes, "
        "artifacts_json, state, created_at, evidence_class) "
        "VALUES (?, ?, ?, ?, 'task.assign', 'normal', 'direct', ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)",
        (
            msg_id,
            thread_id,
            reply_to,
            project,
            sender,
            verifier,
            resolved,
            context_pack_id,
            subject,
            body,
            len(body.encode("utf-8")),
            json.dumps(artifacts),
            ts,
            "attested",
        ),
    )
    v_msg = row_to_dict(conn.execute("SELECT * FROM messages WHERE id = ?", (msg_id,)).fetchone())
    if not v_msg:
        return
    if resolved:
        append_spool(resolved, build_wake_record(v_msg, "direct"), root, conn=conn)
    elif verifier.startswith("queue:"):
        from .spool import emit_spool_notifications

        _, qrest = verifier.split(":", 1)
        qh, qr = qrest.split("/", 1)
        emit_spool_notifications(
            conn, v_msg, "queue", {"harness": qh, "role": qr, "canonical": verifier}, root
        )


def sync_task_on_reply(
    conn: sqlite3.Connection,
    *,
    parent_msg: dict[str, Any],
    kind: str,
    responder: str,
    body: str,
    artifacts: list[str],
    ts: int,
    root: Path | None = None,
) -> dict[str, Any] | None:
    row = conn.execute(
        "SELECT * FROM swarm_tasks WHERE linked_message_id = ? LIMIT 1",
        (parent_msg["id"],),
    ).fetchone()
    if row is not None and (
        row["state"] not in ("pending", "working", "blocked", "waiting_on_peer")
        or (row["owner_session_id"] and row["owner_session_id"] != responder)
    ):
        return None  # only the slice's owner may submit while it is open; never hijack review/done
    if row is None and parent_msg.get("reply_to"):
        # Owner answering the Verifier's rework message (reply_to = slice's linked message).
        row = conn.execute(
            "SELECT * FROM swarm_tasks WHERE linked_message_id = ? AND state = 'working' "
            "AND owner_session_id = ? ORDER BY created_at DESC LIMIT 1",
            (parent_msg["reply_to"], responder),
        ).fetchone()
    if row is None:
        return None
    art_path = artifacts[0] if artifacts else row["artifact_path"]
    if kind == "blocker":
        conn.execute(
            "UPDATE swarm_tasks SET state = 'blocked', artifact_path = ?, updated_at = ? WHERE id = ?",
            (art_path, ts, row["id"]),
        )
        return None
    if kind != "task.result":
        return None

    run = conn.execute(
        "SELECT independent_verify, request_pack_id, verifier_target FROM swarm_runs WHERE id = ?",
        (row["run_id"],),
    ).fetchone()
    independent = bool(run and run["independent_verify"])
    verifier = (row["verifier_target"] or parent_msg.get("verifier_target") or "").strip()
    if independent and not verifier:
        verifier = str(run["verifier_target"] or "").strip()
    if independent and not verifier.startswith("queue:"):
        conn.execute(
            "UPDATE swarm_tasks SET state = 'blocked', owner_session_id = ?, artifact_path = ?, "
            "notes = ?, updated_at = ? WHERE id = ?",
            (responder, art_path, "INDEPENDENT_VERIFY: no Role Queue verifier; fix --verifier", ts, row["id"]),
        )
        return {"task_id": row["id"], "state": "blocked"}
    if verifier:
        v_mid = gen_id("msg")
        conn.execute(
            "UPDATE swarm_tasks SET state = 'in_review', owner_session_id = ?, artifact_path = ?, "
            "review_msg_id = ?, implementer_vendor = ?, updated_at = ? WHERE id = ?",
            (responder, art_path, v_mid, _session_vendor(conn, responder), ts, row["id"]),
        )
        review_pack = row["context_pack_id"]
        if independent and review_pack:
            creator = conn.execute(
                "SELECT creator_session FROM context_packs WHERE id = ?", (review_pack,)
            ).fetchone()
            if creator and creator["creator_session"] == responder:
                review_pack = None  # fresh-context rule: reviewer never sees the implementer's own pack
        # Enqueue verification task to verifier_target inside the same transaction.
        v_body_lines = [
            f"SWARM_TASK_ID: {row['id']}",
            f"OWNER: {responder}",
        ]
        if row["worktree_name"]:
            v_body_lines.append(f"WORKTREE: {row['worktree_name']}")
        if run and run["request_pack_id"]:
            v_body_lines.append(f"REQUEST_PACK: {run['request_pack_id']}")
        if review_pack:
            v_body_lines.append(f"CONTEXT_PACK: {review_pack}")
        v_body_lines.append(f"{'CLAIM' if independent else 'SUMMARY'}: {body[:1000]}")
        _enqueue_review_message(
            conn,
            msg_id=v_mid,
            thread_id=str(parent_msg["thread_id"]),
            reply_to=parent_msg["id"],
            project=row["project"],
            sender=responder,
            verifier=str(verifier).strip(),
            context_pack_id=review_pack,
            subject=f"Verify {row['id']}: {row['title']}"[:160],
            body="\n".join(v_body_lines)[:4096],
            artifacts=[art_path] if art_path else [],
            ts=ts,
            root=root,
        )
        return {"task_id": row["id"], "state": "in_review", "review_msg_id": v_mid}

    conn.execute(
        "UPDATE swarm_tasks SET state = 'done', owner_session_id = ?, "
        "artifact_path = ?, updated_at = ? WHERE id = ?",
        (responder, art_path, ts, row["id"]),
    )
    return {"task_id": row["id"], "state": "done"}


def sync_tasks_on_cancel(
    conn: sqlite3.Connection,
    *,
    message_ids: list[str],
    ts: int,
) -> None:
    if not message_ids:
        return
    qm = ",".join("?" for _ in message_ids)
    conn.execute(
        f"UPDATE swarm_tasks SET state = 'cancelled', updated_at = ? "
        f"WHERE linked_message_id IN ({qm}) AND state NOT IN ('done','cancelled')",
        [ts, *message_ids],
    )


def plan_wave_review(
    conn: sqlite3.Connection,
    *,
    wave: dict[str, Any],
    verifier: str | None,
    independent: bool,
) -> tuple[str, str | None]:
    """Validate a wave review request; return (verifier, comma-joined implementer vendor set)."""
    wave_id = str(wave["id"])
    if conn.execute(
        "SELECT 1 FROM swarm_tasks WHERE wave_id = ? AND worktree_name IS NULL AND state = 'in_review'",
        (wave_id,),
    ).fetchone():
        raise ValueError(f"REVIEW_PENDING: wave {wave_id} already has a review in progress")
    run = conn.execute("SELECT verifier_target FROM swarm_runs WHERE id = ?", (wave["run_id"],)).fetchone()
    eff_verifier = (verifier or (run["verifier_target"] if run else None) or "").strip()
    if not eff_verifier:
        raise ValueError("--review requires --verifier (or a swarm run verifier)")
    if independent:
        _require_queue_verifier(eff_verifier)
    vendors: set[str] = set()
    for sl in conn.execute(
        "SELECT owner_session_id, implementer_vendor FROM swarm_tasks "
        "WHERE wave_id = ? AND worktree_name IS NOT NULL AND state = 'done'",
        (wave_id,),
    ).fetchall():
        vendor = sl["implementer_vendor"] or (
            _session_vendor(conn, sl["owner_session_id"]) if sl["owner_session_id"] else None
        )
        if vendor:
            vendors.update(vendor.split(","))
        elif independent:
            raise ValueError(
                f"UNKNOWN_IMPLEMENTER_VENDOR: slice owner {sl['owner_session_id']} has no known model vendor"
            )
    return eff_verifier, ",".join(sorted(vendors)) or None


def create_wave_review_task(
    conn: sqlite3.Connection,
    *,
    wave: dict[str, Any],
    master: str,
    verifier: str,
    vendors: str | None,
    independent: bool,
    ts: int,
    root: Path | None = None,
) -> dict[str, Any]:
    """Create the master-owned review task of a wave (inside the caller's transaction)."""
    wave_id = str(wave["id"])
    if independent:
        conn.execute("UPDATE swarm_runs SET independent_verify = 1 WHERE id = ?", (wave["run_id"],))
    # A rejected earlier review (back in 'working') is superseded by this one.
    conn.execute(
        "UPDATE swarm_tasks SET state = 'cancelled', updated_at = ? "
        "WHERE wave_id = ? AND worktree_name IS NULL AND state = 'working'",
        (ts, wave_id),
    )
    task_id, msg_id = gen_id("tsk"), gen_id("msg")
    title = f"Review wave {wave_id} ({wave['integration_branch']})"[:160]
    body = (
        f"SWARM_TASK_ID: {task_id}\nWAVE: {wave_id}\nBRANCH: {wave['integration_branch']}\n"
        f"BASE: {wave['base_ref']}\nOWNER: {master}"
    )
    conn.execute(
        "INSERT INTO swarm_tasks(id, run_id, project, workstream, title, state, owner_session_id, "
        "verifier_target, review_msg_id, implementer_vendor, wave_id, created_at, updated_at) "
        "VALUES (?, ?, ?, 'review', ?, 'in_review', ?, ?, ?, ?, ?, ?, ?)",
        (task_id, wave["run_id"], wave["project"], title, master, verifier, msg_id, vendors, wave_id, ts, ts),
    )
    _enqueue_review_message(
        conn,
        msg_id=msg_id,
        thread_id=gen_id("thr"),
        reply_to=None,
        project=str(wave["project"]),
        sender=master,
        verifier=verifier,
        context_pack_id=None,
        subject=f"Verify {task_id}: {title}"[:160],
        body=body,
        artifacts=[],
        ts=ts,
        root=root,
    )
    return {"task_id": task_id, "review_msg_id": msg_id, "implementer_vendor": vendors}


def usage_summary(
    conn: sqlite3.Connection,
    *,
    session_id: str | None = None,
    parent_session_id: str | None = None,
    project: str | None = None,
) -> dict[str, Any]:
    """Roll up usage_events; dual metrics per finding #08.

    events = input+cache_read+cache_write+output (quota/latency proxy);
    fresh_output = input+output (billable proxy). unknown_spawns lists child
    sessions with a parent set but no usage row, so unlogged != zero.
    """
    where: list[str] = []
    params: list[Any] = []
    eff_project = normalize_project(project) if project else None
    if eff_project:
        where.append("project = ?")
        params.append(eff_project)
    if session_id:
        where.append("session_id = ?")
        params.append(str(session_id))
    if parent_session_id:
        where.append("parent_session_id = ?")
        params.append(str(parent_session_id))
    clause = f" WHERE {' AND '.join(where)}" if where else ""
    row = conn.execute(
        "SELECT COUNT(*) AS reports, "
        "COALESCE(SUM(input),0) AS input, COALESCE(SUM(output),0) AS output, "
        "COALESCE(SUM(cache_read),0) AS cache_read, COALESCE(SUM(cache_write),0) AS cache_write, "
        "COALESCE(SUM(cost_usd),0.0) AS cost_usd, COALESCE(SUM(turns),0) AS turns "
        f"FROM usage_events{clause}",
        params,
    ).fetchone()
    totals = row_to_dict(row) or {}
    inp = int(totals.get("input") or 0)
    outp = int(totals.get("output") or 0)
    cr = int(totals.get("cache_read") or 0)
    cw = int(totals.get("cache_write") or 0)

    u_where: list[str] = ["s.parent_session_id IS NOT NULL",
                         "NOT EXISTS (SELECT 1 FROM usage_events u WHERE u.session_id = s.session_id)"]
    u_params: list[Any] = []
    if eff_project:
        u_where.append("s.project = ?")
        u_params.append(eff_project)
    if session_id:
        u_where.append("s.session_id = ?")
        u_params.append(str(session_id))
    if parent_session_id:
        u_where.append("s.parent_session_id = ?")
        u_params.append(str(parent_session_id))
    unknown = [
        {
            "session_id": str(r["session_id"]),
            "parent_session_id": str(r["parent_session_id"]),
            "project": str(r["project"]),
        }
        for r in conn.execute(
            "SELECT s.session_id, s.parent_session_id, s.project FROM sessions s "
            f"WHERE {' AND '.join(u_where)} ORDER BY s.registered_at, s.session_id",
            u_params,
        ).fetchall()
    ]
    return {
        "project": eff_project,
        "session_id": str(session_id) if session_id else None,
        "parent_session_id": str(parent_session_id) if parent_session_id else None,
        "reports": int(totals.get("reports") or 0),
        "input": inp,
        "output": outp,
        "cache_read": cr,
        "cache_write": cw,
        "events": inp + cr + cw + outp,
        "fresh_output": inp + outp,
        "cost_usd": float(totals.get("cost_usd") or 0.0),
        "turns": int(totals.get("turns") or 0),
        "unknown_spawns": unknown,
    }
