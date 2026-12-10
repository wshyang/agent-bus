"""Per-session sender filters: blocklists and PID-attested allow-lists (schema v8).

`evaluate_sender_filter` is the single decision seam used by direct sends
(synchronous stop feedback), multi-recipient fanout (silent skip), and spool
wake emission. Precedence: `human:*` always allowed > explicit `block` >
allow-list (patterns match only for PID-attested senders).
"""

from __future__ import annotations

import json
import sqlite3
import time
from dataclasses import dataclass
from typing import Any

from .db import immediate_tx, record_audit
from .firewall import FirewallError
from .identity import parse_session_id, validate_alias, validate_role
from .trust import _require_human_only, verify_caller

FILTER_MODES = ("open", "allowlist", "allowlist-mute")
REPEAT_WINDOW_SECONDS = 300
REPEAT_THRESHOLD = 3


@dataclass(frozen=True)
class FilterDecision:
    action: str  # 'allow' | 'block' | 'allowlist-reject' | 'allowlist-mute'
    reason: str | None = None
    pattern: str | None = None
    repeated_count: int = 0  # prior blocked attempts in the repeat window


def validate_filter_pattern(pattern: str | None) -> str:
    """Normalize a block/allow pattern: `<harness>:<sid>`, `@alias`, or `role:<role>`."""
    raw = (pattern or "").strip()
    try:
        if raw.startswith("@"):
            alias = validate_alias(raw)
            if not alias:
                raise ValueError("empty alias")
            return f"@{alias}"
        if raw.lower().startswith("role:"):
            return f"role:{validate_role(raw[5:])}"
        harness, native_id = parse_session_id(raw)
        return f"{harness}:{native_id}"
    except ValueError as exc:
        raise FirewallError(
            "INVALID_FILTER_PATTERN",
            f"Invalid filter pattern {pattern!r}: expected <harness>:<sid>, @alias, or role:<role> ({exc})",
        ) from exc


def _has_filters_table(conn: sqlite3.Connection) -> bool:
    return conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_filters'"
    ).fetchone() is not None


def _pattern_matches(
    pattern: str, *, sender_session: str, sender_alias: str | None, sender_role: str | None
) -> bool:
    if pattern.startswith("@"):
        return sender_alias is not None and pattern == f"@{sender_alias.lower()}"
    if pattern.startswith("role:"):
        return sender_role is not None and pattern == f"role:{sender_role.lower()}"
    return pattern == sender_session


def _recent_blocked_rows(
    conn: sqlite3.Connection, *, since: int, sender_session: str | None = None
) -> list[dict[str, Any]]:
    if not _has_audit_table(conn):
        return []
    sql = (
        "SELECT ts, project, actor_session, details_json FROM audit_events "
        "WHERE event_type = 'message.blocked' AND ts >= ?"
    )
    params: list[Any] = [since]
    if sender_session is not None:
        sql += " AND actor_session = ?"
        params.append(sender_session)
    out: list[dict[str, Any]] = []
    for row in conn.execute(sql, params).fetchall():
        try:
            details = json.loads(row["details_json"] or "{}")
        except ValueError:
            details = {}
        out.append(
            {
                "ts": int(row["ts"]),
                "project": row["project"],
                "sender": row["actor_session"],
                "target": details.get("target"),
                "mode": details.get("mode"),
            }
        )
    return out


def _has_audit_table(conn: sqlite3.Connection) -> bool:
    return conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'audit_events'"
    ).fetchone() is not None


def blocked_attempt_count(
    conn: sqlite3.Connection, *, sender_session: str, recipient_session: str, since: int
) -> int:
    return sum(
        1
        for r in _recent_blocked_rows(conn, since=since, sender_session=sender_session)
        if r["target"] == recipient_session
    )


def recent_blocked_senders(
    conn: sqlite3.Connection,
    *,
    since: int,
    project: str | None = None,
    min_count: int = REPEAT_THRESHOLD,
) -> list[dict[str, Any]]:
    """Senders with >= `min_count` blocked attempts since `since`, grouped by (sender, target)."""
    groups: dict[tuple[Any, Any], dict[str, Any]] = {}
    for r in _recent_blocked_rows(conn, since=since):
        if project is not None and r["project"] != project:
            continue
        key = (r["sender"], r["target"])
        g = groups.setdefault(
            key,
            {
                "sender": r["sender"],
                "target": r["target"],
                "project": r["project"],
                "count": 0,
                "first_at": r["ts"],
                "last_at": r["ts"],
            },
        )
        g["count"] += 1
        g["first_at"] = min(g["first_at"], r["ts"])
        g["last_at"] = max(g["last_at"], r["ts"])
    out = [g for g in groups.values() if g["count"] >= min_count]
    out.sort(key=lambda g: (-g["count"], g["sender"] or ""))
    return out


