# agent-bus

Local cross-harness coordination bus enabling independent AI coding Harnesses to collaborate on shared repositories without spawning harness subprocesses or polluting context windows. Its separate skill-distribution helper is user-confirmed and does not register a bus Session.

## Language

**Skill-Distribution Harness**:
The standalone `skill-manager` utility that discovers and maintains skill content across Harnesses from data-only JSON definitions. It is separate from the offline coordination bus and never registers an agent-bus **Session**; its explicitly confirmed source adapters are the only network-capable exception.
_Avoid_: agent-bus Session, bus daemon, plugin manager

**Harness**:
An independent AI coding runtime (such as `pi`, `claude`, `agy`, or `opencode`) hosting interactive or background coding conversations.
_Avoid_: client, IDE, provider, tool wrapper

**Sandboxed Harness**:
A Harness whose Sessions cannot read files outside their registered `cwd` (currently `agy`; see `artifact-readability-guard`). To mark a new harness as sandboxed: add it to `RESTRICTED_HARNESSES` plus a registration-default test asserting `read_outside_cwd=false` for it.
_Avoid_: restricted client, jailed agent

**Session**:
A single conversation instance within a Harness (`<harness>:<native_session_id>`) registered on the bus as an orchestrator, peer, or subagent-host.
_Avoid_: worker node, agent process, connection

**Tombstoned Session**:
A Session with no heartbeat whose harness session file (or opencode row) no longer exists. It is offline for good: alias freed, queued direct mail orphaned, direct sends rejected with `SESSION_TOMBSTONED`, until the same id registers again.

**Handoff Artifact**:
A file passed between Sessions via `<main-repo-root>/.agent-bus/handoff/` (staged with `stage-artifact` or reserved with `handoff-path`), never arbitrary `/tmp` paths. `.agent-bus/` is kept git-ignored in the main repo `.gitignore` (or `<git-common-dir>/info/exclude` with `--local-exclude`).
_Avoid_: /tmp file, temp attachment, scratch path

**Project Master**:
The single Session currently elected to coordinate work for a repository under a monotonic fencing **Epoch**.
_Avoid_: primary server, queen, singleton coordinator

**Epoch**:
A monotonically increasing integer incremented on every Project Master takeover to fence stale commands from a deposed master.
_Avoid_: term, generation, version number

**Board Post**:
A canonical project-wide message readable by every Session in the project that wakes only its explicitly **Mentioned** recipients.
_Avoid_: broadcast blast, global chat, channel message

**Mention**:
An explicit `@alias` or `@<harness>:<id>` reference on a Board Post that selectively wakes the named Session while leaving unmentioned peers asleep.
_Avoid_: tag, ping, cc

**Role Queue**:
A named work pool (`queue:<harness|any>/<role>`) holding unassigned tasks until atomically claimed by an eligible Session.
_Avoid_: topic, pubsub channel, thread pool

**Fanout**:
An atomic batch dispatch pairing one shared brief with multiple sharded task slices across Role Queues or named Sessions.
_Avoid_: scatter-gather, bulk send, spawn group

**Swarm Ledger**:
The per-project record of the active swarm title, goal, and named **Workstream Slices** across lifecycle states (`pending`, `working`, `in_review`, `waiting_on_peer`, `blocked`, `done`, `failed`, `cancelled`).
_Avoid_: sprint backlog, todo file, issue tracker

**Coordination Stall**:
A condition where live Sessions stop making progress—such as circular peer waits, unacknowledged deliveries, or unstaffed Role Queues—without any OS process crash.
_Avoid_: liveness failure, crash, socket timeout

**Worktree Workspace**:
An isolated Git working directory (`share` detached worktree or `branch` worktree) bound to a Session while sharing the repository's project identity and object store.
_Avoid_: sandbox clone, container, virtual repo

**Quota Pause**:
A Session state (`paused_quota`) indicating its Harness hit model usage or rate capacity limits and must not claim new queue work until resumed or switched to another model.
_Avoid_: offline, crashed, dead

**Lease**:
A time-bounded exclusive claim over a file glob, task identifier, or named local resource within a project.
_Avoid_: mutex, OS file lock, reservation

**Context Pack**:
A portable, firewall-bounded bundle of discovered repository facts, architectural decisions, and linked local artifacts allowing a new or resumed Session to start warm without raw transcript bloat.
_Avoid_: chat dump, prompt cache, KV-cache clone

**Stopped Slot**:
A named `@alias` Session state (`stopped`) entered when its Harness process exits without explicit purge, preserving its alias reservation, Worktree Workspace pointer, Swarm Ledger ownership, and queued Mentions for seamless resumption.
_Avoid_: dead node, zombie process, permanently offline session

