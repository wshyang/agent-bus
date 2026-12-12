# Design: fix-board-mentions-and-dedupe

## Evidence (verified against `main @ bde8a45`, read-only)

| # | Finding | Source |
|---|---|---|
| E1 | Board-reply path forces `allow_unregistered_mentions=True`; body mentions and the auto-added parent author share one tolerant list, so unknown body mentions are silently skipped by `_resolve_mention_recipients` (`continue`) | `messaging.py:1482-1504` (force at :1495), `:817-860` |
| E2 | Plain `post` defaults strict (`allow_unregistered_mentions=False`) and raises `UNKNOWN_ALIAS` | `messaging.py:844,852`; CLI `post --allow-unregistered-mentions` `cli.py:344` |
| E3 | `_resolve_mention_recipients` non-`@` branch is exact-match only: `session_id = ? AND status != 'offline'`; truncated ids miss and (under tolerate) vanish | `messaging.py:846-858` |
| E4 | Mentions reach the resolver canonicalised: body scan + explicit list merged in `extract_mentions` (`post_board_message:888`); colon tokens pass `parse_session_id` (harness lowercased, native case preserved) | `firewall.py:35-38,63-98`; `identity.py:28-43,121-131` |
| E5 | `reply` CLI parser/handler and `reply_message` have no idempotency parameter; `send`/`post`/`fanout` do | `cli.py:312,326` (send), `:332,345` (post), `:361-374` (reply, none), handler `:1108-1130`; `messaging.py:1435-1452` (no key), `:878,1111` (post/send have it) |
| E6 | Keyed idempotency: per-project `idempotency_keys` table, hash-checked inside the `BEGIN IMMEDIATE` tx before any insert/spool; replay sets `idempotent_replay=True` | `messaging.py:168-218,926-941` (post), `:1195-1213` (send) |
| E7 | No `body_hash` column exists; messages store full `body` (≤4096 B, ≤8192 B for `task.result`) and `created_at` (epoch seconds). Index `idx_messages_visibility (project, visibility, created_at)` exists | `firewall.py` limits; `db.py:123-124` |
| E8 | `reply_message` tail (parent ack, board-mention ack, compact spool, `ledger.sync_task_on_reply`) runs after the leaf send returns, i.e. also on a keyed replay; acks are state-guarded UPDATEs and the compact spool is gated on `acked == 1` | `messaging.py:1570-1622` |
| E9 | `fanout_tasks` inserts slices directly with its own keyed pre-check; it does not route slices through `send_message` | `messaging.py:2105,2164-2189` |
| E10 | Project broadcast (`send --to project:<slug>`) writes one row per peer with identical `to_target`, returning a `{broadcast, message_ids}` shape, and its `return res` (`messaging.py:1291`) precedes the direct/alias/queue insert path | `messaging.py:1219-1294` |
| E11 | Stored rows already carry `reply_to`, `mentions_json` (board: canonical extracted list, stored at `post_board_message` `messaging.py:970`), and `artifacts_json` (validated `env["artifacts"]`, `messaging.py:953,1217`) — all available for equality comparison with zero schema change | `post_board_message` insert `messaging.py:957-978`; `send_message` insert `:1377-1403`; `firewall.py:246-275` |

Live symptom (AAI3, from investigation pack): board reply mentioning
truncated `pi:01a26105-8ea8` woke only the parent author (`bm_count=1`).

## Decisions

### D1 — Split tolerant vs strict mentions in `post_board_message`

Add keyword-only `tolerant_mentions: list[str] | None = None` to
`post_board_message` (`messaging.py:862`). Resolution order inside the tx:
strict list (`extracted_mentions`, unchanged) resolved with
`allow_unregistered=allow_unregistered_mentions` first — a strict failure
aborts before anything is inserted; then tolerant list resolved with
`allow_unregistered=True`; union deduped preserving order (strict first).
`reply_message` board branch passes the parent author via
`tolerant_mentions` and stops passing `allow_unregistered_mentions=True`.
The existing exclusions stay: `human:` parent authors and self are never
auto-added (`messaging.py:1485`).

