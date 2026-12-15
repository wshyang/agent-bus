# Spec Delta: command-registry

## Purpose

One authoritative catalogue of bus commands from which every front door, the mode fence and the scope allowlists derive, in both standalone and managed mode.

## ADDED Requirements

### Requirement: Single command catalogue
The bus SHALL hold exactly one catalogue entry per service command, stating its action, owner (kernel, builtin or external), argument schema, CLI positional order and flags, access (read or write, possibly argument-dependent), mode applicability, permitted principal kinds and optional MCP exposure. CLI parsing, validation, access classification, the managed fence, scope allowlists, MCP tools and the supervisor's operation check SHALL derive from it alone.

#### Scenario: Derived surfaces agree
- **WHEN** a test enumerates the catalogue and compares it with the CLI forms, the read set, the managed fence, the adapter and view allowlists and the MCP tool list
- **THEN** every surface is a pure function of the catalogue, and adding one test-only catalogue entry changes each surface accordingly with no other edit

#### Scenario: Unknown action
- **WHEN** a caller in either mode sends an action that has no catalogue entry
- **THEN** the request is refused as an unsupported operation before any authorization, state read or extension code runs

### Requirement: Registry refactor preserves behaviour
Introducing the catalogue SHALL NOT change any observable behaviour of existing commands in either mode. This covers accepted forms and flags, the arguments that are refused, error precedence, the managed-fenced set, the adapter and view allowlists, the MCP tool set, receipts and audit rows.

#### Scenario: Managed fence equals the legacy fence
- **WHEN** the managed-fenced set is derived from the catalogue at the registry checkpoint
- **THEN** it equals claim, release-claim, fanout, cancel, every swarm, tasks, lease, leader and model command, plus any send addressed to a `queue:` target, and nothing else

#### Scenario: Allowlists equal the legacy allowlists
- **WHEN** the adapter and view allowlists are derived at the registry checkpoint
- **THEN** adapter principals may call exactly status, inbox (without auto-ack), send, ack, heartbeat, whoami, attest.mint, demand, signal and publish; view principals may call exactly projection

#### Scenario: Existing suite unchanged
- **WHEN** the existing clean-room test suite runs on macOS after the registry checkpoint in both modes
- **THEN** it passes with no edited expectations

### Requirement: Arguments validated by schema
Every service command's arguments SHALL be validated against its catalogue schema before authorization. Unknown options, missing values, non-`true` boolean flags and internal-only fields supplied on the CLI SHALL be refused. Internal-only fields are client-computed hashes that are never a CLI flag.

#### Scenario: Unknown option refused in both modes
- **WHEN** a CLI caller passes an option the command does not declare, in standalone and then in managed mode
- **THEN** both refuse it before any state change, and no receipt is written

#### Scenario: Internal field cannot be set from the CLI
- **WHEN** a CLI caller passes `--tokenHash` or `--proofHash`
- **THEN** the CLI refuses the flag

### Requirement: Mode applicability is data
Each catalogue entry SHALL declare whether it runs in standalone mode and in managed mode. Managed applicability may be a predicate over arguments. A command not applicable in the current mode SHALL be refused before scope resolution and before any handler or gate runs. Changing a command's applicability SHALL require only a change to its catalogue entry.

#### Scenario: Flip one command's managed applicability
- **WHEN** a test fixture marks a previously fenced command managed-applicable
- **THEN** managed mode accepts it with no change outside that entry, and the derived-fence test reports exactly that difference

#### Scenario: Refusal precedes the handler
- **WHEN** a managed caller invokes a command that is not managed-applicable
- **THEN** it is refused as disabled in managed mode, no handler or gate is invoked, and no receipt is stored

### Requirement: Scope grants are data
Each catalogue entry SHALL declare, per principal kind (owner, session, adapter, view), whether that kind may call it fully, only in its read form, or not at all. The kernel SHALL enforce the grant after resolving the caller's binding and before any handler. An out-of-process package's effective operations SHALL be its approved grant intersected with the catalogue's allowlist for its principal kind.

#### Scenario: Adapter limited to the read form
- **WHEN** an adapter principal calls inbox with auto-ack
- **THEN** the call is refused for adapter scope, while inbox without auto-ack succeeds

#### Scenario: Supervisor grant cannot exceed the catalogue
- **WHEN** an approved adapter package's manifest grants an operation that the catalogue does not allow for adapter principals
- **THEN** the supervisor refuses frames for that operation and the daemon would refuse it too

### Requirement: MCP tools derive from the catalogue
The MCP front door SHALL list as tools only the catalogue entries marked for MCP that the caller's principal kind may call. Each tool's input shape SHALL be its preserved transport contract, validated against the entry's argument schema at load (fail closed on mismatch); tool naming, read/write annotation and visibility SHALL derive from the catalogue entry.

#### Scenario: Tool list at the registry checkpoint
- **WHEN** an MCP client lists tools after the registry checkpoint
- **THEN** the ticket-20 tool set (17 tools) is listed for a caller kind permitted to call them, each shape validated against its catalogue entry at load; the 4 legacy shapes (inbox, status, send, ack) are byte-identical to their pre-registry transport contracts

Superseded (owner sign-off A, 2026-12-15): the listed set is now the ratified 38-tool surface (ticket 37 sign-off in `.scratch/cleanroom-parity/issues/37-reopen-mcp-surface.md`); the 17-tool expectation above is the historical registry-checkpoint state.

#### Scenario: Disabled owner removes the tool
- **WHEN** the builtin that owns an MCP-marked command is disabled and the bus restarts
- **THEN** the tool is absent from the MCP list, and calling it is refused as unsupported

### Requirement: MCP write tools require an operation, external commands stay off MCP
Write tools SHALL require an explicit operation id. Extension commands registered by external extensions SHALL NOT be listed as MCP tools in phase 1.

#### Scenario: Write tool without op
- **WHEN** an MCP client calls a write tool without an operation id
- **THEN** the call is refused without committing

### Requirement: Catalogue description for managed front doors
In managed mode, front-door processes that do not load extensions SHALL obtain the commands of external extensions from the Managed Daemon through a read-only description of the catalogue filtered to the caller's principal kind. Kernel and builtin commands SHALL be known to front doors without a daemon round trip.

#### Scenario: External command from a managed CLI client
- **WHEN** an external extension command is enabled in the Managed Daemon and a session CLI client invokes it with positionals
- **THEN** the client maps positionals using the daemon's description and the command runs; a kernel command such as status runs without a description request

#### Scenario: Description is scope-filtered
- **WHEN** an adapter principal requests the catalogue description
- **THEN** it lists only commands allowed for adapter principals

### Requirement: Action names do not collide
Each action name SHALL have exactly one owner. External extension actions SHALL be prefixed with the extension's name and a dot. An extension that registers an action already owned, or an unprefixed external action, SHALL fail to load as a whole. The earlier owner is unaffected.

#### Scenario: Shadowing attempt
- **WHEN** an external extension registers `send`
- **THEN** the extension is not loaded, its other registrations are absent, and the kernel and builtin `send` behave as before in both modes
