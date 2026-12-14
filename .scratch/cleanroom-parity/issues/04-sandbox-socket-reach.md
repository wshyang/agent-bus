# Can sandboxed sessions reach the managed socket?
Type: research
Status: resolved
Blocked by: none

## Question
Can a sandboxed agy session and a Claude Code seatbelt-sandboxed shell connect to a unix socket under the bus root (<root>/bus.sock)? Check sandbox docs/profiles and, where safe, probe. If not, what file-based channels do they keep (DB write, spool files)?

## Answer
- Claude Code seatbelt Bash: no by default. Probes: listen EPERM everywhere (even in writable $TMPDIR), connect to an existing socket EPERM; docs confirm unix sockets blocked unless allowUnixSockets (macOS path list) / allowAllUnixSockets (Linux, all-or-nothing). Writes to /tmp/agent-bus-* denied; reads allowed.
- agy: unverified (low confidence). The orig design says serverless DB+spool works in sandboxed agy; a live agy spool exists under /tmp/agent-bus-501. Needs two probes from inside an agy session.
- Remaining channels: DB/spool writes only where the sandbox allows writes; unsandboxed hooks/MCP relays can reach the socket.
- Also: tmpdir()-derived default root differs inside the Claude sandbox (/private/tmp/claude-501/...), so sandboxed callers need a pinned root.
- Feeds ticket 12: do not assume socket reach; keep a file-based route. Detail: [research/sandbox-socket-reach.md](../research/sandbox-socket-reach.md)
