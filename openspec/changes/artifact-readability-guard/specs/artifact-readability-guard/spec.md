# Spec Delta

## Purpose

Prevents hand-off artifacts from being attached to messages whose
recipient cannot read them (sandboxed harness + path outside its
`cwd`), by recording a per-session readability capability at
registration and enforcing it at send / reply / post / fanout /
handoff time with an actionable error.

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
SHALL reject with `ARTIFACT_OUTSIDE_RECIPIENT_CWD` (exit 2,
nothing stored) when a restricted recipient cannot read any
artifact (outside both its `cwd` and `<bus_root>/artifacts/`).
Direct reply is enforced via the send path, incl. live-leader
reroute targets. Unrestricted recipients, self-sends, and
`project:*` broadcasts SHALL NOT be blocked.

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

#### Scenario: Direct reply to restricted recipient gated
- **WHEN** replying directly to a restricted agy session with an outside-cwd artifact (incl. a `task.result` rerouted to a restricted live leader)
- **THEN** it exits 2 with `ARTIFACT_OUTSIDE_RECIPIENT_CWD` (checked against the actual recipient); nothing stored

#### Scenario: Project broadcast not gated
- **WHEN** pi broadcasts `project:agent-bus` with an outside-cwd artifact while a restricted peer is listening
- **THEN** the broadcast succeeds for all peers (documented skip)

### Requirement: Board Mention Guard

A board `post` (incl. board replies) with artifacts SHALL be
rejected only when a *mentioned* recipient is restricted and
cannot read an artifact. Mention resolution SHALL reuse
delivery resolution (`_resolve_mention_recipients`): offline
rows skipped, stopped rows checked. Unmentioned posts and
unregistered mentions SHALL NOT be blocked.

#### Scenario: Mentioned restricted recipient blocks post
- **WHEN** a board post mentions `@agyworker` (restricted) and attaches an artifact outside its cwd
- **THEN** it exits 2 with `ARTIFACT_OUTSIDE_RECIPIENT_CWD` and nothing is stored

#### Scenario: Unmentioned board post with artifacts allowed
- **WHEN** a board post has artifacts but mentions no restricted session
- **THEN** the post succeeds

#### Scenario: Board reply to restricted parent author gated
- **WHEN** replying on a board thread whose parent author is a restricted session, with an outside-cwd artifact
- **THEN** the reply is rejected as a mentioned-recipient violation

#### Scenario: Stopped mentioned restricted recipient blocks
- **WHEN** a board post mentions a stopped restricted agy session and attaches an artifact outside its cwd
- **THEN** it exits 2 with `ARTIFACT_OUTSIDE_RECIPIENT_CWD`; nothing stored

#### Scenario: Offline mentioned restricted recipient skipped
- **WHEN** a board post mentions an offline restricted agy session (delivery skips it too)
- **THEN** the post succeeds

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

### Requirement: Fanout and Handoff Guard

`fanout` SHALL check shared artifacts against the resolved
direct/alias recipient before inserting slices; on violation
nothing is stored. `handoff` SHALL check carried artifacts
against the new direct/alias recipient. Queue targets SHALL
be skipped in both. The staged brief under
`<bus_root>/artifacts/` always passes. Fanout/handoff error
hints SHALL also include: recipient re-registers from its
workspace.

#### Scenario: Fanout to restricted alias with outside fork artifact blocked
- **WHEN** fanout targets a restricted alias and the fork pack carries an artifact outside its cwd
- **THEN** it exits 2 with `ARTIFACT_OUTSIDE_RECIPIENT_CWD`; no slices or board summary stored

#### Scenario: Fanout staged brief passes
- **WHEN** fanout targets a restricted alias with only the staged brief artifact
- **THEN** the fanout succeeds (brief is under `<bus_root>/artifacts/`)

#### Scenario: Handoff to restricted recipient with unreadable artifact blocked
- **WHEN** handing off a message carrying an outside-cwd artifact to a restricted direct recipient
- **THEN** it exits 2 with `ARTIFACT_OUTSIDE_RECIPIENT_CWD`; the message stays with its current owner

### Requirement: Fail-Closed Blank Cwd

A restricted recipient whose stored `cwd` is blank SHALL be
treated as able to read no artifacts *via cwd*; the error SHALL
say the cwd is unset. Artifacts under `<bus_root>/artifacts/`
remain readable even with a blank cwd. (Blank cwd cannot arise
via `register`; this covers corrupt/manual rows only.)

#### Scenario: Blank cwd restricted recipient blocked
- **WHEN** a restricted session row has empty cwd and a cwd-path artifact is attached
- **THEN** the send exits 2 with `ARTIFACT_OUTSIDE_RECIPIENT_CWD` stating the cwd is unset

#### Scenario: Blank cwd still allows staged artifact
- **WHEN** a restricted session row has empty cwd and the artifact is under `<bus_root>/artifacts/`
- **THEN** the send succeeds
