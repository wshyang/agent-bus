"""Extensible harness + native session identity detection and OS PID fingerprinting."""

from __future__ import annotations

import ctypes
import getpass
import os
import re
import sqlite3
import struct
import subprocess
import sys
from pathlib import Path
from typing import Any

HARNESS_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,31}$")
NATIVE_ID_RE = re.compile(r"^[A-Za-z0-9._:@/-]{1,128}$")
ALIAS_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,47}$")
ROLE_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,31}$")
MODEL_RE = re.compile(r"^[A-Za-z0-9._:/-]{1,128}$")
MODEL_PATTERN_RE = re.compile(r"^[A-Za-z0-9._:/-]{1,128}(\*)?$")

_ENV_HARNESS_MAP = (
    ("PI_SESSION_ID", "pi"),
    ("CLAUDE_CODE_SESSION_ID", "claude"),
    ("ANTIGRAVITY_CONVERSATION_ID", "agy"),
    ("OPENCODE_SESSION_ID", "opencode"),
)


def validate_harness(harness: str) -> str:
    value = harness.strip().lower()
    if not HARNESS_RE.match(value):
        raise ValueError(
            f"Invalid harness slug {harness!r}: must match {HARNESS_RE.pattern}"
        )
    return value


def validate_native_id(native_id: str) -> str:
    value = native_id.strip()
    if not NATIVE_ID_RE.match(value):
        raise ValueError(
            f"Invalid native session id {native_id!r}: must match {NATIVE_ID_RE.pattern}"
        )
    return value


def validate_alias(alias: str | None) -> str | None:
    if alias is None:
        return None
    value = alias.strip().lstrip("@").lower()
    if not value:
        return None
    if not ALIAS_RE.match(value):
        raise ValueError(f"Invalid alias {alias!r}: must match {ALIAS_RE.pattern}")
    return value


def validate_role(role: str) -> str:
    value = role.strip().lower()
    if not ROLE_RE.match(value):
        raise ValueError(f"Invalid role {role!r}: must match {ROLE_RE.pattern}")
    return value


def validate_model(model: str | None, *, allow_wildcard: bool = False) -> str | None:
    if model is None:
        return None
    value = model.strip()
    if not value:
        return None
    pat = MODEL_PATTERN_RE if allow_wildcard else MODEL_RE
    if not pat.match(value):
        raise ValueError(
            f"Invalid model {'pattern' if allow_wildcard else 'slug'} {model!r}: "
            f"must match {pat.pattern}"
        )
    return value


def model_matches(session_model: str | None, required_model: str | None) -> bool:
    """True iff `session_model` satisfies `required_model` (exact or trailing `*` prefix)."""
    if not required_model:
        return True
    if not session_model:
        return False
    req = required_model.strip().lower()
    actual = session_model.strip().lower()
    if req.endswith("*"):
        return actual.startswith(req[:-1])
    return actual == req


MODEL_VENDOR_ALIASES = {
    **dict.fromkeys(("claude", "opus", "sonnet", "haiku", "fable", "anthropic"), "anthropic"),
    **dict.fromkeys(("gpt", "chatgpt", "codex", "o", "openai"), "openai"),
    **dict.fromkeys(("gemini", "gemma", "google"), "google"),
    **dict.fromkeys(("llama", "meta"), "meta"),
    **dict.fromkeys(("qwen", "qwq", "alibaba"), "alibaba"),
    **dict.fromkeys(("mistral", "mixtral", "codestral", "devstral"), "mistral"),
    **dict.fromkeys(("kimi", "moonshot"), "moonshot"),
    **dict.fromkeys(("glm", "zhipu"), "zhipu"),
    **dict.fromkeys(("grok", "xai"), "xai"),
    "deepseek": "deepseek",
}


def model_vendor(model: str | None) -> str | None:
    """Vendor of a model id (`bedrock.claude-opus-5-5` -> `anthropic`); None when unrecognised."""
    for token in re.split(r"[/.:@_\s-]+", (model or "").lower()):
        prefix = re.match(r"[a-z]*", token).group(0)
        if prefix in MODEL_VENDOR_ALIASES:
            return MODEL_VENDOR_ALIASES[prefix]
    return None


def make_session_id(harness: str, native_id: str) -> str:
    h = validate_harness(harness)
    n = validate_native_id(native_id)
    return f"{h}:{n}"


def parse_session_id(session_id: str) -> tuple[str, str]:
    raw = session_id.strip()
    if ":" not in raw:
        raise ValueError(
            f"Session id {session_id!r} must have '<harness>:<native_session_id>' format"
        )
    harness, native_id = raw.split(":", 1)
    return validate_harness(harness), validate_native_id(native_id)


