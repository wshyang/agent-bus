# Reopen the MCP surface after unfence and context packs
Type: grilling
Status: resolved
Blocked by: 38
Phase: 1

## Question
Which workflow ops (claim, fanout, leader, lease, swarm, tasks), context-pack/artifact tools and model ops join the MCP rule from [Decide MCP tool surface](20-mcp-tool-surface.md)? Note: 20 assumed model.* stays disabled in managed, but [Decide model switch handlers](19-model-switch-handlers.md) lifts that fence; reconcile here.

Take as given from [Scope the git-plumbing checkpoint](15-git-plumbing-scope.md): handoff-task is atomic and carries claim, workspace binding, Leases and bound pack in both modes with no repo effect; `--require-model` and `--fork` retained; lease release by name is an audited operator/leader override; wave `abandoned` is a data state without git; managed failover re-attaches by explicit command; every Git Effect and destructive gc form is standalone-only with named-target approval, and managed refusals are explicit rows an MCP surface must advertise as unavailable.

Phase-1 note (2026-12-14): git scope (15) no longer blocks; git effects are phase 2+ and refused. Decide the phase-1 workflow ops (claims, fanout, swarm/tasks, leader, leases) now; model and context-pack tools per their phases.

## Answer
Decided 2026-12-15 by wayfinder loop (drafter + adversarial arbiter, clean contexts) at 52ebcd2. Builds on 38's givens in design D1-D14; ticket 38 still open.

Options weighed: A keep the 17 (sandboxed workers cannot claim or lease; ticket 12 makes MCP their only route); B worker tier = self-authority plus read-only ops; C full workflow incl. leader/swarm/tasks writes (~30 tools, blast radius); D tiered by caller role (no third MCP principal kind, bin/bus.ts:337).

Attacks that landed on the B draft: `leader.claim` of a vacant lead needs no epoch (leader.ts:38-47), and claim-without-transfer/release over MCP wedges leadership; `tasks.verify` also accepts an owner via humanOp (work.ts:220-236); context.create does have a root check (context.ts:261-291), what is missing is ticket 35's allowlist; `cancel` is self-authority (own task.assign mail only, work.ts:128-137), not destructive; `lease.acquire "*"` overlaps every resource and only the holder can release (wedge for a renewable 30 min); MCP defaults `op` to "read" (mcp.ts:328) and the writer replays matching (principal, op, fingerprint) (service.ts:588-598), so a reused op silently replays; the proposed `mcp.unavailable`/describe `available` fields are not additive (describe.ts:19-28 strictObject), need a spec change, touch 38's CommandDef, and serve zero phase-1 ops.

Locked (B, amended):
- MCP yes, new (14): claim, release-claim, fanout, cancel, lease.acquire, lease.renew, lease.release, lease.check, lease.list, tasks.list, leader.status, context.list, context.show, stage-artifact. Total surface 31 tools, both modes.
- Lease writes (acquire/renew/release) ship over MCP only after ticket 15's CLI-only audited `lease release --force` (leader or operator) exists. No `force` field in any MCP transport contract.
- MCP no (CLI only): tasks.add, tasks.update, swarm.init, swarm.close, leader.claim/transfer/release/checkpoint (the leader write group moves together; partial exposure wedges leadership), tasks.verify (verifier tier later), context.create (until 5.10 lands per 35), context.fork (send/handoff `--fork` slice), swarm.status (same handler and output as tasks.list, work.ts:200-207).
- Model ops: no MCP tools in phase 1; model.set never (human-only); applied/failed/cleared recorded phase 2+ (19, 39). No advertise-unavailable mechanism in phase 1; 15's rule applies when git-effect rows exist.
- Load-time assert in transportShape: every write-access def has `op` in `required`. Tool descriptions say op must be fresh per attempt.
- The list is a ceiling: per-host allowlists (40) may narrow, never widen.
- Stale binding is refused before the handler per the 36 answer (sessions revive on any verified call; refusals change zero rows).
- 4.4 acceptance: session tool list = 31 names in both modes (TICKET20 pin and command-registry spec.md:72-74 amended, design.md:303 "only four" updated); every flagged def has a transport contract, legacy 4 shapes byte-identical; write without op refused at load; reused op on lease_renew replays and does not extend; CLI-vs-MCP same-key race on claim and lease.acquire, both modes; dual-mode test pins fanout-to-queue managed behaviour; extension actions never flagged; registry-snapshot.test.ts fence passes unchanged.

