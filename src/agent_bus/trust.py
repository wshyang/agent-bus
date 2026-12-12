"""Peer trust: PID attestation, per-destination passcodes, recipient grants, delivery trust state.

Thin layer against a confused or prompt-injected local agent using the CLI. Same-UID code that
writes bus.db directly is out of scope.
"""

from __future__ import annotations

import functools
import hashlib
import hmac
import os
import secrets
import sqlite3
import time
from typing import Any, Callable, TypeVar

from .db import immediate_tx, record_audit
from .firewall import FirewallError
from .identity import _parent_and_comm, pid_parent, session_snapshot
from .liveness import alive_for_trust, is_pid_alive
from .paths import normalize_project

PASSCODE_ENV = "AGENT_BUS_PASSCODE"
HUMAN_ONLY_ENV_KEYS = (
    "PI_SESSION_ID",
    "CLAUDE_CODE_SESSION_ID",
    "ANTIGRAVITY_CONVERSATION_ID",
    "OPENCODE_SESSION_ID",
    "AGENT_BUS_SESSION_ID",
)
MIN_PASSCODE_LEN = 16
TRUST_TARGET = "@trust"
MAX_ANCESTOR_DEPTH = 32
ATTEST_PREFIX = "agent-bus-attest-v1"
ATTEST_TTL_SECONDS = 10
ATTEST_MAX_OUTSTANDING = 16
PID_PARENT = pid_parent  # re-exported for messaging register checks

F = TypeVar("F", bound=Callable[..., Any])


class PasscodeMismatch(FirewallError):
    def __init__(self, owner: str, target: str, project: str) -> None:
        super().__init__(
            "PASSCODE_MISMATCH",
            f"Passcode for {owner} -> {target} is missing or wrong; set ${PASSCODE_ENV} "
            "(or run `agent-bus passcode reset`, which re-prompts the recipient)",
        )
        self.owner = owner
        self.target = target
        self.project = project


def audit_mismatch(fn: F) -> F:
    """Record a PASSCODE_MISMATCH audit row in its own tx (the failing tx rolled back)."""

    @functools.wraps(fn)
    def wrapper(conn: sqlite3.Connection, *args: Any, **kwargs: Any) -> Any:
        try:
            return fn(conn, *args, **kwargs)
        except PasscodeMismatch as exc:
            if not conn.in_transaction:
                with immediate_tx(conn):
                    record_audit(
                        conn, exc.project, "passcode.mismatch", exc.owner,
                        f"rejected: passcode mismatch {exc.owner} -> {exc.target}",
                        {"target": exc.target},
                    )
            raise

    return wrapper  # type: ignore[return-value]


# ---------- PID attestation ----------

def _ancestors(pid: int) -> set[int]:
    out = {pid}
    cur = pid
    for _ in range(MAX_ANCESTOR_DEPTH):
        info = _parent_and_comm(cur)
        if info is None or info[0] <= 1 or info[0] in out:
            break
        cur = info[0]
        out.add(cur)
    return out


def owns_caller(pid: int, caller_pid: int | None = None) -> bool:
    """True iff `pid` is this process (or `caller_pid`) or one of its ancestors."""
    return pid in _ancestors(os.getpid() if caller_pid is None else caller_pid)


def verify_caller(conn: sqlite3.Connection, session_id: str, caller_pid: int | None = None) -> bool:
    """True iff the session's registered owner process is alive and is this process or an ancestor.

    Ignores AGENT_BUS_OWNER_PID entirely, so a spoofed env var cannot attest.
    Known limit: sessions sharing one owner process (agy siblings, child subagents) pass for each other.
    """
    row = conn.execute(
        "SELECT pid, pid_start, tombstoned_at FROM sessions WHERE session_id = ?", (session_id,)
    ).fetchone()
    if row is None or row["tombstoned_at"] is not None:
        return False
    pid = int(row["pid"])
    if not alive_for_trust(pid, str(row["pid_start"])):
        return False
    return owns_caller(pid, caller_pid)


def _require_caller(caller_verified: bool | None, session_id: str) -> None:
    if caller_verified is not True:
        raise FirewallError(
            "CALLER_UNVERIFIED",
            f"This process is not running inside session {session_id}'s registered owner process",
        )


# ---------- passcodes ----------

def _digest(salt: bytes, passcode: str) -> bytes:
    # shortcut: HMAC-SHA256, not a slow KDF; fine for >=16-char random passcodes, upgrade if humans pick them.
    return hmac.new(salt, passcode.encode("utf-8"), hashlib.sha256).digest()