def _human_username() -> str:
    try:
        raw = getpass.getuser()
    except (OSError, KeyError):
        raw = os.environ.get("USER") or "local"
    cleaned = re.sub(r"[^A-Za-z0-9._-]+", "-", raw.strip()).strip("-")
    return (cleaned or "local")[:64]


def detect_identity(
    harness: str | None = None,
    session: str | None = None,
    *,
    allow_human_fallback: bool = False,
) -> tuple[str, str, str]:
    """Return (session_id, harness, native_session_id) from args or environment."""
    if session:
        raw = session.strip()
        if ":" in raw and not harness:
            h, n = parse_session_id(raw)
            return f"{h}:{n}", h, n
        if harness:
            h = validate_harness(harness)
            n = raw.split(":", 1)[1] if raw.startswith(f"{h}:") else raw
            n = validate_native_id(n)
            return f"{h}:{n}", h, n
        raise ValueError(
            f"Pass --harness alongside --session {raw!r} or use '<harness>:<native_id>'"
        )

    explicit = os.environ.get("AGENT_BUS_SESSION_ID", "").strip()
    if explicit and ":" in explicit:
        h, n = parse_session_id(explicit)
        if harness and validate_harness(harness) != h:
            raise ValueError(
                f"--harness {harness!r} conflicts with AGENT_BUS_SESSION_ID={explicit!r}"
            )
        return f"{h}:{n}", h, n

    env_harness = os.environ.get("AGENT_BUS_HARNESS", "").strip()
    env_native = os.environ.get("AGENT_BUS_NATIVE_SESSION_ID", "").strip()
    if (harness or env_harness) and env_native:
        h = validate_harness(harness or env_harness)
        n = validate_native_id(env_native)
        return f"{h}:{n}", h, n

    for env_key, detected_harness in _ENV_HARNESS_MAP:
        val = os.environ.get(env_key, "").strip()
        if val:
            if harness and validate_harness(harness) != detected_harness:
                continue
            n = validate_native_id(val)
            return f"{detected_harness}:{n}", detected_harness, n

    if allow_human_fallback and not harness:
        user = _human_username()
        return f"human:{user}", "human", user

    raise ValueError(
        "Could not auto-detect harness session id. Set PI_SESSION_ID / "
        "CLAUDE_CODE_SESSION_ID / ANTIGRAVITY_CONVERSATION_ID / OPENCODE_SESSION_ID / "
        "AGENT_BUS_SESSION_ID, or pass --session <harness>:<native_id>."
    )


_DARWIN_LIBSYSTEM = None
_PROC_PIDTBSDINFO = 3
_PROC_BSDINFO_SIZE = 136


def _darwin_proc_info(pid: int) -> tuple[int, str, str] | None:
    """Return (ppid, comm, start_ts) via macOS libproc proc_pidinfo (sandbox-safe, no /bin/ps)."""
    global _DARWIN_LIBSYSTEM
    if sys.platform != "darwin" or pid <= 0:
        return None
    try:
        if _DARWIN_LIBSYSTEM is None:
            _DARWIN_LIBSYSTEM = ctypes.CDLL("/usr/lib/libSystem.B.dylib")
        buf = ctypes.create_string_buffer(_PROC_BSDINFO_SIZE)
        n = _DARWIN_LIBSYSTEM.proc_pidinfo(
            int(pid), _PROC_PIDTBSDINFO, 0, buf, _PROC_BSDINFO_SIZE
        )
        if n < _PROC_BSDINFO_SIZE:
            return None
        raw = buf.raw
        pbi_pid, pbi_ppid = struct.unpack_from("<II", raw, 12)
        if pbi_pid != pid:
            return None
        name = raw[64:96].split(b"\x00", 1)[0].decode("utf-8", "replace").strip()
        if not name:
            name = raw[48:64].split(b"\x00", 1)[0].decode("utf-8", "replace").strip()
        sec, usec = struct.unpack_from("<QQ", raw, 120)
        return pbi_ppid, name.lower(), f"{sec}.{usec:06d}"
    except OSError:
        return None


_LINUX_BOOT_ID: str | None = None


def _linux_boot_id() -> str:
    global _LINUX_BOOT_ID
    if _LINUX_BOOT_ID is None:
        try:
            _LINUX_BOOT_ID = Path("/proc/sys/kernel/boot_id").read_text().strip() or "noboot"
        except OSError:
            _LINUX_BOOT_ID = "noboot"
    return _LINUX_BOOT_ID


def _linux_stat_fields(pid: int) -> list[str] | None:
    try:
        raw = Path(f"/proc/{pid}/stat").read_text()
    except OSError:
        return None
    rparen = raw.rfind(")")
    if rparen < 0:
        return None
    return raw[rparen + 2:].split()


