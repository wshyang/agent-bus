# adapter-extensions Specification

## Purpose

Baseline transcribed verbatim from Agent-Bus-TypeScript-SPEC.md "Adapter extensions" (lines 464-531) so that clean-room OpenSpec changes can modify it; heading levels only were changed. Allow independent, trusted local harness packages and data-only project packs without putting their code or authority into the bus core.

## Requirements

### Requirement: Harness integration is an optional package
The core SHALL build, start and provide reference CLI, durable storage and managed local messaging with no native harness extension installed. Pi, Claude, Agy and OpenCode support SHALL be separately packaged integrations, including any approved host hook and adapter code. A supported host package SHALL depend only on published ports and wire contracts, not private daemon modules.

#### Scenario: No native harness installed
- **WHEN** the operator starts a clean core with every optional extension absent
- **THEN** standalone CLI and managed Unix messaging remain usable and unsupported host features are reported without probing or starting a harness

#### Scenario: Install a separately built host package
- **WHEN** an independently built Pi pull adapter is installed into an unchanged production daemon
- **THEN** the package is usable via public contracts without a core rebuild, identity installed by naming convention, or special-case dispatch for its package ID

### Requirement: Approved immutable executable package
An executable extension SHALL be explicitly approved trusted local code. Stage a local package under an immutable version/digest; validate strict manifest, platform/API range, pinned runtime, executable/argv, dependencies/digests, declared grants and budgets before launch. Refuse undeclared entry paths and capabilities. Installation SHALL NOT run project/package scripts, auto-fetch, expand requested rights, or activate from repository discovery.

#### Scenario: Unknown or changed package
- **WHEN** a digest, dependency, launch path, API compatibility or requested privilege differs from the approved profile
- **THEN** no executable is started and prior core and unrelated extension functions remain available

### Requirement: Supervised executable plugins use a public bounded protocol
In managed v1, an operator-authorized supervisor outside the daemon process SHALL spawn exact approved argv without a shell and with minimal environment and controlled cwd. Use private framed IPC and versioned runtime-decoded messages with bounded size, rates, deadlines and diagnostics. Do not inherit daemon DB files, lock descriptors or service credentials. The daemon SHALL NOT import or run extension code in process.

#### Scenario: Trusted code limitation
- **WHEN** the operator previews a same-user executable installation
- **THEN** the UI or CLI explains that supervision limits failure coupling, not hostile same-user OS access; execution of untrusted packages requires a different, independently verified OS boundary and is not supported in v1

#### Scenario: Broken child
- **WHEN** one child hangs, exits, emits oversized frames or floods stderr
- **THEN** the supervisor contains the IPC/output failure, reports that extension unavailable, and does not block the daemon or leak raw diagnostic bodies

#### Scenario: Standalone runtime stays complete
- **WHEN** an executable adapter is enabled in a standalone profile
- **THEN** the runtime reports unsupported without spawning it; standalone CLI and applicable data packs still work

### Requirement: Private handshakes do not mint authority
Validate package digest, protocol compatibility, launch nonce and current profile generation on the private channel before enabling operations. Effective access SHALL be the approved package grant intersected with the current principal, root, project, role and bound session. Advertised capabilities, child PID, MCP registration and transport pings SHALL NOT mint session, lease or work authority.

#### Scenario: Live child with dead or unverified host
- **WHEN** a plugin keeps sending requests after its bound host exits, reuses a PID or supplies unverified native session data
- **THEN** the daemon refuses live binding and renewal; an independently authorized pull can still work if appropriate and durable state remains available

### Requirement: Executable adapter v1 scope and first release witness
The v1 distribution SHALL include independently installable Pi, Claude, Agy, OpenCode and Web UI packages. Pi is the first independent managed pull witness. Native heartbeat requires independently approved host evidence outside model turns. Grant only scoped messaging, explicit ACK where authorized, and narrow lifecycle evidence; no autonomous wake, workflow claims, model change, process or Git effects, or additional MCP tools.

#### Scenario: Package set is complete
- **WHEN** the v1 distribution is assembled
- **THEN** the core and all five optional packages are present, each lists its tested operation forms and supported hosts, and an unverified form is not stated as supported

#### Scenario: Real out-of-tree adapter
- **WHEN** the approved Pi adapter is installed on a clean managed root alongside an approved non-MCP client
- **THEN** it can verify binding, renew outside model turns, pull scoped mail, explicitly ACK and detach; the non-MCP path interoperates without MCP registration and neither read starts a turn

### Requirement: Atomic activation and grant retirement
Stage and validate a complete profile before atomic activation. Upgrade, disable or rollback SHALL revoke old grants and retire old IPC generations; delayed requests are fenced at commit. Retain approved content digests and receipts as evidence, never stale authority. The supervisor may stop only its own adapter child; daemon/adapter failure does not kill a harness, reassign work, refund unknown admission or replay external effects.

#### Scenario: Lost reply during replacement
- **WHEN** an ACK commits before its reply is lost and the adapter is then replaced
- **THEN** an authorized retry with the original operation ID recovers the original outcome, an old channel cannot commit a new action, and rollback never rewinds durable state

### Requirement: Data-only packs remain separately installable
Support an explicitly installed independent data pack with namespaced presets over one curated read-only operation and digest-pinned role cards. The pack SHALL NOT run code, evaluate expressions, widen query scope, add public MCP tools, shadow stable commands, perform hidden ACK or confer role authority. The core reauthorizes the resolved operation on every use.

#### Scenario: Handoff-kit tracer
- **WHEN** a separately authored handoff-kit adds an unread inbox view and role-card preview
- **THEN** it installs without a core change and works in supported standalone and managed profiles without a state change or model turn
