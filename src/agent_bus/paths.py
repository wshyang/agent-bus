"""Filesystem paths and project detection for agent-bus (strictly local, sandbox-safe)."""

from __future__ import annotations

import os
import re
import stat
import subprocess
import tempfile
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


def is_bare_repo(cwd: str | Path | None = None) -> bool:
    target = str(Path(cwd).expanduser().resolve()) if cwd else os.getcwd()
    return _git_stdout(target, "rev-parse", "--is-bare-repository") == "true"


def resolve_handoff_base(
    cwd: str | Path | None = None, override_dir: str | Path | None = None,
) -> tuple[Path, Path | None]:
    """Return (base_dir, git_main_root) for `.agent-bus/handoff/` placement.

    Base is the canonical main repo root across linked worktrees (submodules
    resolve to their own toplevel via detect_repo_root's fallback), the
    override dir when given, else cwd; bare/non-Git dirs give git root None.
    """
    if override_dir is not None:
        base = Path(override_dir).expanduser().resolve()
        return base, (None if is_bare_repo(base) else detect_repo_root(base))
    cur = Path(cwd).expanduser().resolve() if cwd else Path(os.getcwd()).resolve()
    if is_bare_repo(cur):
        return cur, None
    repo = detect_repo_root(cur)
    return (repo or cur), repo


def handoff_dir(base: str | Path) -> Path:
    return Path(base) / ".agent-bus" / "handoff"


def ensure_gitignored(main_repo_root: Path, entry: str = ".agent-bus/", *, local_exclude: bool = False) -> bool:
    """Ensure `entry` is git-ignored; return True when a file was modified.

    `git check-ignore` runs first — if already ignored via .gitignore,
    .git/info/exclude, or global excludes, nothing is written. Otherwise the
    entry is appended atomically to <main-repo-root>/.gitignore, or to
    <git-common-dir>/info/exclude when local_exclude. Symlinked targets are
    refused (OSError).
    """
    try:
        proc = subprocess.run(
            ["git", "-C", str(main_repo_root), "check-ignore", "-q", entry],
            capture_output=True, timeout=2, check=False,
        )
        if proc.returncode == 0:
            return False
    except (OSError, subprocess.SubprocessError):
        pass
    if local_exclude:
        common = _resolve_git_common_dir(str(main_repo_root))
        if common is None:
            return False
        target = common / "info" / "exclude"
    else:
        target = Path(main_repo_root) / ".gitignore"
    if target.is_symlink():
        raise OSError(f"refusing symlinked ignore file: {target}")
    existing = target.read_bytes() if target.exists() else b""
    lines = {ln.strip() for ln in existing.decode("utf-8", "replace").splitlines()}
    if entry in lines or entry.rstrip("/") in lines:
        return False
    prefix = b"\n" if existing and not existing.endswith(b"\n") else b""
    payload = existing + prefix + (entry + "\n").encode("utf-8")
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(dir=str(target.parent), prefix=".agent-bus-")
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(payload)
        if target.exists():
            os.chmod(tmp_name, target.stat().st_mode & 0o777)
        os.replace(tmp_name, target)
    except BaseException:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise
    return True


def ensure_handoff_dir(
    cwd: str | Path | None = None, *,
    override_dir: str | Path | None = None,
    update_gitignore: bool = True,
    local_exclude: bool = False,
) -> tuple[Path, bool]:
    """Create <base>/.agent-bus/handoff (0700); return (dir, gitignore_updated)."""
    base, git_root = resolve_handoff_base(cwd, override_dir)
    updated = False
    if git_root is not None and update_gitignore:
        updated = ensure_gitignored(git_root, ".agent-bus/", local_exclude=local_exclude)
    agent_bus_dir = base / ".agent-bus"
    hd = agent_bus_dir / "handoff"
    for d in (agent_bus_dir, hd):
        if d.is_symlink():
            raise OSError(f"refusing symlinked handoff dir: {d}")
    agent_bus_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    hd.mkdir(mode=0o700, parents=True, exist_ok=True)
    if agent_bus_dir.is_symlink() or hd.is_symlink():
        raise OSError(f"refusing symlinked handoff dir: {hd}")
    return hd, updated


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
