# Spec Delta: extension-framework

## Purpose

A Pi-style in-process extension framework over a small, non-extensible kernel, working the same in standalone mode (the CLI process writes) and managed mode (the Managed Daemon writes).

## ADDED Requirements

### Requirement: Non-extensible kernel
The kernel SHALL own storage, transactions, single-writer order, generations, identity and attestation (including proof minting), authorization and binding checks, provisioning, session lifecycle and status reads, recover and prune, the observation channel, delivery and wait, the mail service with its allowlist, block and trust enforcement, and the extension loader. No extension SHALL register, replace, disable or wrap a kernel command.

#### Scenario: Kernel runs with no extensions
- **WHEN** the bus starts with every builtin disabled and no externals, in standalone and in managed mode
- **THEN** register, whoami, status, heartbeat and recover work, and the commands of disabled builtins are refused as unsupported

#### Scenario: Extension cannot take a kernel action
- **WHEN** an extension registers `register`, `grant.adapter` or `attest.mint`
- **THEN** that extension fails to load and the kernel command is unchanged

### Requirement: Kernel wraps every extension write
Every extension command SHALL pass through kernel authorization, operation receipts, op-id conflict checks, fingerprints, capacity limits and audit exactly as kernel commands do. Extensions SHALL NOT bypass, replace or read these mechanisms.

#### Scenario: Extension writes are receipted
- **WHEN** an external fixture write command is retried with the same op id and arguments in either mode
- **THEN** the second call returns the stored result without running the handler again, and a retry with different arguments is refused as an operation conflict

### Requirement: Extension module contract
An extension SHALL be a TypeScript or JavaScript module whose default export is a factory receiving the extension API. During the factory call it MAY register commands and notify handlers, and, as a builtin with the declared capability, gates and views. Registrations SHALL take effect only if the factory settles successfully.

#### Scenario: Factory throws
- **WHEN** an external fixture's factory registers one command and then throws
- **THEN** none of its commands exist, the load status reports the failure, and every other extension and the kernel work in both modes

### Requirement: Extension factory deadline is cooperative, registration closes on settle
The factory MAY be asynchronous, subject to a cooperative registration timeout only: the load deadline is checked at yield and registration points, so a factory that yields to the event loop past the deadline is dropped, its staged registrations discarded and late registration refused. Registration after settling SHALL be refused.

#### Scenario: Late registration refused
- **WHEN** an extension keeps the API object and tries to register a command after its factory has settled
- **THEN** the registration throws and the catalogue is unchanged

#### Scenario: Factory outlives the deadline
- **WHEN** an external fixture's async factory yields to the event loop, has not settled within the load deadline, and later tries to register
- **THEN** the extension is dropped and reported, its staged registrations are discarded, the late registration throws, and every other extension and the kernel work in both modes

### Requirement: Extension deadline does not preempt blocking factories or module import
A factory that blocks the event loop without yielding SHALL NOT be preempted by the deadline — the deadline timer cannot fire while it blocks, startup stalls, and it may register despite exceeding the deadline in wall-clock terms. The preceding module import/evaluation SHALL NOT be covered by the deadline at all (the staged file-size cap bounds bytes, not evaluation time).

#### Scenario: Blocking factory and module import precede the deadline
- **WHEN** a factory blocks the event loop without yielding past the deadline, or module import/evaluation runs before the factory call
- **THEN** the factory is not preempted by this deadline (the timer cannot fire while it blocks, startup stalls, and it may register despite exceeding the deadline in wall-clock terms), and module import/evaluation is not covered by this deadline (the staged file-size cap bounds bytes, not evaluation time)

### Requirement: Handlers are synchronous and see no raw state
A command handler SHALL run synchronously inside the kernel transaction. It SHALL receive the authenticated caller, the mode, an injected clock and id source, a deep-frozen redacted snapshot, and only the write operations its manifest capabilities allow. Handlers SHALL NOT receive the database handle, the raw project state, other extensions' state, bindings, tokens, receipts or the operator credential. A handler that returns a promise or thenable SHALL be treated as an extension fault.

#### Scenario: Snapshot is frozen
- **WHEN** an external fixture handler tries to modify an object in its snapshot
- **THEN** the modification throws or has no effect, and the stored project state is unchanged in both modes

#### Scenario: Async handler refused
- **WHEN** a fixture handler returns a promise
- **THEN** the call fails with an extension fault naming the extension, the transaction rolls back, and no receipt is stored

