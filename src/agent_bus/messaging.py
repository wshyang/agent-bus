"""Session registry, durable messaging, board posts, fanout, quota handoff, and zero-token wait."""

from __future__ import annotations

import functools
import json
import os
import sqlite3
import sys
import time
from pathlib import Path
from typing import Any

from . import (
    ALLOWED_LISTEN_MODES,
    ALLOWED_MODES,
    ALLOWED_SESSION_STATUSES,
    DEFAULT_CLAIM_TTL,
    DEFAULT_COALESCE_MS,
    DEFAULT_HEARTBEAT_INTERVAL,
    DEFAULT_LEADER_TTL,
    DEFAULT_RESUME_TTL,
)
from .context_packs import get_context_pack, resolve_fork_pack
from .db import gen_id, immediate_tx, open_db, record_audit, row_to_dict
from .filters import REPEAT_THRESHOLD, audit_blocked_send, evaluate_sender_filter
from .firewall import (
    COMPACT_HARNESSES,
    FirewallError,
    check_artifacts_readable,
    check_compact_target,
    check_model_switch_target,
    compact_claimable,
    compute_idempotency_hash,
    extract_mentions,
    format_coalesced_digest,
    parse_target,
    read_outside_cwd_of,
    stage_artifact,
    split_model_thinking,
    validate_envelope,
    validate_model_switch_ref,
)
from .identity import (
    model_matches,
    parse_session_id,
    pid_parent,
    resolve_owner_pid,
    session_snapshot,
    validate_alias,
    validate_model,
    validate_role,
)
from .leader import StaleEpochError, get_leader_status, renew_leader_if_held, verify_leader_epoch
from .liveness import is_pid_alive, reap_stale
from .paths import _git_stdout, detect_project, detect_repo_root, normalize_project, spool_path
from .spool import (
    SpoolWatcher,
    acquire_waiter_lock,
    append_spool,
    build_wake_record,
    emit_spool_notifications,
    release_waiter_lock,
    touch_spool,
)
from .tombstone import SessionStores, tombstone_dead_sessions
from .trust import attest_consume_tx, attest_op_digest_send, _require_caller, _require_human_only, annotate_trust, owns_caller
from .worktrees import remove_worktree_tx


def _snapshot_values(conn: sqlite3.Connection, session_id: str):
    snap = session_snapshot(conn, session_id)
    if snap is None:
        return (None, None, None, None)
    return (snap["pid"], snap["pid_start"], snap["role"], snap["project"])


def _evidence_class(token_ok: int) -> str:
    # shortcut: passcode evidence retired (schema v12); structured tokens only.
    if token_ok:
        return "structured"
    return "attested"


def _is_owner_tree_caller(owner_pid: int) -> bool:
    me = os.getpid()
    if me == owner_pid:
        return True
    parent = pid_parent(me)
    if parent == owner_pid:
        return True
    return parent is not None and pid_parent(parent) == owner_pid


class _BlockedSend(FirewallError):
    """Carries a sender-filter rejection out of the rolled-back send tx for audit."""

    def __init__(
        self, code: str, message: str, *, project: str, sender: str, recipient: str,
        mode: str, reason: str | None, pattern: str | None, attempt: int, ts: int,
    ) -> None:
        super().__init__(code, message)
        self.project = project
        self.sender = sender
        self.recipient = recipient
        self.mode = mode
        self.reason = reason
        self.pattern = pattern
        self.attempt = attempt
        self.ts = ts


def _audit_blocked_send(fn):
    """Record `message.blocked` in its own tx after the send tx rolled back (cf. trust.audit_mismatch)."""

    @functools.wraps(fn)
    def wrapper(conn, *args, **kwargs):
        try:
            return fn(conn, *args, **kwargs)
        except _BlockedSend as exc:
            if not conn.in_transaction:
                audit_blocked_send(
                    conn, project=exc.project, sender_session=exc.sender,
                    recipient_session=exc.recipient, mode=exc.mode, reason=exc.reason,
                    pattern=exc.pattern, attempt=exc.attempt, now=exc.ts,
                )
            raise FirewallError(exc.code, str(exc)) from exc

    return wrapper


def _reject_unavailable_recipient(
    conn: sqlite3.Connection, session_id: str, *, allow_offline: bool = False
) -> None:
    """Fail closed on tombstoned, then offline/stopped, then dead-PID direct recipients."""

    row = conn.execute(
        "SELECT status, pid, pid_start, tombstoned_at FROM sessions WHERE session_id = ?",
        (session_id,),
    ).fetchone()
    if row is None:
        return
    if row["tombstoned_at"] is not None:
        raise FirewallError(
            "SESSION_TOMBSTONED",
            f"Session {session_id} is tombstoned (its harness session no longer exists); pick another target",
        )
    if allow_offline:
        return
    status = str(row["status"])
    if status in ("offline", "stopped"):
        raise FirewallError(
            "RECIPIENT_OFFLINE",
            f"Recipient {session_id} is {status}; pass --allow-offline to queue anyway or target an online peer.",
        )
    pid = row["pid"]
    if pid and not is_pid_alive(int(pid), str(row["pid_start"])):
        raise FirewallError(
            "RECIPIENT_OFFLINE",
            f"Recipient {session_id} is stopped (dead pid {pid}); pass --allow-offline to queue anyway or target an online peer.",
        )


def _reject_tombstoned(conn: sqlite3.Connection, session_id: str) -> None:
    row = conn.execute("SELECT tombstoned_at FROM sessions WHERE session_id = ?", (session_id,)).fetchone()
    if row is not None and row["tombstoned_at"] is not None:
        raise FirewallError(
            "SESSION_TOMBSTONED",
            f"Session {session_id} is tombstoned (its harness session no longer exists); pick another target",
        )


def _decode_msg_json(msg: dict[str, Any]) -> dict[str, Any]:
    try:
        msg["artifacts"] = json.loads(msg.get("artifacts_json") or "[]")
    except ValueError:
        msg["artifacts"] = []
    try:
        msg["mentions"] = json.loads(msg.get("mentions_json") or "[]")
    except ValueError:
        msg["mentions"] = []
    return msg


def _load_senders_map(
    conn: sqlite3.Connection,
    session_ids: set[str],
) -> dict[str, dict[str, Any]]:
    if not session_ids:
        return {}
    qmarks = ",".join("?" for _ in session_ids)
    rows = conn.execute(
        f"SELECT session_id, harness, alias, role, mode, model, project FROM sessions "
        f"WHERE session_id IN ({qmarks})",
        list(session_ids),
    ).fetchall()
    return {r["session_id"]: (row_to_dict(r) or {}) for r in rows}


def _check_idempotency_tx(
    conn: sqlite3.Connection,
    project: str,
    idempotency_key: str | None,
    request_hash: str,
) -> dict[str, Any] | None:
    if not idempotency_key:
        return None
    row = conn.execute(
        "SELECT request_hash, response_json FROM idempotency_keys WHERE project = ? AND idem_key = ?",
        (project, idempotency_key),
    ).fetchone()
    if row is None:
        return None
    if str(row["request_hash"]) != request_hash:
        raise FirewallError(
            "IDEMPOTENCY_KEY_REUSED",
            f"Idempotency key {idempotency_key!r} already used in project {project!r} with a different payload.",
        )
    try:
        parsed = json.loads(str(row["response_json"]))
        if isinstance(parsed, dict):
            parsed["idempotent_replay"] = True
            return parsed
    except ValueError:
        pass
    return None


def _save_idempotency_tx(
    conn: sqlite3.Connection,
    project: str,
    idempotency_key: str | None,
    request_hash: str,
    response: dict[str, Any],
    ts: int,
) -> None:
    if not idempotency_key:
        return
    conn.execute(
        "INSERT INTO idempotency_keys(project, idem_key, request_hash, response_json, created_at) "
        "VALUES (?, ?, ?, ?, ?)",
        (
            project,
            idempotency_key,
            request_hash,
            json.dumps(response, separators=(",", ":"), sort_keys=True),
            ts,
        ),
    )


RECENT_DUPLICATE_WINDOW_SECONDS = 60

_UNKNOWN_MENTION_HINT = (
    "mentions are strict: pass --allow-unregistered-mentions to skip unknown mentions, "
    "or wrap prose like `@pytest.fixture` in backticks so it is not treated as a mention"
)


def _find_recent_duplicate_tx(
    conn: sqlite3.Connection,
    *,
    from_session: str,
    project: str,
    kind: str,
    visibility: str,
    to_target: str,
    subject: str,
    body: str,
    reply_to: str | None,
    mentions: list[str],
    artifacts: list[str],
    ts: int,
    sender_verified: int | None = None,
    passcode_pin_exists: bool = False,
) -> sqlite3.Row | None:
    """Keyless identical-retry lookup inside the caller's BEGIN IMMEDIATE tx.

    Candidates are narrowed in SQL on (project, visibility, sender, kind,
    canonical to_target, subject, recency, not cancelled); body/reply_to/
    parsed mentions/artifacts equality is verified in Python.
    """
    # Passcode-bound pairs are excluded: the secret is not stored, so a changed
    # pin cannot be proven identical. Passcodes are retired in schema v12, so
    # callers pass False; the guard stays test-pinned for a future re-enable.
    if passcode_pin_exists:
        return None
    rows = conn.execute(
        "SELECT * FROM messages WHERE project = ? AND visibility = ? AND from_session = ? "
        "AND kind = ? AND to_target = ? AND subject = ? AND created_at >= ? "
        "AND state != 'cancelled' ORDER BY created_at DESC, id DESC LIMIT 20",
        (project, visibility, from_session, kind, to_target, subject, ts - RECENT_DUPLICATE_WINDOW_SECONDS),
    ).fetchall()
    for row in rows:
        if str(row["body"]) != body:
            continue
        if (row["reply_to"] or None) != (reply_to or None):
            continue
        if json.loads(str(row["mentions_json"] or "[]")) != list(mentions):
            continue
        if json.loads(str(row["artifacts_json"] or "[]")) != list(artifacts):
            continue
        # Attestation context must match exactly (None = unattested).
        stored_verified = row["sender_verified"]
        if (None if stored_verified is None else int(stored_verified)) != sender_verified:
            continue
        return row
    return None


def _resolve_unique_prefix(conn: sqlite3.Connection, *, project: str, token: str) -> str | None:
    """Resolve a truncated session id by unique native-id prefix (project-scoped)."""
    try:
        harness, native_prefix = parse_session_id(token)
    except ValueError:
        return None
    if len(native_prefix) < 8:
        return None
    rows = conn.execute(
        "SELECT session_id FROM sessions WHERE project = ? AND status != 'offline' "
        "AND session_id LIKE ?",
        (project, f"{harness}:%"),
    ).fetchall()
    matches = [
        str(r["session_id"]) for r in rows
        if str(r["session_id"]).split(":", 1)[-1].startswith(native_prefix)
    ]
    if len(matches) == 1:
        return matches[0]
    if len(matches) > 1:
        listed = ", ".join(sorted(matches)[:5])
        raise FirewallError(
            "AMBIGUOUS_MENTION",
            f"Mention {token!r} matches {len(matches)} sessions in project {project!r}: {listed}; "
            "use the full session id.",
        )
    return None


def _linked_worktree_path(cwd: str) -> str | None:
    """Return cwd when it is inside a linked Git worktree (once-only check at register)."""
    # Fast path: no .git marker at or above cwd means not a (linked) worktree;
    # avoids two git subprocess spawns for the common non-repo register case.
    probe = Path(cwd)
    has_marker = any((parent / ".git").exists() for parent in (probe, *probe.parents))
    if not has_marker:
        return None
    git_dir = _git_stdout(cwd, "rev-parse", "--git-dir")
    if not git_dir:
        return None
    common = _git_stdout(cwd, "rev-parse", "--git-common-dir")
    if not common:
        return None
    gd = Path(git_dir)
    if not gd.is_absolute():
        gd = Path(cwd) / gd
    cd = Path(common)
    if not cd.is_absolute():
        cd = Path(cwd) / cd
    return cwd if gd.resolve() != cd.resolve() else None


def _resolve_worktree_binding(explicit: str | None, cwd: str) -> str | None:
    if explicit is not None:
        p = Path(explicit).expanduser()
        if p.exists():
            return str(p.resolve())
        print(f"agent-bus: --worktree {explicit!r} does not exist; storing as given", file=sys.stderr)
        return explicit
    return _linked_worktree_path(cwd)


CWD_PROBE_BUDGET_SECONDS = 1.0


def _cwd_warnings(
    conn: sqlite3.Connection,
    *,
    session_id: str,
    eff_cwd: str,
    eff_project: str,
    project_explicit: bool,
) -> list[str]:
    """Non-blocking launch-shape warnings computed at register time (never persisted).

    Git probes share one wall-clock budget so a hung `git` can never blow a
    hook timeout; expiry fail-opens by skipping the remaining checks.
    """
    path = Path(eff_cwd)
    if not path.is_dir() or not os.access(path, os.R_OK | os.X_OK):
        return [f"cwd_unreadable:{eff_cwd}"]

    deadline = time.monotonic() + CWD_PROBE_BUDGET_SECONDS

    def probe(cwd: str) -> tuple[bool, Path | None]:
        if time.monotonic() >= deadline:
            return (False, None)
        return (True, detect_repo_root(cwd))

    warnings: list[str] = []
    probed, eff_root = probe(eff_cwd)
    if not probed:
        return warnings
    if eff_root is None and (project_explicit or eff_project != "_global"):
        warnings.append(f"cwd_no_git_root:{eff_cwd}")

    peers = conn.execute(
        "SELECT session_id, cwd FROM sessions WHERE project = ? AND session_id != ? "
        "AND status NOT IN ('offline','stopped') AND cwd IS NOT NULL "
        "ORDER BY last_seen DESC LIMIT 20",
        (eff_project, session_id),
    ).fetchall()
    if not peers or str(peers[0]["cwd"]) == eff_cwd:
        return warnings

    seen: dict[str, str] = {}
    for row in peers:
        seen.setdefault(str(row["cwd"]), str(row["session_id"]))
    probes = 0
    for peer_cwd, peer_sid in seen.items():
        if peer_cwd == eff_cwd or probes >= 5:
            continue
        ok, peer_root = probe(peer_cwd)
        if not ok:
            break
        probes += 1
        if not (eff_root is not None and eff_root == peer_root):
            warnings.append(f"cwd_differs_from_peers:{peer_sid}@{peer_root or peer_cwd}")
            break
    return warnings


