# Proposal

## Why

Swarm token audit finding #6 (`/tmp/swarm-findings-table.md`, 2026-12-13): orchestrator
Sessions never reset. Median swarm Session is 389 turns at ~70k context/turn; the worst is
8,266 turns carrying 486MB of raw tool results ($168.87), with only 1 native compaction
against 1,121 `compress` calls. Context length × turns is the multiplier: 4.49B events from
only ~45k turns.

The shipped compaction work cannot fire for the Session that needs it most. `compact-on-result`
and per-Session `auto_compact` both trigger only when a Session *sends* `task.result`
(`reply_message` appends `post_action: compact` to the replier's own spool; pi
`requestCompact`/`runPendingCompact` in `adapters/pi/index.ts`). A worker does that per task;
an orchestrator (Project Master) chiefly sends `task.assign`/fanout and receives results, so
its trigger almost never fires. No trigger anywhere is size-based. `GLOSSARY.md` has no
compaction term at all — the mechanism is unnamed in the project vocabulary.

Restarting is not a safe default mid-wave: a bus Session's identity, spool, claims, and
leases are bound to the live Session. Compaction shrinks context in place and preserves all
of that, which is why this extends the existing mechanism instead of adding a reset path.

## What Changes

- **Threshold trigger (pi adapter, adapter-local):** when a Session's context reaches a
  configured threshold and the Session settles idle (`agent_settled`, no pending messages),
  the adapter sets the existing `pendingCompact` flag and compacts through the existing
  `runPendingCompact` / `ctx.compact` path, under its existing `isIdle()` /
  `hasPendingMessages()` guards (`adapters/pi/index.ts:209-226,501-508`).
- **Counter source (design verifies):** prefer pi-reported context usage if
  `ExtensionContext` exposes it at apply time; otherwise count turns and tool-result bytes
  since the last compaction from events the adapter already observes. No new pi API surface
  is assumed beyond what the design.md verification confirms.
- **Configuration:** `AGENT_BUS_COMPACT_THRESHOLD` env at startup (mirroring
  `AGENT_BUS_AUTO_COMPACT`, `adapters/pi/index.ts:475-477`) and
  `/bus-compact threshold <tokens|off>` to show/set it live (extending the existing
  `/bus-compact [on|off]` command, `adapters/pi/index.ts:723`). `0`/`off` disables; the
  feature is opt-in, recommended for orchestrator-mode Sessions. Suggested starting
  threshold: ~80k tokens (audit recommendation). Defaults are fixed in design.md.
- **Cooldown:** at most one threshold-triggered compaction until usage falls back below the
  threshold (minimum turns between compactions), so a Session hovering at the threshold does
  not re-compact on every settled turn.
- **One pending slot:** size-based compaction ORs into the same `pendingCompact` mechanism
  as `--compact` and `--auto-compact`; the counter resets after any compaction, however
  triggered. Existing per-task and per-Session semantics are unchanged.
- **Docs:** `GLOSSARY.md` gains a compaction term; `skills/agent-bus/SKILL.md` documents the
  threshold setting plus the operational companions the audit names — truncating bash output
  at the call site (`head -c`/jq/grep) and forking a fresh Session per phase/Wave with a
  Context Pack artifact handoff when no claimed work is held. That discipline complements,
  and does not duplicate, the `wave-operating-playbook` change.

## Capabilities

### New Capabilities
- `session-compact-hygiene`: opt-in, size-threshold-triggered self-compaction for long-lived
  Sessions, reusing `compact-on-result`'s idle-compact path without altering its contract
  (no new `post_action`, no firewall/schema change).

## Impact

- Modules: `adapters/pi/index.ts` only (counter, threshold check at `agent_settled`,
  `/bus-compact threshold`); docs in `GLOSSARY.md` and `skills/agent-bus/SKILL.md`.
  Bus-side regression coverage reuses `tests/test_compact_on_result.py` conventions.
- Storage: none. Configuration is adapter-local in v1; no `SCHEMA_VERSION` bump, no new
  CLI flags, no new message fields.
- Invariants unchanged: the bus never compacts another Session by size — a Session compacts
  only itself. `COMPACT_HARNESSES = {pi, opencode, claude-headless}` and the
  `COMPACT_UNSUPPORTED` gate stay as `compact-on-result` defined them.
- Risk: compaction is lossy; mid-wave detail can be dropped. Mitigated by opt-in default-off,
  idle-only execution, a high threshold, and the cooldown. Session identity, spool, claims,
  and leases survive compaction (unlike a restart).
- Out of scope: bus schema/CLI plumbing for the threshold; threshold parity for opencode and
  claude-headless (follow-on reusing their existing compact paths); interactive Claude Code
  and agy (no hook-driven compaction — playbook guidance only); automatic Session
  restart/fork in code; enforcing bash-output truncation in code.
