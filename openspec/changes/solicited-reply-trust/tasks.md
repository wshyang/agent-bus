# Tasks

## 1. Core trust classification (`src/agent_bus/trust.py`)

- [x] 1.1 Add `_has_prior_direct_contact(conn, *, recipient, sender, reply_created_at)` EXISTS probe: prior A→B message with `visibility='direct'`, `sender_verified=1`, `reply_to IS NULL` (A initiated, H1), current `resolved_to = B`, `to_target` NOT `project:%`/`queue:%`, `kind != 'leader.changed'`, empty `handoff_meta_json`, `reply_created_at - 7200 <= created_at <= reply_created_at` (H3 window). (B1/H1/H3)
- [x] 1.2 In `trust_state()`, after the project-trust branch and before the `passcode_ok` fallthrough, return `state="solicited"` when eligible (R attested + sender not tombstoned already gated above; deny already returned). Gate R itself: `visibility='direct'`, `to_target` not `project:`/`queue:`, `kind` in `SOLICITED_REPLY_KINDS` (H2), empty `handoff_meta_json`, `passcode_ok != 0`, and no passcode-reset condition (grant generation stale → first-contact+reset wins). (M1/M2/H2)
- [x] 1.3 Update `trust_state` docstring precedence line to include solicited; keep `trust.py` otherwise untouched (no grant writes, no generation changes).

## 2. Framing (`src/agent_bus/firewall.py`)

- [x] 2.1 No framing-branch change (C1): `solicited` stays in the untrusted branch; verify head renders `trust=solicited` with no nonce and no FIRST_CONTACT/TRUST-PROMPT note lines.
- [x] 2.2 Confirm FIRST_CONTACT_NOTE/RESET_NOTE still emitted only for `first-contact` (+reset), never for solicited.

## 3. Tests

- [x] 3.1 `tests/test_peer_trust.py`: solicited happy path (verified A→B, verified B→A reply, no passcode/grant → `solicited` + trusted framing head).
- [x] 3.2 Negative paths: unattested reply → `unverified`; deny grant → `declined` despite prior contact; prior contact only via `project:*` broadcast → not solicited; prior contact only via `leader.changed` blast → not solicited; queue-claimed task → not solicitation and queue/broadcast R never solicited; prior contact older than 2h → not solicited; A replying to B's cold ping (`reply_to` set) → no bootstrap; B's `task.assign` inside window → still prompts (kind gate); `passcode_ok == 0` reply → not solicited; stale grant generation → `first-contact`+`reset=True` wins. (B1/M1/M2)
- [x] 3.3 Handoff corners: handed-off row to A not solicited; handed-off prior A→B does not establish solicitation; `test_handoff_drops_passcode_proof` green unchanged.
- [x] 3.4 Precedence: passcode+grant reply → `trusted` (not solicited); project-trust reply → `project`; sender-filter block/allowlist behavior unchanged (existing filter tests green).
- [x] 3.5 Mixed inbox: solicited + first-contact in one fetch → solicited untrusted-framed (trust=solicited), first-contact still prompts (no adapter change; assert via digest/`trust` annotation).
- [x] 3.6 Run `tests/test_audit_hygiene.py` + full suite (`python3 -m unittest discover -s tests` or pytest equivalent) green.

## 4. Docs

- [x] 4.1 `skills/agent-bus/SKILL.md`: trust section — solicited replies are non-prompting **untrusted data** (`trust=solicited`, no AskUserQuestion needed) when you initiated the direct conversation within 2h; deny still wins instantly. `GLOSSARY.md` same clarification.
- [x] 4.2 `GLOSSARY.md`: add **Solicited Reply** term; `README.md`: peer-trust paragraph note.
- [x] 4.3 Re-check `openspec validate solicited-reply-trust --strict` (0 errors/warnings) after implementation docs sync.

## 5. Verification & Handoff

- [x] 5.1 `openspec validate solicited-reply-trust --strict` passes (planning gate for this proposal).
- [ ] 5.2 Implementation separate approval: no code in this planning change; do not merge/install from the proposal author without reviewer go-ahead.
