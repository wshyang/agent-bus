# Tasks

## 1. Mention resolution (F5)

- [ ] 1.1 `src/agent_bus/messaging.py` `_resolve_mention_recipients` (`:817`): exact-match first (unchanged); on miss, unique-prefix fallback for colon tokens — native prefix ≥ 8 chars, `substr(session_id, 1, len(token)) = token`, same project, `status != 'offline'`; >1 match → `FirewallError("AMBIGUOUS_MENTION", ...)` listing ≤5 candidates + count (raises even when `allow_unregistered=True`); <8 chars → `UNKNOWN_ALIAS` "prefix too short" variant; 0 matches → existing UNKNOWN_ALIAS-or-skip. `@alias` branch untouched.
- [ ] 1.2 `post_board_message` (`:862`): add keyword-only `tolerant_mentions` param; resolve strict `extracted_mentions` first with `allow_unregistered_mentions`, then tolerant list with `allow_unregistered=True`; union deduped, strict order first — explicit mention of the parent author therefore fails strict even if also in the tolerant list (design D1 precedence). Store canonical union in `mentions_json`. Idempotency hash unchanged (keyed replay precedes resolution).
- [ ] 1.3 `reply_message` board branch (`:1482-1504`): pass parent author via `tolerant_mentions`, remove forced `allow_unregistered_mentions=True`; add `allow_unregistered_mentions: bool = False` param forwarded only when posting to the board branch.
- [ ] 1.4 CLI (`cli.py:361` reply parser + handler): add `--allow-unregistered-mentions` to `reply`, thread to `reply_message`.

## 2. Reply idempotency parity (F4a)

- [ ] 2.1 `reply_message` (`:1435`): add `idempotency_key: str | None = None`; forward to `post_board_message` (board branch) and `send_message` (direct branch).
- [ ] 2.2 CLI: add `--idempotency-key` to `reply` parser (`cli.py:361`), pass in handler (`cli.py:1108` block) matching `send`/`post` shape.
- [ ] 2.3 Verify replay-tail safety (design D3): regression tests that BOTH a keyed retry (`idempotent_replay`) and a keyless duplicate hit (`duplicate_of`, §3) do not double-apply `ledger.sync_task_on_reply` (`ledger.py:703`) or emit a second compact spool; touch ledger only if a test proves double-apply. Do not blanket-skip the tail (crash-after-insert retries may still owe parent ack / ledger sync).

## 3. Keyless 60s dedupe (F4b)

- [ ] 3.1 Add `RECENT_DUPLICATE_WINDOW_SECONDS = 60` + `_find_recent_duplicate_tx(conn, *, from_session, project, kind, visibility, to_target, subject, body, reply_to, mentions, artifacts, ts)` helper beside `_check_idempotency_tx` (`messaging.py:168`): same project/visibility/from_session/kind/canonical to_target/subject, `created_at >= ts - 60`, `state != 'cancelled'`, newest first; Python equality on stored body, `reply_to`, parsed `mentions_json` vs incoming canonical mentions (board), parsed `artifacts_json` vs validated `env["artifacts"]`; no schema/index change. `thread_id` NOT compared (fresh per keyless retry).
- [ ] 3.2 `post_board_message`: after keyed check (`:940`), before mention resolution (`extract_mentions` canonicalisation at `:890` already ran), keyless-only → return existing decoded row + `duplicate_of` + `duplicate_window_seconds`.
- [ ] 3.3 `send_message`: keyless-only check on the NON-broadcast path only — placed after the project-broadcast branch returns (`:1291`), before recipient liveness/passcode checks; `to_target` compared is canonical `env["to_target"]` as stored (alias `@x` vs direct `harness:id` retries are therefore NOT deduped — documented). Covers direct/alias/queue; board-targeted sends delegate to `post_board_message` (`:1139`); `reply` via delegation.
- [ ] 3.4 CLI `send`/`post`/`reply` handlers: stderr `DUPLICATE` warning when `res.get("duplicate_of")`, mirroring `muted_by_allowlist` pattern.
- [ ] 3.5 `skills/agent-bus/SKILL.md`: document `reply --idempotency-key`, `reply --allow-unregistered-mentions`, truncated-mention prefix resolution, and the 60s keyless dedupe + distinct-key escape hatch.

## 4. Tests (extend `tests/test_shared_board.py`; new file only if cleaner)

- [ ] 4.1 F5 strictness: board reply with unknown body mention → `UNKNOWN_ALIAS`, nothing stored; same reply with `--allow-unregistered-mentions` posts; reply to offline parent author still posts (tolerant channel); explicit body-mention of that same offline parent author → `UNKNOWN_ALIAS` (strict precedence, D1); `post` behaviour unchanged.
- [ ] 4.2 Prefix: unique truncated mention (body + explicit `--mention`) resolves and wakes; ambiguous prefix → `AMBIGUOUS_MENTION` with candidates, also under tolerate; <8-char native prefix → `UNKNOWN_ALIAS`; offline-only match → `UNKNOWN_ALIAS` (parity); alias prefix does NOT resolve.
- [ ] 4.3 Reply idempotency: direct + board keyed retries return original id, single wake/row; same key different body → `IDEMPOTENCY_KEY_REUSED`; ledger/compact double-apply regressions from 2.3 for BOTH `idempotent_replay` and `duplicate_of` keyless-duplicate replies.
- [ ] 4.4 Dedupe: keyless identical `send`/`post`/`reply` within window (injected `now=`) → `duplicate_of`, one row, one wake/spool; at +61s → delivered again; boundary exactly 60s counts as duplicate; distinct `--idempotency-key` bypasses; different kind/subject/body/recipient not suppressed; cancelled original not suppressed; project broadcast NOT suppressed. M1 counterexamples: repost adding `--mention` or `--artifact` delivered (verifier woken); `"ack"` replies to two different parents both stored; `@alias` vs `<harness>:<id>` retry NOT deduped (documented canonical-target rule).
- [ ] 4.5 Full suite green incl. `tests/test_audit_hygiene.py`; update only tests that encoded the old silent-drop board-reply contract, explicitly.
