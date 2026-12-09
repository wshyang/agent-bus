"""Code-owned source resolution and safe skill-tree materialization."""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import stat
import tarfile
import zlib
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from typing import Callable, Mapping

from .catalog import SkillDefinition
from .commands import CommandPreview, run_command

MAX_SKILL_FILES = 1000
MAX_SKILL_BYTES = 25 * 1024 * 1024
_OPAQUE_METADATA = {".git", ".DS_Store"}
_METADATA_MARKER = b"skill-manager-opaque-metadata-v1"
# Markers are excluded from MAX_SKILL_FILES/MAX_SKILL_BYTES but separately bounded,
# so an adversarial destination cannot accumulate unbounded marker entries.
MAX_METADATA_ENTRIES = 100
Confirm = Callable[[CommandPreview], bool]


class SourceError(RuntimeError):
    """Raised when a source cannot be resolved or safely copied."""


class UnsupportedSource(SourceError):
    """Raised when a valid descriptor uses an unavailable source provider."""


@dataclass(frozen=True)
class SourceArtifact:
    path: Path
    revision: str
    provenance: str
    full_plugin: bool = False


def _stage_root(path: Path) -> Path:
    path = Path(path)
    if not path.is_absolute() or path.is_symlink() or not path.is_dir() or not path.name.startswith("skill-manager-"):
        raise SourceError("staging root must be an existing real skill-manager-* directory")
    return path.resolve(strict=True)


def prepare_staging(path: Path) -> Path:
    """Create private, isolated staging subdirectories inside a TemporaryDirectory."""
    root = _stage_root(path)
    for name in ("home", "tmp", "empty-template", "npm"):
        child = root / name
        if child.is_symlink():
            raise SourceError(f"staging path is a symlink: {child}")
        child.mkdir(mode=0o700, exist_ok=True)
        if not child.is_dir():
            raise SourceError(f"staging path is not a directory: {child}")
    return root


def _relative_source(root: Path, subpath: str | None) -> Path:
    if subpath in (None, "."):
        return root
    candidate = root.joinpath(*PurePosixPath(subpath).parts)
    resolved = candidate.resolve(strict=True)
    try:
        resolved.relative_to(root.resolve(strict=True))
    except ValueError as exc:
        raise SourceError("source subpath escapes its source root") from exc
    return resolved


def _source_path(value: str, repo_root: Path, home: Path | None = None) -> Path:
    if value == "~":
        path = Path(home or Path.home()).expanduser()
    elif value.startswith("~/"):
        path = Path(home or Path.home()).expanduser() / value[2:]
    else:
        path = Path(value)
        if not path.is_absolute():
            path = repo_root / path
    try:
        return path.resolve(strict=True)
    except OSError as exc:
        raise SourceError(f"local source does not exist: {path}") from exc


def _raise_walk_error(error: OSError) -> None:
    raise SourceError(f"skill tree cannot be read safely: {error.filename}") from error


def _iter_files(root: Path, *, include_ignored: bool = False):
    root = root.resolve(strict=True)
    files: list[Path] = []
    regular_count = 0
    metadata_count = 0
    for current, dirs, names in os.walk(root, topdown=True, onerror=_raise_walk_error, followlinks=False):
        current_path = Path(current)
        kept_dirs = []
        for name in sorted(dirs):
            child = current_path / name
            if name in _OPAQUE_METADATA:
                if include_ignored:
                    if child.is_symlink():
                        raise SourceError(f"skill tree contains a symlink: {child}")
                    files.append(child)
                    metadata_count += 1
                    if metadata_count > MAX_METADATA_ENTRIES:
                        raise SourceError(f"skill tree exceeds {MAX_METADATA_ENTRIES} metadata entries")
                continue
            if child.is_symlink() or not child.is_dir():
                raise SourceError(f"skill tree contains a non-directory or symlink: {child}")
            kept_dirs.append(name)
        dirs[:] = kept_dirs
        for name in sorted(names):
            child = current_path / name
            if name in _OPAQUE_METADATA:
                if include_ignored:
                    if child.is_symlink() or not child.is_file():
                        raise SourceError(f"skill tree contains a non-regular file or symlink: {child}")
                    files.append(child)
                    metadata_count += 1
                    if metadata_count > MAX_METADATA_ENTRIES:
                        raise SourceError(f"skill tree exceeds {MAX_METADATA_ENTRIES} metadata entries")
                continue
            if child.is_symlink() or not child.is_file():
                raise SourceError(f"skill tree contains a non-regular file or symlink: {child}")
            files.append(child)
            regular_count += 1
            if regular_count > MAX_SKILL_FILES:
                raise SourceError(f"skill tree exceeds {MAX_SKILL_FILES} files")
    if not files:
        raise SourceError("skill source contains no files")
    return sorted(files, key=lambda item: item.relative_to(root).as_posix())


