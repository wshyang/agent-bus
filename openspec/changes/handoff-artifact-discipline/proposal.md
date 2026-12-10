# Proposal

## Why

Handoff content (reports, diffs, logs) currently passes through arbitrary `/tmp` paths or inline message bodies. Inline bodies hit the 4 KB firewall cap; stray `/tmp` files are undiscoverable by the receiving agent and may collide across lanes. There is also no guarantee the per-repo handoff scratch space stays out of git.

## What Changes

- **Handoff directory discipline:** Agents pass file artifacts via `<work-root>/.agent-bus/handoff/`, rooted at the git toplevel of the directory the agent operates in (falling back to the cwd outside a git repo). Worktree lanes stay isolated because the toplevel of a linked worktree is that worktree.
- **`stage-artifact --handoff`:** Stages content into the handoff directory under an exact slugified name (deterministic path the receiver can reference), instead of the bus artifacts dir.
- **Auto-.gitignore:** Whenever the bus operates inside a git repo (on `register` and on every `--handoff` stage), it read-checks `<toplevel>/.gitignore` and appends `.agent-bus/` if neither `.agent-bus/` nor `.agent-bus` is present. In a linked worktree the toplevel `.gitignore` is the same tracked file as the main repo root `.gitignore`, so the main repo root is the file checked. Best-effort: failures never fail the enclosing command.
- **Skill documentation:** SKILL.md documents the discipline.

## Capabilities

### New Capabilities
- `handoff-artifact-discipline`: repo-rooted `.agent-bus/handoff/` artifact passing with automatic `.gitignore` hygiene.

### Modified Capabilities
<!-- None. -->

## Impact

- Core: `src/agent_bus/paths.py` (toplevel + gitignore helpers), `src/agent_bus/firewall.py` (`stage_handoff`), `src/agent_bus/cli.py` (`--handoff` flag, register hook).
- Docs: `skills/agent-bus/SKILL.md`.
- No schema change; no adapter changes (adapters already pass `--artifact <path>`).
