# Design: swarm-observability-and-hygiene (Ponytail)

Planning-only. Every fact below was verified against `main @ bde8a45` in the
source tree; line references are to that base.

## Context (verified facts)

- `register_session` (`src/agent_bus/messaging.py:253`) resolves `eff_cwd`
  (`:290`, `cwd` arg or `Path.cwd()`), derives the project via
  `detect_project(eff_cwd)` (`src/agent_bus/paths.py:148`, `_global` when no git
  root), stores the session, and returns the row dict (`out`, plus conditional
  `resume_brief`). There is no warnings channel today.
- `detect_repo_root(cwd)` already exists (`paths.py:136`, via
  `_resolve_git_common_dir` + `git rev-parse --show-toplevel`) and returns the
  canonical main-repo root across linked worktrees, or `None`.
- `list_peers` (`messaging.py:787`) default already excludes
  `status = 'offline'` and `role = 'subagent'`; `peers --all`
  (`include_offline=True`) restores both. The peers CLI already prints
  `model=<model>` per row when set (`cli.py` peers handler).
- `analyze_stalls` (`src/agent_bus/monitor.py:53`) runs 5 checks. Its session set
  excludes `offline`/`stopped` **but includes `role=subagent`**. Check #3
  `UNACKED_DELIVERY` fires only when the recipient is in that live set — a
  `stopped` recipient (AAI3 Reviewer B, F1) is structurally invisible to it.
  Findings are dicts `{code, severity, project, fingerprint, summary,
  unstick_target, evidence}`; `emit_stall_nudges` dedupes by fingerprint+cooldown.
  `DEFAULT_STALL_ACK_THRESHOLD = 300` (`src/agent_bus/__init__.py:20`).
- `sessions.model` exists; `register --model` exists (`cli.py:224`) with
  `validate_model(..., allow_wildcard=False)`. Adapter model sources at base:
  pi `AGENT_BUS_MODEL` env only (`adapters/pi/index.ts` register block, but the
  handler already receives `ctx` — it uses `ctx.cwd`); claude monitor env
  (`adapters/claude/bin/bus_monitor.py:151`) and claude hook registers with **no**
  `--model` at all (`adapters/claude/hooks/session-hook.py:82`); agy env only
  (`adapters/agy/hooks/bus-hook.py:80`; payload keys used are
  `isSubagent`/`parentConversationId`/`conversationId`/`cwd` — no model field);
  opencode env only (`adapters/opencode/index.js:316`).
- `session_health` (`db.py:330`) has `transcript_last_chg`, `stalled_since`,
  error counters — written only by the daemon probe (`src/agent_bus/health.py`),
  hence 0 rows whenever the daemon is off. `heartbeat_session`
  (`messaging.py:565`) updates `last_seen` (+status/worktree) only. Turn-end
  events exist for pi (`agent_settled`), claude (Stop hook), opencode
  (`session.idle`) — but no verified per-turn event for agy.
- `swarm_runs` has a unique active-per-project index (`db.py:216`);
  `swarm_tasks.state` CHECK includes `pending` (`db.py:219`). Board posts are
  `messages` rows with `visibility='board'` (default kind `notice`,
  `post_board_message` `messaging.py:862`) with `subject`/`body` text columns.
- `deregister_session` sets `listen_mode='off'` for stopped/offline rows, so the
  F7 census rows ("offline listen=off") are exactly the rows default `peers`
  already hides.

## Decisions

### 1. Register cwd warnings — computed, non-blocking, not persisted (F1)
New helper in `messaging.py` used by `register_session` after the upsert (peer
query excludes self), returning warning strings with stable code prefixes:

- `cwd_unreadable:<eff_cwd>` — `eff_cwd` is not a directory or lacks
  `R_OK|X_OK`. Short-circuits the other checks (avoid noise on a dead path).
- `cwd_no_git_root:<eff_cwd>` — `detect_repo_root(eff_cwd) is None`. This is the
  Reviewer B case (launched from `~/Downloads` with an explicit `--project`).
- `cwd_differs_from_peers:<peer_session>@<peer_root_or_cwd>` — a live peer
  (`status NOT IN ('offline','stopped')`, same project, newest `last_seen`
  first, examined up to 20) whose repo root differs from this cwd's root
  (both-`None` counts as differing only when raw cwds differ). One warning max,
  naming the first mismatching peer. **Subprocess budget (hook timeouts):**
  peer cwds are deduplicated before any `detect_repo_root` call;
  `peer.cwd == eff_cwd` is an instant match with zero subprocesses; at most
  **5 distinct** peer `detect_repo_root` calls are made (plus one for `eff_cwd`,
  computed once and reused). `_git_stdout` already fails open with a 2s timeout
  (`paths.py:109-123`); a peer whose root cannot be resolved within budget is
  skipped as no-evidence, never blocking `register`.

