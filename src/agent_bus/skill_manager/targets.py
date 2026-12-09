"""Harness-specific skill discovery and atomic skill-directory updates."""

from __future__ import annotations

import json
import os
import shutil
import uuid
import warnings
from dataclasses import dataclass
from pathlib import Path

from .catalog import SkillDefinition
from .sources import SourceError, tree_sha256


@dataclass(frozen=True)
class TargetAdapter:
    id: str
    name: str
    primary_root: Path
    discovery_roots: tuple[tuple[Path, str], ...]
    read_only_roots: tuple[Path, ...] = ()


@dataclass(frozen=True)
class Installation:
    target: str
    skill_id: str
    path: Path
    origin: str
    linked: bool
    writable: bool
    full_plugin: bool = False
    revision: str | None = None


@dataclass(frozen=True)
class InstallResult:
    action: str
    path: Path
    content_sha256: str
    warning: str | None = None


class TargetError(RuntimeError):
    """Raised when a target path cannot be safely read or written."""


class TargetConflict(TargetError):
    """Raised when existing user files differ and replacement was not approved."""


def target_adapters(home: Path | None = None, project_root: Path | None = None) -> dict[str, TargetAdapter]:
    home_input = Path(home or Path.home()).expanduser()
    home_lexical = Path(os.path.abspath(home_input))
    home = home_input.resolve()
    project = None
    if project_root is not None:
        candidate = Path(os.path.abspath(Path(project_root).expanduser()))
        try:
            relative = candidate.relative_to(home_lexical)
        except ValueError as exc:
            raise TargetError("project root must be under the user's home directory") from exc
        if not relative.parts or candidate.resolve(strict=False) == home:
            raise TargetError("project root must be a directory below the user's home")
        if not candidate.is_dir():
            raise TargetError("project root must be an existing real directory without symlink components")
        current = home_lexical
        for part in relative.parts:
            current = current / part
            if current.is_symlink():
                raise TargetError("project root must be an existing real directory without symlink components")
        project = candidate.resolve(strict=True)
        try:
            project.relative_to(home)
        except ValueError as exc:
            raise TargetError("project root must be under the user's home directory") from exc

    agents = home / ".agents" / "skills"
    claude = home / ".claude" / "skills"
    project_agents = project / ".agents" / "skills" if project else None
    project_claude = project / ".claude" / "skills" if project else None
    agy_roots = ((home / ".gemini" / "config" / "skills", "user"), (home / ".gemini" / "antigravity" / "skills", "app"))
    pi_roots = ((home / ".pi" / "agent" / "skills", "user"), (agents, "shared"))
    opencode_roots = ((home / ".config" / "opencode" / "skills", "user"), (agents, "shared"), (claude, "claude-skills-dir"))
    opencode_read_only = (claude,)
    if project_agents:
        agy_roots += ((project_agents, "project"),)
        pi_roots += ((project_agents, "project"),)
        opencode_roots += ((project_agents, "project"),)
    if project_claude:
        opencode_roots += ((project_claude, "project-claude-skills"),)
        opencode_read_only += (project_claude,)

    return {
        "agy": TargetAdapter("agy", "Agy", project_agents or home / ".gemini" / "config" / "skills", agy_roots),
        "claude": TargetAdapter(
            "claude", "Claude Code", project_claude or claude,
            ((claude, "user"),) + (((project_claude, "project"),) if project_claude else ()),
        ),
        "pi": TargetAdapter("pi", "Pi", project_agents or home / ".pi" / "agent" / "skills", pi_roots),
        "opencode": TargetAdapter(
            "opencode", "OpenCode", project_agents or home / ".config" / "opencode" / "skills",
            opencode_roots, opencode_read_only,
        ),
    }


def _has_symlink_component(path: Path, stop: Path) -> bool:
    path = Path(path)
    stop = Path(stop)
    current = path
    while current != stop and current != current.parent:
        if current.is_symlink():
            return True
        current = current.parent
    return stop.is_symlink()