def register_session(
    conn: sqlite3.Connection,
    *,
    session_id: str,
    project: str | None = None,
    cwd: str | None = None,
    worktree_path: str | None = None,
    alias: str | None = None,
    role: str = "peer",
    mode: str = "peer",
    listen_mode: str = "normal",
    model: str | None = None,
    resume_ttl: int = DEFAULT_RESUME_TTL,
    auto_compact: bool | None = None,
    read_outside_cwd: bool | None = None,
    pid: int | None = None,
    meta: dict[str, Any] | None = None,
    parent_session_id: str | None = None,
    now: int | None = None,
    root: Path | None = None,
) -> dict[str, Any]:
    harness, native_id = parse_session_id(session_id)
    clean_parent: str | None = None
    if parent_session_id and str(parent_session_id).strip():
        ph, pn = parse_session_id(str(parent_session_id).strip())
        clean_parent = f"{ph}:{pn}"
    clean_role = validate_role(role)
    clean_alias = validate_alias(alias)
    clean_model = validate_model(model, allow_wildcard=False)
    if mode not in ALLOWED_MODES:
        raise ValueError(f"Invalid mode {mode!r}. Allowed: {', '.join(ALLOWED_MODES)}")
    if listen_mode not in ALLOWED_LISTEN_MODES:
        raise ValueError(
            f"Invalid listen_mode {listen_mode!r}. Allowed: {', '.join(ALLOWED_LISTEN_MODES)}"
        )
    if resume_ttl <= 0:
        raise ValueError("resume_ttl must be > 0")
    if auto_compact and harness not in COMPACT_HARNESSES:
        raise FirewallError(
            "COMPACT_UNSUPPORTED",
            f"Harness {harness!r} cannot auto-compact; supported: {', '.join(sorted(COMPACT_HARNESSES))}.",
        )

    eff_cwd = str(Path(cwd).expanduser().resolve()) if cwd else str(Path.cwd().resolve())
    eff_worktree_path = _resolve_worktree_binding(worktree_path, eff_cwd)
    eff_project = normalize_project(project) if project else detect_project(eff_cwd)
    owner_pid, owner_start = resolve_owner_pid(pid, harness=harness)
    ts = int(time.time()) if now is None else now
    meta_json = json.dumps(meta or {}, separators=(",", ":"), sort_keys=True)

    resume_brief: dict[str, Any] | None = None

    with immediate_tx(conn):
        reap_stale(conn, ts)

        reclaimed_from: str | None = None
        inherited_pack_id: str | None = None
        inherited_desired: tuple[str | None, int, int] | None = None
        if clean_alias:
            conflict = conn.execute(
                "SELECT session_id, status, last_context_pack_id, desired_model, desired_model_gen, "
                "desired_model_failed_gen FROM sessions "
                "WHERE project = ? AND alias = ? AND status != 'offline' AND session_id != ?",
                (eff_project, clean_alias, session_id),
            ).fetchone()
            if conflict is not None:
                if conflict["status"] != "stopped":
                    raise ValueError(
                        f"Alias @{clean_alias} is already held by live session "
                        f"{conflict['session_id']} in project {eff_project!r}"
                    )
                reclaimed_from = str(conflict["session_id"])
                inherited_pack_id = conflict["last_context_pack_id"]
                if "desired_model" in conflict.keys():
                    inherited_desired = (
                        conflict["desired_model"],
                        int(conflict["desired_model_gen"] or 0),
                        int(conflict["desired_model_failed_gen"] or 0),
                    )

        existing = conn.execute(
            "SELECT registered_at, last_context_pack_id, pid, pid_start, auto_compact, meta_json, desired_model, "
            "desired_model_gen, desired_model_failed_gen FROM sessions WHERE session_id = ?",
            (session_id,),
        ).fetchone()
        if (
            existing is not None
            and is_pid_alive(int(existing["pid"]), str(existing["pid_start"]))
            and not _is_owner_tree_caller(int(existing["pid"]))
        ):
            # Re-registering would repoint PID attestation at the caller; only the live owner
            # process itself or its direct adapter-spawned CLI may refresh a live slot.
            # Descendant shells/subagents deeper in the tree are refused.
            raise FirewallError(
                "SESSION_IN_USE",
                f"Session {session_id} is owned by live pid {existing['pid']}, which is not this "
                "process or its direct adapter child; restart the harness adapter instead",
            )
        reg_at = int(existing["registered_at"]) if existing else ts
        if not inherited_pack_id and existing is not None:
            inherited_pack_id = existing["last_context_pack_id"]

        if inherited_desired is not None:
            eff_desired_model, eff_desired_gen, eff_desired_failed_gen = inherited_desired
        elif existing is not None and "desired_model" in existing.keys():
            eff_desired_model = existing["desired_model"]
            eff_desired_gen = int(existing["desired_model_gen"] or 0)
            eff_desired_failed_gen = int(existing["desired_model_failed_gen"] or 0)
        else:
            eff_desired_model, eff_desired_gen, eff_desired_failed_gen = None, 0, 0
        eff_auto_compact = (
            (1 if auto_compact else 0) if auto_compact is not None
            else (int(existing["auto_compact"]) if existing is not None and "auto_compact" in existing.keys() else 0)
        )
        # read_outside_cwd: explicit arg > caller meta key > preserved existing
        # meta key > harness default. Stored back into meta_json (no schema bump).
        existing_meta: dict[str, Any] = {}
        if existing is not None and "meta_json" in existing.keys():
            try:
                parsed_existing_meta = json.loads(str(existing["meta_json"] or "{}"))
                if isinstance(parsed_existing_meta, dict):
                    existing_meta = parsed_existing_meta
            except (TypeError, ValueError):
                existing_meta = {}
        meta_in = meta or {}
        if read_outside_cwd is not None:
            eff_read_outside_cwd = bool(read_outside_cwd)
        elif isinstance(meta_in.get("read_outside_cwd"), bool):
            eff_read_outside_cwd = bool(meta_in["read_outside_cwd"])
        else:
            eff_read_outside_cwd = read_outside_cwd_of(existing_meta, harness)
        meta_json = json.dumps(
            {**meta_in, "read_outside_cwd": eff_read_outside_cwd},
            separators=(",", ":"), sort_keys=True,
        )
        conn.execute(
            "INSERT INTO sessions(session_id, harness, native_session_id, alias, role, mode, "
            "project, cwd, worktree_path, parent_session_id, pid, pid_start, listen_mode, status, model, stopped_at, resume_ttl, "
            "last_context_pack_id, auto_compact, desired_model, desired_model_gen, desired_model_failed_gen, "
            "last_seen, registered_at, meta_json) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'online', ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?) "
            "ON CONFLICT(session_id) DO UPDATE SET "
            "alias = COALESCE(excluded.alias, sessions.alias), "
            "role = excluded.role, mode = excluded.mode, project = excluded.project, "
            "cwd = excluded.cwd, worktree_path = COALESCE(excluded.worktree_path, sessions.worktree_path), "
            "parent_session_id = COALESCE(excluded.parent_session_id, sessions.parent_session_id), "
            "pid = excluded.pid, pid_start = excluded.pid_start, "
            "listen_mode = excluded.listen_mode, status = 'online', auto_compact = excluded.auto_compact, "
            "desired_model = excluded.desired_model, desired_model_gen = excluded.desired_model_gen, "
            "desired_model_failed_gen = excluded.desired_model_failed_gen, "
            "model = COALESCE(excluded.model, sessions.model), "
            "quota_reason = NULL, paused_at = NULL, resume_after = NULL, "
            "stopped_at = NULL, resume_ttl = excluded.resume_ttl, "
            "last_context_pack_id = COALESCE(excluded.last_context_pack_id, sessions.last_context_pack_id), "
            "last_seen = excluded.last_seen, meta_json = excluded.meta_json, tombstoned_at = NULL",
            (
                session_id,
                harness,
                native_id,
                clean_alias,
                clean_role,
                mode,
                eff_project,
                eff_cwd,
                eff_worktree_path,
                clean_parent,
                owner_pid,
                owner_start,
                listen_mode,
                clean_model,
                resume_ttl,
                inherited_pack_id,
                eff_auto_compact,
                eff_desired_model,
                eff_desired_gen,
                eff_desired_failed_gen,
                ts,
                reg_at,
                meta_json,
            ),
        )

        if reclaimed_from is not None:
            cur_direct = conn.execute(
                "UPDATE messages SET resolved_to = ?, passcode_ok = NULL, sender_pid = NULL, sender_pid_start = NULL, sender_role = NULL, sender_project = NULL, token_ok = 0, evidence_class = NULL "
                "WHERE project = ? AND resolved_to = ? AND state IN ('queued','delivered')",
                (session_id, eff_project, reclaimed_from),
            )
            bm_rows = conn.execute(
                "SELECT bm.message_id FROM board_mentions bm "
                "JOIN messages m ON m.id = bm.message_id "
                "WHERE m.project = ? AND bm.session_id = ? AND bm.state IN ('queued','delivered')",
                (eff_project, reclaimed_from),
            ).fetchall()
            migrated_mentions = 0
            for br in bm_rows:
                exists_new = conn.execute(
                    "SELECT 1 FROM board_mentions WHERE message_id = ? AND session_id = ?",
                    (br["message_id"], session_id),
                ).fetchone()
                if exists_new:
                    conn.execute(
                        "DELETE FROM board_mentions WHERE message_id = ? AND session_id = ?",
                        (br["message_id"], reclaimed_from),
                    )
                else:
                    conn.execute(
                        "UPDATE board_mentions SET session_id = ? "
                        "WHERE message_id = ? AND session_id = ?",
                        (session_id, br["message_id"], reclaimed_from),
                    )
                    migrated_mentions += 1

            conn.execute(
                "UPDATE worktrees SET owner_session_id = ? "
                "WHERE project = ? AND owner_session_id = ? AND status = 'active'",
                (session_id, eff_project, reclaimed_from),
            )
            conn.execute(
                "UPDATE swarm_tasks SET owner_session_id = ? "
                "WHERE project = ? AND owner_session_id = ? AND state NOT IN ('done','cancelled')",
                (session_id, eff_project, reclaimed_from),
            )
            conn.execute(
                "UPDATE sessions SET status = 'offline', alias = NULL, listen_mode = 'off' "
                "WHERE session_id = ?",
                (reclaimed_from,),
            )

            wt_rows = [
                row_to_dict(r) or {}
                for r in conn.execute(
                    "SELECT name, mode, path, branch_name FROM worktrees "
                    "WHERE project = ? AND owner_session_id = ? AND status = 'active'",
                    (eff_project, session_id),
                ).fetchall()
            ]
            task_rows = [
                row_to_dict(r) or {}
                for r in conn.execute(
                    "SELECT id, workstream, title, state FROM swarm_tasks "
                    "WHERE project = ? AND owner_session_id = ? AND state NOT IN ('done','cancelled')",
                    (eff_project, session_id),
                ).fetchall()
            ]
            latest_pack: dict[str, Any] | None = None
            if inherited_pack_id:
                try:
                    latest_pack = get_context_pack(conn, str(inherited_pack_id))
                except FirewallError:
                    latest_pack = None

            resume_brief = {
                "reclaimed_from": reclaimed_from,
                "alias": clean_alias,
                "migrated_direct_count": cur_direct.rowcount,
                "migrated_mention_count": migrated_mentions,
                "active_worktrees": wt_rows,
                "open_tasks": task_rows,
                "latest_context_pack": latest_pack,
            }
            record_audit(
                conn,
                eff_project,
                "session.resumed_slot",
                session_id,
                f"{session_id} reclaimed stopped slot @{clean_alias} from {reclaimed_from}",
                resume_brief,
                ts,
            )

        record_audit(
            conn,
            eff_project,
            "session.registered",
            session_id,
            f"Registered {session_id} (role={clean_role}, mode={mode}, listen={listen_mode})",
            {"alias": clean_alias, "model": clean_model, "pid": owner_pid, "parent_session_id": clean_parent},
            ts,
        )
        row = conn.execute(
            "SELECT * FROM sessions WHERE session_id = ?", (session_id,)
        ).fetchone()

    sp = spool_path(session_id, root)
    if not sp.exists():
        sp.touch(mode=0o600, exist_ok=True)
    out = row_to_dict(row) or {}
    if resume_brief is not None:
        out["resume_brief"] = resume_brief
    cwd_warnings = _cwd_warnings(
        conn,
        session_id=session_id,
        eff_cwd=eff_cwd,
        eff_project=eff_project,
        project_explicit=project is not None,
    )
    if cwd_warnings:
        out["warnings"] = cwd_warnings
    return out


def _usage_count(name: str, value: Any) -> int:
    if type(value) is not int or value < 0:  # bool is not int here (type check)
        raise FirewallError("USAGE_INVALID", f"usage count {name!r} must be a non-negative integer, got {value!r}")
    return value


def record_usage(
    conn: sqlite3.Connection,
    *,
    reporter_session: str,
    parent_session_id: str,
    spawn_id: str,
    session_id: str | None = None,
    project: str | None = None,
    agent: str | None = None,
    model: str | None = None,
    input_tokens: int = 0,
    output_tokens: int = 0,
    cache_read: int = 0,
    cache_write: int = 0,
    cost_usd: float = 0.0,
    turns: int = 0,
    context_tokens: int = 0,
    source: str | None = None,
    now: int | None = None,
) -> dict[str, Any]:
    """Store one idempotent child-usage row; authorise before the duplicate check.

    source='self': reporter must be the child session and pass _is_owner_tree_caller
    against the child's pid (the SESSION_IN_USE owner-tree rule).
    source='parent': reporter must equal the recorded parent. When source is
    omitted it is inferred from the reporter (parent if reporter==parent, else self).
    """
    ts = int(time.time()) if now is None else now
    clean_spawn = str(spawn_id or "").strip()
    if not clean_spawn:
        raise FirewallError("USAGE_INVALID", "usage report requires a non-empty --spawn-id")
    if not parent_session_id or not str(parent_session_id).strip():
        raise FirewallError("USAGE_INVALID", "usage report requires --parent <session-id>")
    ph, pn = parse_session_id(str(parent_session_id).strip())
    clean_parent = f"{ph}:{pn}"
    counts = {
        "input": _usage_count("input", input_tokens),
        "output": _usage_count("output", output_tokens),
        "cache_read": _usage_count("cache_read", cache_read),
        "cache_write": _usage_count("cache_write", cache_write),
        "turns": _usage_count("turns", turns),
        "context_tokens": _usage_count("context_tokens", context_tokens),
    }
    if isinstance(cost_usd, bool) or not isinstance(cost_usd, (int, float)) or not (cost_usd >= 0) or cost_usd != cost_usd:
        raise FirewallError("USAGE_INVALID", f"usage cost must be a non-negative number, got {cost_usd!r}")
    reporter = str(reporter_session)
    if source is None:
        eff_source = "parent" if reporter == clean_parent else "self"
    else:
        eff_source = str(source).strip().lower()
        if eff_source not in ("self", "parent"):
            raise FirewallError("USAGE_INVALID", f"usage source must be 'self' or 'parent', got {source!r}")
    clean_child: str | None = None
    if session_id and str(session_id).strip():
        ch, cn = parse_session_id(str(session_id).strip())
        clean_child = f"{ch}:{cn}"
    elif eff_source == "self":
        clean_child = reporter
    clean_agent = str(agent).strip()[:128] if agent and str(agent).strip() else None
    clean_model = str(model).strip()[:256] if model and str(model).strip() else None

    with immediate_tx(conn):
        reporter_row = conn.execute(
            "SELECT session_id, project, pid, parent_session_id FROM sessions WHERE session_id = ?", (reporter,)
        ).fetchone()
        parent_row = conn.execute(
            "SELECT session_id, project, pid FROM sessions WHERE session_id = ?", (clean_parent,)
        ).fetchone()
        child_row = (
            conn.execute(
                "SELECT session_id, project, pid, parent_session_id FROM sessions WHERE session_id = ?", (clean_child,)
            ).fetchone()
            if clean_child else None
        )
        # --- authorisation (owner-tree rule behind SESSION_IN_USE) ---
        if eff_source == "self":
            if reporter != clean_child or child_row is None or not _is_owner_tree_caller(int(child_row["pid"])):
                raise FirewallError(
                    "USAGE_REPORTER_UNAUTHORISED",
                    f"self usage report for {clean_child!r} requires the child session's owner process "
                    "or its direct adapter child",
                )
            recorded = child_row["parent_session_id"]
            if recorded is not None and str(recorded) != clean_parent:
                raise FirewallError(
                    "USAGE_REPORTER_UNAUTHORISED",
                    f"child {clean_child!r} is recorded under parent {recorded!r}, not {clean_parent!r}",
                )
        else:  # parent
            if reporter != clean_parent:
                raise FirewallError(
                    "USAGE_REPORTER_UNAUTHORISED",
                    f"parent usage report requires reporter == recorded parent {clean_parent!r}, got {reporter!r}",
                )
            if child_row is not None:
                recorded = child_row["parent_session_id"]
                # Recorded parent on the child session is authoritative when present.
                if recorded is not None and str(recorded) != clean_parent:
                    raise FirewallError(
                        "USAGE_REPORTER_UNAUTHORISED",
                        f"child {clean_child!r} is recorded under parent {recorded!r}, not {clean_parent!r}",
                    )
                if recorded is None:
                    raise FirewallError(
                        "USAGE_REPORTER_UNAUTHORISED",
                        f"child {clean_child!r} has no recorded parent; cannot be reported by {clean_parent!r}",
                    )
        eff_project = None
        for r in (child_row, parent_row, reporter_row):
            if r is not None:
                eff_project = str(r["project"])
                break
        if eff_project is None:
            if not project:
                raise FirewallError("USAGE_REPORTER_UNAUTHORISED", f"unknown reporter session {reporter!r}")
            eff_project = normalize_project(project)
        elif project and normalize_project(project) != eff_project:
            raise FirewallError("USAGE_INVALID", f"project {project!r} does not match session project {eff_project!r}")

        existing = conn.execute(
            "SELECT * FROM usage_events WHERE project = ? AND spawn_id = ?", (eff_project, clean_spawn)
        ).fetchone()
        if existing is not None:
            out = row_to_dict(existing) or {}
            out["idempotent_replay"] = True
            return out
        row_id = gen_id("use")
        conn.execute(
            "INSERT INTO usage_events(id, project, session_id, parent_session_id, spawn_id, agent, model, "
            "input, output, cache_read, cache_write, cost_usd, turns, context_tokens, source, created_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (row_id, eff_project, clean_child, clean_parent, clean_spawn, clean_agent, clean_model,
             counts["input"], counts["output"], counts["cache_read"], counts["cache_write"],
             float(cost_usd), counts["turns"], counts["context_tokens"], eff_source, ts),
        )
        record_audit(conn, eff_project, "usage.recorded", reporter,
                     f"usage recorded spawn={clean_spawn} source={eff_source} child={clean_child} parent={clean_parent}",
                     {"spawn_id": clean_spawn, "source": eff_source, "session_id": clean_child,
                      "parent_session_id": clean_parent}, ts)
        row = conn.execute("SELECT * FROM usage_events WHERE id = ?", (row_id,)).fetchone()
        return row_to_dict(row) or {}