#### Scenario: Redacted peers
- **WHEN** an external fixture handler with peer-read capability reads peers
- **THEN** it sees peer ids, aliases, roles, vendors and liveness, and no process ids, start times, grants or incarnation keys

#### Scenario: Deterministic ports
- **WHEN** a test injects a fixed clock and id source and runs the same fixture command twice in fresh roots
- **THEN** both runs produce identical results and stored state

### Requirement: External write scope
In phase 1, an external extension SHALL change durable state only through its own namespaced project state slice and the kernel mail service. Mail sent through the mail service SHALL always come from the calling session and SHALL pass the same allowlist, block, trust and firewall checks as a direct send. Core project sections (peers, mail, claims, leases, leader, tasks, artifacts, usage) SHALL be changed only by the kernel or their owning builtin through typed, validated operations.

#### Scenario: Own state round trip
- **WHEN** an external fixture write command stores a value in its own slice and a read command reads it, in standalone and in managed mode
- **THEN** the value round-trips, and no other extension's slice or core section changed

#### Scenario: Mail through the kernel service
- **WHEN** an external fixture sends mail to a peer that has blocked the caller
- **THEN** the send is refused exactly as a direct send would be, and the whole command rolls back

#### Scenario: State slice cap
- **WHEN** an external fixture writes a slice larger than the per-extension cap
- **THEN** the command is refused, and the previous slice value remains

#### Scenario: Disabled extension keeps its data
- **WHEN** an external fixture is disabled and later re-enabled
- **THEN** its slice is retained, ignored while disabled, and readable again after re-enable

### Requirement: Atomic extension commands
All write operations issued by one handler call SHALL commit together with the receipt and audit row, or not at all. Phase 1 SHALL NOT build or retain a separate per-operation effect log: operations are validated and applied directly to the kernel transaction draft, which is the record within the transaction. If any operation is rejected, or the handler throws, the transaction SHALL roll back with no partial state, no receipt and no hint.

#### Scenario: Second operation rejected
- **WHEN** a fixture handler writes its own slice and then sends mail that the kernel rejects
- **THEN** neither the slice write nor any mail is stored, in both modes

### Requirement: Notify events
The kernel SHALL deliver notify events (command committed, mail committed, peer registered, peer stopped, leader changed; daemon start and stop in managed mode only) only after the originating transaction commits, in load order then registration order, with frozen payloads. Handler-emitted events SHALL be dropped on rollback. A throwing notify handler SHALL be logged with the extension name and SHALL NOT affect the committed result or other handlers.

#### Scenario: Rolled-back command emits nothing
- **WHEN** a fixture handler emits an event and then fails
- **THEN** no notify handler receives the event

#### Scenario: Throwing notify handler
- **WHEN** one fixture's mail-committed handler throws on every event
- **THEN** sends still commit and return success, and a second fixture's handler still receives every event, in both modes

### Requirement: Gates are builtin-only and fail closed
Gate events (before a command runs, before mail is sent) SHALL be available only to builtin extensions that declare the gate capability. A gate SHALL run synchronously inside the transaction, after the kernel's own checks, and SHALL NOT loosen them. A gate that denies, throws, returns a promise or returns a malformed verdict SHALL refuse the operation and roll it back, with no receipt stored. An external extension that registers a gate SHALL fail to load.

#### Scenario: Gate throws
- **WHEN** a builtin test fixture's before-send gate throws
- **THEN** the send is refused, no mail is stored, and a retry with the same op id runs the gate again

#### Scenario: External gate refused
- **WHEN** an external fixture registers a gate
- **THEN** the external fixture is not loaded and its load status names the builtin-only capability

### Requirement: Manifest and compatibility
Every extension SHALL have a manifest declaring name, version, API version, kind (builtin or external), host (in-process or worker), entry module, required extensions, capabilities and, for externals, a digest per file. The loader SHALL refuse a different API version, the reserved worker host, a digest mismatch, builtin kind outside the release tree, undeclared capability use, or a builtin-only capability on an external. A refusal SHALL skip only that extension and its dependents.

#### Scenario: Wrong API version
- **WHEN** an external fixture declares an API version the kernel does not implement
- **THEN** it is skipped with that reason in the load status, and the bus otherwise works in both modes

#### Scenario: Worker host reserved
- **WHEN** an external fixture declares the worker host
- **THEN** it is skipped as unsupported host, and no worker or child process is started

