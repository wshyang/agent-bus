# Spec Delta

## Purpose

Prevents hand-off artifacts from being attached to messages whose
recipient cannot read them (sandboxed harness + path outside its
`cwd`), by recording a per-session readability capability at
registration and enforcing it at send / reply / post time with an
actionable error.

## ADDED Requirements

### Requirement: Readability Capability at Registration

`register` SHALL resolve a `read_outside_cwd` boolean per session:
explicit `--read-outside-cwd` / `--no-read-outside-cwd` wins; else
a previously stored explicit value is preserved across bare
re-registers; else the harness default applies (`agy` = False;
`pi`, `claude`, `claude-headless`, `opencode`, unknown = True).
The value SHALL be stored in `sessions.meta_json` under key
`read_outside_cwd` (no schema migration) and surfaced computed in
the `whoami` session payload.

#### Scenario: agy defaults to restricted
- **WHEN** an `agy:<id>` session registers without flags
- **THEN** `whoami` shows `read_outside_cwd=false`

#### Scenario: pi defaults to unrestricted
- **WHEN** a `pi:<id>` session registers without flags
- **THEN** `whoami` shows `read_outside_cwd=true`

#### Scenario: Explicit override survives bare re-register
- **WHEN** an agy session registers with `--read-outside-cwd`, then re-registers bare
- **THEN** `whoami` still shows `read_outside_cwd=true`

#### Scenario: Legacy row without the key resolves by harness
- **WHEN** a pre-existing session row has no `read_outside_cwd` meta key
- **THEN** enforcement uses the harness default for its `harness` column

### Requirement: Direct Send and Reply Guard

For a direct `send` or direct `reply` with artifacts, the bus
SHALL resolve each artifact and the recipient `cwd`, and reject
with `ARTIFACT_OUTSIDE_RECIPIENT_CWD` (exit 2, nothing stored)
when the restricted recipient and any artifact is outside both
the recipient `cwd` and `<bus_root>/artifacts/`. Unrestricted
recipients and self-sends SHALL NOT be blocked.

#### Scenario: Restricted recipient, artifact in foreign worktree
- **WHEN** pi sends `--artifact /other/worktree/handoff.md` to a restricted agy session with cwd `/proj`
- **THEN** it exits 2 with `ARTIFACT_OUTSIDE_RECIPIENT_CWD` naming recipient, cwd, and path; no message stored

#### Scenario: Artifact inside recipient cwd allowed
- **WHEN** the artifact resolves under the restricted recipient's cwd
- **THEN** the send succeeds and the message carries the artifact

#### Scenario: Staged artifact allowed for restricted recipient
- **WHEN** the artifact resolves under `<bus_root>/artifacts/` (e.g. from `stage-artifact`)
- **THEN** the send succeeds even though the path is outside the recipient cwd

#### Scenario: Unrestricted recipient never blocked
- **WHEN** pi sends an outside-cwd artifact to an unrestricted pi recipient
- **THEN** the send succeeds

#### Scenario: Symlinked tmp prefix does not false-positive
- **WHEN** the artifact path is given via a symlinked `/tmp` prefix of a path under the recipient cwd
- **THEN** resolution compares real paths and the send succeeds

### Requirement: Board Mention Guard

A board `post` (including board replies) with artifacts SHALL be
rejected only when a *mentioned* recipient session (resolved in
the project) is restricted and an artifact is unreadable to it.
Posts mentioning no restricted session — including posts with no
mentions at all — SHALL NOT be blocked by this guard.
Unregistered mentions SHALL be skipped.

#### Scenario: Mentioned restricted recipient blocks post
- **WHEN** a board post mentions `@agyworker` (restricted) and attaches an artifact outside its cwd
- **THEN** it exits 2 with `ARTIFACT_OUTSIDE_RECIPIENT_CWD` and nothing is stored

#### Scenario: Unmentioned board post with artifacts allowed
- **WHEN** a board post has artifacts but mentions no restricted session
- **THEN** the post succeeds

#### Scenario: Board reply to restricted parent author gated
- **WHEN** replying on a board thread whose parent author is a restricted session, with an outside-cwd artifact
- **THEN** the reply is rejected as a mentioned-recipient violation

### Requirement: Error Contract and Bypass

Violations SHALL raise `FirewallError` code
`ARTIFACT_OUTSIDE_RECIPIENT_CWD`: the message names the
recipient, its `cwd`, each offending path, and both retries
(copy into `<cwd>/.agent-bus/handoff/` or `stage-artifact`).
`send` / `reply` / `post` SHALL accept
`--allow-unreadable-artifacts`; when set, the guard is skipped
and bypassed recipient ids are recorded in the result as
`artifact_guard_bypassed`.

#### Scenario: Bypass flag allows and records
- **WHEN** pi sends with `--allow-unreadable-artifacts` to a restricted agy session
- **THEN** the send succeeds and the result lists that session under `artifact_guard_bypassed`

#### Scenario: Missing artifact keeps prior error
- **WHEN** any send attaches a nonexistent artifact path
- **THEN** it fails with `ARTIFACT_NOT_FOUND` (existing contract), not the readability error

### Requirement: Fail-Closed Blank Cwd

A restricted recipient whose stored `cwd` is blank SHALL be
treated as able to read no artifacts; the error SHALL say the
cwd is unset. (Blank cwd cannot arise via `register`; this covers
corrupt/manual rows only.)

#### Scenario: Blank cwd restricted recipient blocked
- **WHEN** a restricted session row has empty cwd and an artifact is attached
- **THEN** the send exits 2 with `ARTIFACT_OUTSIDE_RECIPIENT_CWD` stating the cwd is unset
