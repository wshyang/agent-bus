# Spec Delta

## Purpose

Fail-loud mention resolution and retry-safe delivery for board replies and
keyless `send`/`post`/`reply` calls, so a truncated mention or a
timeout-retry can never again silently drop a wakeup or double-deliver.

## ADDED Requirements

### Requirement: Strict Body Mentions on Board Replies, Tolerant Parent Author
A board reply SHALL resolve mentions found in the reply body (and explicit
`--mention` lists) strictly: an unknown mention SHALL fail with
`FirewallError("UNKNOWN_ALIAS")` and store nothing, unless
`--allow-unregistered-mentions` is passed. The auto-added parent-author
mention SHALL be resolved tolerantly: if the parent author is offline or
gone, the reply SHALL still post, waking any other resolved mentions.

#### Scenario: Truncated mention in reply body fails loud instead of dropping the wake
- **WHEN** `pi:rev1` runs `agent-bus reply <board_msg> --body "fixed, @pi:01a26105-8ea8-7055-ba24-619f447dbd please re-check"` and no session matches that id or prefix
- **THEN** the command fails with `UNKNOWN_ALIAS` (exit 2), no reply is stored, and no board-mention wake is silently lost

#### Scenario: Reply still posts when parent author went offline
- **WHEN** `pi:rev1` replies to a board post whose author session is now `offline`, with no other mentions in the body
- **THEN** the reply is stored on the board thread and no error is raised for the parent-author mention

#### Scenario: Explicitly mentioning the offline parent author fails strict
- **WHEN** `pi:rev1` replies to a board post by an `offline` author and explicitly mentions that author in the body (`@agy:orch`), rather than relying on the auto-added parent-author mention
- **THEN** the command fails with `UNKNOWN_ALIAS` (exit 2) — explicit intent wins over parent-author tolerance

#### Scenario: Prose @word in backticks is not a mention; without backticks the error names the token and the fix
- **WHEN** a board reply body contains `` `@pytest.fixture` `` (backticked) as prose
- **THEN** the reply posts normally with no mention extracted for it
- **WHEN** the same prose `@pytest.fixture` appears without backticks and no such session/alias exists
- **THEN** the command fails with `UNKNOWN_ALIAS` naming `@pytest.fixture` and suggesting `--allow-unregistered-mentions` or backtick-escaping the prose

#### Scenario: Explicit opt-in restores tolerant board-reply mentions
- **WHEN** `pi:rev1` runs `agent-bus reply <board_msg> --allow-unregistered-mentions --body "note @pi:deadbeefcafe0000 for the record"`
- **THEN** the reply is stored and the unknown mention is skipped without failing

### Requirement: Unique-Prefix Session-ID Mention Resolution
When a non-alias mention `<harness>:<native-prefix>` has no exact session
match, the bus SHALL resolve it by unique prefix among non-offline sessions
in the project when the native prefix is at least 8 characters. `@alias`
mentions SHALL NOT prefix-match.

#### Scenario: Truncated session id in a board reply wakes the right peer
- **WHEN** `agy:orch` posts a board reply mentioning `@pi:01a26105-8ea8` and exactly one non-offline session `pi:01a26105-8ea8-7055-ba24-619f447dbd` exists in the project
- **THEN** the reply is stored and a board-mention wake is queued for that session

#### Scenario: Ambiguous prefix fails with candidates listed
- **WHEN** a board reply mentions `@pi:01a26105` and two non-offline sessions in the project share that prefix
- **THEN** the command fails with `AMBIGUOUS_MENTION` naming the candidate session ids, and no reply is stored

#### Scenario: Too-short prefix does not match
- **WHEN** a board reply mentions `@pi:01a26` (native prefix shorter than 8 characters) and no exact session matches
- **THEN** the command fails with `UNKNOWN_ALIAS` explaining the prefix is too short to resolve uniquely

### Requirement: Reply Idempotency-Key Parity
`reply` SHALL accept `--idempotency-key` with the same semantics as `send`
and `post`: a retry with the same key and identical payload SHALL return the
original response without storing or waking again; the same key with a
different payload SHALL fail with `IDEMPOTENCY_KEY_REUSED`.

#### Scenario: Retried reply with same key returns original
- **WHEN** `pi:dep1` runs `agent-bus reply <msg_id> --idempotency-key r1 --body "done"` twice (direct parent)
- **THEN** the second call returns the first reply's id with `idempotent_replay` set, and the recipient is woken only once

#### Scenario: Retried board reply with same key returns original
- **WHEN** `pi:dep1` runs `agent-bus reply <board_msg_id> --idempotency-key r2 --body "@agy:orch done"` twice
- **THEN** the second call returns the first reply's id with `idempotent_replay` set, and exactly one board reply exists

### Requirement: Keyless 60-Second Duplicate Suppression
For keyless `send`, `post`, and `reply`, when an identical message — same
sender, project, kind, visibility, canonical target, subject, body,
`reply_to`, mentions, and artifacts — was created within 60s and is not
`cancelled`, the bus SHALL return it with `duplicate_of` set, store nothing
new, and emit no wake. The check SHALL run only after envelope,
sender-filter, and passcode gates. Suppression SHALL NOT apply with an
`--idempotency-key`, nor to `queue:` or `project:<slug>` targets.

#### Scenario: Timeout retry of a keyless send is suppressed
- **WHEN** `agy:orch` sends `--to @deputy-1 --kind query --subject "status?" --body "ping"` and, after a harness timeout, sends the identical command again 10 seconds later without an idempotency key
- **THEN** the second call returns the first message id with `duplicate_of` set, prints a `DUPLICATE` warning, and `@deputy-1` receives exactly one wake

#### Scenario: Repost adding a mention or artifact is not suppressed
- **WHEN** `pi:dep1` posts a board message and immediately reposts the same subject and body with an added `--mention @verifier` (or an added `--artifact`)
- **THEN** the repost is stored as a new message and `@verifier` is woken

#### Scenario: Same reply body to a different parent is not suppressed
- **WHEN** `pi:dep1` replies `"ack"` to board message A and within 60 seconds replies `"ack"` to board message B
- **THEN** both replies are stored on their respective threads

#### Scenario: Identical send after the window is delivered again
- **WHEN** the identical keyless send is repeated 61 seconds after the original
- **THEN** a new message is stored and the recipient is woken again

#### Scenario: Distinct idempotency key marks an intentional repeat
- **WHEN** `agy:orch` repeats the identical send within 60 seconds but with a fresh `--idempotency-key`
- **THEN** a new message is stored and delivered normally

#### Scenario: Blocked or unauthenticated sender never receives the duplicate
- **WHEN** an identical keyless retry is sent by a sender the recipient has since blocked (or without a passcode the recipient now requires)
- **THEN** the call fails with the block/passcode error and the existing stored message is NOT returned

#### Scenario: Concurrent identical retries store exactly one message
- **WHEN** two identical keyless sends race concurrently
- **THEN** exactly one message is stored; the other call returns it with `duplicate_of` set

#### Scenario: Queue targets are never deduped
- **WHEN** the identical keyless `task.assign` is sent twice to `queue:pi/worker` within 60 seconds
- **THEN** both messages are stored as separate claimable queue rows

#### Scenario: Cancelled original does not suppress a resend
- **WHEN** the original message was cancelled via `agent-bus cancel` and the identical keyless send is repeated within 60 seconds
- **THEN** a new message is stored and delivered normally