OWNER-JUDGEMENT flags: (1) lease-write sequencing, picked (a) wait for 15's force release over (b) accept the wedge; (2) managed `send` to `queue:` is refused but `fanout` to `queue:` succeeds (managed-workflow.test.ts:51-60), so over MCP fanout becomes the way to post queue mail; keep or fence.

Residual risks: claim expiry is wall-clock (work.ts:64,76,84; 2.2 PARTIAL), wider via MCP; no fanout rate limit (8 MiB project cap only); sandboxed leaders and reviewers have no MCP path to leader writes or tasks.verify (phase-2 tier ticket owed); wedge and replay findings are code-read, MCP stdio tests did not run in the agent sandbox.

## Reconciliation 2026-12-15 (pi second-opinion loop + neutral arbiter; supersedes conflicting lines above)
- 4.4 list is 28: the 17 plus claim, release_claim, cancel, fanout, stage_artifact, tasks_list, leader_status, context_list, context_show, lease_check, lease_list. lease_acquire, lease_renew, lease_release follow (31) only after new K task 4.4a (see 25).
- Tool names: set `mcp.tool` to `release_claim` and `stage_artifact` (toolFor maps dots to underscores, keeps hyphens, mcp.ts:180).
- stage-artifact is safe now: content-addressed 0400 file written before commit (context.ts:114-129,451-465), nothing unlinks it, replay returns a committed result whose file exists (service.ts:594-597). 4.4 must not add unlink or move publish after commit; orphan-file sweep (<= 8 KB on rollback, CLI can already cause it) is separate.
- tasks.verify does not join: loadTools filters only by `def.scopes[kind]` (mcp.ts:236-238) and owners may run `bus mcp` (bin/bus.ts:337), so an owner relay could reach the human verdict path (work.ts:229-231). Needs kinds on Transport (mcp.ts:22-27) first.
- op assert resolves access the way loadTools does, `def.access({})` (mcp.ts:244-245); a function-access def must not expose a field that flips it to write unless `op` is required.
- Test pin: registry-snapshot.test.ts:221-249 MCP list goes 17 -> 28 -> 31.
- OWNER-JUDGEMENT fanout: (a) ship now with the existing fanout-to-queue pin; any later fence lands in shared code (registry.ts:922) and covers MCP too, weight 0.6, pick; (b) defer fanout until the fence decision, 0.4.

## Owner ruling 2026-12-15 (relayed by pi session pi:01a27757; confirmed by owner in claude session 2026-12-15)
- fanout: DEFERRED. Fix the per-slice `queue:` fence (registry.ts:922 checks only top-level `to`) before admitting fanout to managed MCP. Overrides the 0.6 lean to ship now.
- 4.4 list is therefore 27: the 17 plus claim, release_claim, cancel, stage_artifact, tasks_list, leader_status, context_list, context_show, lease_check, lease_list. Lease writes follow after K task 4.4a (30); fanout follows after the fence fix (31). cancel stays (retracts CLI-dispatched work too).
- New K task owed: per-slice queue fence for fanout, before fanout joins MCP.

## Owner sign-off 2026-12-15 — decision A: implemented 38-tool surface ratified as-is
- The implemented MCP surface (38 tools, pinned in `cleanroom/tests/mcp.test.ts`) is ratified unchanged: the ticket-20 17 plus claim, release-claim, cancel, swarm_status, swarm_init, swarm_close, tasks_list, tasks_add, tasks_update, tasks_verify, leader_status, leader_claim, leader_transfer, leader_release, leader_checkpoint, lease_list, lease_check, stage-artifact, context_show, context_list, context_fork.
- This includes the 11 ops the locked-B ruling above held CLI-only: context_fork, leader_checkpoint, leader_claim, leader_release, leader_transfer, swarm_close, swarm_init, swarm_status, tasks_add, tasks_update, tasks_verify. For list membership only, this sign-off supersedes the conflicting lines above (the locked-B MCP-no list and the 27/28/30/31 counts in the reconciliation and owner-ruling sections); their security rationale and sequencing notes otherwise stand as the record of how the surface was reached.
- Lease writes (lease_acquire, lease_renew, lease_release) and fanout remain absent from MCP (sol HOLD removals; they follow the 4.4a/4.4b lease tasks and the per-slice queue fence respectively). context_create and model ops also remain absent.
- Effect: phase-1 clear is unblocked on the MCP surface; no code change is made by this sign-off.
