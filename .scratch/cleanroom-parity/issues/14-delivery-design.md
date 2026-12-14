# Choose the delivery design
Type: grilling
Status: resolved
Blocked by: 06

## Question
Managed-mode push/subscribe design, standalone wait behaviour, fate of <root>/hints, and wake-latency and no-lost-wake acceptance targets.

## Answer
Decided with the owner 2026-12-14 (inputs: hints and push research).
- Managed wait: long-poll. Daemon holds the wait request until mail or timeout, coalesces normal mail 1500ms, urgent immediate; client reconnects on timeout. wire.ts connection timers lifted for wait. Rejected: subscribe streaming (new protocol, biggest build), hint-file watch (still needs the socket to fetch).
- Standalone wait: hybrid. Watch the hint file (records carry priority), DB recheck on each event, 2s poll backstop (covers missed events and crash after commit).
- An explicit wait overrides the spec's managed-v1 pull-only line (spec amendment).
- wait ignores low-priority mail; wait marks mail delivered (not acked); wait counts as a heartbeat.
- Hint file over 65000 bytes rotates (keep one previous) instead of truncating.
