# Choose the managed-mode concurrency model
Type: grilling
Status: resolved
Blocked by: 03

## Question
With managed workflow unfenced, does the daemon serialise all workflow operations as a single writer, or do operations take finer-grained locks? What fault-injection proves it?

## Answer
Decided with the owner 2026-12-14 (options tables in session; inputs: research on why managed workflow is disabled).
- Serialisation: single writer. The daemon runs every workflow op as one serialised transaction with receipts. Rejected: finer-grained locks (deadlock/race risk, throughput not needed), direct client DB writes in managed mode (bypasses daemon identity checks).
- Daemon restart: new daemon generation revokes all leases, marks interrupted claims recovery-required, keeps leadership only if the holder process is re-verified alive (same epoch). Expiries use daemon monotonic time.
- Pull-client liveness: any verified request (inbox, send, wait) counts as a heartbeat.
- Proof: kill/restart fault-injection on claim, lease and leader epoch; no double-claim, no stale lease after restart.
