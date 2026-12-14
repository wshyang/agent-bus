# Decision: 18 Decide managed applicability of git effects
Weighing half. Line refs: CS = cleanroom/Agent-Bus-TypeScript-SPEC.md, CLI = cleanroom/CLI.md.

## 1. Fact corrections
- F7 is wrong on tags. Rows actually tagged `pending:Decide managed applicability of git effects` are W1, W2, W3, W5, W12, D9 (inventory L209-211, 213, 220, 234). W7, W8, W9 carry plain "adopt" with no pending tag; D8 is tagged to ticket 12 (resolved), not 18. W7 needs no "?": it is plain adopt. W6, W10, W11 and D12/D15 are also untagged. All of them are still in this ticket's question in substance (landing = W8/W10, destructive = W3/D9/D12/D15, integrate = W7), so I decide them here; the follow-up inventory edit is to retag.
- F2/F3 line refs confirmed: CS:1291 (managed disables landing, destructive cleanup, workspace reuse, unattended recovery incl. generic dispatch; replacement = newly isolated or approved pre-provisioned workspace, else refuse dispatch) and CS:1324. CS:1291 therefore already permits creating a NEW isolated workspace in managed. The drafter's Q2 premise "CS:1291 conflicts with worktree availability" is only half true: it conflicts with landing and destructive cleanup, not with creation.
- F8 quote is right (CS:1396-1400): "external effects SHALL each be enabled only after their own tests"; managed flags that cannot preserve semantics fail explicitly and block dependent adapters.
- F4 confirmed (CLI:27 "worktree, wave landing, headless, cleanup, GC ... Refused" in both pilot modes), so the standalone enablement belongs to ticket 15; this ticket fixes only the managed policy and authorisation.
- F10/F6 confirmed: managed fence is `service.ts:447` regex; no git code exists in cleanroom/src.
- F9: CS:1228 is the "Isolated worktrees" requirement (removal rejects dirty/unmerged "unless the separately specified human policy applies"); CS:1235-1237 landing. Fine.
- Issue 12 says reap/prune opt-ins "become socket RPC verbs". That does not contradict CS:1324: the verb may exist at the service boundary and be refused in managed (see Q9).

## 2. Per-question tables and picks
Order: Q1, Q2, Q7, Q10, Q4, Q5, Q6, Q3, Q8, Q9, Q11, Q12.

### Q1. Which git-effect classes run in managed?
Added option E: R plus the additive "new isolated workspace" subset (worktree create, wave open, per-slice worktrees via fanout); integrate/land/remove/cleanup/gc/reap standalone-only.

| Option | Pros | Cons | Weight |
|---|---|---|---|
| A. R+C+L+D in managed behind authorisation | Max Q14 literalism | Contradicts CS:1291/1324 (clean-room wins, 01 Q3a); needs the whole F2 external-effect profile (typed intent, CAS, operator-blocked); biggest build; unattended recovery is explicitly out | 0.04 |
| B. R+C (incl. integrate) managed; L,D standalone | Closer to Q14 | Integrate leaves a merge mid-state on daemon death; recovery is "unattended recovery", fenced by CS:1291; needs reconciliation now | 0.17 |
| C. R only | Zero effect risk; literal CLI.md | Spec's own "newly isolated workspace" replacement unusable; managed swarms get no worktrees, defeating fanout-per-slice | 0.10 |
| D. R+C+L, only D refused | Landing is mainline end | Directly contradicts CS:1291 "landing" disable; fast-forwarding a base needs CAS profile | 0.04 |
| E. R + additive create subset managed; integrate, land, remove, gc, reap standalone-only, refused in managed | Matches spec text exactly (create is the sanctioned replacement; every refused class is named in CS:1291/1324); additive failure compensation is small (remove only dirs the bus created); no F2 machinery now; keeps adoption of create/fanout testable in both modes | Managed deployments cannot integrate or land through the bus in v1 (operator uses plain git, or a standalone root); managed worktree create depends on lease+fanout unfence (CP1) | 0.65 |

Pick: E. Deciding reason: spec is the clean-room contract and wins conflicts; E enables the maximum the spec allows without the unbuilt external-effect profile. Not OWNER-JUDGEMENT (binding rule), but note the product cost: managed v1 cannot land.

