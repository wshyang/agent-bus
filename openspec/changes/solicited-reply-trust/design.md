# Design: solicited-reply-trust (Planning Only)

## Context

Verified against `main @ bde8a45`:

- `trust_state(conn, msg)` (`src/agent_bus/trust.py:319`) precedence today: `sender_verified != 1` or tombstoned/missing sender → `unverified` (line 336-342); peer `deny` → `declined` (348); passcode_ok + grant + generation match → `trusted` (353); project trust → `project` (357); else `first-contact` if passcode_ok (371) or `unverified`.
- `format_untrusted_message()` (`src/agent_bus/firewall.py:320`): states `trusted`/`project` get nonced `[agent-bus trusted-message ...]` framing (365); everything else untrusted (372). FIRST_CONTACT_NOTE only for `first-contact`.
- `sessions.registered_at` is **preserved across re-registration** (`messaging.py:334`: `reg_at = existing.registered_at if existing else ts`) — a stable per-session-id lifetime anchor with zero new storage.
- Handoff (`handoff_task`, `tests/test_peer_trust.py:137`): the same row gets `resolved_to` reassigned and `passcode_ok` dropped to NULL; expected state for the new recipient is `unverified`. Handed-off rows carry `handoff_meta_json`.
- `sender_filters` block/allowlist are enforced at **send time** in `messaging.send_message`/`spool` — before any trust rendering. Solicited classification therefore cannot resurrect filtered mail.
- Pi adapter prompting states are `first-contact`/`unverified` only (`native-trust-mcq-ui`); a new non-prompting state needs no adapter change.
- `messages` columns available (no schema bump): `from_session`, `resolved_to`, `visibility`, `sender_verified`, `passcode_ok`, `handoff_meta_json`, `created_at`, `state`. Existing index `idx_messages_resolved_state(resolved_to, state, ...)` covers the recipient side; the reverse existence probe is unindexed (see Risks).

## Decisions

### 1. One new state, inserted after project trust in `trust_state()`

```
unverified gates (attestation/tombstone) -> deny -> trusted(passcode+grant)
  -> project -> SOLICITED -> first-contact/unverified
```

Deny is checked before solicited by construction (line 348 already returns). Placing solicited after `trusted`/`project` preserves existing labels for stronger proofs.

### 2. Eligibility (all must hold; DERIVED, never stored)

```sql
SELECT 1 FROM messages m
JOIN sessions a ON a.session_id = ?recipient          -- A
WHERE m.from_session = ?recipient AND m.resolved_to = ?sender
  AND m.visibility = 'direct' AND m.sender_verified = 1
  AND m.created_at >= a.registered_at
LIMIT 1
```

Plus on R itself: `sender_verified == 1` (already gated at line 336), sender not tombstoned (same), `handoff_meta_json` empty/NULL, and R is direct (`resolved_to == A` is implied by `trust_state`'s recipient semantics).

Notes:

- **Handed-off priors self-exclude**: a prior A→B row that was handed off now has `resolved_to != B`, so the probe naturally ignores it.
- **Handoff rows excluded on R**: `handoff_meta_json` non-empty → not solicited. This preserves `test_handoff_drops_passcode_proof` even in the A-contacted-C/handoff-to-A corner.
- **Board `@mention` does NOT count (v1)**: mentions are broadcast-adjacent (mass mentions, board adapters), and the owner requirement is about direct outreach. Revisit only with evidence.
- **Subagent senders**: no role exclusion (unlike project trust). A deliberately contacted that exact session id; the reply is from that id, attested. Flagged for adversarial review.
- **Anchor never resets** for a reused session_id (preserved `registered_at` even across stop/re-register). Session-scoped means per session **id**; a brand-new native session gets a fresh anchor. Accepted for v1.

### 3. Framing

Add `"solicited"` to the trusted-framing branch in `firewall.py` with a `trust=solicited` head bit and nonce (no `grant=` bit — there is no grant). `annotate_trust(restrict=True)` needs no change: solicited derives from `trust_state` like the other states.

### 4. No adapter, schema, or filter changes

- Pi: `solicited` ∉ prompting states → fast-path delivery (`native-trust-mcq-ui` untouched).
- DB: zero bump. The EXISTS probe runs inside `trust_state()` per rendered message (same pattern as the existing per-message grant/generation queries).

## Risks

- **Perf**: reverse probe `(from_session, resolved_to)` has no index; `annotate_trust` is per-message. Mitigated by `LIMIT 1` + early-exit, and by evaluating solicited only after cheaper gates fail. If profiling objects, a future change can add an index — out of scope here (zero-bump invariant).
- **Prompt-suppression surprise**: users may not expect replies to be trusted without passcode. Mitigated by framing bit `trust=solicited` (visible in head) + SKILL/GLOSSARY docs; deny remains one command away and wins instantly.
- **Anchor lifetime**: reused session_id keeps its original `registered_at`, so solicitation can span dormancy. Accepted v1 semantics (session-id-scoped), listed as Open Question.

## Open Questions

- Q1: Should an explicit board `@mention` of B by A count as initiated contact? (Proposal: no, v1.)
- Q2: Should subagent senders be excluded like project trust? (Proposal: no — direct attested contact with that exact id.)
- Q3: Should solicitation expire (e.g. only within N hours of last A→B contact)? (Proposal: no expiry in v1; anchor-scoped only.)
- Q4: Index for the reverse probe — accept unindexed `LIMIT 1` EXISTS, or is a schema change justified later?
