# Spec Delta

## Purpose

Lets an attested orchestrator/leader (or a human terminal) centrally change the active model of pi Sessions in a project, with fail-closed errors for every non-pi harness.

## ADDED Requirements

### Requirement: Pi-Only Target Validation
`model set` SHALL only accept pi targets. An explicit `--to` resolving to a non-pi Session, or to a pi `role=subagent` Session, SHALL fail with `FirewallError` `MODEL_SWITCH_UNSUPPORTED` (exit 2) and store nothing. In fleet mode every non-pi Session SHALL appear in the result as `{status: "rejected", code: "MODEL_SWITCH_UNSUPPORTED"}` and SHALL NOT receive a desired-model write.

#### Scenario: Explicit agy target rejected
- **WHEN** `model set openai/gpt-5.4 --to agy:w1` runs
- **THEN** it exits 2 with `MODEL_SWITCH_UNSUPPORTED`, and `agy:w1` has no spool record and no desired model

#### Scenario: Explicit opencode/claude targets rejected
- **WHEN** `model set openai/gpt-5.4 --to opencode:w2` (or a `claude:`/`claude-headless:` target) runs
- **THEN** it exits 2 with `MODEL_SWITCH_UNSUPPORTED` and stores nothing

#### Scenario: Explicit pi subagent rejected
- **WHEN** `model set openai/gpt-5.4 --to pi:sub1` runs where `pi:sub1` has `role=subagent`
- **THEN** it exits 2 with `MODEL_SWITCH_UNSUPPORTED` and stores nothing

#### Scenario: Explicit alias resolving to non-pi rejected
- **WHEN** `model set openai/gpt-5.4 --to @agy-reviewer` runs
- **THEN** it exits 2 with `MODEL_SWITCH_UNSUPPORTED` and stores nothing

#### Scenario: Fleet in a mixed project
- **WHEN** `model set openai/gpt-5.4` runs in a project containing pi and agy Sessions
- **THEN** the command exits 0, each pi target is `queued`, and each agy target is a rejected entry with code `MODEL_SWITCH_UNSUPPORTED`

#### Scenario: Fleet with no pi targets
- **WHEN** `model set openai/gpt-5.4` runs in a project with zero acceptable pi Sessions
- **THEN** it prints the per-target report and exits 2

### Requirement: Authorization and Leader Fencing
The caller SHALL be PID-attested (`caller_verified`) or `human:*` (verified via `_require_human_only`). An agent caller SHALL only target its own registered project. An agent caller switching other Sessions or the fleet SHALL be the live project leader with a matching `--epoch`, else `STALE_EPOCH` (exit 6); self-declared `mode = 'orchestrator'` SHALL NOT satisfy this gate. A `human:*` caller SHALL bypass the leader gate entirely. An attested agent SHALL be permitted a self-switch only (explicit `--to` itself, or a fleet whose acceptable pi set is exactly itself) without a leader or epoch. Targets whose sender filter blocks or mutes the caller SHALL NOT receive a desired-model write.

#### Scenario: Stale master fenced
- **WHEN** a former leader runs `model set` with an old `--epoch`
- **THEN** it exits 6 with `STALE_EPOCH` and stores nothing

#### Scenario: Non-leader agent refused for other targets
- **WHEN** a pi Session with no project leader (whatever its self-declared `mode`, including `orchestrator`) runs a fleet `model set` or `--to` another Session
- **THEN** it exits 2 with `MODEL_SWITCH_FORBIDDEN` and stores nothing

#### Scenario: Attested agent may self-switch without a leader
- **WHEN** a pi Session with no project leader runs `model set <model> --to <itself>`
- **THEN** its own desired model is recorded and other Sessions are unaffected

#### Scenario: Two orchestrators racing for leadership
- **WHEN** an agent runs `model set` with a stale or absent `--epoch` after another agent claimed leadership
- **THEN** it exits 6 with `STALE_EPOCH` and stores nothing

#### Scenario: Unattested caller refused
- **WHEN** `model set` runs with `caller_verified` false
- **THEN** it exits 2 with `MODEL_SWITCH_FORBIDDEN` and stores nothing

#### Scenario: Blocked sender cannot switch a target
- **WHEN** the orchestrator is on a pi target's blocklist and runs a fleet `model set`
- **THEN** that target is a rejected entry, its desired model is unchanged, and other pi targets are queued

#### Scenario: Human terminal bypasses the leader gate
- **WHEN** a human runs `model set openai/gpt-5.4 --project agent-bus` from a plain terminal while an agent holds the project leader lease
- **THEN** pi targets in `agent-bus` are queued, with no `--epoch` required (the owner outranks agent leaders)

### Requirement: Desired-Model Persistence and Wake Record
For each accepted target the bus SHALL, in one transaction, increment `desired_model_gen`, set `desired_model`, append `{post_action: "set_model", model, generation, from_session}` to the target's spool, and audit `model.set_requested`. `sessions.model` SHALL NOT change at request time. Fleet mode SHALL include the caller itself when it is a pi Session in the project. A model reference without a `<provider>/` prefix SHALL be rejected with `INVALID_MODEL` (exit 2) before any write.

#### Scenario: Pi target records desired state and spool wake
- **WHEN** `model set openai/gpt-5.4:high --to pi:w1` runs
- **THEN** `pi:w1` has `desired_model` set with generation 1, its spool holds one `set_model` record, and `sessions.model` is unchanged

#### Scenario: Second request supersedes by generation
- **WHEN** `model set` runs twice for the same pi target
- **THEN** `desired_model_gen` is 2 and `desired_model` is the second model

