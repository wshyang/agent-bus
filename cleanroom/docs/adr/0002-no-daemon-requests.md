# ADR 0002: No `daemon_requests` table

Status: accepted (owner decision, ticket 12, 2026-12-14)

## Context

Sandboxed callers (MCP clients, hooks, sandboxed CLIs) cannot always connect
to the Managed Daemon's Unix socket: the sandbox denies the connect with
`EPERM`. One candidate route for such callers was a `daemon_requests` table
in the store: the caller writes a request row, and the daemon periodically
polls the table, executes the request, and writes the result back.

## Decision

There is no `daemon_requests` table — neither for caller requests nor for
housekeeping. All daemon work goes through the socket as RPC verbs:

- Caller commands reach the daemon only over the managed socket, where the
  daemon attests the peer (challenge/proof) and walks the caller's ancestry
  to the harness. Callers that cannot connect are relayed by an unsandboxed
  MCP server or hook, or run the bus CLI unsandboxed via
  `sandbox.excludedCommands`.
- Housekeeping operations (reap, prune) are socket RPC verbs on the same
  channel, executed by the Managed Daemon as the single writer.

## Consequences

- One write path and one serialization point for the store: the Managed
  Daemon. No polling loop, no second protocol to version or secure.
- Every executed command carries socket peer attestation. A requests table
  would have accepted rows with no verifiable peer pid — the same defect
  that rejected the file-queue route: unverifiable provenance, and it still
  needs a store write a sandbox may deny.
- `EPERM` on connect is reported as its own "blocked by sandbox" state
  (distinct from "managed unavailable"), with a hint naming the MCP relay
  and `excludedCommands`, so the remedy is discoverable at the failure site.
- Reversing this later means adding a second, unauthenticated write channel
  next to the attested one — hard to reason about and surprising to readers
  of the original design. Recorded here so the rejection is not re-litigated
  as an oversight.
