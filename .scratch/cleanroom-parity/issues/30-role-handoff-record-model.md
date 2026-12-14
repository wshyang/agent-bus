# Choose the Role Handoff and plan-revision record model
Type: grilling
Status: open
Blocked by: 15
Phase: 2+

## Question
Per [Decide spec-only features](23-spec-only-features.md): what records/fields carry a Role Handoff and a Plan Revision, who approves a revision (human only?), and how a wave links to its revision?

Take as given from [Scope the git-plumbing checkpoint](15-git-plumbing-scope.md): handoff-task is atomic and carries claim, workspace binding, Leases and bound pack in both modes with no repo effect; `--require-model` and `--fork` retained; lease release by name is an audited operator/leader override; wave `abandoned` is a data state without git; managed failover re-attaches by explicit command; every Git Effect and destructive gc form is standalone-only with named-target approval, and managed refusals are explicit rows an MCP surface must advertise as unavailable.
