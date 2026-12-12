# Proposal

## Why

An orchestrator can currently only *tag* pi Sessions with a voluntary `--model` string at register time (`sessions.model`); there is no way to centrally change the **active** model (`/model`) of its pi fleet in the same project. pi is the one harness that exposes a live switch to extensions: `pi.setModel(model)` (resolved via `ctx.modelRegistry.find(provider, id)`, returns `false` when no auth is configured for the provider). Interactive Claude Code has no in-process model API (its adapter is an external monitor) and agy hooks can only inject text, so this capability is deliberately **pi-only**: every other harness is rejected with an error, never silently skipped.

## What Changes

- New master-scoped command `agent-bus model set <provider/model-id>[:thinking] [--to <session|@alias>] [--project <slug>] [--epoch N] [--json]`:
  - Explicit `--to` a non-pi Session (by id or `@alias`) or a pi `role=subagent` Session fails with `FirewallError("MODEL_SWITCH_UNSUPPORTED")` (exit 2) and stores nothing.
  - Fleet mode (no `--to`) targets every pi Session in the caller's project (including the caller itself if pi). Non-pi Sessions in the project are never silently ignored: each appears in the result as a rejected entry with code `MODEL_SWITCH_UNSUPPORTED`; the command exits 0 when at least one pi target was accepted and 2 when none was.
  - The model reference must be `<provider>/<model-id>[:thinking]`; a bare id is rejected synchronously with `INVALID_MODEL` (exit 2) before any write.
- Desired state is persisted per Session (`sessions.desired_model`, `sessions.desired_model_gen`, `sessions.desired_model_failed_gen`; schema v9 — or v10 if the in-flight `optional-sidecar-daemon-core` change lands first claiming v9, guarded either way) and a bus-generated spool record `{post_action: "set_model", model, generation}` wakes the live pi adapter — the same trusted channel `--compact` already uses. The model id is never taken from an untrusted message body.
- The pi adapter applies the switch only when idle (`agent_settled`, latest generation wins while busy), via `ctx.modelRegistry.find` + `pi.setModel()` (+ `pi.setThinkingLevel()` for a `:thinking` suffix). It confirms via new self-only commands `agent-bus model applied --generation N` / `agent-bus model failed --generation N --reason CODE`, which update `sessions.model` (the actual model) only on confirmed success. A manual `/model` by the local user cancels a pending switch (`agent-bus model cleared`, audited `model.manual_override`) — the owner is never overridden at next idle.
- Authorization: the caller must be PID-attested (`caller_verified`). `human:*` bypasses the leader gate entirely (owner outranks agent leaders). An agent switching *other* Sessions or the fleet must be the live project leader with a matching `--epoch` (`STALE_EPOCH`, exit 6); self-declared `mode = 'orchestrator'` grants nothing. An attested agent may self-switch without a leader. Per-target sender filters are honoured. Every request/apply/failure/manual-override is audited.

## Capabilities

### New Capabilities
- `pi-fleet-model-switch`: Orchestrator/leader-requested central switching of pi Sessions' active model, pi-only with fail-closed errors for every other harness.

## Impact

- Modules: `db.py` (migration, `SCHEMA_VERSION` 8 → 9 or 10 per landing order), `firewall.py` (`MODEL_SWITCH_HARNESSES = {"pi"}`, target check), `messaging.py` (`request_model_switch`, `confirm_model_applied`, `confirm_model_failed`, `confirm_model_cleared`), `cli.py` (`model set|applied|failed|cleared`), `watch.py` (desired-model bit in status), `adapters/pi/index.ts` (spool handler, idle apply, reconcile on `session_start` and `/bus-listen` toggle, actual-model reporting, manual-override cancel).
- Storage: `sessions.desired_model`, `sessions.desired_model_gen`, `sessions.desired_model_failed_gen`; no new message rows (spool records + audit events only).
- Security: model switching is spending authority — gated to attested leader/human callers (agent self-switch excepted), recipient sender-filters honoured, confirmations self-only. No new imports, network, or subprocesses (audit-hygiene invariants unchanged).
- Out of scope: opencode/claude-headless/claude/agy targets (error `MODEL_SWITCH_UNSUPPORTED`; a future change may widen the set), piggyback `--set-model` on `send`/`fanout`, changing pi's `defaultModel` for *new* sessions (`setModel` is session-scoped), cross-project fleets, compact-before-switch chaining, a `/bus-model` local command.