### Q2. Resolving the spec vs 01 Q14 conflict
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A. Amend CS:1291/1324 to enable more | Satisfies Q14 literally | Reverses a deliberate v1 cut; no evidence supports it; needs new safety design | 0.08 |
| B. Keep spec; "both modes" = each row has a scenario per mode, refused rows assert the refusal | No spec reversal; consistent with CLI mode table and matrix requirement (CS:1398) | Reads Q14 as "tested in both" not "works in both" | 0.30 |
| C. Keep spec's managed refusal for L/D; amend only for what E enables (state that create + wave open + slice worktrees are enabled, integrate refused) | Spec text already allows create; amend only to clarify the dependency and the refused list so tests have text to trace | One small OpenSpec delta | 0.62 |

Pick: C (B's test reading plus a clarifying delta). Reason: spec text covers E already; only the explicit command-by-mode matrix rows need adding. Q14 clarification: "both modes" counts a refusal scenario as the managed test for rows the spec disables. OWNER-JUDGEMENT (light): confirms owner accepts "refused in managed" as meeting Q14.

### Q7. Unfence scope for additive ops
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A. Unfence lease/fanout/swarm wholesale here | Complete | Duplicates CP1 (issue 03/11 already own it) | 0.10 |
| B. Minimal subset here (lease acquire/release only) | Smaller | Splits the unfence; wave fanout still needs fanout/swarm/tasks | 0.15 |
| C. Take CP1 as given; git-plumbing checkpoint sequenced after it; add no unfence work in this ticket | Matches route order (01 Q19); no duplication; managed create/fanout simply inherit CP1 gates | Git checkpoint cannot start until CP1 lands | 0.75 |

Pick: C. Evidence: 01 Q19 route order.

### Q10. Managed refusal behaviour
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A. Explicit refusal at the service boundary incl. generic dispatch paths | Spec-literal (CS:1291) | Alone, adapters may still advertise the verb | 0.25 |
| B. A + listed in command-by-mode and per-host capability matrices; dependent adapters blocked from advertising | Spec requires matrices and blocking (CS:1398-1399) | A little more doc/test | 0.65 |
| C. Read-only works, mutating refuse (hybrid) | Describes outcome | Not a mechanism; subsumed by E | 0.10 |

Pick: B. Refusal states "unavailable in managed v1", distinct from "bus unavailable"; no silent fallback to the CLI process running git (that would bypass the boundary).

### Q4. Where git runs in managed (create subset only)
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A. Inside the serialised writer transaction | Simple | Long git call blocks writer/executor; spec wants executor off listener loops | 0.10 |
| B. In the unsandboxed daemon on a separate bounded slot: lease reservation row first (daemon-verified identity), git run outside the DB transaction, outcome row after | Identity already verified in daemon (01 Q12); sandboxed callers need no write allow; failure compensation visible; restart revokes leases (issue 11) so half-state self-fences | Needs a bounded slot and a two-phase record | 0.65 |
| C. In the calling CLI process (orig style) | Closest to orig | Sandboxed/MCP callers cannot; daemon cannot fence it across restart; breaks the refusal boundary | 0.25 |

Pick: B. Reason: only B keeps authority in the identity-verifying daemon without blocking the writer.

### Q5. Crash and reconciliation (for E)
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A. Full F2: typed intent, expected-old-OID CAS, operator-blocked on uncertainty | Spec's future profile | Needed only for ref-moving effects (land/integrate), which E excludes; large | 0.10 |
| B. Light: reservation (lease) before, git `worktree add` fails if path exists, never touch pre-existing files, compensate only paths this attempt created; after daemon restart, leftover half-made path is reported and blocks reuse until the operator clears it | Meets "Git fails after preparation" scenario; no re-execution; no unattended removal | Leftover dir needs operator action | 0.72 |
| C. Orig: git then DB commit, best-effort rollback | Zero new code | Orphans on crash; spec scenario fails | 0.18 |

Pick: B. F2 stays the explicit future profile, required before any managed L/D/integrate (record in follow-ups).

### Q6. `--force` / human exception
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A. Drop entirely | Safest | Loses orig capability (land past REVIEW_PENDING, remove dirty); union parity says spec only "narrowed", CS:1228/1237 explicitly allow a human exception | 0.12 |
| B. Standalone only: operator-credentialed exception that names the exact target (OID for land, path+HEAD for remove), recorded in audit; never unmerged-slice bypass of the primary checkout; never in managed | Matches spec's "documented authorized human exception"; bounded blast radius | Some orig flexibility lost (blanket --force) | 0.68 |
| C. Both modes via same mechanism | Uniform | Contradicts CS:1291 in managed | 0.20 |

Pick: B. OWNER-JUDGEMENT: how much of orig `--force` to keep is a safety-versus-flexibility taste call; `--merged-into` is spec-absent and goes to ticket 15/23.

### Q3. Human authorisation (standalone only; moot in managed because L/D refused)
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A. Operator credential only | Cheap | Any operator script can mass-destroy; fails "target-scoped" (CS:1324) | 0.10 |
| B. Minted per-effect approval consumed once | Strongest audit | New store, expiry, second protocol; heavy for a standalone CLI | 0.18 |
| C. TTY confirmation | Clear human presence | Breaks headless/automation, not target-bound by itself | 0.12 |
| D. Operator credential plus target named on the command (expected OID / worktree path + HEAD), revalidated at execution, dry-run preview first | Satisfies "target-scoped human authorisation and execution-time revalidation" with no new store; dry-run fails safe (01 Q11) | Not tamper-proof against a malicious operator (acceptable: operator is trusted) | 0.60 |

Pick: D. OWNER-JUDGEMENT: confirms a lighter-than-token model is enough.

### Q8. Landing preconditions (standalone only)
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A. ff-only to exact verified OID, verifier approval for current tip required, exception per Q6 | Spec-literal (CS:1234-1237) | none | 0.70 |
| B. A plus ledger-gate in managed swarm | Stronger | Managed landing is off; adds dependency | 0.05 |
| C. Operator approval only | Simple | Drops the verifier gate | 0.25 |

Pick: A. Bus never runs builds/tests; "approval" is the recorded verifier approval for the current tip OID; moved tip invalidates it.

### Q9. Destructive-maintenance subset (reap-peer, prune-targets, gc)
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A. Same rule as git destructive: refused in managed, standalone opt-in with Q3-D authorisation, two-tick reap, leader opt-ins | One rule; same CS:1324 sentence names peer, worktree and build-output together | none | 0.72 |
| B. Process kills separate, allowed in managed | Managed hung-worker cleanup | Contradicts CS:1324 "destructive peer ... unavailable" | 0.08 |
| C. Defer to daemon-safety checkpoint | Avoids duplication | Leaves this ticket's D9 tag open | 0.20 |

Pick: A. Read-only previews (dry-run, health reporting) stay enabled in managed.

### Q11. Proof shape
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A. One scenario matrix, same rows both modes; refused rows assert refusal; fault injection on create (git fail after prep, kill daemon mid-create, pre-existing path) | Meets Q14 and CS:1398; fixtures shared with 15 | Needs fixture repos early | 0.70 |
| B. Split suites per mode | Clear | Drifts, duplicates | 0.10 |
| C. Defer fixtures to 15, fix only refusal/authorisation assertions here | Light | 15 then re-derives rows | 0.20 |

Pick: A.

### Q12. Audit (standalone effects)
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A. Audit event per authorised effect: actor, target, outcome, exception flag (orig recorded forced flag) | Matches CS:1331 "audit states why" | No consume record (not needed under Q3-D) | 0.60 |
| B. A plus consumed approval row | Needs Q3-B | Moot | 0.05 |
| C. A plus console/status view | Visibility | Belongs to the console/TUI tickets | 0.35 |

Pick: A; view deferred to console ticket.

## 3. Answer draft
- Managed runs read-only git views plus the additive "newly isolated workspace" subset (worktree create, wave open, per-slice worktrees); integrate, land, remove, cleanup, gc, reap-peer and prune-targets are refused in managed v1 and standalone-only. Reason: matches CS:1291/1324 (clean-room wins); F2 external-effect profile stays future.
- Q14 "both modes" is met by one scenario matrix; refused rows assert the managed refusal. Spec gets a small clarifying delta (command-by-mode rows), no reversal.
- Refusal is at the service boundary incl. generic dispatch paths, listed in the command-by-mode and per-host matrices, and blocks dependent adapters from advertising it.
- Managed create runs in the unsandboxed daemon on a bounded slot outside the writer transaction: lease reservation first, outcome after; compensation removes only paths the attempt created; restart leftovers block reuse until the operator clears them (no unattended recovery).
- Managed create/fanout depend on the CP1 unfence; no extra unfence here, git checkpoint sequenced after CP1.
- Standalone human authorisation = operator credential plus the target named on the command (expected OID, or worktree path + HEAD), revalidated at execution, dry-run first; no minted tokens.
- `--force` becomes a standalone-only, operator-credentialed, target-named exception recorded in audit; never in managed; `--merged-into` goes to 15/23.
- Landing (standalone) = ff-only to the exact OID with a verifier approval for the current tip; a moved tip needs fresh approval or the exception.
- Destructive peer/worktree/build-output maintenance follows one rule: refused in managed, standalone opt-in with the same authorisation, two-tick reap, leader opt-ins.
- Audit event per authorised effect (actor, target, outcome, exception flag); no console view here.

## 4. Map gist
- [Decide managed applicability of git effects](issues/18-managed-git-effects.md): managed = read-only + newly-isolated-workspace create only (spec-literal); integrate/land/remove/gc/reap refused in managed and standalone-only with target-named operator authorisation and audit; "both modes" proof = one matrix with refusal assertions; F2 external-effect profile stays future.

## 5. Proposed glossary terms
- **Git Effect**: a bus action that changes repository refs or workspace directories rather than only reading them. _Avoid_: git operation, git command.
- **Operator Approval**: the human operator's named-target authorisation of one Git Effect or maintenance action, checked again when the action runs. _Avoid_: human override, force, sudo.
- (Do not add Effect Intent or Landing Approval: Q5/Q3 picks drop the intent record and the minted approval.) "Managed Daemon" vs "Sidecar Daemon" wording is already settled by issue 12.

## 6. Decision records needed
- One ADR: "Managed v1 refuses ref-moving and destructive git effects; only newly isolated workspace creation runs". Hard to reverse once dependents assume it, surprising (managed cannot land, Q14 met by refusal), real trade-off (parity vs safety). Write with the checkpoint's OpenSpec change (01 Q15).
- No ADR for Q3/Q6 (reversible, additive).

## 7. Follow-ups
New sharp questions to ticket:
- **Decide the managed external-effect profile trigger**: when, if ever, do integrate/land/remove/gc/reap run in managed (needs F2 typed intent, CAS, operator-blocked uncertainty)? Blocked by: 15 exit results, 11. Fog item; do not ticket until the git checkpoint ships.
- **Retag inventory rows**: W6-W11, D12, D15 to `Decide managed applicability of git effects` or mark resolved by 18 (retagging is bookkeeping, no question). Blocked by: 18.
- Confirm with 12: reap/prune socket verbs exist only for standalone sidecar paths or exist and refuse in managed (Q9 assumes the latter). Blocked by: none; resolve in the OpenSpec change.

Not yet specified (fog): what a managed operator does to land (plain git vs a standalone root against the same repo); whether managed integrate is later enabled before landing.

Out of scope here (with why): wave abandon, lease glob algebra, `lease release --force`, `--merged-into`, headless requeue on kill (spec-absent features, go to 15/23); headless permissions and handoff-task (not git authorisation, ticket 15); fixture repos and exit thresholds (15); console view of effects (22); CP1 unfence design (03/11).

Ticket 15 should take as given:
- Managed: read-only views and newly-isolated workspace create (worktree create, wave open, per-slice worktrees) only; all else refused with matrix entries and refusal tests.
- Standalone: all git effects adopted, gated by target-named operator authorisation, execution-time revalidation, dry-run first, audit event.
- Landing = ff-only to the exact verified OID with fresh verifier approval; exception only via the named-target operator exception.
- Proof = one scenario matrix run in both modes with shared fixture repos and fault injection on create.
- Sequenced after CP1 unfence; no light/F2 external-effect machinery in scope.