def _validate_new(passcode: str | None) -> str:
    if not passcode or len(passcode) < MIN_PASSCODE_LEN:
        raise FirewallError(
            "PASSCODE_TOO_SHORT", f"Passcode must be at least {MIN_PASSCODE_LEN} characters"
        )
    return passcode


def _upsert_passcode(conn: sqlite3.Connection, owner: str, target: str, passcode: str, ts: int) -> int:
    salt = secrets.token_bytes(16)
    row = conn.execute(
        "SELECT generation FROM passcodes WHERE owner_session = ? AND target = ?", (owner, target)
    ).fetchone()
    if row is None:
        conn.execute(
            "INSERT INTO passcodes(owner_session, target, salt, hash, generation, created_at, updated_at) "
            "VALUES (?, ?, ?, ?, 1, ?, ?)",
            (owner, target, salt, _digest(salt, passcode), ts, ts),
        )
        return 1
    gen = int(row["generation"]) + 1
    conn.execute(
        "UPDATE passcodes SET salt = ?, hash = ?, generation = ?, updated_at = ? "
        "WHERE owner_session = ? AND target = ?",
        (salt, _digest(salt, passcode), gen, ts, owner, target),
    )
    return gen


def check_passcode_tx(
    conn: sqlite3.Connection, *, owner: str, target: str, passcode: str | None, project: str, ts: int,
    may_create: bool = True,
) -> int | None:
    """Inside a tx. 1 = verified (first use sets it), None = unverified; raises on a mismatch.

    `may_create=False` (unattested caller) never registers a first-use passcode, so it cannot squat (A, X).
    """
    row = conn.execute(
        "SELECT salt, hash FROM passcodes WHERE owner_session = ? AND target = ?", (owner, target)
    ).fetchone()
    if row is None:
        if not passcode or not may_create:
            return None
        _upsert_passcode(conn, owner, target, _validate_new(passcode), ts)
        return 1
    if not passcode or not hmac.compare_digest(_digest(bytes(row["salt"]), passcode), bytes(row["hash"])):
        raise PasscodeMismatch(owner, target, project)
    return 1


def current_generation(conn: sqlite3.Connection, owner: str, target: str) -> int | None:
    row = conn.execute(
        "SELECT generation FROM passcodes WHERE owner_session = ? AND target = ?", (owner, target)
    ).fetchone()
    return int(row["generation"]) if row else None


# ---------- structured attestation (adapter-minted single-use nonces) ----------

def _db_now(conn: sqlite3.Connection) -> int:
    row = conn.execute("SELECT CAST(strftime('%s','now') AS INTEGER)").fetchone()
    return int(row[0])


def attest_op_digest_send(from_session: str, to_target: str, kind: str, body: str) -> str:
    payload = "\n".join([ATTEST_PREFIX, "send", from_session, to_target, kind, body])
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def attest_op_digest_trust(recipient: str, sender: str, decision: str) -> str:
    payload = "\n".join([ATTEST_PREFIX, "trust", recipient, sender, decision])
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def attest_mint(
    conn: sqlite3.Connection, *, session_id: str, op_digest: str, minter_pid: int, now: int | None = None
) -> str:
    """Mint a single-use attestation token. `minter_pid` must be the registered owner process
    itself (the adapter spawns this CLI directly, so ppid == owner pid); a shell/tool descendant
    minting gets a different ppid and is refused."""
    ts = int(time.time()) if now is None else now
    with immediate_tx(conn):
        row = conn.execute(
            "SELECT pid, pid_start, tombstoned_at FROM sessions WHERE session_id = ?", (session_id,)
        ).fetchone()
        if row is None or row["tombstoned_at"] is not None:
            raise FirewallError("ATTEST_REFUSED", f"Unknown or tombstoned session {session_id!r}")
        if int(row["pid"]) != int(minter_pid) or not alive_for_trust(int(minter_pid), str(row["pid_start"])):
            raise FirewallError(
                "ATTEST_REFUSED",
                "Attestation mint requires the session owner's own process (adapter-spawned CLI); "
                "a shell or subagent descendant cannot mint for another session",
            )
        now_db = _db_now(conn)
        conn.execute(
            "DELETE FROM attest_nonces WHERE session_id = ? AND expires_at < ?",
            (session_id, now_db - 60),
        )
        outstanding = conn.execute(
            "SELECT COUNT(*) FROM attest_nonces WHERE session_id = ? AND consumed_at IS NULL AND expires_at > ?",
            (session_id, now_db),
        ).fetchone()[0]
        if int(outstanding) >= ATTEST_MAX_OUTSTANDING:
            raise FirewallError(
                "ATTEST_BUSY",
                f"Too many outstanding attestation tokens for {session_id}; retry after a send completes",
            )
        token = secrets.token_urlsafe(32)
        conn.execute(
            "INSERT INTO attest_nonces(token_hash, session_id, op_digest, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
            (hashlib.sha256(token.encode("utf-8")).hexdigest(), session_id, op_digest, ts, ts + ATTEST_TTL_SECONDS),
        )
    return token