def request_model_switch(
    conn: sqlite3.Connection,
    *,
    from_session: str,
    model: str,
    project: str | None = None,
    to: str | None = None,
    epoch: int | None = None,
    caller_verified: bool | None = None,
    now: int | None = None,
    root: Path | None = None,
) -> dict[str, Any]:
    """Record a desired model for pi targets; non-pi targets fail closed (never skipped)."""
    clean_model = validate_model_switch_ref(model)  # before any DB/spool write
    ts = int(time.time()) if now is None else now
    is_human = from_session.startswith("human:")
    if is_human:
        _require_human_only(from_session)
        eff_project = normalize_project(project) if project else detect_project()
    else:
        if caller_verified is not True:
            raise FirewallError("MODEL_SWITCH_FORBIDDEN", "model set requires a PID-attested caller or human:*")
        caller_row = conn.execute("SELECT * FROM sessions WHERE session_id = ?", (from_session,)).fetchone()
        if caller_row is None:
            raise FirewallError("MODEL_SWITCH_FORBIDDEN", f"unknown caller session {from_session!r}")
        caller_project = str(caller_row["project"])
        if project and normalize_project(project) != caller_project:
            raise FirewallError("CROSS_PROJECT", f"agent caller may only target its own project {caller_project!r}")
        eff_project = caller_project

    explicit = to is not None and str(to).strip() != ""
    if explicit:
        raw_target = str(to).strip()
        row = None
        if raw_target.startswith("@"):
            try:
                alias = validate_alias(raw_target[1:])
            except ValueError:
                alias = None
            if alias:
                row = conn.execute(
                    "SELECT * FROM sessions WHERE project = ? AND alias = ? "
                    "ORDER BY CASE WHEN status != 'offline' THEN 0 ELSE 1 END, last_seen DESC LIMIT 1",
                    (eff_project, alias),
                ).fetchone()
        else:
            try:
                harness, native_id = parse_session_id(raw_target)
            except ValueError:
                harness = None
            if harness:
                row = conn.execute(
                    "SELECT * FROM sessions WHERE session_id = ?", (f"{harness}:{native_id}",)
                ).fetchone()
                if row is not None and str(row["project"]) != eff_project:
                    row = None
        if row is None:
            raise FirewallError("MODEL_SWITCH_UNREACHABLE", f"no session {raw_target!r} in project {eff_project!r}")
        candidate_rows = [dict(row)]
    else:
        candidate_rows = [
            dict(r) for r in conn.execute("SELECT * FROM sessions WHERE project = ? ORDER BY session_id", (eff_project,))
        ]

    accepted: list[tuple[dict[str, Any], str]] = []
    rejected: list[dict[str, Any]] = []
    for cand in candidate_rows:
        sid = str(cand["session_id"])
        entry_alias = cand.get("alias")
        try:
            check_model_switch_target(harness=str(cand["harness"]), role=str(cand["role"]))
        except FirewallError as exc:
            if explicit:
                raise
            rejected.append({"session": sid, "alias": entry_alias, "status": "rejected", "code": exc.code})
            continue
        if str(cand["status"]) == "offline":
            err = FirewallError("MODEL_SWITCH_UNREACHABLE", f"session {sid} is offline with no resume slot")
            if explicit:
                raise err
            rejected.append({"session": sid, "alias": entry_alias, "status": "rejected", "code": err.code})
            continue
        if sid != from_session:
            decision = evaluate_sender_filter(
                conn, recipient_session=sid, sender_session=from_session,
                sender_verified=caller_verified, project=eff_project, now=ts,
            )
            if decision.action != "allow":
                if explicit:
                    raise FirewallError("MODEL_SWITCH_FORBIDDEN", f"sender filter {decision.action} by {sid} blocks this switch")
                rejected.append({"session": sid, "alias": entry_alias, "status": "rejected", "code": "FILTERED"})
                continue
        status = "pending_resume" if str(cand["status"]) == "stopped" or str(cand["listen_mode"]) == "off" else "queued"
        accepted.append((cand, status))

    result_epoch = epoch
    if not is_human:
        self_only = len(accepted) == 1 and str(accepted[0][0]["session_id"]) == from_session
        if not self_only:
            leader = get_leader_status(conn, eff_project, ts)
            if leader is None or not leader.get("alive"):
                raise FirewallError("MODEL_SWITCH_FORBIDDEN", "no live project leader; agent model switches for other sessions require one")
            if str(leader["holder_session_id"]) != from_session or epoch is None or int(epoch) != int(leader["epoch"]):
                raise StaleEpochError(eff_project, int(epoch) if epoch is not None else -1, int(leader["epoch"]), str(leader["holder_session_id"]))
            result_epoch = int(leader["epoch"])

    entries: list[dict[str, Any]] = list(rejected)
    with immediate_tx(conn):
        for cand, status in accepted:
            sid = str(cand["session_id"])
            fresh = conn.execute("SELECT desired_model_gen FROM sessions WHERE session_id = ?", (sid,)).fetchone()
            gen = (int(fresh["desired_model_gen"] or 0) + 1) if fresh else 1
            conn.execute(
                "UPDATE sessions SET desired_model = ?, desired_model_gen = ? WHERE session_id = ?",
                (clean_model, gen, sid),
            )
            append_spool(
                sid,
                {"id": f"{sid}:modelset:{gen}", "post_action": "set_model", "model": clean_model,
                 "generation": gen, "from_session": from_session, "priority": "normal", "created_at": ts},
                root, conn=conn,
            )
            record_audit(conn, eff_project, "model.set_requested", from_session,
                         f"model switch requested for {sid}: {clean_model} (gen {gen})",
                         {"session_id": sid, "model": clean_model, "generation": gen, "status": status}, ts)
            entries.append({"session": sid, "alias": cand.get("alias"), "status": status, "generation": gen})
    entries.sort(key=lambda e: str(e["session"]))
    return {"model": clean_model, "project": eff_project, "epoch": result_epoch, "targets": entries}


def _model_confirm_row(conn: sqlite3.Connection, session_id: str, generation: int, caller_verified: bool | None) -> sqlite3.Row:
    _require_caller(caller_verified, session_id)
    row = conn.execute("SELECT * FROM sessions WHERE session_id = ?", (session_id,)).fetchone()
    if row is None:
        raise FirewallError("MODEL_SWITCH_UNREACHABLE", f"unknown session {session_id!r}")
    if int(generation) > int(row["desired_model_gen"] or 0):
        raise FirewallError("MODEL_SWITCH_STALE", f"generation {generation} is ahead of desired_model_gen {row['desired_model_gen']}")
    return row


def confirm_model_applied(conn: sqlite3.Connection, *, session_id: str, generation: int, model: str | None = None, caller_verified: bool | None = None, now: int | None = None) -> dict[str, Any]:
    ts = int(time.time()) if now is None else now
    gen = int(generation)
    with immediate_tx(conn):
        row = _model_confirm_row(conn, session_id, gen, caller_verified)
        if gen < int(row["desired_model_gen"] or 0):
            return {"status": "stale", "session_id": session_id, "generation": gen}
        actual = validate_model(model, allow_wildcard=False) if model else None
        if not actual:
            actual = split_model_thinking(str(row["desired_model"] or ""))[0] or row["model"]
        conn.execute("UPDATE sessions SET model = ?, desired_model = NULL WHERE session_id = ?", (actual, session_id))
        record_audit(conn, str(row["project"]), "model.applied", session_id,
                     f"{session_id} applied model {actual} (gen {gen})", {"generation": gen, "model": actual}, ts)
        return {"status": "applied", "session_id": session_id, "generation": gen, "model": actual}


def confirm_model_failed(conn: sqlite3.Connection, *, session_id: str, generation: int, reason: str, caller_verified: bool | None = None, now: int | None = None) -> dict[str, Any]:
    ts = int(time.time()) if now is None else now
    gen = int(generation)
    with immediate_tx(conn):
        row = _model_confirm_row(conn, session_id, gen, caller_verified)
        if gen < int(row["desired_model_gen"] or 0):
            return {"status": "stale", "session_id": session_id, "generation": gen}
        conn.execute("UPDATE sessions SET desired_model_failed_gen = ? WHERE session_id = ?", (gen, session_id))
        record_audit(conn, str(row["project"]), "model.failed", session_id,
                     f"{session_id} failed model switch (gen {gen}): {reason}", {"generation": gen, "reason": reason}, ts)
        return {"status": "failed", "session_id": session_id, "generation": gen, "reason": reason}


def confirm_model_cleared(conn: sqlite3.Connection, *, session_id: str, generation: int, caller_verified: bool | None = None, now: int | None = None) -> dict[str, Any]:
    ts = int(time.time()) if now is None else now
    gen = int(generation)
    with immediate_tx(conn):
        row = _model_confirm_row(conn, session_id, gen, caller_verified)
        if gen < int(row["desired_model_gen"] or 0):
            return {"status": "stale", "session_id": session_id, "generation": gen}
        conn.execute("UPDATE sessions SET desired_model = NULL WHERE session_id = ?", (session_id,))
        record_audit(conn, str(row["project"]), "model.manual_override", session_id,
                     f"{session_id} cleared pending model switch (gen {gen})", {"generation": gen}, ts)
        return {"status": "cleared", "session_id": session_id, "generation": gen}


def deregister_session(
    conn: sqlite3.Connection,
    *,
    session_id: str,
    release_owned_leases: bool = True,
    purge: bool = False,
    prune_worktrees: bool = False,
    now: int | None = None,
    root: Path | None = None,
) -> bool:
    ts = int(time.time()) if now is None else now
    with immediate_tx(conn):
        row = conn.execute(
            "SELECT project, alias FROM sessions WHERE session_id = ?", (session_id,)
        ).fetchone()
        if row is None:
            return False

        keep_stopped = bool(row["alias"]) and not purge
        if keep_stopped:
            conn.execute(
                "UPDATE sessions SET status = 'stopped', stopped_at = ?, listen_mode = 'off', last_seen = ? "
                "WHERE session_id = ?",
                (ts, ts, session_id),
            )
        elif purge:
            # Purge also drops the recorded incarnation so a stuck live-slot pid cannot block
            # re-registration forever; the next register writes a fresh pid tuple.
            conn.execute(
                "UPDATE sessions SET status = 'offline', alias = NULL, listen_mode = 'off', "
                "pid = 0, pid_start = 'unknown', last_seen = ? WHERE session_id = ?",
                (ts, session_id),
            )
        else:
            conn.execute(
                "UPDATE sessions SET status = 'offline', alias = NULL, listen_mode = 'off', last_seen = ? "
                "WHERE session_id = ?",
                (ts, session_id),
            )

        if release_owned_leases:
            conn.execute("DELETE FROM leases WHERE holder_session_id = ?", (session_id,))

        conn.execute(
            "UPDATE messages SET state = 'queued', claimed_by = NULL, "
            "resolved_to = NULL, claim_expires_at = NULL "
            "WHERE state = 'claimed' AND claimed_by = ?",
            (session_id,),
        )

        if prune_worktrees:
            wt_rows = conn.execute(
                "SELECT * FROM worktrees WHERE owner_session_id = ? AND status = 'active'",
                (session_id,),
            ).fetchall()
            for wrow in wt_rows:
                try:
                    remove_worktree_tx(
                        conn, row=wrow, actor_session=session_id, force=False, ts=ts
                    )
                except Exception:
                    # Preserve dirty/unmerged worktrees safely during deregister.
                    pass

        record_audit(
            conn,
            row["project"],
            "session.stopped" if keep_stopped else "session.deregistered",
            session_id,
            (
                f"Stopped slot preserved for {session_id} (@{row['alias']})"
                if keep_stopped
                else f"Deregistered {session_id}"
            ),
            {"purge": purge, "keep_stopped": keep_stopped},
            ts,
        )
        touch_spool(session_id, root, conn=conn)
        return True


def heartbeat_session(
    conn: sqlite3.Connection,
    *,
    session_id: str,
    status: str | None = None,
    worktree_path: str | None = None,
    leader_ttl: int = DEFAULT_LEADER_TTL,
    now: int | None = None,
) -> dict[str, Any]:
    ts = int(time.time()) if now is None else now
    if status is not None and status not in ALLOWED_SESSION_STATUSES:
        raise ValueError(f"Invalid status {status!r}")
    with immediate_tx(conn):
        row = conn.execute(
            "SELECT session_id, project, status, resume_after FROM sessions WHERE session_id = ?",
            (session_id,),
        ).fetchone()
        if row is None:
            raise ValueError(f"Session {session_id!r} is not registered")

        cur_status = str(row["status"])
        # Turn-level busy/idle pushes from adapters must not silently lift a quota pause.
        if cur_status == "paused_quota" and status in ("busy", "idle"):
            status = None
        if status is not None:
            new_status = status
        elif cur_status == "paused_quota":
            ra = row["resume_after"]
            if ra is not None and ts >= int(ra):
                new_status = "idle"
                conn.execute(
                    "UPDATE sessions SET quota_reason = NULL, paused_at = NULL, resume_after = NULL "
                    "WHERE session_id = ?",
                    (session_id,),
                )
                record_audit(
                    conn,
                    row["project"],
                    "session.quota_resumed",
                    session_id,
                    f"Session {session_id} auto-resumed on heartbeat",
                    {"auto": True},
                    ts,
                )
            else:
                new_status = "paused_quota"
        elif cur_status in ("offline", "stopped"):
            new_status = "online"
        else:
            new_status = cur_status

        eff_wt: str | None = None
        if worktree_path is not None:
            p = Path(worktree_path).expanduser()
            eff_wt = str(p.resolve()) if p.exists() else worktree_path
        conn.execute(
            "UPDATE sessions SET last_seen = ?, status = ?, stopped_at = NULL, "
            "worktree_path = COALESCE(?, worktree_path) WHERE session_id = ?",
            (ts, new_status, eff_wt, session_id),
        )
        leaders_renewed = renew_leader_if_held(
            conn, session_id=session_id, ttl=leader_ttl, now=ts
        )
        updated = conn.execute(
            "SELECT * FROM sessions WHERE session_id = ?", (session_id,)
        ).fetchone()
        out = row_to_dict(updated) or {}
        out["leaders_renewed"] = leaders_renewed
        return out


def set_listen_mode(
    conn: sqlite3.Connection,
    *,
    session_id: str,
    listen_mode: str,
    mode: str | None = None,
    role: str | None = None,
    alias: str | None = None,
    model: str | None = None,
    auto_compact: bool | None = None,
    now: int | None = None,
    root: Path | None = None,
) -> dict[str, Any]:
    if listen_mode not in ALLOWED_LISTEN_MODES:
        raise ValueError(f"Invalid listen_mode {listen_mode!r}")
    if mode is not None and mode not in ALLOWED_MODES:
        raise ValueError(f"Invalid mode {mode!r}")
    clean_role = validate_role(role) if role is not None else None
    clean_alias = validate_alias(alias) if alias is not None else None
    clean_model = validate_model(model, allow_wildcard=False) if model is not None else None
    ts = int(time.time()) if now is None else now

    with immediate_tx(conn):
        row = conn.execute(
            "SELECT * FROM sessions WHERE session_id = ?", (session_id,)
        ).fetchone()
        if row is None:
            raise ValueError(f"Session {session_id!r} is not registered")
        if auto_compact and str(row["harness"]) not in COMPACT_HARNESSES:
            raise FirewallError(
                "COMPACT_UNSUPPORTED",
                f"Harness {str(row['harness'])!r} cannot auto-compact; supported: {', '.join(sorted(COMPACT_HARNESSES))}.",
            )
        if clean_alias:
            conflict = conn.execute(
                "SELECT session_id FROM sessions "
                "WHERE project = ? AND alias = ? AND status != 'offline' AND session_id != ?",
                (row["project"], clean_alias, session_id),
            ).fetchone()
            if conflict is not None:
                raise ValueError(
                    f"Alias @{clean_alias} is held by live session {conflict['session_id']}"
                )
        conn.execute(
            "UPDATE sessions SET listen_mode = ?, "
            "mode = COALESCE(?, mode), role = COALESCE(?, role), "
            "alias = COALESCE(?, alias), model = COALESCE(?, model), "
            "auto_compact = COALESCE(?, auto_compact), last_seen = ? "
            "WHERE session_id = ?",
            (listen_mode, mode, clean_role, clean_alias, clean_model,
             None if auto_compact is None else (1 if auto_compact else 0), ts, session_id),
        )
        updated = conn.execute(
            "SELECT * FROM sessions WHERE session_id = ?", (session_id,)
        ).fetchone()
        if listen_mode == "off":
            touch_spool(session_id, root, conn=conn)
        return row_to_dict(updated) or {}