def pid_parent(pid: int) -> int | None:
    """Parent pid via libproc (macOS), /proc stat (Linux), or ps fallback."""
    if pid <= 1:
        return None
    darwin = _darwin_proc_info(pid)
    if darwin is not None:
        return darwin[0]
    fields = _linux_stat_fields(pid)
    if fields is not None and len(fields) > 1:
        try:
            return int(fields[1])
        except ValueError:
            return None
    try:
        proc = subprocess.run(
            ["ps", "-p", str(pid), "-o", "ppid="],
            capture_output=True, text=True, timeout=2, check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if proc.returncode != 0:
        return None
    out = proc.stdout.strip()
    return int(out) if out.isdigit() else None


def session_snapshot(conn: sqlite3.Connection, session_id: str) -> dict[str, Any] | None:
    """Sender incarnation snapshot from the sessions row (call inside writer tx)."""
    row = conn.execute(
        "SELECT pid, pid_start, role, project FROM sessions WHERE session_id = ?", (session_id,)
    ).fetchone()
    if row is None:
        return None
    return {
        "pid": int(row["pid"]),
        "pid_start": str(row["pid_start"]),
        "role": str(row["role"]),
        "project": str(row["project"]),
    }


def pid_start_time(pid: int) -> str | None:
    """Return OS process start timestamp (sandbox-safe libproc on macOS, /proc on Linux, `ps` fallback)."""
    if pid <= 0:
        return None
    darwin = _darwin_proc_info(pid)
    if darwin is not None:
        return darwin[2]
    if sys.platform.startswith("linux"):
        fields = _linux_stat_fields(pid)
        if fields is not None and len(fields) > 19:
            return f"{_linux_boot_id()}:{fields[19]}"
        return None
    try:
        proc = subprocess.run(
            ["ps", "-p", str(pid), "-o", "lstart="],
            capture_output=True,
            text=True,
            timeout=2,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if proc.returncode != 0:
        return None
    out = proc.stdout.strip()
    return out or None


def _parent_and_comm(pid: int) -> tuple[int, str] | None:
    """Return (ppid, comm) for `pid` via libproc (macOS) or `ps`, or None if unavailable."""
    if pid <= 1:
        return None
    darwin = _darwin_proc_info(pid)
    if darwin is not None:
        return darwin[0], darwin[1]
    try:
        proc = subprocess.run(
            ["ps", "-p", str(pid), "-o", "ppid=,comm="],
            capture_output=True,
            text=True,
            timeout=2,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if proc.returncode != 0:
        return None
    parts = proc.stdout.strip().split(None, 1)
    if len(parts) != 2 or not parts[0].isdigit():
        return None
    return int(parts[0]), parts[1].strip().lower()


_SHELL_NAMES = frozenset({"sh", "zsh", "bash", "dash", "fish", "python", "python3", "env"})


def find_long_lived_ancestor_pid(harness: str | None = None) -> int | None:
    """Walk process ancestors to find the enclosing long-lived harness (skipping transient shells)."""
    hint = (harness or "").strip().lower()
    hint_tokens: tuple[str, ...] = ()
    if hint == "agy":
        hint_tokens = ("antigravity", "language_server", "agy")
    elif hint == "claude":
        hint_tokens = ("claude",)
    elif hint == "pi":
        hint_tokens = ("pi", "node")
    elif hint == "opencode":
        hint_tokens = ("opencode", "bun", "node")
    elif hint:
        hint_tokens = (hint,)

    cur = os.getppid()
    first_non_shell: int | None = None
    visited: set[int] = set()
    for _ in range(16):
        if cur <= 1 or cur in visited:
            break
        visited.add(cur)
        info = _parent_and_comm(cur)
        if info is None:
            break
        ppid, comm = info
        base = comm.rsplit("/", 1)[-1].lstrip("-")
        if hint_tokens and any(tok in base for tok in hint_tokens):
            return cur
        if first_non_shell is None and base not in _SHELL_NAMES:
            first_non_shell = cur
        cur = ppid
    return first_non_shell


def resolve_owner_pid(
    explicit_pid: int | None = None,
    harness: str | None = None,
) -> tuple[int, str]:
    """Return (pid, pid_start) for the owning harness process."""
    pid = explicit_pid
    if pid is None:
        env_pid = os.environ.get("AGENT_BUS_OWNER_PID", "").strip()
        if env_pid.isdigit() and int(env_pid) > 0:
            pid = int(env_pid)
    if pid is None:
        pid = find_long_lived_ancestor_pid(harness)
    if pid is None:
        ppid = os.getppid()
        pid = ppid if ppid > 1 else os.getpid()
    start = pid_start_time(pid)
    if start is None:
        pid = os.getpid()
        start = pid_start_time(pid) or "unknown"
    return pid, start