def attest_consume_tx(
    conn: sqlite3.Connection, *, session_id: str, op_digest: str, token: str | None, ts: int
) -> bool:
    """Inside a writer tx: atomically consume a minted token bound to session + exact op."""
    if not token:
        return False
    token_hash = hashlib.sha256(token.encode("utf-8")).hexdigest()
    row = conn.execute(
        "SELECT session_id, op_digest, expires_at, consumed_at FROM attest_nonces WHERE token_hash = ?",
        (token_hash,),
    ).fetchone()
    if row is None or row["consumed_at"] is not None:
        return False
    if str(row["session_id"]) != session_id or not hmac.compare_digest(str(row["op_digest"]), op_digest):
        return False
    if int(row["expires_at"]) <= _db_now(conn):
        return False
    cur = conn.execute(
        "UPDATE attest_nonces SET consumed_at = ? WHERE token_hash = ? AND consumed_at IS NULL",
        (ts, token_hash),
    )
    return cur.rowcount == 1


def _project_of(conn: sqlite3.Connection, session_id: str) -> str:
    row = conn.execute("SELECT project FROM sessions WHERE session_id = ?", (session_id,)).fetchone()
    return str(row["project"]) if row else "unknown"


def passcode_reset(
    conn: sqlite3.Connection, *, owner: str, target: str, new_passcode: str | None,
    caller_verified: bool | None, now: int | None = None,
) -> dict[str, Any]:
    """Set or replace a passcode without the old one. Bumps generation, voiding grants bound to it."""
    _require_caller(caller_verified, owner)
    passcode = _validate_new(new_passcode)
    ts = int(time.time()) if now is None else now
    with immediate_tx(conn):
        gen = _upsert_passcode(conn, owner, target, passcode, ts)
        revoked = 0
        if target == TRUST_TARGET:
            # Whoever held the old @trust passcode may have forged grants; drop them all.
            revoked = conn.execute(
                "UPDATE peer_trust SET revoked_at = ? WHERE recipient_session = ? AND revoked_at IS NULL",
                (ts, owner),
            ).rowcount
        record_audit(
            conn, _project_of(conn, owner), "passcode.reset", owner,
            f"{owner} reset passcode for {target} (generation {gen})",
            {"target": target, "generation": gen, "revoked_grants": revoked}, ts,
        )
    return {"owner": owner, "target": target, "generation": gen, "revoked_grants": revoked}


def passcode_list(conn: sqlite3.Connection, *, owner: str, caller_verified: bool | None) -> list[dict[str, Any]]:
    _require_caller(caller_verified, owner)
    rows = conn.execute(
        "SELECT target, generation, created_at, updated_at FROM passcodes "
        "WHERE owner_session = ? ORDER BY target",
        (owner,),
    ).fetchall()
    return [dict(r) for r in rows]


# ---------- grants ----------

