# Spec Delta

## Purpose

Lets a recipient Session remember which peers it trusts, so verified messages from them are framed as trusted and acted on without re-prompting the user. Trust requires two layers: hardened PID attestation and a per-destination passcode chosen by the sender.

## ADDED Requirements

### Requirement: Sender PID Attestation
On every CLI send and reply the bus SHALL record `sender_verified`: 1 iff the sending Session row is not tombstoned and its live owner `(pid, pid_start)` is the calling process or an ancestor of it, else 0. `AGENT_BUS_OWNER_PID` SHALL NOT affect attestation. Writers that do not attest SHALL leave it NULL. Re-registering a Session whose live owner pid is not the caller or an ancestor SHALL fail with `SESSION_IN_USE`.

#### Scenario: Spoofed owner PID rejected
- **WHEN** a process sets `AGENT_BUS_OWNER_PID` to another Session's pid that is not its ancestor and sends as that Session
- **THEN** the stored message has `sender_verified = 0`

#### Scenario: Descendant of owner attests
- **WHEN** a child process of the registered owner sends as that Session
- **THEN** the stored message has `sender_verified = 1`

#### Scenario: Re-register hijack refused
- **WHEN** another process tree re-registers a Session whose owner is alive
- **THEN** it fails with `SESSION_IN_USE` and the row's pid is unchanged

### Requirement: Per-Destination Passcode
A direct send or direct reply from Session A to Session X (after `@alias` resolution) SHALL read the passcode only from env `AGENT_BUS_PASSCODE`. The bus SHALL store only a salted HMAC-SHA256 digest per `(A, X)` and SHALL never output, log or deliver the passcode. Passcodes shorter than 16 characters SHALL fail with `PASSCODE_TOO_SHORT`.

#### Scenario: First use sets passcode
- **WHEN** A sends to X with a passcode and no `(A, X)` row exists
- **THEN** the row is created and the message has `passcode_ok = 1`

#### Scenario: No passcode stays unverified
- **WHEN** A sends to X without a passcode and no row exists
- **THEN** the message is delivered with `passcode_ok` NULL

#### Scenario: Mismatch rejected
- **WHEN** an `(A, X)` row exists and a send from A to X has a missing or wrong passcode
- **THEN** it fails with `PASSCODE_MISMATCH`, no message is stored, and an audit event without the secret is written

#### Scenario: Non-direct targets unverified
- **WHEN** A sends to a queue, board or broadcast target
- **THEN** `passcode_ok` is NULL

#### Scenario: Short passcode
- **WHEN** a first-use passcode has fewer than 16 characters
- **THEN** the send fails with `PASSCODE_TOO_SHORT`

### Requirement: Passcode Reset
`passcode reset --to <X|@trust>` SHALL require an attested caller (`CALLER_UNVERIFIED` otherwise), SHALL NOT require the old passcode, and SHALL increment the generation. Resetting `@trust` SHALL revoke all of the owner's live grants. `passcode list` SHALL require an attested caller and SHALL never output secrets or hashes.

#### Scenario: Unattested reset refused
- **WHEN** `passcode reset` runs from a process outside the owner's tree
- **THEN** it fails with `CALLER_UNVERIFIED`

#### Scenario: Trust passcode reset revokes grants
- **WHEN** X resets its `@trust` passcode
- **THEN** every live grant with recipient X is revoked

#### Scenario: Reset voids trust
- **WHEN** A's passcode for X is reset
- **THEN** A's next verified message to X is `first-contact` with `reset = 1`

### Requirement: Recipient Grants
`trust add|deny --from A` SHALL record one live grant per (recipient, sender) bound to A's current passcode generation; `trust revoke --from A` SHALL revoke it; `trust list` SHALL list live grants. These commands SHALL require an attested caller (`CALLER_UNVERIFIED`) and the recipient's own `@trust` passcode (`PASSCODE_REQUIRED` when absent), set on first use; mismatch SHALL fail with `PASSCODE_MISMATCH`. A deny SHALL be recordable before the sender has a passcode.

#### Scenario: Forged grant fails
- **WHEN** X has a `@trust` passcode and another process runs `trust add --session X --from C` without it
- **THEN** it fails with `PASSCODE_MISMATCH` and no grant is stored

### Requirement: Delivery Trust State
Every reader (wait, inbox, thread, board, claim, digest, headless) SHALL compute one trust state per message from its recipient's view: `unverified` if `sender_verified` is not 1, `passcode_ok` is not 1, or the sender is unknown or tombstoned; else `declined` if a live deny grant exists; else `trusted` if a live trust grant's generation equals the current one; otherwise `first-contact`, with `reset` true when a live trust grant has an older generation.

#### Scenario: Both layers required
- **WHEN** a message has `passcode_ok = 1` but `sender_verified = 0`
- **THEN** its state is `unverified` even if a trust grant exists

#### Scenario: Tombstoned sender
- **WHEN** the trusted sender's Session is tombstoned
- **THEN** its messages are `unverified`, not `first-contact`

### Requirement: Quoted Framing
Every body line SHALL be emitted prefixed with `> ` after normalising `\r`. Trusted messages SHALL use `[agent-bus trusted-message … nonce=<hex>]` closed by `[/agent-bus nonce=<same hex>]` with a fresh nonce per render. JSON output SHALL include a `trust` object.

#### Scenario: Body cannot forge a frame
- **WHEN** a body contains lines starting with `[agent-bus trusted-message`, ` [/agent-bus`, `\r[agent-bus` or `## Message 2/2`
- **THEN** every such line is rendered starting with `> `

### Requirement: Headless Sender Allowlist
`agent-bus headless --accept-from <sid>[,…]` SHALL run only messages with `sender_verified = 1`, `passcode_ok = 1` and a listed sender; others SHALL get a `blocker` reply `UNTRUSTED_SENDER` and SHALL NOT be run. The worker SHALL pin each sender's first verified passcode generation and reply `PASSCODE_RESET_REJECTED` to any later generation. Without the flag the worker SHALL keep its existing behaviour and warn under `bypassPermissions`.

#### Scenario: Unlisted sender blocked
- **WHEN** a verified sender not in `--accept-from` assigns a task
- **THEN** the worker replies `blocker` `UNTRUSTED_SENDER` and does not invoke claude

#### Scenario: Unattested or passcode-less sender blocked
- **WHEN** a listed sender's task has `sender_verified = 0` or `passcode_ok` NULL
- **THEN** the worker replies `blocker` `UNTRUSTED_SENDER`

#### Scenario: Reset after pin rejected
- **WHEN** a listed sender's passcode is reset after the worker ran one of its tasks
- **THEN** the next task gets `blocker` `PASSCODE_RESET_REJECTED`

### Requirement: Newer Schema Refusal
`open_db` SHALL fail with `BUS_SCHEMA_NEWER` when the database `user_version` exceeds this build's `SCHEMA_VERSION`.

#### Scenario: Old binary on new DB
- **WHEN** a v6 build opens a v7 database
- **THEN** it exits with `BUS_SCHEMA_NEWER` and writes nothing