def evaluate_sender_filter(
    conn: sqlite3.Connection,
    *,
    recipient_session: str,
    sender_session: str,
    sender_verified: Any,
    project: str | None = None,
    now: int | None = None,
) -> FilterDecision:
    if sender_session.startswith("human:"):
        return FilterDecision("allow")
    if not _has_filters_table(conn):
        return FilterDecision("allow")
    rrow = conn.execute(
        "SELECT filter_mode FROM sessions WHERE session_id = ?", (recipient_session,)
    ).fetchone()
    if rrow is None:
        return FilterDecision("allow")
    srow = conn.execute(
        "SELECT alias, role FROM sessions WHERE session_id = ?", (sender_session,)
    ).fetchone()
    sender_alias = str(srow["alias"]) if srow is not None and srow["alias"] else None
    sender_role = str(srow["role"]) if srow is not None and srow["role"] else None

    rules = conn.execute(
        "SELECT rule_type, pattern, reason FROM session_filters WHERE recipient_session = ?",
        (recipient_session,),
    ).fetchall()
    for rule in rules:
        if rule["rule_type"] == "block" and _pattern_matches(
            str(rule["pattern"]),
            sender_session=sender_session,
            sender_alias=sender_alias,
            sender_role=sender_role,
        ):
            ts = int(time.time()) if now is None else now
            return FilterDecision(
                "block",
                reason=str(rule["reason"]) if rule["reason"] else None,
                pattern=str(rule["pattern"]),
                repeated_count=blocked_attempt_count(
                    conn,
                    sender_session=sender_session,
                    recipient_session=recipient_session,
                    since=ts - REPEAT_WINDOW_SECONDS,
                ),
            )
    mode = str(rrow["filter_mode"] or "open")
    if mode in ("allowlist", "allowlist-mute"):
        if sender_verified is True or sender_verified == 1:
            for rule in rules:
                if rule["rule_type"] == "allow" and _pattern_matches(
                    str(rule["pattern"]),
                    sender_session=sender_session,
                    sender_alias=sender_alias,
                    sender_role=sender_role,
                ):
                    return FilterDecision("allow")
        return FilterDecision("allowlist-reject" if mode == "allowlist" else "allowlist-mute")
    return FilterDecision("allow")


def audit_blocked_send(
    conn: sqlite3.Connection,
    *,
    project: str,
    sender_session: str,
    recipient_session: str,
    mode: str,
    reason: str | None = None,
    pattern: str | None = None,
    attempt: int = 1,
    now: int | None = None,
) -> None:
    """Persist a `message.blocked` audit event in its OWN transaction.

    Must be called outside any rolled-back tx (like `audit_mismatch` in trust.py),
    so the repeat-attempt counter survives the rejected send.
    """
    ts = int(time.time()) if now is None else now
    with immediate_tx(conn):
        record_audit(
            conn,
            project,
            "message.blocked",
            sender_session,
            f"{sender_session} blocked from {recipient_session} (mode={mode}, attempt {attempt})",
            {
                "target": recipient_session,
                "mode": mode,
                "reason": reason,
                "pattern": pattern,
                "attempt": attempt,
            },
            ts,
        )


# ---------- mutation authority + CRUD ----------

def _require_filter_authority(
    conn: sqlite3.Connection, *, actor_session: str, target_recipient: str
) -> None:
    if actor_session.startswith("human:"):
        _require_human_only(actor_session)
        return
    if actor_session == target_recipient and verify_caller(conn, actor_session):
        return
    raise FirewallError(
        "CALLER_UNVERIFIED",
        f"{actor_session} may not manage sender filters for {target_recipient}: "
        "only the PID-attested owner session itself, or a human terminal with --for, may",
    )


def _project_of(conn: sqlite3.Connection, session_id: str) -> str:
    if conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sessions'"
    ).fetchone() is None:
        return "unknown"
    row = conn.execute("SELECT project FROM sessions WHERE session_id = ?", (session_id,)).fetchone()
    return str(row["project"]) if row else "unknown"


def _rule_rows(conn: sqlite3.Connection, recipient_session: str, rule_type: str) -> list[dict[str, Any]]:
    if not _has_filters_table(conn):
        return []
    rows = conn.execute(
        "SELECT rule_type, pattern, reason, created_at FROM session_filters "
        "WHERE recipient_session = ? AND rule_type = ? ORDER BY created_at, pattern",
        (recipient_session, rule_type),
    ).fetchall()
    return [dict(r) for r in rows]


