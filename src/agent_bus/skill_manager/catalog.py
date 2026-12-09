"""Strict JSON catalog loading for the standalone skill manager."""

from __future__ import annotations

import json
import os
import re
import stat
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from typing import Any

SUPPORTED_HARNESSES = frozenset({"agy", "claude", "opencode", "pi"})
SUPPORTED_MARKETPLACE_PROVIDERS = frozenset({"claude-code", "antigravity"})
SOURCE_FIELDS = {
    "local": ({"type", "path"}, {"subpath"}),
    "git": ({"type", "repo", "ref"}, {"subpath"}),
    "npm": ({"type", "package", "version"}, {"subpath"}),
    "skills-cli": ({"type", "repository", "skill", "content_sha256"}, set()),
    "marketplace": ({"type", "provider", "marketplace", "plugin", "skill", "version"}, set()),
}
TOP_LEVEL_REQUIRED = {"schema_version", "id", "name", "description", "source", "targets"}
TOP_LEVEL_OPTIONAL = {"install_mode", "provenance", "target_sources"}
PROVENANCE_FIELDS = {"url", "license", "owner", "generated_by"}
_ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")
_PACKAGE_RE = re.compile(r"^(?:@[A-Za-z0-9._-]+/)?[A-Za-z0-9._-]+$")
_SKILL_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._ -]{0,119}$")
_COMMIT_RE = re.compile(r"^(?:[0-9a-f]{40}|[0-9a-f]{64})$")
_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
_VERSION_RE = re.compile(r"^v?(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$")
_MAX_DEFINITION_BYTES = 1024 * 1024


@dataclass(frozen=True)
class SkillDefinition:
    id: str
    name: str
    description: str
    source: dict[str, str]
    targets: tuple[str, ...]
    target_sources: dict[str, dict[str, str]]
    install_mode: str
    provenance: dict[str, str]

    def source_for(self, target: str) -> dict[str, str]:
        return self.target_sources.get(target, self.source)


@dataclass(frozen=True)
class CatalogIssue:
    path: str
    message: str


class _DuplicateKeyError(ValueError):
    pass


