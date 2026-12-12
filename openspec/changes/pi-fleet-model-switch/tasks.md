# Tasks

## 1. Schema (v9/v10) and capability rule
- [x] 1.1 `sessions.desired_model`, `sessions.desired_model_gen`, `sessions.desired_model_failed_gen` in `SCHEMA_SQL` + guarded migration (`src/agent_bus/db.py`): version 9 if this lands first, else version 10 (`_migrate_v9_to_v10`) — `optional-sidecar-daemon-core` claims 9; guarded column checks either way. Re-register upsert preserves all three; alias-slot reclaim in `register_session` carries all three forward (precedent: `inherited_pack_id`).
- [x] 1.2 `MODEL_SWITCH_HARNESSES = {"pi"}`, `check_model_switch_target` raising `MODEL_SWITCH_UNSUPPORTED`/`MODEL_SWITCH_UNREACHABLE` (`src/agent_bus/firewall.py`); `thinking`-suffix parse helper shared by core validation docs and the pi adapter contract.

## 2. Messaging core and CLI
- [x] 2.1 `request_model_switch`: attestation (`caller_verified`), project scope, synchronous `<provider>/<model-id>` validation (`INVALID_MODEL` before any write), leader gate (agent other-target/fleet switches: live holder + `--epoch` via `get_leader_status`; `human:*` bypass via `_require_human_only`; attested self-switch exempt; `mode='orchestrator'` grants nothing), per-target sender-filter check, fleet/explicit resolution incl. self-inclusion, one-transaction desired write + spool append + `model.set_requested` audit, per-target result entries (`queued`/`pending_resume`/`rejected` + codes) (`src/agent_bus/messaging.py`).
- [x] 2.2 `confirm_model_applied` / `confirm_model_failed` / `confirm_model_cleared`: self-only + attested, generation match/stale/future (`MODEL_SWITCH_STALE`) semantics, `model` update + desired clear on apply, `desired_model_failed_gen` set on failure, `model.applied`/`model.failed`/`model.manual_override` audits.
- [x] 2.3 CLI `model set [--to] [--project] [--epoch] [--json]`, `model applied --generation`, `model failed --generation --reason`, `model cleared --generation`; exit codes 0/2/6 per spec (`src/agent_bus/cli.py`).
- [x] 2.4 `desired_model` bit in `agent-bus status` output when set (`src/agent_bus/watch.py`).

## 3. Pi adapter
- [x] 3.1 Spool `post_action: "set_model"` handling in `drainSpool` (before `scheduleDelivery`), `pendingModel` latest-generation-wins, idle/`agent_settled` apply via `ctx.modelRegistry.find` + `pi.setModel()` + optional `pi.setThinkingLevel()` (`adapters/pi/index.ts`).
- [x] 3.2 Confirmations: `model applied --model <ctx.model provider/id>` on success; `model failed --reason MODEL_NOT_FOUND|NO_AUTH` + UI notify on failure; mark the failed generation attempted in-memory (no `agent_settled` retry of the same generation).
- [x] 3.3 Reconcile from `whoami` on `session_start` and on `/bus-listen normal|all` toggle (skip when `desired_model_gen == desired_model_failed_gen`; compare `provider/id` and thinking level when `:thinking` present); register reports live `ctx.model` (`AGENT_BUS_MODEL` env only when `ctx.model` is null); `model_select` updates the bus tag unless a bus switch is in flight, and a user-caused `model_select` with a switch pending (none in flight) cancels it via `model cleared`.

## 4. Tests
- [x] 4.1 New `tests/test_model_switch.py`: explicit non-pi/subagent rejection (agy, opencode, claude, claude-headless) stores nothing; pi explicit + fleet desired/spool/audit writes; generation supersession; fleet mixed-project rejected entries; zero-pi fleet exit 2; `pending_resume` for listen-off/stopped pi; offline rejected; bare model id exits 2 `INVALID_MODEL` with no writes; explicit `--to @alias` to non-pi rejected.
- [x] 4.2 Authorization tests: stale/missing epoch under a leader; non-leader agent (incl. `mode='orchestrator'`) refused for other/fleet targets; attested self-switch without leader allowed; `human:*` bypasses leader gate (succeeds while agent holds lease, no epoch); unattested refused; blocked-sender target untouched; cross-project agent refused.
- [x] 4.3 Confirmation tests: self-only attested apply clears desired + sets `model`; stale generation no-op; other-session/human confirm refused; failed retains desired + audits reason; `cleared` clears desired + audits `manual_override`; future-generation confirm errors `MODEL_SWITCH_STALE`.
- [x] 4.4 Migration test (pre-change → new version; drop-column reopen pattern as in `test_compact_on_result.py`), re-register preserves desired state, alias-reclaim carries desired state forward, fresh-DB columns.
- [x] 4.5 Adapter static tests: `adapters/pi/index.ts` handles `set_model`, calls `setModel`, guards generation, reconciles on `session_start` and `/bus-listen` toggle, sends `model cleared` on manual `model_select`.
- [x] 4.6 CLI tests: `model set --to agy:…` exits 2 with `MODEL_SWITCH_UNSUPPORTED`; pi target exits 0 with report; fleet exits 0 with rejected entries.
- [x] 4.7 Full suite green: `python3 -m unittest discover -s tests -v` (incl. audit hygiene — no new imports/network/shell).

## 5. Docs
- [x] 5.1 `README.md` quick commands + `skills/agent-bus/SKILL.md` §5 extension (pi-only rule, codes, confirm commands are adapter-internal).
- [x] 5.2 `GLOSSARY.md` term for the model switch if the existing style warrants it.
