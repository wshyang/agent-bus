# Reopen the MCP surface after unfence and context packs
Type: grilling
Status: open
Blocked by: 38
Phase: 1

## Question
Which workflow ops (claim, fanout, leader, lease, swarm, tasks), context-pack/artifact tools and model ops join the MCP rule from [Decide MCP tool surface](20-mcp-tool-surface.md)? Note: 20 assumed model.* stays disabled in managed, but [Decide model switch handlers](19-model-switch-handlers.md) lifts that fence; reconcile here.

Take as given from [Scope the git-plumbing checkpoint](15-git-plumbing-scope.md): handoff-task is atomic and carries claim, workspace binding, Leases and bound pack in both modes with no repo effect; `--require-model` and `--fork` retained; lease release by name is an audited operator/leader override; wave `abandoned` is a data state without git; managed failover re-attaches by explicit command; every Git Effect and destructive gc form is standalone-only with named-target approval, and managed refusals are explicit rows an MCP surface must advertise as unavailable.

Phase-1 note (2026-12-14): git scope (15) no longer blocks; git effects are phase 2+ and refused. Decide the phase-1 workflow ops (claims, fanout, swarm/tasks, leader, leases) now; model and context-pack tools per their phases.