#### Scenario: Digest mismatch
- **WHEN** one byte of a staged external fixture changes after it was enabled
- **THEN** the next load skips it for digest mismatch, and no code from it runs

### Requirement: Discovery and settings
External extensions SHALL be discovered only in the operator's global extension directory, which SHALL be same-UID, owner-only, and outside any project and the bus root. Project-local extension directories SHALL NOT be loaded.

#### Scenario: Project-local extension ignored
- **WHEN** a project directory contains an extension directory with a valid extension
- **THEN** it is not loaded in either mode and nothing from it runs

### Requirement: Settings toggles and load order
A settings file in the global extension directory SHALL list enabled externals by name and pinned digest, and MAY toggle builtins with `+builtin:<name>` and `-builtin:<name>` entries. Builtins SHALL load by default. Load order SHALL be kernel, then builtins in release order, then externals in settings order, each respecting declared requirements.

#### Scenario: Disable a builtin
- **WHEN** settings contain `-builtin:usage` and the bus restarts
- **THEN** usage commands are refused as unsupported in both modes and are absent from CLI help and MCP, while every other builtin works

#### Scenario: Unpinned external ignored
- **WHEN** settings list an external by name without a digest, or with a digest that has no staged copy
- **THEN** it is skipped and reported, and the kernel and builtins load normally

#### Scenario: Missing requirement
- **WHEN** an external fixture requires an extension that is disabled
- **THEN** the fixture is skipped with the missing requirement named

### Requirement: Operator-only installation and enablement
Staging, enabling, disabling and editing extension settings SHALL require the operator credential and SHALL NOT be reachable through bus RPC, MCP, the supervisor or any session, adapter or view principal. Inspection SHALL show the digest, declared capabilities and a warning that in-process extensions run unisolated with the bus writer's permissions. Installation SHALL NOT fetch from the network or run package scripts. There is no signing.

#### Scenario: Session cannot enable
- **WHEN** a session-profile caller runs the enable command, or any MCP or RPC caller attempts an equivalent operation
- **THEN** it is refused and the settings file is unchanged

#### Scenario: Inspect warns
- **WHEN** the operator inspects a staged external fixture
- **THEN** the output lists its digest and capabilities and states that it runs unisolated inside the bus writer

### Requirement: Extensions load in the writing process
Extensions SHALL be loaded by the process that writes the database: the Managed Daemon's executor in managed mode, and the CLI process in standalone mode. In managed mode, extension changes SHALL take effect only at the next daemon start, which is a new daemon generation. In standalone mode, each invocation SHALL load the current settings. Each loaded extension's load status SHALL be readable by the operator.

#### Scenario: Enable takes effect at restart
- **WHEN** the operator enables an external fixture while a Managed Daemon runs
- **THEN** the fixture's commands are unavailable until the daemon restarts, and available after restart under a new generation

#### Scenario: Standalone picks up settings
- **WHEN** the operator enables an external fixture in standalone mode
- **THEN** the next CLI invocation can run the fixture's commands

#### Scenario: Load status
- **WHEN** the operator reads extension status after loading a good fixture and a bad fixture
- **THEN** it lists each extension with its state (loaded or skipped), reason, API version, digest and capabilities, and the read is not available to session principals or over MCP

### Requirement: Failure isolation
A failing extension SHALL NOT corrupt stored state or disable other extensions or the kernel. A handler throw SHALL refuse only that call, with an error naming the extension, and SHALL roll back. A load failure SHALL skip only that extension and its dependents. The phase-1 release SHALL document that a synchronous hang inside an in-process extension stalls the writer and is not contained.

#### Scenario: Throwing handler in managed mode
- **WHEN** a fixture command throws on every call in a running Managed Daemon
- **THEN** each call fails with an extension fault, the daemon keeps serving other commands, and project state is unchanged

### Requirement: Phase-1 framework proof
The phase-1 release SHALL load the builtin extensions and at least one external fixture extension in tests, in both standalone and managed mode on macOS. It SHALL include failing fixtures for a factory throw, a handler throw, an async handler, a bad API version, a worker host, a digest mismatch, a gate throw and an external gate. No builtin SHALL use the temporary privileged state escape hatch at phase-1 exit, and the escape hatch SHALL NOT exist in the released API.

#### Scenario: Escape hatch count
- **WHEN** the phase-1 exit check counts builtins that declare or use the privileged state capability
- **THEN** the count is zero and the API exports no privileged capability
