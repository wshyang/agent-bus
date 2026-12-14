# Spec Delta: harness-extensions

## Purpose

Phase-1 contract for the four harness support extensions (pi, claude, opencode, agy) on the extension seam. What each package contains and where the bus-side/host-side split falls is owned by ticket 40 (pending). These requirements hold under any outcome of that ticket.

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
A harness extension MAY consist of an in-process bus-side part loaded through the extension framework, an out-of-process host-side adapter run by the existing operator-authorized supervisor, or both. The out-of-process path SHALL keep its digest-pinned approval, private handshake with nonce and generation, and bounded framing. A harness extension's effective operations from either seam SHALL NOT exceed the command catalogue's allowlist for its principal kind intersected with its approved grant.

#### Scenario: Supervisor adapter unchanged
- **WHEN** the approved pi adapter package runs under the supervisor on a managed root after the registry checkpoint
- **THEN** it binds, renews, pulls scoped mail, explicitly acknowledges and detaches as before

#### Scenario: Bus-side part cannot widen adapter scope
- **WHEN** a harness extension's in-process part registers a command and marks it callable by adapter principals beyond the kernel and builtin adapter set
- **THEN** that registration is refused and the extension does not load

### Requirement: Per-host rollout state
Each harness extension SHALL carry a per-host rollout state of `hold` or `canary`. Promotion to `canary` SHALL be an operator opt-in on one machine, gated per host, and only for a version that passed that host's acceptance evidence in both modes. Status and release evidence SHALL report each host's state and verified versions separately. Automatic reverts to `hold` follow the real-host acceptance rules.

#### Scenario: Independent gating
- **WHEN** pi is promoted to canary and agy remains at hold
- **THEN** pi real-source features are enabled, agy real-source features stay disabled, and status lists both states

#### Scenario: Unverified version reverts
- **WHEN** a host reports a version outside its verified set while at canary
- **THEN** that host drops to hold, the revert is audited, and pull delivery keeps working so no mail is lost

### Requirement: agy ships unverified at hold
Until the deferred agy sandbox probe and headless capture have run, the agy harness extension SHALL ship at `hold`, verified only against synthetic fixtures. It SHALL NOT be promotable to canary. Release notes and evidence SHALL state that agy is unverified.

#### Scenario: agy promotion refused
- **WHEN** the operator tries to promote agy to canary before its acceptance evidence exists
- **THEN** the promotion is refused with an unverified-host reason and agy remains at hold

### Requirement: Harness evidence is per host and per mode
Before a host may be promoted, its acceptance evidence SHALL include fixture decoding, a local transcript-corpus sweep within the real-host thresholds, live capture of its content input channel, a privacy test, and scenario runs in both standalone and managed mode on macOS. Linux smoke results are deferred and SHALL NOT be a phase-1 exit criterion.

#### Scenario: Missing managed-mode evidence
- **WHEN** a host's evidence entry has standalone runs but no managed-mode run
- **THEN** that host cannot be promoted to canary