def _unique_object(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise _DuplicateKeyError(f"duplicate JSON key: {key}")
        result[key] = value
    return result


def _check_fields(value: Any, required: set[str], optional: set[str], context: str) -> dict[str, Any]:
    if not isinstance(value, dict) or not all(isinstance(key, str) for key in value):
        raise ValueError(f"{context} must be a JSON object")
    missing = required - value.keys()
    unknown = value.keys() - required - optional
    if missing:
        raise ValueError(f"{context} missing fields: {', '.join(sorted(missing))}")
    if unknown:
        raise ValueError(f"{context} has unsupported fields: {', '.join(sorted(unknown))}")
    return value


def _text(value: Any, context: str) -> str:
    if not isinstance(value, str):
        raise ValueError(f"{context} must be a printable string")
    value = value.strip()
    if not value or len(value) > 4096 or not value.isprintable():
        raise ValueError(f"{context} must be a non-empty printable string of at most 4096 characters")
    return value


def _https_repository(value: str, context: str) -> str:
    if not value.startswith("https://") or any(char in value for char in "@?#\\\\"):
        raise ValueError(f"{context} must be an HTTPS URL without credentials, query, or fragment")
    host_and_path = value[len("https://"):]
    host, separator, path = host_and_path.partition("/")
    if not separator or not re.fullmatch(r"[A-Za-z0-9.-]+(?::[0-9]{1,5})?", host):
        raise ValueError(f"{context} must have a valid HTTPS host and path")
    if not path or path.startswith("-") or ".." in path.split("/"):
        raise ValueError(f"{context} path is invalid")
    return value


def _local_path(value: str) -> str:
    path = Path(value)
    if "\\" in value or ".." in path.parts or not (path.is_absolute() or value == "~" or value.startswith("~/") or value.startswith("./")):
        raise ValueError("source.path must be absolute, home-relative, or repo-relative without parent traversal")
    return value


def _source_name(value: str, context: str) -> str:
    if not _SKILL_NAME_RE.fullmatch(value):
        raise ValueError(f"{context} contains unsupported characters")
    return value


def _safe_subpath(value: Any) -> str:
    text = _text(value, "source.subpath")
    path = PurePosixPath(text)
    if path.is_absolute() or "\\" in text or any(part == ".." for part in path.parts):
        raise ValueError("source.subpath must be relative and cannot escape its source")
    return text


def _parse_source(raw: Any, context: str) -> dict[str, str]:
    if not isinstance(raw, dict):
        raise ValueError(f"{context} must be a JSON object")
    source_type = _text(raw.get("type"), f"{context}.type")
    if source_type not in SOURCE_FIELDS:
        raise ValueError(f"unknown source adapter: {source_type}")
    required, optional = SOURCE_FIELDS[source_type]
    source_obj = _check_fields(raw, required, optional, context)
    source = {key: _text(value, f"{context}.{key}") for key, value in source_obj.items()}
    if "subpath" in source:
        source["subpath"] = _safe_subpath(source["subpath"])
    if source_type == "local":
        source["path"] = _local_path(source["path"])
    elif source_type == "git":
        source["repo"] = _https_repository(source["repo"], f"{context}.repo")
        if not _COMMIT_RE.fullmatch(source["ref"]):
            raise ValueError(f"{context}.ref must be a full 40- or 64-character commit SHA")
    elif source_type == "npm":
        if not _PACKAGE_RE.fullmatch(source["package"]) or source["package"].startswith("-"):
            raise ValueError(f"{context}.package is invalid")
        if not _VERSION_RE.fullmatch(source["version"]):
            raise ValueError(f"{context}.version must be an exact semantic version")
    elif source_type == "skills-cli":
        source["repository"] = _https_repository(source["repository"], f"{context}.repository")
        _source_name(source["skill"], f"{context}.skill")
        if not _SHA256_RE.fullmatch(source["content_sha256"]):
            raise ValueError(f"{context}.content_sha256 must be a 64-character lowercase SHA-256")
    elif source_type == "marketplace":
        if source["provider"] not in SUPPORTED_MARKETPLACE_PROVIDERS:
            raise ValueError(f"unsupported marketplace provider: {source['provider']}")
        for key in ("marketplace", "plugin"):
            if not _ID_RE.fullmatch(source[key]):
                raise ValueError(f"{context}.{key} must be a lowercase kebab-case identifier")
        _source_name(source["skill"], f"{context}.skill")
        if not _VERSION_RE.fullmatch(source["version"]):
            raise ValueError(f"{context}.version must be an exact semantic version")
    return source


def parse_definition(raw: Any) -> SkillDefinition:
    """Validate one JSON object and return its normalized catalog definition."""
    data = _check_fields(raw, TOP_LEVEL_REQUIRED, TOP_LEVEL_OPTIONAL, "definition")
    if type(data["schema_version"]) is not int or data["schema_version"] != 1:
        raise ValueError("schema_version must be the integer 1")

    skill_id = _text(data["id"], "id")
    if not _ID_RE.fullmatch(skill_id):
        raise ValueError("id must be a lowercase kebab-case identifier")
    name = _text(data["name"], "name")
    description = _text(data["description"], "description")
    source = _parse_source(data["source"], "source")

    targets_raw = data["targets"]
    if not isinstance(targets_raw, list) or not targets_raw:
        raise ValueError("targets must be a non-empty array")
    targets = tuple(_text(target, "target") for target in targets_raw)
    unknown_targets = set(targets) - SUPPORTED_HARNESSES
    if unknown_targets:
        raise ValueError(f"unknown harness targets: {', '.join(sorted(unknown_targets))}")
    if len(set(targets)) != len(targets):
        raise ValueError("targets must not contain duplicates")

    target_sources_raw = data.get("target_sources", {})
    if not isinstance(target_sources_raw, dict) or not all(isinstance(target, str) for target in target_sources_raw):
        raise ValueError("target_sources must be an object keyed by supported target harness")
    target_sources: dict[str, dict[str, str]] = {}
    for target, target_source in target_sources_raw.items():
        if target not in targets:
            raise ValueError(f"target_sources contains unsupported target: {target}")
        target_sources[target] = _parse_source(target_source, f"target_sources.{target}")

    install_mode = _text(data.get("install_mode", "skill"), "install_mode")
    if install_mode not in {"skill", "full-plugin"}:
        raise ValueError("install_mode must be 'skill' or 'full-plugin'")
    if install_mode == "full-plugin" and (
        source["type"] != "marketplace"
        or any(item["type"] != "marketplace" for item in target_sources.values())
    ):
        raise ValueError("full-plugin mode is only valid for marketplace sources")

    provenance_raw = data.get("provenance", {})
    provenance_obj = _check_fields(provenance_raw, set(), PROVENANCE_FIELDS, "provenance")
    provenance = {key: _text(value, f"provenance.{key}") for key, value in provenance_obj.items()}

    return SkillDefinition(
        id=skill_id,
        name=name,
        description=description,
        source=source,
        targets=targets,
        target_sources=target_sources,
        install_mode=install_mode,
        provenance=provenance,
    )


def _read_definition(path: Path) -> bytes:
    if path.is_symlink():
        raise ValueError("catalog definitions must not be symlinks")
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    fd = os.open(path, flags)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode):
            raise ValueError("catalog definition must be a regular file")
        if info.st_size > _MAX_DEFINITION_BYTES:
            raise ValueError(f"definition exceeds {_MAX_DEFINITION_BYTES} bytes")
        raw = stream.read(_MAX_DEFINITION_BYTES + 1)
    if len(raw) > _MAX_DEFINITION_BYTES:
        raise ValueError(f"definition exceeds {_MAX_DEFINITION_BYTES} bytes")
    return raw


