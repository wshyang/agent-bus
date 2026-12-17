# Pilot CLI contract and compatibility boundary

The CLI compatibility table supplies command groups, selected option names, defaults, target forms and exit categories. There are no exact owner-approved legacy stdin/argv/stdout/stderr snapshots in this input. The following are independently designed forms. **Do not redirect existing automation without a fixture comparison.** Keep frozen observations limited to normalized, redacted input/output, status and externally visible postconditions. A source checkout is unnecessary.

Run `node bin/bus.ts --help` for the parser field inventory. Dots in command keys mean subcommands separated by a space. The inventory includes internal fields and gated operations. Prefer named flags for non-leading values. --root, --profile, --json, --op and --out can appear before or after the command. --json is redundant. Output is JSON to stdout on success except for a terminal dump. Machine errors go to stderr. Protocol bridges own their stdout. No implicit flag pass-through. IDs are scoped to the principal and root. Operator credentials, session credentials and adapter credentials are distinct.

The hand table below is hand-reviewed: its availability and credential cells source the live settings-filtered catalogue (kernel + enabled builtins + loaded extensions, installed via `installRegistry` in `src/ext/load.ts`) and front-door/service fences — NOT the static defs alone (most defs default to both modes with owner+session scopes, so Partial/Disabled/Fenced cells are not modes-derived). The generated inventory after the hand table IS derived from the registry defs (merged `modes`/`scopes`) intersected with the MCP transport contracts in `src/mcp.ts`; regenerate it with `node scripts/gen-cli.ts` (enforced by `npm run check`) and never hand-edit between its markers.

| Operation | Standalone | Managed CLI / Unix | MCP |
| --- | --- | --- | --- |
| init, repair | Local owner | Local owner before daemon | No |
| register, rotate, revoke | Operator | Operator | No |
| whoami, peers, listen on/off, quota pause/resume, deregister | Session | Session | whoami, peers, listen, quota_pause, quota_resume |
| heartbeat | Session + adapter CLI only (verified revival) | Session + adapter CLI only | No — never MCP |
| status, inbox, send, ack | Session | Session or adapter¹ | Yes — legacy four, listed first |
| reply, post, board, thread, wait, inbox --auto-ack | Session | Session, explicit pull | reply, post, board, thread, wait |
| block, allowlist, individual trust | Recipient | Recipient | block_list, allowlist_list, trust_list only |
| trust project | Operator | Operator | No |
| context create/show/list/fork, stage-artifact | Project text snapshot | Same | stage-artifact, context_show, context_list, context_fork |
| claim, release-claim, fanout, cancel | Partial role queues | Session | claim, release-claim, cancel |
| leader claim/status/checkpoint/release/transfer, lease acquire/renew/release/list/check | Fenced pilot | Session | leader_status, leader_claim, leader_transfer, leader_release, leader_checkpoint, lease_check, lease_list |
| swarm init/status/close, tasks add/list/update/verify | Pilot | Session | swarm_init, swarm_status, swarm_close, tasks_add, tasks_list, tasks_update, tasks_verify |
| monitor, escalations, archive, watch, usage report/summary | Partial snapshots | Partial snapshots | No |
| recover, prune | Caller scope | Caller scope | No |
| grant adapter, grant view, observe, content, view revoke | Disabled | Operator | No |
| projection, demand, signal, publish | Disabled | Scoped read or ephemeral protocol only | No |
| describe | Caller kind (scope-filtered catalogue) | Same, via RPC | No (front-door internal) |
| extensions status | Operator | Operator | No |
| daemon start, daemon status | Status informational | Foreground, informational status | No |
| model | Desired state only, no applied-host validation | Disabled | No |
| attest.mint (internal) | Caller scope | Caller scope | No |
| worktree, wave landing, headless, cleanup, GC, other unsupported forms | Refused | Refused | No |

¹ Managed mode refuses a `queue:` recipient for every def taking `to` (the `permitsMode` predicate in `src/registry.ts`); the `queue:any/dev` example below is standalone syntax.

