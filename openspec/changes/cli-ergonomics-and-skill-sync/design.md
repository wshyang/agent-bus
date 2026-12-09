# Design: cli-ergonomics-and-skill-sync

## Context
- `src/agent_bus/cli.py` attaches `--json`, `--session`, `--harness`, `--bus-dir` only to the root `ArgumentParser`, so `argparse` rejects `agent-bus peers --json` with exit code 2.
- `stage-artifact` marks `--name` as `required=True` even when `--from-file` already carries a filename.
- `install.sh` copies `SKILL.md` into harness plugin directories, but there is no runtime check alerting users or agents when a harness still holds an older `SKILL.md`.
- `read_inbox` in `src/agent_bus/messaging.py` marks fetched messages `delivered`, leaving `reply` and `notice` unacked indefinitely unless the agent runs an extra `agent-bus ack` command.

## Decisions

### 1. Pre-parse hoisting of global flags in `cli.py`
- Rather than duplicating global flags across 30+ subparsers (which risks `argparse` default-clobbering), add a small argv normalizer `_hoist_global_flags(argv)` invoked in `main(argv)` before `parser.parse_args()`:
  - Recognizes `--json` (boolean) and `--session`, `--harness`, `--bus-dir` (taking 1 value, supporting both `--flag val` and `--flag=val`).
  - Stops hoisting at `--` (preserving pass-through args for `headless claude -- ...`).
  - Moves recognized global flags to the front of `argv` while preserving order of all other args.

### 2. `stage-artifact` default `--name`
- Change `--name` on `stage-artifact` from `required=True` to `default=None`.
- In the handler: `name = args.name or (Path(args.from_file).name if args.from_file else None)`; if still `None`, call `parser.error("--name is required when reading from stdin")`.

### 3. Read-only `SKILL_DRIFT` check in `status`
- Compute SHA-256 of `<runtime_root>/skills/agent-bus/SKILL.md` (resolved relative to `Path(__file__).resolve().parents[2] / "skills/agent-bus/SKILL.md"`).
- Check known installed skill paths (read-only, ignoring `OSError` / missing files):
  - `~/.gemini/config/plugins/agent-bus/skills/agent-bus/SKILL.md`
  - `~/.claude/plugins/*/skills/agent-bus/SKILL.md` (or `~/.local/lib/agent-bus/adapters/claude/skills/agent-bus/SKILL.md` if present)
  - `~/.pi/agent/skills/agent-bus/SKILL.md` (if present)
- Surface any path whose SHA-256 differs in `status` output (`SKILL_DRIFT: <path> differs from runtime SKILL.md; run ./install.sh`) and `status --json` (`"skill_drift": [...]`).

### 4. `--auto-ack-info` in `read_inbox`
- Add `auto_ack_info: bool = False` to `read_inbox(...)` in `src/agent_bus/messaging.py`.
- When `auto_ack_info=True`, for returned messages whose `kind in ("reply", "notice")` and `state in ("queued", "delivered")`, set `state = 'acked', delivered_at = COALESCE(delivered_at, ts), acked_at = COALESCE(acked_at, ts)`.
- Pass `--auto-ack-info` in adapter inbox drains (`adapters/pi/index.ts`, `adapters/agy/hooks/bus-hook.py`, `adapters/claude/bin/bus_monitor.py`, `adapters/claude/hooks/session-hook.py`).

## Risks / Trade-offs
- **Argv hoisting collision:** Only hoist flags that no subcommand reuses with a different meaning (`--json`, `--session`, `--harness`, `--bus-dir`). Audit `cli.py` subparsers before finalizing the hoisted set.
- **No-op on non-standard install paths:** `SKILL_DRIFT` checks standard installer targets only; custom `AGY_PLUGIN_DIR` overrides can be honored via `os.environ.get("AGY_PLUGIN_DIR")`.
