"""Command-line entry point for skill-manager."""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

from .catalog import load_catalog
from .state import StateError
from .targets import TargetError
from .ui import run_skill_manager_tui


def _default_catalog() -> Path:
    return Path(__file__).resolve().parents[3] / "skill-definitions"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Select, install, and update skills across coding harnesses.")
    parser.add_argument("--catalog", type=Path, default=_default_catalog(), help="skill definition directory")
    parser.add_argument("--project", nargs="?", const=".", help="also discover and install in a project under HOME (optional path; default: current directory)")
    parser.add_argument("--validate-catalog", action="store_true", help="validate and list catalog definitions")
    args = parser.parse_args(argv)

    if args.validate_catalog:
        definitions, issues = load_catalog(args.catalog)
        for issue in issues:
            print(f"{issue.path}: {issue.message}", file=sys.stderr)
        for definition in definitions:
            print(f"{definition.id}\t{definition.name}\t{', '.join(definition.targets)}")
        return 1 if issues else 0

    if not sys.stdin.isatty() or not sys.stdout.isatty():
        print("skill-manager requires an interactive terminal; use --validate-catalog for a catalog check.", file=sys.stderr)
        return 2
    definitions, issues = load_catalog(args.catalog)
    if issues:
        for issue in issues:
            print(f"{issue.path}: {issue.message}", file=sys.stderr)
        return 1
    try:
        project_root = Path(args.project).expanduser() if args.project is not None else None
        return run_skill_manager_tui(definitions, project_root=project_root)
    except (OSError, ValueError, StateError, TargetError) as exc:
        print(f"skill-manager: {exc}", file=sys.stderr)
        return 1
