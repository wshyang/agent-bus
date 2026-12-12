# Design & Independent Assessment: repo-handoff-artifact-discipline

## 1. Independent Assessment (Feasibility, Risks & Alternatives)

### Feasibility: High
`src/agent_bus/paths.py` already implements `detect_repo_root(cwd)` (`paths.py:132-141`), which resolves `--git-common-dir` to `common.parent` across linked Git worktrees and falls back to `--show-toplevel`. `context_packs.py:_bundle_file_readonly()` (`context_packs.py:32-50`) already handles files outside `/tmp/agent-bus-$UID` by copying them into read-only (`0400`) pack bundles. No SQLite schema migration or external dependency is needed.

### Key Risks & Edge Cases Identified
1. **Dirtying tracked `.gitignore` during active waves (HIGH operational risk):**
   - Auto-appending `.agent-bus/` to `<main-repo-root>/.gitignore` mutates a tracked file in the primary checkout.
   - If the main checkout was clean, `git status` becomes dirty (`M .gitignore`), which can block `git merge --ff-only`, `git pull`, or `agent-bus wave land` until committed or reverted, or cause `.gitignore` to be swept into an unrelated worker commit.
   - **Mitigation:** Always run `git -C <main-repo-root> check-ignore -q .agent-bus/` first (if already ignored by `.gitignore`, `.git/info/exclude`, or global gitignore, do nothing). Emit an explicit `gitignore_updated: true` flag in JSON and a stderr notice whenever `.gitignore` is edited, and offer `--local-exclude` (writes `<git-common-dir>/info/exclude`, which applies to all linked worktrees without dirtying `git status`) as an opt-in escape hatch.
2. **Linked worktree root vs main repo root (DESIGN FORK):**
   - *Option A (Recommended — Main repo root via `detect_repo_root`):* All worktrees share `<main-repo-root>/.agent-bus/handoff/`. Cross-worktree handoffs survive `git worktree remove`, and an orchestrator in the main checkout can read worker handoffs directly inside its own workspace.
   - *Option B (Worktree-local root via `--show-toplevel`):* Each worktree has its own `.agent-bus/handoff/`. Risk: deleting a worker worktree after integration destroys its handoff artifacts, and a main-repo-sandboxed orchestrator cannot read files in sibling worktree dirs.
   - **Decision:** Default to Option A (`detect_repo_root`), with `--dir <path>` for explicit worktree-local or custom overrides.
3. **Antigravity Standard Sandbox dot-directory restriction (HIGH harness-specific risk):**
   - In Antigravity Standard Sandbox Mode (`BypassSandbox: false`), writing into dot-directories (like `.agent-bus/`) or `.gitignore`-matched paths inside `<workspace>` can fail with `Operation not permitted` or trigger a 60s approval timeout.
   - **Mitigation:** Keep `--tmp` as a documented fallback (`stage-artifact --tmp`), and ensure `stage-artifact` catches `PermissionError`/`OSError` cleanly with a clear hint (`--tmp` or unsandboxed write) rather than a raw traceback. Note this explicitly in `skills/agent-bus/SKILL.md`.
4. **Symlink & path-traversal safety:**
   - Just like `ensure_root()` in `paths.py:24-45`, `.agent-bus`, `.agent-bus/handoff`, and `.gitignore` must reject symlinks (`is_symlink()` / `O_NOFOLLOW`), use `0o700` for `.agent-bus/handoff` and `0o600` (`O_CREAT | O_EXCL`) for staged files, and sanitize `<slug>` with `_SAFE_SLUG_RE`.
5. **Bare repos & submodules:**
   - Bare repos (`git rev-parse --is-bare-repository == "true"`) have no working tree or `.gitignore` → skip git root and fall back to `cwd` (or `--tmp`).
   - Git submodules have `--git-common-dir` ending in `.git/modules/<name>` (`common.name != ".git"`), so `detect_repo_root` naturally falls back to `--show-toplevel` (the submodule root), checking the submodule's `.gitignore` rather than corrupting the superproject.
6. **Backwards compatibility with existing tests & `/tmp` attachments:**
   - Existing unit tests (`tests/test_firewall.py`, `tests/test_cli_ergonomics.py`, `tests/test_context_packs.py`) call `stage_artifact(name, data, root)` expecting `root / "artifacts"` when `root` is an isolated temp bus dir, or attach arbitrary verified files.
   - **Mitigation:** Preserve `stage_artifact(name, data, root=...)` behavior when an explicit `root` (bus dir) is passed in Python unit tests unless `handoff_root` is passed, while making the CLI `stage-artifact` default to repo-rooted `.agent-bus/handoff/` (unless `--tmp` or `--bus-dir` without `--dir`? Careful: CLI tests passing `--bus-dir <tmp>` in a non-git temp dir or inside this repo need predictable isolation — see Decision 3 below).

### Alternatives Considered
| Alternative | Pros | Cons | Verdict |
|---|---|---|---|
| **Always write `.git/info/exclude` instead of `.gitignore`** | Never dirties `git status` or tracked `.gitignore`; applies to all worktrees | Invisible to teammates/CI; diverges from explicit owner requirement to maintain `.gitignore` | Offer as `--local-exclude` opt-in; default to main-repo `.gitignore` per owner requirement |
| **Reject `--artifact` paths outside `.agent-bus/handoff/` by default** (owner amendment: enforcement default-on, `AGENT_BUS_STRICT_HANDOFF=0` opts out to warnings; bus `--tmp` artifacts exempt) | Strongest enforcement | Breaks attaching real repo files (`docs/openapi.json`) — no: only `/tmp` paths outside handoff/bus-artifacts are rejected; repo files unaffected | **Adopted by owner decision** (originally soft-warning proposal) |
| **Keep `/tmp/agent-bus-$UID/artifacts/` and symlink `.agent-bus/handoff` to it** | Zero repo disk usage | Breaks symlink-refusal security invariant, fails across reboots, violates repo locality | Rejected |

