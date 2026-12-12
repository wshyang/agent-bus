# Design

## Capability rule (pi-only, fail closed)

`MODEL_SWITCH_HARNESSES = {"pi"}` in `firewall.py`. Any target whose harness is not in the set is an **error**, never a silent skip:

| Target | Rule |
|---|---|
| explicit `--to <session\|@alias>` resolving to non-pi | `FirewallError("MODEL_SWITCH_UNSUPPORTED")`, exit 2, nothing stored |
| explicit `--to` a pi `role=subagent` Session | `MODEL_SWITCH_UNSUPPORTED` (subagents are hidden, `listen=off`, no spool watcher), exit 2 |
| fleet mode, non-pi Session in project | rejected result entry `{status: "rejected", code: "MODEL_SWITCH_UNSUPPORTED"}`; pi targets still processed |
| fleet mode, zero acceptable pi targets | report printed, exit 2 |

Rationale for fleet partial success: mixed projects are normal (e.g. an agy reviewer coexists with pi workers in this repo). Refusing the whole fleet because one agy Session exists would make the command unusable there, while silently skipping agy would violate "return an error to the caller" — so each non-pi Session gets a visible error entry, and explicit targeting (where the caller named exactly one agent) is a hard failure.

## CLI surface

```
agent-bus model set <provider/model-id>[:thinking] [--to TARGET] [--project SLUG] [--epoch N] [--json]
agent-bus model applied --generation N [--model provider/model-id]   # pi adapter only, self-confirm
agent-bus model failed  --generation N --reason CODE                 # pi adapter only, self-confirm
agent-bus model cleared --generation N                               # pi adapter only: local user manually overrode a pending switch
```

- `<model>` must be `<provider>/<model-id>[:thinking]`: `request_model_switch` validates synchronously — `validate_model` (`MODEL_RE`) plus a non-empty provider and model-id around the first `/` — else `FirewallError("INVALID_MODEL")` (exit 2) **before** any DB/spool write, so a bare `gpt-5.4` never wakes the whole fleet only to fail everywhere. The optional `:thinking` suffix is split only when the part after the last `:` is a known pi thinking level (`off|minimal|low|medium|high|xhigh|max`); any other `:` suffix is part of the model-id (and will fail at the adapter as `MODEL_NOT_FOUND`). Split on the **first** `/` so model-ids containing `/` survive.
- `applied`/`failed`/`cleared` are internal partner commands for the pi adapter: the detected caller identity **must equal** the Session whose desired model is being confirmed, and `caller_verified` must hold (same `_require_caller` pattern as `block`/`trust` self-commands). `human:*` cannot confirm or clear on a Session's behalf.

## Authorization

`request_model_switch(conn, *, from_session, model, project, to, epoch, caller_verified, now, root)` in `messaging.py`:

