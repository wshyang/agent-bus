# Spec Delta

## Purpose

Session-scoped solicited-reply auto-trust: when A previously initiated PID-attested direct contact with B, B's direct non-work-directing replies to A render as non-prompting untrusted (`trust=solicited`) data, with deny/filter/passcode precedence and handoff exclusion preserved.

## ADDED Requirements

### Requirement: Solicited Reply Eligibility

A direct message R from B to A SHALL be classified `solicited` iff R is PID-attested (`sender_verified == 1`), B is not tombstoned, and A previously sent B a PID-attested direct message with `reply_to IS NULL` (A initiated), `created_at` within 2h before R, that still resolves to B.

#### Scenario: Direct reply to initiator is solicited-trusted

- **WHEN** A sent B a verified direct query in A's current session lifetime and B now sends A a verified direct reply (no passcode, no grant)
- **THEN** `trust_state(R)["state"] == "solicited"` and R renders untrusted-framed with `trust=solicited`, no prompt, no note

#### Scenario: Spoofed or unattested reply never qualifies

- **WHEN** B replies but `sender_verified != 1` (spoofed `from_session`, or unattested send)
- **THEN** R is `unverified` (existing early return), regardless of prior A→B contact

#### Scenario: Prior contact older than 2h does not qualify

- **WHEN** A's only qualifying direct initiation to B is older than `R.created_at - 7200`
- **THEN** B's reply is not solicited; it falls through to first-contact/unverified handling

#### Scenario: Cold-ping reply does not bootstrap solicitation

- **WHEN** B cold-pings A first and A merely replies (`reply_to` set on A's message to B)
- **THEN** B's next direct reply is not solicited (A never initiated; prior row requires `reply_to IS NULL`)

#### Scenario: Work-directing kind still prompts inside the window

- **WHEN** prior contact qualifies but B sends A a `task.assign` (not in `SOLICITED_REPLY_KINDS`)
- **THEN** R is not solicited and still prompts/falls through; only `reply`/`task.result`/`blocker`/`query`/`notice` can be solicited

#### Scenario: Broadcast or board contact does not create solicitation

- **WHEN** A only reached B via `project:*` broadcast (fanout rows are direct-visibility with `to_target='project:<slug>'`) or an unmentioned board post
- **THEN** B's direct reply is not solicited (prior contact must be individually addressed: `to_target` not `project:`/`queue:`, `resolved_to == B`)

#### Scenario: Leader.changed blast does not create solicitation

- **WHEN** A's only prior rows to B are `leader.changed` takeover blasts (direct rows to every peer)
- **THEN** B's direct reply is not solicited (`kind != 'leader.changed'` excluded from the probe)

#### Scenario: Claimed queue task does not create solicitation

- **WHEN** A sent a `queue:<harness>/<role>` task that B happened to claim
- **THEN** B's direct reply is not solicited (queue tasks were not directed at B; `to_target NOT LIKE 'queue:%'`)

#### Scenario: Queue or broadcast reply R never becomes solicited

- **WHEN** R itself is a claimed queue task or a broadcast row (`visibility != 'direct'` or `to_target` starts with `project:`/`queue:`)
- **THEN** R is not solicited even if prior direct contact exists

### Requirement: Deny and Existing Grants Keep Precedence

Solicited SHALL be evaluated only after the existing gates: tombstoned/unattested → `unverified`, peer `deny` → `declined`, passcode+grant → `trusted`, project trust → `project`. Send-time sender-filter blocks/allowlists are unaffected.

#### Scenario: Deny grant overrides solicitation

- **WHEN** A has a `deny` peer_trust grant for B and B sends a verified direct reply after prior A→B contact
- **THEN** state is `declined`, never `solicited`

#### Scenario: Passcode grant still wins the label

- **WHEN** B's reply carries a valid passcode with a current trust grant and prior contact also exists
- **THEN** state is `trusted` (existing grant path), not `solicited`

#### Scenario: Wrong passcode never becomes solicited

- **WHEN** B's reply presents a wrong passcode (`passcode_ok == 0`) after prior A→B contact
- **THEN** R is not solicited — an explicit auth failure is never upgraded to trusted framing

#### Scenario: Passcode reset warning beats solicitation

- **WHEN** A had a passcode grant for B whose generation is now stale (`grant.passcode_generation < current_generation`)
- **THEN** `first-contact` with `reset=True` (RESET_NOTE) wins; solicited does not suppress the hijack warning

#### Scenario: Filter-blocked sender never reaches solicited rendering

- **WHEN** B is on A's blocklist (or non-allowlisted in allowlist mode)
- **THEN** the send is already rejected/skipped at send time; solicited classification never resurrects it

### Requirement: Untrusted Non-Prompting Framing

`solicited` messages SHALL render in the **untrusted** branch (`[agent-bus untrusted-message ... trust=solicited]`, no nonce, no FIRST_CONTACT/TRUST-PROMPT note) — solicited mail is data, never owner-authority. Adapters SHALL NOT prompt for `solicited`.

#### Scenario: Pi adapter delivers solicited mail silently

- **WHEN** a solicited message is in A's pi inbox batch
- **THEN** the adapter delivers it in the fast path with no `ctx.ui.select` prompt for that sender

#### Scenario: Mixed batch keeps per-message framing

- **WHEN** one fetch contains a solicited reply and a first-contact message from another sender
- **THEN** the solicited message renders `trust=solicited` untrusted-framed and is delivered, and only the first-contact sender prompts

### Requirement: Handoff Rows Are Excluded

A handed-off message row (non-empty `handoff_meta_json`, `passcode_ok` dropped by handoff) SHALL NOT become solicited-trusted for its new recipient, preserving the handoff proof-drop invariant.

#### Scenario: Handed-off mail to A is not solicited

- **WHEN** B hands off C's message to A (row now `from_session=C`, resolved to A) even if A previously contacted C directly
- **THEN** the row is not `solicited` (handoff rows excluded); `test_handoff_drops_passcode_proof` stays green

#### Scenario: Handed-off prior contact does not count

- **WHEN** A's prior verified message to B was itself handed off (its `resolved_to` no longer B)
- **THEN** it does not establish solicitation (eligibility reads current `resolved_to`)
