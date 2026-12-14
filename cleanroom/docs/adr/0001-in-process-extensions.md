# ADR 0001: In-process extensions — no signing, guardrail not sandbox, worker host reserved

- **Status:** Accepted (owner override, 2026-12-14)
- **Amends:** `Agent-Bus-TypeScript-SPEC.md` section 9 ("Core, extension ports and packaging") and "Adapter extensions"
- **Change:** `openspec/changes/phase1-core-extension-kernel/` (design D3, D5, D7, D13; ticket 01 Q15)

## Context

The SPEC required out-of-process packages only: "The daemon SHALL NOT import or run
extension code in process." Supervisor-spawned children limit failure coupling, but
they cannot provide the Pi-style extensibility the owner wants for the phase-1
core: builtins packaged as switchable extensions, and harness bus-side parts that
register commands through the single registry in the writing process.

In JavaScript one process cannot be made hostile-proof: any module a digest pin
admits can import host modules (`node:fs`, `node:sqlite`, `process`) and read
the database or a same-user secret. The owner accepted this risk explicitly
(phase-1 ticket givens OJ1) rather than forgo in-process loading.

## Decision

1. **In-process extensions are allowed (override).** Operator-enabled,
   digest-pinned local TypeScript modules load into the writing process — the
   Managed Daemon executor in managed mode, the CLI process in standalone — and
   register commands only through the published extension API. Every command
   still runs through kernel authorization, receipts and audit. The supervisor
   contract is unchanged for out-of-process adapter, console and pack packages,
   and the phase-1 package set is the four harness packages (Pi, Claude, Agy,
   OpenCode); the Web UI console package is held back to a later phase.

2. **No signing.** Trust rests on operator review, a sha256 digest pin
   (`<name>@<sha256>`, rechecked at load) and owner-only global directories —
   never on a cryptographic signature and never on project-local discovery.
   Only the operator profile may stage, enable or disable extensions; the
   operation is not reachable through the bus, MCP or a session.

3. **Guardrail, not sandbox.** The API withholds the database handle, raw
   project state, other extensions' slices and credentials; handlers issue
   typed operations that are validated and applied directly to the kernel
   transaction draft atomically — no separate per-operation effect log is
   built or retained. That shape stops accidents and makes bypasses
   reviewable; it does not stop malice. The operator is told in-process code is not isolated from the
   writer's data, and a hung handler stalls the single writer — both accepted
   consequences of the override.

4. **The `worker` host is reserved.** A manifest declaring `host: "worker"`
   is refused in phase 1 and reserved as the future isolated route. No
   effect-list seam is retained for it: a future worker host would need its
   own operation capture if it is ever built.

## Consequences

- Builtins ship as extensions and can be toggled; harness packages gain a
  bus-side part without a core rebuild or fork, while keeping the narrow,
  catalogue-derived adapter principal.
- Failure isolation exists at load and call granularity (a throwing factory or
  handler drops or refuses only that extension and its dependents), but not
  process isolation: in-process loading does not limit failure coupling the
  way supervision does.
- The digest pin proves identity, not intent; same-UID operator review is the
  control. A synchronous infinite loop cannot be contained in-process and is
  bounded only by client wire timeouts.

## Alternatives rejected

- **Out-of-process only** — the previous SPEC position; rejected by the owner
  override because it cannot deliver the extensibility the phase-1 core needs.
- **Signed extensions** — rejected by the owner; pinning plus review carries
  the trust at this scale.
- **Project-local discovery** — rejected (OJ4): a cloned repository must never
  be able to opt itself into code execution.
- **Treating the API as a sandbox** — rejected as untruthful: hosts document
  the import bypass instead of claiming isolation they cannot provide.

## Follow-ups

Revisit an isolated `worker` host, and signing or a distribution channel, only
by a later ADR or owner decision. External gates, views and MCP tools remain
phase 2 or later.
