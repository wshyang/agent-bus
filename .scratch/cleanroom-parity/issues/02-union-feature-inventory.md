# Build the union feature inventory
Type: research
Status: resolved
Blocked by: none

## Question
List every feature (command, option with behavioural effect, guarantee, safety rule, state transition) across orig Python src/agent_bus/, TS port port/src/, clean-room cleanroom/src+bin+adapters, and the clean-room spec (cleanroom/Agent-Bus-TypeScript-SPEC.md + openspec specs). One row per feature: source(s), clean-room status (present / partial / absent / disabled-in-managed), and proposed disposition per the charting decisions. Codes and JSON shapes excluded. This becomes the parity checklist.

## Answer
Union inventory built: 263 feature rows across 17 areas. Clean-room status: 66 present, 71 partial, 104 absent, 22 disabled-in-managed (the service.ts:447-453 fence). Dispositions: 204 adopt (66 of them only need a dual-mode test), 21 adapt, 6 reject-recorded, 32 pending (mostly model-switch handlers, MCP surface, file-backed packs, web console scope, skill-manager comparison, OpenSpec slicing).
Main finding: the real build gap is about 197 rows. Biggest blocks are the managed fence, git plumbing (worktrees/waves, wholly absent), headless, daemon sweep/health/reap, resume/tombstone, and compact.
Conflicts flagged for owner: spec CS:1291/1324 disable git effects and destructive maintenance in managed v1 while 01 Q4/Q14 want adopted rows in both modes; spec says managed is pull-only while 01 A4 wants push wait. Dead CR surface: model.applied/failed/cleared parse but have no handler, hints have no reader, --tui is a stub.
See [research/union-feature-inventory.md](../research/union-feature-inventory.md).
