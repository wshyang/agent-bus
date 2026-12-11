# Spec Delta

## Purpose

Ensure an untrusted first contact always reaches a human through the harness's native multiple-choice UI before the model acts on it — in cold Claude/agy sessions via a tool-named envelope note, and in pi via a native adapter prompt that can also persist trust.

## ADDED Requirements

### Requirement: Tool-Named Trust Prompt on Untrusted Envelopes
`format_untrusted_message` SHALL append a tool-named trust-prompt note (`AskUserQuestion` / `ask_question`; Trust / Trust once / Decline; do not act before the user answers) to `first-contact` and `unverified` envelopes. It SHALL NOT appear on `declined`/`project`/trusted envelopes; `RESET_NOTE` stays first-contact-only.

#### Scenario: Cold Claude session woken by an unattested message
- **WHEN** a Claude session with no SKILL.md loaded is woken by a hook with an `unverified` message (no passcode)
- **THEN** the envelope carries the trust-prompt note naming `AskUserQuestion`, so the model asks via native MCQ instead of plain text or silent compliance

#### Scenario: First-contact note gains tool names
- **WHEN** a passcode-verified sender without a grant sends (`first-contact`)
- **THEN** the envelope carries the tool-named trust-prompt note (same three options as today)

#### Scenario: Declined sender gets no new prompt
- **WHEN** a previously denied sender sends again (`declined`)
- **THEN** the envelope is still framed untrusted with `trust=declined` and NO trust-prompt note is added (the user already decided)

#### Scenario: Coalesced digest inherits the note per message
- **WHEN** a coalesced digest contains one `unverified` and one `trusted` message
- **THEN** only the `unverified` message block carries the trust-prompt note; digest framing is otherwise unchanged

### Requirement: Pi Adapter Native MCQ Gate Before Injection
When `ctx.hasUI` is true, pi `flushDeliveries` SHALL inspect `messages[].trust.state` before `pi.sendMessage`. Any `first-contact`/`unverified` message triggers one `ctx.ui.select` (Trust this peer / Trust once / Decline) per batch. Other or missing states, and queue wakes, deliver without prompting.

#### Scenario: UI pi session prompts before injecting first-contact mail
- **WHEN** a UI pi session's flush fetches a batch containing a `first-contact` message
- **THEN** `ctx.ui.select` is presented before any `pi.sendMessage`; choosing Trust once delivers the digest exactly as before

#### Scenario: Decline of an all-prompting batch burns zero LLM tokens
- **WHEN** the user chooses Decline (or dismisses the select) and every message in the batch was prompting
- **THEN** the adapter does NOT call `pi.sendMessage` at all, records NO `trust deny`, and notifies how many messages were skipped (still reviewable via `agent-bus inbox`)

#### Scenario: Decline of a mixed batch still delivers trusted mail
- **WHEN** the user chooses Decline and the batch also contains `trusted`/`project`/`declined` messages
- **THEN** only the prompting messages are skipped; the non-prompting blocks are still delivered via `pi.sendMessage`, and the user is notified what was skipped

#### Scenario: Non-UI pi never hangs on a prompt
- **WHEN** `ctx.hasUI` is false (subagent/headless pi)
- **THEN** the gate is skipped entirely and delivery proceeds as today

#### Scenario: Trusted/project/declined mail is not re-prompted
- **WHEN** a batch contains only `trusted`, `project`, or `declined` messages
- **THEN** no `ctx.ui.select` is called and the digest is delivered as today

### Requirement: Trust-This-Peer Persists via Adapter-Managed @Trust Secret
On `Trust this peer`, the pi adapter SHALL run `trust add --from <sender>` per distinct prompting sender, using env `AGENT_BUS_PASSCODE` if set else a generated `0600` secret file under the bus root. Failure falls back to Trust-once delivery plus notify; no automatic passcode reset; the secret never appears in content or logs.

#### Scenario: Trust this peer makes future mail from that sender trusted
- **WHEN** the user selects Trust this peer for sender S and the adapter runs `trust add`
- **THEN** a `peer_trust` grant exists for (recipient, S) and subsequent passcode-verified mail from S renders as `trusted` without prompting

#### Scenario: First use creates the managed secret file 0600
- **WHEN** no `AGENT_BUS_PASSCODE` is in the pi environment and no managed secret file exists
- **THEN** the adapter generates a random secret, writes it `0600` under the bus root, and uses it for the `trust add` call (env passcode, when set, takes precedence and no file is created)

#### Scenario: Persistence failure degrades to Trust once
- **WHEN** `trust add` fails (e.g. `PASSCODE_MISMATCH` after the user manually reset their `@trust` passcode)
- **THEN** the batch is still delivered (Trust-once semantics), the user is notified the grant was not recorded, and no passcode reset is attempted automatically

### Requirement: Passcode-Less Allow Grant Renders Trusted
`trust_state()` SHALL return `trusted` (with the grant id) when `sender_verified == 1`, an active `allow` grant exists, and both the current and grant `passcode_generation` are `None`. Any non-`None` generation value SHALL NOT match this branch; deny and project-trust precedence are unchanged.

#### Scenario: Trust this peer on an unverified passcode-less sender sticks
- **WHEN** the user grants trust (pi MCQ or `trust add`) to a PID-attested sender who sends without a passcode, and that sender's next attested message arrives still without a passcode
- **THEN** it renders as `trusted` (nonce-framed) and the pi adapter does not prompt again for that sender

#### Scenario: Later passcode registration safely re-prompts
- **WHEN** that sender later registers a passcode for this recipient (current generation becomes 1, grant generation stays `None`)
- **THEN** the branch no longer matches and passcode-verified mail renders as `first-contact`, prompting the user again

#### Scenario: Deny and project precedence unchanged
- **WHEN** an active `deny` grant exists, or project trust applies to the sender's project
- **THEN** the state remains `declined` / `project` exactly as today

### Requirement: Adapter Invariants Preserved
The pi adapter gate SHALL NOT add network imports or shell execution: zero `node:http/https/net/tls/dgram/dns`, no `fetch`, only `execFile`/`execFileSync` (plus `node:crypto`/`node:fs`). While an MCQ prompt is pending, concurrent flushes SHALL NOT stack parallel prompts; they coalesce into a single follow-up flush after the user answers.

#### Scenario: Audit hygiene stays green
- **WHEN** `tests/test_audit_hygiene.py` scans the adapters
- **THEN** no forbidden import or execution pattern is found in `adapters/pi/index.ts`
