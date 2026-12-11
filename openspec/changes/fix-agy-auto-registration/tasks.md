# Tasks

## 1. Verify agy hook semantics

- [ ] 1.1 Determine how agy resolves hook command paths and cwd (docs, `agy --help`, binary strings for a plugin-root variable such as `${...PLUGIN...}` in hook commands). Record in design.md D1: use the variable if supported, else install-time rewrite (repo hooks.json keeps relative path).
- [ ] 1.2 Confirm the hook payload keys agy actually sends (camelCase vs snake_case) from docs/log samples; keep fallbacks regardless (D4).
- [ ] 1.3 Confirm what `heartbeat` returns and what `_session_state` can see (prior `status` before heartbeat flips offline->busy); implement D6 recovery ordering from that (read prior state before heartbeat, or key on returned prior status/pid staleness).

## 2. install.sh rewrites installed hook command

- [ ] 2.1 `adapters/agy/install.sh`: after copying the bundle, rewrite `./hooks/bus-hook.py` -> `${AGY_PLUGIN_DIR}/hooks/bus-hook.py` in the *installed* `hooks.json` only (python3/sed one-liner); exit nonzero with a clear message if the expected string is absent. Repo `adapters/agy/hooks.json` unchanged.
- [ ] 2.2 Reinstall (`bash adapters/agy/install.sh`) and verify `~/.gemini/config/plugins/agent-bus/hooks.json` contains absolute paths while the repo file still has relative paths; reinstall again to confirm idempotency.

## 3. bus-hook.py failure surfacing

- [ ] 3.1 Add `_bus_root()` mirroring `adapters/claude/hooks/session-hook.py` (`AGENT_BUS_DIR` env else `/tmp/agent-bus-$UID`); log path = `<bus_root>/agy-hook.log`.
- [ ] 3.2 `_run_bus`: on nonzero rc/timeout/OSError, append one bounded line (ts, event if known, argv0, rc, stderr tail ~300 chars); keep returning stdout-or-None. Create via `os.open(..., 0o600)`, refuse if symlink, wrap logging in try/except; `AGENT_BUS_AGY_HOOK_LOG=off` disables.
- [ ] 3.3 Cap the log: if > ~256KB before append, rewrite keeping last ~2000 lines (preserve 0o600).
- [ ] 3.4 Log the missing-conversation-id bail and unknown-event fallthrough (with conversation id present) the same way.

## 4. bus-hook.py resolution, defaults, recovery

- [ ] 4.1 Payload fallbacks: `conversation_id`, `hook_event_name` (exact-case priority preserved).
- [ ] 4.2 `_register_args`: explicit `--listen normal` for non-subagents when `AGENT_BUS_LISTEN` unset/invalid; subagents remain `--listen off`.
- [ ] 4.3 `_bus_bin()`: add `~/.local/lib/agent-bus/bin/agent-bus` between local-bin and PATH.
- [ ] 4.4 D6 recovery: in PreInvocation (and Stop), re-register when the row is missing OR prior status was `offline`/`stopped` (check per 1.3, before heartbeat erases it); never re-register a live deliberately-`listen=off` row. `AGENT_BUS_LISTEN` still wins inside `_register_args`.

## 5. Tests

- [ ] 5.1 Extend agy-hook tests (`tests/test_spools_and_wait.py` / `tests/test_subagent_isolation.py` patterns, stub bus binary recording argv): snake_case SessionStart registers; plain SessionStart registers with explicit `--listen normal`; `AGENT_BUS_LISTEN=off` honored; subagent payload stays `off`.
- [ ] 5.2 Failure logging (temp `AGENT_BUS_DIR`): stub exits 3 with stderr -> stdout `{}`, one log line `rc=3` + stderr tail, file mode `0o600`; `AGENT_BUS_AGY_HOOK_LOG=off` -> no line; symlinked log path -> refused, valid stdout; missing conversation id -> `{}` + bail line, stub not called; oversized log truncated to ~2000 lines.
- [ ] 5.3 Resumed-session recovery (stub state machine): row `offline`+`listen=off`+stale pid -> PreInvocation re-registers (register argv seen, fresh pid) and proceeds; live row `listen=off` -> NO register, bail `{}`; missing row -> register (existing lazy path). Stop on offline row -> same guard.
- [ ] 5.4 Cwd independence: run the *installed* hooks.json SessionStart command verbatim via shell from an unrelated temp cwd (stub bus bin via candidates) -> register argv recorded. Plus generation test: run install.sh with temp `AGY_PLUGIN_DIR`/`HOME` fixtures -> installed hooks.json absolute, repo hooks.json untouched, second run idempotent.
- [ ] 5.5 Full suite green: `python3 -m unittest discover -s tests -v`.

## 6. Docs and manual verification

- [ ] 6.1 README/skills: note install-time hooks.json rewrite; troubleshooting line pointing at `<bus_root>/agy-hook.log` (`AGENT_BUS_DIR`-aware).
- [ ] 6.2 Manual: start a fresh agy session from an unrelated workspace cwd; confirm it appears in `agent-bus peers` with `listen=normal` WITHOUT typing `/agent-bus`.
- [ ] 6.3 Manual resumed-session: let an agy session go stale until reaped (`status=offline`, `listen=off` in DB), then send it a prompt; confirm it recovers to listening on its own (peers shows normal, fresh pid) without `/agent-bus`.
