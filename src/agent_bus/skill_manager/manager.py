"""Selection, conflict planning, and confirmation-gated skill application."""

from __future__ import annotations

import json
import os
import tempfile
from contextlib import ExitStack
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Iterable

from .catalog import SkillDefinition
from .commands import CommandFailed, CommandPreview, CommandUnavailable, OperationDeclined
from .sources import SourceArtifact, SourceError, materialize_source, tree_sha256
from .state import StateError, StateStore
from .targets import (
    Installation,
    TargetConflict,
    TargetError,
    discover_installations,
    install_skill,
    target_adapters,
    validate_skill_destination,
)

ConfirmCommand = Callable[[CommandPreview], bool]
ConfirmWrite = Callable[[str, str, Path, str], bool]
ConfirmConflict = Callable[[str, str, Path, str, str], bool]


@dataclass
class SkillPair:
    definition: SkillDefinition
    target: str
    installations: tuple[Installation, ...]
    selected: bool

    @property
    def installed(self) -> bool:
        return bool(self.installations)

    @property
    def status(self) -> str:
        if not self.installations:
            return "not installed"
        if self.definition.install_mode == "full-plugin":
            wanted = self.definition.source_for(self.target)["version"]
            versions = sorted({item.revision or "unknown" for item in self.installations})
            return f"plugin {', '.join(versions)}" + (" (current)" if wanted in versions else " (update available)")
        kinds = sorted({"linked" if item.linked else item.origin for item in self.installations})
        return ", ".join(kinds)


@dataclass(frozen=True)
class PlanEntry:
    pair: SkillPair
    action: str
    destinations: tuple[Path, ...]
    source_label: str
    note: str = ""


@dataclass(frozen=True)
class ApplyResult:
    skill_id: str
    target: str
    action: str
    message: str


def source_label(definition: SkillDefinition, target: str) -> str:
    source = definition.source_for(target)
    kind = source["type"]
    if kind == "local":
        return f"local:{source['path']}"
    if kind == "git":
        return f"{source['repo']}@{source['ref']}"
    if kind == "npm":
        return f"{source['package']}@{source['version']}"
    if kind == "skills-cli":
        return f"skills:{source['repository']}#{source['skill']} sha256:{source['content_sha256'][:12]}"
    if kind == "marketplace":
        return f"{source['provider']}:{source['marketplace']}/{source['plugin']}@{source['version']}"
    return kind


def discover_pairs(
    definitions: Iterable[SkillDefinition],
    *,
    home: Path | None = None,
    project_root: Path | None = None,
) -> list[SkillPair]:
    """Build one checkbox row per declared skill/harness pair, checked when found."""
    pairs = []
    for definition in sorted(definitions, key=lambda item: (item.name.casefold(), item.id)):
        for target in sorted(definition.targets):
            installations = tuple(discover_installations(definition, target, home=home, project_root=project_root))
            pairs.append(SkillPair(definition, target, installations, bool(installations)))
    return pairs


def build_plan(
    pairs: Iterable[SkillPair], *, home: Path | None = None, project_root: Path | None = None
) -> list[PlanEntry]:
    adapters = target_adapters(home, project_root)
    plan = []
    for pair in pairs:
        if not pair.selected:
            continue
        label = source_label(pair.definition, pair.target)
        if pair.definition.install_mode == "full-plugin":
            wanted = pair.definition.source_for(pair.target)["version"]
            if pair.installations and any(item.revision == wanted for item in pair.installations):
                plan.append(PlanEntry(pair, "current", tuple(item.path for item in pair.installations), label))
            else:
                plan.append(PlanEntry(
                    pair, "unsupported-full-plugin", tuple(item.path for item in pair.installations), label,
                    "native plugin install/update is not yet allowlisted for this provider",
                ))
            continue
        writable = tuple(item.path for item in pair.installations if item.writable)
        read_only = tuple(item for item in pair.installations if not item.writable)
        if writable:
            note = "read-only package/plugin copies will remain unchanged" if read_only else ""
            plan.append(PlanEntry(pair, "update", writable, label, note))
        elif pair.installations:
            origins = ", ".join(sorted({item.origin for item in pair.installations}))
            plan.append(PlanEntry(
                pair, "read-only", tuple(item.path for item in pair.installations), label,
                f"installed via {origins}; manager will not write through links or mutate packages",
            ))
        else:
            destination = adapters[pair.target].primary_root / pair.definition.id
            plan.append(PlanEntry(pair, "install", (destination,), label))

    shared: dict[Path, list[int]] = {}
    for index, entry in enumerate(plan):
        if entry.action not in {"install", "update", "current", "read-only"}:
            continue
        for destination in entry.destinations:
            shared.setdefault(Path(os.path.abspath(destination)), []).append(index)
    for destination, indexes in shared.items():
        if len(indexes) < 2:
            continue
        source_keys = {
            json.dumps(plan[index].pair.definition.source_for(plan[index].pair.target), sort_keys=True)
            for index in indexes
        }
        if len(source_keys) > 1:
            for index in indexes:
                entry = plan[index]
                plan[index] = PlanEntry(
                    entry.pair, "conflict", entry.destinations, entry.source_label,
                    f"different harness-specific sources share {destination}; no files will be changed",
                )
    return plan


