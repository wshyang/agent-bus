# Spec Delta

## Purpose

Codify `.agent-bus/handoff/` rooted at the repository/working-directory root as the canonical artifact handoff location, with automatic main-repo `.gitignore` protection across linked Git worktrees.

## ADDED Requirements

### Requirement: Repo-Rooted Handoff Staging Directory
`agent-bus stage-artifact` SHALL write staged files to `<root>/.agent-bus/handoff/<timestamp_ms>_<slug>` (mode `0600`, `O_CREAT | O_EXCL`), where `<root>` is the canonical main Git repo root (across linked worktrees) or `cwd` outside Git. `--tmp` SHALL select `/tmp/agent-bus-$UID/artifacts/`, `--dir <path>` SHALL override `<root>`, and symlinked `.agent-bus` or `handoff` dirs SHALL be refused.

#### Scenario: Staging from a linked Git worktree resolves to main repo root
- **WHEN** an agent runs `agent-bus stage-artifact --from-file report.md` while `cwd` is a linked worktree `/work/repo-wt1` of main repo `/work/repo`
- **THEN** the file is written under `/work/repo/.agent-bus/handoff/<ts>_report.md` (not `/work/repo-wt1/` and not `/tmp/`)

#### Scenario: Staging outside a Git repository uses working directory
- **WHEN** an agent runs `agent-bus stage-artifact --name notes.md` from a non-Git directory `/work/scratch`
- **THEN** the file is written under `/work/scratch/.agent-bus/handoff/<ts>_notes.md` without touching any `.gitignore`

#### Scenario: Legacy tmp fallback remains available
- **WHEN** an agent runs `agent-bus stage-artifact --tmp --name log.txt`
- **THEN** the file is written under `/tmp/agent-bus-$UID/artifacts/<ts>_log.txt`

#### Scenario: Symlinked handoff directory is refused
- **WHEN** `<root>/.agent-bus/handoff` is a symlink
- **THEN** `stage-artifact` refuses to write and exits non-zero without following the symlink

### Requirement: Automatic Main-Repo `.gitignore` Protection
Before creating `<root>/.agent-bus/handoff/` in a non-bare Git repo, the bus SHALL check `git check-ignore -q .agent-bus/`. If not ignored, it SHALL append `.agent-bus/` to `<main-repo-root>/.gitignore` (or `<git-common-dir>/info/exclude` with `--local-exclude`), refusing symlinked targets, and report `gitignore_updated`. Already-ignored repos SHALL NOT be modified.

#### Scenario: Missing `.agent-bus/` rule is auto-added to main repo `.gitignore` from a linked worktree
- **WHEN** `cwd` is a linked worktree `/work/repo-wt1`, `/work/repo/.gitignore` does not ignore `.agent-bus/`, and an agent runs `agent-bus stage-artifact --name review.md`
- **THEN** `.agent-bus/` is appended to `/work/repo/.gitignore` (not `/work/repo-wt1/.gitignore`), the artifact is written to `/work/repo/.agent-bus/handoff/`, and output indicates `gitignore_updated: true`

#### Scenario: Already-ignored `.agent-bus/` leaves `.gitignore` untouched
- **WHEN** `/work/repo/.gitignore` (or `.git/info/exclude`) already ignores `.agent-bus/`
- **THEN** `stage-artifact` does not modify `/work/repo/.gitignore` and reports `gitignore_updated: false`

#### Scenario: Local exclude opt-in keeps tracked `.gitignore` clean
- **WHEN** an agent runs `agent-bus stage-artifact --local-exclude --name review.md` and `.agent-bus/` is not yet ignored
- **THEN** `.agent-bus/` is appended to `<git-common-dir>/info/exclude` instead of `<main-repo-root>/.gitignore`

### Requirement: Handoff Path Reservation Helper
`agent-bus handoff-path <name>` SHALL ensure `<root>/.agent-bus/handoff/` exists, apply `.gitignore` verification, and print the resolved path `<root>/.agent-bus/handoff/<timestamp_ms>_<slug>` without requiring stdin/file input, so agents writing files directly with editor tools follow the `.agent-bus/handoff/` discipline.

#### Scenario: Reserving a handoff path for direct write
- **WHEN** an agent runs `agent-bus handoff-path review-findings.md` inside `/work/repo`
- **THEN** `/work/repo/.agent-bus/handoff/` exists, `.agent-bus/` is gitignored, and stdout contains `/work/repo/.agent-bus/handoff/<ts>_review-findings.md`

### Requirement: Default Enforcement Against Arbitrary `/tmp` Artifacts
When `send`, `reply`, or `post` attaches `--artifact <path>` pointing inside `/tmp` (or `/private/tmp`) outside `.agent-bus/handoff/` (bus-staged `--tmp` artifacts under `/tmp/agent-bus-$UID/artifacts/` are exempt), the bus SHALL fail with `FirewallError("ARTIFACT_OUTSIDE_HANDOFF")` (exit 2, nothing stored). Enforcement is the default; `AGENT_BUS_STRICT_HANDOFF=0` opts out to a non-fatal stderr warning while still delivering the message.

#### Scenario: Default enforcement rejects `/tmp` artifact
- **WHEN** a peer runs `agent-bus send --to pi:x --kind query --subject "Log" --body "See log" --artifact /tmp/raw.log`
- **THEN** the command fails with `ARTIFACT_OUTSIDE_HANDOFF` (exit 2) and stores nothing

#### Scenario: Opt-out warns without breaking existing callers
- **WHEN** `AGENT_BUS_STRICT_HANDOFF=0` is set and a peer runs the same send with `--artifact /tmp/raw.log`
- **THEN** the message is sent (exit 0) and stderr emits a discipline warning recommending `.agent-bus/handoff/`
