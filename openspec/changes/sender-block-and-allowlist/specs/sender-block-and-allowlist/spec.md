# Spec Delta

## Purpose

Prevent unnecessary agent wakeups and token burn via per-session sender blocklists (with synchronous stop feedback) and PID-attested allow-lists enforced at the bus layer.

## ADDED Requirements

### Requirement: Per-Session Blocklist with Synchronous Stop Feedback
A PID-attested Session (or `human:<user>` with `--for <recipient>`) SHALL be able to add, remove, and list sender block patterns (`<harness>:<sid>`, `@alias`, `role:<role>`). A direct `send`/`reply` from a blocked sender SHALL fail with `FirewallError("RECIPIENT_BLOCKED")` (exit 2) instructing the sender to stop sending, storing no message row and emitting no spool wake. `human:*` senders SHALL never be blocked.

#### Scenario: Blocked sender receives immediate stop error and recipient stays asleep
- **WHEN** `agy:orch` runs `agent-bus block add pi:noisy --reason "looping"` and `pi:noisy` runs `agent-bus send --to agy:orch --kind query --subject "ping" --body "hi"`
- **THEN** `pi:noisy` exits 2 with `RECIPIENT_BLOCKED` telling it to stop sending to `agy:orch`, no message row is inserted, `agy:orch`'s spool is untouched, and `message.blocked` is recorded in `audit_events`

#### Scenario: Urgent messages are also blocked
- **WHEN** `pi:noisy` is blocked by `agy:orch` and sends `--kind blocker --priority urgent` to `agy:orch`
- **THEN** the send still fails with `RECIPIENT_BLOCKED` (exit 2) and does not wake `agy:orch`

#### Scenario: Human owner is never blocked
- **WHEN** `agy:orch` has a block rule and `human:alice` sends a direct message to `agy:orch`
- **THEN** the message is delivered normally

### Requirement: Repeat Blocked-Send Circuit Breaker
When the same sender triggers 3 or more `message.blocked` audit events against the same recipient within 300 seconds, `RECIPIENT_BLOCKED` SHALL escalate its error text with `REPEATED_BLOCKED_SEND` and `agent-bus status` / `monitor` SHALL surface a runaway-sender warning for the human owner.

#### Scenario: Runaway sender surfaces in status after 3 blocked attempts
- **WHEN** `pi:noisy` attempts 3 blocked sends to `agy:orch` within 5 minutes
- **THEN** the 3rd error includes `REPEATED_BLOCKED_SEND` and `agent-bus status --json` includes the runaway sender in its warnings/escalations

### Requirement: Per-Session Allow-List Wake Gating
A PID-attested Session (or `human:<user>` with `--for <recipient>`) SHALL be able to set `allowlist` mode (`--mode reject` default, or `--mode mute`) with allow patterns (`<harness>:<sid>`, `@alias`, `role:<role>`). Matching an allow-list pattern SHALL require `sender_verified == 1` (PID attestation). Explicit `block` rules SHALL override `allow` rules.

#### Scenario: Non-allowlisted direct sender fails fast in reject mode
- **WHEN** `claude:rev` sets `agent-bus allowlist set @orch` (default `reject` mode) and `pi:w1` sends a direct message to `claude:rev`
- **THEN** `pi:w1` fails with `RECIPIENT_ALLOWLISTED` (exit 2) and `claude:rev` is not woken

#### Scenario: Non-allowlisted direct sender is muted in mute mode
- **WHEN** `claude:rev` sets `agent-bus allowlist set @orch --mode mute` and `pi:w1` sends a direct message to `claude:rev`
- **THEN** the message is stored with `priority="low"` (pull-only, zero spool wake) and `pi:w1` receives a stderr notice that `claude:rev` is in allow-list mute mode

#### Scenario: Unattested spoofed sender cannot bypass allow-list
- **WHEN** `claude:rev` allowlists `@orch` (`agy:orch`) and another process spoofs `--session agy:orch` (`sender_verified == 0`)
- **THEN** the send is rejected with `RECIPIENT_ALLOWLISTED` (exit 2)

### Requirement: Multi-Recipient Sends Silently Skip Filtered Recipients
On `board` (`@mention`), `queue:*`, and `project:*` sends, recipients that have blocked the sender or exclude the sender via `allowlist` SHALL be silently skipped in fanout and `emit_spool_notifications()` without failing the send for other eligible recipients.

#### Scenario: Project broadcast skips only the blocking peer
- **WHEN** `pi:peerA` broadcasts to `project:AAI3` while `agy:orch` has blocked `pi:peerA` and `pi:peerB` has not
- **THEN** `pi:peerB` receives the message and spool wake while `agy:orch` receives neither, and the broadcast exits 0

### Requirement: Filter Mutation Authorization and Trust-Deny Synergy
Mutating a Session's block or allow-list rules SHALL require either PID-attested ownership of that Session (`verify_caller == True`) or a `human:<user>` terminal identity (via `--for <recipient>`); otherwise it SHALL fail with `FirewallError("CALLER_UNVERIFIED")` (exit 2). `agent-bus trust deny --from <S> --block` SHALL record both the `peer_trust` deny row and a `block` rule.

#### Scenario: Peer cannot unblock itself on another session
- **WHEN** `pi:noisy` runs `agent-bus block remove --for agy:orch pi:noisy`
- **THEN** the command fails with `CALLER_UNVERIFIED` (exit 2) and the block rule remains active