@audit_mismatch
def trust_set(
    conn: sqlite3.Connection, *, recipient: str, sender: str, decision: str | None,
    trust_passcode: str | None, caller_verified: bool | None, now: int | None = None,
    attest_token: str | None = None, confirm_message_id: str | None = None,
) -> dict[str, Any]:
    """decision 'trust'|'deny' records a grant; None revokes. Requires the recipient's @trust
    passcode or a structured-attestation token bound to this exact grant op. When
    `confirm_message_id` is given, the evidenced message's sender snapshot tuple must still
    equal the sender's current registration (stale confirmations are refused)."""
    if decision not in ("trust", "deny", None):
        raise ValueError(f"Invalid decision {decision!r}")
    _require_caller(caller_verified, recipient)
    if not trust_passcode and not attest_token:
        raise FirewallError(
            "PASSCODE_REQUIRED",
            f"Grant commands need your own @trust passcode in ${PASSCODE_ENV} or structured attestation (--attest-stdin)",
        )
    ts = int(time.time()) if now is None else now
    project = _project_of(conn, recipient)
    with immediate_tx(conn):
        if attest_token:
            digest = attest_op_digest_trust(recipient, sender, decision or "revoke")
            if not attest_consume_tx(conn, session_id=recipient, op_digest=digest, token=attest_token, ts=ts):
                raise FirewallError(
                    "ATTEST_INVALID",
                    "Structured attestation token missing, expired, replayed, or bound to a different grant op",
                )
        else:
            check_passcode_tx(conn, owner=recipient, target=TRUST_TARGET, passcode=trust_passcode, project=project, ts=ts)
        snap = session_snapshot(conn, sender)
        if confirm_message_id:
            mrow = conn.execute(
                "SELECT from_session, resolved_to, sender_pid, sender_pid_start FROM messages WHERE id = ?",
                (confirm_message_id,),
            ).fetchone()
            ok = (
                mrow is not None
                and str(mrow["from_session"]) == sender
                and snap is not None
                and mrow["sender_pid"] is not None
                and int(mrow["sender_pid"]) == snap["pid"]
                and str(mrow["sender_pid_start"]) == snap["pid_start"]
            )
            if ok and mrow["resolved_to"] is not None:
                ok = str(mrow["resolved_to"]) == recipient
            if ok and mrow["resolved_to"] is None:
                ok = conn.execute(
                    "SELECT 1 FROM board_mentions WHERE message_id = ? AND session_id = ?",
                    (confirm_message_id, recipient),
                ).fetchone() is not None
            if not ok:
                raise FirewallError(
                    "STALE_CONFIRMATION",
                    f"Message {confirm_message_id} no longer evidences {sender}'s current incarnation "
                    f"for {recipient}; answer the current first-contact prompt instead",
                )
        revoked = conn.execute(
            "UPDATE peer_trust SET revoked_at = ? "
            "WHERE recipient_session = ? AND sender_session = ? AND revoked_at IS NULL",
            (ts, recipient, sender),
        ).rowcount
        gen = current_generation(conn, sender, recipient)
        if decision is not None:
            conn.execute(
                "INSERT INTO peer_trust(recipient_session, sender_session, decision, passcode_generation, "
                "sender_pid, sender_pid_start, confirm_message_id, created_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    recipient, sender, decision, gen,
                    snap["pid"] if snap else None,
                    snap["pid_start"] if snap else None,
                    confirm_message_id, ts,
                ),
            )
        record_audit(
            conn, project, f"trust.{decision or 'revoke'}", recipient,
            f"{recipient} {decision or 'revoked'} {sender}",
            {"sender": sender, "generation": gen, "revoked": revoked}, ts,
        )
    return {"recipient": recipient, "sender": sender, "decision": decision, "generation": gen, "revoked": revoked}


def trust_list(conn: sqlite3.Connection, *, recipient: str) -> list[dict[str, Any]]:
    rows = conn.execute(
        "SELECT sender_session, decision, passcode_generation, created_at FROM peer_trust "
        "WHERE recipient_session = ? AND revoked_at IS NULL ORDER BY created_at",
        (recipient,),
    ).fetchall()
    return [dict(r) for r in rows]


def _require_human_only(actor_session: str) -> None:
    if not actor_session.startswith("human:") or any(
        os.environ.get(k, "").strip() for k in HUMAN_ONLY_ENV_KEYS
    ):
        raise FirewallError(
            "HUMAN_ONLY",
            "Project trust may only be granted or revoked directly by the human user in a terminal.",
        )


def trust_project_set(
    conn: sqlite3.Connection, *, actor_session: str, project: str, revoke: bool = False,
    now: int | None = None,
) -> dict[str, Any]:
    """Grant or revoke project-wide trust. Human terminal only; agents cannot self-grant."""
    _require_human_only(actor_session)
    slug = normalize_project(project)
    ts = int(time.time()) if now is None else now
    with immediate_tx(conn):
        if revoke:
            conn.execute("DELETE FROM project_trust WHERE project = ?", (slug,))
        else:
            conn.execute(
                "INSERT INTO project_trust(project, granted_by, granted_at) VALUES (?, ?, ?) "
                "ON CONFLICT(project) DO UPDATE SET granted_by = excluded.granted_by, granted_at = excluded.granted_at",
                (slug, actor_session, ts),
            )
        record_audit(
            conn, slug, "trust.project.revoked" if revoke else "trust.project.granted", actor_session,
            f"{actor_session} {'revoked' if revoke else 'granted'} project trust for {slug}",
            {"project": slug}, ts,
        )
    return {"project": slug, "granted_by": actor_session, "granted_at": ts, "revoked": revoke}


