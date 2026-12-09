# Skill manager

The standalone `skill-manager` is a skill-distribution harness, separate from the offline agent-bus coordination core. It does not register a Harness Session or write bus state. Its catalog is data-only: add or remove `skill-definitions/<id>.json` files without changing manager code; new source or target adapter types require code.

## Run and scope

From a checkout:

```bash
bin/skill-manager
bin/skill-manager --validate-catalog
bin/skill-manager --project                 # explicit current-project scope
bin/skill-manager --project /path/to/repo   # explicit project path
```

After `install.sh`, use `~/.local/bin/skill-manager`; the runtime catalog is packaged beside `src/` at `~/.local/lib/agent-bus/skill-definitions/`. `--project` adds project-local discovery and uses project roots for missing entries; without it, discovery is per-user only. Project paths must be real directories under `HOME` and cannot traverse symlinks. Existing user and project copies are displayed per harness; detected copies start checked. A selected writable copy is updated, a missing selection is installed, and links or package/plugin-owned copies remain read-only. Project scope does not automatically select project copies that are absent.

The UI previews actions first. It separately asks before a remote source command, a filesystem write, or replacing content that does not match the manager's recorded baseline. Declines leave the corresponding source/destination unchanged. Before source acquisition, the manager validates each lexical destination against its approved harness root and snapshots its content hash. It rechecks after acquisition and immediately before an atomic swap; a changed or unreadable destination tree is left untouched. Hashing aborts on traversal/read errors rather than returning a partial tree. Destination hashes record `.git` and `.DS_Store` as opaque presence markers, so a Git object store does not count against skill size limits (markers are excluded from the regular file/byte caps and separately bounded); either marker still triggers a conflict. Approved replacement removes these metadata paths, so a Finder-created `.DS_Store` can prompt on each run until removed. Command lookup ignores relative `PATH` entries. If an old installation backup cannot be removed after a successful swap, the result includes a warning and its path; rollback restores the previous installation even if staging cleanup fails, and cleanup errors are reported without hiding the primary failure. The manager records successful installs under `$XDG_STATE_HOME/agent-bus/skill-manager/state.json`, defaulting to `~/.local/state/agent-bus/skill-manager/state.json`; symlinked state paths are rejected. Full uninstall removes the two CLI links and packaged runtime, but leaves installed skill content and manager state untouched.

## Definition schema (version 1)

Each file is one UTF-8 JSON object with these required fields:

| Field | Meaning |
|---|---|
| `schema_version` | Integer `1`. |
| `id` | Lowercase kebab-case skill/destination identifier. |
| `name`, `description` | Printable UI labels; do not put prompt contents here. |
| `source` | One code-supported source object below. |
| `targets` | Non-empty unique subset of `agy`, `claude`, `opencode`, `pi`. |
| `target_sources` | Optional object keyed by a listed target; overrides only that target's source. |
| `install_mode` | Optional `skill` (default) or `full-plugin`. Full-plugin is only valid for marketplace sources. |
| `provenance` | Optional printable metadata: `url`, `license`, `owner`, `generated_by`. |

Supported source objects:

| `type` | Required fields | Pin and behavior |
|---|---|---|
| `local` | `path`; optional `subpath` | Absolute, `~/...`, or repository-relative `./...`; copied into isolated staging. |
| `git` | `repo`, `ref`; optional `subpath` | HTTPS URL and full 40/64-character commit SHA; fetch requires confirmation. |
| `npm` | `package`, `version`; optional `subpath` | Exact package name and semantic version; `npm pack` runs with scripts disabled and requires confirmation. |
| `skills-cli` | `repository`, `skill`, `content_sha256` | HTTPS repository, exact skill name, and lowercase SHA-256 of normalized content using versioned, length-prefixed file records; runs only the fixed `skills add --copy` adapter after confirmation. |
| `marketplace` | `provider`, `marketplace`, `plugin`, `skill`, `version` | Exact version for `claude-code` or `antigravity`; currently resolves only an already-cached local plugin version and never refreshes the marketplace. |

Example:

```json
{
  "schema_version": 1,
  "id": "example-skill",
  "name": "Example Skill",
  "description": "A short catalog label.",
  "source": {
    "type": "git",
    "repo": "https://github.com/example/skills",
    "ref": "0123456789abcdef0123456789abcdef01234567",
    "subpath": "skills/example-skill"
  },
  "targets": ["claude", "pi"]
}
```

Target root matrix:

| Harness | Per-user roots | Explicit project roots |
|---|---|---|
| Agy | `~/.gemini/config/skills`, `~/.gemini/antigravity/skills` | `<project>/.agents/skills` |
| Claude | `~/.claude/skills` | `<project>/.claude/skills` |
| Pi | `~/.pi/agent/skills`, shared `~/.agents/skills` | `<project>/.agents/skills` |
| OpenCode | writable: `~/.config/opencode/skills`, shared `~/.agents/skills`; read-only discovery: `~/.claude/skills` | writable: `<project>/.agents/skills`; read-only discovery: `<project>/.claude/skills` |

If multiple selected harness-specific variants resolve to one shared writable destination, the plan fails closed with a conflict for each pair rather than overwriting one variant. Definitions cannot specify executables, argument vectors, or executable prompt content. External commands are built in `src/agent_bus/skill_manager/commands.py`, run with `shell=False`, isolated environment, bounded output and timeout, and exact confirmation preview. The fixed source commands are Git, npm, and `skills`; no harness CLI is invoked. npm tar extraction rejects unsafe links/paths and enforces file-count and actual-byte limits; malformed plugin manifests are treated as unsupported local sources. Shared OpenCode Claude-compatible skill roots are discover-only, not write targets.

## Marketplace and full-plugin limits

Cached marketplace skill copies are detected as installed but are read-only. Marketplace definitions fail closed when the exact local version is unavailable. The `ecc-rust-reviewer-plugin` definition is explicitly a **full ECC plugin** (it includes an agent, hooks, and other components; `rust-reviewer` is not a skill). It is detected and version-labeled, but new full-plugin install/update is unsupported until a version-pinned native installer can be safely confirmed. The UI reports this rather than copying or enabling plugin content. Standalone ECC skills (`rust-patterns`, `rust-testing`, `security-review`) use pinned Git sources instead.

Other failures—invalid definitions, unsupported sources/targets, missing executables, unsafe archives/paths, source drift, destination races, or command decline—are reported for that item and do not silently fall back to another source or mutate an installation.
