# Spec Delta

## ADDED Requirements

### Requirement: Repo-Rooted Handoff Directory
Artifacts passed between agents SHALL be staged as files under `<work-root>/.agent-bus/handoff/`, where work-root is the git toplevel of the operating directory, or the operating directory itself outside a git repo. `agent-bus stage-artifact --handoff` SHALL write to that directory under the exact (slugified) artifact name.

#### Scenario: Staging a handoff file inside a repo subdirectory
- **WHEN** an agent in `<repo>/src/deep` runs `stage-artifact --handoff --from-file /tmp/r.md`
- **THEN** the file lands at `<repo>/.agent-bus/handoff/r.md` and the printed path is that absolute path

### Requirement: Automatic .gitignore Hygiene
When operating inside a git repo, the CLI SHALL ensure the toplevel `.gitignore` (the same tracked file as the main repo root `.gitignore`, including from linked worktrees) contains `.agent-bus/` or `.agent-bus`, appending `.agent-bus/` when missing. This check SHALL run on `register` and on `--handoff` staging, SHALL be idempotent, and SHALL NOT fail the enclosing command on error. Outside a git repo, no `.gitignore` SHALL be created or modified.

#### Scenario: Missing entry is appended once
- **WHEN** an agent registers in a repo whose `.gitignore` lacks any `.agent-bus` entry
- **THEN** `.agent-bus/` is appended exactly once; registering again appends nothing

#### Scenario: Existing entry is left alone
- **WHEN** `.gitignore` already contains a `.agent-bus` line
- **THEN** the file is unchanged