def pause_quota(
    conn: sqlite3.Connection,
    *,
    session_id: str,
    reason: str | None = None,
    resume_after: int | None = None,
    requeue_claimed: bool = False,
    now: int | None = None,
) -> dict[str, Any]:
    ts = int(time.time()) if now is None else now
    if resume_after is not None and resume_after <= 0:
        raise ValueError("resume_after must be > 0 seconds")
    resume_ts = (ts + resume_after) if resume_after else None

    with immediate_tx(conn):
        row = conn.execute(
            "SELECT * FROM sessions WHERE session_id = ?", (session_id,)
        ).fetchone()
        if row is None:
            raise ValueError(f"Session {session_id!r} is not registered")
        conn.execute(
            "UPDATE sessions SET status = 'paused_quota', quota_reason = ?, "
            "paused_at = ?, resume_after = ?, last_seen = ? WHERE session_id = ?",
            (reason, ts, resume_ts, ts, session_id),
        )
        requeued_ids: list[str] = []
        if requeue_claimed:
            claimed = conn.execute(
                "SELECT id FROM messages WHERE state = 'claimed' AND claimed_by = ?",
                (session_id,),
            ).fetchall()
            requeued_ids = [str(r["id"]) for r in claimed]
            if requeued_ids:
                conn.execute(
                    "UPDATE messages SET state = 'queued', claimed_by = NULL, "
                    "resolved_to = NULL, claim_expires_at = NULL "
                    "WHERE state = 'claimed' AND claimed_by = ?",
                    (session_id,),
                )
        record_audit(
            conn,
            row["project"],
            "session.quota_paused",
            session_id,
            f"{session_id} paused for quota ({reason or 'unspecified'})",
            {"resume_after": resume_ts, "requeued": requeued_ids},
            ts,
        )
        updated = row_to_dict(
            conn.execute("SELECT * FROM sessions WHERE session_id = ?", (session_id,)).fetchone()
        ) or {}
        updated["requeued_message_ids"] = requeued_ids
        return updated


def resume_quota(
    conn: sqlite3.Connection,
    *,
    session_id: str,
    model: str | None = None,
    now: int | None = None,
) -> dict[str, Any]:
    ts = int(time.time()) if now is None else now
    clean_model = validate_model(model, allow_wildcard=False) if model is not None else None
    with immediate_tx(conn):
        row = conn.execute(
            "SELECT * FROM sessions WHERE session_id = ?", (session_id,)
        ).fetchone()
        if row is None:
            raise ValueError(f"Session {session_id!r} is not registered")
        conn.execute(
            "UPDATE sessions SET status = 'online', quota_reason = NULL, paused_at = NULL, "
            "resume_after = NULL, model = COALESCE(?, model), last_seen = ? "
            "WHERE session_id = ?",
            (clean_model, ts, session_id),
        )
        record_audit(
            conn,
            row["project"],
            "session.quota_resumed",
            session_id,
            f"{session_id} resumed from quota pause"
            + (f" (model={clean_model})" if clean_model else ""),
            {"model": clean_model, "auto": False},
            ts,
        )
        return row_to_dict(
            conn.execute("SELECT * FROM sessions WHERE session_id = ?", (session_id,)).fetchone()
        ) or {}


def list_peers(
    conn: sqlite3.Connection,
    *,
    project: str | None = None,
    harness: str | None = None,
    include_offline: bool = False,
    stores: SessionStores | None = None,
    now: int | None = None,
) -> list[dict[str, Any]]:
    ts = int(time.time()) if now is None else now
    with immediate_tx(conn):
        reap_stale(conn, ts)
    tombstone_dead_sessions(conn, stores=stores or SessionStores.from_env(), now=ts)
    with immediate_tx(conn):
        sql = "SELECT * FROM sessions WHERE 1=1"
        params: list[Any] = []
        if project:
            sql += " AND project = ?"
            params.append(normalize_project(project))
        if harness:
            sql += " AND harness = ?"
            params.append(harness.strip().lower())
        if not include_offline:
            # Default discovery shows only routable team members; `peers --all`
            # (include_offline=True) still returns subagent sessions.
            sql += " AND status != 'offline' AND role != 'subagent'"
        sql += " ORDER BY project, harness, registered_at"
        return [row_to_dict(r) or {} for r in conn.execute(sql, params).fetchall()]


def _resolve_mention_recipients(
    conn: sqlite3.Connection,
    *,
    project: str,
    mentions: list[str],
    allow_unregistered: bool,
) -> list[str]:
    resolved: list[str] = []
    seen: set[str] = set()
    for token in mentions:
        if token.startswith("@"):
            alias = token[1:]
            row = conn.execute(
                "SELECT session_id FROM sessions "
                "WHERE project = ? AND alias = ? AND status != 'offline' "
                "ORDER BY CASE WHEN status = 'stopped' THEN 1 ELSE 0 END, last_seen DESC LIMIT 1",
                (project, alias),
            ).fetchone()
            if row is None:
                if allow_unregistered:
                    continue
                raise FirewallError(
                    "UNKNOWN_ALIAS",
                    f"No session with alias @{alias} found in project {project!r}; {_UNKNOWN_MENTION_HINT}",
                )
            sid = str(row["session_id"])
        else:
            row = conn.execute(
                "SELECT session_id FROM sessions WHERE session_id = ? AND status != 'offline'",
                (token,),
            ).fetchone()
            if row is None:
                # Truncated session id: unique native-prefix match (project-scoped).
                sid = _resolve_unique_prefix(conn, project=project, token=token)
                if sid is None:
                    if allow_unregistered:
                        continue
                    try:
                        _harness, native_prefix = parse_session_id(token)
                    except ValueError:
                        native_prefix = ""
                    detail = (
                        f"session id prefix {token!r} is too short (native part needs >= 8 chars)"
                        if 0 < len(native_prefix) < 8 else
                        f"No active/stopped session {token!r} found in project {project!r}"
                    )
                    raise FirewallError("UNKNOWN_ALIAS", f"{detail}; {_UNKNOWN_MENTION_HINT}")
            else:
                sid = str(row["session_id"])
        if sid not in seen:
            seen.add(sid)
            resolved.append(sid)
    return resolved


def post_board_message(
    conn: sqlite3.Connection,
    *,
    from_session: str,
    subject: str,
    body: str,
    project: str | None = None,
    kind: str = "notice",
    priority: str | None = None,
    thread_id: str | None = None,
    reply_to: str | None = None,
    mentions: list[str] | None = None,
    allow_unregistered_mentions: bool = False,
    tolerant_mentions: list[str] | None = None,
    allow_unreadable_artifacts: bool = False,
    artifacts: list[str] | None = None,
    fork_ref: str | None = None,
    leader_epoch: int | None = None,
    idempotency_key: str | None = None,
    caller_verified: bool | None = None,
    attest_token: str | None = None,
    now: int | None = None,
    root: Path | None = None,
) -> dict[str, Any]:
    parse_session_id(from_session)
    # Board posts default to normal priority when kind='notice' is explicitly mentioned or keep low only if no mentions?
    # Keep firewall default priority unless explicit priority passed; notice without priority=low won't wake spools unless priority != low.
    # Actually: if someone posts on board with Mentions and doesn't pass kind/priority, callers pass kind='query'/'task.assign' or post defaults to kind='query' or 'notice' with normal priority when mentions exist!
    eff_priority = priority
    extracted_mentions = extract_mentions(body, mentions)
    tolerant_tokens = list(tolerant_mentions or [])
    canonical_mentions = extracted_mentions + [
        tok for tok in tolerant_tokens if tok not in extracted_mentions
    ]
    if eff_priority is None and kind == "notice" and extracted_mentions:
        eff_priority = "normal"

    ts = int(time.time()) if now is None else now
    eff_project_pre = normalize_project(project) if project else None

    with immediate_tx(conn):
        reap_stale(conn, ts)
        sender_row = conn.execute(
            "SELECT project FROM sessions WHERE session_id = ?", (from_session,)
        ).fetchone()
        eff_project = (
            eff_project_pre
            if eff_project_pre
            else (str(sender_row["project"]) if sender_row else detect_project())
        )
        if leader_epoch is not None:
            verify_leader_epoch(conn, eff_project, leader_epoch, ts)

        pack_id: str | None = None
        merged_artifacts = list(artifacts or [])
        if fork_ref:
            pack = resolve_fork_pack(conn, fork_ref=fork_ref, project=eff_project)
            pack_id = str(pack["id"])
            for p_art in pack.get("artifacts") or []:
                if p_art not in merged_artifacts:
                    merged_artifacts.append(str(p_art))

        env = validate_envelope(
            kind=kind,
            priority=eff_priority,
            to_target=f"board:{eff_project}",
            subject=subject,
            body=body,
            artifacts=merged_artifacts,
        )

        idem_hash = compute_idempotency_hash(
            {
                "op": "post",
                "project": eff_project,
                "kind": env["kind"],
                "priority": env["priority"],
                "subject": env["subject"],
                "body": env["body"],
                "artifacts": env["artifacts"],
                "mentions": extracted_mentions,
                "fork": pack_id,
                "thread_id": thread_id,
            }
        )
        replay = _check_idempotency_tx(conn, eff_project, idempotency_key, idem_hash)
        if replay is not None:
            return replay

        if idempotency_key is None:
            dup = _find_recent_duplicate_tx(
                conn,
                from_session=from_session,
                project=eff_project,
                kind=env["kind"],
                visibility="board",
                to_target=f"board:{eff_project}",
                subject=env["subject"],
                body=env["body"],
                reply_to=reply_to,
                mentions=canonical_mentions,
                artifacts=list(env["artifacts"] or []),
                ts=ts,
                sender_verified=None if caller_verified is None else int(bool(caller_verified)),
            )
            if dup is not None:
                dup_dict = _decode_msg_json(row_to_dict(dup) or {})
                dup_dict["duplicate_of"] = str(dup["id"])
                dup_dict["duplicate_window_seconds"] = RECENT_DUPLICATE_WINDOW_SECONDS
                return dup_dict

        recipient_ids = _resolve_mention_recipients(
            conn,
            project=eff_project,
            mentions=extracted_mentions,
            allow_unregistered=allow_unregistered_mentions,
        )
        for sid in _resolve_mention_recipients(
            conn,
            project=eff_project,
            mentions=tolerant_tokens,
            allow_unregistered=True,
        ):
            if sid not in recipient_ids:
                recipient_ids.append(sid)

        # Artifact readability guard: check exactly the delivery-resolved
        # mentioned recipients (offline already skipped by the resolver).
        artifact_guard_bypassed: list[str] = []
        if recipient_ids and env["artifacts"]:
            placeholders = ",".join("?" for _ in recipient_ids)
            rec_rows = conn.execute(
                f"SELECT session_id, harness, cwd, meta_json, alias FROM sessions WHERE session_id IN ({placeholders})",
                recipient_ids,
            ).fetchall()
            if allow_unreadable_artifacts:
                artifact_guard_bypassed = [
                    str(r["session_id"]) for r in rec_rows
                    if not read_outside_cwd_of(r["meta_json"], str(r["harness"]))
                ]
            else:
                check_artifacts_readable(
                    rec_rows, env["artifacts"], root, sender_session=from_session
                )

        eff_thread = thread_id.strip() if thread_id else gen_id("thr")
        msg_id = gen_id("msg")
        artifacts_json = json.dumps(env["artifacts"], separators=(",", ":"))
        mentions_json = json.dumps(canonical_mentions, separators=(",", ":"))

        token_ok = 0
        if attest_token:
            digest = attest_op_digest_send(from_session, f"board:{eff_project}", kind, body)
            token_ok = 1 if attest_consume_tx(conn, session_id=from_session, op_digest=digest, token=attest_token, ts=ts) else 0
        snap_pid, snap_start, snap_role, snap_proj = _snapshot_values(conn, from_session)
        conn.execute(
            "INSERT INTO messages(id, thread_id, reply_to, project, kind, priority, visibility, "
            "from_session, to_target, resolved_to, mentions_json, leader_epoch, context_pack_id, "
            "subject, body, body_bytes, artifacts_json, state, created_at, sender_verified, "
            "sender_pid, sender_pid_start, sender_role, sender_project, token_ok, evidence_class) "
            "VALUES (?, ?, ?, ?, ?, ?, 'board', ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                msg_id,
                eff_thread,
                reply_to,
                eff_project,
                env["kind"],
                env["priority"],
                from_session,
                f"board:{eff_project}",
                mentions_json,
                leader_epoch,
                pack_id,
                env["subject"],
                env["body"],
                env["body_bytes"],
                artifacts_json,
                ts,
                None if caller_verified is None else int(bool(caller_verified)),
                snap_pid,
                snap_start,
                snap_role,
                snap_proj,
                token_ok,
                "structured" if token_ok else "attested",
            ),
        )

        wake_targets: list[str] = []
        for sid in recipient_ids:
            if sid == from_session:
                continue
            decision = evaluate_sender_filter(
                conn, recipient_session=sid, sender_session=from_session,
                sender_verified=caller_verified is True, project=eff_project, now=ts,
            )
            if decision.action != "allow":
                continue
            conn.execute(
                "INSERT INTO board_mentions(message_id, session_id, state) VALUES (?, ?, 'queued')",
                (msg_id, sid),
            )
            wake_targets.append(sid)

        msg_dict = _decode_msg_json(
            row_to_dict(conn.execute("SELECT * FROM messages WHERE id = ?", (msg_id,)).fetchone())
            or {}
        )
        notified = emit_spool_notifications(
            conn, msg_dict, "board", {"recipients": wake_targets}, root
        )
        msg_dict["notified"] = notified
        msg_dict["mentioned_sessions"] = wake_targets
        if artifact_guard_bypassed:
            msg_dict["artifact_guard_bypassed"] = artifact_guard_bypassed

        record_audit(
            conn,
            eff_project,
            "board.posted",
            from_session,
            f"[{env['kind']}/{env['priority']}] {from_session} -> board:{eff_project} "
            f"(mentions={len(wake_targets)}): {env['subject']}",
            {
                "id": msg_id,
                "thread_id": eff_thread,
                "mentions": canonical_mentions,
                "notified": notified,
            },
            ts,
        )
        _save_idempotency_tx(conn, eff_project, idempotency_key, idem_hash, msg_dict, ts)
        return msg_dict


def list_board_posts(
    conn: sqlite3.Connection,
    *,
    project: str | None = None,
    after_seq: int | None = None,
    before_seq: int | None = None,
    thread_id: str | None = None,
    mention: str | None = None,
    kind: str | None = None,
    limit: int = 30,
) -> dict[str, Any]:
    proj = normalize_project(project) if project else detect_project()
    eff_limit = max(1, min(limit, 200))

    sql = "SELECT m.rowid AS seq, m.* FROM messages m WHERE m.project = ? AND m.visibility = 'board'"
    params: list[Any] = [proj]

    if after_seq is not None:
        sql += " AND m.rowid > ?"
        params.append(after_seq)
    if before_seq is not None:
        sql += " AND m.rowid < ?"
        params.append(before_seq)
    if thread_id:
        sql += " AND m.thread_id = ?"
        params.append(thread_id.strip())
    if kind:
        sql += " AND m.kind = ?"
        params.append(kind.strip())
    if mention:
        m_tok = mention.strip()
        if not m_tok.startswith("@") and ":" not in m_tok:
            m_tok = f"@{m_tok.lower()}"
        sql += (
            " AND (m.mentions_json LIKE ? OR EXISTS ("
            "SELECT 1 FROM board_mentions bm WHERE bm.message_id = m.id AND bm.session_id = ?))"
        )
        params.extend([f'%"{m_tok}"%', mention.strip().lstrip("@")])

    if before_seq is not None and after_seq is None:
        sql += " ORDER BY m.rowid DESC LIMIT ?"
    else:
        sql += " ORDER BY m.rowid ASC LIMIT ?"
    params.append(eff_limit + 1)

    rows = conn.execute(sql, params).fetchall()
    has_more = len(rows) > eff_limit
    sliced = rows[:eff_limit]
    if before_seq is not None and after_seq is None:
        sliced = list(reversed(sliced))

    posts = [_decode_msg_json(row_to_dict(r) or {}) for r in sliced]
    annotate_trust(conn, posts)
    senders = _load_senders_map(conn, {p["from_session"] for p in posts})
    next_after = int(posts[-1]["seq"]) if posts else after_seq
    return {
        "project": proj,
        "count": len(posts),
        "posts": posts,
        "senders": senders,
        "has_more": has_more,
        "next_after_seq": next_after,
    }


