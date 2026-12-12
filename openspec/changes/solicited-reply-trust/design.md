# Design: solicited-reply-trust (Planning Only)

## Context

Verified against `main @ bde8a45`:

- `trust_state(conn, msg)` (`src/agent_bus/trust.py:319`) precedence today: `sender_verified != 1` or tombstoned/missing sender → `unverified` (line 336-342); peer `deny` → `declined` (348); passcode_ok + grant + generation match → `trusted` (353); project trust → `project` (357); else `first-contact` if passcode_ok (371) or `unverified`.
- `format_untrusted_message()` (`src/agent_bus/firewall.py:320`): states `trusted`/`project` get nonced `[agent-bus trusted-message ...]` framing (365); everything else untrusted (372). FIRST_CONTACT_NOTE only for `first-contact`.
- `sessions.registered_at` is **preserved across re-registration** (`messaging.py:334`) — NOT a real session bound, so Round-2 (Opus+Agy convergence) replaces it with a 2-hour sliding window on the prior-contact probe (H3).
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
WHERE m.from_session = ?recipient AND m.resolved_to = ?sender
  AND m.visibility = 'direct' AND m.sender_verified = 1
  AND m.reply_to IS NULL
  AND m.to_target NOT LIKE 'project:%' AND m.to_target NOT LIKE 'queue:%'
  AND m.kind != 'leader.changed'
  AND (m.handoff_meta_json IS NULL OR m.handoff_meta_json = ''
       OR m.handoff_meta_json = '{}')
  AND m.created_at >= ?R_created_at - 7200 AND m.created_at <= ?R_created_at
LIMIT 1
```

H1: `m.reply_to IS NULL` — A must have **initiated** contact. A replying "who are you?" to a cold ping from B never bootstraps solicitation. H3: the 2-hour window (`SOLICITED_WINDOW_SECONDS = 7200`, both bounds vs R) replaces the `registered_at` anchor. H2: R stays session-scoped (no `thread_id`/`reply_to` match on R required) but R's kind is restricted (next paragraph).

Plus on R itself (M2/B1 hardening): `sender_verified == 1` (already gated at line 336), sender not tombstoned (same), `handoff_meta_json` empty/NULL, `msg.visibility == 'direct'`, and `to_target` not starting with `project:`/`queue:` — claimed queue tasks and broadcast rows can never become solicited. `resolved_to == A` is implied by `trust_state`'s recipient semantics.

Why the prior-contact exclusions matter: `project:*` fanout inserts one **direct** row per peer with `to_target='project:<slug>'` (`messaging.py:1219ff`), and `leader.takeover` blasts direct `kind='leader.changed'` rows to every peer (`leader.py:164`). Without the `to_target`/`kind` exclusions, a broadcast or takeover blast would count as "A contacted B" and unlock solicitation. Queue tasks (`to_target='queue:<h>/<role>'`, claimed by whoever claims them) were never directed at B either.

Kind gate (H2): `R.kind` must be in `SOLICITED_REPLY_KINDS = frozenset({"reply", "task.result", "blocker", "query", "notice"})`. Work-directing kinds (`task.assign`, `handoff`, `task.cancel`, `decision.needed`, `leader.changed`) never become solicited — they still prompt/fall through, even inside the window.

Passcode integrity gates (M1): solicited additionally requires `msg.passcode_ok != 0` (an explicit wrong-passcode presentation is an auth failure, never upgraded to trusted framing) and **no passcode-reset condition** (`grant.passcode_generation >= current_generation` or no grant) — on reset, `first-contact` + `reset=True` (RESET_NOTE hijack warning) wins over solicited.

Notes:

- **Handed-off priors self-exclude**: a prior A→B row that was handed off now has `resolved_to != B`, so the probe naturally ignores it.
- **Handoff rows excluded on R**: `handoff_meta_json` non-empty → not solicited. This preserves `test_handoff_drops_passcode_proof` even in the A-contacted-C/handoff-to-A corner.
- **Board `@mention` does NOT count (v1)**: mentions are broadcast-adjacent (mass mentions, board adapters), and the owner requirement is about direct outreach. Revisit only with evidence.
- **Subagent senders**: no role exclusion (unlike project trust). A deliberately contacted that exact session id; the reply is from that id, attested. Flagged for adversarial review.
- **Initiator requirement (H1)**: prior A→B row must have `reply_to IS NULL`; A's replies to B's cold pings do not bootstrap solicitation.

### 3. Framing (C1 — converged: UNTRUSTED non-prompting)

`solicited` deliberately stays in the **untrusted** framing branch: head `[agent-bus untrusted-message ... trust=solicited]`, no nonce, no `grant=` bit. Rationale: solicited replies are still *data* from another agent, never owner-authority instructions — only passcode-grant/`project` trust earns `[agent-bus trusted-message]` framing. FIRST_CONTACT/TRUST-PROMPT notes fire only for `first-contact`/`unverified`, so solicited gets no note and no prompt. `annotate_trust(restrict=True)` needs no change.

### 4. No adapter, schema, or filter changes

- Pi: `solicited` ∉ prompting states → fast-path delivery (`native-trust-mcq-ui` untouched).
- DB: zero bump. The EXISTS probe runs inside `trust_state()` per rendered message (same pattern as the existing per-message grant/generation queries).

## Risks

- **Perf**: reverse probe `(from_session, resolved_to)` has no index; `annotate_trust` is per-message. Mitigated by `LIMIT 1` + early-exit, and by evaluating solicited only after cheaper gates fail. If profiling objects, a future change can add an index — out of scope here (zero-bump invariant).
- **Prompt-suppression surprise**: users may not expect replies to be trusted without passcode. Mitigated by framing bit `trust=solicited` (visible in head) + SKILL/GLOSSARY docs; deny remains one command away and wins instantly.
- **Window semantics**: solicitation lasts 2h from each qualifying A→B initiation; a fresh initiation extends it. `deny` still wins instantly at any time.

## Open Questions (Round 1 — resolved by reviewer)

- Q1: Board `@mention` counts as initiated contact? **Resolved: NO for v1** (direct outreach only).
- Q2: Exclude subagent senders like project trust? **Resolved: NO exclusion** (A explicitly contacted that exact id).
- Q3: Solicitation expiry window? **Resolved (Round 2): 2-hour window** (`SOLICITED_WINDOW_SECONDS = 7200`) replaces the `registered_at` anchor.
- Q4: Index for the reverse probe? **Resolved: accept unindexed `LIMIT 1` EXISTS** (zero schema bump).
