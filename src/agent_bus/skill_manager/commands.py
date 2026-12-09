"""Confirmation-gated, code-owned subprocess adapters for skill sources."""

from __future__ import annotations

import os
import re
import selectors
import shlex
import shutil
import signal
import subprocess
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Mapping, Sequence


@dataclass(frozen=True)
class CommandPreview:
    command_id: str
    argv: tuple[str, ...]
    cwd: str
    environment: tuple[tuple[str, str], ...]
    network: bool


@dataclass(frozen=True)
class CommandResult:
    command_id: str
    argv: tuple[str, ...]
    cwd: str
    returncode: int
    stdout: str
    stderr: str


@dataclass(frozen=True)
class _CommandSpec:
    arguments: tuple[str, ...]
    cwd: str
    environment: dict[str, str]


class OperationDeclined(RuntimeError):
    """Raised when the user declines an external operation."""


class CommandUnavailable(RuntimeError):
    """Raised when an allowlisted executable is not installed."""


class CommandFailed(RuntimeError):
    """Raised when an allowlisted process exits unsuccessfully."""

    def __init__(self, command_id: str, returncode: int) -> None:
        super().__init__(f"{command_id} exited with status {returncode}")
        self.command_id = command_id
        self.returncode = returncode


class CommandTimedOut(CommandFailed):
    """Raised when an allowlisted process exceeds its timeout."""

    def __init__(self, command_id: str, timeout_s: int) -> None:
        super().__init__(command_id, -1)
        self.args = (f"{command_id} exceeded its {timeout_s}s timeout",)
        self.timeout_s = timeout_s


class CommandOutputTooLarge(CommandFailed):
    """Raised when a process exceeds the captured-output limit."""

    def __init__(self, command_id: str) -> None:
        super().__init__(command_id, -1)
        self.args = (f"{command_id} exceeded the output limit",)


@dataclass(frozen=True)
class _Command:
    executable: str
    network: bool
    build: Callable[[Sequence[str]], _CommandSpec]


_PACKAGE_RE = re.compile(r"^(?:@[A-Za-z0-9._-]+/)?[A-Za-z0-9._-]+$")
_SKILL_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._ -]{0,119}$")
_VERSION_RE = re.compile(r"^v?(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$")
_COMMIT_RE = re.compile(r"^(?:[0-9a-f]{40}|[0-9a-f]{64})$")
_TARGET_ARGS = {"agy": "antigravity", "claude": "claude-code", "opencode": "opencode", "pi": "pi"}
_MAX_TIMEOUT = 300
_MAX_OUTPUT_BYTES = 1024 * 1024
_READ_CHUNK_BYTES = 64 * 1024


def _text(value: str, name: str) -> str:
    if not isinstance(value, str) or not value or len(value) > 4096 or not value.isprintable():
        raise ValueError(f"{name} must be a non-empty printable string")
    return value


def _https_repository(value: str) -> str:
    value = _text(value, "repository")
    if not value.startswith("https://") or any(char in value for char in "@?#\\"):
        raise ValueError("repository must be an HTTPS URL without credentials, query, or fragment")
    host_and_path = value[len("https://"):]
    host, separator, path = host_and_path.partition("/")
    if not separator or not re.fullmatch(r"[A-Za-z0-9.-]+(?::[0-9]{1,5})?", host):
        raise ValueError("repository must have a valid HTTPS host and path")
    if not path or path.startswith("-") or ".." in path.split("/"):
        raise ValueError("repository path is invalid")
    return value


def _staging_root(value: str) -> Path:
    value = _text(value, "staging root")
    path = Path(value)
    if not path.is_absolute() or ".." in path.parts or not path.name.startswith("skill-manager-"):
        raise ValueError("staging root must be an absolute skill-manager-* directory")
    if path.is_symlink() or not path.is_dir():
        raise ValueError("staging root must be an existing real directory")
    return path.resolve(strict=True)


