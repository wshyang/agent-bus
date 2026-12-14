# Choose a route for sandboxed callers
Type: grilling
Status: resolved
Blocked by: 04
Note: 2026-12-14, agy probe (17) removed as blocker; decide with agy socket reach unverified. If 17 later shows reach, add agy as an extra socket path, keep the file route.

## Question
If sandboxed sessions cannot reach the managed socket, which file-based route replaces it (orig daemon_requests table or other)? If they can, reject the table with a decision record.

## Answer
Settled with the owner 2026-12-14 (weighted picks accepted). agy socket reach unverified (probe deferred).

- Q1 Route = R2 + R4. Default, zero-config: the MCP server and hooks act as relay (they run unsandboxed); the Managed Daemon attests the relay's peer pid and walks ancestry to the harness. Full CLI: document `sandbox.excludedCommands` for the bus CLI so it runs unsandboxed with normal attestation. No file route. Rejected: R1 socket allow entry (Linux has only allowAllUnixSockets, opens every socket incl. Docker), R3 file queue (no peer pid so unverifiable, still needs write allow, second protocol).
- Q2 Reject the daemon_requests table entirely (callers and housekeeping). A2's reap/prune opt-ins become socket RPC verbs. Decision record required (hard to reverse, surprising to orig readers, real trade-off): write it with the checkpoint's OpenSpec change per Q15, like A5/Q9.
- Q3 Default root fixed at realpath `/tmp/agent-bus-ts-<uid>`, not tmpdir()-derived; `--root` / `AGENT_BUS_TS_ROOT` still override. Needed so sandboxed and unsandboxed callers meet.
- Q4 EPERM on the socket is reported as its own state "blocked by sandbox", distinct from "bus unavailable" (ENOENT/ECONNREFUSED), with a hint naming the MCP relay and excludedCommands. Extends A3; codes/messages left to implementer (Q3b).
- Q5 Glossary: added **Managed Daemon** (socket-owning single writer, managed mode), kept **Sidecar Daemon** for standalone housekeeping.
- Q6 agy assumed to use R2 (has MCP); its excludedCommands equivalent and socket reach stay unverified until [Probe socket and spool reach from a sandboxed agy session](17-agy-sandbox-probe.md) resumes. If reach is shown, add it as an extra path; keep this route.
- Feeds [Decide MCP tool surface](20-mcp-tool-surface.md): MCP is now the zero-config route for sandboxed sessions, so its surface decides what sandboxed sessions can do without config.