def tree_sha256(path: Path, *, include_ignored: bool = False) -> str:
    """Hash length-prefixed skill records; include ignored metadata for destination comparisons."""
    path = Path(path)
    if path.is_symlink():
        raise SourceError(f"skill tree is a symlink: {path}")
    if path.is_file():
        files = [("SKILL.md", path)]
    elif path.is_dir():
        root = path.resolve(strict=True)
        files = [
            (file.relative_to(root).as_posix(), file)
            for file in _iter_files(root, include_ignored=include_ignored)
        ]
    else:
        raise SourceError(f"skill tree is not a regular file or directory: {path}")
    regular_count = sum(
        1 for _, file in files if not (include_ignored and file.name in _OPAQUE_METADATA)
    )
    if regular_count > MAX_SKILL_FILES:
        raise SourceError(f"skill tree exceeds {MAX_SKILL_FILES} files")
    if not any(name == "SKILL.md" for name, _ in files):
        raise SourceError("skill tree must contain SKILL.md at its root")

    digest = hashlib.sha256(b"skill-tree-v2\0")
    digest.update(len(files).to_bytes(8, "big"))
    total = 0
    for name, file in files:
        name_bytes = name.encode("utf-8")
        file_digest = hashlib.sha256()
        file_size = 0
        if include_ignored and file.name in _OPAQUE_METADATA:
            try:
                mode = file.stat(follow_symlinks=False).st_mode
            except OSError as exc:
                raise SourceError(f"skill tree metadata cannot be inspected safely: {file}") from exc
            if not (stat.S_ISDIR(mode) or stat.S_ISREG(mode)):
                raise SourceError(f"skill tree metadata is not a regular file or directory: {file}")
            marker = _METADATA_MARKER + (b"/directory" if stat.S_ISDIR(mode) else b"/file")
            file_digest.update(marker)
            file_size = len(marker)
            # Marker length is not charged to total: markers are excluded from
            # MAX_SKILL_BYTES and bounded by MAX_METADATA_ENTRIES instead.
        else:
            flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
            try:
                fd = os.open(file, flags)
                with os.fdopen(fd, "rb") as stream:
                    if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                        raise SourceError(f"skill tree contains a non-regular file: {file}")
                    for chunk in iter(lambda: stream.read(64 * 1024), b""):
                        file_size += len(chunk)
                        total += len(chunk)
                        if total > MAX_SKILL_BYTES:
                            raise SourceError(f"skill tree exceeds {MAX_SKILL_BYTES} bytes")
                        file_digest.update(chunk)
            except OSError as exc:
                raise SourceError(f"skill tree file cannot be read safely: {file}") from exc
        if total > MAX_SKILL_BYTES:
            raise SourceError(f"skill tree exceeds {MAX_SKILL_BYTES} bytes")
        digest.update(len(name_bytes).to_bytes(8, "big"))
        digest.update(name_bytes)
        digest.update(file_size.to_bytes(8, "big"))
        digest.update(file_digest.digest())
    return digest.hexdigest()


