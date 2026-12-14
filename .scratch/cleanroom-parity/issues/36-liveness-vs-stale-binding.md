# Reconcile session liveness with the stale-binding gate
Type: grilling
Status: open
Blocked by: none
Phase: 1

## Question
Does a verified request (including MCP wait) revive a session the stale-binding gate calls stale (cleanroom/src/service.ts:484), or must it re-register? See [Decide MCP tool surface](20-mcp-tool-surface.md), [Choose the managed-mode concurrency model](11-managed-concurrency.md), [Choose the delivery design](14-delivery-design.md).
