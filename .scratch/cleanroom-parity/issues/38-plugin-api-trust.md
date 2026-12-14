# Design the Pi-style extension framework
Type: grilling
Status: open
Blocked by: none
Phase: 1

## Question
Owner intent (2026-12-14): the clean-room becomes extensible like the Pi harness. What is the kernel, and what is the extension API that everything else (feature groups, front doors, harness support, UI) is built on? Given: no extension signing (owner).

Facts to start from:
- Pi model (pi-coding-agent 1.10.0 bundled docs: docs/extensions.md, packages.md, settings.md, security.md under /opt/homebrew/Cellar/pi-coding-agent/1.10.0/libexec/lib/node_modules/@earendil-works/pi-coding-agent/docs):
  - In-process TypeScript modules with a default-export factory taking `ExtensionAPI`.
  - They register tools, commands, flags, shortcuts, providers and MCP servers, and subscribe to lifecycle events.
  - Handlers compose in load order (notify, mutate, chained transform, gate; gates fail closed).
  - Discovery: global and project dirs, the latter behind a project-trust gate. Packages from npm/git/local via `pi install`, with their own deps.
  - Pi's own features ship as `builtin:<name>` extensions that can be disabled. No signing; trust = review plus full user permissions.
- Clean-room today:
  - Core features are one command table (cleanroom/src/commands.ts `forms`), one dispatch switch (cleanroom/src/service.ts) and a regex managed-mode fence (service.ts:447).
  - Harness adapters (cleanroom/adapters/*, adapters/sdk) and the web console (cleanroom/packages/web) are already separate packages, run out of process by the supervisor cleanroom/bin/extensions.ts (private stdio handshake, nonce, digest-pinned approval).
  - MCP (src/mcp.ts) is a built-in front door.
- Conflict: clean-room spec section 9 (Agent-Bus-TypeScript-SPEC.md:153, :464) requires extensions out of process, calling only public operations, never loaded into the daemon. Pi-style in-process extensions override this; owner intent wins over "clean-room wins conflicts". A spec amendment and a decision record are required.

Givens (owner, 2026-12-14, weighted picks on the ideation's OWNER-JUDGEMENT items):
- OJ1: third-party extensions run in process in the Managed Daemon (Pi-like); manifest reserves `host: "worker"` as the isolation escape route. Accepts the spec section 9 override and that an in-process extension can import DB/secrets.
- OJ2: external extensions may write only their own `ext:<name>` state plus the kernel mail service in phase 1; core tables stay kernel/builtin-owned.
- OJ3: event gates are builtin-only in phase 1; scoped external gates are a phase 2 candidate.
- OJ4: no project-local extensions in phase 1; global operator directory only (one daemon serves all projects).
- OJ5: a temporary privileged state escape hatch is allowed for builtins during migration; "no builtin uses it" is a phase-1 exit check.
- Base design: "A-narrow, C-ready" from the ideation asset.

Decide:
1. Kernel boundary: what stays non-extensible? Candidates: storage and transactions, identity/attestation, receipts and op ids, single-writer order, authorization, wake policy.
2. Extension API surface: commands into the command table, handlers, mode rules replacing the regex fence, zod schemas, events (which bus events; which may gate or transform), MCP tool exposure, CLI flags, TUI views.
3. Where extensions load: the Managed Daemon, the standalone CLI process, front-door processes, or each per kind.
4. Built-ins: do phase-1 core-coordination features ship as `builtin:` extensions over the kernel? What is the minimum kernel for phase 1?
5. Out-of-process vs in-process: keep the existing supervisor path for harness adapters and the web console, migrate them, or support both kinds?
6. Trust without signing:
   - Who may install or enable (operator only; never an agent session through the bus).
   - Project-local extensions behind an operator trust gate like Pi's.
   - Version/digest pinning, same-UID owner-only dirs.
   - How an in-daemon extension is kept from bypassing authorization (by convention or by API shape).
7. Packaging and discovery: dirs, settings file, npm/git/local sources, dependency policy (kernel zod-only; extensions may bring deps?), enable/disable, reload.
8. Versioning and compatibility: API version checks, failure isolation (a throwing extension must not break the kernel or other extensions).
9. Proof in phase 1: at least one built-in and one external extension loaded in tests, in both modes.

## Assets
- [Extension seam ideation](../assets/extension-seam-ideation.md): designs A (Pi-style in-process registry), B (in-process builtins + out-of-process supervisor), C (effect-returning handlers); recommends "A-narrow, C-ready"; OJ1-OJ5 owner-judgement items; 14 open questions.
