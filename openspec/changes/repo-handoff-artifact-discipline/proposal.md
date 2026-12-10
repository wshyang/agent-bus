# Proposal

## Why

Agents collaborating across harnesses (`agy`, `claude`, `pi`, `opencode`) currently stage handoff reports, diffs, and bundles in arbitrary `/tmp` paths (`/tmp/review-*.md`, `/tmp/swarm-handoffs/*`, `/tmp/agent-bus-$UID/artifacts/*`). Those files are scattered outside the repository, vanish across reboots or `/tmp` sweeps, and are awkward to inspect alongside the workspace. At the same time, writing handoff files inside a repo without verifying `.gitignore` risks accidentally staging or committing ephemeral handoff files.

## What Changes

- **Repo-rooted handoff directory (`.agent-bus/handoff/`):**
  - `agent-bus stage-artifact` stages files into `<root>/.agent-bus/handoff/<ts>_<slug>` by default, where `<root>` is the canonical main Git repository root (`detect_repo_root(cwd)`, resolving across linked worktrees) when inside a non-bare Git repository, or the current working directory (`cwd`) outside Git.
  - Add `--dir <path>` (explicit root override) and `--tmp` (explicit legacy `/tmp/agent-bus-$UID/artifacts/` fallback) to `stage-artifact`.
  - Add a dedicated helper `agent-bus handoff-path <name>` (or `stage-artifact --path-only`) that ensures `<root>/.agent-bus/handoff/` exists (with `.gitignore` verified) and prints a collision-free file path so agents that write directly with file tools follow the exact same discipline.
- **Automatic main-repo `.gitignore` verification & repair:**
  - Before creating or writing into `<root>/.agent-bus/handoff/` inside a non-bare Git repository, check whether `.agent-bus/` is already ignored (`git check-ignore -q .agent-bus/`).
  - If not ignored, append `.agent-bus/` to `<main-repo-root>/.gitignore` (creating it if absent, never following symlinks, preserving trailing newline) and report `gitignore_updated: true` in JSON / a stderr note in text mode so callers know `.gitignore` was modified.
  - Support `--local-exclude` (write to `<git-common-dir>/info/exclude` instead of tracked `.gitignore` when the caller must keep `git status` clean) and `--no-gitignore` (skip `.gitignore` mutation, e.g. read-only check or dry run).
- **Soft enforcement & skill codification:**
  - `send`, `reply`, `post`, and `handoff-task` continue accepting any verified `--artifact <path>` for backwards compatibility, but emit a non-fatal stderr warning when attaching files under `/tmp` outside `.agent-bus/handoff/` (unless `--allow-tmp-artifact` or `AGENT_BUS_STRICT_HANDOFF=0` is set; optional `AGENT_BUS_STRICT_HANDOFF=1` upgrades to `FirewallError("ARTIFACT_OUTSIDE_HANDOFF")`).
  - Update `skills/agent-bus/SKILL.md` and `openspec/config.yaml` to codify `.agent-bus/handoff/` as the canonical handoff location and document the `.gitignore` and sandbox trade-offs.

## Capabilities

### New Capabilities
- `repo-handoff-discipline`: Stage and resolve repo-rooted `.agent-bus/handoff/` artifact files with automatic main-repo `.gitignore` protection across linked Git worktrees.

### Modified Capabilities
<!-- None: openspec/specs/ has no main specs yet. -->

## Impact

- Modules: `src/agent_bus/paths.py` (`handoff_dir`, `ensure_handoff_dir`, `ensure_gitignored`, bare-repo check), `src/agent_bus/firewall.py` (`stage_artifact`, optional `/tmp` artifact warning / strict guard), `src/agent_bus/cli.py` (`stage-artifact` flags, `handoff-path` helper, `send`/`reply`/`handoff-task` warning plumbing), `src/agent_bus/context_packs.py` (already copies external files read-only; add integration test).
- Invariant update: `openspec/config.yaml` currently states strictly local storage under `/tmp/agent-bus-$UID`; this change intentionally adds `<repo_root>/.agent-bus/handoff/` (and main-repo `.gitignore` maintenance) as a sanctioned local storage location for handoff artifacts while keeping bus DB, spools, waiters, and Context Pack bundles under `/tmp/agent-bus-$UID`.
- Docs: `skills/agent-bus/SKILL.md`, `README.md`, `GLOSSARY.md`.
- No SQLite schema migration required.
