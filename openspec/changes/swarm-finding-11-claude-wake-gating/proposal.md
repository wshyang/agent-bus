# Proposal

## Why

Swarm token audit finding #11 (`/tmp/swarm-findings-table.md`): Claude digest
turns are mostly cheap, but a minority spawn standalone full-context turns.
243 digest turns (20.1M "events" naive = 0.9% of Claude total): 148 piggybacked
on real prompts (marginal cost ≈ digest only), 34 standalone = 5.73M events
(median 140k/wake; true standalone share ≈0.25%). 219/243 were single
*unverified* messages. This is low priority (after #1/#2/#6) — worth a small
gating fix, not new infrastructure.

Today every non-low message can wake an idle Claude session:

- `adapters/claude/bin/bus_monitor.py:265-269`: spool `interrupt`/urgent
  records flush immediately; everything else coalesces 1.5s (`:25`) and flushes.
  Only `priority=low` is skipped (`:256`).
- `_flush` (`:167-219`) checks `listen_mode` via `whoami`, then drains with
  `inbox --unread-only --auto-ack-info` (`:181`) — no kind, priority, or trust
  filter. `fetch_inbox` excludes low only (`src/agent_bus/messaging.py:1926-1945`),
  and `--auto-ack-info` acks reply/notice on drain (`:1995-1996`), so gating
  *after* this drain would silently consume mail nobody saw.
- Dead branch: `:176` exempts urgent+`subagent-host` from `listen=off`, but
  `:178-179` then returns unconditionally when off — the exemption never fires.
- Trust already exists but is unused for waking: `trust_state`
  (`src/agent_bus/trust.py:304-388`) yields `trusted`/`project`/`attested`
  (PID-snapshot verified) vs `unverified` (default, `sender_verified != 1`) /
  `declined`; `format_coalesced_digest` (`src/agent_bus/firewall.py:450-469`)
  frames trusted/project with a nonce, everything else untrusted. The Stop
  hook (`adapters/claude/hooks/session-hook.py:111-121`) drains urgent-only
  and blocks the turn-end without any trust check.

## What Changes

- **One shared predicate**, `wake_eligible(msg) -> bool` in `firewall.py`
  (pure, unit-testable), over already-annotated `trust` (`messaging.py:2035`):
  eligible iff `trust.state` in {trusted, project, attested} **and**
  (`priority == "urgent"` or kind in {task.assign, task.cancel, handoff,
  blocker, decision.needed}). Never eligible alone: notice, reply, query,
  task.result, leader.changed (flap dedupe is #13), and any
  unverified/declined/first-contact sender regardless of kind or priority.
- **Peek before drain (core, additive).** `fetch_inbox(..., wake_only=True)`
  filters by the predicate *before* any mark/ack; `inbox --wake-only --no-mark`
  (`cli.py`) is a pure peek: ineligible mail stays `queued`, reply/notice are
  not auto-acked. Default `inbox` behaviour unchanged.
- **Monitor (`bus_monitor.py`).** `_session_state` also reads session
  `status` (hooks already heartbeat busy/idle, `session-hook.py:98-107`).
  `listen=off` is absolute — delete the dead `:176-179` branch, keep silent.
  Busy → existing drain unchanged (piggyback: marginal ≈ digest only; declined
  still excluded). Idle → peek `--wake-only` first; emit only if count > 0,
  then run the existing drain so deferred mail piggybacks on a real wake.
  Idle-suppressed flushes set a deferred flag re-checked on the 30s heartbeat
  tick, so mail arriving idle is delivered on the next busy turn, an eligible
  batch, or explicit `inbox`/`wait` — never dropped. Subagent-host queue-wake
  synthetic digest unchanged (task-equivalent) when listen is on.
- **Stop hook (`session-hook.py`).** Peek `--wake-only --urgent-only --no-mark`
  before `decision: block`: eligible → existing block with digest; ineligible
  (e.g. urgent unverified) → `{}`, turn ends, mail stays queued. SessionStart /
  UserPromptSubmit unchanged.
- **Unchanged:** low-skip, 1.5s coalesce, urgent-immediate while busy, 30s
  heartbeat, firewall framing/nonces, spool format, pi (#10) / agy (#12) adapters.

## Capabilities

### New Capabilities
- `claude-wake-gating`: idle Claude sessions are woken standalone only by
  verified urgent/task mail; everything else defers and piggybacks, loss-free.

### Modified Capabilities
- None. `--wake-only` is additive; default inbox, trust states, and digest
  framing are unchanged.

## Impact

- Code: `src/agent_bus/firewall.py` (predicate), `src/agent_bus/messaging.py`
  + `cli.py` (`wake_only` peek), `adapters/claude/bin/bus_monitor.py`,
  `adapters/claude/hooks/session-hook.py`. No schema/storage changes.
- Tests: predicate matrix (kind × priority × trust incl. declined/unverified
  urgent); `wake_only --no-mark` leaves queue/ack state untouched, eligible
  mail drains once. `tests/test_claude_monitor_rebind.py` seeds a normal
  *query* from unverified `pi:peer` and expects a push — update it to an
  eligible sender/kind (or busy piggyback) and add the inverse: idle unverified
  query/notice → no stdout, still queued, delivered once on the next
  busy/eligible flush. Stop-hook test: eligible urgent blocks, unverified
  urgent returns `{}`.
- Acceptance: recount on audit logs — zero standalone wakes from ineligible
  classes, piggyback share rises, queued-count conservation (no silent loss);
  expected saving bounded by the audit at ≤5.73M events historically (0.25%).
- Risk: notices/replies/task.results may sit unread until the next busy turn
  or eligible wake (intended deferral, visible via `inbox`). Attested (PID-verified
  but ungranted) senders can still wake with urgent/task mail — deliberate, so
  first-contact blockers are not silenced; framing stays untrusted without a grant.
- Out of scope: leader.changed flap dedupe (#13), pi/agy wake paths (#10/#12),
  trust-model/grant changes, heartbeat/coalesce tuning (finding #14: not waste).
