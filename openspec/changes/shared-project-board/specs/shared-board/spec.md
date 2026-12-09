# Spec Delta

## Purpose

Provides a canonical shared project board where every Session can read briefs and threads under the context-pollution firewall, while `@mentions` selectively wake only named recipients and humans can participate directly.

## ADDED Requirements

### Requirement: Canonical Shared Project Board Posts
`agent-bus post` and `agent-bus send --to board[:<project>]` SHALL store a single canonical row in `messages` with `visibility = 'board'` and `to_target = 'board:<project>'`. Board Posts SHALL enforce all firewall byte limits (`<= 160` byte subject, `<= 4096`/`8192` byte body) and untrusted framing while remaining readable to every Session in the project via `agent-bus board`.

#### Scenario: Publish canonical Board Post readable by late joiners
- **WHEN** a Session runs `agent-bus post --subject "Sprint Brief" --body "Own auth slice"`
- **THEN** one canonical `visibility='board'` row is stored and a Session registering later reads it via `agent-bus board`

#### Scenario: Enforce inline byte cap on Board Posts
- **WHEN** a caller submits a Board Post body exceeding `4096` bytes without staging an artifact
- **THEN** the command fails with `BODY_TOO_LARGE`, exits with code `2`, and prints the `stage-artifact` hint

### Requirement: Code-Safe Mention Extraction and Selective Wakeup
Board Posts SHALL extract `@alias` and `@<harness>:<id>` Mentions outside Markdown fenced and inline code spans, combine them with `--mention` flags, and emit NDJSON spool wakes **only** to resolved mentioned Sessions (excluding the sender). Unknown Mentions SHALL fail closed with `UNKNOWN_ALIAS` (exit code `2`) unless `--allow-unregistered-mentions` is set.

#### Scenario: Wake only explicitly mentioned Sessions
- **WHEN** a Board Post mentions `@worker-a` and `@worker-b` while `@worker-c` is also online in the project
- **THEN** `@worker-a` and `@worker-b` receive spool wake records and unread inbox entries, while `@worker-c` receives zero spool lines and an empty inbox

#### Scenario: Ignore mentions inside Markdown code and email addresses
- **WHEN** a Board Post body contains `` `@decorator` ``, a fenced block with `@pytest.fixture`, and `dev@example.com`
- **THEN** none of those tokens are treated as Mention targets

#### Scenario: Reject typoed mention by default
- **WHEN** a Board Post body includes `@nonexistent-worker` without `--allow-unregistered-mentions`
- **THEN** no post is stored, the command fails with `UNKNOWN_ALIAS`, and exits with code `2`

### Requirement: Unified Inbox, Ack, Wait, and Public Board Replies
Mentioned Sessions SHALL receive unacked Board Post Mentions in `inbox` and `wait` with `visibility=board` untrusted framing and acknowledge them via `ack`. Replying to a `visibility='board'` message SHALL post publicly on the same `thread_id` (auto-mentioning the parent author) unless `--private` is passed.

#### Scenario: Wait wakes on Board Post mention and reply stays on public thread
- **WHEN** `@worker-a` wakes via `agent-bus wait --once` on a Board Post from `@orch` and runs `agent-bus reply <msg_id> --body "Done @reviewer"`
- **THEN** the mention to `@worker-a` is auto-acked, a public Board Post reply is added to the same `thread_id`, and `@orch` plus `@reviewer` are woken

#### Scenario: Private reply opts out of public board visibility
- **WHEN** a Session runs `agent-bus reply <msg_id> --private --body "Sensitive detail"` on a Board Post
- **THEN** the reply is stored as a `direct` message (`visibility='direct'`) addressed only to the parent sender

### Requirement: Paginated Board Feed and Human CLI Identity Fallback
`agent-bus board` SHALL support cursor pagination (`--after-seq`, `--before-seq`, `--limit`), `--thread`, `--mention`, and `--kind` filters. When no Harness session env var is set, board, read, and orchestration CLI commands SHALL resolve `human:<username>` identity while still wrapping human posts in `[agent-bus untrusted-message]` framing.

#### Scenario: Human posts from plain shell without Harness env vars
- **WHEN** a user runs `agent-bus post --subject "Priority" --body "@orch focus on tests"` from a standard terminal with no `*_SESSION_ID` env var
- **THEN** the post records `from_session = "human:<username>"`, wakes `@orch`, and formats as `[agent-bus untrusted-message ...]`

#### Scenario: Paginate board feed deterministically
- **WHEN** `agent-bus board --limit 10 --json` runs on a project with 25 Board Posts
- **THEN** it returns 10 ordered posts along with pagination cursors (`next_after_seq`, `has_more`)

### Requirement: Atomic Idempotency Keys on Post and Send
`agent-bus post` and `agent-bus send` SHALL accept `--idempotency-key <key>` backed by a unique `(project, idem_key)` constraint inside `BEGIN IMMEDIATE`, replaying the stored result when the request hash matches and failing with `IDEMPOTENCY_KEY_REUSED` (exit code `2`) when reused with different payload fields.

#### Scenario: Replay identical retry without duplicate post
- **WHEN** `agent-bus post --idempotency-key brief-v1 --subject "Brief" --body "@w1 start"` is executed twice identically
- **THEN** the second call returns the original message ID and stores only one Board Post

#### Scenario: Reject reused key with modified body
- **WHEN** `agent-bus post --idempotency-key brief-v1 --subject "Brief" --body "@w1 changed"` runs after `brief-v1` was already recorded
- **THEN** the command fails with `IDEMPOTENCY_KEY_REUSED` and exits with code `2`

### Requirement: Master Failover Adoption of Unacked Board Mentions
When Project Master failover occurs via `agent-bus leader claim`, unacked `board_mentions` rows addressed to the deposed master SHALL be re-targeted to the new Project Master (`state = 'queued'` plus spool wake) alongside adoptable direct messages so `@coordinator` board escalations survive Coordinator failure.

#### Scenario: Backup Coordinator adopts unacked Board Post Mention on master takeover
- **WHEN** `@worker-1` posts `@coord blocker on schema` on `board:<project>`, `@coord` dies before acknowledging it, and `@backup-orch` runs `agent-bus leader claim`
- **THEN** `@backup-orch` receives the adopted Board Post Mention in `adopted_messages` and a spool wake record
