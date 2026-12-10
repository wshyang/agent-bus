"""Optional sidecar daemon: single-instance lock, sweep loop, daemon_requests drain.

No network, no socket: coordination is the daemon.lock file (flock) under
bus_root() plus the daemon_requests table in bus.db. Serverless CLI operation
is unchanged when the daemon is off; the daemon only adds housekeeping.
"""

from __future__ import annotations

import fcntl
import hashlib
import json
import os
import sqlite3
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

from . import __version__
from .db import gen_id, immediate_tx, open_db, record_audit, row_to_dict
from .firewall import FirewallError
from .health import (
    DAEMON_ACTOR,
    DEFAULT_TRANSCRIPT_IDLE_TTL,
    DEFAULT_WORKTREE_IDLE_TTL,
    probe_worker_health,
)
from .housekeeping import HousekeepingError, advance_pending_kills as _advance_kills
from .housekeeping import prune_targets_request, prune_worktree as _prune_worktree
from .housekeeping import start_reap_peer as _start_reap_peer
from .identity import pid_start_time
from .liveness import is_pid_alive, reap_stale
from .paths import bus_root, daemon_lock_path, ensure_root
from .tombstone import SessionStores, tombstone_dead_sessions
from .trust import _require_human_only

DAEMON_REQUEST_PRUNE_AFTER = 604800  # 7 days
_DEFAULT_SWEEP_INTERVAL = 15
_LOCK_FD: Any = None


def runtime_hash(src_dir: Path | None = None) -> str:
    """SHA-256 over sorted (relpath, bytes) of src/agent_bus/*.py + bin/agent-bus."""
    root = Path(__file__).resolve().parents[2]
    src = src_dir or root / "src" / "agent_bus"
    h = hashlib.sha256()
    targets: list[Path] = sorted(src.glob("*.py")) if src.is_dir() else []
    bin_path = root / "bin" / "agent-bus"
    if bin_path.is_file():
        targets.append(bin_path)
    for p in targets:
        try:
            rel = str(p.relative_to(root))
        except ValueError:
            rel = p.name
        h.update(rel.encode())
        h.update(b"\0")
        h.update(p.read_bytes())
        h.update(b"\0")
    return h.hexdigest()


def _lock_payload(flags: dict[str, Any]) -> dict[str, Any]:
    return {
        "pid": os.getpid(),
        "pid_start": pid_start_time(os.getpid()) or "unknown",
        "version": __version__,
        "runtime_hash": runtime_hash(),
        "started_at": int(time.time()),
        "flags": flags,
    }


def read_lock_info(root: Path | None = None) -> dict[str, Any] | None:
    try:
        path = daemon_lock_path(root)
        if not path.exists():
            return None
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except (OSError, ValueError):
        return None


def daemon_status(root: Path | None = None) -> dict[str, Any]:
    """Read lockfile + pid liveness (no daemon RPC needed)."""
    info = read_lock_info(root)
    if info is None:
        return {"running": False, "reason": "no_lockfile"}
    try:
        alive = is_pid_alive(int(info.get("pid") or 0), str(info.get("pid_start") or "unknown"))
    except (TypeError, ValueError):
        alive = False
    out: dict[str, Any] = {"running": alive, "lock": info}
    if alive:
        out["version_drift"] = str(info.get("runtime_hash") or "") != runtime_hash()
    else:
        out["reason"] = "stale_lock"
    return out


