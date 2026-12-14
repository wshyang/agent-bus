# Define the harness extension contract
Type: grilling
Status: open
Blocked by: 38
Phase: 1

## Question
Phase 1 ships the core plus four harness support extensions: pi, claude, opencode, agy. What does each harness extension package contain, and on which seam from [Design the Pi-style extension framework](38-plugin-api-trust.md)? Cover:
- The split between the bus-side extension and the host-side adapter: pi extension, claude hooks and MCP, opencode plugin, agy hooks.
- What runs in process vs on the existing out-of-process supervisor (cleanroom/bin/extensions.ts, adapters/sdk).
- Install and uninstall, and the operation allowlist per host.
- Heartbeat outside model turns.
- Decoders and real-host profile acceptance per [Define real-host profile acceptance](16-real-host-acceptance.md).
- Which inventory rows A1, A3-A11 land in phase 1. Pi model-switch apply (A2) stays with model switch, phase 2+.

Given: agy capture and sandbox probe are deferred (out of agy usage), so the agy extension ships in phase 1 as an unverified profile (synthetic fixtures, rollout state hold) until those tasks run. Decide whether that is acceptable or agy moves to phase 2+.