def _set_filter_mode(conn: sqlite3.Connection, recipient_session: str, mode: str) -> None:
    if "filter_mode" in {
        r[1] for r in conn.execute("PRAGMA table_info(sessions)").fetchall()
    }:
        conn.execute(
            "UPDATE sessions SET filter_mode = ? WHERE session_id = ?", (mode, recipient_session)
        )


def block_add(
    conn: sqlite3.Connection,
    *,
    actor_session: str,
    recipient_session: str,
    pattern: str,
    reason: str | None = None,
    now: int | None = None,
) -> dict[str, Any]:
    _require_filter_authority(conn, actor_session=actor_session, target_recipient=recipient_session)
    normalized = validate_filter_pattern(pattern)
    ts = int(time.time()) if now is None else now
    with immediate_tx(conn):
        conn.execute(
            "INSERT INTO session_filters(recipient_session, rule_type, pattern, reason, created_at) "
            "VALUES (?, 'block', ?, ?, ?) "
            "ON CONFLICT(recipient_session, rule_type, pattern) "
            "DO UPDATE SET reason = excluded.reason, created_at = excluded.created_at",
            (recipient_session, normalized, reason, ts),
        )
        record_audit(
            conn,
            _project_of(conn, recipient_session),
            "sender_filter.block.add",
            actor_session,
            f"{actor_session} blocked {normalized} from {recipient_session}",
            {"recipient": recipient_session, "pattern": normalized, "reason": reason},
            ts,
        )
    return {"recipient": recipient_session, "pattern": normalized, "reason": reason}


def block_remove(
    conn: sqlite3.Connection,
    *,
    actor_session: str,
    recipient_session: str,
    pattern: str,
    now: int | None = None,
) -> dict[str, Any]:
    _require_filter_authority(conn, actor_session=actor_session, target_recipient=recipient_session)
    normalized = validate_filter_pattern(pattern)
    ts = int(time.time()) if now is None else now
    with immediate_tx(conn):
        removed = conn.execute(
            "DELETE FROM session_filters WHERE recipient_session = ? AND rule_type = 'block' AND pattern = ?",
            (recipient_session, normalized),
        ).rowcount
        record_audit(
            conn,
            _project_of(conn, recipient_session),
            "sender_filter.block.remove",
            actor_session,
            f"{actor_session} unblocked {normalized} from {recipient_session}",
            {"recipient": recipient_session, "pattern": normalized, "removed": removed},
            ts,
        )
    return {"recipient": recipient_session, "pattern": normalized, "removed": bool(removed)}


def block_list(
    conn: sqlite3.Connection, *, actor_session: str, recipient_session: str
) -> list[dict[str, Any]]:
    _require_filter_authority(conn, actor_session=actor_session, target_recipient=recipient_session)
    return _rule_rows(conn, recipient_session, "block")


def _allowlist_mode(value: str) -> str:
    if value in ("reject", "allowlist"):
        return "allowlist"
    if value in ("mute", "allowlist-mute"):
        return "allowlist-mute"
    raise FirewallError("INVALID_FILTER_MODE", f"Allowlist mode must be 'reject' or 'mute', got {value!r}")


def allowlist_set(
    conn: sqlite3.Connection,
    *,
    actor_session: str,
    recipient_session: str,
    patterns: list[str],
    mode: str = "reject",
    now: int | None = None,
) -> dict[str, Any]:
    _require_filter_authority(conn, actor_session=actor_session, target_recipient=recipient_session)
    normalized = [validate_filter_pattern(p) for p in patterns]
    eff_mode = _allowlist_mode(mode)
    ts = int(time.time()) if now is None else now
    with immediate_tx(conn):
        _set_filter_mode(conn, recipient_session, eff_mode)
        conn.execute(
            "DELETE FROM session_filters WHERE recipient_session = ? AND rule_type = 'allow'",
            (recipient_session,),
        )
        for p in normalized:
            conn.execute(
                "INSERT OR IGNORE INTO session_filters(recipient_session, rule_type, pattern, reason, created_at) "
                "VALUES (?, 'allow', ?, NULL, ?)",
                (recipient_session, p, ts),
            )
        record_audit(
            conn,
            _project_of(conn, recipient_session),
            "sender_filter.allowlist.set",
            actor_session,
            f"{actor_session} set allowlist ({eff_mode}) for {recipient_session}: {', '.join(normalized) or '(none)'}",
            {"recipient": recipient_session, "patterns": normalized, "mode": eff_mode},
            ts,
        )
    return {"recipient": recipient_session, "mode": eff_mode, "patterns": normalized}


