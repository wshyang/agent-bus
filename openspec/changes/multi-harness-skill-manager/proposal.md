# Proposal

## Why

Skills are currently scattered across harness-specific directories, package managers, marketplaces, Git repositories, and local copies. Users need one interactive place to see which skills each harness already has and safely update those installations; adding or removing a skill should be a data change, not a code change.

## What Changes

- Add a standalone Python 3, standard-library skill-management harness with an interactive checkbox UI for Agy, Claude, Pi, and OpenCode. It discovers per-user installations by default, includes project-local locations only with explicit `--project` scope, starts detected skill/harness pairs checked, and distinguishes updates from installs.
- Store one validated JSON descriptor per skill in the repository. The manager discovers definitions from disk; definitions select supported adapters and contain metadata, provenance, versions/refs, and target harnesses. Where harness copies differ, a definition may declare a source override per target. Descriptors never contain executable command strings or skill prompt content.
- Support local directories, Git repositories, npm packages, the skills CLI/registry, and supported cached marketplace sources through explicit source adapters. Use per-harness target adapters for discovery and installation. A skill-only install is the default; a full marketplace plugin requires an explicit descriptor mode, a version-pinned native adapter, and user confirmation; until then, full-plugin entries are detection-only.
- Preview changes before writing. Detect conflicting local edits and preserve them unless the user explicitly confirms replacement. Require user confirmation before network access, native harness/package-manager commands, and filesystem mutations.
- Keep the manager's network and subprocess exception narrowly scoped to its allowlisted adapters; the agent-bus coordination core remains local-only. Update policy documentation and audit tests to make that boundary enforceable.
- Seed the catalog from the observed common set: agent-bus, agent-team-protocol, ponytail, OpenSpec propose/apply, GitNexus CLI/debugging/review, and Greenfield verify/implement; also include audit-prompt definitions for ECC Rust patterns/testing/security review, modularity review, improve-codebase-architecture, and adversarial-review. Represent ECC's `rust-reviewer` agent only through a clearly labeled full-plugin descriptor, never as a skill-only install.

## Capabilities

### New Capabilities
- `skill-management`: Discover, select, install, and update declared skills across supported harnesses using per-skill JSON definitions and explicit source/target adapters.

### Modified Capabilities
- None. The repository currently has no base OpenSpec capability specs.

## Impact

- New standalone entry point and JSON catalog in the repository; runtime packaging must include both.
- New discovery/source/target adapter code and standard-library tests using temporary homes and stub executables.
- Updates to `install.sh`, `openspec/config.yaml`, the network/process hygiene tests, `GLOSSARY.md`, and documentation to distinguish the skill manager's opt-in source operations from the zero-network agent-bus core and from an agent-bus Harness Session.
- External systems are limited to user-selected Git/npm/skills-CLI/marketplace sources and the four user's harness skill/plugin locations. No third-party Python dependency is added.

The skill manager is a harness for skill distribution only; it does not host model conversations or register as an agent-bus Harness Session.