def _plugin_installations(definition: SkillDefinition, target: str, home: Path) -> list[tuple[Path, str, bool, bool]]:
    source = definition.source_for(target)
    if source["type"] != "marketplace":
        return []
    provider = source["provider"]
    skill_id = source["skill"]
    if provider == "claude-code" and target == "claude":
        plugins = home / ".claude" / "plugins"
        if definition.install_mode == "full-plugin":
            cache_root = plugins / "cache" / source["marketplace"] / source["plugin"]
            if not cache_root.is_dir() or cache_root.is_symlink():
                return []
            return [
                (path, "plugin", True, False)
                for path in sorted(cache_root.iterdir(), key=lambda item: item.name)
                if path.is_dir() and not path.is_symlink()
            ]
        return [
            (plugins / "cache" / source["marketplace"] / source["plugin"] / source["version"] / "skills" / skill_id, "plugin", False, False),
            (plugins / "marketplaces" / source["marketplace"] / "skills" / skill_id, "plugin-source", False, False),
        ]
    if provider == "antigravity" and target == "agy":
        plugin = home / ".gemini" / "config" / "plugins" / source["plugin"]
        return [(plugin if definition.install_mode == "full-plugin" else plugin / "skills" / skill_id, "plugin", definition.install_mode == "full-plugin", False)]
    return []


def _package_installations(definition: SkillDefinition, target: str, home: Path) -> list[tuple[Path, str, bool, bool]]:
    source = definition.source_for(target)
    if source["type"] != "npm":
        return []
    package_parts = Path(*source["package"].split("/"))
    subpath = Path(source.get("subpath", ""))
    candidates = []
    if target == "pi":
        candidates.append(home / ".pi" / "agent" / "npm" / "node_modules" / package_parts / subpath)
    if target == "agy":
        candidates.append(home / ".gemini" / "config" / "plugins" / package_parts.name / subpath)
    return [(candidate, "package", False, False) for candidate in candidates]


def _manifest_data(plugin_root: Path) -> dict | None:
    for manifest in (plugin_root / "plugin.json", plugin_root / ".claude-plugin" / "plugin.json"):
        if not manifest.is_file() or manifest.is_symlink() or manifest.stat().st_size > 1024 * 1024:
            continue
        try:
            data = json.loads(manifest.read_text(encoding="utf-8"))
        except (OSError, UnicodeError, json.JSONDecodeError):
            continue
        if isinstance(data, dict):
            return data
    return None


def _installed_plugin_version(path: Path, source: dict[str, str], full_plugin: bool = False) -> str | None:
    if source.get("type") != "marketplace":
        return None
    root = path if full_plugin else path.parents[1]
    data = _manifest_data(root)
    if not data or data.get("name") != source["plugin"]:
        return None
    version = data.get("version")
    if not isinstance(version, str):
        return None
    if source["provider"] == "claude-code":
        if root.parent.name == source["plugin"] and root.parent.parent.name == source["marketplace"]:
            return version if root.name == version else None
        if root.parent.name == "marketplaces" and root.name == source["marketplace"]:
            return version
    elif source["provider"] == "antigravity" and root.name == source["plugin"]:
        return version
    return None


def _full_plugin_version(path: Path, source: dict[str, str]) -> str | None:
    return _installed_plugin_version(path, source, full_plugin=True)


def _plugin_revision(path: Path, source: dict[str, str], full_plugin: bool) -> str | None:
    version = _installed_plugin_version(path, source, full_plugin)
    if version:
        return version
    root = path if full_plugin else path.parents[1]
    data = _manifest_data(root)
    if data and isinstance(data.get("version"), str):
        return data["version"]
    if not full_plugin and "cache" in path.parts and len(path.parents) > 1:
        return path.parents[1].name
    return None


