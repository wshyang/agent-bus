# Proposal

## Why

Two verified AAI3 reliability defects (investigation pack
`.agent-bus/handoff/AAI3-swarm-investigation-2026-12-11.md`, findings F5+F4;
joint agy+Claude remediation plan 2026-12-11):

- **F5 — silent wakeup loss on board replies.** `reply_message` board branch
  forces `allow_unregistered_mentions=True` (`src/agent_bus/messaging.py:1495`),
  so a truncated or unknown `@mention` in the reply body is silently dropped —
  the mentioned peer is never woken and nobody is told (observed: board reply
  mentioning truncated `pi:01a26105-8ea8` produced `bm_count=1`, only the
  parent author woken). Plain `post` fails loud with `UNKNOWN_ALIAS`
  (`messaging.py:839,852`); `reply` must not be laxer than `post`.
- **F4 — duplicate delivery on retry.** `reply` has no `--idempotency-key`
  (CLI parser `src/agent_bus/cli.py:361`; `reply_message` signature
  `messaging.py:1435`), and keyless sends have no short-window dedupe, so an
  agent retrying after a timeout/harness stall double-delivers and
  double-wakes recipients.

## What Changes

- **Strict body/explicit mentions on board replies:** drop the forced
  `allow_unregistered_mentions=True` for mentions originating in the reply
  body or explicit `--mention` lists. Tolerance survives ONLY for the
  auto-added parent-author mention (offline/gone parent author must not break
  an otherwise-valid reply), via a separate tolerant-mentions channel in
  `post_board_message`. New `reply --allow-unregistered-mentions` CLI flag is
  the explicit escape hatch (board branch only), mirroring `post`.
- **Unique-prefix session-ID resolution** in `_resolve_mention_recipients`:
  a `<harness>:<native-prefix>` mention (native part ≥ 8 chars) resolves when
  exactly one non-offline session in the project matches; >1 match fails with
  new `FirewallError("AMBIGUOUS_MENTION")` listing candidates; 0 matches
  keeps today's `UNKNOWN_ALIAS` semantics (skipped only under
  `--allow-unregistered-mentions`). Alias (`@alias`) tokens unchanged.
- **`reply --idempotency-key` parity:** CLI flag + `reply_message(...)`
  parameter threaded to both the board (`post_board_message`) and direct
  (`send_message`) branches with existing per-project key semantics.
- **Keyless 60s dedupe window:** for keyless `send`/`post` (and `reply` via
  delegation), an identical message — same `from_session`, `project`, `kind`,
  `visibility`, canonical `to_target`, `subject`, `body`, `reply_to`,
  mentions, and artifacts — created within the last 60s returns the existing
  message with `duplicate_of` set and a `DUPLICATE` stderr warning; no new
  row, no spool wake, no board-mention rows. The check runs only after
  envelope/sender-filter/passcode gates pass, inside the same transaction
  as the insert. A repost that adds a `--mention`/`--artifact` or replies
  to a different parent is not suppressed; `queue:` targets are excluded
  (claim-once). No schema change (query on existing
  `idx_messages_visibility`).

## Capabilities

### New Capabilities
- `messaging-reliability`: fail-loud board-reply mention resolution with
  unique-prefix session-ID matching, and exactly-once-ish retry behaviour
  (`reply --idempotency-key` + keyless 60s duplicate suppression) for
  `send`/`post`/`reply`.

### Modified Capabilities
<!-- None: openspec/specs/ has no main specs yet. -->

## Impact

- Modules: `src/agent_bus/messaging.py` (`_resolve_mention_recipients`,
  `post_board_message`, `send_message`, `reply_message`, new
  `_find_recent_duplicate_tx` helper), `src/agent_bus/cli.py` (`reply`
  `--idempotency-key` + `--allow-unregistered-mentions`, DUPLICATE stderr
  notices on `send`/`post`/`reply`), `skills/agent-bus/SKILL.md`.
- Exit codes: reuses exit 2 (`FirewallError`); one new code
  `AMBIGUOUS_MENTION`. `UNKNOWN_ALIAS` unchanged.
- No database schema migration; no new index; no new dependencies.
- Compatibility: board replies whose body mentions an unknown/offline peer
  now fail instead of silently posting (intended); intentional identical
  repeat sends within 60s are suppressed unless a distinct
  `--idempotency-key` is passed or the body/subject changes.
- Non-goals: prefix resolution for `send --to`/`reply --to` direct targets
  (loud failure there is not silent wakeup loss); alias-prefix matching;
  project-broadcast and `queue:` dedupe; fanout slice dedupe (fanout has
  its own keyed idempotency and inserts bypass `send_message`).
