"""Private per-user manifest used to distinguish updates from local edits."""

from __future__ import annotations

import json
import os
import stat
import tempfile
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from typing import Any

from .catalog import SUPPORTED_HARNESSES

_SCHEMA_VERSION = 1
_MAX_STATE_BYTES = 1024 * 1024


class StateError(RuntimeError):
    """Raised when the manager state is malformed or unsafe to access."""


@dataclass(frozen=True)
class ManagedInstall:
    target: str
    skill_id: str
    path: str
    source_revision: str
    content_sha256: str

    @property
    def key(self) -> str:
        return f"{self.target}:{self.skill_id}:{self.path}"


def _unique_object(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"duplicate state key: {key}")
        result[key] = value
    return result


def _text(value: Any, field: str) -> str:
    if not isinstance(value, str) or not value or len(value) > 4096 or not value.isprintable():
        raise StateError(f"state {field} must be a non-empty printable string")
    return value


class StateStore:
    def __init__(self, home: Path, state_home: Path | None = None) -> None:
        self.home = Path(home).expanduser().resolve()
        configured = state_home or (Path(os.environ["XDG_STATE_HOME"]).expanduser() if os.environ.get("XDG_STATE_HOME") else self.home / ".local" / "state")
        configured = Path(configured).expanduser()
        if not configured.is_absolute():
            raise StateError("XDG_STATE_HOME must be absolute")
        self.state_home = Path(os.path.abspath(configured))
        self.directory = self.state_home / "agent-bus" / "skill-manager"
        self.path = self.directory / "state.json"
        self._installs: dict[str, ManagedInstall] = {}

    def _decode(self, raw: Any) -> dict[str, ManagedInstall]:
        if not isinstance(raw, dict) or set(raw) != {"schema_version", "installations"}:
            raise StateError("state file has unsupported fields")
        if type(raw["schema_version"]) is not int or raw["schema_version"] != _SCHEMA_VERSION:
            raise StateError("state schema version is unsupported")
        installs = raw["installations"]
        if not isinstance(installs, list):
            raise StateError("state installations must be an array")
        result: dict[str, ManagedInstall] = {}
        for item in installs:
            if not isinstance(item, dict) or set(item) != {
                "target", "skill_id", "path", "source_revision", "content_sha256"
            }:
                raise StateError("state installation record has unsupported fields")
            install = ManagedInstall(
                target=_text(item["target"], "target"),
                skill_id=_text(item["skill_id"], "skill_id"),
                path=_text(item["path"], "path"),
                source_revision=_text(item["source_revision"], "source_revision"),
                content_sha256=_text(item["content_sha256"], "content_sha256"),
            )
            if install.target not in SUPPORTED_HARNESSES:
                raise StateError(f"unsupported state target: {install.target}")
            if not install.skill_id or any(not (c.isalnum() or c == "-") for c in install.skill_id):
                raise StateError("state skill_id is invalid")
            relative_path = PurePosixPath(install.path)
            if relative_path.is_absolute() or ".." in relative_path.parts or "\\" in install.path:
                raise StateError("state path must be relative and cannot traverse parents")
            if len(install.content_sha256) != 64 or any(c not in "0123456789abcdef" for c in install.content_sha256):
                raise StateError("state content_sha256 must be lowercase SHA-256")
            if install.key in result:
                raise StateError(f"duplicate state installation: {install.key}")
            result[install.key] = install
        return result

    def load(self) -> "StateStore":
        self._check_directories(create=False)
        if not self.path.exists() and not self.path.is_symlink():
            self._installs = {}
            return self
        if self.path.is_symlink():
            raise StateError("state file must not be a symlink")
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
        try:
            fd = os.open(self.path, flags)
            with os.fdopen(fd, "rb") as stream:
                info = os.fstat(stream.fileno())
                if not stat.S_ISREG(info.st_mode):
                    raise StateError("state path is not a regular file")
                if info.st_size > _MAX_STATE_BYTES:
                    raise StateError("state file exceeds size limit")
                raw_bytes = stream.read(_MAX_STATE_BYTES + 1)
            if len(raw_bytes) > _MAX_STATE_BYTES:
                raise StateError("state file exceeds size limit")
            raw = json.loads(raw_bytes.decode("utf-8"), object_pairs_hook=_unique_object)
            self._installs = self._decode(raw)
        except StateError:
            raise
        except (OSError, UnicodeError, json.JSONDecodeError, ValueError, RecursionError) as exc:
            raise StateError(f"could not read state file: {exc}") from exc
        return self

    def relative_path(self, path: Path) -> str:
        path = Path(os.path.abspath(Path(path)))
        try:
            relative = path.relative_to(self.home)
        except ValueError as exc:
            raise StateError("managed installation path must be under the user's home") from exc
        if any(part == ".." for part in relative.parts):
            raise StateError("managed installation path is invalid")
        return relative.as_posix()

    def get(self, target: str, skill_id: str, path: Path) -> ManagedInstall | None:
        relative = self.relative_path(path)
        key = f"{target}:{skill_id}:{relative}"
        exact = self._installs.get(key)
        if exact is not None:
            return exact
        return next(
            (item for item in self._installs.values() if item.skill_id == skill_id and item.path == relative),
            None,
        )

    def record(self, target: str, skill_id: str, path: Path, source_revision: str, content_sha256: str) -> None:
        install = ManagedInstall(
            target=_text(target, "target"),
            skill_id=_text(skill_id, "skill_id"),
            path=self.relative_path(path),
            source_revision=_text(source_revision, "source_revision"),
            content_sha256=_text(content_sha256, "content_sha256"),
        )
        if len(install.content_sha256) != 64 or any(c not in "0123456789abcdef" for c in install.content_sha256):
            raise StateError("content_sha256 must be lowercase SHA-256")
        for key, current in list(self._installs.items()):
            if current.skill_id == install.skill_id and current.path == install.path:
                self._installs[key] = ManagedInstall(
                    current.target, current.skill_id, current.path, current.source_revision, install.content_sha256
                )
        self._installs[install.key] = install

    def _check_directories(self, *, create: bool) -> None:
        if self.home.is_symlink() or not self.home.is_dir():
            raise StateError("user home must be a real directory")
        try:
            relative = self.state_home.relative_to(self.home)
        except ValueError:
            current = self.state_home
            if current.is_symlink():
                raise StateError(f"state directory must not be a symlink: {current}")
            if not current.exists():
                if not create:
                    return
                current.mkdir(mode=0o700, parents=True)
            elif not current.is_dir():
                raise StateError(f"state path is not a directory: {current}")
            relative_parts = ("agent-bus", "skill-manager")
        else:
            current = self.home
            relative_parts = (*relative.parts, "agent-bus", "skill-manager")
        for part in relative_parts:
            current = current / part
            if current.is_symlink():
                raise StateError(f"state directory must not be a symlink: {current}")
            if current.exists():
                if not current.is_dir():
                    raise StateError(f"state path is not a directory: {current}")
            elif create:
                current.mkdir(mode=0o700)
        if current == self.directory and current.exists():
            current.chmod(0o700)

    def _ensure_directory(self) -> None:
        self._check_directories(create=True)

    def save(self) -> None:
        self._ensure_directory()
        if self.path.is_symlink():
            raise StateError("state file must not be a symlink")
        payload = {
            "schema_version": _SCHEMA_VERSION,
            "installations": [
                {
                    "target": item.target,
                    "skill_id": item.skill_id,
                    "path": item.path,
                    "source_revision": item.source_revision,
                    "content_sha256": item.content_sha256,
                }
                for _, item in sorted(self._installs.items())
            ],
        }
        encoded = (json.dumps(payload, indent=2, sort_keys=True) + "\n").encode("utf-8")
        if len(encoded) > _MAX_STATE_BYTES:
            raise StateError("state file exceeds size limit")
        fd, temp_name = tempfile.mkstemp(prefix=".state-", suffix=".tmp", dir=self.directory)
        try:
            os.fchmod(fd, 0o600)
            with os.fdopen(fd, "wb") as stream:
                stream.write(encoded)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(temp_name, self.path)
            directory_fd = os.open(self.directory, os.O_RDONLY)
            try:
                os.fsync(directory_fd)
            finally:
                os.close(directory_fd)
        except OSError:
            try:
                os.unlink(temp_name)
            except OSError:
                pass
            raise