**Explicit-mention precedence (m2):** if the parent author is ALSO
mentioned explicitly (reply body or `--mention`), the strict copy wins —
strict resolution runs first, so an offline parent author mentioned
explicitly fails with `UNKNOWN_ALIAS` before the tolerant copy is ever
considered. Only the auto-added tolerant copy is tolerated; explicit
intent always wins. (If the author resolves strictly, the tolerant copy
is a dedupe no-op.) `mentions_json` stores the canonical union
(strict + tolerant tokens, deduped) so board mention filters keep working.

Rejected alternative: pre-resolving the parent author in `reply_message`
before calling `post_board_message` duplicates the status/prefix rules (D2)
in a second place and races the tx. The tolerant channel keeps one resolver.

### D2 — Unique-prefix session-ID resolution (resolver non-`@` branch only)

Exact match first, unchanged (E3). On exact miss, if the token contains
`:` split into `harness`/`native`:

- **Minimum length:** native prefix ≥ 8 chars, else `UNKNOWN_ALIAS` with a
  "prefix too short" hint (still skippable under tolerate). 8 = one UUID
  segment; collisions are handled by AMBIGUOUS, not by length alone.
- **Scope:** same `project`, `status != 'offline'`. NOTE (Opus M3): this is
  NOT exact parity with today's exact branch on the project dimension —
  the exact non-`@` branch is global (`WHERE session_id = ? AND status !=
  'offline'`, E3), while the prefix branch is deliberately project-scoped:
  prefix matching without project scoping could resolve a truncated id to
  a same-prefix session in a foreign project and wake a stranger. The
  stricter scoping is intentional. On the status dimension there IS parity
  (stopped-but-resumable sessions resolve; offline do not), and no
  tombstone filter is added (parity, known limitation, unchanged).
- **Match:** `substr(session_id, 1, len(token)) = token` — not `LIKE`:
  `_` is a valid native-id char (`identity.py:18`) and is a LIKE wildcard.
- **Case:** harness already canonicalised lowercase by `extract_mentions`
  (E4); native prefix is case-sensitive, exact-match parity
  (`validate_native_id` preserves case, `identity.py:37-43`).
- **Results:** 1 → resolve. >1 → `FirewallError("AMBIGUOUS_MENTION", ...)`
  naming up to 5 candidate session ids + total count; raises even under
  tolerate — tolerance means "unknown is OK", never "guess one of many".
  0 → fall through to existing `UNKNOWN_ALIAS`-or-skip.
- **Error message (Opus M2):** every `UNKNOWN_ALIAS` raised by
  `_resolve_mention_recipients` (alias and session branches) SHALL name the
  offending token and append a remediation hint: pass
  `--allow-unregistered-mentions` to skip unknown mentions, or wrap prose
  `@word` in backticks (`` `@pytest.fixture` ``) so it is not extracted as
  a mention (`extract_mentions` strips inline code spans, `firewall.py:73-74`).
- **Aliases:** no prefix matching for `@alias` tokens (alias namespaces are
  short and collision-prone; out of scope).

Explicit `--mention pi:01a26105-8ea8` gets prefix resolution for free
(same resolver); body mentions too, since E4 canonicalises both.

### D3 — `reply --idempotency-key` threading

- CLI: add `--idempotency-key` to the `reply` parser (`_build_parser`,
  `cli.py:361`) and pass `idempotency_key=args.idempotency_key` in the
  `main` reply handler (`cli.py:1108`).
- `reply_message(..., idempotency_key: str | None = None)` forwards the key
  unchanged to `post_board_message` (board branch) or `send_message`
  (direct branch). Semantics are the existing ones (E6): per-project key
  namespace, same key + same payload hash → replay; same key + different
  payload → `IDEMPOTENCY_KEY_REUSED`. Callers must not reuse a key across
  operations.
- Known edge (fail-closed, accepted): the `task.result` live-leader reroute
  block in `reply_message` (`messaging.py:1544-1568`) can change effective target/body between a
  first attempt and a retry, yielding a different send hash →
  `IDEMPOTENCY_KEY_REUSED` instead of replay. Loud, not silently wrong.
- Replay tail: on keyed replay (`idempotent_replay=True`) AND on a keyless
  duplicate hit (`duplicate_of` set, D4) the leaf returns an existing
  response but `reply_message`'s tail still runs (E8) — a crash after leaf
  insert but before the tail is exactly the retry case, so the tail must
  not be blanket-skipped (it may still owe the parent ack / ledger sync).
  Implementation must verify with tests covering BOTH flags that a retried
  reply does not double-apply ledger sync or emit a second compact spool
  (state-guarded acks already prevent spool dupes; `ledger.sync_task_on_reply`
  at `ledger.py:703` gets an explicit retry-regression test — fix only if
  a test proves a double-apply).