def discover_installations(
    definition: SkillDefinition,
    target: str,
    *,
    home: Path | None = None,
    project_root: Path | None = None,
) -> list[Installation]:
    """Find declared user-level and explicitly requested project skill copies."""
    adapters = target_adapters(home, project_root)
    if target not in adapters or target not in definition.targets:
        return []
    home_path = Path(home or Path.home()).resolve()
    adapter = adapters[target]
    candidates = [] if definition.install_mode == "full-plugin" else [
        (root / definition.id, origin, False, root not in adapter.read_only_roots)
        for root, origin in adapter.discovery_roots
    ]
    candidates.extend(_plugin_installations(definition, target, home_path))
    if target == "agy":
        candidates.extend(
            (path, "plugin", False, False)
            for path in (home_path / ".gemini" / "config" / "plugins").glob(f"*/skills/{definition.id}")
        )
    elif target == "claude":
        plugins = home_path / ".claude" / "plugins"
        source = definition.source_for(target)
        if source["type"] == "marketplace" and source["provider"] == "claude-code":
            skill_id = source["skill"]
            candidates.extend(
                (path, "plugin", False, False)
                for path in (plugins / "cache" / source["marketplace"] / source["plugin"]).glob(f"*/skills/{skill_id}")
            )
            candidates.extend(
                (path, "plugin-source", False, False)
                for path in (plugins / "marketplaces" / source["marketplace"]).glob(f"skills/{skill_id}")
            )
    candidates.extend(_package_installations(definition, target, home_path))

    found: list[Installation] = []
    resolved_paths: set[Path] = set()
    for path, origin, full_plugin, writable in candidates:
        source = definition.source_for(target)
        revision = None
        if path.is_symlink():
            valid = path.is_dir() and not full_plugin and (path / "SKILL.md").is_file()
            linked = True
        else:
            valid = (
                _full_plugin_version(path, source) is not None
                if full_plugin
                else (path.is_dir() and (path / "SKILL.md").is_file())
                or (origin == "package" and path.is_file() and path.suffix.lower() == ".md")
            )
            linked = _has_symlink_component(path, home_path)
        if valid and origin in {"plugin", "plugin-source"}:
            revision = _plugin_revision(path, source, full_plugin)
        writable = writable and not linked
        if not valid:
            continue
        resolved = path.resolve(strict=True)
        if resolved in resolved_paths:
            for index, current in enumerate(found):
                if current.path.resolve(strict=True) == resolved and writable and not current.writable:
                    found[index] = Installation(target, definition.id, path, origin, linked, True, full_plugin, revision)
                    break
            continue
        resolved_paths.add(resolved)
        found.append(Installation(target, definition.id, path, origin, linked, writable, full_plugin, revision))
    return found


def validate_skill_destination(
    target: str,
    skill_id: str,
    *,
    home: Path | None = None,
    project_root: Path | None = None,
    destination: Path,
) -> Path:
    adapters = target_adapters(home, project_root)
    if target not in adapters:
        raise TargetError(f"unsupported harness target: {target}")
    if not skill_id or not all(char.isalnum() or char == "-" for char in skill_id):
        raise TargetError("skill id contains unsupported characters")
    home_path = Path(home or Path.home()).resolve()
    adapter = adapters[target]
    target_path = Path(os.path.abspath(Path(destination)))
    allowed_roots = {adapter.primary_root}
    allowed_roots.update(
        root for root, _ in adapter.discovery_roots if root not in adapter.read_only_roots
    )
    if target_path.name != skill_id or target_path.parent not in allowed_roots:
        raise TargetError("destination is not a supported skill root for this harness")
    if _has_symlink_component(target_path, home_path):
        raise TargetError(f"refusing to write through symlink: {target_path}")
    return target_path


def _ensure_real_directory(path: Path, home: Path) -> None:
    path = Path(path)
    home = Path(home)
    try:
        relative = path.relative_to(home)
    except ValueError as exc:
        raise TargetError("target directory must be under the user's home") from exc
    current = home
    if current.is_symlink() or not current.is_dir():
        raise TargetError("user home must be a real directory")
    for part in relative.parts:
        current = current / part
        if current.is_symlink():
            raise TargetError(f"refusing to write through symlink: {current}")
        if current.exists():
            if not current.is_dir():
                raise TargetError(f"target path is not a directory: {current}")
        else:
            current.mkdir(mode=0o700)


_UNSET_HASH = object()


def _current_hash(path: Path) -> str | None:
    if not path.exists() and not path.is_symlink():
        return None
    if path.is_symlink():
        return "unreadable"
    try:
        return tree_sha256(path, include_ignored=True)
    except SourceError:
        return "unreadable"