def list_project_trust(conn: sqlite3.Connection, *, project: str | None = None) -> list[dict[str, Any]]:
    if conn.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'project_trust'").fetchone() is None:
        return []
    if project:
        rows = conn.execute(
            "SELECT project, granted_by, granted_at FROM project_trust WHERE project = ? ORDER BY project",
            (normalize_project(project),),
        ).fetchall()
    else:
        rows = conn.execute(
            "SELECT project, granted_by, granted_at FROM project_trust ORDER BY project"
        ).fetchall()
    return [dict(r) for r in rows]


# ---------- delivery-time state ----------

SOLICITED_WINDOW_SECONDS = 7200
SOLICITED_REPLY_KINDS = frozenset({"reply", "task.result", "blocker", "query", "notice"})


def _has_prior_direct_contact(
    conn: sqlite3.Connection, *, recipient: str, sender: str, reply_created_at: int
) -> bool:
    """True iff recipient initiated verified direct contact with sender in-window.

    Prior row must be recipient-initiated (`reply_to IS NULL`), individually
    addressed (not project/queue fanout, not leader.changed), not handed off,
    and no earlier sender->recipient direct row exists in the window before it
    (answering a cold ping via send --to, not reply, must not bootstrap).
    """
    row = conn.execute(
        "SELECT 1 FROM messages m WHERE m.from_session = ? AND m.resolved_to = ? "
        "AND m.visibility = 'direct' AND m.sender_verified = 1 AND m.reply_to IS NULL "
        "AND m.to_target NOT LIKE 'project:%' AND m.to_target NOT LIKE 'queue:%' "
        "AND m.kind != 'leader.changed' "
        "AND (m.handoff_meta_json IS NULL OR m.handoff_meta_json IN ('', '{}')) "
        "AND m.created_at >= ? AND m.created_at <= ? "
        "AND NOT EXISTS ("
        "SELECT 1 FROM messages p WHERE p.from_session = ? AND p.resolved_to = ? "
        "AND p.visibility = 'direct' AND p.created_at >= ? AND p.created_at < m.created_at"
        ") LIMIT 1",
        (
            recipient,
            sender,
            reply_created_at - SOLICITED_WINDOW_SECONDS,
            reply_created_at,
            sender,
            recipient,
            reply_created_at - SOLICITED_WINDOW_SECONDS,
        ),
    ).fetchone()
    return row is not None


