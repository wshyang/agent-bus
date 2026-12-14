# Proposal: swarm-finding-01-subagent-return-caps

## Why

Finding #1 of the 2026-12-13 pi/claude/agy token-spend audit (`/tmp/swarm-findings-table.md`):
pi `subagent` tool results are dumped verbatim into the parent context. Measured over
1,306 captured results: median 593KB, mean 876KB, total 1.12GB, max 36MB. Because 94-96%
of swarm events are cacheRead, every later parent turn re-reads that resident text
(~280M resident tokens, re-billed as quota pressure and latency on every turn), and the
longer the parent lives the worse it gets.

The existing caps barely help. The extension at `~/.pi/agent/extensions/subagent/index.ts`
*outside this repo* caps single/chain content at pi's `truncateHead` default
(`DEFAULT_MAX_BYTES = 50 * 1024`, index.ts:234 `truncateModelOutput`) and parallel output
at `PER_TASK_OUTPUT_CAP = 50 * 1024` per task (index.ts:41, 223) — so 8 parallel tasks
still return ~400KB, and both caps are 6-12x the bus's own limits
(`INLINE_LIMIT_BYTES = 4096`, `TASK_RESULT_LIMIT_BYTES = 8192`,
`src/agent_bus/__init__.py:5-6`, enforced in `src/agent_bus/firewall.py:59-60,296-304`).
Worse, chain mode substitutes the *previous child's full final output* into the next
child's prompt (`{previous}`, index.ts:709-713, 755) with no cap at all, and
`details.results[].messages` retains every child's full transcript (index.ts:415-416, 887),
so session files and expanded views carry the whole fanout forever. The in-repo pi adapter
(`adapters/pi/index.ts`) registers no `tool_result` hook for `subagent`, so nothing in
this repo trims a return before it lands in parent context.

## What Changes

- Parent-visible `subagent` content is capped at **8KB** (`TASK_RESULT_LIMIT_BYTES`
  parity): a structured verdict only — agent, status, the return-contract block
  (STATUS/CHANGE/TASKS/FILES/EVIDENCE/RISKS/NEXT, <= ~8KB total), and an artifact path.
  Overflow is cut at a line boundary with an explicit
  `[truncated: N bytes omitted, full output at <path>]` notice.
- Full child output (final text, failure evidence, usage) is written once to a per-spawn
  artifact file under the bus root (`/tmp/agent-bus-$UID/artifacts/subagent/<id>.md`,
  mode 0600, following the extension's existing temp-prompt-file pattern), instead of
  being re-sent every parent turn. The parent reads it on demand via the `read` tool.
- Parallel mode: the 8KB cap applies to the aggregate result, not per task
  (today: 50KB x up to 8 tasks). Each task contributes its verdict block; per-task
  artifacts carry the detail.
- `details.results` no longer embeds full `messages` transcripts for completed children;
  it carries status, usage, `errorMessage`/`stderr`[], artifact path, and the capped
  verdict. Rendering (collapsed/expanded) is unchanged in kind, sourcing from artifacts.
- Chain mode: `{previous}` expands to the child's *capped verdict + artifact path* only,
  never the full final output. A chain step that genuinely needs bulk input reads the
  artifact file itself.
- Defense in depth in-repo: `adapters/pi/index.ts` registers a `tool_result` hook for
  the `subagent` tool that enforces the same 8KB content cap even if the (out-of-repo)
  extension copy is unpatched, refusing/truncating with a notice rather than passing
  megabytes through. `firewall.py` limits are unchanged and remain the reference values.
- No change to how children are spawned (`--no-session` stays; that is finding #3,
  child-spend logging, tracked separately).

## Capabilities

### New Capabilities
- `subagent-return-caps`: hard cap on pi subagent returns entering parent context,
  artifact-backed full output, capped chain handoff, and payload-free tool details.

### Modified Capabilities
- None. Bus message limits (`firewall.py`, 4KB inline / 8KB `task.result`) already
  express the target sizes and do not change; this proposal aligns the in-harness
  `subagent` tool with the contract the bus already enforces cross-harness.

## Impact

- **Primary code is outside this repo:** `~/.pi/agent/extensions/subagent/index.ts`
  (`truncateModelOutput`, `truncateParallelOutput`, chain `{previous}` substitution,
  `details` payloads, `emitUpdate` streaming text). This change needs an explicit owner
  assignment covering that path; it cannot land from this repo alone — which is exactly
  why the in-repo adapter hook below is a hard requirement, not an optional extra.
- In-repo: `adapters/pi/index.ts` (`tool_result` hook for `subagent`), artifact path
  convention under the bus root (shared helper with future `stage-artifact` use),
  tests asserting a >8KB child return enters parent context at <=8KB + artifact path,
  and a parallel-mode aggregate-cap test. No `firewall.py`, schema, or CLI changes.
- Risk: a parent that genuinely needed bulk child text inline must now read the artifact
  file (one extra, targeted `read` instead of every-turn re-reads — the point of the
  change). Truncation must never cut the return-contract block mid-line; cap + notice
  keeps failures loud, never silent.
- Expected effect (audit estimate): parent-context resident tokens from subagent returns
  drop by ~98% (593KB median -> <=8KB); the savings compound per subsequent parent turn.
- Out of scope: child-spend logging / dropping `--no-session` (finding #3, same
  extension, separate change); per-child lifetime budgets (finding #2); model tiering
  for children (finding #5); claude/agy spawner return caps (their returns already route
  through bus `task.result` <=8KB, finding #15); changing pi's `DEFAULT_MAX_BYTES`
  globally; parent-session compaction policy (finding #6, `compact-on-result` exists).
