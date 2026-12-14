# Find out why managed-mode workflow is disabled
Type: research
Status: resolved
Blocked by: none

## Question
cleanroom/src/service.ts:447 disables claim, release-claim, fanout, cancel, swarm, tasks, lease, leader, model and queue: sends in managed mode. Is that unfinished work, or a known race/safety concern? Check DESIGN.md, the spec, evidence/, tests and git history for the rationale.

## Answer
Deliberate scope cut, not a discovered race. CLI.md's mode table marks claim/release-claim/fanout/cancel, leader, lease, swarm/tasks and model as "Disabled" in managed; SPEC :26, :1395-1398 say managed v1 is pull-only and claims/swarm/recovery each need their own later tests; RELEASE.md:36 lists "No managed claims". The regex at service.ts:447 mirrors that table. The single-daemon BEGIN IMMEDIATE + receipts make these ops serialisable, but the spec's managed-recovery requirements (generation-revoked leases, recovery-required attempts, monotonic time, adapter-only heartbeat) are not implemented, so unfencing claim/leader/lease/swarm needs real work; fanout/model are low risk. Only test: release.test.ts:6 (claim and queue: send). cleanroom/ is untracked in git, so no history.
Details: [research/why-managed-fenced.md](../research/why-managed-fenced.md)
