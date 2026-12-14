# Find the hints consumer and push-delivery options
Type: research
Status: resolved
Blocked by: none

## Question
Who is meant to read <root>/hints in the clean-room (service.ts:410-431 writes, nothing in-repo reads)? What does the spec say about hints and wake delivery? Options for socket push/subscribe in managed mode and what standalone wait should use.

## Answer
- Nothing in cleanroom/ reads `<root>/hints`. The spec's consumer is a future per-session waiter/adapter hint reader (operations spec:91-93, messaging spec:52). Hints are advisory; the DB is truth and no byte cursor is allowed.
- Spec: managed v1 is pull-only; push is a later per-host certified profile. The 1500 ms first-arrival coalesce, priority tiers and bounded queue nomination apply only to that profile, and none of them is implemented.
- Today `bus wait` polls `inbox` every 250 ms (a new connection per tick in managed mode). It has no coalescing, no low-priority filter, no heartbeat, no listen-off or waiter lock, and timeout exits 1, the same as unavailable. wire.ts is one-shot request/response with 2 s client and 3 s server timers; no streaming.
- Orig used a per-session NDJSON spool, a kqueue watcher, a flock waiter singleton, urgent-immediate delivery and a 1500 ms coalesce (messaging.py:3015-3250).
- Options in the note: standalone S1 hint-file watcher with a DB recheck, S2 smarter polling, S3 hybrid; managed M1 daemon long-poll, M2 subscribe frames, M3 daemon writes hints and the waiter watches them.

Full note: [research/hints-and-push.md](../research/hints-and-push.md)