def _git_environment(root: Path) -> dict[str, str]:
    home = root / "home"
    temp = root / "tmp"
    template = root / "empty-template"
    if not home.is_dir() or not temp.is_dir() or not template.is_dir():
        raise ValueError("git staging home, temp, and empty-template directories must exist")
    return {
        "HOME": str(home),
        "TMPDIR": str(temp),
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CONFIG_GLOBAL": os.devnull,
        "GIT_TERMINAL_PROMPT": "0",
        "GIT_LFS_SKIP_SMUDGE": "1",
        "GIT_ALLOW_PROTOCOL": "https",
        "GIT_TEMPLATE_DIR": str(template),
    }


def _git_repo(root: Path) -> Path:
    repo = root / "git"
    if repo.is_symlink() or not repo.is_dir():
        raise ValueError("staged git repository does not exist as a real directory")
    return repo.resolve(strict=True)


def _build_git_init(arguments: Sequence[str]) -> _CommandSpec:
    if len(arguments) != 1:
        raise ValueError("git-init expects a staging root")
    root = _staging_root(arguments[0])
    repo = root / "git"
    if repo.exists() or repo.is_symlink():
        raise ValueError("git staging destination already exists")
    return _CommandSpec(("init", "--quiet", str(repo)), str(root), _git_environment(root))


def _build_git_remote(arguments: Sequence[str]) -> _CommandSpec:
    if len(arguments) != 2:
        raise ValueError("git-remote expects repository and staging root")
    repository = _https_repository(arguments[0])
    root = _staging_root(arguments[1])
    repo = _git_repo(root)
    return _CommandSpec(
        ("-C", str(repo), "remote", "add", "origin", repository),
        str(root),
        _git_environment(root),
    )


def _build_git_fetch(arguments: Sequence[str]) -> _CommandSpec:
    if len(arguments) != 2:
        raise ValueError("git-fetch expects a full commit SHA and staging root")
    ref, staging_root = (_text(value, "git-fetch argument") for value in arguments)
    if not _COMMIT_RE.fullmatch(ref):
        raise ValueError("git ref must be a full 40- or 64-character commit SHA")
    root = _staging_root(staging_root)
    repo = _git_repo(root)
    argv = (
        "-c", "http.followRedirects=false",
        "-c", "protocol.allow=never",
        "-c", "protocol.https.allow=always",
        "-C", str(repo), "fetch", "--depth=1", "--no-tags", "origin", ref,
    )
    return _CommandSpec(argv, str(root), _git_environment(root))


def _build_git_checkout(arguments: Sequence[str]) -> _CommandSpec:
    if len(arguments) != 1:
        raise ValueError("git-checkout expects a staging root")
    root = _staging_root(arguments[0])
    repo = _git_repo(root)
    return _CommandSpec(("-C", str(repo), "checkout", "--detach", "--quiet", "FETCH_HEAD"), str(root), _git_environment(root))


def _build_npm_pack(arguments: Sequence[str]) -> _CommandSpec:
    if len(arguments) != 3:
        raise ValueError("npm-pack expects package, exact version, and staging root")
    package, version, staging_root = (_text(value, "npm-pack argument") for value in arguments)
    if not _PACKAGE_RE.fullmatch(package) or package.startswith("-"):
        raise ValueError("npm package name is invalid")
    if not _VERSION_RE.fullmatch(version):
        raise ValueError("npm version must be an exact semantic version")
    root = _staging_root(staging_root)
    destination = root / "npm"
    if destination.is_symlink() or not destination.is_dir():
        raise ValueError("npm staging destination must be a real directory")
    home = root / "home"
    temp = root / "tmp"
    if not home.is_dir() or not temp.is_dir():
        raise ValueError("npm staging home and temp directories must exist")
    env = {
        "HOME": str(home),
        "TMPDIR": str(temp),
        "npm_config_userconfig": os.devnull,
        "npm_config_globalconfig": os.devnull,
        "npm_config_cache": str(root / "npm-cache"),
        "npm_config_ignore_scripts": "true",
        "npm_config_audit": "false",
        "npm_config_fund": "false",
        "CI": "1",
    }
    args = ("pack", "--ignore-scripts", "--json", "--pack-destination", str(destination), f"{package}@{version}")
    return _CommandSpec(args, str(root), env)