---

## 2. Technical Design

### 1. Path & `.gitignore` helpers in `src/agent_bus/paths.py`
- Add `is_bare_repo(cwd) -> bool` using `_git_stdout(target, "rev-parse", "--is-bare-repository") == "true"`.
- Add `resolve_handoff_base(cwd: str | Path | None = None, override_dir: str | Path | None = None) -> tuple[Path, Path | None]`:
  - Returns `(base_dir, git_main_root)`.
  - If `override_dir` is given: `base = Path(override_dir).expanduser().resolve()`; `git_main_root = None if is_bare_repo(base) else detect_repo_root(base)`.
  - Else: `cur = Path(cwd).expanduser().resolve() if cwd else Path.cwd().resolve()`; if `not is_bare_repo(cur)`, `repo = detect_repo_root(cur)` → `(repo or cur, repo)`; else `(cur, None)`.
- Add `ensure_gitignored(main_repo_root: Path, entry: str = ".agent-bus/", *, local_exclude: bool = False) -> bool`:
  - Run `git -C <main_repo_root> check-ignore -q <entry>`; if returncode == `0`, return `False` (already ignored, zero writes).
  - Target file: `(_resolve_git_common_dir(str(main_repo_root)) / "info" / "exclude")` if `local_exclude` else `(main_repo_root / ".gitignore")`.
  - Refuse if target file `is_symlink()`.
  - Read existing bytes if present; check line-by-line for exact `entry` / `entry.rstrip("/")` match (defense in depth against `check-ignore` edge cases).
  - Append `("\n" if existing and not existing.endswith("\n") else "") + entry + "\n"` atomically (write temp file in same dir + `os.replace`, preserving existing mode if present).
  - Return `True`.
- Add `ensure_handoff_dir(cwd=None, *, override_dir=None, update_gitignore=True, local_exclude=False) -> tuple[Path, bool]`:
  - Resolves `(base, git_root)`.
  - If `git_root is not None` and `update_gitignore`: `updated = ensure_gitignored(git_root, ".agent-bus/", local_exclude=local_exclude)`.
  - Creates `base / ".agent-bus"` and `base / ".agent-bus" / "handoff"` (refusing symlinks on either component, `0o700` on `handoff`).
  - Returns `(handoff_dir, gitignore_updated)`.

### 2. Staging & Soft Warning in `src/agent_bus/firewall.py`
- Extend `stage_artifact(name: str, data: bytes, root: Path | None = None, *, dest_dir: Path | None = None) -> Path`:
  - If `dest_dir is not None`, write into `dest_dir / f"{ts}_{slug}"` (`O_CREAT | O_EXCL`, `0o600`), keeping existing `root` / `artifacts_dir(root)` path 100% backwards-compatible for direct Python callers.
- Add `check_artifact_discipline(artifacts: list[str], *, strict: bool | None = None) -> list[str]`:
  - Returns warning strings for any resolved artifact path under `/tmp` or `/private/tmp` whose parts do not contain `(".agent-bus", "handoff")` (bus-staged `/tmp/agent-bus-$UID/artifacts/` files exempt). Enforcement is default-on: with `strict` resolved True (default, or `AGENT_BUS_STRICT_HANDOFF=1`) and warnings non-empty, raise `FirewallError("ARTIFACT_OUTSIDE_HANDOFF", ...)`; `AGENT_BUS_STRICT_HANDOFF=0` opts out to warnings.

### 3. CLI (`src/agent_bus/cli.py`)
- `stage-artifact`:
  - Add `--dir <path>`, `--tmp`, `--local-exclude`, `--no-gitignore`.
  - Default (no `--tmp`): calls `ensure_handoff_dir(override_dir=args.dir, update_gitignore=not args.no_gitignore, local_exclude=args.local_exclude)` and passes `dest_dir` to `stage_artifact`.
  - When `--tmp` is passed: uses legacy `artifacts_dir(root)`.
  - JSON output: `{"path": str(dest), "bytes": len(data), "gitignore_updated": updated}`.
  - Text output: prints `str(dest)` on stdout (preserving `$(agent-bus stage-artifact ...)` shell capture!); if `updated`, prints notice to stderr.
- `handoff-path`:
  - `agent-bus handoff-path <name> [--dir <path>] [--local-exclude] [--no-gitignore]`
  - Calls `ensure_handoff_dir(...)`, returns `<handoff_dir>/<ts>_<slug>` (stdout in text mode, JSON with `path` + `gitignore_updated` in `--json` mode).
- `send`, `reply`, `post`, `handoff-task`:
  - Call `check_artifact_discipline(resolved_artifacts, strict=...)`; print any warnings to stderr (never stdout, preserving `--json` parseability).

### 4. Docs & Config
- Update `openspec/config.yaml` local-storage invariant note to explicitly permit `<repo_root>/.agent-bus/handoff/` + main-repo `.gitignore` rule.
- Update `skills/agent-bus/SKILL.md` Section 2 & `README.md` with the `.agent-bus/handoff/` discipline, `stage-artifact` / `handoff-path` examples, `--local-exclude`, and the Antigravity Standard Sandbox `--tmp` fallback note.
