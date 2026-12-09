# Spec Delta

## Purpose

Provides one local, data-driven harness for discovering and maintaining skills across supported AI coding harnesses. Skill definitions remain independently extensible without changing the manager for each new skill.

## ADDED Requirements

### Requirement: Skill definitions are data-driven
The manager SHALL discover and validate one JSON definition per skill without requiring code changes when a definition is added or removed. Definitions SHALL be declarative metadata and SHALL NOT contain executable commands or skill prompt content.

#### Scenario: New skill definition is discovered
- **WHEN** a valid skill JSON definition is added to the catalog
- **THEN** the manager lists that skill using its declared sources and supported harness targets without a code change

#### Scenario: Harness-specific skill source is declared
- **WHEN** a definition declares a source override for one of its supported targets
- **THEN** the manager uses that target's source for acquisition and never substitutes another target's variant

#### Scenario: Invalid or executable definition is encountered
- **WHEN** a definition is malformed, uses an unknown adapter, targets an unsupported harness, or contains an executable command
- **THEN** the manager reports the definition as invalid and does not execute it or mutate any installation

### Requirement: Installed skills are detected per harness
The manager SHALL discover per-user skill installations for Agy, Claude, Pi, and OpenCode and display installed state separately for each skill/harness pair. Project-local locations SHALL only be included when explicitly requested.

#### Scenario: Skill is installed for one harness
- **WHEN** a skill is found in one harness's supported user-level location but not another's
- **THEN** only the installed skill/harness pair is shown as installed and preselected

#### Scenario: Project-local discovery is requested
- **WHEN** the user explicitly enables project-local discovery for a real project directory under `HOME`
- **THEN** supported project-local skill locations are included without changing the default per-user discovery scope

#### Scenario: Unsafe project root is requested
- **WHEN** the requested project directory is outside `HOME`, missing, or has a symlink component
- **THEN** the manager rejects project scope before writing any files

### Requirement: Selection distinguishes updates from installs
The manager SHALL treat a selected, detected skill/harness pair as an update target and a selected, missing pair as an install target. It SHALL preview the resulting actions before mutation.

#### Scenario: Existing skill is selected
- **WHEN** the user selects a skill already installed for a target harness and confirms the preview
- **THEN** the manager updates that installation toward the source version declared in the skill definition

#### Scenario: Missing skill is selected
- **WHEN** the user selects a skill not installed for a target harness and confirms the preview
- **THEN** the manager installs that skill for that target harness

### Requirement: Skill sources and harness targets use explicit adapters
The manager SHALL support declared local-directory, Git, npm package, skills CLI/registry, and supported marketplace sources, and SHALL target Agy, Claude, Pi, and OpenCode through explicit adapters. Unsupported source/target combinations SHALL be reported without attempting an install.

#### Scenario: A supported remote source is selected
- **WHEN** a Git, npm, skills CLI, or supported native marketplace adapter requires network access
- **THEN** the manager identifies the exact operation and asks for user confirmation before fetching it; cached marketplace sources remain local-only

#### Scenario: Source archive is malformed, unsafe, or oversized
- **WHEN** an npm archive has invalid metadata, an unsafe path/link, too many entries, or exceeds actual expanded-byte limits
- **THEN** the manager rejects that source item without writing outside staging or crashing

#### Scenario: Pinned skills CLI content drifts
- **WHEN** the skill CLI materializes content whose normalized tree digest differs from `content_sha256`
- **THEN** the manager rejects the staged content and leaves all target installations unchanged

#### Scenario: Native marketplace installation is required
- **WHEN** a selected source requires a supported harness-native installer command
- **THEN** the manager invokes only the adapter's allowlisted argument vector after user confirmation and never evaluates a command from JSON

#### Scenario: Command is only discoverable through relative PATH entries
- **WHEN** an allowlisted executable or runtime dependency can only be found through a relative or current-directory PATH entry
- **THEN** the manager refuses the lookup and uses only absolute PATH entries for previews and child execution

### Requirement: Plugin installation is opt-in
The manager SHALL install only the declared skill content by default. A full marketplace plugin containing a skill and other components SHALL only be installed when the definition explicitly declares full-plugin mode, a native adapter verifies the pinned version, and the user confirms that action. If no such adapter is available, the manager SHALL report the full-plugin entry as unsupported and perform no mutation.

