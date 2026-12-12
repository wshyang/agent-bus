# Tasks

## 1. Path Resolution & `.gitignore` Protection
- [x] 1.1 Add `is_bare_repo`, `resolve_handoff_base`, `ensure_gitignored` (checking `git check-ignore -q .agent-bus/` first, atomic write to `<main-repo-root>/.gitignore` or `<git-common-dir>/info/exclude` on `local_exclude=True`, symlink refusal), and `ensure_handoff_dir` to `src/agent_bus/paths.py`.
- [x] 1.2 Ensure linked worktrees resolve to the canonical main repo root (via `--git-common-dir`), submodules resolve to submodule root (`--show-toplevel`), and non-Git / bare-repo directories fall back cleanly to `cwd`.

## 2. Firewall & Staging
- [x] 2.1 Extend `stage_artifact` in `src/agent_bus/firewall.py` with optional `dest_dir: Path | None = None` while keeping `root`-based legacy behavior intact.
- [x] 2.2 Add `check_artifact_discipline(artifacts, strict=None)` in `src/agent_bus/firewall.py` to reject `/tmp` paths outside `.agent-bus/handoff/` by default (`FirewallError("ARTIFACT_OUTSIDE_HANDOFF")`; bus `--tmp` artifacts exempt), with `AGENT_BUS_STRICT_HANDOFF=0` opting out to warnings. (Owner amendment: enforcement default-on.)

## 3. CLI Helpers & Plumbing
- [x] 3.1 Update `stage-artifact` in `src/agent_bus/cli.py` to default to `<repo_root>/.agent-bus/handoff/`, add `--dir`, `--tmp`, `--local-exclude`, `--no-gitignore`, include `gitignore_updated` in `--json` output, and emit `.gitignore` update notices to stderr only (keeping stdout clean for path capture).
- [x] 3.2 Add `agent-bus handoff-path <name> [--dir ...] [--local-exclude] [--no-gitignore]` in `src/agent_bus/cli.py`.
- [x] 3.3 Wire `check_artifact_discipline` into `send`, `reply`, and `post` in `src/agent_bus/cli.py` (default enforcement raises before storing; opt-out warnings to stderr). `handoff-task` carries no `--artifact` surface.

## 4. Docs, Invariants & Tests
- [x] 4.1 Update `openspec/config.yaml`, `skills/agent-bus/SKILL.md`, `README.md`, and `GLOSSARY.md` with `.agent-bus/handoff/` discipline, `.gitignore` behavior, `--local-exclude`, and sandbox `--tmp` fallback guidance.
- [x] 4.2 Add unit tests (`tests/test_handoff_discipline.py`) covering: main repo staging, linked-worktree staging resolving to main repo root and updating main `.gitignore`, already-ignored no-op, `--local-exclude` writing `.git/info/exclude`, non-Git fallback to `cwd`, symlink refusal on `.agent-bus`/`.gitignore`, `handoff-path`, `--tmp` fallback, `/tmp` artifact warning vs `AGENT_BUS_STRICT_HANDOFF=1`, and Context Pack bundling of `.agent-bus/handoff/` files.
- [x] 4.3 Run full `pytest` / `unittest` suite including `tests/test_audit_hygiene.py` and verify any existing CLI `stage-artifact` tests stay green.
