# Spec Delta: adapter-extensions

## Purpose

Amends `Agent-Bus-TypeScript-SPEC.md` section 9 (lines 153-169) and "Adapter extensions" (lines 464-531) under the owner override (2026-12-14): Pi-style in-process extensions are allowed. The out-of-process supervisor contract is kept for adapter, console and pack packages. The phase-1 package set is the four harness packages.

## MODIFIED Requirements

### Requirement: Harness integration is an optional package
The core SHALL build, start and provide reference CLI, durable storage and managed local messaging with no native harness extension installed. Pi, Claude, Agy and OpenCode support SHALL be separately packaged integrations, including any approved host hook and adapter code. A supported host package SHALL depend only on published ports: the wire contracts, the adapter SDK and the published in-process extension API. It SHALL NOT depend on private daemon modules.

#### Scenario: No native harness installed
- **WHEN** the operator starts a clean core with every optional extension absent
- **THEN** standalone CLI and managed Unix messaging remain usable and unsupported host features are reported without probing or starting a harness

#### Scenario: Install a separately built host package
- **WHEN** an independently built Pi pull adapter is installed into an unchanged production daemon
- **THEN** the package is usable via public contracts without a core rebuild, identity installed by naming convention, or special-case dispatch for its package ID

#### Scenario: Bus-side part uses only the published extension API
- **WHEN** a harness package's in-process part is loaded
- **THEN** it registers through the published extension API and receives no database handle, raw project state or credential

### Requirement: Supervised executable plugins use a public bounded protocol
In managed mode, an operator-authorized supervisor outside the daemon process SHALL spawn the exact approved argv of an out-of-process package (adapter, console or pack kind) without a shell, with a minimal environment and a controlled cwd. It SHALL use private framed IPC and versioned, runtime-decoded messages with bounded size, rates, deadlines and diagnostics. Children SHALL NOT inherit daemon DB files, lock descriptors or service credentials. In-process extensions MAY additionally be loaded into the writing process (the Managed Daemon executor, or the standalone CLI). They are governed by the extension framework's kernel boundary, capability, digest-pin and operator-only rules, not by this supervisor contract. The operator SHALL be told that in-process extensions are not isolated from the writer's data.

#### Scenario: Trusted code limitation
- **WHEN** the operator previews a same-user executable or in-process installation
- **THEN** the UI or CLI explains that supervision limits failure coupling and in-process loading does not even do that; neither protects against hostile same-user OS access, and execution of untrusted packages requires a different, independently verified OS boundary that is not supported in phase 1

#### Scenario: Broken child
- **WHEN** one child hangs, exits, emits oversized frames or floods stderr
- **THEN** the supervisor contains the IPC/output failure, reports that extension unavailable, and does not block the daemon or leak raw diagnostic bodies

#### Scenario: Standalone runtime stays complete
- **WHEN** an executable adapter is enabled in a standalone profile
- **THEN** the runtime reports unsupported without spawning it; standalone CLI and applicable data packs still work

#### Scenario: In-process extension in the daemon
- **WHEN** an operator-enabled, digest-pinned in-process extension is loaded by the Managed Daemon
- **THEN** its commands run through kernel authorization, receipts and audit like any other command, and the supervisor's out-of-process packages are unaffected

### Requirement: Executable adapter v1 scope and first release witness
The phase-1 distribution SHALL include independently installable Pi, Claude, Agy and OpenCode harness packages. The Web UI console package is held back to a later phase. Pi is the first independent managed pull witness. Agy ships at rollout state hold, unverified, until its deferred acceptance tasks run. Native heartbeat requires independently approved host evidence outside model turns. The adapter principal SHALL be granted only scoped messaging, explicit ACK where authorized, and narrow lifecycle evidence, as derived from the command catalogue. It SHALL NOT get autonomous wake, workflow claims, model change, process or Git effects, or additional MCP tools.

#### Scenario: Package set is complete
- **WHEN** the phase-1 distribution is assembled
- **THEN** the core and the four harness packages are present, each lists its tested operation forms, supported hosts and rollout state, and an unverified form (including every agy form) is not stated as supported

#### Scenario: Real out-of-tree adapter
- **WHEN** the approved Pi adapter is installed on a clean managed root alongside an approved non-MCP client
- **THEN** it can verify binding, renew outside model turns, pull scoped mail, explicitly ACK and detach; the non-MCP path interoperates without MCP registration and neither read starts a turn
