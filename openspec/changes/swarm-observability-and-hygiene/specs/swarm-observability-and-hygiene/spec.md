# Spec Delta

## Purpose

Make swarm mis-registration, dead-recipient tasks, ledger drift, and model
invisibility observable in `register`/`peers`/`monitor`, and codify the
converged operator protocol in SKILL.md — with no schema bump.

## ADDED Requirements

### Requirement: Register CWD Warnings Are Non-Blocking
`register` SHALL compute cwd warnings (unreadable cwd; no git root — suppressed for implicit `_global` registrations; repo root differing from a live peer's, probed under one shared ~1s wall-clock budget) and return them in the register result plus stderr, and SHALL still register the session successfully.

#### Scenario: Reviewer launched from a non-git directory
- **WHEN** a session registers with `--project AAI3` and a readable `--cwd` that has no git root
- **THEN** registration succeeds (exit 0), the result carries a `cwd_no_git_root` warning, and stderr prints it

#### Scenario: Healthy registration has no warnings key
- **WHEN** a session registers from a readable cwd inside the same repo root as live project peers
- **THEN** the result has no `warnings` key and stderr is unchanged

#### Scenario: JSON consumers receive warnings
- **WHEN** `register --json` runs with a cwd whose repo root differs from a live peer's
- **THEN** the JSON record includes `warnings` naming the mismatching peer

#### Scenario: Implicit global registration outside git stays silent
- **WHEN** a session registers with no explicit `--project` from a readable non-git cwd (resolving to `_global`)
- **THEN** no `cwd_no_git_root` warning appears — the warning is reserved for an explicit project disagreeing with a missing git root

#### Scenario: Slow git cannot blow the hook budget
- **WHEN** repo-root probes hang (seconds per call) during a hook-launched registration
- **THEN** `register` still completes within roughly a second of probing: the shared budget expires fail-open, remaining checks are skipped, and the session registers

#### Scenario: Many peers, bounded git probes
- **WHEN** twenty live peers are registered across only a few distinct working directories and a new session registers from a hook with a tight time budget
- **THEN** registration completes promptly: peers in the same directory are matched without any subprocess, distinct peer roots are resolved with at most five repo-root probes, and git failures never block or fail the registration

### Requirement: Monitor Alerts on Unacked Tasks Held by Stopped Sessions
`monitor` SHALL emit code `STOPPED_UNACKED_TASK` (high) for `task.assign`/`handoff` messages in `queued`/`delivered` at least `ack_threshold` old (from delivery, or creation if never delivered) whose recipient is `stopped`, or `offline` with `last_seen` within 6h, and — when an active swarm run exists — created within that run. At most the five longest-waiting per project fire, each summary stating the total count; `unstick_target` is the live leader, else live assigner, else none.

#### Scenario: Stopped reviewer holds a delivered assign (AAI3 F1 replay)
- **WHEN** a reviewer is `stopped` with a `delivered` unacked `task.assign` older than `ack_threshold`
- **THEN** analyze_stalls returns `STOPPED_UNACKED_TASK` with the assigner in evidence and `unstick_target` set to the live leader

#### Scenario: Recipient died before fetching (AAI3 F1 variant)
- **WHEN** a direct `task.assign` was sent to a session that stopped or went offline before ever fetching its inbox, leaving the message `queued` past `ack_threshold`
- **THEN** `STOPPED_UNACKED_TASK` fires — the delivered-only view would have missed it forever

#### Scenario: No leader claimed, assigner is the fallback
- **WHEN** a `STOPPED_UNACKED_TASK` fires while no live leader holds the project lease
- **THEN** `unstick_target` is the assigner session if it is live, so the finding still names an actionable target

#### Scenario: Old offline backlog and pre-run assigns stay silent
- **WHEN** the recipient has been `offline` for over 6 hours, or the aged assign predates the active swarm run's creation
- **THEN** no finding fires for it — historical backlog never floods the monitor (AAI3 measured 38 such rows aged 19h–121h against 1 real case)

#### Scenario: Findings are capped at five, longest-waiting first
- **WHEN** more than five assigns match in one project
- **THEN** exactly five findings fire for the longest-waiting assigns and each summary states the total matching count

#### Scenario: Fresh or acked assigns stay silent
- **WHEN** the assign is younger than `ack_threshold`, already `acked`, `orphaned`, or `priority=low`
- **THEN** no `STOPPED_UNACKED_TASK` finding is emitted for it

#### Scenario: Live recipients keep the existing check only
- **WHEN** the recipient is live (idle/busy) and the delivery is unacked past threshold
- **THEN** only `UNACKED_DELIVERY` fires, never `STOPPED_UNACKED_TASK`

### Requirement: Default Peers and Monitor Exclude Subagent Noise
Default `peers` SHALL exclude offline and `role=subagent` rows (`--all` includes them, DB rows unchanged). `monitor` SHALL exclude `role=subagent` sessions from its evidence set while retaining live listen-off peers.

#### Scenario: Peers default hides offline and subagent rows
- **WHEN** `peers` runs without `--all` in a project containing offline and subagent sessions
- **THEN** neither appears; **THEN** with `--all` both appear

#### Scenario: Busy subagent does not suppress idle-stall evidence
- **WHEN** all peer sessions are idle with open swarm work but a subagent row is `busy`
- **THEN** `ALL_IDLE_OPEN_WORK` still fires

### Requirement: Monitor Warns on Swarm Ledger Drift
`monitor` SHALL emit `SWARM_LEDGER_DRIFT` (medium) when an active run has at least one task and all its tasks are `pending`, while a board post at or after run creation — authored by neither the run creator nor the current leader — starts its subject (after an optional `[#tag]`) with `LANDED` or `VERIFIED`. The warning SHALL NOT transition any task state.

#### Scenario: Board says landed, ledger says pending (AAI3 F2 replay)
- **WHEN** the active run's tasks are all `pending` and a later board post subject/body contains `LANDED`
- **THEN** `SWARM_LEDGER_DRIFT` fires once for the run with pending count and board message ids in evidence

#### Scenario: Pre-run posts or updated tasks stay silent
- **WHEN** the only such board posts predate run creation, or any task is non-`pending`
- **THEN** no drift finding is emitted

#### Scenario: Quoted protocol text and UNVERIFIED stay silent
- **WHEN** a board post subject reads `UNVERIFIED: …`, or `LANDED` appears only in the body, or the post is a `#roster` launch post by the leader/run creator quoting the completion verbs within seconds of launch
- **THEN** no drift finding is emitted — only a worker-authored subject-anchored completion post fires it

### Requirement: Harness-Reported Model Is Recorded and Visible
Adapters SHALL pass the cheapest verified live model source at `register` (pi live ctx model preferred over `AGENT_BUS_MODEL` env; claude env with opportunistic hook-payload model; agy/opencode env), omitting an unusable model string rather than failing registration. `peers` SHALL show `model=` per row; `monitor` SHALL add harness→models diversity over live non-subagent sessions when any model is recorded.

#### Scenario: Pi registers its live model without env
- **WHEN** a pi session starts with a non-null `ctx.model` and no `AGENT_BUS_MODEL`
- **THEN** `sessions.model` equals `<provider>/<model-id>` after registration

#### Scenario: Monitor surfaces vendor/model diversity
- **WHEN** any live non-subagent project session has `sessions.model` set and `monitor` runs
- **THEN** text output includes a `models:` line and JSON includes `model_diversity`, grouped by harness; offline, stopped, and subagent rows never contribute

#### Scenario: No models recorded, no diversity noise
- **WHEN** no live non-subagent session in the project has a model set
- **THEN** `monitor` output is unchanged (no diversity line or key)

#### Scenario: Weird live model string cannot break registration
- **WHEN** a harness reports a live model id that is oversize or contains characters outside the accepted slug set (ordinary multi-segment ids such as `openrouter/meta/muse-ember-1.1:free` are accepted)
- **THEN** the adapter omits the model from registration and the session registers successfully with no recorded model

### Requirement: Operator Protocol Checklist Lives in SKILL.md
`skills/agent-bus/SKILL.md` SHALL document: `trust project` once per sprint; leader claim + fresh checkpoint before `#roster`; `APPROVED-T2` id or waiver before `LANDED`; keeping `swarm_tasks` current with board verbs; `--compact`/rotation between waves; `#seams` ownership pinning with a shim-strip checklist item.

#### Scenario: Sprint-start duties are findable in the skill
- **WHEN** an operator reads SKILL.md §§1/4/5 before launching a swarm
- **THEN** each duty above appears in its section with the exact bus command or post it requires