def _build_skills_add(arguments: Sequence[str]) -> _CommandSpec:
    if len(arguments) != 4:
        raise ValueError("skills-add expects repository, skill id, harness, and staging root")
    repository, skill, harness, staging_root = (_text(value, "skills-add argument") for value in arguments)
    repository = _https_repository(repository)
    if not _SKILL_NAME_RE.fullmatch(skill):
        raise ValueError("skills-cli skill name is invalid")
    if harness not in _TARGET_ARGS:
        raise ValueError(f"unsupported skills-cli harness: {harness}")
    root = _staging_root(staging_root)
    home = root / "home"
    temp = root / "tmp"
    if not home.is_dir() or not temp.is_dir():
        raise ValueError("skills-cli staging home and temp directories must exist")
    env = {
        "HOME": str(home),
        "TMPDIR": str(temp),
        "XDG_CONFIG_HOME": str(home / ".config"),
        "XDG_DATA_HOME": str(home / ".local" / "share"),
        "XDG_CACHE_HOME": str(home / ".cache"),
        "XDG_STATE_HOME": str(home / ".local" / "state"),
        "CODEX_HOME": str(home / ".codex"),
        "CLAUDE_CONFIG_DIR": str(home / ".claude"),
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CONFIG_GLOBAL": os.devnull,
        "GIT_TERMINAL_PROMPT": "0",
        "GIT_ALLOW_PROTOCOL": "https",
        "DISABLE_TELEMETRY": "1",
        "DO_NOT_TRACK": "1",
        "CI": "1",
    }
    args = ("add", repository, "--skill", skill, "--agent", _TARGET_ARGS[harness], "--global", "--yes", "--copy")
    return _CommandSpec(args, str(root), env)


_COMMANDS = {
    "git-init": _Command("git", False, _build_git_init),
    "git-remote": _Command("git", False, _build_git_remote),
    "git-fetch": _Command("git", True, _build_git_fetch),
    "git-checkout": _Command("git", False, _build_git_checkout),
    "npm-pack": _Command("npm", True, _build_npm_pack),
    "skills-add": _Command("skills", True, _build_skills_add),
}
COMMAND_IDS = frozenset(_COMMANDS)
Confirm = Callable[[CommandPreview], bool]


def _which_absolute(name: str) -> str | None:
    configured = os.environ.get("PATH", os.defpath)
    paths = [entry for entry in configured.split(os.pathsep) if entry and os.path.isabs(entry)]
    if not paths:
        paths = [entry for entry in os.defpath.split(os.pathsep) if entry and os.path.isabs(entry)]
    if not paths:
        return None
    located = shutil.which(name, path=os.pathsep.join(paths))
    return located if located is not None and os.path.isabs(located) else None


def _child_environment(overrides: Mapping[str, str], executable: str, command_id: str) -> dict[str, str]:
    paths = [os.path.dirname(os.path.abspath(executable))]
    dependencies = ("node", "git") if command_id == "skills-add" else ("node",) if command_id == "npm-pack" else ()
    for name in dependencies:
        located = _which_absolute(name)
        if located:
            parent = os.path.dirname(os.path.abspath(located))
            if parent not in paths:
                paths.append(parent)
    paths.extend(entry for entry in os.defpath.split(os.pathsep) if entry and os.path.isabs(entry))
    environment = {"PATH": os.pathsep.join(dict.fromkeys(paths)), "LANG": "C", "LC_ALL": "C"}
    environment.update(overrides)
    return environment


def format_preview(preview: CommandPreview) -> str:
    """Render the exact command, working directory, network status, and overrides for approval."""
    lines = [
        shlex.join(preview.argv),
        f"cwd: {preview.cwd}",
        f"network: {'yes' if preview.network else 'no'}",
    ]
    lines.extend(f"env {key}={value}" for key, value in preview.environment)
    return "\n".join(lines)