@_audit_blocked_send
def send_message(
    conn: sqlite3.Connection,
    *,
    from_session: str,
    to_target: str,
    kind: str,
    subject: str,
    body: str,
    project: str | None = None,
    priority: str | None = None,
    thread_id: str | None = None,
    reply_to: str | None = None,
    artifacts: list[str] | None = None,
    required_model: str | None = None,
    fork_ref: str | None = None,
    verifier_target: str | None = None,
    leader_epoch: int | None = None,
    idempotency_key: str | None = None,
    compact: bool = False,
    caller_verified: bool | None = None,
    allow_offline: bool = False,
    allow_self: bool = False,
    allow_unreadable_artifacts: bool = False,
    attest_token: str | None = None,
    now: int | None = None,
    root: Path | None = None,
) -> dict[str, Any]:
    parse_session_id(from_session)
    env_preview = validate_envelope(
        kind=kind,
        priority=priority,
        to_target=to_target,
        subject=subject,
        body=body,
        artifacts=artifacts,
        required_model=required_model,
    )
    if compact and env_preview["target_type"] != "alias":
        check_compact_target(
            kind=kind,
            target_type=env_preview["target_type"],
            harness=env_preview["target_info"].get("harness"),
        )
    if env_preview["target_type"] == "board":
        target_proj = env_preview["target_info"]["project"] or project
        return post_board_message(
            conn,
            from_session=from_session,
            subject=subject,
            body=body,
            project=target_proj,
            kind=kind,
            priority=priority,
            thread_id=thread_id,
            reply_to=reply_to,
            artifacts=artifacts,
            allow_unreadable_artifacts=allow_unreadable_artifacts,
            fork_ref=fork_ref,
            leader_epoch=leader_epoch,
            idempotency_key=idempotency_key,
            caller_verified=caller_verified,
            attest_token=attest_token,
            now=now,
            root=root,
        )

    ts = int(time.time()) if now is None else now
    with immediate_tx(conn):
        reap_stale(conn, ts)

        sender_row = conn.execute(
            "SELECT project FROM sessions WHERE session_id = ?", (from_session,)
        ).fetchone()
        eff_project = (
            normalize_project(project)
            if project
            else (str(sender_row["project"]) if sender_row else detect_project())
        )
        if env_preview["target_type"] == "project":
            eff_project = env_preview["target_info"]["project"]

        if leader_epoch is not None:
            verify_leader_epoch(conn, eff_project, leader_epoch, ts)

        pack_id: str | None = None
        merged_artifacts = list(artifacts or [])
        if fork_ref:
            pack = resolve_fork_pack(conn, fork_ref=fork_ref, project=eff_project)
            pack_id = str(pack["id"])
            for p_art in pack.get("artifacts") or []:
                if p_art not in merged_artifacts:
                    merged_artifacts.append(str(p_art))

        env = validate_envelope(
            kind=kind,
            priority=priority,
            to_target=to_target,
            subject=subject,
            body=body,
            artifacts=merged_artifacts,
            required_model=required_model,
        )

        idem_hash = compute_idempotency_hash(
            {
                "op": "send",
                "from_session": from_session,
                "project": eff_project,
                "to_target": env["to_target"],
                "kind": env["kind"],
                "priority": env["priority"],
                "subject": env["subject"],
                "body": env["body"],
                "artifacts": env["artifacts"],
                "required_model": env["required_model"],
                "fork": pack_id,
                "thread_id": thread_id,
                **({"compact": True} if compact else {}),
            }
        )
        replay = _check_idempotency_tx(conn, eff_project, idempotency_key, idem_hash)
        if replay is not None:
            return replay

        eff_thread = thread_id.strip() if thread_id else gen_id("thr")
        artifacts_json = json.dumps(env["artifacts"], separators=(",", ":"))

        if env["target_type"] == "project":
            peers = conn.execute(
                "SELECT session_id FROM sessions "
                "WHERE project = ? AND status NOT IN ('offline','stopped') AND session_id != ? "
                "AND role != 'subagent' AND listen_mode != 'off'",
                (eff_project, from_session),
            ).fetchall()
            created_ids: list[str] = []
            notified: list[str] = []
            snap_pid, snap_start, snap_role, snap_proj = _snapshot_values(conn, from_session)
            for p in peers:
                peer_sid = p["session_id"]
                decision = evaluate_sender_filter(
                    conn, recipient_session=peer_sid, sender_session=from_session,
                    sender_verified=caller_verified is True, project=eff_project, now=ts,
                )
                if decision.action != "allow":
                    continue
                mid = gen_id("msg")
                conn.execute(
                    "INSERT INTO messages(id, thread_id, reply_to, project, kind, priority, visibility, "
                    "from_session, to_target, resolved_to, leader_epoch, required_model, "
                    "context_pack_id, verifier_target, subject, body, body_bytes, artifacts_json, state, created_at, sender_verified, sender_pid, sender_pid_start, sender_role, sender_project, token_ok, evidence_class) "
                    "VALUES (?, ?, ?, ?, ?, ?, 'direct', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?)",
                    (
                        mid,
                        eff_thread,
                        reply_to,
                        eff_project,
                        env["kind"],
                        env["priority"],
                        from_session,
                        env["to_target"],
                        peer_sid,
                        leader_epoch,
                        env["required_model"],
                        pack_id,
                        verifier_target,
                        env["subject"],
                        env["body"],
                        env["body_bytes"],
                        artifacts_json,
                        ts,
                        None if caller_verified is None else int(bool(caller_verified)),
                        snap_pid,
                        snap_start,
                        snap_role,
                        snap_proj,
                        0,
                        "attested",
                    ),
                )
                created_ids.append(mid)
                msg_dict = row_to_dict(
                    conn.execute("SELECT * FROM messages WHERE id = ?", (mid,)).fetchone()
                )
                if msg_dict:
                    notified.extend(
                        emit_spool_notifications(
                            conn, msg_dict, "direct", {"session_id": peer_sid}, root
                        )
                    )
            record_audit(
                conn,
                eff_project,
                "message.broadcast",
                from_session,
                f"[{env['kind']}/{env['priority']}] {from_session} -> {env['to_target']} "
                f"({len(created_ids)} peer(s)): {env['subject']}",
                {"message_ids": created_ids, "thread_id": eff_thread},
                ts,
            )
            res = {
                "broadcast": True,
                "message_ids": created_ids,
                "thread_id": eff_thread,
                "project": eff_project,
                "notified": notified,
            }
            _save_idempotency_tx(conn, eff_project, idempotency_key, idem_hash, res, ts)
            return res

        resolved_to: str | None = None
        if env["target_type"] == "direct":
            resolved_to = env["target_info"]["session_id"]
            if resolved_to == from_session and not allow_self:
                raise FirewallError(
                    "SELF_REPLY",
                    "Refusing to send a direct message to self; pass --allow-self to override.",
                )
        elif env["target_type"] == "alias":
            alias = env["target_info"]["alias"]
            target_row = conn.execute(
                "SELECT session_id FROM sessions "
                "WHERE project = ? AND alias = ? "
                "ORDER BY CASE WHEN status != 'offline' THEN 0 ELSE 1 END, last_seen DESC LIMIT 1",
                (eff_project, alias),
            ).fetchone()
            if target_row is None:
                raise FirewallError(
                    "UNKNOWN_ALIAS",
                    f"No session with alias @{alias} found in project {eff_project!r}",
                )
            resolved_to = str(target_row["session_id"])
            if resolved_to == from_session and not allow_self:
                raise FirewallError(
                    "SELF_REPLY",
                    f"Refusing to send a direct message to self via @{alias}; pass --allow-self to override.",
                )
            if compact:
                check_compact_target(
                    kind=kind, target_type="alias", harness=parse_session_id(resolved_to)[0]
                )

        # Sender filters bind sender -> the one resolved recipient; queue targets
        # are filtered silently at spool-wake time (spool.emit_spool_notifications).
        eff_priority = env["priority"]
        muted_by_allowlist = False
        if resolved_to:
            decision = evaluate_sender_filter(
                conn, recipient_session=resolved_to, sender_session=from_session,
                sender_verified=caller_verified is True, project=eff_project, now=ts,
            )
            if decision.action in ("block", "allowlist-reject"):
                attempt = decision.repeated_count + 1
                if decision.action == "block":
                    reason_bit = f" ({decision.reason})" if decision.reason else ""
                    text = (
                        f"Blocked by {resolved_to}{reason_bit}. "
                        "Stop sending messages to this session; do not retry."
                    )
                    code, mode = "RECIPIENT_BLOCKED", "block"
                else:
                    text = (
                        f"{resolved_to} only accepts messages from allow-listed senders "
                        "and you are not on its allow-list. "
                        "Stop sending messages to this session; do not retry."
                    )
                    code, mode = "RECIPIENT_ALLOWLISTED", "allowlist"
                if attempt >= REPEAT_THRESHOLD:
                    text = f"REPEATED_BLOCKED_SEND (attempt {attempt} in 5m): {text}"
                raise _BlockedSend(
                    code, text, project=eff_project, sender=from_session,
                    recipient=resolved_to, mode=mode, reason=decision.reason,
                    pattern=decision.pattern, attempt=attempt, ts=ts,
                )
            if decision.action == "allowlist-mute":
                eff_priority = "low"
                muted_by_allowlist = True

        # Artifact readability guard (direct/alias only; queue claimer unknown,
        # project:* broadcast above intentionally ungated). Runs before insertion
        # so a rejected send stores nothing.
        artifact_guard_bypassed: list[str] = []
        if resolved_to and env["artifacts"]:
            rec_row = conn.execute(
                "SELECT session_id, harness, cwd, meta_json, alias FROM sessions WHERE session_id = ?",
                (resolved_to,),
            ).fetchone()
            if rec_row is not None:
                if allow_unreadable_artifacts:
                    if not read_outside_cwd_of(rec_row["meta_json"], str(rec_row["harness"])):
                        artifact_guard_bypassed.append(resolved_to)
                else:
                    check_artifacts_readable(
                        [rec_row], env["artifacts"], root, sender_session=from_session
                    )

        passcode_ok = None  # passcodes retired (schema v12); column kept for compat
        sender_verified = None if caller_verified is None else int(bool(caller_verified))

        # Keyless dedupe (direct/alias only; queue:/project: excluded) runs after
        # sender-filter gates and before availability rejection, inside the same
        # BEGIN IMMEDIATE tx as the insert below.
        if idempotency_key is None and resolved_to and env["target_type"] in ("direct", "alias"):
            dup = _find_recent_duplicate_tx(
                conn,
                from_session=from_session,
                project=eff_project,
                kind=env["kind"],
                visibility="direct",
                to_target=env["to_target"],
                subject=env["subject"],
                body=env["body"],
                reply_to=reply_to,
                mentions=[],
                artifacts=list(env["artifacts"] or []),
                ts=ts,
                sender_verified=sender_verified,
                passcode_pin_exists=False,
            )
            if dup is not None:
                dup_dict = _decode_msg_json(row_to_dict(dup) or {})
                dup_dict["duplicate_of"] = str(dup["id"])
                dup_dict["duplicate_window_seconds"] = RECENT_DUPLICATE_WINDOW_SECONDS
                return dup_dict
        if resolved_to:
            _reject_unavailable_recipient(conn, resolved_to, allow_offline=allow_offline)

        token_ok = 0
        if attest_token and resolved_to:
            digest = attest_op_digest_send(from_session, to_target, kind, body)
            token_ok = 1 if attest_consume_tx(conn, session_id=from_session, op_digest=digest, token=attest_token, ts=ts) else 0
        snap_pid, snap_start, snap_role, snap_proj = _snapshot_values(conn, from_session)
        evidence = _evidence_class(token_ok)

        msg_id = gen_id("msg")
        conn.execute(
            "INSERT INTO messages(id, thread_id, reply_to, project, kind, priority, visibility, "
            "from_session, to_target, resolved_to, leader_epoch, required_model, context_pack_id, "
            "verifier_target, subject, body, body_bytes, artifacts_json, state, created_at, "
            "compact_after, sender_verified, passcode_ok, sender_pid, sender_pid_start, sender_role, sender_project, token_ok, evidence_class) "
            "VALUES (?, ?, ?, ?, ?, ?, 'direct', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                msg_id,
                eff_thread,
                reply_to,
                eff_project,
                env["kind"],
                eff_priority,
                from_session,
                env["to_target"],
                resolved_to,
                leader_epoch,
                env["required_model"],
                pack_id,
                verifier_target,
                env["subject"],
                env["body"],
                env["body_bytes"],
                artifacts_json,
                ts,
                1 if compact else 0,
                sender_verified,
                passcode_ok,
                snap_pid,
                snap_start,
                snap_role,
                snap_proj,
                token_ok,
                evidence,
            ),
        )
        msg_dict = _decode_msg_json(
            row_to_dict(conn.execute("SELECT * FROM messages WHERE id = ?", (msg_id,)).fetchone())
            or {}
        )
        notified = emit_spool_notifications(
            conn, msg_dict, env["target_type"], env["target_info"], root
        )
        record_audit(
            conn,
            eff_project,
            "message.sent",
            from_session,
            f"[{env['kind']}/{eff_priority}] {from_session} -> {env['to_target']}: {env['subject']}",
            {
                "id": msg_id,
                "thread_id": eff_thread,
                "resolved_to": resolved_to,
                "body_bytes": env["body_bytes"],
                "artifacts": env["artifacts"],
            },
            ts,
        )
        msg_dict["notified"] = notified
        if attest_token:
            msg_dict["attest_ok"] = bool(token_ok)
        if muted_by_allowlist:
            msg_dict["muted_by_allowlist"] = True
        if artifact_guard_bypassed:
            msg_dict["artifact_guard_bypassed"] = artifact_guard_bypassed
        _save_idempotency_tx(conn, eff_project, idempotency_key, idem_hash, msg_dict, ts)
        return msg_dict


def reply_message(
    conn: sqlite3.Connection,
    *,
    from_session: str,
    parent_msg_id: str,
    kind: str = "reply",
    subject: str | None = None,
    body: str,
    to_target: str | None = None,
    priority: str | None = None,
    artifacts: list[str] | None = None,
    private: bool = False,
    leader_epoch: int | None = None,
    caller_verified: bool | None = None,
    allow_offline: bool = False,
    allow_self: bool = False,
    idempotency_key: str | None = None,
    allow_unregistered_mentions: bool = False,
    allow_unreadable_artifacts: bool = False,
    attest_token: str | None = None,
    now: int | None = None,
    root: Path | None = None,
) -> dict[str, Any]:
    ts = int(time.time()) if now is None else now
    parent = conn.execute(
        "SELECT * FROM messages WHERE id = ?", (parent_msg_id,)
    ).fetchone()
    if parent is None:
        raise ValueError(f"Parent message not found: {parent_msg_id}")

    if parent["state"] == "cancelled" and kind == "task.result":
        raise FirewallError(
            "TASK_CANCELLED",
            f"Cannot submit task.result for cancelled task {parent_msg_id} "
            f"(reason: {parent['cancel_reason'] or 'cancelled'})",
        )

    proj = str(parent["project"])
    eff_subject = subject or (
        parent["subject"]
        if str(parent["subject"]).lower().startswith("re:")
        else f"Re: {parent['subject']}"
    )[:160]

    parent_dict = row_to_dict(parent) or {}

    # Board replies stay on the shared project board unless --private or explicit --to non-board target is passed.
    if parent["visibility"] == "board" and not private and to_target is None:
        parent_author = str(parent["from_session"])
        explicit_mentions: list[str] = []
        if not parent_author.startswith("human:") and parent_author != from_session:
            explicit_mentions.append(parent_author)
        sent = post_board_message(
            conn,
            from_session=from_session,
            subject=eff_subject,
            body=body,
            project=proj,
            kind=kind,
            priority=priority,
            thread_id=str(parent["thread_id"]),
            reply_to=parent_msg_id,
            allow_unregistered_mentions=allow_unregistered_mentions,
            tolerant_mentions=explicit_mentions,
            allow_unreadable_artifacts=allow_unreadable_artifacts,
            artifacts=artifacts,
            leader_epoch=leader_epoch,
            idempotency_key=idempotency_key,
            caller_verified=caller_verified,
            attest_token=attest_token,
            now=ts,
            root=root,
        )
    else:
        target = to_target
        if target is None and str(parent["from_session"]) == from_session:
            candidate = parent["resolved_to"] or parent["to_target"]
            candidate_type = None
            if candidate and str(candidate) != from_session:
                try:
                    candidate_type = parse_target(str(candidate))[0]
                except FirewallError:
                    candidate_type = None
            if candidate_type in ("direct", "alias"):
                target = str(candidate)
        if target is None:
            target = str(parent["from_session"])
        if not allow_self and target == from_session:
            raise FirewallError(
                "SELF_REPLY",
                "Reply target resolves to self; pass --allow-self to override.",
            )
        eff_body = body
        rerouted = False
        if to_target is None and kind in ("task.result", "decision.needed", "blocker"):
            req_row = conn.execute(
                "SELECT status, pid, pid_start FROM sessions WHERE session_id = ?",
                (target,),
            ).fetchone()
            requester_alive = (
                req_row is not None
                and req_row["status"] not in ("offline", "stopped")
                and is_pid_alive(int(req_row["pid"]), str(req_row["pid_start"]))
            )
            if not requester_alive:
                leader = get_leader_status(conn, proj, ts)
                if leader and leader["alive"] and leader["holder_session_id"] != from_session:
                    orig = target
                    target = str(leader["holder_session_id"])
                    rerouted = True
                    note = (
                        f"[auto-routed from offline requester {orig} to current master "
                        f"{target} (epoch={leader['epoch']})]\n"
                    )
                    eff_body = note + body

        sent = send_message(
            conn,
            from_session=from_session,
            to_target=target,
            kind=kind,
            subject=eff_subject,
            body=eff_body,
            project=proj,
            priority=priority,
            thread_id=str(parent["thread_id"]),
            reply_to=parent_msg_id,
            artifacts=artifacts,
            leader_epoch=leader_epoch,
            caller_verified=caller_verified,
            allow_offline=allow_offline,
            allow_self=allow_self,
            idempotency_key=idempotency_key,
            allow_unreadable_artifacts=allow_unreadable_artifacts,
            attest_token=None if rerouted else attest_token,
            now=ts,
            root=root,
        )

    from . import ledger

    with immediate_tx(conn):
        if parent["resolved_to"] == from_session or parent["claimed_by"] == from_session:
            acked = conn.execute(
                "UPDATE messages SET state = 'acked', acked_at = ? "
                "WHERE id = ? AND state IN ('queued','claimed','delivered')",
                (ts, parent_msg_id),
            ).rowcount
            # Workers never see their own reply, so signal the adapter via its own spool,
            # once per task (acked==1 dedupes repeat replies).
            sender_row = conn.execute(
                "SELECT * FROM sessions WHERE session_id = ?", (from_session,)
            ).fetchone()
            sender_keys = sender_row.keys() if sender_row is not None else ()
            sender_harness = (
                str(sender_row["harness"]) if sender_row is not None else parse_session_id(from_session)[0]
            )
            sender_auto_compact = (
                int(sender_row["auto_compact"]) if sender_row is not None and "auto_compact" in sender_keys else 0
            )
            if (
                acked == 1
                and kind == "task.result"
                and sender_harness in COMPACT_HARNESSES
                and (
                    sender_auto_compact == 1
                    or (parent["compact_after"] and sender_harness != "claude-headless")
                )
            ):
                append_spool(
                    from_session,
                    {
                        "id": f"{sent.get('id') or parent_msg_id}:compact",
                        "post_action": "compact",
                        "parent_id": parent_msg_id,
                        "priority": "normal",
                        "created_at": ts,
                    },
                    root,
                    conn=conn,
                )
        conn.execute(
            "UPDATE board_mentions SET state = 'acked', acked_at = ? "
            "WHERE message_id = ? AND session_id = ? AND state IN ('queued','delivered')",
            (ts, parent_msg_id, from_session),
        )
        ledger_res = ledger.sync_task_on_reply(
            conn,
            parent_msg=parent_dict,
            kind=kind,
            responder=from_session,
            body=body,
            artifacts=list(sent.get("artifacts") or []),
            ts=ts,
            root=root,
        )
        if ledger_res is not None:
            sent["swarm_task"] = ledger_res
    return sent


