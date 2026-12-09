# Design

## Context

See `proposal.md`. Seams: `ledger.sync_task_on_reply` turns `task.result` into `in_review` and enqueues one review `task.assign`; `ledger.verify_task` approves or requeues (today with no binding to who reviewed); `messaging.claim_queue_task` and `wait_for_messages` and `monitor` `UNSTAFFED_QUEUE` each pick queue work by harness/role/`model_matches`; `fanout_tasks` builds slice bodies line by line. Architect review (2026-12-05) found the original single-flag design bypassable; decisions below incorporate its fixes. Owner decisions: unknown model fails closed; Gate Chain deferred to phase 2; fresh-context drops implementer-created packs only.

## Goals / Non-Goals

**Goals:** bus-enforced cross-vendor review that cannot be skipped via `tasks update`, stale reviews, or handoff; one request every member can fetch by id.

**Non-Goals:** team roster table (Role Queues + `register --role` + `UNSTAFFED_QUEUE` suffice); spawning Harnesses; Gate Chain, victory audit, succession (phase 2+); defending against a Session lying about `--model` or `--session` (local trust model).

## Decisions

1. **Model Vendor via alias table, fail closed.** `identity.model_vendor(model)` lowercases, splits on `[/.:@_\s-]`, takes the alphabetic prefix of each token, and returns the vendor of the first prefix found in `MODEL_VENDOR_ALIASES` (e.g. `claude|opus|sonnet|haiku|anthropic → anthropic`, `gpt|chatgpt|codex|o|openai → openai`, `gemini|gemma → google`, `llama → meta`, `qwen → alibaba`, `deepseek`, `mistral|mixtral|codestral|devstral → mistral`, `kimi|moonshot → moonshot`, `glm → zhipu`, `grok → xai`). No match → `None`. `ledger.is_independent(conn, a, b)` is true iff both vendors are known and differ. No harness fallback (agy/pi/opencode can all run Claude).

2. **Review binding via `swarm_tasks.review_msg_id`.** Set when a review is enqueued; cleared on verify. `ledger.review_claimable(conn, msg_id, session_id)`: true unless the message is some slice's `review_msg_id` in a run with `independent_verify = 1` and the Session is not independent of the slice owner. Used in `claim_queue_task`, `wait_for_messages` (so `--auto-claim` does not hot-loop), and `monitor` eligibility (so `UNSTAFFED_QUEUE` fires when only same-vendor reviewers exist). Independence is read from the slice's own run, not the active run. Survives `handoff-task` (which rewrites `handoff_meta_json`).

3. **Verify on independent runs** requires the actor to be `human:*`, or to be the current claimer of `review_msg_id` and independent of the owner; else `ValueError` `NOT_INDEPENDENT` / `NOT_REVIEW_CLAIMER`, nothing changes. On every verify (all runs) the review message, if any, is acked and `review_msg_id` cleared, so reap cannot resurrect it.

4. **`tasks update` guard (independent runs, non-human actor):** refuses `--state done` at any time, and any `--state`/`--owner` change while `in_review`.

5. **Rework re-entry (all runs).** `sync_task_on_reply` falls back to the slice whose `linked_message_id = parent.reply_to` when that slice is `working` and owned by the responder. The Verifier rework message already sets `reply_to = linked_message_id`; the owner guard keeps reviewer replies out.

6. **Original request.** `init_swarm(request_text=...)` calls existing `create_context_pack(creator_session=created_by, name="original-request", project=proj)` after the active-run check, inside the same transaction (nested `immediate_tx` becomes a savepoint). Oversize → `FirewallError BODY_TOO_LARGE`, empty → `EMPTY_BODY` (exit 2), no run created. Init-only flags; `--independent-verify` without a verifier → `ValueError`. Side effect accepted: the creator's `last_context_pack_id` becomes the request pack, so `--fork @leader` forks the request.

7. **Review body** order: `SWARM_TASK_ID`, `OWNER`, `WORKTREE`, `REQUEST_PACK`, `CONTEXT_PACK`, then `SUMMARY:` (legacy) or `CLAIM:` (independent) — request before summary so the 4096-byte truncation cannot cut it. On independent runs the slice pack is omitted when its `creator_session` is the implementer.

8. **Code-review hardening (2026-12-05).**
   - Independence is judged against `swarm_tasks.implementer_vendor`, snapshotted at `task.result`, so alias reclaim or a model re-register cannot change who counts as independent.
   - `sync_task_on_reply` ignores a `task.result` on a slice that is not open (`pending`/`working`/`blocked`/`waiting_on_peer`) or that comes from a non-owner (all runs): no hijacking a review or reopening `done`.
   - Independent runs require a `queue:` verifier at `init` and `title`; a result that still finds no queue verifier parks the slice in `blocked`, never `done`.
   - `verify_task` accepts the claimer's review in `claimed` or `acked` state.
   - The implementer cannot `handoff-task` its own review on an independent run.
   - Deleted `is_independent` (no production callers after the snapshot change).

9. **Migration v3** adds the four columns with `_table_columns` guards (v1→v2 replays `SCHEMA_SQL`, which already contains them).

## Risks / Trade-offs

- No independent reviewer online → reviews wait; `monitor` `UNSTAFFED_QUEUE` now reports it.
- Sessions registered without `--model`, or with an unlisted vendor, cannot review on independent runs → SKILL.md tells members to pass `--model`; extend `MODEL_VENDOR_ALIASES` as needed.
- Implementer = last `task.result` responder; earlier holders of a handed-off slice are not tracked.
- Accepted (local trust model): when no harness session is detected, the CLI falls back to `human:<user>`, which bypasses the guards; same boundary as passing `--session human:x`.
- Accepted: the implementer can still `cancel` its own review message (griefing only; the slice stays `in_review` until a human acts, it cannot reach `done`).