### D4 — Keyless 60-second dedupe (no schema bump)

New helper `_find_recent_duplicate_tx(conn, *, from_session, project, kind,
visibility, to_target, subject, body, reply_to, mentions, artifacts, ts)`
beside the idempotency helpers (`messaging.py:168`): module constant
`RECENT_DUPLICATE_WINDOW_SECONDS = 60`.

- **Query:** rows with same `project`, `visibility`, `from_session`, `kind`,
  canonical `to_target`, `subject`, `created_at >= ts - 60`,
  `state != 'cancelled'`, newest first (bounded candidate fetch; the
  visibility index `db.py:123` narrows by project+visibility+time, the rest
  is residual filter over a 60s sender-scoped slice). Python-side equality
  on the stored row for **body, `reply_to`, mentions, and artifacts**
  (E11) — no `body_hash` column needed (E7); bodies are ≤8192 B and
  candidates are few. `subject`/`body` are compared in their
  post-`validate_envelope` forms (`env["subject"]`/`env["body"]`, stripped,
  `firewall.py:251,268`) exactly as stored — never the raw caller strings.
  Stored `mentions_json`/`artifacts_json` are normalised with
  `json.loads(value or "[]")` (NULL → `[]`) before comparing, even though
  the columns are `NOT NULL DEFAULT '[]'` (`db.py:85,99`). Mentions compared as the canonical parsed
  `mentions_json` list vs the incoming canonical union (board only; direct
  rows carry no mentions); artifacts as parsed `artifacts_json` vs the
  validated `env["artifacts"]` list. This keeps exact retries deduped
  while a repost that adds a `--mention`/`--artifact`, or an `"ack"` reply
  to a *different* parent (`reply_to` differs), goes through cleanly.
  `thread_id` is deliberately NOT compared: keyless threadless retries
  generate a fresh thread id each attempt, so comparing it would defeat
  dedupe; `reply_to` is the discriminator for reply collisions.
- **Canonical `to_target`:** the `validate_envelope` canonical string
  (`firewall.py:235-246`) exactly as stored in `messages.to_target` —
  `board:<project>` for board, `@<alias>` (lowercased) for alias,
  `<harness>:<native>` for direct, `queue:<harness>/<role>` for queue.
  A retry addressed via `@alias` vs the resolved `<harness>:<id>` has a
  different stored `to_target` and is therefore NOT deduped — stated
  behaviour, accepted (the tuple matches what was actually stored).
- **Tuple deviation from brief, deliberate:** `kind` is included (brief
  tuple omitted it). A retry repeats kind byte-for-byte; excluding it would
  suppress a legitimate kind-escalation (`notice` → `query`, same text).
  `priority` excluded (default resolution may legitimately differ).