def _materialize_skill(source: Path, destination: Path) -> Path:
    source = Path(source).resolve(strict=True)
    destination = Path(destination)
    if destination.exists() or destination.is_symlink():
        raise SourceError(f"staging destination already exists: {destination}")
    destination.mkdir(mode=0o700, parents=True)
    if source.is_file():
        if source.stat(follow_symlinks=False).st_size > MAX_SKILL_BYTES:
            raise SourceError(f"skill source exceeds {MAX_SKILL_BYTES} bytes")
        target = destination / "SKILL.md"
        shutil.copyfile(source, target, follow_symlinks=False)
    elif source.is_dir():
        files = _iter_files(source)
        total = sum(file.stat(follow_symlinks=False).st_size for file in files)
        if total > MAX_SKILL_BYTES:
            raise SourceError(f"skill source exceeds {MAX_SKILL_BYTES} bytes")
        for file in files:
            relative = file.relative_to(source)
            target = destination / relative
            target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            shutil.copyfile(file, target, follow_symlinks=False)
    else:
        raise SourceError(f"skill source is not a regular file or directory: {source}")
    tree_sha256(destination)
    return destination


def _extract_tar_subpath(archive: Path, subpath: str | None, destination: Path) -> Path:
    relative = PurePosixPath(subpath or ".")
    if relative.is_absolute() or ".." in relative.parts or "\\" in str(relative):
        raise SourceError("npm subpath is unsafe")
    wanted = PurePosixPath() if str(relative) == "." else relative
    seen: set[str] = set()
    selected: list[tuple[tarfile.TarInfo, PurePosixPath]] = []
    total_bytes = 0
    member_count = 0
    selected_is_file = False
    try:
        with tarfile.open(archive, "r:gz") as tar:
            for member in tar:
                member_count += 1
                if member_count > 10000:
                    raise SourceError("npm archive exceeds 10000 entries")
                if member.size < 0:
                    raise SourceError(f"npm archive contains negative file size: {member.name}")
                name = PurePosixPath(member.name)
                if name.is_absolute() or ".." in name.parts or "\\" in member.name:
                    raise SourceError(f"npm archive contains unsafe path: {member.name}")
                if not name.parts or name.parts[0] != "package":
                    continue
                package_relative = PurePosixPath(*name.parts[1:])
                if str(wanted) == ".":
                    rel = package_relative
                elif package_relative == wanted:
                    if member.isdir():
                        continue
                    selected_is_file = True
                    rel = PurePosixPath(package_relative.name)
                elif wanted in package_relative.parents:
                    rel = package_relative.relative_to(wanted)
                else:
                    continue
                if not str(rel) or str(rel) == ".":
                    continue
                if member.issym() or member.islnk() or not (member.isfile() or member.isdir()):
                    raise SourceError(f"npm skill contains an unsupported archive entry: {member.name}")
                rel_text = rel.as_posix()
                if rel_text in seen:
                    raise SourceError(f"npm archive repeats path: {rel_text}")
                seen.add(rel_text)
                if len(selected) >= MAX_SKILL_FILES:
                    raise SourceError(f"npm skill exceeds {MAX_SKILL_FILES} files and directories")
                if member.isfile():
                    total_bytes += member.size
                    if total_bytes > MAX_SKILL_BYTES:
                        raise SourceError(f"npm skill exceeds {MAX_SKILL_BYTES} bytes")
                selected.append((member, rel))
            if not selected:
                raise SourceError(f"npm package does not contain source subpath: {subpath or '.'}")
            destination.mkdir(mode=0o700, parents=True, exist_ok=False)
            extracted_bytes = 0
            for member, rel in selected:
                target = destination.joinpath(*rel.parts)
                if member.isdir():
                    target.mkdir(mode=0o700, parents=True, exist_ok=True)
                    continue
                target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                source_file = tar.extractfile(member)
                if source_file is None:
                    raise SourceError(f"npm archive file cannot be read: {member.name}")
                written = 0
                with source_file, target.open("xb") as output:
                    for chunk in iter(lambda: source_file.read(64 * 1024), b""):
                        written += len(chunk)
                        extracted_bytes += len(chunk)
                        if written > member.size or extracted_bytes > MAX_SKILL_BYTES:
                            raise SourceError("npm archive expanded beyond its declared size")
                        output.write(chunk)
                if written != member.size:
                    raise SourceError(f"npm archive file size mismatch: {member.name}")
    except SourceError:
        raise
    except (tarfile.TarError, zlib.error, EOFError) as exc:
        raise SourceError(f"npm archive is invalid: {exc}") from exc
    if str(wanted) == "." or not selected_is_file:
        return destination
    return destination / relative.name


