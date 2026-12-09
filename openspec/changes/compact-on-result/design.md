# Design

## Capability rule

`COMPACT_HARNESSES = {"pi", "opencode", "claude-headless"}` in `firewall.py`. `check_compact_target(target_type, harness)`:

| Target | Rule |
|---|---|
| `board`, `project:` | reject: compaction needs a single worker |
| direct `<h>:<id>`, `@alias` (resolved Session's harness), `queue:<h>/<role>` | reject if `h` not in the set |
| `queue:any/<role>` | allow; `claim_queue_task` skips the task for claimers whose harness is not in the set |

`handoff_task` re-checks the new target. The CLI maps `FirewallError` to exit 2 with `agent-bus [COMPACT_UNSUPPORTED]: ...`.

## Trigger

`reply_message` already acks the parent in a second transaction gated on "replier is the assignee or claimer". In that transaction, when `kind == "task.result"` and `parent.compact_after`, it appends to the replier's own spool (deferred until commit):

```json
{"id": "<reply_id>:compact", "post_action": "compact", "parent_id": "<task_id>", "priority": "normal", "created_at": 0}
```

A worker never receives its own reply in its spool, so this self-record is the only signal.

## Adapters

- pi: `agent_start` sets `busy`; spool record sets `pendingCompact` (compacts at once if idle); `agent_settled` drains the spool, then calls `ctx.compact()` if pending.
- opencode: spool record sets `pendingCompact`; `session.idle` for the bound session drains the spool, then calls `client.session.compact` (v2) or `client.session.summarize` (v1, with provider/model from the last assistant message).
- Race: a record landing after the idle event defers compaction to the next idle.

## Headless Claude worker

`agent-bus headless claude [--alias] [--role] [--project] [--cwd] [--session-uuid] [--claude-bin] [--permission-mode] [--queues] [--timeout] [-- extra args]`

1. Register `claude-headless:<uuid>` (`listen_mode=normal`, `pid=os.getpid()`; `--session-uuid` must be a UUID).
2. Loop `wait_for_messages(once, heartbeat, auto_claim=--queues)`.
3. For direct `task.assign` / `query` (board-visibility posts are acked, never executed): prompt = `format_untrusted_message(msg)` on stdin (starts with `[agent-bus ...`, so never a slash command). Run `claude -p --output-format json --permission-mode <mode> (--session-id|--resume) <uuid>` with `AGENT_BUS_BRIDGE=1`.
4. While claude runs, every 30s: `heartbeat_session` and renew `claim_expires_at` (claim TTL 900s, session stale TTL 300s, task timeout default 1800s).
5. Session state: first run uses `--session-id`; after any spawn the worker uses `--resume`. A `--resume` that fails with no JSON or `num_turns == 0` retries once with `--session-id` (covers a first run that died before creating the session, and a bad `--session-uuid`).
6. Reply `task.result` (`reply` for `query`) using that kind's inline limit (8192 / 4096 bytes); larger results go to a 0600 artifact. Failures reply `blocker` (body truncated by bytes).
7. If `compact_after`: `claude -p --resume <uuid>` with stdin `/compact`; failures go to stderr only.
8. Per-message errors (e.g. `TASK_CANCELLED`) are logged and the batch continues. If interrupted mid-batch, unprocessed messages are requeued (`release_claim` for claims, `delivered -> queued` for direct mail).
9. SIGTERM/SIGINT deregister on a fresh connection.

## Queue wake filter

`compact_claimable(compact_after, harness)` is shared by `claim_queue_task`, both queue scans in `wait_for_messages`, and the queue branch of `emit_spool_notifications`, so unsupported sessions are never woken for compact tasks they cannot claim.

## Signal dedup

The self-spool record is written only when the ack `UPDATE` changed a row (once per task) and never for `claude-headless` (it compacts itself from the task row).