1. **Attestation**: non-human callers require `caller_verified is True` (PID-attested, computed by the CLI exactly as other self-commands compute it) else `FirewallError("MODEL_SWITCH_FORBIDDEN")`, exit 2. `human:*` (plain terminal) is allowed without a Session row.
2. **Project scope**: an agent caller may only target its own project (`--project` must equal the caller's registered project or be omitted); `human:*` may name any project slug.
3. **Leader gate**: `human:*` (verified via `_require_human_only`, `trust.py:267`) **bypasses** the leader gate entirely — the owner outranks agent leaders, so a human is never rejected with `STALE_EPOCH` because an agent holds the project. An **agent** caller switching *other* Sessions or the fleet MUST be the live `project_leaders` holder with a matching `--epoch` (verified via `get_leader_status`; a missing/mismatched epoch fails closed with `STALE_EPOCH`, exit 6). Self-declared `mode = 'orchestrator'` is **not** an auth boundary (any Session can set it via `listen --mode`) and grants nothing. The one exception: an attested agent's **self-switch only** (explicit `--to` naming itself, or fleet mode whose acceptable pi set is exactly itself) needs no leader and no epoch.
4. **Sender filters**: each target is checked with `evaluate_sender_filter`; a blocked/muted caller never gets a desired-model write for that target (fleet entry `{status: "rejected", code: "FILTERED"}`; explicit `--to` raises `MODEL_SWITCH_FORBIDDEN`).

## Target resolution

- **Explicit** `--to`: resolve Session id or `@alias` within the project. Unknown or tombstoned → `FirewallError("MODEL_SWITCH_UNREACHABLE")`, exit 2. Offline pi (no resume slot) → same error. Stopped resumable pi (alias slot) → accepted as `pending_resume`.
- **Fleet** (no `--to`): all Sessions in the project, **including the caller itself when pi** (its own adapter applies at `agent_settled`). Live = status `online|idle|busy|paused_quota` with `listen_mode != 'off'` → `queued`. Pi with `listen_mode = 'off'` or status `stopped` (resumable alias) → `pending_resume` (desired state persisted; spool record appended but may be missed — DB reconcile covers it). Pi `role=subagent`, non-pi, offline-without-alias, and filtered targets → `rejected` entries with codes `MODEL_SWITCH_UNSUPPORTED` / `MODEL_SWITCH_UNREACHABLE` / `FILTERED`. On alias-slot reclaim (a new pi Session taking over a `stopped` `@alias` slot), `register_session` carries `desired_model`/`desired_model_gen`/`desired_model_failed_gen` forward from the predecessor row — the same inheritance pattern as `inherited_pack_id` (`messaging.py:267`) — so `pending_resume` survives reclaim, not just same-session-id resume.

## Storage (schema v9, or v10 if the sidecar change lands first)

The in-flight `optional-sidecar-daemon-core` change already claims `SCHEMA_VERSION = 9` (`_migrate_v8_to_v9`: `sessions.worktree_path`, `daemon_requests`, `session_health`). Whichever change lands **second** bumps to the next version (`_migrate_v9_to_v10` for this change if the sidecar lands first) with guarded column checks, so either landing order is safe. This change's migration adds `desired_model TEXT`, `desired_model_gen INTEGER NOT NULL DEFAULT 0`, and `desired_model_failed_gen INTEGER NOT NULL DEFAULT 0` (in both `SCHEMA_SQL` and the guarded migration, following the `auto_compact` pattern). `desired_model_failed_gen` records the last generation the adapter confirmed failed, so resume-reconcile skips re-attempting a generation that already failed; a new request bumps the generation and retries. `sessions.model` remains the **actual last-applied** model: it is only written by the adapter's `applied` confirmation (and by actual-model reporting below), never by the request — so `--require-model` routing and the independent-verify vendor check keep trusting a true value.

One `immediate_tx` writes, per accepted target: `desired_model = <model>`, `desired_model_gen += 1`, `append_spool(target, record, conn=conn)`, and `record_audit(..., "model.set_requested", ...)`. Any error rolls back the whole request.

Spool record (bus-generated, trusted channel — model id never parsed from a message body):

```json
{"id": "<target>:modelset:<gen>", "post_action": "set_model", "model": "provider/model-id[:thinking]",
 "generation": 3, "from_session": "pi:<orch>", "priority": "normal", "created_at": 0}
```

## Pi adapter (`adapters/pi/index.ts`)

Mirrors the compact path (`pendingCompact`/`runPendingCompact`/`agent_settled`):

- `drainSpool`: `post_action === "set_model"` → `requestModelSwitch(rec)` instead of `scheduleDelivery`; dedupe via the shared `seenIds`, keep only the highest generation pending.
- Apply only when `ctx.isIdle() && !ctx.hasPendingMessages()`; retry on `agent_settled`. Parse `provider/model-id[:thinking]`, `ctx.modelRegistry.find(provider, id)`:
  - not found → `model failed --reason MODEL_NOT_FOUND`, `ctx.ui.notify` warning;
  - `pi.setModel()` returns `false` → `model failed --reason NO_AUTH`, notify warning;
  - success → optional `pi.setThinkingLevel(level)`, then `model applied --generation N --model <provider/id read back from ctx.model>`.
- **Resume reconcile**: on `session_start` **and** when `/bus-listen` is toggled to `normal|all` (a `listen=off` Session has no spool watcher and no new `session_start`, so the toggle is its only reconcile point), after register read `whoami`; if `desired_model` is set, `desired_model_gen > desired_model_failed_gen`, and it differs from the current model — comparing `provider/id` **and**, when the desired value carries a `:thinking` suffix, the active thinking level (a thinking-only change must not be missed) — queue it as pending. Re-register upserts preserve all three desired columns; alias-slot reclaim carries them forward (see Target resolution).
- **Actual-model reporting**: register passes `--model <provider/id of ctx.model whenever ctx.model is available; AGENT_BUS_MODEL env only when ctx.model is null>` — a stale launch-time env value must never overwrite the true model after a fleet switch + restart. A `model_select` event updates the tag via the existing self `listen --model` path unless a bus switch is in flight (the `applied` confirmation owns that write and reads the model back from `ctx.model`).
- **Manual override (owner wins)**: a `model_select` caused by the local user (`/model`, Ctrl+P) while a desired switch is pending and **no** bus switch is in flight cancels the pending switch: the adapter drops `pendingModel` and sends self-only `agent-bus model cleared --generation N`, which clears `desired_model` (the generation counter stays monotonic, never reused) and audits `model.manual_override`. The user's manual choice is never overridden at next idle.

## Confirmation semantics (`messaging.py`)

- `confirm_model_applied`: if `desired_model_gen == generation` → set `sessions.model = <actual or desired>`, `desired_model = NULL`, audit `model.applied`. If `generation < desired_model_gen` → stale, no-op success (`{"status": "stale"}`). If `generation > desired_model_gen` → `MODEL_SWITCH_STALE` operational error.
- `confirm_model_failed`: audits `model.failed {generation, reason}`, retains `desired_model`, and sets `desired_model_failed_gen = generation` — resume-reconcile skips that generation (no infinite restart-retry); a fresh request bumps the generation and retries. The orchestrator observes the unapplied desired state via `whoami`/`peers`. In-session, the adapter marks the failed generation attempted and does not retry it on `agent_settled`. Stale generations are ignored the same way.
- `confirm_model_cleared` (self-only, attested): if `generation == desired_model_gen`, clears `desired_model` and audits `model.manual_override`; stale generations are a no-op success. Used only by the manual-override path above.

## Result and exit codes

`model set` prints (text, or JSON with `--json`):

```json
{"model": "openai/gpt-5.4", "project": "agent-bus", "epoch": 2,
 "targets": [{"session": "pi:w1", "alias": "pi-w1", "status": "queued", "generation": 3},
             {"session": "agy:r1", "status": "rejected", "code": "MODEL_SWITCH_UNSUPPORTED"}]}
```

Exit 0 when at least one target is `queued`/`pending_resume`; exit 2 when none is (report still printed). Hard failures before resolution raise `FirewallError` (exit 2) or `StaleEpochError` (exit 6) through the existing CLI mapping.

## Review resolutions (adversarial review by @agy-reviewer, APPROVE-WITH-CHANGES)

- **D1 — Fleet partial success: kept.** Exit 0 when ≥1 pi target is accepted and every non-pi Session is explicitly reported `{status: "rejected", code: "MODEL_SWITCH_UNSUPPORTED"}` (never silently skipped); exit 2 when 0 pi targets are accepted. Explicit `--to` non-pi remains a hard error (exit 2, nothing stored). A future `--strict` flag (fail-all if any non-pi target exists) is optional and out of scope here.
- **D2 — No-leader gate: leader required.** Self-declared `mode = 'orchestrator'` grants nothing. Agent switches of *other* Sessions/fleets require a live `project_leaders` lease + matching `--epoch`; `human:*` bypasses the gate (`_require_human_only`); an attested agent may self-switch without a leader.
- **D3 — Manual `/model` race: manual wins.** A user-caused `model_select` with a switch pending (none in flight) clears the pending desired model via `model cleared` and audits `model.manual_override` — the bus never overrides the owner's manual choice at next idle.