#### Scenario: Marketplace bundle contains extra components
- **WHEN** a selected marketplace bundle includes hooks, tools, or other plugin components and its definition is skill-only
- **THEN** the manager installs the skill content without enabling the extra components

#### Scenario: Full plugin mode is declared
- **WHEN** a definition explicitly requests full-plugin mode and a version-pinned native adapter is available
- **THEN** the preview identifies the additional components and the manager installs them only after explicit confirmation

#### Scenario: Full plugin installer is unavailable
- **WHEN** a definition requests full-plugin mode but no version-pinned native adapter is available
- **THEN** the manager reports the entry as unsupported and performs no mutation

### Requirement: Local changes are protected
The manager SHALL detect destination conflicts and SHALL NOT silently replace files that differ from the declared source or contain local edits. It SHALL preserve the existing installation unless the user explicitly confirms replacement.

#### Scenario: Destination has conflicting edits
- **WHEN** an update would replace destination files that differ from the source baseline
- **THEN** the manager reports the conflict, previews the affected files, and leaves them unchanged unless the user confirms replacement

#### Scenario: Harness-specific variants share a destination
- **WHEN** selected harness-specific source variants resolve to one shared skill directory
- **THEN** the plan marks the variants as conflicting and writes neither variant to that directory

#### Scenario: Existing skill is managed by a package or symlink
- **WHEN** discovery finds the skill inside an extension package or through a symlink and no verified native updater applies
- **THEN** the manager shows it as installed but does not write through the link or modify the package

#### Scenario: OpenCode discovers a Claude-compatible skill
- **WHEN** discovery finds a skill under OpenCode's Claude-compatible `.claude/skills` root
- **THEN** it is shown as installed and read-only; the manager does not update it through that shared root

#### Scenario: Destination changes while source is staged
- **WHEN** the destination content hash differs from its pre-acquisition snapshot after source acquisition or before the atomic swap
- **THEN** the manager aborts before the atomic swap and preserves the changed destination

#### Scenario: Destination tree is unreadable
- **WHEN** a non-opaque file or directory in an existing destination cannot be fully enumerated or read, even if replacement is explicitly approved
- **THEN** hashing fails closed before source acquisition or replacement, and the existing destination remains unchanged

#### Scenario: Destination contains source-excluded metadata
- **WHEN** an existing destination contains `.git` or `.DS_Store` entries that normalized source hashes ignore
- **THEN** the manager hashes an opaque presence marker and requires conflict approval before replacing the metadata paths

#### Scenario: Destination contains a large Git object store
- **WHEN** an existing destination's `.git` directory exceeds skill file or byte limits
- **THEN** the manager records the opaque marker without traversing or hashing Git object contents and still requires conflict approval before replacement

#### Scenario: Destination metadata at the skill size limit
- **WHEN** an existing destination is exactly at the skill file or byte limit and gains `.git` or `.DS_Store` metadata
- **THEN** the manager records the opaque markers within the separate metadata bound and prompts on conflict instead of failing closed as unreadable

#### Scenario: Backup restoration runs despite staging cleanup failure
- **WHEN** replacement and staging cleanup fail after the previous destination has moved to backup
- **THEN** the manager attempts to restore the previous destination and reports cleanup failures without hiding the primary failure

#### Scenario: Manager state parent is a symlink
- **WHEN** a state directory component resolves through a symlink
- **THEN** the manager rejects the state path before reading or writing outside its configured state root

#### Scenario: User declines a mutation
- **WHEN** the user declines a network, installer-command, or filesystem-write confirmation
- **THEN** the corresponding operation is not performed and existing skill files remain unchanged

### Requirement: Manager operations are isolated from the coordination bus
The skill-management harness SHALL keep source acquisition and skill installation separate from agent-bus messaging and Session lifecycle. It SHALL NOT create or register an agent-bus Session.

#### Scenario: Skill manager is launched
- **WHEN** the user runs the skill-management harness
- **THEN** it performs only the selected skill-management workflow and does not create agent-bus bus state or register a Session

#### Scenario: Installer receives an unknown harness name
- **WHEN** install or uninstall receives a harness name outside its exact allowlist
- **THEN** it rejects the argument before touching harness or runtime paths