- **Placement & ordering (Opus H1):** the duplicate check runs only AFTER
  every gate a fresh send must pass, and BEFORE the recipient-offline
  check — a sender who would now be blocked or fail passcode must never
  receive a stored row back as a "duplicate" (that would leak the original
  message and confirm liveness to an unauthorised sender).
  - `send_message` (direct/alias only): resolve the recipient
    (`resolved_to`) WITHOUT the availability rejection, then
    `evaluate_sender_filter` (block/allow-list raise, `messaging.py:1333-1363`),
    then `check_passcode_tx` (`:1365-1371`), THEN `_find_recent_duplicate_tx`,
    THEN `_reject_unavailable_recipient` (`:1297/:1317` call sites move
    to after the dedupe check), then insert (`:1377`). This moves the
    offline check after the filter/passcode gates on this path — a
    behaviour precedence change, stated in Risks. Keyed-idempotency
    replay (`_check_idempotency_tx` at `:1212`) precedes all of this, as
    today (unchanged; the key itself is the caller's replay credential).
  - `post_board_message`: after `validate_envelope` (the firewall gate,
    `messaging.py:917`) and the keyed check (`:940`), before mention
    resolution. The board path has no passcode/blocklist *raise* gate —
    sender filtering there only suppresses per-recipient wakes at insert
    time (`:986-996`) — so envelope validation is the auth-equivalent
    gate and it runs first. (`extract_mentions` canonicalisation at
    `:888` already ran before the tx, so the helper compares canonical
    mentions while strict resolution still runs afterwards.)
  - **Atomicity:** `_find_recent_duplicate_tx` and the insert run inside
    the SAME `immediate_tx` (`BEGIN IMMEDIATE`, `db.py:750-770`; nested
    callers get a SAVEPOINT under the same outer write lock). Concurrent
    identical retries therefore serialise: the second transaction's
    SELECT only runs after the first commits and sees the row — both
    cannot miss and double-insert.
  - Applies only when `idempotency_key is None`: an explicit fresh key is
    the caller's "this is a new message" signal and preserves current
    semantics/tests. Board-targeted sends delegate to
    `post_board_message` (`send_message:1139`); `reply` is covered by
    delegation, inheriting whichever branch's ordering applies.
- **Excluded:** `target_type == "queue"` (Opus M1: a `task.assign` to
  `queue:<harness>/<role>` is claim-once — returning an existing,
  possibly already-claimed row would silently lose work, so queue sends
  are never deduped) and `target_type == "project"` broadcast (E10:
  per-peer rows, different return shape; known limitation). Exclusion is
  structural on the send path: dedupe runs only in the direct/alias
  branch after the project branch returns (`send_message:1291`) and
  behind an explicit `target_type in ("direct", "alias")` guard for
  queue. Fanout slices unaffected by construction (E9).
- **On hit:** return the existing row decoded via `_decode_msg_json` plus
  `duplicate_of=<existing id>` and `duplicate_window_seconds=60`. No insert,
  no spool notification, no `board_mentions` rows, no audit row (mirrors
  keyed replay E6). CLI `send`/`post`/`reply` handlers print a `DUPLICATE`
  warning to stderr when `duplicate_of` is present (mirrors the existing
  `muted_by_allowlist` stderr pattern).
- **Intentional repeats:** wait out the window, tweak subject/body, or pass
  a distinct `--idempotency-key`. Documented in `skills/agent-bus/SKILL.md`.
- **Boundary:** `created_at >= ts - 60` (a message exactly 60s old counts);
  deterministic in tests via the existing `now=` parameters.

### D5 — `reply --allow-unregistered-mentions` escape hatch

Add the flag to the `reply` CLI parser; thread as
`allow_unregistered_mentions` on `reply_message`, forwarded ONLY to the
board-branch `post_board_message` call (direct branch ignores it — direct
targets already fail loud via existing guards). Default off, so board
replies become strict like `post` (E2) while the parent-author tolerance
(D1) keeps valid replies working when the parent author has gone offline.

## Risks / Trade-offs

- **Behaviour change (intended):** board replies/mentions that previously
  silently posted with a dropped wake now fail with `UNKNOWN_ALIAS` /
  `AMBIGUOUS_MENTION`. Callers using truncated ids in bodies benefit from
  D2; callers mentioning dead peers must use `--allow-unregistered-mentions`.
- **60s suppression surprise:** a genuinely intentional identical repeat
  inside the window is swallowed (returned as the original). Mitigated by
  the distinct-key escape hatch and stderr warning; window is short.
  Changed-mention/artifact or changed-`reply_to` reposts are NOT
  suppressed (D4 tuple); `@alias`-vs-session-id retries are not deduped
  (different stored `to_target`) — accepted, documented in D4.
- **Parity limits kept:** tombstoned sessions still resolve as mentions
  (unchanged); `send --to` truncated ids still fail (non-goal); project
  broadcasts and `queue:` sends can still double-deliver on keyless retry
  (non-goals, D4).
- **Offline-check precedence change (H1):** on the direct/alias send path
  `_reject_unavailable_recipient` moves after the sender-filter and
  passcode gates, so a send that is both blocked and offline now fails
  `RECIPIENT_BLOCKED` (not `RECIPIENT_OFFLINE`), and a duplicate hit to a
  since-offlined recipient returns the original instead of failing.
  Tests encoding the old precedence get updated explicitly.

## Verification notes for implementation

- Confirm `ledger.sync_task_on_reply` double-apply behaviour on keyed reply
  replay (D3 test); only touch ledger if the regression test fails.
- Confirm no existing test relies on board-reply silent mention dropping;
  update only those tests to the new strict contract explicitly.
