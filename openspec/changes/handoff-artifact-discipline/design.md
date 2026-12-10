# Design: handoff-artifact-discipline

## Context
- `stage_artifact` writes `<ts>_<slug>` into the bus-root artifacts dir (`/tmp/agent-bus-$UID/artifacts/`). Paths are non-deterministic and live outside the repo the agents share.
- `paths.detect_repo_root` resolves the *main* repo root via `--git-common-dir` (used for project slugs). Handoff files must instead root at `--show-toplevel` so linked-worktree lanes don't share one directory.
- The `.gitignore` at any worktree's toplevel is the same tracked file as at the main repo root, so appending there checks/edits the main repo root `.gitignore` without dirtying another checkout.

## Decisions

### 1. Work-root resolution (`paths.py`)
- `detect_toplevel(cwd)`: `git -C <cwd> rev-parse --show-toplevel` (existing `_git_stdout` helper, 2s timeout); `None` outside a git repo.
- `detect_work_root(cwd)`: toplevel if found, else resolved cwd.
- `handoff_dir(work_root)`: `<work_root>/.agent-bus/handoff` (pure path join; creation happens at staging time).

### 2. Auto-.gitignore (`paths.py`)
- `ensure_agent_bus_gitignored(work_root) -> bool` (changed?): only called when a toplevel was detected. Reads `<root>/.gitignore` if present; if any stripped line is `.agent-bus` or `.agent-bus/`, no-op. Otherwise appends `.agent-bus/` (creating the file if missing, and ensuring a preceding newline). Returns whether it appended. `OSError` propagates to callers who choose best-effort handling.

### 3. Staging (`firewall.py`)
- `stage_handoff(name, data, work_root) -> Path`: slugify name (same `_SAFE_SLUG_RE` as artifacts), `mkdir -p .agent-bus/handoff` (0o700), write file `0600` with overwrite (deterministic path is the point), return resolved path.

### 4. CLI wiring (`cli.py`)
- `stage-artifact --handoff`: `stage_handoff` into `detect_work_root()` + `ensure_agent_bus_gitignored` when in a git repo. `--name` derivation from `--from-file` (previous change) applies unchanged.
- `register`: after successful registration, best-effort `ensure_agent_bus_gitignored(detect_toplevel(args.cwd or cwd))`; failures swallowed so registration never fails on hygiene.

## Risks / Trade-offs
- Editing a tracked `.gitignore` from `register` is a deliberate, owner-mandated side effect; it is append-only, idempotent, and visible in `git status`.
- Outside a git repo no `.gitignore` is touched (no repo to pollute).