def render_plan(plan: Iterable[PlanEntry]) -> list[str]:
    lines = []
    for entry in plan:
        paths = ", ".join(str(path) for path in entry.destinations) or "(no destination)"
        suffix = f" — {entry.note}" if entry.note else ""
        lines.append(f"{entry.action.upper():22} {entry.pair.definition.name} [{entry.pair.target}] from {entry.source_label} -> {paths}{suffix}")
    return lines or ["No selected skill/harness pairs."]


def _path_hash(path: Path) -> str:
    return tree_sha256(path, include_ignored=True)


def _record_state(
    store: StateStore,
    plan_entry: PlanEntry,
    destination: Path,
    artifact: SourceArtifact,
    content_sha256: str,
) -> None:
    store.record(
        plan_entry.pair.target,
        plan_entry.pair.definition.id,
        destination,
        artifact.revision,
        content_sha256,
    )


def apply_plan(
    plan: Iterable[PlanEntry],
    *,
    home: Path | None = None,
    state_store: StateStore | None = None,
    project_root: Path | None = None,
    confirm_command: ConfirmCommand,
    confirm_write: ConfirmWrite,
    confirm_conflict: ConfirmConflict,
) -> list[ApplyResult]:
    """Snapshot selected destinations before source acquisition, then apply only unchanged paths."""
    home_path = Path(home or Path.home()).resolve()
    store = (state_store or StateStore(home_path)).load()
    plan_entries = list(plan)
    results: list[ApplyResult] = []
    work: list[tuple[PlanEntry, SourceArtifact, tuple[Path, ...]]] = []
    source_cache: dict[str, SourceArtifact] = {}
    destinations_by_entry: dict[int, tuple[Path, ...]] = {}
    destination_hashes: dict[Path, str | None] = {}
    preflight_errors: dict[int, str] = {}

    for index, entry in enumerate(plan_entries):
        if entry.action not in {"install", "update"}:
            continue
        pair = entry.pair
        try:
            destinations = tuple(
                validate_skill_destination(
                    pair.target, pair.definition.id, home=home_path, project_root=project_root,
                    destination=destination,
                )
                for destination in entry.destinations
            )
            destinations_by_entry[index] = destinations
            for destination in destinations:
                if destination not in destination_hashes:
                    destination_hashes[destination] = _path_hash(destination) if destination.exists() else None
        except (SourceError, OSError, ValueError, TargetError) as exc:
            preflight_errors[index] = str(exc)

    with ExitStack() as stack:
        for index, entry in enumerate(plan_entries):
            pair = entry.pair
            if entry.action in {"current", "read-only", "unsupported-full-plugin", "conflict"}:
                results.append(ApplyResult(
                    pair.definition.id, pair.target, entry.action, entry.note or "already at the declared version"
                ))
                continue
            if index in preflight_errors:
                results.append(ApplyResult(pair.definition.id, pair.target, "failed", preflight_errors[index]))
                continue
            try:
                destinations = tuple(
                    validate_skill_destination(
                        pair.target, pair.definition.id, home=home_path, project_root=project_root,
                        destination=destination,
                    )
                    for destination in destinations_by_entry[index]
                )
                source = pair.definition.source_for(pair.target)
                source_key = json.dumps(
                    [pair.definition.install_mode, source, pair.target if source["type"] == "skills-cli" else None],
                    sort_keys=True,
                )
                if source_key not in source_cache:
                    temp = stack.enter_context(tempfile.TemporaryDirectory(prefix="skill-manager-"))
                    source_cache[source_key] = materialize_source(
                        pair.definition, pair.target, Path(temp), confirm=confirm_command, home=home_path
                    )
                artifact = source_cache[source_key]
                if artifact.full_plugin:
                    results.append(ApplyResult(
                        pair.definition.id, pair.target, "unsupported-full-plugin",
                        "full plugin source is available but native plugin installation is not allowlisted",
                    ))
                    continue
                work.append((entry, artifact, destinations))
            except (SourceError, CommandFailed, CommandUnavailable, OperationDeclined, OSError, ValueError, TargetError) as exc:
                results.append(ApplyResult(pair.definition.id, pair.target, "failed", str(exc)))

        grouped: dict[Path, list[tuple[PlanEntry, SourceArtifact]]] = {}
        for entry, artifact, destinations in work:
            for destination in destinations:
                grouped.setdefault(destination, []).append((entry, artifact))

        for destination, operations in grouped.items():
            first_entry, artifact = operations[0]
            try:
                for entry, _ in operations:
                    validate_skill_destination(
                        entry.pair.target, entry.pair.definition.id, home=home_path,
                        project_root=project_root, destination=destination,
                    )
                hashes = {tree_sha256(operation.path) for _, operation in operations}
            except (SourceError, TargetError) as exc:
                for entry, _ in operations:
                    results.append(ApplyResult(entry.pair.definition.id, entry.pair.target, "failed", str(exc)))
                continue
            if len(hashes) != 1:
                for entry, _ in operations:
                    results.append(ApplyResult(
                        entry.pair.definition.id, entry.pair.target, "conflict",
                        f"shared destination has different target-specific source content: {destination}",
                    ))
                continue
            source_hash = next(iter(hashes))
            try:
                validate_skill_destination(
                    first_entry.pair.target, first_entry.pair.definition.id, home=home_path,
                    project_root=project_root, destination=destination,
                )
                current_hash = _path_hash(destination) if destination.exists() else None
            except (SourceError, TargetError, OSError) as exc:
                for entry, _ in operations:
                    results.append(ApplyResult(entry.pair.definition.id, entry.pair.target, "failed", str(exc)))
                continue
            if current_hash != destination_hashes[destination]:
                for entry, _ in operations:
                    results.append(ApplyResult(
                        entry.pair.definition.id, entry.pair.target, "conflict",
                        "destination changed while source was staged; existing files were preserved",
                    ))
                continue
            allow_replace = False

            warning = None
            installed_hash = source_hash
            if current_hash == source_hash:
                action = "current"
                result_path = destination
            else:
                if current_hash is not None:
                    try:
                        records = [store.get(entry.pair.target, entry.pair.definition.id, destination) for entry, _ in operations]
                    except StateError as exc:
                        for entry, _ in operations:
                            results.append(ApplyResult(entry.pair.definition.id, entry.pair.target, "failed", str(exc)))
                        continue
                    known_hashes = {record.content_sha256 for record in records if record is not None}
                    if known_hashes == {current_hash}:
                        allow_replace = True
                    else:
                        allow_replace = confirm_conflict(
                            first_entry.pair.definition.name, first_entry.pair.target,
                            destination, current_hash, source_hash,
                        )
                        if not allow_replace:
                            for entry, _ in operations:
                                results.append(ApplyResult(entry.pair.definition.id, entry.pair.target, "conflict", "existing files were preserved"))
                            continue
                action = "update" if current_hash is not None else "install"
                if not confirm_write(first_entry.pair.definition.name, action, destination, source_hash):
                    for entry, _ in operations:
                        results.append(ApplyResult(entry.pair.definition.id, entry.pair.target, "declined", "filesystem change declined"))
                    continue
                try:
                    installed = install_skill(
                        first_entry.pair.target, first_entry.pair.definition.id, artifact.path,
                        home=home_path, project_root=project_root, destination=destination,
                        replace_conflicts=allow_replace, expected_hash=current_hash,
                    )
                    action, result_path, warning = installed.action, installed.path, installed.warning
                    installed_hash = installed.content_sha256
                except (TargetError, OSError) as exc:
                    for entry, _ in operations:
                        results.append(ApplyResult(entry.pair.definition.id, entry.pair.target, "failed", str(exc)))
                    continue
            message = str(result_path) + (f"; warning: {warning}" if warning else "")
            for entry, operation_artifact in operations:
                try:
                    _record_state(store, entry, result_path, operation_artifact, installed_hash)
                    store.save()
                    results.append(ApplyResult(entry.pair.definition.id, entry.pair.target, action, message))
                except (StateError, OSError) as exc:
                    warning_text = f"; warning: {warning}" if warning else ""
                    results.append(ApplyResult(
                        entry.pair.definition.id, entry.pair.target, "installed-state-error",
                        f"skill is present at {result_path}, but manager state was not saved: {exc}{warning_text}",
                    ))
    return results
