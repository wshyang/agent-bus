"""Filesystem paths and project detection for agent-bus (strictly local, sandbox-safe)."""

from __future__ import annotations

import os
import re
import stat
import subprocess
from pathlib import Path

_SAFE_NAME_RE = re.compile(r"[^A-Za-z0-9._-]+")
_PROJECT_RE = re.compile(r"^[A-Za-z0-9._-]{1,128}$")


def bus_root(override: str | Path | None = None) -> Path:
    if override is not None:
        return Path(override).expanduser()
    env_dir = os.environ.get("AGENT_BUS_DIR", "").strip()
    if env_dir:
        return Path(env_dir).expanduser()
    return Path(f"/tmp/agent-bus-{os.getuid()}")


def ensure_root(override: str | Path | None = None) -> Path:
    root = bus_root(override)
    if root.is_symlink():
        raise PermissionError(f"Refusing symlinked bus root: {root}")
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    st = root.lstat()
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
        raise PermissionError(f"Bus root is not a regular directory: {root}")
    if st.st_uid != os.getuid():
        raise PermissionError(
            f"Bus root {root} is owned by uid {st.st_uid}, expected {os.getuid()}"
        )
    if stat.S_IMODE(st.st_mode) != 0o700:
        os.chmod(root, 0o700)
    for sub in ("spools", "waiters", "artifacts", "worktrees", "context-packs"):
        sub_path = root / sub
        if sub_path.is_symlink():
            raise PermissionError(f"Refusing symlinked bus subdirectory: {sub_path}")
        sub_path.mkdir(mode=0o700, exist_ok=True)
        if stat.S_IMODE(sub_path.lstat().st_mode) != 0o700:
            os.chmod(sub_path, 0o700)
    return root


def db_path(root: Path | None = None) -> Path:
    return ensure_root(root) / "bus.db"


def spools_dir(root: Path | None = None) -> Path:
    return ensure_root(root) / "spools"


def waiters_dir(root: Path | None = None) -> Path:
    return ensure_root(root) / "waiters"


def artifacts_dir(root: Path | None = None) -> Path:
    return ensure_root(root) / "artifacts"


def worktrees_dir(root: Path | None = None) -> Path:
    return ensure_root(root) / "worktrees"


def context_packs_dir(root: Path | None = None) -> Path:
    return ensure_root(root) / "context-packs"


def archive_dir(override: str | Path | None = None) -> Path:
    if override is not None:
        return Path(override).expanduser()
    return Path.home() / ".local" / "state" / "agent-bus" / "archive"


def safe_spool_name(session_id: str) -> str:
    cleaned = _SAFE_NAME_RE.sub("_", session_id.strip())
    if not cleaned:
        raise ValueError("Empty session_id cannot map to spool filename")
    return f"{cleaned}.ndjson"


def spool_path(session_id: str, root: Path | None = None) -> Path:
    return spools_dir(root) / safe_spool_name(session_id)


def waiter_lock_path(session_id: str, root: Path | None = None) -> Path:
    cleaned = _SAFE_NAME_RE.sub("_", session_id.strip())
    if not cleaned:
        raise ValueError("Empty session_id cannot map to waiter lock filename")
    return waiters_dir(root) / f"{cleaned}.lock"


def daemon_lock_path(root: Path | None = None) -> Path:
    return ensure_root(root) / "daemon.lock"


def normalize_project(project: str) -> str:
    cleaned = project.strip()
    if not cleaned or not _PROJECT_RE.match(cleaned):
        raise ValueError(
            f"Invalid project slug {project!r}: must match {_PROJECT_RE.pattern}"
        )
    return cleaned


def _git_stdout(target: str, *args: str) -> str | None:
    try:
        proc = subprocess.run(
            ["git", "-C", target, *args],
            capture_output=True,
            text=True,
            timeout=2,
            check=False,
        )
        if proc.returncode == 0:
            val = proc.stdout.strip()
            return val or None
    except (OSError, subprocess.SubprocessError):
        pass
    return None


def _resolve_git_common_dir(target: str) -> Path | None:
    raw = _git_stdout(target, "rev-parse", "--git-common-dir")
    if not raw:
        return None
    p = Path(raw)
    if not p.is_absolute():
        p = Path(target) / p
    return p.resolve()


def detect_repo_root(cwd: str | Path | None = None) -> Path | None:
    """Return the canonical main repository root across linked Git worktrees."""
    target = str(Path(cwd).expanduser().resolve()) if cwd else os.getcwd()
    common = _resolve_git_common_dir(target)
    if common is not None and common.name == ".git":
        return common.parent
    top = _git_stdout(target, "rev-parse", "--show-toplevel")
    if top:
        return Path(top).resolve()
    return None


def detect_toplevel(cwd: str | Path | None = None) -> Path | None:
    """Git toplevel of cwd (a linked worktree's own root); None outside a repo."""
    target = str(Path(cwd).expanduser().resolve()) if cwd else os.getcwd()
    top = _git_stdout(target, "rev-parse", "--show-toplevel")
    return Path(top).resolve() if top else None


def detect_work_root(cwd: str | Path | None = None) -> Path:
    """Where agent-local `.agent-bus/` files live: git toplevel, else cwd itself."""
    return detect_toplevel(cwd) or (Path(cwd).expanduser().resolve() if cwd else Path(os.getcwd()).resolve())


def handoff_dir(work_root: str | Path) -> Path:
    return Path(work_root) / ".agent-bus" / "handoff"


def ensure_agent_bus_gitignored(work_root: str | Path) -> bool:
    """Append `.agent-bus/` to <work_root>/.gitignore if no entry covers it.

    In a linked worktree the toplevel .gitignore is the same tracked file as
    the main repo root .gitignore. Returns True when the file was changed.
    """
    gi = Path(work_root) / ".gitignore"
    existing = gi.read_text(encoding="utf-8") if gi.exists() else ""
    for line in existing.splitlines():
        if line.strip() in (".agent-bus", ".agent-bus/"):
            return False
    prefix = "" if not existing or existing.endswith("\n") else "\n"
    with gi.open("a", encoding="utf-8") as fh:
        fh.write(f"{prefix}.agent-bus/\n")
    return True


def detect_project(cwd: str | Path | None = None) -> str:
    target = str(Path(cwd).expanduser().resolve()) if cwd else os.getcwd()
    common = _resolve_git_common_dir(target)
    if common is not None:
        raw_name: str | None = None
        if common.name == ".git":
            raw_name = common.parent.name
        elif common.name.endswith(".git") and len(common.name) > 4:
            raw_name = common.name[:-4]
        if raw_name:
            slug = _SAFE_NAME_RE.sub("_", raw_name).strip("_")
            if slug:
                return slug[:128]
    top = _git_stdout(target, "rev-parse", "--show-toplevel")
    if top:
        slug = _SAFE_NAME_RE.sub("_", Path(top).name).strip("_")
        if slug:
            return slug[:128]
    return "_global"
