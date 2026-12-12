# Spec Delta

## Purpose

Process-attestation-only peer authentication: PID+start snapshots for every harness, structured single-use tokens where the adapter can mint, and no passcodes.

## ADDED Requirements

### Requirement: Snapshot Attestation on Every Send
Every send SHALL store a sender snapshot `(pid, pid_start, role, project)` plus `token_ok` and `evidence_class` (`structured|attested`). `trusted` rendering SHALL require the snapshot tuple to still equal the sender's current registration plus an incarnation-bound grant; a changed incarnation SHALL render `attested` with `incarnation_changed`.

#### Scenario: Snapshot-verified send without grant
- **WHEN** a peer sends with a matching pid/pid_start snapshot but holds no trust grant
- **THEN** the message renders `attested`, not `trusted`

#### Scenario: Incarnation change degrades trust
- **WHEN** the sender re-registers with a new pid_start after sending
- **THEN** delivery renders `attested` with `incarnation_changed` and the receiver is warned

### Requirement: Structured Single-Use Tokens
Where the harness adapter supports minting, a send or grant SHALL carry a single-use token bound to the exact op (recipient + kind + body hash, or trust recipient + sender + decision) with a 10s TTL, consumed atomically. Minting SHALL refuse unless the minting CLI is a direct child of the registered session owner process with a live incarnation. The model SHALL NOT see or type tokens.

#### Scenario: Shell descendant cannot mint
- **WHEN** a shell inside a session's tree runs `attest mint`
- **THEN** minting refuses and no token is issued

#### Scenario: Stale or mismatched token rejected
- **WHEN** a token is presented after its TTL or for a different recipient/body
- **THEN** the send/grant fails closed and nothing is stored

### Requirement: Passcode System Retired
Schema v12 SHALL drop the `passcodes` table; `messages.passcode_ok` and `peer_trust.passcode_generation` SHALL remain always NULL on new rows. There SHALL be no `passcode` subcommand and no `AGENT_BUS_PASSCODE` environment variable. Authentication SHALL be process attestation only.

#### Scenario: Old passcode transcript reference is inert
- **WHEN** a user pastes an old passcode-generation instruction from a stale transcript
- **THEN** no passcode exists to act on it and attestation proceeds by pid/pid_start snapshot

### Requirement: Proof Never Transfers on Reassignment
Claim, handoff, reclaim, or leader-adopt reassignment SHALL drop the previous owner's snapshot and token proof. The new owner SHALL inherit no `trusted` evidence from the prior incarnation.

#### Scenario: Reclaimed slot starts unproven
- **WHEN** a stopped slot is reclaimed by a new incarnation
- **THEN** messages it sends carry only its own fresh snapshot, with no inherited grant evidence