**Verifier Gate**:
A review checkpoint where a completed Workstream Slice and its artifacts or Worktree Workspace are inspected by an independent Session before the slice is marked done.
_Avoid_: CI webhook, auto-merger, pre-commit hook

**Model Vendor**:
The company behind a Session's self-reported `--model` (`bedrock.claude-opus-5-5` and `opus` → `anthropic`; `gpt-5.4` and `o3` → `openai`), resolved from a fixed alias table; unrecognised or missing models have no vendor.
_Avoid_: model family, provider, harness

**Independent Verification**:
A Swarm Ledger run mode (`swarm init --independent-verify`) in which only a Session with a known Model Vendor different from the implementer's, or a human, may claim and rule on a slice's review.
_Avoid_: second opinion, peer review by any agent

**Original Request**:
The user's request stored once per run as the `original-request` Context Pack (`REQUEST_PACK: <id>`); it is ground truth for every member and outranks any task brief that contradicts it.
_Avoid_: goal string, task prompt, brief

**Peer Trust**:
A recipient Session's recorded decision (trust or deny) about a sender Session. It only applies to messages that pass both PID attestation (the sender's registered owner process is the caller or its ancestor) and the sender's per-recipient passcode. A passcode reset voids the trust.
_Avoid_: allowlist, whitelist, auth

**Passcode**:
A secret of 16 or more characters that a sender chooses for one recipient (or `@trust` for its own grant commands). It is passed in `AGENT_BUS_PASSCODE`, stored only as a salted HMAC, and never shown to the recipient.
_Avoid_: password, token, key

**Solicited Reply**:
A direct reply (kinds `reply`/`task.result`/`blocker`/`query`/`notice`) from a sender you initiated verified direct contact with within the last 2 hours. It renders as non-prompting untrusted data (`trust=solicited`) — never owner-authority trusted framing — and never overrides a deny grant, a passcode failure/reset, or a sender filter.
_Avoid_: auto-trusted, whitelisted

**Sender Filter**:
A per-Session rule deciding whether a sender may reach that Session at all: a **Blocklist** pattern (`<harness>:<sid>`, `@alias`, or `role:<role>`) rejects direct sends synchronously with `RECIPIENT_BLOCKED`, and an **Allow-list** in reject or mute mode admits only PID-attested senders (mute stores the message at low priority without waking). `human:*` senders bypass filters, a block beats an allow, and multi-recipient wakes skip filtered recipients silently. Repeated blocked attempts are audited and surface as a `BLOCKED_SENDER` status warning.
_Avoid_: firewall rule, blacklist, whitelist, mute list

**Sidecar Daemon**:
An optional, single-instance host companion started explicitly from a human terminal (`agent-bus daemon start`), guarded by `flock` on `<bus_root>/daemon.lock` and coordinating through the `daemon_requests` table — never a socket. It periodically reaps stale sessions, retires tombstones, emits stall nudges, drains bounded requests, and probes worker health. The bus remains fully serverless with the daemon off; `DAEMON_VERSION_DRIFT` warns when its recorded runtime hash no longer matches the installed sources.
_Avoid_: server, background service, supervisor

**Worker Health**:
Flag-and-notify probe results recorded per session in `session_health` and surfaced by `agent-bus status`: `WORKER_STALLED` (busy/open work with no worktree changes and no transcript growth past their idle TTLs) and `WORKER_LOG_ERROR` (structured harness error records tailed read-only from the last 64 KB of a pi/claude JSONL transcript). Alerts are edge-triggered `urgent` notices to the live project leader; workers are never killed automatically and raw transcript text is never stored.
_Avoid_: watchdog, health check kill, supervisor

**Model Switch**:
A generation-versioned desired-model request (`desired_model`/`desired_model_gen`/`desired_model_failed_gen`, schema v10) spooled to a pi session as `post_action: "set_model"` and applied by the pi adapter at idle. Pi-only: non-pi targets and pi subagents are rejected (`MODEL_SWITCH_UNSUPPORTED`) and store nothing. `sessions.model` changes only on the target's attested `model applied` confirmation; `model failed` retains desired state for reconcile, and a manual `/model` cancels a pending switch (`model cleared`).
_Avoid_: model pinning (quota resume), forced model change

**Wave**:
A recorded round of work in a project's swarm run: slices fanned out into one worktree each, merged `--no-ff` into an integration branch, optionally reviewed through the Verifier Gate (implementer vendor set = every slice's vendor), then fast-forwarded into the base branch. The bus does git plumbing only and never runs build or test commands.
_Avoid_: pipeline, playbook, release train