def acquire_lock(root: Path | None = None, flags: dict[str, Any] | None = None) -> bool:
    """Non-blocking exclusive flock; True iff this process now holds it."""
    global _LOCK_FD
    ensure_root(root)
    path = daemon_lock_path(root)
    fd = open(path, "a+")
    try:
        fcntl.flock(fd.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        fd.close()
        return False
    _LOCK_FD = fd
    payload = _lock_payload(flags or {})
    path.write_text(json.dumps(payload, separators=(",", ":"), sort_keys=True), encoding="utf-8")
    return True


def release_lock(root: Path | None = None) -> None:
    global _LOCK_FD
    if _LOCK_FD is not None:
        try:
            fcntl.flock(_LOCK_FD.fileno(), fcntl.LOCK_UN)
            _LOCK_FD.close()
        except OSError:
            pass
        _LOCK_FD = None
    try:
        daemon_lock_path(root).unlink(missing_ok=True)
    except OSError:
        pass


def _bin_agent_bus() -> Path:
    return Path(__file__).resolve().parents[2] / "bin" / "agent-bus"


def start_daemon(
    *,
    actor_session: str,
    foreground: bool = False,
    sweep_interval: int = _DEFAULT_SWEEP_INTERVAL,
    worktree_idle_ttl: int = DEFAULT_WORKTREE_IDLE_TTL,
    transcript_idle_ttl: int = DEFAULT_TRANSCRIPT_IDLE_TTL,
    probe_logs: bool = True,
    allow_leader_reap: bool = False,
    allow_leader_cleanup: bool = False,
    reap_grace_seconds: int = 10,
    stale_target_hours: int = 24,
    now: int | None = None,
    root: Path | None = None,
) -> dict[str, Any]:
    """Human-only start. Background mode self-invokes `agent-bus daemon start --foreground`."""
    _require_human_only(actor_session)
    ts = int(time.time()) if now is None else now
    if not foreground:
        st = daemon_status(root)
        if st.get("running"):
            return {"started": False, "already_running": True, "status": st["lock"]}
        argv = [
            sys.executable,
            str(_bin_agent_bus()),
            "daemon",
            "start",
            "--foreground",
            "--sweep-interval",
            str(int(sweep_interval)),
            "--worktree-idle-ttl",
            str(int(worktree_idle_ttl)),
            "--transcript-idle-ttl",
            str(int(transcript_idle_ttl)),
        ]
        if not probe_logs:
            argv.append("--no-probe-logs")
        if allow_leader_reap:
            argv.append("--allow-leader-reap")
        if allow_leader_cleanup:
            argv.append("--allow-leader-cleanup")
        argv += ["--reap-grace-seconds", str(int(reap_grace_seconds)), "--stale-target-hours", str(int(stale_target_hours))]
        env = dict(os.environ)
        if root is not None:
            env["AGENT_BUS_DIR"] = str(root)
        proc = subprocess.Popen(
            argv,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            stdin=subprocess.DEVNULL,
            start_new_session=True,
            env=env,
        )
        # Poll briefly for the child lockfile (single-instance is the source of truth).
        deadline = time.time() + 3.0
        while time.time() < deadline:
            st = daemon_status(root)
            if st.get("running"):
                return {"started": True, "background": True, "pid": (st.get("lock") or {}).get("pid")}
            if proc.poll() is not None:
                return {"started": False, "background": True, "exit_code": proc.returncode}
            time.sleep(0.05)
        return {"started": False, "background": True, "pid": proc.pid, "reason": "lock_timeout"}

    flags = {
        "sweep_interval": int(sweep_interval),
        "worktree_idle_ttl": int(worktree_idle_ttl),
        "transcript_idle_ttl": int(transcript_idle_ttl),
        "probe_logs": bool(probe_logs),
        "allow_leader_reap": bool(allow_leader_reap),
        "allow_leader_cleanup": bool(allow_leader_cleanup),
        "reap_grace_seconds": int(reap_grace_seconds),
        "stale_target_hours": int(stale_target_hours),
    }
    if not acquire_lock(root, flags):
        st = daemon_status(root)
        return {"started": False, "already_running": True, "status": st.get("lock")}
    try:
        run_sweep_loop(
            sweep_interval=int(sweep_interval),
            worktree_idle_ttl=int(worktree_idle_ttl),
            transcript_idle_ttl=int(transcript_idle_ttl),
            probe_logs=bool(probe_logs),
            allow_leader_reap=bool(allow_leader_reap),
            allow_leader_cleanup=bool(allow_leader_cleanup),
            reap_grace_seconds=int(reap_grace_seconds),
            stale_target_hours=int(stale_target_hours),
            root=root,
        )
    finally:
        release_lock(root)
    return {"started": True, "foreground": True, "stopped_at": ts}


def stop_daemon(*, actor_session: str, root: Path | None = None) -> dict[str, Any]:
    """Human-only stop: SIGTERM the pid recorded in the lockfile (pid+start verified)."""
    import signal

    _require_human_only(actor_session)
    info = read_lock_info(root)
    if info is None:
        return {"stopped": False, "reason": "no_lockfile"}
    pid = int(info.get("pid") or 0)
    if not is_pid_alive(pid, str(info.get("pid_start") or "unknown")):
        try:
            daemon_lock_path(root).unlink(missing_ok=True)
        except OSError:
            pass
        return {"stopped": False, "reason": "stale_lock", "pid": pid}
    os.kill(pid, signal.SIGTERM)
    deadline = time.time() + 3.0
    while time.time() < deadline and is_pid_alive(pid, str(info.get("pid_start") or "unknown")):
        time.sleep(0.05)
    return {"stopped": True, "pid": pid}


def launchd_plist(root: Path | None = None) -> str:
    """Stdout-only macOS launchd plist; never embeds --allow-leader-* style flags."""
    bus = bus_root(root)
    return (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" '
        '"http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n'
        '<plist version="1.0">\n<dict>\n'
        "  <key>Label</key><string>com.agent-bus.daemon</string>\n"
        "  <key>ProgramArguments</key>\n  <array>\n"
        f"    <string>{sys.executable}</string>\n"
        f"    <string>{_bin_agent_bus()}</string>\n"
        "    <string>daemon</string>\n"
        "    <string>start</string>\n"
        "    <string>--foreground</string>\n"
        "  </array>\n"
        "  <key>EnvironmentVariables</key><dict>\n"
        f"    <key>AGENT_BUS_DIR</key><string>{bus}</string>\n"
        "  </dict>\n"
        "  <key>RunAtLoad</key><true/>\n"
        "  <key>KeepAlive</key><true/>\n"
        "</dict>\n</plist>\n"
    )


def enqueue_request(
    conn: sqlite3.Connection,
    *,
    project: str,
    requester_session: str,
    action: str,
    payload: dict[str, Any] | None = None,
    leader_epoch: int | None = None,
    now: int | None = None,
    root: Path | None = None,
) -> dict[str, Any]:
    from .paths import normalize_project

    ts = int(time.time()) if now is None else now
    rid = gen_id("dreq")
    with immediate_tx(conn):
        conn.execute(
            "INSERT INTO daemon_requests(id, project, requester_session, leader_epoch, action, "
            "payload_json, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'queued', ?)",
            (
                rid,
                normalize_project(project),
                requester_session,
                leader_epoch,
                action,
                json.dumps(payload or {}, separators=(",", ":"), sort_keys=True),
                ts,
            ),
        )
        record_audit(
            conn, normalize_project(project), "daemon.request_queued", requester_session,
            f"daemon request {rid} action={action} queued",
            {"request_id": rid, "action": action}, ts,
        )
    return {"request_id": rid, "status": "queued"}


def _claim_next(conn: sqlite3.Connection, ts: int) -> dict[str, Any] | None:
    row = conn.execute(
        "SELECT * FROM daemon_requests WHERE status = 'queued' ORDER BY created_at, id LIMIT 1"
    ).fetchone()
    if row is None:
        return None
    cur = conn.execute(
        "UPDATE daemon_requests SET status = 'running' WHERE id = ? AND status = 'queued'",
        (row["id"],),
    )
    if cur.rowcount != 1:
        return None
    claimed = conn.execute(
        "SELECT * FROM daemon_requests WHERE id = ?", (row["id"],)
    ).fetchone()
    return row_to_dict(claimed)


def _finish_request(
    conn: sqlite3.Connection,
    *,
    request_id: str,
    status: str,
    result: dict[str, Any] | None = None,
    error_code: str | None = None,
    error_message: str | None = None,
    ts: int,
) -> None:
    conn.execute(
        "UPDATE daemon_requests SET status = ?, result_json = ?, error_code = ?, "
        "error_message = ?, completed_at = ? WHERE id = ?",
        (
            status,
            json.dumps(result, separators=(",", ":"), sort_keys=True) if result is not None else None,
            error_code,
            error_message,
            ts,
            request_id,
        ),
    )


def _notify_requester(
    conn: sqlite3.Connection,
    *,
    req: dict[str, Any],
    status: str,
    result: dict[str, Any] | None,
    ts: int,
    root: Path | None,
) -> None:
    from .messaging import send_message

    body = (
        f"daemon request {req['id']} action={req['action']} -> {status} "
        f"result={json.dumps(result or {}, separators=(',', ':'), sort_keys=True)[:512]}"
    )
    with immediate_tx(conn):
        send_message(
            conn,
            from_session=DAEMON_ACTOR,
            to_target=str(req["requester_session"]),
            kind="notice",
            priority="normal",
            subject=f"daemon request {req['id']}: {status}"[:160],
            body=body[:4096],
            project=str(req["project"]),
            caller_verified=None,
            allow_offline=True,
            now=ts,
            root=root,
        )


def _req_with_payload(req: dict[str, Any]) -> dict[str, Any]:
    try:
        payload = json.loads(str(req.get("payload_json") or "{}"))
    except ValueError:
        payload = {}
    return {**req, "payload": payload if isinstance(payload, dict) else {}}


def _finish_and_notify(
    conn: sqlite3.Connection,
    *,
    req: dict[str, Any],
    status: str,
    result: dict[str, Any],
    error_code: str | None,
    error_message: str | None,
    ts: int,
    root: Path | None,
) -> None:
    with immediate_tx(conn):
        _finish_request(
            conn, request_id=str(req["id"]), status=status, result=result,
            error_code=error_code, error_message=error_message, ts=ts,
        )
        record_audit(
            conn, str(req["project"]), "daemon.request_finished", DAEMON_ACTOR,
            f"daemon request {req['id']} action={req['action']} -> {status}",
            {"request_id": req["id"], "status": status}, ts,
        )
    try:
        _notify_requester(conn, req=req, status=status, result=result, ts=ts, root=root)
    except Exception:
        pass


def advance_pending_kills(
    conn: sqlite3.Connection,
    pending_kills: list[dict[str, Any]],
    *,
    now: int | None = None,
    root: Path | None = None,
    **seams: Any,
) -> list[dict[str, Any]]:
    """Due SIGKILL decisions; each outcome finishes + notifies its reap_peer request."""
    ts = int(time.time()) if now is None else now
    outcomes = _advance_kills(conn, pending_kills, now=ts, **seams)
    for out in outcomes:
        _finish_and_notify(
            conn, req=out["req"], status=str(out["status"]), result=out["result"],
            error_code=out.get("error_code"), error_message=out.get("error_message"), ts=ts, root=root,
        )
    return outcomes


def drain_requests(
    conn: sqlite3.Connection,
    *,
    now: int | None = None,
    root: Path | None = None,
    sweep_fn=None,
    allow_leader_reap: bool = False,
    allow_leader_cleanup: bool = False,
    reap_grace_seconds: int = 10,
    stale_target_hours: int = 24,
    pending_kills: list[dict[str, Any]] | None = None,
    signal_fn=None,
    pid_start_fn=None,
    comm_fn=None,
    rmtree_fn=None,
) -> dict[str, Any]:
    """Atomically claim queued daemon_requests and execute them (sweep + housekeeping)."""
    ts = int(time.time()) if now is None else now
    seams = {k: v for k, v in (("signal_fn", signal_fn), ("pid_start_fn", pid_start_fn), ("comm_fn", comm_fn)) if v is not None}
    handled = 0
    while True:
        with immediate_tx(conn):
            req = _claim_next(conn, ts)
        if req is None:
            break
        handled += 1
        result: dict[str, Any] = {}
        status = "done"
        error_code: str | None = None
        error_message: str | None = None
        pending = False
        try:
            action = str(req["action"])
            full_req = _req_with_payload(req)
            if action == "sweep":
                result = sweep_once(conn, now=ts, root=root) if sweep_fn is None else sweep_fn(conn, ts, root)
            elif action == "reap_peer":
                result = _start_reap_peer(
                    conn, full_req, pending_kills=pending_kills if pending_kills is not None else [],
                    policy_ok=allow_leader_reap, grace_seconds=int(reap_grace_seconds), now=ts, **seams,
                )
                pending = bool(result.get("pending_kill"))
            elif action == "prune_worktree":
                result = _prune_worktree(conn, full_req, policy_ok=allow_leader_cleanup, now=ts)
            elif action == "prune_targets":
                kw = {"rmtree_fn": rmtree_fn} if rmtree_fn is not None else {}
                result = prune_targets_request(
                    conn, full_req, policy_ok=allow_leader_cleanup,
                    stale_hours=int(stale_target_hours), now=ts, **kw,
                )
            else:
                status = "rejected"
                error_code = "UNSUPPORTED_ACTION"
                error_message = f"action {action!r} is not supported by daemon"
        except HousekeepingError as exc:
            status, error_code, error_message, result = "rejected", exc.code, str(exc)[:512], {}
        except Exception as exc:  # keep the loop alive; failure is recorded, not raised
            status = "failed"
            error_code = type(exc).__name__
            error_message = str(exc)[:512]
            result = {}
        if pending:
            # SIGTERM sent; request stays 'running' until advance_pending_kills decides SIGKILL.
            continue
        _finish_and_notify(
            conn, req=req, status=status, result=result,
            error_code=error_code, error_message=error_message, ts=ts, root=root,
        )
    return {"handled": handled}


def prune_completed_requests(conn: sqlite3.Connection, *, now: int | None = None) -> int:
    ts = int(time.time()) if now is None else now
    cutoff = ts - DAEMON_REQUEST_PRUNE_AFTER
    with immediate_tx(conn):
        cur = conn.execute(
            "DELETE FROM daemon_requests WHERE status IN ('done','rejected','failed') "
            "AND completed_at IS NOT NULL AND completed_at < ?",
            (cutoff,),
        )
        return int(cur.rowcount or 0)


def sweep_once(
    conn: sqlite3.Connection,
    *,
    worktree_idle_ttl: int = DEFAULT_WORKTREE_IDLE_TTL,
    transcript_idle_ttl: int = DEFAULT_TRANSCRIPT_IDLE_TTL,
    probe_logs: bool = True,
    now: int | None = None,
    root: Path | None = None,
) -> dict[str, Any]:
    from .monitor import emit_stall_nudges

    ts = int(time.time()) if now is None else now
    with immediate_tx(conn):
        reap_counts = reap_stale(conn, ts)
    tombstoned = tombstone_dead_sessions(
        conn, stores=SessionStores.from_env(), now=ts
    )
    nudges: dict[str, Any] = {}
    try:
        projects = [
            str(r["project"])
            for r in conn.execute(
                "SELECT DISTINCT project FROM sessions WHERE status NOT IN ('offline','stopped')"
            ).fetchall()
        ]
    except Exception:
        projects = []
    for proj in projects:
        try:
            nudges[proj] = emit_stall_nudges(
                conn, actor_session=DAEMON_ACTOR, project=proj, now=ts, root=root
            )
        except Exception as exc:
            nudges[proj] = {"error": f"{type(exc).__name__}: {exc}"[:256]}
    health = probe_worker_health(
        conn,
        worktree_idle_ttl=worktree_idle_ttl,
        transcript_idle_ttl=transcript_idle_ttl,
        probe_logs=probe_logs,
        now=ts,
        root=root,
    )
    return {
        "reaped": reap_counts,
        "tombstoned": tombstoned,
        "nudges": {p: ("error" if "error" in v else "ok") for p, v in nudges.items()},
        "health": health,
    }


def run_sweep_loop(
    *,
    sweep_interval: int = _DEFAULT_SWEEP_INTERVAL,
    worktree_idle_ttl: int = DEFAULT_WORKTREE_IDLE_TTL,
    transcript_idle_ttl: int = DEFAULT_TRANSCRIPT_IDLE_TTL,
    probe_logs: bool = True,
    allow_leader_reap: bool = False,
    allow_leader_cleanup: bool = False,
    reap_grace_seconds: int = 10,
    stale_target_hours: int = 24,
    now: int | None = None,
    root: Path | None = None,
) -> None:
    conn = open_db(root)
    pending_kills: list[dict[str, Any]] = []
    try:
        while True:
            ts = int(time.time())
            advance_pending_kills(conn, pending_kills, now=ts, root=root)
            sweep_once(
                conn,
                worktree_idle_ttl=worktree_idle_ttl,
                transcript_idle_ttl=transcript_idle_ttl,
                probe_logs=probe_logs,
                now=ts,
                root=root,
            )
            drain_requests(
                conn, now=ts, root=root,
                allow_leader_reap=allow_leader_reap,
                allow_leader_cleanup=allow_leader_cleanup,
                reap_grace_seconds=reap_grace_seconds,
                stale_target_hours=stale_target_hours,
                pending_kills=pending_kills,
            )
            prune_completed_requests(conn, now=ts)
            time.sleep(max(1, int(sweep_interval)))
    except KeyboardInterrupt:
        return
    finally:
        conn.close()
