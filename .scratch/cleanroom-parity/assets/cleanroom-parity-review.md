# Clean-room parity review (claude:06f22ff3, 2026-12-14)
Independent check of /tmp/cleanroom-parity-gaps.md against ~/Downloads/agent-bus/cleanroom source.
Tests: `npm test` 39/39 pass on macOS Node 24 (outside sandbox; all fail inside a seatbelt sandbox, env-only).

## 1. Verification of the assessment
### B4 bugs: 2 of 5 misclassified, 2 overstated
- work.ts:15 overlap(): BOTH examples wrong. 'a?c' is rejected by the resource regex /^[\w*:./-]{1,160}$/ (work.ts:194), so '?' never reaches overlap. '*foo' vs 'bar*' DO overlap ('barfoo'), so that is a true positive. Real behavior: literal prefix before first '*' is compared, so it is conservative. No false negatives are possible (an overlap needs compatible literal prefixes). False positives only: suffix ignored ('src/*.ts' vs 'src/*.md'), '*' crosses '/'. Severity LOW (spurious lease conflict, never a missed one). Fix optional: port orig leases.py _segment_overlap.
- service.ts:425 hint truncate: ORDER CLAIM WRONG. truncate happens before append; row removal (:429) after append, per row. Real effect: when the file is >65000B, older unread hints are dropped; the current one survives. Hints are advisory (spec: "signal an authorized durable reread"), DB is truth. Also: no in-repo consumer reads <root>/hints at all (only storage allowlist + writer). LOW. Either wire a reader or remove the path.
- work.ts:315 deps DFS: NOT A BUG. Every edit is checked, so the graph stays acyclic; any new cycle must pass through ref, and visit() rejects reaching ref. The global seen set only prunes. Close it.
- observation.ts:62 seen.clear() at 2048: VALID, LOW. Resets the anti-replay seq floor for every adapter at once. Use LRU eviction / per-key retain.
- mcp.ts:92 op default "read": NOT A BUG. send/ack shapes require op; only inbox/status default, and reads are not receipted (service.ts:500 `if (write)`).

### B1/B3 corrections
- B1 understated: wave/worktree/headless/gc/handoff-task/daemon.stop are not "refused"; they are ABSENT from commands.ts forms. Worse: service.ts:447 regex-disables claim|release-claim|fanout|cancel|swarm.|tasks.|lease.|leader.|model. and queue: sends in MANAGED mode, so the production mode cannot coordinate at all. This is the #1 gap.
- B3 model: model.applied/failed/cleared ARE parsed (commands.ts:69-71) but have NO handler (fall to "unsupported profile", work.ts:383). So it is a dead CLI surface, worse than "desired-only".
- B3 status=monitor=escalations: confirmed (service.ts:224-226 one case).
- B3 context: confirmed 8192B blob, id=hash(kind+body). Identical body from a second author dedupes to the first author's record (attribution first-wins).
- B2: confirmed (evidence/result.json versions_verified:[], legacy_observed:false, rollout:hold). Decoders do target real transcript fields (claude isApiErrorMessage etc.) but are unverified vs installed hosts.

### Missing gaps
- G1 `wait` is a 250ms inbox poll loop (bin/bus.ts:101-118), not push. Timeout returns code 1, which COLLIDES with "local service unavailable" (common.ts:98). Fold into A3/A4.
- G2 quota.pause/resume take no args (no --resume-after/--requeue-claimed/--reason).
- G3 no handoff-task, no worktree conflicts, no wave.

## 2. Verdict per gap (effort S/M/L, risk L/M/H)
- A1 ADAPT: keep tokens, add SO_PEERCRED/SO_PEERPIDFD via spawn-helper at accept, bound to principal pid+start. M/M.
- A2 SPLIT: ADOPT two-tick reap with pid+start reverify, and runtime_hash drift (S). REJECT daemon_requests table (socket replaces it; decision record). launchd print-only OK. M/M.
- A3 ADOPT distinct wait-timeout code (124, or a reserved class; spec amend). Fixes G1 collision. S/L.
- A4 ADAPT: DB stays truth; managed mode = socket push/subscribe replacing 250ms poll; standalone keeps the hint file. REJECT durable byte cursor (record). M/M.
- A5 REJECT polyglot launcher/Python fallback; accept zod. Record. -/L.
- A6 REJECT curses pixel parity; deliver a real view under B3. -/L.
- A7 REJECT bypassPermissions default (keep safe default). Record.
- A8 KEEP copy (hardlink was orig bug). Add 0400 + --fork under B3.
- B1 ADOPT in 2 steps: (a) unfence managed workflow (daemon is single writer, so it is easier, not harder) M/H; (b) worktrees+waves+exit 7, gc, headless (safe default), handoff-task L/H.
- B2 ADOPT: real-host profiles from captured installed-version transcripts. L/H, gates rollout.
- B3 ADAPT: model.applied/failed/cleared handlers S; split status/monitor/escalations S; MCP tool expansion S-M; file packs + --fork + stopped-resume M; TUI M.
- B4 FIX seen-map S, overlap DP S (optional), hint reader-or-remove S; CLOSE DFS + MCP-op.
- B5 ACCEPT pin; macOS shims stay dev-only.

## 3. Phased plan
- P0 quick wins (S, ~1-2d): A3/G1 exit code, model.* handlers, status split, seen LRU, overlap DP, hint decision, decision records A2-requests/A4-cursor/A5/A6/A7/A8. GATE: npm run check, a red-then-green test per item, rerun on pinned Linux x86-64 v24.22.3.
- P1 managed workflow (M/H): lift the service.ts:447 fence action by action; one shared scenario table run in BOTH modes. GATE: managed==standalone results, kill/restart fault-injection on claim/lease/leader epoch.
- P2 identity+daemon safety (A1, A2): GATE on Linux: fork+parent-exit, pid reuse, pidns pid=0 reject, SIGTERM->reverify->SIGKILL with pid-reuse abort.
- P3 delivery+surfaces (A4 push, MCP, packs, TUI, G2 quota args): GATE: latency budget vs 1500ms coalesce, no lost wake under crash (extend existing "committed hint survives crash" test).
- P4 git plumbing (B1b): worktree/wave/land/exit 7, gc, headless, handoff. GATE: fixture repos covering dirty/unmerged refusal, SLICE_OVERLAP, ff-only land.
- P5 real hosts (B2): GATE: evidence/result.json populated with installed versions, legacy_observed:true, rollout hold->canary.
- Dependencies: P1 before P4 (waves need leases/leader in managed); P2 before P4 headless; A4 push needs P1 managed subscriptions.