def load_catalog(directory: Path) -> tuple[list[SkillDefinition], list[CatalogIssue]]:
    """Load valid definitions in stable order and report invalid files independently."""
    directory = Path(directory)
    if directory.is_symlink() or not directory.is_dir():
        return [], [CatalogIssue(str(directory), "catalog directory does not exist or is not a real directory")]

    definitions: dict[str, tuple[SkillDefinition, Path]] = {}
    duplicate_ids: set[str] = set()
    issues: list[CatalogIssue] = []
    for path in sorted(directory.glob("*.json"), key=lambda item: item.name):
        try:
            raw_bytes = _read_definition(path)
            raw = json.loads(raw_bytes.decode("utf-8"), object_pairs_hook=_unique_object)
            definition = parse_definition(raw)
        except json.JSONDecodeError as exc:
            issues.append(CatalogIssue(str(path), f"invalid JSON: {exc}"))
            continue
        except RecursionError:
            issues.append(CatalogIssue(str(path), "invalid JSON: nesting is too deep"))
            continue
        except (OSError, UnicodeError, ValueError) as exc:
            issues.append(CatalogIssue(str(path), str(exc)))
            continue

        if definition.id in duplicate_ids:
            issues.append(CatalogIssue(str(path), f"duplicate skill id: {definition.id}"))
            continue
        if definition.id in definitions:
            previous_path = definitions.pop(definition.id)[1]
            duplicate_ids.add(definition.id)
            issues.append(CatalogIssue(str(previous_path), f"duplicate skill id: {definition.id}"))
            issues.append(CatalogIssue(str(path), f"duplicate skill id: {definition.id}"))
            continue
        definitions[definition.id] = (definition, path)

    return [definitions[key][0] for key in sorted(definitions)], issues