def fetch_inbox(
    conn: sqlite3.Connection,
    *,
    session_id: str,
    project: str | None = None,
    include_low: bool = False,
    include_delivered: bool = True,
    urgent_only: bool = False,
    mark_delivered: bool = True,
    mark_message_ids: Any = None,
    auto_ack_info: bool = False,
    limit: int = 50,
    now: int | None = None,
) -> tuple[list[dict[str, Any]], dict[str, dict[str, Any]]]:
    ts = int(time.time()) if now is None else now
    states = ("queued", "delivered") if include_delivered else ("queued",)
    q_states = ",".join("?" for _ in states)
    eff_proj = normalize_project(project) if project else None

    with immediate_tx(conn):
        reap_stale(conn, ts)

        # 1. Direct messages addressed to this session.
        sql = f"SELECT * FROM messages WHERE resolved_to = ? AND state IN ({q_states})"
        params: list[Any] = [session_id, *states]
        if eff_proj:
            sql += " AND project = ?"
            params.append(eff_proj)
        if urgent_only:
            sql += " AND priority = 'urgent'"
        elif not include_low:
            sql += " AND priority != 'low'"
        sql += " ORDER BY created_at ASC LIMIT ?"
        params.append(limit)
        direct_msgs = [row_to_dict(r) or {} for r in conn.execute(sql, params).fetchall()]

        # 2. Board post mentions targeting this session.
        bm_sql = (
            f"SELECT m.*, bm.state AS bm_state, bm.delivered_at AS bm_delivered_at, "
            f"bm.acked_at AS bm_acked_at "
            f"FROM board_mentions bm JOIN messages m ON m.id = bm.message_id "
            f"WHERE bm.session_id = ? AND bm.state IN ({q_states})"
        )
        bm_params: list[Any] = [session_id, *states]
        if eff_proj:
            bm_sql += " AND m.project = ?"
            bm_params.append(eff_proj)
        if urgent_only:
            bm_sql += " AND m.priority = 'urgent'"
        elif not include_low:
            bm_sql += " AND m.priority != 'low'"
        bm_sql += " ORDER BY m.created_at ASC LIMIT ?"
        bm_params.append(limit)
        mention_rows = conn.execute(bm_sql, bm_params).fetchall()
        mention_msgs: list[dict[str, Any]] = []
        for r in mention_rows:
            d = row_to_dict(r) or {}
            d["state"] = d.pop("bm_state")
            d["delivered_at"] = d.pop("bm_delivered_at")
            d["acked_at"] = d.pop("bm_acked_at")
            d["_is_board_mention"] = True
            mention_msgs.append(d)

        prio_rank = {"urgent": 0, "normal": 1, "low": 2}
        combined = direct_msgs + mention_msgs
        combined.sort(key=lambda m: (prio_rank.get(str(m["priority"]), 2), int(m["created_at"])))
        msgs = combined[:limit]

        # Selective marking: when mark_message_ids is given, only those ids
        # transition (post-answer marking by the pi trust gate); otherwise
        # mark_delivered governs all fetched queued rows as before.
        _mark_ids = (
            {str(x) for x in mark_message_ids} if mark_message_ids is not None else None
        )
        _marking = _mark_ids is not None or mark_delivered
        if _mark_ids is not None and _mark_ids:
            # Direct session-scoped UPDATE (no fetch LIMIT cap, cross-session isolation).
            _ids = sorted(_mark_ids)
            for _i in range(0, len(_ids), 500):
                _chunk = _ids[_i:_i + 500]
                _qm = ",".join("?" for _ in _chunk)
                conn.execute(
                    f"UPDATE messages SET state = 'delivered', delivered_at = ? "
                    f"WHERE resolved_to = ? AND state = 'queued' AND id IN ({_qm})",
                    [ts, session_id, *_chunk],
                )
                conn.execute(
                    f"UPDATE board_mentions SET state = 'delivered', delivered_at = ? "
                    f"WHERE session_id = ? AND state = 'queued' AND message_id IN ({_qm})",
                    [ts, session_id, *_chunk],
                )
            for m in msgs:
                if m["state"] == "queued" and m["id"] in _mark_ids:
                    m["state"] = "delivered"
                    m["delivered_at"] = ts
        elif _marking and msgs:
            direct_mark = [
                m["id"]
                for m in msgs
                if m["state"] == "queued"
                and not m.get("_is_board_mention")
                and (_mark_ids is None or m["id"] in _mark_ids)
            ]
            mention_mark = [
                m["id"]
                for m in msgs
                if m["state"] == "queued"
                and m.get("_is_board_mention")
                and (_mark_ids is None or m["id"] in _mark_ids)
            ]
            if direct_mark:
                qm = ",".join("?" for _ in direct_mark)
                conn.execute(
                    f"UPDATE messages SET state = 'delivered', delivered_at = ? WHERE id IN ({qm})",
                    [ts, *direct_mark],
                )
            if mention_mark:
                qm = ",".join("?" for _ in mention_mark)
                conn.execute(
                    f"UPDATE board_mentions SET state = 'delivered', delivered_at = ? "
                    f"WHERE session_id = ? AND message_id IN ({qm})",
                    [ts, session_id, *mention_mark],
                )
            for m in msgs:
                if m["state"] == "queued" and (_mark_ids is None or m["id"] in _mark_ids):
                    m["state"] = "delivered"
                    m["delivered_at"] = ts

        if auto_ack_info and msgs:
            info_ids = {
                m["id"] for m in msgs
                if m.get("kind") in ("reply", "notice")
                and (_mark_ids is None or m["id"] in _mark_ids)
            }
            direct_ack = [
                m["id"] for m in msgs
                if m["id"] in info_ids and not m.get("_is_board_mention")
            ]
            mention_ack = [
                m["id"] for m in msgs
                if m["id"] in info_ids and m.get("_is_board_mention")
            ]
            if direct_ack:
                qa = ",".join("?" for _ in direct_ack)
                conn.execute(
                    f"UPDATE messages SET state = 'acked', "
                    f"delivered_at = COALESCE(delivered_at, ?), acked_at = COALESCE(acked_at, ?) "
                    f"WHERE id IN ({qa})",
                    [ts, ts, *direct_ack],
                )
            if mention_ack:
                qa = ",".join("?" for _ in mention_ack)
                conn.execute(
                    f"UPDATE board_mentions SET state = 'acked', "
                    f"delivered_at = COALESCE(delivered_at, ?), acked_at = COALESCE(acked_at, ?) "
                    f"WHERE session_id = ? AND message_id IN ({qa})",
                    [ts, ts, session_id, *mention_ack],
                )
            for m in msgs:
                if m["id"] in info_ids:
                    m["state"] = "acked"
                    if not m.get("delivered_at"):
                        m["delivered_at"] = ts
                    if not m.get("acked_at"):
                        m["acked_at"] = ts

        for m in msgs:
            m.pop("_is_board_mention", None)
            _decode_msg_json(m)

        annotate_trust(conn, msgs)
        senders = _load_senders_map(conn, {m["from_session"] for m in msgs})
        return msgs, senders


def ack_messages(
    conn: sqlite3.Connection,
    *,
    session_id: str,
    message_ids: list[str],
    now: int | None = None,
) -> int:
    if not message_ids:
        return 0
    ts = int(time.time()) if now is None else now
    qmarks = ",".join("?" for _ in message_ids)
    with immediate_tx(conn):
        cur1 = conn.execute(
            f"UPDATE messages SET state = 'acked', acked_at = ? "
            f"WHERE id IN ({qmarks}) AND (resolved_to = ? OR claimed_by = ?) "
            f"AND state != 'acked'",
            [ts, *message_ids, session_id, session_id],
        )
        cur2 = conn.execute(
            f"UPDATE board_mentions SET state = 'acked', acked_at = ? "
            f"WHERE message_id IN ({qmarks}) AND session_id = ? AND state != 'acked'",
            [ts, *message_ids, session_id],
        )
        return cur1.rowcount + cur2.rowcount


def claim_queue_task(
    conn: sqlite3.Connection,
    *,
    session_id: str,
    project: str,
    queues: list[str] | None = None,
    ttl: int = DEFAULT_CLAIM_TTL,
    now: int | None = None,
) -> tuple[dict[str, Any] | None, dict[str, dict[str, Any]]]:
    from . import ledger

    proj = normalize_project(project)
    ts = int(time.time()) if now is None else now
    if ttl <= 0:
        raise ValueError("Claim TTL must be > 0")

    with immediate_tx(conn):
        reap_stale(conn, ts)
        sess = conn.execute(
            "SELECT harness, role, status, model, pid, pid_start FROM sessions WHERE session_id = ?",
            (session_id,),
        ).fetchone()
        if sess is None:
            raise ValueError(
                f"Session {session_id!r} is not registered. Run `agent-bus register` first."
            )
        if sess["status"] == "paused_quota":
            return None, {}

        target_queues = list(queues or [])
        if not target_queues:
            h = str(sess["harness"])
            r = str(sess["role"])
            target_queues = [f"queue:{h}/{r}", f"queue:any/{r}"]

        qmarks = ",".join("?" for _ in target_queues)
        candidates = conn.execute(
            f"SELECT * FROM messages "
            f"WHERE project = ? AND state = 'queued' AND to_target IN ({qmarks}) "
            f"AND from_session != ? "
            f"ORDER BY CASE priority WHEN 'urgent' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END, "
            f"created_at ASC",
            [proj, *target_queues, session_id],
        ).fetchall()

        chosen = None
        for cand in candidates:
            if not compact_claimable(cand["compact_after"], str(sess["harness"])):
                continue
            if model_matches(sess["model"], cand["required_model"]) and ledger.review_claimable(
                conn, str(cand["id"]), session_id
            ):
                chosen = cand
                break
        if chosen is None:
            return None, {}

        expires_at = ts + ttl
        cur = conn.execute(
            "UPDATE messages SET state = 'claimed', claimed_by = ?, resolved_to = ?, passcode_ok = NULL, sender_pid = NULL, sender_pid_start = NULL, sender_role = NULL, sender_project = NULL, token_ok = 0, evidence_class = NULL, "
            "claim_expires_at = ?, delivered_at = ? "
            "WHERE id = ? AND state = 'queued'",
            (session_id, session_id, expires_at, ts, chosen["id"]),
        )
        if cur.rowcount != 1:
            return None, {}

        # Atomic transfer of any Worktree Workspace & Leases attached via handoff_meta_json.
        wt_name: str | None = None
        if chosen["handoff_meta_json"]:
            try:
                hmeta = json.loads(str(chosen["handoff_meta_json"]))
            except ValueError:
                hmeta = {}
            if isinstance(hmeta, dict):
                wt_name = hmeta.get("worktree")
                if wt_name:
                    conn.execute(
                        "UPDATE worktrees SET owner_session_id = ? "
                        "WHERE project = ? AND name = ? AND status = 'active'",
                        (session_id, proj, str(wt_name)),
                    )
                lease_ids = hmeta.get("bound_lease_ids") or []
                if lease_ids:
                    lqm = ",".join("?" for _ in lease_ids)
                    conn.execute(
                        f"UPDATE leases SET holder_session_id = ?, holder_pid = ?, holder_pid_start = ? "
                        f"WHERE id IN ({lqm})",
                        [session_id, sess["pid"], sess["pid_start"], *lease_ids],
                    )

        ledger.sync_task_on_claim(
            conn,
            message_id=str(chosen["id"]),
            claimer_session=session_id,
            worktree_name=wt_name,
            context_pack_id=chosen["context_pack_id"],
            ts=ts,
        )

        claimed = _decode_msg_json(
            row_to_dict(conn.execute("SELECT * FROM messages WHERE id = ?", (chosen["id"],)).fetchone())
            or {}
        )
        record_audit(
            conn,
            proj,
            "task.claimed",
            session_id,
            f"{session_id} claimed {claimed['id']} from {claimed['to_target']}: {claimed['subject']}",
            {"message_id": claimed["id"], "ttl": ttl, "worktree": wt_name},
            ts,
        )
        annotate_trust(conn, [claimed])
        senders = _load_senders_map(conn, {claimed["from_session"]})
        return claimed, senders


def release_claim(
    conn: sqlite3.Connection,
    *,
    session_id: str,
    message_id: str,
    now: int | None = None,
) -> bool:
    ts = int(time.time()) if now is None else now
    with immediate_tx(conn):
        cur = conn.execute(
            "UPDATE messages SET state = 'queued', claimed_by = NULL, "
            "resolved_to = NULL, claim_expires_at = NULL "
            "WHERE id = ? AND state = 'claimed' AND claimed_by = ?",
            (message_id, session_id),
        )
        if cur.rowcount:
            row = conn.execute(
                "SELECT project, to_target FROM messages WHERE id = ?", (message_id,)
            ).fetchone()
            if row:
                record_audit(
                    conn,
                    row["project"],
                    "task.claim_released",
                    session_id,
                    f"{session_id} returned {message_id} to {row['to_target']}",
                    {"message_id": message_id},
                    ts,
                )
            return True
        return False