Generated registry inventory (every def's merged scopes/modes and MCP tool; do not hand-edit between the markers):

<!-- gen-cli:start -->
| Registry action | Scopes (merged) | Standalone | Managed | MCP tool |
|---|---|---|---|---|
| ack | owner=full, session=full, adapter=full | yes | yes | ack |
| allowlist.add | owner=full, session=full | yes | yes | No |
| allowlist.list | owner=full, session=full | yes | yes | allowlist_list |
| allowlist.off | owner=full, session=full | yes | yes | No |
| allowlist.remove | owner=full, session=full | yes | yes | No |
| allowlist.set | owner=full, session=full | yes | yes | No |
| archive | owner=full, session=full | yes | yes | No |
| attest.mint | owner=full, session=full, adapter=full | yes | yes | No |
| block.add | owner=full, session=full | yes | yes | No |
| block.list | owner=full, session=full | yes | yes | block_list |
| block.remove | owner=full, session=full | yes | yes | No |
| board | owner=full, session=full | yes | yes | board |
| cancel | owner=full, session=full | yes | yes | cancel |
| claim | owner=full, session=full | yes | yes | claim |
| content | owner=full, session=full | yes | yes | No |
| context.create | owner=full, session=full | yes | yes | No |
| context.fork | owner=full, session=full | yes | yes | context_fork |
| context.list | owner=full, session=full | yes | yes | context_list |
| context.show | owner=full, session=full | yes | yes | context_show |
| delivery.monitor | owner=full, session=full, adapter=full | no | yes | No |
| demand | owner=full, session=full, adapter=full | yes | yes | No |
| deregister | owner=full, session=full | yes | yes | No |
| describe | owner=full, session=full, adapter=full, view=full | yes | yes | No |
| escalations | owner=full, session=full | yes | yes | No |
| extensions.status | owner=full, session=full | yes | yes | No |
| fanout | owner=full, session=full | yes | yes | No |
| grant.adapter | owner=full, session=full | yes | yes | No |
| grant.view | owner=full, session=full | yes | yes | No |
| heartbeat | owner=full, session=full, adapter=full | yes | yes | No |
| inbox | owner=full, session=full, adapter=read-form | yes | yes | inbox |
| leader.checkpoint | owner=full, session=full | yes | yes | leader_checkpoint |
| leader.claim | owner=full, session=full | yes | yes | leader_claim |
| leader.release | owner=full, session=full | yes | yes | leader_release |
| leader.status | owner=full, session=full | yes | yes | leader_status |
| leader.transfer | owner=full, session=full | yes | yes | leader_transfer |
| lease.acquire | owner=full, session=full | yes | yes | No |
| lease.check | owner=full, session=full | yes | yes | lease_check |
| lease.list | owner=full, session=full | yes | yes | lease_list |
| lease.release | owner=full, session=full | yes | yes | No |
| lease.renew | owner=full, session=full | yes | yes | No |
| listen | owner=full, session=full | yes | yes | listen |
| model.applied | owner=full, session=full | yes | no | No |
| model.cleared | owner=full, session=full | yes | no | No |
| model.failed | owner=full, session=full | yes | no | No |
| model.set | owner=full, session=full | yes | no | No |
| monitor | owner=full, session=full | yes | yes | No |
| observe | owner=full, session=full | yes | yes | No |
| peers | owner=full, session=full | yes | yes | peers |
| post | owner=full, session=full | yes | yes | post |
| projection | owner=full, session=full, view=full | yes | yes | No |
| prune | owner=full, session=full | yes | yes | No |
| publish | owner=full, session=full, adapter=full | yes | yes | No |
| quota.pause | owner=full, session=full | yes | yes | quota_pause |
| quota.resume | owner=full, session=full | yes | yes | quota_resume |
| recover | owner=full, session=full | yes | yes | No |
| register | owner=full, session=full | yes | yes | No |
| release-claim | owner=full, session=full | yes | yes | release-claim |
| reply | owner=full, session=full | yes | yes | reply |
| revoke | owner=full, session=full | yes | yes | No |
| rotate | owner=full, session=full | yes | yes | No |
| send | owner=full, session=full, adapter=full | yes | yes | send |
| signal | owner=full, session=full, adapter=full | yes | yes | No |
| stage-artifact | owner=full, session=full | yes | yes | stage-artifact |
| status | owner=full, session=full, adapter=full | yes | yes | status |
| swarm.close | owner=full, session=full | yes | yes | swarm_close |
| swarm.init | owner=full, session=full | yes | yes | swarm_init |
| swarm.status | owner=full, session=full | yes | yes | swarm_status |
| tasks.add | owner=full, session=full | yes | yes | tasks_add |
| tasks.list | owner=full, session=full | yes | yes | tasks_list |
| tasks.update | owner=full, session=full | yes | yes | tasks_update |
| tasks.verify | owner=full, session=full | yes | yes | tasks_verify |
| thread | owner=full, session=full | yes | yes | thread |
| trust.add | owner=full, session=full | yes | yes | No |
| trust.deny | owner=full, session=full | yes | yes | No |
| trust.list | owner=full, session=full | yes | yes | trust_list |
| trust.project | owner=full, session=full | yes | yes | No |
| trust.revoke | owner=full, session=full | yes | yes | No |
| usage.report | owner=full, session=full | yes | yes | No |
| usage.summary | owner=full, session=full | yes | yes | No |
| view.revoke | owner=full, session=full | yes | yes | No |
| wait | owner=full, session=full | yes | yes | wait |
| watch | owner=full, session=full | yes | yes | No |
| whoami | owner=full, session=full, adapter=full | yes | yes | whoami |
<!-- gen-cli:end -->

Synthetic syntax examples using the standalone README function

```bash
printf 'What is the milestone?' | bus a send @two --kind query --subject 'Milestone' --op q1
bus b inbox --offset 0 --limit 10
bus b post 'Review @one' --op post1
bus b board --dump-frame 80x24 --view board
bus b wait --timeout 0
bus a leader claim
bus a lease acquire 'src/**,lock:docs'
bus a swarm init run1 --epoch 1
bus a tasks add api --epoch 1
bus a tasks add docs --depends-on api --epoch 1
bus a send queue:any/dev 'Check docs' --kind task.assign
bus b claim
bus describe
bus extensions list
bus extensions status
bus a fanout '[{"to":"@two","body":"review"}]'
```

A project recipient is project:demo. Board posts use board:demo. Direct addresses are native IDs or @alias. Queue form is queue:harness/role, with any as wildcard harness. Filters run before trust. Role names and external text do not create permissions. Message body bytes are limited to 4096 or 8192 for task.result, subject to 160. Leader changes default to normal. A project notice defaults to low. Lease, leader, session freshness and claim defaults are 1800, 120, 300 and 900 seconds respectively. There is no automatic model delivery.

Pilot exit categories are 0 for success including empty inbox, 1 for operational unavailability, no claim or wait timeout, 2 for invalid, unsupported or unauthorized, 3 for missing wait parent, 4 for lease conflict, 5 for occupied leadership and 6 for stale epoch. Worktree exit 7 has no enabled path. --dump-frame WIDTHxHEIGHT --view board|artifacts|locks is a one-shot snapshot dump to stdout (default view board; --tui alone is the 80x24 board snapshot): it issues only that view's reads once — board: board, peers, tasks.list; artifacts: those plus context.list; locks: leader.status, lease.list, tasks.list, peers — never wait, through the normal front door in both standalone and managed modes. WIDTHxHEIGHT is bounded 20–240 by 4–100 and validated before any read. A frame is a deterministic pure function of (snapshot, view, width, height, clock) — identical inputs render byte-identical frames — and below 40x12 it renders the too-small placeholder. watch returns a finite event snapshot. Inbox lists at most 20 oldest unacknowledged selections per request. Explicit --auto-ack freezes the result and operation ID transactionally. After result pruning, retries report committed and unavailable. Do not use a new ID after an unknown submission. --out creates a new private profile. If issuance loses its local destination or response, rotate explicitly with a new owner operation and fresh --out file.

## Extensions (operator front door)

`bus extensions list`, `extensions inspect --path <staged-dir>`, `extensions stage --path <dir>`, and `extensions enable|disable <target>` (a `builtin:<name>`, or an external `name@<sha256>` — enable requires the exact staged digest printed by `stage`/`inspect`, with no auto-pick of a staged pin and no enable for an unstaged pin; disable also accepts a plain `name`) are a front-door group, not registry commands: they require an operator (owner-kind) profile, run locally in both modes, and edit only `$AGENT_BUS_TS_HOME/settings.json` (default `~/.agent-bus-ts`; `stage` additionally copies the source tree into the staged destination). No RPC, MCP or supervisor path reaches them. Staging validates the manifest and per-file digests but never imports the code. `inspect` prints the digest and declared capabilities with the warning: "Trusted local code only. Runs inside the bus writer with your user's permissions. No isolation." Settings take effect on the next standalone invocation, or at the next daemon start in managed mode (a new daemon generation); the running daemon keeps its loaded catalogue. `--no-extensions` loads the kernel only; `AGENT_BUS_NO_EXTENSIONS=1` is an env fallback honoured when the flag is absent (argv wins). In managed mode the flag/env is threaded to the daemon at `daemon start` so the worker loads kernel-only. `extensions status` is the kernel read of load outcomes (loaded, skipped, reasons) and is operator-only. Context packs are landed (task 5.9 + the Q13/Q14 `--fork` attach follow-up); in-process harness extensions (ticket 40) remain specified but not landed.

Pack export sources are directory-only (ticket 35): to make plain files available to `context create --files <path>`, place them under `$AGENT_BUS_TS_HOME/pack-sources/` (default `~/.agent-bus-ts/pack-sources/`). There is no `settings.json` key for pack sources, and the directory is absent by default, which grants no export sources at all. Symlinks, symlinked directories, hardlinked files, and paths spelled through a symlinked component (into or within it) are refused; store-backed artifacts and published packs remain usable by id or store path under their existing authorization.

## Local MCP

Launch `node bin/bus.ts --root "$d/root" --profile "$d/a" mcp` in the managed rehearsal. The bridge uses JSON-RPC over newline-delimited stdio, initialized before tools/list or tools/call. Each call is serialized. Mutations require an explicit op. `tools/list` shows the ticket-20 set filtered to the bridge caller's kind, in order: inbox, status, send, ack, reply, post, board, thread, peers, whoami, listen, quota_pause, quota_resume, wait, block_list, allowlist_list, trust_list. The legacy four (inbox, status, send, ack) keep their original transport shapes byte-identical; each tool's input schema is its transport contract, derived from the registry entry at load. An mcp-flagged external action appears in the scope-filtered `describe` catalogue but has no MCP transport contract, so in phase 1 it is neither listed by `tools/list` nor callable by name: `tools/call` resolves only transport-contract tools (the Fix-A recovery actions heartbeat/send/post/reply excepted, via their fixed contracts) intersected with the catalogue and the caller's scopes, with no fallback for any other name. A flagged external is reachable through the managed CLI instead. Examples to pipe as three input lines follow.

```jsonl
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"fixture","version":"1"}}}
{"jsonrpc":"2.0","method":"notifications/initialized"}
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"inbox","arguments":{}}}
```

No remote listener or automatic replay. Tool results carry JSON encoded text. Unsupported protocol options and cancellation behavior need host-level qualification.

## Recovery from a legacy-zero start

A peer row registered before start-time capture may carry an all-zero `start`. Its incarnation then fails verification, and a `describe`-authoritative path refuses the caller first — by design. In particular, MCP `tools/list` resolves tools through the writer's `describe` read and fails closed (the bridge reports an invalid request) until recovery succeeds. There is no static-catalogue fallback in the bridge, and no static or disabled tool is advertised to work around this. A discovery-first MCP client — one that must call `tools/list` before any `tools/call` — therefore cannot bootstrap itself out of this state and needs out-of-band CLI recovery with the same profile first:

- Adapter: `bus <adapter-profile> heartbeat idle` (heartbeat is also the recovery path for an expired adapter).
- Session: `bus <session-profile> send <to> '<body>' --op <id>` (`post` and `reply` are routed the same recovery way).

These recovery actions are routed without the managed `describe` preflight, on their fixed transport contracts; the writer still enforces the enabled catalogue and caller scope. On a recovery action the service backfills the all-zero start from a fresh OS capture for that session only. A non-zero mismatched start is never rewritten (pid-reuse refusal is preserved). After a successful recovery command, `describe` verifies the caller: MCP `tools/list` succeeds and the normal list-then-call flow works. A client that already knows the fixed `send` transport contract can also recover with a direct MCP `tools/call` to `send`, but discovery-first clients must not be expected to.

## Separate local skill manager

Use `node bin/skill-manager.ts /absolute/private/catalog.json plan`. The directory must be private and contain a regular SKILL.md. Catalog shape is `{"version":1,"source":"SKILL.md","digest":"SHA256_HEX","target":"review.md"}`. Authorize with `install PLAN_ID approve-write` and append `replace` for an edited existing file. Replanning is required after drift. No network, arbitrary source commands, archives, package discovery, plugin installation or implicit user writes. This deliberately supports a single local text source.
