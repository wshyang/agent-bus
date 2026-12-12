# Proposal

## Why

- When Agent A messages Agent B directly, B trusts A after the usual first-contact prompt — but when B replies to A, A is prompted again to trust B, even though A initiated the conversation. Every continuation of a conversation pays a first-contact tax on the reply side.
- The fix is session-scoped and reciprocal: if A already contacted B directly (PID-attested) in A's current session lifetime, B's direct replies to A render as non-prompting `trust=solicited` untrusted data without a prompt — no passcode round-trip needed for the conversation A started.

## What Changes

- **New trust state `solicited`** in `trust_state()` (`src/agent_bus/trust.py`): a direct reply R (B→A) is solicited-trusted when R is PID-attested (`sender_verified == 1`), B is not tombstoned, no `deny` grant exists for B→A, R is not a handed-off row, and A previously **initiated** direct PID-attested contact with B (`reply_to IS NULL`) within 2 hours before R, and R's kind is a non-work-directing reply kind. Precedence: existing unverified gates → deny → passcode-grant trusted → project → **solicited** → first-contact/unverified.
- **Untrusted non-prompting framing (C1)**: `solicited` stays in the `[agent-bus untrusted-message ... trust=solicited]` branch of `format_untrusted_message()` — still data, never owner-authority `trusted-message` framing — with no FIRST_CONTACT/TRUST-PROMPT note. The pi adapter needs no change: `solicited` is not a prompting state, so `native-trust-mcq-ui` delivers it silently.
- **Zero schema bump:** the prior-contact check is one `EXISTS` query over existing `messages` columns inside `trust_state()`; no new tables, columns, or indexes.
- Deny always wins (checked before solicited), and send-time `sender_filters` block/allow-list enforcement is untouched — solicited only changes rendering/trust classification of mail that already reached A's inbox.

## Capabilities

### New Capabilities
- `solicited-reply-trust`: Session-scoped solicited-reply auto-trust in `trust_state()` — direct replies from a previously-contacted, PID-attested, non-tombstoned, non-denied sender render with trusted framing.

### Modified Capabilities
<!-- None: openspec/specs/ has no main specs yet. -->

## Impact

- Code (implementation phase, separate approval): `src/agent_bus/trust.py` (one eligibility branch + helper query), `src/agent_bus/firewall.py` (one state added to the trusted-framing tuple), tests.
- Docs: `skills/agent-bus/SKILL.md` trust section, `GLOSSARY.md` (new term), `README.md` peer-trust note.
- Invariants preserved: handoff proof-drop (`test_handoff_drops_passcode_proof` stays green — handed-off rows are excluded from solicited), deny precedence, PID attestation requirement, zero schema bump, pure stdlib.

### Non-goals (v1)

- Board posts and board `@mention`s do **not** create solicitation (direct contact only) and board mail does not become solicited-trusted.
- No passcode collection, no new grants, no schema migration; solicited trust is derived, never stored.