def install_skill(
    target: str,
    skill_id: str,
    source: Path,
    *,
    home: Path | None = None,
    project_root: Path | None = None,
    destination: Path | None = None,
    replace_conflicts: bool = False,
    expected_hash: str | None | object = _UNSET_HASH,
) -> InstallResult:
    """Install or atomically update a skill directory after caller confirmation."""
    adapters = target_adapters(home, project_root)
    if target not in adapters:
        raise TargetError(f"unsupported harness target: {target}")
    home_path = Path(home or Path.home()).resolve()
    target_path = validate_skill_destination(
        target, skill_id, home=home_path, project_root=project_root,
        destination=Path(destination or adapters[target].primary_root / skill_id),
    )
    _ensure_real_directory(target_path.parent, home_path)

    source = Path(source).resolve(strict=True)
    try:
        source_hash = tree_sha256(source)
    except SourceError as exc:
        raise TargetError(str(exc)) from exc
    current_hash = _current_hash(target_path)
    if expected_hash is not _UNSET_HASH and current_hash != expected_hash:
        raise TargetConflict(f"destination changed after approval: {target_path}")
    if target_path.exists():
        if target_path.is_symlink() or not target_path.is_dir():
            raise TargetError(f"existing installation is not a real skill directory: {target_path}")
        if current_hash == "unreadable":
            raise TargetConflict(f"existing skill cannot be safely compared: {target_path}")
        if current_hash == source_hash:
            return InstallResult("current", target_path, source_hash)
        if not replace_conflicts:
            raise TargetConflict(f"existing skill differs from source: {target_path}")

    had_previous = target_path.exists()
    staging = target_path.parent / f".{skill_id}.stage-{uuid.uuid4().hex}"
    backup = target_path.parent / f".{skill_id}.backup-{uuid.uuid4().hex}"
    warning = None
    active_error: BaseException | None = None
    restore_failed = False
    try:
        shutil.copytree(
            source, staging, symlinks=True, ignore=shutil.ignore_patterns(".git", ".DS_Store")
        )
        copied_hash = tree_sha256(staging)
        if copied_hash != source_hash:
            raise TargetError("staged skill content changed while copying")
        validate_skill_destination(
            target, skill_id, home=home_path, project_root=project_root, destination=target_path,
        )
        _ensure_real_directory(target_path.parent, home_path)
        if expected_hash is not _UNSET_HASH and _current_hash(target_path) != expected_hash:
            raise TargetConflict(f"destination changed after approval: {target_path}")
        validate_skill_destination(
            target, skill_id, home=home_path, project_root=project_root, destination=target_path,
        )
        if had_previous:
            os.replace(target_path, backup)
        try:
            os.replace(staging, target_path)
        except OSError as exc:
            if had_previous and backup.exists():
                try:
                    os.replace(backup, target_path)
                except OSError as restore_error:
                    restore_failed = True
                    raise TargetError(
                        f"{exc}; could not restore backup {backup}: {restore_error}"
                    ) from exc
            raise
        if backup.exists():
            try:
                shutil.rmtree(backup)
            except OSError as exc:
                warning = f"could not remove backup {backup}: {exc}"
    except BaseException as exc:
        active_error = exc
        raise
    finally:
        cleanup_errors = []
        try:
            if staging.exists():
                shutil.rmtree(staging)
        except OSError as exc:
            cleanup_errors.append(f"could not remove staging directory {staging}: {exc}")
        try:
            if backup.exists() and not target_path.exists():
                os.replace(backup, target_path)
        except OSError as exc:
            if not restore_failed:
                cleanup_errors.append(f"could not restore backup {backup}: {exc}")
        if cleanup_errors:
            cleanup_warning = "; ".join(cleanup_errors)
            if isinstance(active_error, TargetConflict):
                raise TargetConflict(f"{active_error}; cleanup also failed: {cleanup_warning}") from active_error
            if isinstance(active_error, Exception):
                raise TargetError(f"{active_error}; cleanup also failed: {cleanup_warning}") from active_error
            if active_error is not None:
                try:
                    warnings.warn(f"{active_error}; cleanup also failed: {cleanup_warning}", RuntimeWarning)
                except Warning:
                    pass
                if hasattr(active_error, "add_note"):
                    active_error.add_note(f"cleanup also failed: {cleanup_warning}")
            else:
                warning = f"{warning}; {cleanup_warning}" if warning else cleanup_warning
    return InstallResult("update" if had_previous else "install", target_path, source_hash, warning)