def _terminate(proc: subprocess.Popen[bytes]) -> None:
    if proc.poll() is not None:
        return
    try:
        if os.name == "posix":
            os.killpg(proc.pid, signal.SIGTERM)
        else:
            proc.terminate()
        proc.wait(timeout=1)
    except (OSError, subprocess.TimeoutExpired):
        try:
            if os.name == "posix":
                os.killpg(proc.pid, signal.SIGKILL)
            else:
                proc.kill()
        except OSError:
            pass
        try:
            proc.wait(timeout=1)
        except subprocess.TimeoutExpired:
            pass


def _capture_process(
    argv: tuple[str, ...],
    *,
    cwd: str,
    environment: dict[str, str],
    timeout_s: int,
    command_id: str,
) -> tuple[int, str, str]:
    proc = subprocess.Popen(
        argv,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        cwd=cwd,
        env=environment,
        shell=False,
        start_new_session=(os.name == "posix"),
    )
    assert proc.stdout is not None and proc.stderr is not None
    outputs = {"stdout": bytearray(), "stderr": bytearray()}
    selector = selectors.DefaultSelector()
    selector.register(proc.stdout, selectors.EVENT_READ, "stdout")
    selector.register(proc.stderr, selectors.EVENT_READ, "stderr")
    deadline = time.monotonic() + timeout_s
    try:
        while selector.get_map():
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                _terminate(proc)
                raise CommandTimedOut(command_id, timeout_s)
            for key, _ in selector.select(remaining):
                chunk = os.read(key.fileobj.fileno(), _READ_CHUNK_BYTES)
                if not chunk:
                    selector.unregister(key.fileobj)
                    key.fileobj.close()
                    continue
                total = sum(len(value) for value in outputs.values())
                if total + len(chunk) > _MAX_OUTPUT_BYTES:
                    _terminate(proc)
                    raise CommandOutputTooLarge(command_id)
                outputs[key.data].extend(chunk)
        remaining = max(0, deadline - time.monotonic())
        try:
            returncode = proc.wait(timeout=remaining)
        except subprocess.TimeoutExpired as exc:
            _terminate(proc)
            raise CommandTimedOut(command_id, timeout_s) from exc
    finally:
        selector.close()
        if proc.poll() is None:
            _terminate(proc)
        if proc.stdout and not proc.stdout.closed:
            proc.stdout.close()
        if proc.stderr and not proc.stderr.closed:
            proc.stderr.close()
    return returncode, outputs["stdout"].decode("utf-8", errors="replace"), outputs["stderr"].decode("utf-8", errors="replace")


def run_command(
    command_id: str,
    arguments: Sequence[str],
    *,
    confirm: Confirm,
    timeout_s: int = 60,
) -> CommandResult:
    """Run one allowlisted operation after displaying its exact argv for approval."""
    command = _COMMANDS.get(command_id)
    if command is None:
        raise ValueError(f"unknown skill-manager command: {command_id}")
    if not callable(confirm):
        raise TypeError("confirm must be a callback")
    if type(timeout_s) is not int or not 1 <= timeout_s <= _MAX_TIMEOUT:
        raise ValueError(f"timeout_s must be between 1 and {_MAX_TIMEOUT}")

    spec = command.build(tuple(arguments))
    located = _which_absolute(command.executable)
    if located is None:
        raise CommandUnavailable(f"required executable not found: {command.executable}")
    executable = os.path.abspath(located)
    if not Path(executable).is_file() or not os.access(executable, os.X_OK):
        raise CommandUnavailable(f"required executable is not runnable: {command.executable}")
    argv = (executable, *spec.arguments)
    environment = _child_environment(spec.environment, executable, command_id)
    preview = CommandPreview(command_id, argv, spec.cwd, tuple(sorted(environment.items())), command.network)
    if confirm(preview) is not True:
        raise OperationDeclined(f"user declined {command_id}")

    returncode, stdout, stderr = _capture_process(
        argv,
        cwd=spec.cwd,
        environment=environment,
        timeout_s=timeout_s,
        command_id=command_id,
    )
    if returncode != 0:
        raise CommandFailed(command_id, returncode)
    return CommandResult(command_id, argv, spec.cwd, returncode, stdout, stderr)
