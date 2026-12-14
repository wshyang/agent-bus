# Grilling questions: 18 Decide managed applicability of git effects
Drafting half only. No recommendation, no weights. Line refs: CS = cleanroom/Agent-Bus-TypeScript-SPEC.md, CLI = cleanroom/CLI.md, O = src/agent_bus, SK = installed skill.

## 1. Facts
F1. Spec says managed v1 SHALL disable "landing, destructive cleanup, workspace reuse and unattended recovery at the shared service boundary, including generic dispatch paths" (CS:1291). Replacement is "newly isolated or approved validated pre-provisioned workspace; otherwise refuse dispatch" (CS:1291).
F2. Spec future profile (not v1): persist typed intent (repo, ref, expected old OID, approved new OID, gate, attempt), serialise effect authority independently of SQLite/daemon ownership across restart, expected-old ref CAS on supported destination refs only; "uncertain effects remain operator-blocked without re-execution" (CS:1290-1296 region; W12).
F3. "Destructive peer, worktree and build-output maintenance SHALL be unavailable in managed v1"; standalone maintenance opt-in, locally exclusive, target-scoped human authorisation, execution-time revalidation (CS:1324, scenario ~1331).
F4. CLI mode table: `worktree, wave landing, headless, cleanup, GC, other unsupported forms` = Refused in BOTH standalone and managed (CLI:27); "Worktree exit 7 has no enabled path". Standalone is also refused in the pilot, so the "both modes" problem is wider than managed alone.
F5. Pilot code has no worktree/wave/gc commands at all (inventory W1-W12 absent; cleanroom/src has none). Managed fence regex in cleanroom/src/service.ts:447 also blocks `claim|release-claim|fanout|cancel|swarm.|tasks.|lease.|leader.|model.` and `queue:` sends.
F6. Worktree create binds leases (CS:1228, O worktrees.py:159); wave fanout `--worktree-per-slice` needs fanout + lease; so every additive git op depends on the CP1 unfence of lease/fanout (issue 03: unfencing claim/leader/lease/swarm "needs real work", fanout/model low risk; issue 11: single-writer daemon, restart revokes leases, monotonic expiry).
F7. Inventory rows tagged `pending:Decide managed applicability of git effects`: W1, W2, W3, W5, W7?, W8, W9 (all marked "adopt; same pending"), W12, D9 (reap-peer managed gating) (research/union-feature-inventory.md:209-234; cross-cutting note 2 at :17). Rows D8 (daemon_requests) resolved by issue 12 (rejected; reap/prune become socket RPC verbs).
F8. Charting rules: every adopted row gets a scenario test in both modes (01 Q14); managed flags that cannot preserve semantics "fail explicitly and block rollout to dependent adapters" (CS:1395-1398 area); managed v1 is pull-only and "role claims, managed swarm progress, automatic admission, recovery and external effects SHALL each be enabled only after their own tests" (CS: bounded-execution requirement).
F9. Spec was narrowed from orig: landing = ff-only to exact verified OID, fresh approval for current tip or "documented authorized human exception"; `--force` reduced to unspecified "separately specified human policy" (CS:1228, 1235; research/spec-wave-coverage.md). Orig land `--force` bypasses REVIEW_PENDING and unmerged slices (O waves.py:466-479); orig worktree remove `--force` skips dirty probe (O worktrees.py:391).
F10. Orig git execution is plain `git -C` subprocess with timeout, run by the CLI process inside a DB transaction (O worktrees.py:62-66, waves.py:291,404). Orig daemon_requests path let sandboxed callers enqueue reap/prune only (O daemon.py:281-517).
F11. Clean-room credential kinds: operator, session, adapter are distinct; `trust project` and daemon start are Operator-only; spec says console/CLI identity does not inherit daemon/cleanup controls (CLI:1; CS:169). Human-only actions exist as a concept (Project grants "human-only", CS:986).
F12. Managed daemon runs unsandboxed and does identity checks; sandboxed callers reach it only via MCP/hook relay (issue 12). MCP exposes only status, inbox, send, ack (CLI table), so git effects have no MCP route today.
F13. Wave abandon, lease glob algebra, `lease release --force`, `worktree remove --merged-into` are spec-absent (spec-wave-coverage.md); they are inventory/spec-amendment items, not authorisation questions.

## 2. Design tree

### Round 1 (answerable now)

