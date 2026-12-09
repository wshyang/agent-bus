# Tasks

## 1. CLI Flag Hoisting & `stage-artifact` Default
- [x] 1.1 Audit `src/agent_bus/cli.py` subparsers to confirm `--json`, `--session`, `--harness`, `--bus-dir` have no conflicting subcommand flags, then implement `_hoist_global_flags(argv)` stopping at `--`.
- [x] 1.2 Make `--name` optional on `stage-artifact` when `--from-file` is given, defaulting to `Path(args.from_file).name`, while still requiring `--name` for stdin.

## 2. Installed Skill Drift Detection
- [x] 2.1 Add a read-only helper to compute SHA-256 of runtime `skills/agent-bus/SKILL.md` and compare against installed harness skill paths (honoring `AGY_PLUGIN_DIR` if set).
- [x] 2.2 Surface `skill_drift` in `agent-bus status` (both text warning and `--json` payload).

## 3. Informational Auto-Ack
- [x] 3.1 Add `auto_ack_info: bool = False` to `read_inbox` in `src/agent_bus/messaging.py` and `--auto-ack-info` to `inbox` in `src/agent_bus/cli.py` to auto-ack `reply` and `notice` messages on drain.
- [x] 3.2 Pass `--auto-ack-info` in `adapters/pi/index.ts`, `adapters/agy/hooks/bus-hook.py`, `adapters/claude/bin/bus_monitor.py`, and `adapters/claude/hooks/session-hook.py` automated inbox drains.

## 4. Tests & Verification
- [x] 4.1 Add unit tests for trailing `--json`/`--session`, `--` pass-through preservation, `stage-artifact --from-file` default name, `SKILL_DRIFT` detection (fresh vs stale vs missing), and `inbox --auto-ack-info` (acks `reply`/`notice`, leaves `task.assign`/`query` delivered).
- [x] 4.2 Run `pytest` including `tests/test_audit_hygiene.py`.