def allowlist_add(
    conn: sqlite3.Connection,
    *,
    actor_session: str,
    recipient_session: str,
    pattern: str,
    mode: str | None = None,
    now: int | None = None,
) -> dict[str, Any]:
    _require_filter_authority(conn, actor_session=actor_session, target_recipient=recipient_session)
    normalized = validate_filter_pattern(pattern)
    ts = int(time.time()) if now is None else now
    with immediate_tx(conn):
        row = conn.execute(
            "SELECT filter_mode FROM sessions WHERE session_id = ?", (recipient_session,)
        ).fetchone() if "filter_mode" in {
            r[1] for r in conn.execute("PRAGMA table_info(sessions)").fetchall()
        } else None
        current = str(row["filter_mode"]) if row else "open"
        eff_mode = _allowlist_mode(mode) if mode else (current if current != "open" else "allowlist")
        _set_filter_mode(conn, recipient_session, eff_mode)
        conn.execute(
            "INSERT OR IGNORE INTO session_filters(recipient_session, rule_type, pattern, reason, created_at) "
            "VALUES (?, 'allow', ?, NULL, ?)",
            (recipient_session, normalized, ts),
        )
        record_audit(
            conn,
            _project_of(conn, recipient_session),
            "sender_filter.allowlist.add",
            actor_session,
            f"{actor_session} allowlisted {normalized} for {recipient_session} ({eff_mode})",
            {"recipient": recipient_session, "pattern": normalized, "mode": eff_mode},
            ts,
        )
    return {"recipient": recipient_session, "pattern": normalized, "mode": eff_mode}


def allowlist_remove(
    conn: sqlite3.Connection,
    *,
    actor_session: str,
    recipient_session: str,
    pattern: str,
    now: int | None = None,
) -> dict[str, Any]:
    _require_filter_authority(conn, actor_session=actor_session, target_recipient=recipient_session)
    normalized = validate_filter_pattern(pattern)
    ts = int(time.time()) if now is None else now
    with immediate_tx(conn):
        removed = conn.execute(
            "DELETE FROM session_filters WHERE recipient_session = ? AND rule_type = 'allow' AND pattern = ?",
            (recipient_session, normalized),
        ).rowcount
        record_audit(
            conn,
            _project_of(conn, recipient_session),
            "sender_filter.allowlist.remove",
            actor_session,
            f"{actor_session} removed {normalized} from allowlist of {recipient_session}",
            {"recipient": recipient_session, "pattern": normalized, "removed": removed},
            ts,
        )
    return {"recipient": recipient_session, "pattern": normalized, "removed": bool(removed)}


def allowlist_off(
    conn: sqlite3.Connection,
    *,
    actor_session: str,
    recipient_session: str,
    now: int | None = None,
) -> dict[str, Any]:
    _require_filter_authority(conn, actor_session=actor_session, target_recipient=recipient_session)
    ts = int(time.time()) if now is None else now
    with immediate_tx(conn):
        _set_filter_mode(conn, recipient_session, "open")
        removed = conn.execute(
            "DELETE FROM session_filters WHERE recipient_session = ? AND rule_type = 'allow'",
            (recipient_session,),
        ).rowcount
        record_audit(
            conn,
            _project_of(conn, recipient_session),
            "sender_filter.allowlist.off",
            actor_session,
            f"{actor_session} disabled allowlist for {recipient_session}",
            {"recipient": recipient_session, "removed_rules": removed},
            ts,
        )
    return {"recipient": recipient_session, "mode": "open", "removed_rules": removed}


def allowlist_list(
    conn: sqlite3.Connection, *, actor_session: str, recipient_session: str
) -> dict[str, Any]:
    _require_filter_authority(conn, actor_session=actor_session, target_recipient=recipient_session)
    mode = "open"
    if "filter_mode" in {r[1] for r in conn.execute("PRAGMA table_info(sessions)").fetchall()}:
        row = conn.execute(
            "SELECT filter_mode FROM sessions WHERE session_id = ?", (recipient_session,)
        ).fetchone()
        if row is not None:
            mode = str(row["filter_mode"] or "open")
    return {
        "recipient": recipient_session,
        "mode": mode,
        "allow": _rule_rows(conn, recipient_session, "allow"),
        "block": _rule_rows(conn, recipient_session, "block"),
    }
