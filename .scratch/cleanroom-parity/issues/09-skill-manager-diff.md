# Finish the skill-manager comparison
Type: research
Status: resolved
Blocked by: none

## Question
Compare orig vs port skill_manager sources (materialize_source, marketplace, skills-cli), commands (_capture_process, _child_environment, _which_absolute), ui, manager.build_plan/discover_pairs, targets.discover_installations. Feature-level only.

## Answer
The port is a near line-by-line translation: sources, marketplace, skills-cli, git/npm argv, env isolation, build_plan, discover_pairs, apply_plan and per-harness target dirs match orig. Real divergences are only: `_capture_process` (no process-group kill on timeout, successful-child stderr leaks to terminal, stdin not /dev/null), TUI shell (no resize, Ctrl-C handling, first-byte-only key read), and install_skill dropping the source root dir mode. The clean-room has almost none of this: skill-manager.ts is a local-only digest-pinned single-file installer (partial for plan/approve/recheck), extensions.ts is an unrelated extension host. Table: [research/skill-manager-diff.md](../research/skill-manager-diff.md)