def trust_state(conn: sqlite3.Connection, msg: dict[str, Any]) -> dict[str, Any]:
    """Trust of `msg` from the point of view of its recipient (`resolved_to`).

    Precedence: tombstoned/unattested -> unverified; per-peer deny -> declined;
    per-peer allow + verified + passcode -> trusted; human-granted project trust
    (verified, non-subagent, same project) -> project; solicited reply (recipient
    initiated verified direct contact within 2h, non-work-directing kind) ->
    solicited; else first-contact/unverified.
    Pre-v11 rows (no sender snapshot) keep the legacy rules. V11 rows carry a
    send-time snapshot tuple (pid, pid_start, role, project): `trusted`/`project`
    additionally require the tuple to still match the sender's current
    registration and a separator (passcode generation match or structured token);
    a verified snapshot mismatch renders `attested` with `incarnation_changed`.
    """
    sender = str(msg.get("from_session") or "")
    recipient = msg.get("resolved_to")
    out: dict[str, Any] = {
        "state": "unverified",
        "sender_verified": msg.get("sender_verified"),
        "passcode_ok": msg.get("passcode_ok"),
        "grant": None,
        "generation": None,
        "reset": False,
    }
    if not recipient or msg.get("sender_verified") != 1:
        return out
    srow = conn.execute(
        "SELECT tombstoned_at, role, project, pid, pid_start FROM sessions WHERE session_id = ?",
        (sender,),
    ).fetchone()
    if srow is None or srow["tombstoned_at"] is not None:
        return out
    grant = conn.execute(
        "SELECT id, decision, passcode_generation, sender_pid, sender_pid_start FROM peer_trust "
        "WHERE recipient_session = ? AND sender_session = ? AND revoked_at IS NULL",
        (recipient, sender),
    ).fetchone()
    if grant is not None and grant["decision"] == "deny":
        out.update(state="declined", grant=int(grant["id"]))
        return out
    gen = current_generation(conn, sender, str(recipient))
    out["generation"] = gen

    snap_pid = msg.get("sender_pid")
    snap_start = msg.get("sender_pid_start")
    has_snap = snap_pid is not None and snap_start is not None
    tuple_ok = bool(
        has_snap
        and int(snap_pid) == int(srow["pid"])
        and str(snap_start) == str(srow["pid_start"])
        and (msg.get("sender_role") is None or str(msg.get("sender_role")) == str(srow["role"]))
        and (msg.get("sender_project") is None or str(msg.get("sender_project")) == str(srow["project"]))
    )
    if has_snap and not tuple_ok:
        out["incarnation_changed"] = True
    token_ok = msg.get("token_ok") == 1
    sep_pass = (
        msg.get("passcode_ok") == 1 and grant is not None and gen is not None
        and grant["passcode_generation"] == gen
    )
    grant_tuple_ok = True
    if grant is not None and grant["sender_pid"] is not None:
        grant_tuple_ok = bool(
            has_snap
            and int(grant["sender_pid"]) == int(snap_pid)
            and str(grant["sender_pid_start"]) == str(snap_start)
        )

    if grant is not None and grant["decision"] == "trust" and grant_tuple_ok:
        if not has_snap and sep_pass:
            out.update(state="trusted", grant=int(grant["id"]))
            return out
        if has_snap and tuple_ok and (token_ok or sep_pass):
            out.update(state="trusted", grant=int(grant["id"]))
            return out

    # Project trust: PID-attested, non-subagent sender in the same project.
    # V11 rows additionally need a matching tuple and a separator.
    snap_role = msg.get("sender_role") or srow["role"]
    if (
        str(snap_role) != "subagent"
        and str(srow["project"]) == str(msg.get("project") or "")
        and conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'project_trust'"
        ).fetchone() is not None
        and conn.execute(
            "SELECT 1 FROM project_trust WHERE project = ?", (str(msg.get("project") or ""),)
        ).fetchone() is not None
        and (not has_snap or tuple_ok)
    ):
        out["state"] = "project"
        return out
    # Solicited reply: recipient initiated verified direct contact with sender
    # within the 2h window; R itself must be direct, non-work-directing, not
    # handed off, not a passcode failure (passcode_ok==0), and not hiding a
    # passcode reset (stale grant generation -> first-contact+reset wins below).
    reset_pending = bool(
        grant is not None and grant["passcode_generation"] is not None
        and gen is not None and int(grant["passcode_generation"]) < gen
    )
    reply_at = msg.get("created_at")
    if (
        not reset_pending
        and msg.get("passcode_ok") != 0
        and msg.get("visibility") == "direct"
        and not str(msg.get("to_target") or "").startswith(("project:", "queue:"))
        and msg.get("kind") in SOLICITED_REPLY_KINDS
        and not msg.get("handoff_meta_json")
        and isinstance(reply_at, int)
        and _has_prior_direct_contact(
            conn, recipient=str(recipient), sender=sender, reply_created_at=reply_at
        )
    ):
        out["state"] = "solicited"
        return out

    if has_snap and tuple_ok and msg.get("passcode_ok") == 1:
        out["state"] = "first-contact"
        out["reset"] = bool(
            grant is not None and grant["passcode_generation"] is not None
            and gen is not None and int(grant["passcode_generation"]) < gen
        )
        return out
    if has_snap:
        # Verified send-time snapshot without trusted/project/first-contact:
        # attested ceiling (stale tuples flagged incarnation_changed above).
        out["state"] = "attested"
        return out
    if msg.get("passcode_ok") != 1:
        return out
    out["state"] = "first-contact"
    out["reset"] = bool(
        grant is not None and grant["passcode_generation"] is not None
        and gen is not None and int(grant["passcode_generation"]) < gen
    )
    return out


def annotate_trust(
    conn: sqlite3.Connection, msgs: list[dict[str, Any]], *, viewer: str | None = None, restrict: bool = False
) -> None:
    """Attach `trust` to each message. `restrict`: only `viewer`'s own mail may render as trusted/first-contact."""
    for m in msgs:
        if not m:
            continue
        st = trust_state(conn, m)
        if restrict and (viewer is None or m.get("resolved_to") != viewer):
            st = {**st, "state": "unverified", "grant": None, "reset": False}
        m["trust"] = st