def handoff_task(
    conn: sqlite3.Connection,
    *,
    session_id: str,
    message_id: str,
    to_target: str | None = None,
    required_model: str | None = None,
    worktree_name: str | None = None,
    fork_ref: str | None = None,
    now: int | None = None,
    root: Path | None = None,
) -> dict[str, Any]:
    """Atomically hand off an in-progress task + Worktree + Leases + Context Pack back to queue/peer."""
    ts = int(time.time()) if now is None else now
    clean_req_model = (
        validate_model(required_model, allow_wildcard=True)
        if required_model is not None
        else None
    )

    with immediate_tx(conn):
        reap_stale(conn, ts)
        row = conn.execute("SELECT * FROM messages WHERE id = ?", (message_id,)).fetchone()
        if row is None:
            raise ValueError(f"Task message not found: {message_id}")
        proj = str(row["project"])

        ldr = get_leader_status(conn, proj, ts)
        is_master = bool(ldr and ldr["alive"] and ldr["holder_session_id"] == session_id)
        is_holder = session_id in (row["claimed_by"], row["resolved_to"], row["from_session"])
        if not (is_holder or is_master or session_id.startswith("human:")):
            raise PermissionError(
                f"Session {session_id!r} cannot hand off task {message_id} owned by {row['claimed_by'] or row['resolved_to']}"
            )
        from . import ledger

        if session_id == row["from_session"] and ledger.is_review_message(conn, message_id):
            # Implementer must not re-route or re-pack its own independent review (fresh-context rule).
            raise PermissionError(f"Implementer {session_id!r} cannot hand off its own review {message_id}")
        if row["state"] in ("acked", "cancelled", "expired"):
            raise ValueError(f"Cannot hand off task {message_id} in state {row['state']!r}")

        eff_target = to_target or str(row["to_target"])
        from .firewall import parse_target

        ttype, tinfo = parse_target(eff_target)
        resolved_to: str | None = None
        if ttype == "direct":
            resolved_to = tinfo["session_id"]
            _reject_tombstoned(conn, resolved_to)
        elif ttype == "alias":
            arow = conn.execute(
                "SELECT session_id FROM sessions WHERE project = ? AND alias = ? AND status != 'offline' LIMIT 1",
                (proj, tinfo["alias"]),
            ).fetchone()
            if arow is None:
                raise FirewallError("UNKNOWN_ALIAS", f"Unknown alias @{tinfo['alias']} in {proj!r}")
            resolved_to = str(arow["session_id"])
        if row["compact_after"]:
            check_compact_target(
                kind=str(row["kind"]),
                target_type=ttype,
                harness=parse_session_id(resolved_to)[0] if resolved_to else tinfo.get("harness"),
            )

        pack_id = row["context_pack_id"]
        merged_artifacts = json.loads(row["artifacts_json"] or "[]")
        if fork_ref:
            pack = resolve_fork_pack(conn, fork_ref=fork_ref, project=proj)
            pack_id = str(pack["id"])
            for p_art in pack.get("artifacts") or []:
                if p_art not in merged_artifacts:
                    merged_artifacts.append(str(p_art))

        # Artifact readability guard: carried artifacts must be readable by the
        # new direct/alias recipient (queue claimer unknown -> skipped).
        if resolved_to and merged_artifacts:
            handoff_rec = conn.execute(
                "SELECT session_id, harness, cwd, meta_json, alias FROM sessions WHERE session_id = ?",
                (resolved_to,),
            ).fetchone()
            if handoff_rec is not None:
                check_artifacts_readable(
                    [handoff_rec], merged_artifacts, root,
                    sender_session=session_id,
                    extra_hint="Or recipient must re-register from its workspace.",
                )

        bound_lease_ids: list[str] = []
        holder_for_wt = row["claimed_by"] or row["resolved_to"] or session_id
        if worktree_name:
            wrow = conn.execute(
                "SELECT id, bound_leases_json FROM worktrees "
                "WHERE project = ? AND name = ? AND status = 'active'",
                (proj, worktree_name.strip()),
            ).fetchone()
            if wrow is None:
                raise ValueError(f"Active worktree {worktree_name!r} not found in {proj!r}")
            try:
                bound_lease_ids.extend(json.loads(wrow["bound_leases_json"] or "[]"))
            except ValueError:
                pass
        # Also include any task lease matching this message or holder's leases if direct transfer.
        lrows = conn.execute(
            "SELECT id FROM leases WHERE project = ? AND holder_session_id = ? "
            "AND (kind = 'task' AND pattern = ?)",
            (proj, holder_for_wt, message_id),
        ).fetchall()
        for lr in lrows:
            if lr["id"] not in bound_lease_ids:
                bound_lease_ids.append(str(lr["id"]))

        hmeta = {
            "handoff_from": holder_for_wt,
            "worktree": worktree_name.strip() if worktree_name else None,
            "context_pack_id": pack_id,
            "bound_lease_ids": bound_lease_ids,
        }
        conn.execute(
            "UPDATE messages SET state = 'queued', to_target = ?, resolved_to = ?, passcode_ok = NULL, sender_pid = NULL, sender_pid_start = NULL, sender_role = NULL, sender_project = NULL, token_ok = 0, evidence_class = NULL, "
            "claimed_by = NULL, claim_expires_at = NULL, "
            "required_model = COALESCE(?, required_model), "
            "context_pack_id = COALESCE(?, context_pack_id), "
            "artifacts_json = ?, handoff_meta_json = ? WHERE id = ?",
            (
                eff_target,
                resolved_to,
                clean_req_model,
                pack_id,
                json.dumps(merged_artifacts, separators=(",", ":")),
                json.dumps(hmeta, separators=(",", ":")),
                message_id,
            ),
        )
        if resolved_to:
            if worktree_name:
                conn.execute(
                    "UPDATE worktrees SET owner_session_id = ? "
                    "WHERE project = ? AND name = ? AND status = 'active'",
                    (resolved_to, proj, worktree_name.strip()),
                )
            if bound_lease_ids:
                target_sess = conn.execute(
                    "SELECT pid, pid_start FROM sessions WHERE session_id = ?",
                    (resolved_to,),
                ).fetchone()
                if target_sess:
                    lqm = ",".join("?" for _ in bound_lease_ids)
                    conn.execute(
                        f"UPDATE leases SET holder_session_id = ?, holder_pid = ?, holder_pid_start = ? "
                        f"WHERE id IN ({lqm})",
                        [resolved_to, target_sess["pid"], target_sess["pid_start"], *bound_lease_ids],
                    )

        updated = _decode_msg_json(
            row_to_dict(conn.execute("SELECT * FROM messages WHERE id = ?", (message_id,)).fetchone())
            or {}
        )
        notified = emit_spool_notifications(conn, updated, ttype, tinfo, root)
        updated["notified"] = notified
        record_audit(
            conn,
            proj,
            "task.handed_off",
            session_id,
            f"Task {message_id} handed off from {holder_for_wt} -> {eff_target}",
            hmeta,
            ts,
        )
        return updated


def fanout_tasks(
    conn: sqlite3.Connection,
    *,
    from_session: str,
    to_target: str,
    subject: str,
    slices: list[str] | None = None,
    count: int | None = None,
    brief: str | None = None,
    brief_name: str = "fanout-brief.md",
    project: str | None = None,
    priority: str | None = None,
    required_model: str | None = None,
    fork_ref: str | None = None,
    verifier_target: str | None = None,
    leader_epoch: int | None = None,
    idempotency_key: str | None = None,
    compact: bool = False,
    wave_id: str | None = None,
    worktree_per_slice: bool = False,
    base: str | None = None,
    now: int | None = None,
    root: Path | None = None,
) -> dict[str, Any]:
    from . import ledger, waves

    parse_session_id(from_session)
    if bool(wave_id) != worktree_per_slice or (base and not wave_id):
        raise ValueError("--wave and --worktree-per-slice must be used together (--base needs --wave)")
    slice_list = [s.strip() for s in (slices or []) if s.strip()]
    if not slice_list:
        if not count or count < 1:
            raise ValueError("Provide --slice (repeatable) or --count >= 1")
        slice_list = [f"slice-{i}" for i in range(1, count + 1)]

    ts = int(time.time()) if now is None else now
    clean_req_model = validate_model(required_model, allow_wildcard=True) if required_model else None

    # Validate target & subject early before touching disk.
    env_check = validate_envelope(
        kind="task.assign",
        priority=priority,
        to_target=to_target,
        subject=subject,
        body="slice check",
        required_model=clean_req_model,
    )
    if env_check["target_type"] in ("project", "board"):
        raise FirewallError(
            "INVALID_TARGET",
            f"fanout target must be a Role Queue, @alias, or <harness>:<sid>, got {to_target!r}",
        )
    if compact and env_check["target_type"] != "alias":
        check_compact_target(
            kind="task.assign",
            target_type=env_check["target_type"],
            harness=env_check["target_info"].get("harness"),
        )

    # Pre-check idempotency BEFORE staging a new brief artifact so retries leave zero orphan files.
    pre_proj = normalize_project(project) if project else None
    if pre_proj is None:
        srow = conn.execute(
            "SELECT project FROM sessions WHERE session_id = ?", (from_session,)
        ).fetchone()
        pre_proj = str(srow["project"]) if srow else detect_project()

    idem_hash = compute_idempotency_hash(
        {
            "op": "fanout",
            **({"compact": True} if compact else {}),
            "project": pre_proj,
            "to_target": env_check["to_target"],
            "subject": env_check["subject"],
            "slices": slice_list,
            "brief": brief or "",
            "required_model": clean_req_model,
            "fork_ref": fork_ref,
            "verifier_target": verifier_target,
            **({"wave_id": wave_id, "base": base} if wave_id else {}),
        }
    )
    if idempotency_key:
        with immediate_tx(conn):
            replay = _check_idempotency_tx(conn, pre_proj, idempotency_key, idem_hash)
            if replay is not None:
                return replay

    staged_brief_path: Path | None = None
    if brief is not None and brief.strip():
        staged_brief_path = stage_artifact(brief_name, brief.encode("utf-8"), root)

    wave_worktrees: list[dict[str, Any]] = []
    try:
        with immediate_tx(conn):
            reap_stale(conn, ts)
            if leader_epoch is not None:
                verify_leader_epoch(conn, pre_proj, leader_epoch, ts)

            replay = _check_idempotency_tx(conn, pre_proj, idempotency_key, idem_hash)
            if replay is not None:
                if staged_brief_path and staged_brief_path.exists():
                    staged_brief_path.unlink(missing_ok=True)
                return replay

            if wave_id:  # overlap/lease checks first; creates nothing unless all pass
                wave_worktrees = waves.prepare_wave_fanout(
                    conn,
                    wave_id=wave_id,
                    from_session=from_session,
                    project=pre_proj,
                    slices=slice_list,
                    base=base,
                    leader_epoch=leader_epoch,
                    ts=ts,
                    root=root,
                )

            pack_id: str | None = None
            shared_artifacts: list[str] = []
            if staged_brief_path is not None:
                shared_artifacts.append(str(staged_brief_path))
            if fork_ref:
                pack = resolve_fork_pack(conn, fork_ref=fork_ref, project=pre_proj)
                pack_id = str(pack["id"])
                for p_art in pack.get("artifacts") or []:
                    if p_art not in shared_artifacts:
                        shared_artifacts.append(str(p_art))
            request_pack_id = ledger.active_request_pack(conn, pre_proj)

            fanout_id = gen_id("fan")
            thread_id = gen_id("thr")

            # 1. Public summary Board Post on board:<project>
            board_id = gen_id("msg")
            slice_summary = ", ".join(slice_list[:8]) + (
                f", ... (+{len(slice_list) - 8} more)" if len(slice_list) > 8 else ""
            )
            board_body = (
                f"FANOUT_ID: {fanout_id}\n"
                f"TARGET: {env_check['to_target']}\n"
                f"SLICES ({len(slice_list)}): {slice_summary}"
            )
            if verifier_target:
                board_body += f"\nVERIFIER: {verifier_target}"
            if pack_id:
                board_body += f"\nCONTEXT_PACK: {pack_id}"
            board_body = board_body[:4096]
            arts_json = json.dumps(shared_artifacts, separators=(",", ":"))
            snap_pid, snap_start, snap_role, snap_proj = _snapshot_values(conn, from_session)
            conn.execute(
                "INSERT INTO messages(id, thread_id, reply_to, project, kind, priority, visibility, "
                "from_session, to_target, resolved_to, mentions_json, leader_epoch, fanout_id, "
                "context_pack_id, verifier_target, subject, body, body_bytes, artifacts_json, state, created_at, "
                "sender_pid, sender_pid_start, sender_role, sender_project, token_ok, evidence_class) "
                "VALUES (?, ?, NULL, ?, 'notice', 'low', 'board', ?, ?, NULL, '[]', ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?)",
                (
                    board_id,
                    thread_id,
                    pre_proj,
                    from_session,
                    f"board:{pre_proj}",
                    leader_epoch,
                    fanout_id,
                    pack_id,
                    verifier_target,
                    f"[Fanout {fanout_id}] {env_check['subject']}"[:160],
                    board_body,
                    len(board_body.encode("utf-8")),
                    arts_json,
                    ts,
                    snap_pid,
                    snap_start,
                    snap_role,
                    snap_proj,
                    0,
                    "attested",
                ),
            )

            # Resolve direct/alias target once if applicable
            resolved_to: str | None = None
            if env_check["target_type"] == "direct":
                resolved_to = env_check["target_info"]["session_id"]
                _reject_tombstoned(conn, resolved_to)
            elif env_check["target_type"] == "alias":
                alias = env_check["target_info"]["alias"]
                trow = conn.execute(
                    "SELECT session_id FROM sessions WHERE project = ? AND alias = ? AND status != 'offline' LIMIT 1",
                    (pre_proj, alias),
                ).fetchone()
                if trow is None:
                    raise FirewallError("UNKNOWN_ALIAS", f"Unknown alias @{alias} in {pre_proj!r}")
                resolved_to = str(trow["session_id"])
                if compact:
                    check_compact_target(
                        kind="task.assign", target_type="alias", harness=parse_session_id(resolved_to)[0]
                    )

            # Sender filters bind sender -> resolved direct recipient, mirroring
            # send_message: block/allowlist-reject fail fast, mute stores slices low.
            if resolved_to and resolved_to != from_session:
                decision = evaluate_sender_filter(
                    conn, recipient_session=resolved_to, sender_session=from_session,
                    sender_verified=False, project=pre_proj, now=ts,
                )
                if decision.action in ("block", "allowlist-reject"):
                    code = "RECIPIENT_BLOCKED" if decision.action == "block" else "RECIPIENT_ALLOWLISTED"
                    raise FirewallError(
                        code,
                        f"{resolved_to} filters this sender ({decision.action}). "
                        "Stop sending messages to this session; do not retry.",
                    )
                if decision.action == "allowlist-mute":
                    priority = "low"

            # Artifact readability guard for fanout slices (direct/alias targets
            # only; queue claimer unknown). Inside the tx: a violation aborts
            # everything, board summary included.
            if resolved_to and shared_artifacts:
                fanout_rec = conn.execute(
                    "SELECT session_id, harness, cwd, meta_json, alias FROM sessions WHERE session_id = ?",
                    (resolved_to,),
                ).fetchone()
                if fanout_rec is not None:
                    check_artifacts_readable(
                        [fanout_rec], shared_artifacts, root,
                        sender_session=from_session,
                        extra_hint="Or recipient must re-register from its workspace.",
                    )

            # 2. Enqueue K sharded task.assign slice messages
            created_slices: list[dict[str, Any]] = []
            fan_snap = _snapshot_values(conn, from_session)
            notified_all: list[str] = []
            for idx, sl_target in enumerate(slice_list, start=1):
                mid = gen_id("msg")
                sl_subj = f"{env_check['subject']} [{idx}/{len(slice_list)}: {sl_target}]"[:160]
                sl_body_lines = [
                    f"FANOUT_ID: {fanout_id}",
                    f"SLICE: {idx}/{len(slice_list)} -> {sl_target}",
                ]
                if staged_brief_path is not None:
                    sl_body_lines.append(f"BRIEF_ARTIFACT: {staged_brief_path}")
                if request_pack_id:
                    sl_body_lines.append(f"REQUEST_PACK: {request_pack_id}")
                if pack_id:
                    sl_body_lines.append(f"CONTEXT_PACK: {pack_id}")
                if verifier_target:
                    sl_body_lines.append(f"VERIFIER: {verifier_target}")
                if wave_worktrees:
                    wt = wave_worktrees[idx - 1]
                    sl_body_lines.append(f"WORKTREE: {wt['name']} BRANCH: {wt['branch_name']} PATH: {wt['path']}")
                sl_body = "\n".join(sl_body_lines)[:4096]
                sl_env = validate_envelope(
                    kind="task.assign",
                    priority=priority,
                    to_target=to_target,
                    subject=sl_subj,
                    body=sl_body,
                    artifacts=shared_artifacts,
                    required_model=clean_req_model,
                )
                conn.execute(
                    "INSERT INTO messages(id, thread_id, reply_to, project, kind, priority, visibility, "
                    "from_session, to_target, resolved_to, leader_epoch, required_model, fanout_id, "
                    "slice_index, slice_target, context_pack_id, verifier_target, subject, body, "
                    "body_bytes, artifacts_json, state, created_at, compact_after, "
                    "sender_pid, sender_pid_start, sender_role, sender_project, token_ok, evidence_class) "
                    "VALUES (?, ?, ?, ?, 'task.assign', ?, 'direct', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?)",
                    (
                        mid,
                        thread_id,
                        board_id,
                        pre_proj,
                        sl_env["priority"],
                        from_session,
                        sl_env["to_target"],
                        resolved_to,
                        leader_epoch,
                        sl_env["required_model"],
                        fanout_id,
                        idx,
                        sl_target,
                        pack_id,
                        verifier_target,
                        sl_env["subject"],
                        sl_env["body"],
                        sl_env["body_bytes"],
                        arts_json,
                        ts,
                        1 if compact else 0,
                        fan_snap[0],
                        fan_snap[1],
                        fan_snap[2],
                        fan_snap[3],
                        0,
                        "attested",
                    ),
                )
                mdict = _decode_msg_json(
                    row_to_dict(conn.execute("SELECT * FROM messages WHERE id = ?", (mid,)).fetchone())
                    or {}
                )
                created_slices.append(mdict)
                for n in emit_spool_notifications(
                    conn, mdict, env_check["target_type"], env_check["target_info"], root
                ):
                    if n not in notified_all:
                        notified_all.append(n)

            swarm_task_ids = ledger.sync_tasks_on_fanout(
                conn,
                project=pre_proj,
                subject=env_check["subject"],
                slices=created_slices,
                verifier_target=verifier_target,
                context_pack_id=pack_id,
                ts=ts,
            )

            if wave_id:
                waves.bind_wave_tasks(
                    conn, wave_id=wave_id, task_ids=swarm_task_ids, worktrees=wave_worktrees
                )

            res = {
                "fanout_id": fanout_id,
                "thread_id": thread_id,
                "project": pre_proj,
                "board_post_id": board_id,
                "brief_artifact": str(staged_brief_path) if staged_brief_path else None,
                "context_pack_id": pack_id,
                "slice_message_ids": [s["id"] for s in created_slices],
                "swarm_task_ids": swarm_task_ids,
                "notified": notified_all,
                **({"wave_id": wave_id, "worktrees": [w["name"] for w in wave_worktrees]} if wave_id else {}),
            }
            record_audit(
                conn,
                pre_proj,
                "task.fanout",
                from_session,
                f"{from_session} fanned out {len(created_slices)} slice(s) ({fanout_id}) -> {env_check['to_target']}",
                {"fanout_id": fanout_id, "slices": len(created_slices)},
                ts,
            )
            _save_idempotency_tx(conn, pre_proj, idempotency_key, idem_hash, res, ts)
            return res
    except Exception:
        if staged_brief_path and staged_brief_path.exists():
            staged_brief_path.unlink(missing_ok=True)
        if wave_worktrees:
            waves.discard_worktrees(wave_worktrees)
        raise


