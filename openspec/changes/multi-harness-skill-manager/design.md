# Design

## Context

See `proposal.md` for motivation and scope. The repo already has a stdlib `curses` TUI, a Python CLI launcher, per-harness install scripts, and tests that isolate installers with a temporary `HOME` and fake executables. There is no existing skill catalog. The current project policy is offline and forbids starting other harness CLIs; the approved change is a narrow exception for this skill manager only.

The glossary's capitalized `Harness` is an AI coding runtime that can host a Session. This manager is a skill-distribution harness, not a runtime and not an agent-bus Session.

## Goals / Non-Goals

**Goals:**
- Keep the manager stable as skill definitions are added or removed.
- Separate source acquisition from per-harness discovery and installation.
- Make existing skill/harness installations visible and safe to update.
- Keep external execution explicit, bounded, auditable, and testable.

**Non-Goals:**
- Run models or execute skill prompt content.
- Manage arbitrary harness extensions, hooks, or plugins by default.
- Treat unknown marketplaces or source types as implicitly supported.
- Make agent-bus message transport or Session lifecycle network-capable.

## Decisions

### Standalone Python manager and catalog

Add `bin/skill-manager` and `skill-definitions/<skill-id>.json`. The runtime bundle installed by `install.sh` includes both; the installer links a user-facing executable. The manager is separate from the `agent-bus` subcommand tree and does not create bus state. The existing pure-stdlib approach is retained.

Each JSON file is a validated descriptor, not a skill prompt. It declares stable identity, printable display text, a default source plus optional per-target source overrides, supported target harnesses, install mode, and provenance. Every source entry uses the same pinned revision or local-path validation: Git requires a full 40/64-character commit SHA; npm and marketplace sources require exact semantic versions; skills-CLI sources pin the expected skill-tree SHA-256 because the CLI does not accept an immutable ref; local paths cannot traverse parents. The manager enumerates regular files deterministically, bounds each definition to 1 MiB, and reports malformed, deeply nested, or unsupported descriptors without executing commands. A target-specific source override is allowed only for a declared target and is never silently substituted from another harness. Source adapters are selected from code-owned identifiers; JSON cannot contain shell snippets or arbitrary executable paths. Adding a skill that uses an existing adapter is data-only; adding a source or target adapter requires code.

### Source and target adapters are separate

Source adapters acquire a skill bundle from a local directory, Git commit, npm package, skills CLI/registry, or supported cached marketplace. Target adapters use these user-level roots: Agy `~/.gemini/config/skills` (also detect `~/.gemini/antigravity/skills`), Claude `~/.claude/skills`, Pi `~/.pi/agent/skills` and shared `~/.agents/skills`, and OpenCode `~/.config/opencode/skills`, `~/.agents/skills`, plus the read-only Claude-compatible `~/.claude/skills` discovery root. Project-local roots are opt-in via `--project` and must be real directories under `HOME`: Agy, Pi, and OpenCode use `<project>/.agents/skills`; Claude uses `<project>/.claude/skills`; OpenCode detects the Claude-compatible project root read-only. Definitions declare compatible targets; the manager does not assume every source can install into every harness.

Claude Code and Antigravity plugin skill trees are detected as plugin-managed installs; exact local plugin caches can supply pinned marketplace content. Pi npm package copies are also detected. These external package/plugin paths are read-only in the skill-only target adapter: the manager never edits through symlinks or mutates an extension package as if it were a standalone skill. Remote marketplace installation and full-plugin mutation require a provider-specific native command; until that exact argv is implemented and tested, those operations fail closed. An unsupported or unverified provider/target pair fails closed with a useful message. A new marketplace requires a code adapter, not executable JSON.

Skill-only extraction is the default. A descriptor may request full-plugin installation only for a provider with a version-pinned native adapter; the preview must enumerate that expanded scope and the user must confirm it. Until such an adapter is verified, the manager detects and labels cached full plugins but does not install or update them. The seeded audit set includes ECC `rust-patterns`, `rust-testing`, and `security-review`, `modularity/review` plus its `balanced-coupling` and `document` dependencies, `improve-codebase-architecture`, and `adversarial-review`. ECC `rust-reviewer` is an agent rather than a skill; represent it only through an explicitly labeled full-ECC-plugin descriptor because installing that agent requires the entire plugin bundle. Keep unsupported source/target combinations visible but fail closed.

### Detected state and update flow

The TUI presents one checkbox per skill/harness pair. Each target adapter owns its conventional per-user discovery and destination paths. Project-local roots are excluded unless `--project` is explicitly selected; project roots must be real and under `HOME` to keep manager state relative and refuse symlink writes. Existing pairs start checked; absent pairs start unchecked. Applying a checked existing pair updates writable copies to the source revision declared in its descriptor; selecting an absent pair installs it into the selected scope.

A separate user state manifest under `$XDG_STATE_HOME/agent-bus/skill-manager/` (default `~/.local/state/agent-bus/skill-manager/`, mode 0700; files mode 0600) records managed source identity, installed revision, and last-managed content hashes. This lets the manager distinguish its prior output from local edits without writing to harness session stores. For previously installed skills without manager metadata, a difference from the declared source is treated as a conflict, not presumed safe to overwrite.

