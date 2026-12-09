# Tasks

## 1. Catalog contract and security boundary

- [x] 1.1 Add the standalone Python launcher and JSON catalog loader/validator for `skill-definitions/*.json`; test discovery, malformed files, unknown adapter IDs, target-specific source variants, and rejection of command-bearing definitions with `python3 -m unittest discover -s tests -p 'test_skill_catalog*.py'`.
- [x] 1.2 Add a code-owned external-command adapter with explicit confirmation, executable/argument allowlists, timeouts, and no shell; update `tests/test_audit_hygiene.py` and `openspec/config.yaml`, then verify fake-command boundaries and hygiene with `python3 -m unittest discover -s tests -p 'test_skill_*'` and `python3 -m unittest discover -s tests -p 'test_audit_hygiene.py'`.
- [x] 1.3 Update `README.md`, `package.json` description, and `GLOSSARY.md` to distinguish the skill-distribution harness from the offline bus and agent-bus Harness Sessions; verify the documented policy matches `openspec/config.yaml` and the manager's command boundary.

## 2. Source, target, and update adapters

- [x] 2.1 Implement local, Git, npm, skills-CLI/registry, and supported marketplace source adapters with provenance, pinned refs/versions/content hashes, and per-target source selection; use stubs/temp repositories to verify each adapter and confirm tests perform no network access with `python3 -m unittest discover -s tests -p 'test_skill_sources.py'`.
- [x] 2.2 Implement Agy, Claude, Pi, and OpenCode target discovery/install adapters with per-user defaults and explicit project-scope opt-in (real project roots under `HOME`, no symlink traversal); verify each against temporary harness directories with `python3 -m unittest discover -s tests -p 'test_skill_targets.py'`.
- [x] 2.3 Implement detected-state selection, plan preview, install-versus-update behavior, state-manifest tracking, conflict protection, and decline/no-op behavior; verify idempotence and preservation of local edits with `python3 -m unittest discover -s tests -p 'test_skill_manager.py'` and document the state/update model.
- [x] 2.4 Document the JSON descriptor schema, supported source/target combinations, marketplace limitations, confirmation points, and failure behavior; verify the examples load through the catalog validator.

## 3. Interactive experience and delivery

- [x] 3.1 Implement the `curses` checkbox UI with installed pairs preselected, missing pairs selectable, keyboard navigation, confirmation preview, and a clear non-TTY error; verify selection/rendering with `python3 -m unittest discover -s tests -p 'test_skill_ui.py'` and a PTY terminal smoke run.
- [x] 3.2 Seed one JSON definition per audited common skill (`agent-bus`, `agent-team-protocol`, `ponytail`, OpenSpec propose/apply, GitNexus CLI/debugging/review, Greenfield verify/implement) plus `rust-patterns`, `rust-testing`, `security-review`, `modularity-review`, its `balanced-coupling`/`document` dependencies, `improve-codebase-architecture`, and `adversarial-review`; represent the `rust-reviewer` agent only through an explicit full-ECC-plugin descriptor. Verify all definitions validate and unavailable sources/targets fail closed.
- [x] 3.3 Extend `install.sh`/`uninstall.sh` to package the manager and catalog, remove only its entry point/runtime, and preserve manager state plus installed skill content; verify install, refresh, and uninstall using the existing temporary-HOME/fake-CLI installer tests, then run `python3 -m unittest discover -s tests -v` and `openspec validate multi-harness-skill-manager --type change --strict`.
- [x] 3.4 Add user documentation for running the helper from the repo and installed runtime, its checked-by-detection behavior, and safe update flow; verify every documented command against `bin/skill-manager --help` and a temporary-HOME smoke run.

## 4. Adversarial review hardening

- [x] 4.1 Address Agy final-review findings: exclude opaque metadata markers from the regular file/byte caps under a separate metadata-entry bound, dedupe persistent restore-failure text, and add regressions for symlinked/non-regular metadata fail-closed behavior, source-mode `.DS_Store` directory pruning, and KeyboardInterrupt backup restoration with `add_note`; update documentation/specification.
- [x] 4.2 Re-run the full Python suite, syntax and installer checks, catalog validation, and strict OpenSpec validation; inspect the final diff before committing and requesting Agy confirmation review.