#### Scenario: Bare model id without provider rejected before any write
- **WHEN** `model set gpt-5.4 --to pi:w1` runs
- **THEN** it exits 2 with `INVALID_MODEL`, and `pi:w1` has no desired model, no spool record, and an unchanged generation

#### Scenario: Stopped resumable pi is pending, not lost
- **WHEN** a fleet `model set` covers a `stopped` pi Session holding an alias slot
- **THEN** its entry is `{status: "pending_resume"}` and its desired model is persisted

#### Scenario: Alias reclaim carries desired state forward
- **WHEN** a new pi Session reclaims a `stopped` `@alias` slot whose predecessor had a pending desired model
- **THEN** the new Session row inherits `desired_model` and `desired_model_gen`, and reconcile queues the switch

### Requirement: Pi Adapter Applies at Idle and Confirms
The pi adapter SHALL apply a `set_model` record only when idle with no pending messages (retrying on `agent_settled`), keeping only the highest generation. It SHALL resolve the model via `ctx.modelRegistry.find`, call `pi.setModel()`, apply a `:thinking` suffix via `pi.setThinkingLevel()` when present, and confirm via `model applied`/`model failed`/`model cleared`. A manual `/model` change SHALL update the bus model tag; when a desired switch is pending and no bus switch is in flight, it SHALL cancel the pending switch (clearing `desired_model` via the self-only `model cleared` command, audited `model.manual_override`) so the owner's choice is never overridden at next idle. Reconcile SHALL run on `session_start` and on `/bus-listen` toggles to `normal|all`, and SHALL compare thinking level when the desired model carries a `:thinking` suffix.

#### Scenario: Idle pi applies and confirms
- **WHEN** an idle pi Session drains a `set_model` record for a resolvable model
- **THEN** its active model changes and the bus records `sessions.model` as the applied `provider/id` with `desired_model` cleared

#### Scenario: Busy pi defers to settle, latest wins
- **WHEN** two `set_model` records arrive while pi is mid-turn
- **THEN** neither applies until `agent_settled`, and only the higher generation is applied

#### Scenario: Unknown model fails closed and reports
- **WHEN** the requested provider/model is not in pi's registry (or `setModel` returns false for missing auth)
- **THEN** the adapter leaves the active model unchanged, confirms `model failed` with a reason code, records that generation as failed (reconcile will not retry it; a new request will), and keeps the desired model for the orchestrator to observe

#### Scenario: Resume reconciles desired state
- **WHEN** a pi Session re-registers (resumed `stopped` slot) with `desired_model` set and a different current model
- **THEN** the adapter queues the desired switch and applies it at the first idle point

#### Scenario: Listen toggle reconciles a missed switch
- **WHEN** a live pi Session with `listen_mode = 'off'` and a pending desired model toggles `/bus-listen normal`
- **THEN** reconcile queues the switch and it applies at the first idle point

#### Scenario: Thinking-only change is not missed
- **WHEN** the desired model is `openai/gpt-5.4:high` and the active model is `openai/gpt-5.4` at a different thinking level
- **THEN** reconcile queues the switch and applies the level at idle

#### Scenario: Manual override cancels a pending switch
- **WHEN** the local user runs `/model` while a desired switch is pending and no bus switch is in flight
- **THEN** the pending desired model is cleared (audited `model.manual_override`), the manual model stays active, and no later idle applies the cancelled switch

### Requirement: Self-Only Confirmation Commands
`model applied` and `model failed` SHALL only succeed for the Session they confirm, from a PID-attested caller of that same Session. `applied` with a matching generation SHALL set `sessions.model` and clear `desired_model`; a stale generation SHALL be a no-op success; a future generation SHALL error `MODEL_SWITCH_STALE`. `failed` SHALL audit `model.failed`, retain the desired model, and record the failed generation so reconcile does not retry it. `model cleared` (self-only, attested) SHALL clear the desired model on a generation match and audit `model.manual_override`.

#### Scenario: Confirm by another session refused
- **WHEN** `pi:w1` runs `model applied --generation 1` naming `pi:w2`'s switch
- **THEN** it errors and `pi:w2`'s desired model is unchanged

#### Scenario: Stale confirmation ignored
- **WHEN** `model applied` arrives with a generation below the current `desired_model_gen`
- **THEN** it is a no-op success and the newer desired model remains pending

#### Scenario: Future generation confirmation rejected
- **WHEN** `model applied` arrives with a generation above the current `desired_model_gen`
- **THEN** it errors with `MODEL_SWITCH_STALE` and the desired model is unchanged

#### Scenario: Failed generation not retried until re-requested
- **WHEN** `model failed` was confirmed for generation N and the Session restarts with `desired_model_gen = N`
- **THEN** reconcile does not re-attempt generation N; a new `model set` (generation N+1) is attempted normally

### Requirement: Schema Migration (v9, or v10 if the sidecar change lands first)
The in-flight `optional-sidecar-daemon-core` change claims version 9; whichever change lands second SHALL take the next version with guarded column checks, so either landing order is safe. The migration SHALL add `sessions.desired_model`, `sessions.desired_model_gen`, and `sessions.desired_model_failed_gen`; re-registering a Session and alias-slot reclaim SHALL preserve/carry forward all three.

#### Scenario: Pre-change database migrates
- **WHEN** a pre-change `bus.db` (v8, or v9 without the desired-model columns) is opened by the new code
- **THEN** all three columns exist with generation defaults 0 and existing rows are intact
