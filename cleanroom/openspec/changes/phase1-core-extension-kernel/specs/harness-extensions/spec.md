# Spec Delta: harness-extensions

## Purpose

Phase-1 contract for the four harness support extensions (pi, claude, opencode, agy) on the extension seam. Ticket 40 is locked (2026-12-15, with its ponytail amendments): the both-seams architecture in D11 stands, and the phase-1 implementation is minimal — the pi supervisor witness only, plus the loader scope-refusal fix. Per-host native shims and the remaining per-host work (tasks 6.2–6.6) are deferred, not delivered by task 6.1.

## ADDED Requirements

### Requirement: Four harness extensions in phase 1
The phase-1 release SHALL include one harness extension each for pi, claude, opencode and agy. Each SHALL be independently enabled or disabled without affecting the kernel, the core-coordination builtins or the other harness extensions. With every harness extension disabled, standalone CLI and managed messaging SHALL remain fully usable.

#### Scenario: All harness extensions disabled
- **WHEN** the bus runs with all four harness extensions disabled, in standalone and in managed mode
- **THEN** register, send, inbox, ack, board and status work, and host-specific features are reported unavailable without probing or starting any harness

#### Scenario: One host disabled
- **WHEN** only the claude harness extension is disabled
- **THEN** pi, opencode and agy harness features behave as when all four are enabled

### Requirement: Both extension seams supported
A harness extension MAY consist of an in-process bus-side part, an out-of-process host adapter run by the supervisor, or both. Decoders SHALL stay in the host/adapter child; the bus-side part holds only profile/rollout/drift state. The out-of-process path SHALL keep digest approval, nonce handshake, and bounded framing. Effective operations SHALL NOT exceed the catalogue allowlist intersected with the approved grant — build-time scope data, no runtime allowlist machinery in phase 1.

#### Scenario: Supervisor adapter unchanged
- **WHEN** the approved pi adapter package runs under the supervisor on a managed root after the registry checkpoint
- **THEN** it binds, renews, pulls scoped mail, explicitly acknowledges and detaches as before

#### Scenario: Bus-side part cannot widen adapter scope
- **WHEN** a harness extension's in-process part registers a command and marks it callable by adapter principals beyond the kernel and builtin adapter set
- **THEN** that registration is refused at load and the extension does not load; the builtin registration path is unaffected

### Requirement: Phase-1 minimal implementation (ticket 40, task 6.1)
The phase-1 harness implementation SHALL be the pi supervisor witness only, plus the loader refusal of external adapter/view scope widening. Per-host native shims, including any heartbeat-outside-turns timer, SHALL be deferred until a canary proves the need. Install/uninstall SHALL reuse the existing stage/enable/disable flows; no new commands in phase 1. Tasks 6.2–6.6 are not claimed done.

#### Scenario: Pi witness only in phase 1
- **WHEN** the phase-1 harness slice ships
- **THEN** the pi supervisor witness and the scope-widening refusal are present, and no claude, opencode or agy native shim or decoded agy output is built

#### Scenario: Heartbeat shim deferred without canary proof
- **WHEN** no canary has yet proven a heartbeat-outside-model-turns need
- **THEN** no per-host native shim timer is installed by phase 1 (its locked owner, when built, is an operator-installed shim timer, not a supervisor one-shot child)

#### Scenario: Lifecycle reuses existing flows
- **WHEN** an operator installs or removes a harness part in phase 1
- **THEN** only the existing stage/enable/disable flows and settings edits are used, with no new install or uninstall command

### Requirement: Per-host rollout state
Each harness extension SHALL carry a per-host rollout state of `hold` or `canary`. Promotion to `canary` SHALL be an operator opt-in on one machine, gated per host, and only for a version that passed that host's acceptance evidence in both modes. Status and release evidence SHALL report each host's state and verified versions separately. Automatic reverts to `hold` follow the real-host acceptance rules.

#### Scenario: Independent gating
- **WHEN** pi is promoted to canary and agy remains at hold
- **THEN** pi real-source features are enabled, agy real-source features stay disabled, and status lists both states

#### Scenario: Unverified version reverts
- **WHEN** a host reports a version outside its verified set while at canary
- **THEN** that host drops to hold, the revert is audited, and pull delivery keeps working so no mail is lost

### Requirement: agy ships unverified at hold
Until the deferred agy sandbox probe and headless capture have run, the agy harness extension SHALL ship at `hold`, verified only against synthetic fixtures. It SHALL NOT be promotable to canary, and hold is acceptable only while it publishes nothing decoded. Release notes and evidence SHALL state that agy is unverified.

#### Scenario: agy promotion refused
- **WHEN** the operator tries to promote agy to canary before its acceptance evidence exists
- **THEN** the promotion is refused with an unverified-host reason and agy remains at hold

### Requirement: Harness evidence is per host and per mode
Before a host may be promoted, its acceptance evidence SHALL include fixture decoding, a local transcript-corpus sweep within the real-host thresholds, live capture of its content input channel, a privacy test, and scenario runs in both standalone and managed mode on macOS. Linux smoke results are deferred and SHALL NOT be a phase-1 exit criterion.

#### Scenario: Missing managed-mode evidence
- **WHEN** a host's evidence entry has standalone runs but no managed-mode run
- **THEN** that host cannot be promoted to canary