Contract: registration **always succeeds**; `out["warnings"]` is added only when
non-empty (conditional key, `resume_brief` precedent); CLI `register` prints one
`warning: ...` line per warning to **stderr**; `--json` carries the key via the
record dict. No audit row, no column (warnings are registration-moment facts;
recomputing later would need the same helper anyway).

Honest surface limit: hook-launched registrations whose adapter ignores stderr
(agy hook) surface warnings only where the adapter parses the register JSON
(claude hook uses `--json`). Accepted — the alternative (persisting warnings as
rows) is new schema for a launch-time signal.

### 2. Monitor check #6 — `STOPPED_UNACKED_TASK` (F1)
One SQL scan in `analyze_stalls`, disjoint from check #3 by construction:

```sql
SELECT m.id, m.resolved_to, m.from_session, m.delivered_at, m.created_at,
       m.subject, s.status
FROM messages m JOIN sessions s ON s.session_id = m.resolved_to
WHERE m.project = ? AND m.kind = 'task.assign'
  AND m.state IN ('queued', 'delivered')
  AND m.priority != 'low'
  AND (? - COALESCE(m.delivered_at, m.created_at)) >= ?   -- ack_threshold, reused
  AND s.status IN ('stopped','offline')
```

Finding: `severity='high'`, fingerprint `[message_id, session_id]`, summary
names session, status, assigner and age ("… holds unacked task.assign <id>
from <assigner> for <age>s"), evidence `{session_id, status, message_id,
assigner, waiting_since}` where `waiting_since = COALESCE(delivered_at,
created_at)`. `unstick_target = live_master`, falling back to the assigner
(`from_session`) when the assigner is live, else `None` — so the no-leader
(F3) case still names an actionable target. `queued` is **included**: direct
assigns resolve their recipient at send time, so a reviewer that crashes
before its hook ever fetches the inbox leaves the assign `queued` forever —
exactly the invisible case this check exists for. `orphaned` stays excluded
(recipient already given up); `claimed` is impossible for stopped/offline
rows (deregister resets claims). Existing fingerprint/cooldown nudge
machinery applies unchanged — no new delivery path.

### 3. Noise filtering — peers already satisfied; monitor drops subagents (F7)
- **Peers: no behavior change.** Verified default already hides offline +
  subagent; `--all` shows everything. This change only pins that contract with
  tests and documents it. Stopped (resumable) peers stay visible by default —
  they are the F1 visibility surface, not noise.
- **Monitor:** the `sessions` set gains `AND role != 'subagent'`. Subagent
  registrations are ephemeral task-local rows; counting them as busy/eligible
  evidence suppresses `ALL_IDLE_OPEN_WORK` and can claim queue eligibility.
  Online `listen=off` **peers are retained**: an offline `listen=off` row is
  already excluded by status, and a live listen-off peer may still own
  `swarm_tasks` — that reading of the brief ("offline listen=off") is the
  superset already implemented for peers and now made consistent for monitor.

### 4. Monitor check #7 — `SWARM_LEDGER_DRIFT` (F2)
When the active run exists and has ≥1 task, **all** in state `pending`, and a
board post in the project with `created_at >= run.created_at` has `LANDED` or
`VERIFIED` as a substring of `upper(subject)` or `upper(body)` (`instr(...)>0`,
no LIKE wildcards, no verb parsing):

- `severity='medium'`, fingerprint `[run_id]`, `unstick_target = live_master`,
  evidence `{run_id, pending_task_count, board_message_ids}` (ids capped at 5).
- Warning-only: it never transitions tasks. False positives (a post merely
  quoting "LANDED") are acceptable for a warning; false negatives (tasks updated
  partially) are the operator's cue the ledger is alive.
- Scope is the single active run per project (unique index), posts bounded below
  by `run.created_at` so pre-run board history cannot fire it.

### 5. Model reporting — cheapest verified source per adapter (F8)
`sessions.model` + `register --model` + `validate_model` already exist; no
schema work. Per adapter at base → planned:

| Adapter | Verified source at bde8a45 | Planned |
|---|---|---|
| pi | `AGENT_BUS_MODEL` env; handler already has `ctx` (`ctx.cwd` used) | Prefer live `ctx.model` as `<provider>/<id>` when non-null, else env. No API calls. |
| claude monitor | env (`bus_monitor.py:151`) | Unchanged (env). |
| claude hook | **no `--model` passed** (`session-hook.py:82`) | Add env parity; opportunistically pass `payload["model"]` when it is a non-empty string (absent on pinned versions → env). |
| agy hook | env (`bus-hook.py:80`); payload has no known model key | Env only; document. No payload guessing. |
| opencode | env (`index.js:316`) | Env only; fetching via client API at register is not cheap — rejected. |

Visibility: peers text already prints `model=` (pin with a test). Monitor: the
CLI handler (not `analyze_stalls`, whose list return shape is load-bearing for
daemon/notify callers) adds one aggregate computation scoped to the **live
non-subagent** set (same population as `analyze_stalls`'s evidence set, and
computed after `analyze_stalls` has run `reap_stale`, so offline/stopped/
subagent rows never pollute the picture):
`SELECT harness, model, COUNT(*) FROM sessions WHERE project=? AND model IS NOT NULL AND status NOT IN ('offline','stopped') AND role != 'subagent' GROUP BY 1,2` —
rendered as a `models: <harness>=<model>,...` text line and an additive
`"model_diversity"` JSON key, both omitted when empty. Mid-session model changes
keep flowing through the existing `listen --model` update path.

Model-string safety (verified by execution against `validate_model`):
`identity.MODEL_RE = ^[A-Za-z0-9._:/-]{1,128}$` **accepts** real multi-segment
ids such as `openrouter/meta/muse-ember-1.1:free`, but raises `ValueError`
above 128 chars or on invalid characters — and `register_session` propagates
that, which would break a hook-launched registration. Therefore every adapter
path that newly sources a live model (pi `ctx.model`, claude hook payload)
preflights `^[A-Za-z0-9._:/-]{1,128}$` client-side and **omits** `--model`
when it does not match; registration itself can never break on a weird model
string. (Pre-existing env paths are unchanged.)

Sequencing note: if `pi-fleet-model-switch` (uncommitted in the primary
checkout at proposal time) lands first, pi's live-model preference is already
satisfied there; this change then owns claude parity + monitor diversity only.

### 6. `last_turn_at` — explicitly deferred (F6)
Do not add the column in this change. Rationale:

- `session_health` rows exist only when the daemon probes (0 rows in the AAI3
  snapshot with the daemon off); a `last_turn_at` column would inherit the same
  emptiness unless **every** adapter writes it.
- Turn-end reporting is verified cheap only for pi/claude/opencode; agy has no
  verified per-turn hook at base. Partial coverage manufactures phantom-idle
  false positives for agy — the exact F6 symptom this was meant to cure.
- It would also force a schema bump that must sequence as v11 after
  `pi-fleet-model-switch` claims v10 — disproportionate for a conditional item.

Revisit trigger: agy exposes a turn-end hook (or all four adapters gain a
verified turn event). Then: `last_turn_at` on `session_health`, written via a
new optional `heartbeat --turn-at` (store-only, no status change), compared
against `last_seen` in the daemon probe. Until then, `transcript_last_chg`
(when the daemon runs) remains the last-activity signal and monitor is unchanged.

### 7. Protocol hygiene placement (P2)
Zero new tables/commands. Edits land in existing SKILL.md sections (verified
headings at base): §1 sprint-start (`trust project` once per sprint from a
human terminal; recurring passcode mismatches → check `AGENT_BUS_PASSCODE`
persistence across shells instead of per-result resets); §4 stall monitor
(claim leader + fresh checkpoint **before** `#roster`; `LANDED` requires an
`APPROVED-T2` message id or an explicit waiver post; keep `swarm_tasks` states
current as board verbs land or expect `SWARM_LEDGER_DRIFT`;
`STOPPED_UNACKED_TASK` = reassign or resume the named session); §5/§6 seams
(pin schema ownership in `#seams`; track branch-local shim stripping as a
named checklist/task item, no shim-debt table); waves (`--compact`/rotate
long-lived pi pools between waves).

## Risks / Trade-offs

- Cwd warnings computed with `git rev-parse` subprocesses (existing
  `detect_repo_root` pattern): bounded to register-time, peer scan capped at 20.
  Hook adapters that drop stderr lose the text surface (JSON still carries it).
- `SWARM_LEDGER_DRIFT` substring matching can false-positive on quoted verbs —
  accepted for a warning; it never mutates state.
- Excluding subagents from monitor evidence means a genuinely stuck subagent
  host surfaces only via its parent peer — accepted (subagents are not
  coordinable endpoints).
- Model strings are self-reported (existing trust model); `validate_model`
  bounds shape only. `peers`/`monitor` diversity is visibility, not attestation.
