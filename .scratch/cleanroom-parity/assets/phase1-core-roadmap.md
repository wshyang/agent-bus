# Phase-1 core roadmap

Owner direction (2026-12-14): the phase-1 release is **the core**, meaning the agent-bus kernel with its built-in core-coordination extensions and the four harness support extensions (pi, claude, opencode, agy). It targets macOS and runs in both standalone and managed mode. It is Pi-style extensible (see [Design the Pi-style extension framework](../issues/38-plugin-api-trust.md)). Planning only: this roadmap gets the map to a phase-1 hand-off. Exact slicing belongs to [Slice the phase-1 OpenSpec changes](../issues/25-slice-openspec-changes.md).

## What phase 1 contains

| Layer | Contents | Settled by |
|---|---|---|
| Kernel (not extensible) | Storage and transactions, single-writer order, generations, identity and attestation helper, authorization and binding checks, receipts/op ids/audit, delivery/wait/hints, register/rotate/revoke/grants, whoami/peers/status/heartbeat, recover/prune, mail service, extension registry and loader | 11, 13, 14, 12, ideation asset |
| Front doors | CLI, Unix socket RPC, MCP relay (tool surface derived from the registry) | 12, 20, 37 (open) |
| Built-in extensions | messaging, board, trust and filters, work (claims, fanout, swarm, tasks), leader and leases (managed unfenced), context packs, usage, quick wins | 03, 11, 21, 01 |
| Harness extensions | pi, claude, opencode, agy (agy unverified, hold, until its deferred tasks run) | 16, 40 (open) |
| Surfaces | TUI dump-frame and board views (no Ink) | 22, 31 (open) |

Held back (phase 2+, as extensions): model switch, git plumbing (worktrees, waves, handoff-task, headless, gc), skill manager, Ink TUI + compose, spec-only features, web console, Linux pass. See [Slice the later-phase extension changes](../issues/39-slice-later-phase-plugins.md).

## Remaining work before hand-off, in order

| Step | Ticket | Type | Depends on | Why this order |
|---|---|---|---|---|
| 1 | [Design the Pi-style extension framework](../issues/38-plugin-api-trust.md) | grilling (drafter + weigher) | none (givens OJ1-OJ5 set) | Every other phase-1 surface is defined in terms of the registry |
| 2a | [Reconcile session liveness with the stale-binding gate](../issues/36-liveness-vs-stale-binding.md) | grilling | none | Kernel rule; independent |
| 2b | [Configure the approved-root allowlist](../issues/35-approved-root-allowlist.md) | grilling | none | Context-pack built-in needs it |
| 2c | [Verify path views across the sandbox boundary](../issues/34-path-views-sandbox-boundary.md) | research (macOS) | none | Fact for 2b and packs |
| 2d | [Specify the board snapshot read set](../issues/31-board-snapshot-read-set.md) | grilling | none | TUI views |
| 3 | [Reopen the MCP surface after unfence and context packs](../issues/37-reopen-mcp-surface.md) | grilling | 38 (MCP derives from the registry) | Workflow tools after the unfence |
| 4 | [Define the harness extension contract](../issues/40-harness-extension-contract.md) | grilling | 38 | Harness packages on the chosen seam |
| T1 | [Capture claude hook payloads live](../issues/26-capture-claude-hook-payloads.md) | task (operator runs) | none | Claude profile evidence |
| T2 | [Capture the opencode event stream](../issues/27-capture-opencode-event-stream.md) | task (operator runs) | none | OpenCode decoder fields are all wrong today |
| D | agy probe and agy headless capture | deferred | agy usage | Does not block the phase-1 slice; agy ships as hold |
| 5 | [Slice the phase-1 OpenSpec changes](../issues/25-slice-openspec-changes.md) | grilling | 1-4, T1, T2 | Destination of phase 1 |

Steps 2a-2d, T1 and T2 can run in parallel with step 1.

## Draft checkpoint order (input for step 5, not a decision)

1. **Registry refactor**, no behaviour change: registry, handler map, per-command mode rules, MCP derived. Exit: a derived-fence test equals today's fence, and the suite stays green.
2. **Managed unfence + concurrency**: single writer, generations, lease revocation, monotonic expiry.
3. **Identity and attestation**: C helper (darwin-arm64), start-time rule, daemon-side checks, six safety behaviours.
4. **Delivery + MCP surface**: long-poll, hint watch, wait semantics, sandboxed route, pinned root, sandbox-denied state.
5. **Extension loader + events + built-ins**: loader, settings toggles, notify events and builtin gates, context packs. Exit: one external fixture extension loaded, and no built-in uses the escape hatch.
6. **Harness extensions**: pi first witness, then claude and opencode; agy at hold. Real-host canary per host per ticket 16.
7. **TUI dump-frame + views**.

Proof throughout: inventory row plus a dual-mode scenario test per adopted phase-1 row (01 Q14). Exit checks run on macOS only.

## Risks to carry into slicing

- In-process extensions can import DB and secrets (accepted, OJ1). Keep the worker host reserved.
- The agy extension ships unverified. A phase-1 release claim must say so per host.
- The registry refactor touches every command path. It goes first and must not change behaviour.
- Claude has no captured 429/529 or retry records, and its hook payloads need a live run (T1).