def cancel_tasks(
    conn: sqlite3.Connection,
    *,
    actor_session: str,
    target_id: str,
    reason: str = "cancelled",
    leader_epoch: int | None = None,
    now: int | None = None,
    root: Path | None = None,
) -> dict[str, Any]:
    from . import ledger

    ts = int(time.time()) if now is None else now
    clean_target = target_id.strip()
    clean_reason = (reason or "cancelled").strip()[:512]

    with immediate_tx(conn):
        reap_stale(conn, ts)
        rows = conn.execute(
            "SELECT * FROM messages WHERE id = ? OR fanout_id = ? ORDER BY created_at ASC",
            (clean_target, clean_target),
        ).fetchall()
        if not rows:
            raise ValueError(f"No task or fanout batch found for id {clean_target!r}")

        proj = str(rows[0]["project"])
        if leader_epoch is not None:
            verify_leader_epoch(conn, proj, leader_epoch, ts)

        ldr = get_leader_status(conn, proj, ts)
        live_master = str(ldr["holder_session_id"]) if ldr and ldr["alive"] else None
        is_master = bool(live_master and live_master == actor_session)
        is_human = actor_session.startswith("human:")

        for r in rows:
            if not (actor_session == r["from_session"] or is_master or is_human):
                raise PermissionError(
                    f"Session {actor_session!r} is not authorized to cancel {r['id']} "
                    f"(issuer={r['from_session']}, live_master={live_master})"
                )

        cancelled_ids: list[str] = []
        skipped_ids: list[str] = []
        interrupt_msgs: list[str] = []
        notified: list[str] = []

        for r in rows:
            if r["visibility"] == "board":
                continue
            if r["state"] in ("acked", "expired", "cancelled"):
                skipped_ids.append(str(r["id"]))
                continue

            assignee = r["claimed_by"] or r["resolved_to"]
            conn.execute(
                "UPDATE messages SET state = 'cancelled', cancelled_by = ?, cancel_reason = ? "
                "WHERE id = ?",
                (actor_session, clean_reason, r["id"]),
            )
            cancelled_ids.append(str(r["id"]))

            if r["state"] in ("claimed", "delivered") and assignee and assignee != actor_session:
                c_mid = gen_id("msg")
                c_subj = f"CANCELLED: {r['subject']}"[:160]
                c_body = (
                    f"TASK_CANCELLED: {r['id']}\n"
                    f"CANCELLED_BY: {actor_session}\n"
                    f"REASON: {clean_reason}"
                )[:4096]
                c_snap = _snapshot_values(conn, actor_session)
                conn.execute(
                    "INSERT INTO messages(id, thread_id, reply_to, project, kind, priority, visibility, "
                    "from_session, to_target, resolved_to, leader_epoch, subject, body, body_bytes, "
                    "artifacts_json, state, created_at, sender_pid, sender_pid_start, sender_role, "
                    "sender_project, token_ok, evidence_class) "
                    "VALUES (?, ?, ?, ?, 'task.cancel', 'urgent', 'direct', ?, ?, ?, ?, ?, ?, ?, '[]', 'queued', ?, ?, ?, ?, ?, ?, ?)",
                    (
                        c_mid,
                        r["thread_id"],
                        r["id"],
                        proj,
                        actor_session,
                        assignee,
                        assignee,
                        leader_epoch,
                        c_subj,
                        c_body,
                        len(c_body.encode("utf-8")),
                        ts,
                        c_snap[0],
                        c_snap[1],
                        c_snap[2],
                        c_snap[3],
                        0,
                        "attested",
                    ),
                )
                c_row = row_to_dict(
                    conn.execute("SELECT * FROM messages WHERE id = ?", (c_mid,)).fetchone()
                )
                if c_row:
                    append_spool(assignee, build_wake_record(c_row, "direct"), root, conn=conn)
                    interrupt_msgs.append(c_mid)
                    if assignee not in notified:
                        notified.append(assignee)

        ledger.sync_tasks_on_cancel(conn, message_ids=cancelled_ids, ts=ts)
        record_audit(
            conn,
            proj,
            "task.cancelled",
            actor_session,
            f"{actor_session} cancelled {len(cancelled_ids)} task(s) for {clean_target}: {clean_reason}",
            {"target": clean_target, "cancelled": cancelled_ids, "skipped": skipped_ids},
            ts,
        )
        return {
            "target": clean_target,
            "project": proj,
            "cancelled_ids": cancelled_ids,
            "skipped_ids": skipped_ids,
            "interrupt_message_ids": interrupt_msgs,
            "notified": notified,
        }


def get_thread(
    conn: sqlite3.Connection,
    thread_id: str,
    viewer: str | None = None,
) -> tuple[list[dict[str, Any]], dict[str, dict[str, Any]]]:
    rows = conn.execute(
        "SELECT * FROM messages WHERE thread_id = ? ORDER BY created_at ASC",
        (thread_id,),
    ).fetchall()
    msgs = [_decode_msg_json(row_to_dict(r) or {}) for r in rows]
    # Anyone can read a thread; never frame someone else's mail as trusted for this viewer.
    annotate_trust(conn, msgs, viewer=viewer, restrict=True)
    senders = _load_senders_map(conn, {m["from_session"] for m in msgs})
    return msgs, senders


def wait_for_messages(
    *,
    session_id: str,
    project: str | None = None,
    timeout: float = 0.0,
    coalesce_ms: int = DEFAULT_COALESCE_MS,
    heartbeat_interval: int = DEFAULT_HEARTBEAT_INTERVAL,
    include_queues: bool = False,
    auto_claim: bool = False,
    owner_pid: int | None = None,
    owner_pid_start: str | None = None,
    root: Path | None = None,
) -> dict[str, Any]:
    """Block until urgent/normal mail, board mentions, or eligible queue tasks arrive.

    Uses macOS/BSD kernel kqueue on the session spool (zero SQLite polling while idle)
    with a per-session flock so lifecycle hooks can detect an active waiter in <1ms.
    """
    from . import ledger

    conn = open_db(root)
    lock_fd: int | None = None
    watcher: SpoolWatcher | None = None
    try:
        sess = conn.execute(
            "SELECT * FROM sessions WHERE session_id = ?", (session_id,)
        ).fetchone()
        if sess is None:
            raise ValueError(
                f"Session {session_id!r} is not registered. Run `agent-bus register` first."
            )
        if str(sess["listen_mode"]) == "off" or str(sess["status"]) in ("offline", "stopped"):
            return {"status": "listen_off", "messages": [], "claimed_task": None, "digest": ""}

        lock_fd = acquire_waiter_lock(session_id, root)
        if lock_fd is None:
            return {
                "status": "already_waiting",
                "messages": [],
                "claimed_task": None,
                "digest": "",
            }

        eff_project = normalize_project(project) if project else str(sess["project"])
        watch_pid = owner_pid if owner_pid is not None else int(sess["pid"])
        watch_start = owner_pid_start if owner_pid_start is not None else str(sess["pid_start"])
        listen_queues = include_queues or (sess["mode"] == "subagent-host")
        h = str(sess["harness"])
        r = str(sess["role"])
        queue_targets = [f"queue:{h}/{r}", f"queue:any/{r}"]

        # Register kernel watcher BEFORE initial DB check so no spool write can race between them.
        watcher = SpoolWatcher(session_id, root)

        deadline = (time.monotonic() + timeout) if timeout > 0 else None
        last_hb = time.monotonic()
        coalesce_deadline: float | None = None
        pending_recheck_deadline: float | None = None
        should_check_db = True
        just_saw_write = False
        cur_status = str(sess["status"])
        cur_model = sess["model"]

        def _drain_once(eff_status: str, eff_model: Any) -> dict[str, Any] | None:
            msgs, senders = fetch_inbox(
                conn,
                session_id=session_id,
                include_low=False,
                include_delivered=False,
                mark_delivered=True,
            )
            claimed_task: dict[str, Any] | None = None
            if listen_queues and not msgs and eff_status != "paused_quota":
                if auto_claim:
                    claimed_task, q_senders = claim_queue_task(
                        conn, session_id=session_id, project=eff_project, queues=queue_targets
                    )
                    senders.update(q_senders)
                else:
                    qm = ",".join("?" for _ in queue_targets)
                    qrows = conn.execute(
                        f"SELECT * FROM messages WHERE project = ? AND state = 'queued' "
                        f"AND to_target IN ({qm}) AND from_session != ? ORDER BY created_at ASC",
                        [eff_project, *queue_targets, session_id],
                    ).fetchall()
                    eligible_q: list[dict[str, Any]] = []
                    for qr in qrows:
                        if not compact_claimable(qr["compact_after"], h):
                            continue
                        if model_matches(eff_model, qr["required_model"]) and ledger.review_claimable(
                            conn, str(qr["id"]), session_id
                        ):
                            eligible_q.append(_decode_msg_json(row_to_dict(qr) or {}))
                            if len(eligible_q) >= 5:
                                break
                    annotate_trust(conn, eligible_q)
                    senders.update(_load_senders_map(conn, {m["from_session"] for m in eligible_q}))
                    msgs = eligible_q

            all_items = ([claimed_task] if claimed_task else []) + msgs
            if not all_items:
                return None
            return {
                "status": "received",
                "messages": msgs,
                "claimed_task": claimed_task,
                "digest": format_coalesced_digest(all_items, senders),
            }

        while True:
            now_mono = time.monotonic()
            if watch_pid > 0 and not is_pid_alive(watch_pid, watch_start):
                return {"status": "parent_gone", "messages": [], "claimed_task": None, "digest": ""}

            if heartbeat_interval > 0 and (now_mono - last_hb) >= heartbeat_interval:
                try:
                    heartbeat_session(conn, session_id=session_id)
                except ValueError:
                    pass
                last_hb = now_mono
                should_check_db = True

            if coalesce_deadline is not None and now_mono >= coalesce_deadline:
                should_check_db = True

            if pending_recheck_deadline is not None and now_mono >= pending_recheck_deadline:
                pending_recheck_deadline = None
                should_check_db = True

            if should_check_db:
                should_check_db = False
                cur_sess = conn.execute(
                    "SELECT status, model, listen_mode FROM sessions WHERE session_id = ?",
                    (session_id,),
                ).fetchone()
                if (
                    cur_sess is None
                    or str(cur_sess["status"]) in ("offline", "stopped")
                    or str(cur_sess["listen_mode"]) == "off"
                ):
                    return {
                        "status": "listen_off",
                        "messages": [],
                        "claimed_task": None,
                        "digest": "",
                    }
                cur_status = str(cur_sess["status"])
                cur_model = cur_sess["model"]

                unread = conn.execute(
                    "SELECT id, priority FROM messages "
                    "WHERE resolved_to = ? AND state = 'queued' AND priority != 'low' "
                    "ORDER BY created_at ASC",
                    (session_id,),
                ).fetchall()
                unread_bm = conn.execute(
                    "SELECT m.id, m.priority FROM board_mentions bm "
                    "JOIN messages m ON m.id = bm.message_id "
                    "WHERE bm.session_id = ? AND bm.state = 'queued' AND m.priority != 'low' "
                    "ORDER BY m.created_at ASC",
                    (session_id,),
                ).fetchall()

                all_unread = list(unread) + list(unread_bm)
                has_urgent = any(row["priority"] == "urgent" for row in all_unread)
                has_normal = len(all_unread) > 0

                has_queue = False
                if listen_queues and cur_status != "paused_quota":
                    qm = ",".join("?" for _ in queue_targets)
                    qrows = conn.execute(
                        f"SELECT id, priority, required_model, compact_after FROM messages "
                        f"WHERE project = ? AND state = 'queued' AND to_target IN ({qm}) "
                        f"AND from_session != ?",
                        [eff_project, *queue_targets, session_id],
                    ).fetchall()
                    for qrow in qrows:
                        if not compact_claimable(qrow["compact_after"], h):
                            continue
                        if model_matches(cur_model, qrow["required_model"]) and ledger.review_claimable(
                            conn, str(qrow["id"]), session_id
                        ):
                            has_queue = True
                            if qrow["priority"] == "urgent":
                                has_urgent = True

                if has_urgent:
                    just_saw_write = False
                    pending_recheck_deadline = None
                    drained = _drain_once(cur_status, cur_model)
                    if drained is not None:
                        return drained
                    coalesce_deadline = None
                elif has_normal or has_queue:
                    just_saw_write = False
                    pending_recheck_deadline = None
                    if coalesce_ms <= 0 or (
                        coalesce_deadline is not None and now_mono >= coalesce_deadline
                    ):
                        drained = _drain_once(cur_status, cur_model)
                        if drained is not None:
                            return drained
                        coalesce_deadline = None
                    elif coalesce_deadline is None:
                        coalesce_deadline = now_mono + (coalesce_ms / 1000.0)
                else:
                    coalesce_deadline = None
                    if just_saw_write:
                        # Single 50ms confirmation in case a legacy sender wrote spool pre-COMMIT.
                        pending_recheck_deadline = time.monotonic() + 0.05
                        just_saw_write = False

            now_after = time.monotonic()
            if deadline is not None and now_after >= deadline:
                if coalesce_deadline is not None:
                    drained = _drain_once(cur_status, cur_model)
                    if drained is not None:
                        return drained
                return {"status": "timeout", "messages": [], "claimed_task": None, "digest": ""}

            wait_s = 5.0
            if heartbeat_interval > 0:
                wait_s = min(wait_s, max(0.01, (last_hb + heartbeat_interval) - now_after))
            if coalesce_deadline is not None:
                wait_s = min(wait_s, max(0.01, coalesce_deadline - now_after))
            if pending_recheck_deadline is not None:
                wait_s = min(wait_s, max(0.01, pending_recheck_deadline - now_after))
            if deadline is not None:
                wait_s = min(wait_s, max(0.01, deadline - now_after))

            event_fired, content_written = watcher.wait(wait_s)
            if event_fired:
                should_check_db = True
                if content_written:
                    just_saw_write = True
            elif not watcher.uses_kqueue:
                should_check_db = True
    finally:
        if watcher is not None:
            watcher.close()
        release_waiter_lock(lock_fd)
        conn.close()
