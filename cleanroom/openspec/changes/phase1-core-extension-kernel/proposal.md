# Proposal: phase-1 core extension kernel

## Why

The owner wants the clean-room to be extensible like the Pi harness. The phase-1 release is "the core": a small trusted kernel, the core-coordination features shipped as switchable `builtin:<name>` extensions, and four harness extensions (pi, claude, opencode, agy), on macOS, in both standalone and managed mode. Today the clean-room has no seam to build that on. One command list is copied five times (`forms`/`reads`/`validate` and the CLI group list in `src/commands.ts`, the `execute` switch in `src/service.ts:196`, the managed-mode regex at `src/service.ts:447-452`, the adapter allowlist at `src/service.ts:456-470`, and the MCP `shapes` and tool enum in `src/mcp.ts:5-17,85`). Every handler also gets the raw mutable project `State` (`src/domain.ts:171` `Context.s`). Every other phase-1 surface (MCP tools, the managed unfence, harness packages, TUI views) is defined in terms of a command registry, so the seam comes first.

## What Changes

- **Command registry.** One typed `CommandDef` per command, with zod args, `access` (read/write), `modes` (standalone/managed), `scopes` (owner/session/adapter/view) and optional CLI and MCP metadata. CLI parsing, `validate`, the read set, the managed fence, the adapter and view allowlists, MCP `tools/list` and the supervisor's operation check all derive from it. The first step changes no behaviour.
- **Kernel boundary.** The non-extensible kernel keeps storage and transactions, single-writer order, generations, identity and attestation, authorization and binding checks, receipts, op ids, audit, delivery/wait/hints, provisioning (`register`/`rotate`/`revoke`/`grant.*`/`view.revoke`), `attest.mint`, session lifecycle reads, recover/prune, the mail service and the extension registry and loader.
- **Extension API.** Pi-style in-process TypeScript modules with a default-export factory that receives an `ExtensionApi` (register commands, notify events, builtin-only gates, builtin-only views). Handlers are synchronous inside the kernel transaction. Each gets a read-only frozen snapshot, typed write operations, its own `ext:<name>` state, and injected clock and id ports. It never gets the DB or the raw `State` ("A-narrow, C-ready", ticket 38 givens OJ1-OJ5).
- **Manifest, discovery, settings.** `extension.json` carries `apiVersion`, `kind: builtin | external` and `host: inproc | worker` (`worker` is reserved and refused in phase 1). Externals are discovered only in the global operator directory, never project-local, and are digest-pinned. The settings file accepts `+builtin:<name>` / `-builtin:<name>` toggles and `<name>@<sha256>` external pins. Only the operator profile can install or enable, never a session through the bus or MCP. There is no signing.
- **Built-in extensions for phase 1.** `builtin:messaging`, `builtin:trust`, `builtin:work`, `builtin:leader`, `builtin:context`, `builtin:usage`, `builtin:views` (TUI dump-frame), with `builtin:model` carried in its current standalone-only form. A temporary privileged escape hatch (OJ5) lets builtins migrate. It is removed before phase-1 exit, and "no builtin uses it" is an exit check.
- **Harness extensions.** pi, claude and opencode are canary candidates. agy ships at `hold`, unverified. Both seams are supported: the existing out-of-process supervisor (`bin/extensions.ts`, `adapters/sdk`) for host-side adapters, and in-process bus-side parts. The exact split is pending ticket 40.
- **Spec override.** This amends `Agent-Bus-TypeScript-SPEC.md` section 9 (lines 153-169) and the "Adapter extensions" requirements (lines 464-531): in-process extensions are allowed (owner override). The out-of-process supervisor contract stays for adapter, console and pack packages. A decision record is owed.
- **BREAKING (spec, not wire):** "The daemon SHALL NOT import or run extension code in process" (`SPEC.md:487`) is withdrawn. The v1 package set drops the Web UI console from phase 1 (held back). CLI forms, wire frames and DB schema stay compatible. External extension actions are new and namespaced.