def _has_symlink_component(path: Path, home: Path) -> bool:
    try:
        relative = Path(path).relative_to(home)
    except ValueError:
        return True
    current = home
    if current.is_symlink():
        return True
    for part in relative.parts:
        current = current / part
        if current.is_symlink():
            return True
    return False


def _manifest_matches(plugin_root: Path, plugin: str, version: str, home: Path) -> bool:
    if not plugin_root.is_dir() or _has_symlink_component(plugin_root, home):
        return False
    for manifest in (plugin_root / "plugin.json", plugin_root / ".claude-plugin" / "plugin.json"):
        if _has_symlink_component(manifest, home):
            continue
        try:
            fd = os.open(manifest, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
            with os.fdopen(fd, "rb") as stream:
                info = os.fstat(stream.fileno())
                if not stat.S_ISREG(info.st_mode) or info.st_size > 1024 * 1024:
                    continue
                raw = stream.read(1024 * 1024 + 1)
            if len(raw) > 1024 * 1024:
                continue
            data = json.loads(raw.decode("utf-8"))
        except (OSError, UnicodeError, ValueError, RecursionError):
            continue
        if isinstance(data, dict) and data.get("name") == plugin and data.get("version") == version:
            return True
    return False


def _resolve_marketplace(
    source: Mapping[str, str], full_plugin: bool, home: Path | None = None
) -> tuple[Path, str]:
    home_path = Path(home or Path.home()).expanduser().resolve()
    provider = source["provider"]
    if provider == "claude-code":
        plugins = home_path / ".claude" / "plugins"
        cache = plugins / "cache" / source["marketplace"] / source["plugin"] / source["version"]
        checkout = plugins / "marketplaces" / source["marketplace"]
        plugin_roots = [
            path for path in (cache, checkout)
            if _manifest_matches(path, source["plugin"], source["version"], home_path)
        ]
        for plugin_root in plugin_roots:
            if full_plugin:
                return plugin_root.resolve(strict=True), source["version"]
            candidate = plugin_root / "skills" / source["skill"]
            if candidate.is_dir() and not _has_symlink_component(candidate, home_path):
                return candidate.resolve(strict=True), source["version"]
        kind = "plugin" if full_plugin else "skill"
        raise UnsupportedSource(f"pinned Claude marketplace {kind} is not cached locally")
    if provider == "antigravity":
        plugin = home_path / ".gemini" / "config" / "plugins" / source["plugin"]
        if not plugin.is_dir() or _has_symlink_component(plugin, home_path):
            raise UnsupportedSource("Antigravity plugin source is not installed as a real directory")
        if not _manifest_matches(plugin, source["plugin"], source["version"], home_path):
            raise UnsupportedSource("Antigravity plugin manifest does not match the pinned name and version")
        candidate = plugin if full_plugin else plugin / "skills" / source["skill"]
        if not candidate.is_dir() or _has_symlink_component(candidate, home_path):
            raise UnsupportedSource("Antigravity plugin source entry is unavailable")
        return candidate.resolve(strict=True), source["version"]
    raise UnsupportedSource(f"unsupported marketplace provider: {provider}")


def _materialize_skills_cli(
    source: Mapping[str, str],
    target: str,
    root: Path,
    confirm: Confirm,
) -> tuple[Path, str]:
    run_command(
        "skills-add",
        (source["repository"], source["skill"], target, str(root)),
        confirm=confirm,
    )
    home = root / "home"
    candidates = sorted(home.rglob("SKILL.md"))
    matches = [path.parent for path in candidates if path.parent.name == source["skill"]]
    unique = sorted({path.resolve(strict=True) for path in matches if not _has_symlink_component(path, root)})
    if not unique:
        raise SourceError(f"skills CLI produced no copy of {source['skill']}")
    for candidate in unique:
        if tree_sha256(candidate) != source["content_sha256"]:
            raise SourceError("skills CLI content does not match the pinned content_sha256")
    normalized = _materialize_skill(unique[0], root / "skill")
    digest = tree_sha256(normalized)
    if digest != source["content_sha256"]:
        raise SourceError("skills CLI content does not match the pinned content_sha256")
    return normalized, digest


def materialize_source(
    definition: SkillDefinition,
    target: str,
    staging_root: Path,
    *,
    confirm: Confirm,
    repo_root: Path | None = None,
    home: Path | None = None,
) -> SourceArtifact:
    """Resolve one definition's target-specific source into an isolated skill tree."""
    root = prepare_staging(staging_root)
    source = definition.source_for(target)
    source_type = source["type"]
    provenance = source.get("repo") or source.get("repository") or source.get("package") or source.get("marketplace") or source.get("path", "")

    if definition.install_mode == "full-plugin":
        if source_type != "marketplace":
            raise UnsupportedSource("full-plugin mode requires a supported marketplace adapter")
        path, revision = _resolve_marketplace(source, full_plugin=True, home=home)
        return SourceArtifact(path, revision, provenance, full_plugin=True)

    artifact_dir = root / "skill"
    if source_type == "local":
        source_root = _source_path(source["path"], repo_root or Path(__file__).resolve().parents[3], home)
        selected = _relative_source(source_root, source.get("subpath"))
        path = _materialize_skill(selected, artifact_dir)
        return SourceArtifact(path, tree_sha256(path), provenance)

    if source_type == "git":
        run_command("git-init", (str(root),), confirm=confirm)
        run_command("git-remote", (source["repo"], str(root)), confirm=confirm)
        run_command("git-fetch", (source["ref"], str(root)), confirm=confirm)
        run_command("git-checkout", (str(root),), confirm=confirm)
        checkout = root / "git"
        selected = _relative_source(checkout, source.get("subpath"))
        path = _materialize_skill(selected, artifact_dir)
        return SourceArtifact(path, source["ref"], provenance)

    if source_type == "npm":
        result = run_command(
            "npm-pack", (source["package"], source["version"], str(root)), confirm=confirm
        )
        try:
            pack_info = json.loads(result.stdout)
            filename = pack_info[0]["filename"]
        except (json.JSONDecodeError, IndexError, KeyError, TypeError) as exc:
            raise SourceError("npm pack returned invalid JSON metadata") from exc
        if not isinstance(filename, str) or Path(filename).name != filename or not filename.endswith(".tgz"):
            raise SourceError("npm pack returned an unsafe archive name")
        archive = root / "npm" / filename
        if archive.is_symlink() or not archive.is_file():
            raise SourceError("npm pack did not produce a regular archive file")
        selected = _extract_tar_subpath(archive, source.get("subpath"), root / "npm-selected")
        path = _materialize_skill(selected, artifact_dir)
        return SourceArtifact(path, f"{source['package']}@{source['version']}", provenance)

    if source_type == "skills-cli":
        path, digest = _materialize_skills_cli(source, target, root, confirm)
        return SourceArtifact(path, digest, provenance)

    if source_type == "marketplace":
        selected, revision = _resolve_marketplace(source, full_plugin=False, home=home)
        path = _materialize_skill(selected, artifact_dir)
        return SourceArtifact(path, revision, provenance)

    raise UnsupportedSource(f"unsupported source adapter: {source_type}")