Before mutation, the manager displays a plan with source, version/ref, target, actions, and conflicts. A declined confirmation leaves that operation unchanged. Conflicting files are preserved unless the user explicitly confirms replacement. Symlinked or plugin/package-managed installations are shown as installed but remain read-only unless a verified native provider adapter can update them. Repeated application of an unchanged descriptor is idempotent.

Destination paths remain lexical until checked against the exact adapter root; every existing path component is checked for symlinks before source materialization or destination writes. Before any source acquisition, the manager snapshots each selected destination hash, then rechecks it after acquisition and immediately before atomic swap. Changed or unreadable destination trees are left untouched; traversal or file-read errors abort hashing instead of producing a partial digest. Destination hashes encode `.git` and `.DS_Store` as opaque presence markers, avoiding traversal or size accounting for Git object stores while still forcing a conflict; markers are excluded from the regular file-count and byte caps and instead bounded by a separate metadata-entry cap, so a destination exactly at the skill caps prompts on conflict rather than failing as unreadable. Approved replacement removes those paths. This means a Finder-created `.DS_Store` can produce a conflict on each run until removed. An unreadable non-opaque destination entry cannot be replaced even with explicit conflict approval. State records reuse the already-validated install digest rather than reopening staged content after installation. If atomic replacement succeeds but backup cleanup fails, the result surfaces a warning and retained backup path; backup restoration is attempted even if staging cleanup fails during rollback, and cleanup errors are appended without masking the primary failure. Command lookup excludes relative `PATH` entries while preserving absolute symlink-shim paths. State-directory walks apply the same symlink rejection. Content hashes use a versioned, length-prefixed record format and count bytes actually read; npm archive extraction enforces actual expanded-byte and entry-count caps and rejects unsafe link/path entries. If selected harness-specific source variants resolve to the same shared destination, planning marks the pair as a conflict rather than allowing one variant to overwrite another.

### Terminal UI

Reuse the repo's stdlib `curses` patterns: separate selection state/key handling from rendering and terminal startup so state and frames can be tested without a TTY. Use arrows/tab for navigation, space to toggle, and a distinct confirm step for the plan. The interactive interface targets macOS/Linux. A non-TTY invocation exits with a clear usage error rather than attempting terminal control.

### Narrow external-operation exception

Remote acquisition uses fixed source adapters that invoke exact argv arrays through `subprocess.Popen` with `shell=False`, a staging-only environment, a 300-second maximum timeout, process-group termination, and a 1 MiB combined output limit. The current allowlist contains only Git init/remote/fetch/checkout, npm pack, and skills-CLI add; no harness CLI is currently allowed. No command is read from JSON. The hygiene test restricts subprocess use to this command module and checks command IDs plus dynamically imported process modules/attributes. Ask before network fetches, package-manager/skills-CLI operations, native harness CLI calls if later allowlisted, or filesystem mutations. Git fetches require full commit SHAs and disable redirects/protocols other than HTTPS. Skill-only npm packages are packed without running lifecycle scripts. Full-plugin installs are treated as executable code and receive a stronger preview/confirmation.

Update `openspec/config.yaml`, README/package claims, and `tests/test_audit_hygiene.py` so the agent-bus core remains offline and only the manager's explicit adapters are exempted. Tests must verify the adapter allowlist, argv boundaries, no shell execution, and no direct Python network imports; tests use fake commands and never access the network.

### Packaging and migration

Extend the stage-then-swap runtime copy to include `skill-definitions/` and expose the manager from `bin/`. Do not move or rewrite existing skill installations during installation. The first run detects current user-level copies and makes their status visible. Do not remove managed or unmanaged skill directories when the helper is uninstalled; uninstall removes only manager executable/runtime files and leaves both skill content and manager state untouched.

## Risks / Trade-offs

- [External sources or package metadata may be malicious] → Keep definitions data-only, pin refs/versions, show provenance, disable npm lifecycle scripts for skill-only extraction, and require confirmation.
- [Marketplace semantics differ by harness and can install hooks/tools] → Use provider-specific adapters, default to skill-only, and fail closed for unsupported combinations.
- [Existing copies already differ from their source or change during acquisition] → Treat unknown baselines as conflicts, snapshot hashes before source acquisition, abort if a destination changes, and require explicit replacement approval for known readable conflicts.
- [Harness CLI output or options change] → Verify exact argv behavior with fake executables and report incompatible/unavailable CLIs without falling back to shell execution.
- [Policy exception could weaken the bus's offline guarantee] → Keep it limited to the manager's adapter boundary and add regression tests proving the communication core remains local-only.

## Migration Plan

1. Add the manager and catalog without changing existing user installations.
2. Extend installation packaging and policy tests for the scoped exception.
3. Seed descriptors from the audited common set and the additional Rust/modularity/architecture/adversarial audit capabilities; label the ECC full-plugin entry as a bundle and validate every descriptor/source/target combination.
4. On first run, detect existing installs, show the checked matrix, and require explicit confirmation before updating or installing.
5. Rollback by removing the manager entry point/runtime bundle; leave skill directories untouched. Remove manager state only on an explicit cleanup action.

## Open Questions

None for the initial scope. New marketplace providers and target layouts are added as code-owned adapters; unknown providers remain unsupported until their behavior is verified.