**Q1. Which git-effect classes run in managed mode at all?** Classes: R read-only (worktree list/inspect/conflicts, wave status); C additive create (worktree create, wave open, fanout per slice, integrate merges onto integration branch); L landing (ff of base); D destructive (worktree remove, integrate --cleanup, prune-worktree, prune-targets, gc, reap-peer kill).
- A. R+C+L+D all run in managed, L and D behind human authorisation (Q3). Matches orig breadth; requires amending CS:1291/1324; largest work (needs F2 machinery or a lighter variant).
- B. R+C run in managed; L and D standalone-only, refused in managed with explicit message. Amends CS:1291 only for "workspace creation"; L/D refusal tested in managed, behaviour tested in standalone.
- C. R only in managed; C, L, D standalone-only. Closest to spec text but "workspace reuse/dispatch refuse" still means worktrees unavailable to managed swarms; additive ops need no unfence work.
- D. R+C+L run in managed, only D (destructive removal, gc, reap) refused. Landing is the mainline workflow end; matches CS:1324 literally but contradicts CS:1291's landing disable.
Notes: all options leave the same set standalone-enabled (once the pilot "Refused" row, F4, is lifted by the git-plumbing checkpoint, ticket 15).

**Q2. How is the spec conflict (CS:1291/1324 vs 01 Q14) resolved?**
- A. Amend spec per checkpoint (01 Q15): OpenSpec change rewrites 1291/1324 to the Q1 outcome plus decision record in docs/adr/.
- B. Keep spec text; managed rows get a "refused in managed" scenario test instead of a behaviour test (reinterprets 01 Q14 "both modes" as "both modes behave per table").
- C. Mixed: keep the spec's managed refusal for D, amend only for what Q1 enables.
Notes: depends on Q1 (A/Q1=C needs no amendment; Q1=A needs the largest). Clean-room wins conflicts (01 Q3a) points at spec; 01 Q14/Q19 point at enablement.

**Q3. (Only if Q1 enables any of L or D in managed.) What is "human authorisation" in managed?**
- A. Operator credential on the command (existing distinct kind); no per-effect token. Simple; coarse: any operator-credentialed script passes.
- B. Per-effect approval bound to the exact target (typed intent: repo/ref/expected OID or worktree path+HEAD) minted by operator, consumed once at execution, revalidated then (parallels attestation, CS:93 "consumed once against the canonical operation").
- C. Interactive TTY confirmation by the human at the CLI in addition to operator credential (cannot run from MCP/relay/headless).
- D. Pre-registered operator policy (config listing allowed repos/base refs/auto-land) evaluated by the daemon; no per-effect prompt. Spec says "no unattended recovery", so this leans toward stored standing approval.
Notes: B matches CS:1324 "target-scoped ... execution-time revalidation" and CS:1235 "fresh approval for current tip"; A is lowest cost; C/D trade audit trail for ergonomics.

**Q4. Where does the git subprocess run in managed mode?** (If Q1 enables any C/L/D.)
- A. Inside the daemon, in the serialised single-writer transaction (like all workflow ops, issue 11); blocks the executor during git; daemon is unsandboxed.
- B. In the daemon on a separate bounded executor, with DB intent row before and outcome row after (two-phase); needs reconciliation (Q5).
- C. In the calling CLI process (orig style, F10), daemon only records outcome; sandboxed/MCP callers cannot do it (needs excludedCommands); daemon cannot serialise against restart.
Notes: CS: "dedicated bounded database executor ... keeps maintenance off listener loops"; "do not assume a child stopped because its daemon died" (CS:1291 scenario) bears on A/B.

**Q5. (If Q4 = A or B, or any L enabled.) Crash and reconciliation model for effects.**
- A. Full F2 model: persisted typed intent + expected-old-OID ref CAS; uncertain outcomes become operator-blocked, never re-executed.
- B. Light model: git commands are idempotent-by-construction (CAS via `git update-ref old new`, `worktree add` fails if exists); on restart reconcile by inspecting repo state; no separate intent table.
- C. Orig model: git then DB commit in one flow, rollback best-effort, manual repair (spec scenario "Git fails after preparation" still required either way).
Notes: A is spec's own future profile, largest cost; B/C may under-satisfy "observed matching OID alone does not prove provenance".

