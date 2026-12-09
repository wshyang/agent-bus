# Spec Delta

## Purpose

Eliminate recurring CLI flag-order errors, detect stale installed harness skills, and prevent unacked informational reply backlogs.

## ADDED Requirements

### Requirement: Flexible Global CLI Flag Placement
The `agent-bus` CLI SHALL accept global flags (`--json`, `--session`, `--harness`, `--bus-dir`) either before or after the subcommand name with identical semantics.

#### Scenario: Trailing --json flag succeeds
- **WHEN** an agent runs `agent-bus peers --project AAI3 --json`
- **THEN** the CLI exits 0 and emits valid JSON identical to `agent-bus --json peers --project AAI3`

### Requirement: Default Artifact Name from Source File
When `agent-bus stage-artifact --from-file <path>` is invoked without `--name`, the CLI SHALL default `--name` to the basename of `<path>`. Invoking `stage-artifact` with stdin (no `--from-file`) and no `--name` SHALL continue to fail with a usage error.

#### Scenario: Staging a file without --name
- **WHEN** an agent runs `agent-bus stage-artifact --from-file /tmp/review-report.md`
- **THEN** the artifact is staged using `review-report.md` as its name and exits 0

### Requirement: Installed Skill Drift Detection in Status
`agent-bus status` SHALL compare the SHA-256 digest of the active runtime `skills/agent-bus/SKILL.md` against any existing installed harness skill copies (read-only) and report any mismatched paths as `skill_drift` in `--json` output and as a warning line in text output. Missing/uninstalled harness directories SHALL be silently ignored.

#### Scenario: Stale agy skill file triggers drift warning
- **WHEN** `~/.gemini/config/plugins/agent-bus/skills/agent-bus/SKILL.md` exists and its SHA-256 differs from the runtime `skills/agent-bus/SKILL.md`
- **THEN** `agent-bus status` prints a `SKILL_DRIFT` warning naming that path and advising `./install.sh`, and `agent-bus status --json` includes it in `skill_drift`

### Requirement: Informational Auto-Ack on Inbox Drain
`agent-bus inbox --auto-ack-info` SHALL mark delivered messages with `kind` in `("reply", "notice")` as `acked` in the same transaction as delivery, while leaving actionable kinds (`task.assign`, `query`, `blocker`, `decision.needed`, `handoff`) in `delivered` state until explicitly acked or replied to. Harness adapters SHALL pass `--auto-ack-info` on automated unread inbox drains.

#### Scenario: Reply is auto-acked while task.assign remains unacked
- **WHEN** `pi:dep1` has one unread `reply` and one unread `task.assign` and the adapter drains `inbox --unread-only --auto-ack-info`
- **THEN** the `reply` transitions to `acked` and the `task.assign` transitions to `delivered`
