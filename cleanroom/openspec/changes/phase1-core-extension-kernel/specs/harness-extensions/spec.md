# Spec Delta: harness-extensions

## Purpose

Phase-1 has two distinct milestones that SHALL NOT be conflated. The task 6.1 SLICE deliverable is the contract correction plus a pi-only minimal checkpoint: the pi supervisor witness and the loader scope-refusal fix (Ticket 40 is locked, 2026-12-15, with its ponytail amendments; the both-seams architecture in D11 stands). The phase-1 RELEASE contract is broader: it is met only when tasks 6.1–6.6 are all complete — pi, claude and opencode at canary on their per-host acceptance evidence, agy shipped at hold unverified, per-host rollout/drift/revert live (6.2), and the four-extension requirement below satisfied. Shipping the 6.1 pi-only checkpoint satisfies 6.1; it does not by itself satisfy, or get reported as, the phase-1 release. Per-host native shims and the remaining per-host work are tasks 6.2–6.6, deferred beyond the 6.1 slice, not delivered by it.

## ADDED Requirements

### Requirement: Four harness extensions in phase 1
At the phase-1 RELEASE (tasks 6.1–6.6 complete — not the 6.1 slice alone), the release SHALL include one harness extension each for pi, claude, opencode and agy, with pi, claude and opencode at canary and agy at hold. Each SHALL be independently enabled or disabled without affecting the kernel, the core-coordination builtins or the other harness extensions. With every harness extension disabled, standalone CLI and managed messaging SHALL remain fully usable.

#### Scenario: All harness extensions disabled
- **WHEN** the bus runs with all four harness extensions disabled, in standalone and in managed mode
- **THEN** register, send, inbox, ack, board and status work, and host-specific features are reported unavailable without probing or starting any harness

#### Scenario: One host disabled
- **WHEN** only the claude harness extension is disabled
- **THEN** pi, opencode and agy harness features behave as when all four are enabled

#### Scenario: Release requires 6.1–6.6 complete
- **WHEN** the phase-1 release is claimed
- **THEN** 6.2 rollout/drift/revert, 6.3 pi canary, 6.4 claude canary, 6.5 opencode canary and 6.6 agy-at-hold evidence below are all present, and a pi-only 6.1 checkpoint alone is not reported as the release

### Requirement: Both extension seams supported
A harness extension MAY consist of an in-process bus-side part, an out-of-process host adapter run by the supervisor, or both. Decoders SHALL stay in the host/adapter child; the bus-side part holds only profile/rollout/drift state. The out-of-process path SHALL keep digest approval, nonce handshake, and bounded framing. Effective operations SHALL NOT exceed the catalogue allowlist intersected with the approved grant — build-time scope data, no runtime allowlist machinery in phase 1.

#### Scenario: Supervisor adapter unchanged
- **WHEN** the approved pi adapter package runs under the supervisor on a managed root after the registry checkpoint
- **THEN** it binds, renews, pulls scoped mail, explicitly acknowledges and detaches as before

#### Scenario: Bus-side part cannot widen adapter scope
- **WHEN** a harness extension's in-process part registers a command and marks it callable by adapter principals beyond the kernel and builtin adapter set
- **THEN** that registration is refused at load and the extension does not load; the builtin registration path is unaffected

### Requirement: Task 6.1 slice — pi-only minimal checkpoint (ticket 40, task 6.1)
The task 6.1 SLICE SHALL be the pi supervisor witness only, plus the loader refusal of external adapter/view scope widening and its immutable published scopes. This is a checkpoint, not the phase-1 release: per-host native shims, including any heartbeat-outside-turns timer, are deferred to tasks 6.2–6.6 until a canary proves the need, and 6.1 SHALL NOT claim them done. Install/uninstall SHALL reuse the existing stage/enable/disable flows; no new commands in the slice.

#### Scenario: Pi witness only in the 6.1 slice
- **WHEN** the task 6.1 slice ships
- **THEN** the pi supervisor witness and the scope-widening refusal are present, no claude, opencode or agy native shim or decoded agy output is built, and the phase-1 release is not claimed complete

#### Scenario: Heartbeat shim deferred without canary proof
- **WHEN** no canary has yet proven a heartbeat-outside-model-turns need
- **THEN** no per-host native shim timer is installed by the 6.1 slice (its locked owner, when built, is an operator-installed shim timer, not a supervisor one-shot child)

#### Scenario: Lifecycle reuses existing flows
- **WHEN** an operator installs or removes a harness part in the 6.1 slice
- **THEN** only the existing stage/enable/disable flows and settings edits are used, with no new install or uninstall command

### Requirement: Per-host rollout state
Each harness extension SHALL carry a per-host rollout state of `hold` or `canary` (task 6.2). Promotion to `canary` SHALL be an operator opt-in on one machine, gated per host, and only for a version that passed that host's acceptance evidence in both modes. Status and release evidence SHALL report each host's state and verified versions separately. Automatic reverts to `hold` follow the real-host acceptance rules.

#### Scenario: Independent gating
- **WHEN** pi is promoted to canary and agy remains at hold
- **THEN** pi real-source features are enabled, agy real-source features stay disabled, and status lists both states

#### Scenario: Unverified version reverts
- **WHEN** a host reports a version outside its verified set while at canary
- **THEN** that host drops to hold, the revert is audited, and pull delivery keeps working so no mail is lost

### Requirement: agy ships unverified at hold
Until the deferred agy sandbox probe and headless capture have run, the agy harness extension SHALL ship at `hold` (task 6.6), verified only against synthetic fixtures. It SHALL NOT be promotable to canary, and hold is acceptable only while it publishes nothing decoded. Release notes and evidence SHALL state that agy is unverified.

#### Scenario: agy promotion refused
- **WHEN** the operator tries to promote agy to canary before its acceptance evidence exists
- **THEN** the promotion is refused with an unverified-host reason and agy remains at hold

### Requirement: Harness evidence is per host and per mode
Before a host may be promoted (tasks 6.3–6.5: pi, claude, opencode canary), its acceptance evidence SHALL include fixture decoding, a local transcript-corpus sweep within the real-host thresholds, live capture of its content input channel, a privacy test, and scenario runs in both standalone and managed mode on macOS. Linux smoke results are deferred and SHALL NOT be a phase-1 exit criterion.

#### Scenario: Missing managed-mode evidence
- **WHEN** a host's evidence entry has standalone runs but no managed-mode run
- **THEN** that host cannot be promoted to canary
