# Tasks

## 1. Schema Migration & Identity Fallback

- [x] 1.1 Add additive migration in `src/agent_bus/db.py` for `messages.visibility`, `messages.mentions_json`, `board_mentions`, and `idempotency_keys` (with indexes); verify backward-compatible migration on v1 DBs in `tests/test_shared_board.py`.
- [x] 1.2 Add `allow_human_fallback` (`human:<username>`) to `detect_identity` in `src/agent_bus/identity.py`; verify strict mode still errors when Harness env vars are absent while board/read commands resolve `human:<username>` in `tests/test_shared_board.py`.

## 2. Firewall Target, Code-Safe Mention Extraction & Idempotency Hash

- [x] 2.1 Extend `parse_target` (`board[:<project>]`), implement `extract_mentions` (stripping fenced/inline Markdown code spans), add `compute_idempotency_hash`, and include `visibility` + `MENTIONS` metadata in `format_untrusted_message` in `src/agent_bus/firewall.py`; verify code-fence, email, and byte-cap edge cases in `tests/test_shared_board.py`.

## 3. Canonical Board Posting, Selective Wakeups & Unified Inbox

- [x] 3.1 Implement `post_board_message`, `list_board_posts` (cursor/filter pagination), and `idempotency_keys` enforcement in `src/agent_bus/messaging.py` and `src/agent_bus/spool.py`; verify selective `@mention` wakeups and idempotency replay/conflict in `tests/test_shared_board.py`.
- [x] 3.2 Update `fetch_inbox`, `ack_messages`, `reply_message`, and `wait_for_messages` in `src/agent_bus/messaging.py` to handle `board_mentions` seamlessly and preserve `visibility='board'` on public replies unless `--private`, plus adopt unacked `board_mentions` in `src/agent_bus/leader.py` on master takeover; verify existing AGY/Claude hook tests plus failover adoption in `tests/test_shared_board.py`.

## 4. CLI Commands & Documentation

- [x] 4.1 Wire `agent-bus post`, `agent-bus board` (filters + pagination), `--private` on `reply`, and `--idempotency-key` on `post`/`send` in `src/agent_bus/cli.py`; verify CLI exit codes and JSON output in `tests/test_shared_board.py`.
- [x] 4.2 Document `post`, `board`, and `@mention` wakeups in `skills/agent-bus/SKILL.md` and `README.md`, then run `python3 -m unittest discover -s tests -v` to confirm all tests pass.