Held back (phase 2+, shipped later as extensions): model switch (ticket 19 handlers), git plumbing (worktrees, waves, handoff-task, headless, gc), skill manager, Ink TUI and compose, spec-only features, web console, Linux pass, `host: "worker"`, project-local extensions, external gates/transforms/views/MCP tools, extension distribution, update and uninstall channel.

## Capabilities

### New Capabilities
- `command-registry`: the single command catalogue and everything derived from it (CLI forms, validation, read/write access, mode fence, scope allowlists, MCP tools, supervisor checks).
- `extension-framework`: the kernel boundary, the extension API and handler context, events and gates, the manifest, discovery, settings toggles, load order, failure isolation, reload, operator-only trust, and the built-in extension map.
- `harness-extensions`: the phase-1 contract for the four harness extensions on the seam: rollout state, per-host gating, the agy hold, and coexistence with the out-of-process supervisor.

### Modified Capabilities
- `adapter-extensions`: from `Agent-Bus-TypeScript-SPEC.md` "Adapter extensions" (lines 464-531), seeded verbatim as the baseline in `openspec/specs/adapter-extensions/spec.md`. In-process extensions are now allowed, and the phase-1 package set is the four harness packages.

## Impact

- Code (at apply time, not now): new `src/registry.ts`, `src/ext/{api,load,events,context}.ts`, `src/builtin/*.ts`. Narrowed `src/commands.ts` (derived exports kept), `src/service.ts` (switch, fence and allowlist replaced by registry lookups), `src/mcp.ts` (tools from registry), `src/executor.ts` and `bin/bus.ts` (load extensions in the writer process), and `bin/extensions.ts` (operation check from registry). `src/wire.ts` frame limits are unchanged. Docs: `Agent-Bus-TypeScript-SPEC.md` section 9 and Adapter extensions, CLI.md, DESIGN.md, plus a decision record.
- Dependencies: none added. The kernel stays zod-only. Externals ship flat, bundled, digest-pinned files.
- Risks: an in-process extension can `import "node:fs"` / `node:sqlite` and read the DB and secrets. The owner accepts this (OJ1), the API shape is a guardrail and not a sandbox, and `host: "worker"` is reserved as the isolation route. A hung extension handler stalls the Managed Daemon's single writer. The registry refactor touches every command path and must be byte-for-byte behaviour-neutral. agy ships unverified at hold, so a phase-1 release claim must say so per host. The release runtime pin is Linux-only today (`bin/bus.ts:62-66`), so macOS acceptance runs with `AIRLOCK_ALLOW_UNPINNED_RUNTIME=1` until the pin rule is amended.
- Slicing: ticket 25 may split this change per checkpoint. Its tasks are grouped by the roadmap's draft checkpoints 1-7 so a split is mechanical.

## Open items (pending, not decided here)

| Ticket | Pending question | Where it bites |
|---|---|---|
| 31 | Board snapshot read set and requests per 1 s poll | `builtin:views` read set, checkpoint 7 |
| 34 | Path views across the sandbox boundary (macOS) | `builtin:context` pack sources, checkpoint 5 |
| 35 | Approved-root allowlist location, editors, defaults | `builtin:context`, checkpoint 5 |
| 36 | Does a verified request revive a stale binding? | kernel binding check in the pipeline, checkpoint 4 |
| 37 | Which workflow, pack and model ops join MCP after the unfence | `mcp` metadata flags, checkpoint 4 |
| 40 | Harness extension contract (bus-side vs host-side split, allowlists, install, heartbeat, decoders, agy acceptability) | `harness-extensions`, checkpoint 6 |

Ticket 38 itself is still open. This change drafts it from the givens OJ1-OJ5 and the ideation's "A-narrow, C-ready" design. Design decisions that go beyond those givens are marked "proposed" in design.md for ticket 38's grilling to confirm.