**Q6. Meaning of `--force` / human exception (orig land --force, remove --force, remove --merged-into).**
- A. Dropped entirely (CS:149 "do not remove a dirty or unmerged worktree"); only ff-only with fresh approval; no override in either mode.
- B. Allowed as an explicit operator-authorised exception, standalone only.
- C. Allowed in both modes via the same Q3 mechanism, recorded in audit.
Notes: orig-wins applies only to P5/P6/P7/P9, so this is clean-room-wins territory; spec leaves "human policy" undefined.

### Round 2 (depends on Q1)
**Q7. (If Q1 ≠ C.) Unfence scope for additive ops.** Worktree create needs lease; wave fanout needs fanout/swarm/tasks (F6). Options: A. unfence lease/fanout/swarm in managed wholesale (follows CP1 unfence ticket); B. unfence only the minimal subset (lease acquire/release for worktree binding) and keep swarm/tasks fenced, so wave ops stay standalone; C. wait for CP1 and make Q1 outcome conditional on it. Dependency: Q1 = A/B/D; cross-ref issues 03, 11.
**Q8. (If Q1 = A or D.) Landing preconditions in managed.** A. ff-only + exact verified OID + fresh approval for current tip (spec). B. same plus the verifier gate must be recorded in the ledger (managed swarm needed). C. same as A without ledger dependency, approval from operator only. Dependency: Q3, Q7.
**Q9. (If Q1 = A.) Destructive-maintenance subset.** Treat reap-peer/prune-targets (non-git process/file effects, D9-D11) as: A. same gate as git destructive (Q3); B. separate gate, process kills stay standalone; C. out of this ticket, decided with daemon-safety checkpoint. Notes: issue 12 made them socket RPC verbs; two-tick reap and leader-reap opt-ins already adopted (01 A2).
**Q10. (If Q1 = B/C.) Managed refusal behaviour.** A. explicit "not available in managed v1" at the service boundary with the same refusal for generic dispatch paths; B. also surfaced in per-host capability matrix (CS bounded-execution requirement) and blocks dependent adapters from advertising it; C. a hybrid where managed read-only works and mutating verbs refuse. Dependency: Q1 outcome.

### Round 3 (depends on Q2-Q5)
**Q11. Proof shape per row.** If Q1=A: dual-mode scenario test per row incl. fault injection (kill daemon mid-effect, paused helper outliving owner CS:1291 scenario); if Q1=B/C/D: managed refusal test for refused rows plus standalone behaviour test; fixture repos shared with ticket 15's exit check. Options: A. one scenario matrix identical across modes (refused rows assert refusal); B. split suites per mode; C. defer fixtures to ticket 15 and only fix authorisation/refusal assertions here.
**Q12. Audit.** If Q3 ≠ A: what is recorded per authorised effect (approver, target OID/path, outcome, forced flag as in O worktrees.py:430-439). Options: A. audit event only; B. audit + approval record row consumed once; C. both plus visible in status/console read-only view (CS:589).

## 3. Term conflicts and proposals
- GLOSSARY "Sidecar Daemon" (GLOSSARY.md:103) describes orig `daemon_requests`/serverless; issue 12 already added Managed Daemon. Git effects need "who runs git" wording: any option for Q4 must say Managed Daemon vs Sidecar Daemon.
- "human" (O) vs "Operator" (clean-room credential kind): proposal to define **Operator Approval** (human authorisation of one named effect) and to state it is not the same as `human:*` sender bypass of filters (GLOSSARY.md:99).
- New term proposals: **Git Effect** (a mutation of repo refs/worktrees by the bus), **Effect Intent** (typed record, only if Q5=A), **Landing Approval** (fresh, tip-bound). "Worktree Workspace" and "Wave" (GLOSSARY.md:54,119) unchanged; glossary says "bus does git plumbing only", consistent with CS:1235 "never run builds/tests".

## 4. Out of scope for this ticket (belongs elsewhere)
- Lease glob overlap algebra, wave abandon semantics, `lease release --force`, `worktree remove --merged-into`: spec-absent features (F13); go to ticket 15 / 23 and spec amendment.
- Headless (requeue-on-kill, permissions) and handoff-task: ticket 15 scope; not git effects authorisation.
- Fixture-repo scenarios and exit criteria: ticket 15 (blocked by 18).
- CP1 unfence design itself (leases, generations): settled in 11; only its sequencing is a Q7 input.
- Rollout of the future external-effect profile beyond what Q5 picks; cutover.
