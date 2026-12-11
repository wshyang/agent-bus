# Tasks

## 1. Verify agy hook semantics

- [ ] 1.1 Determine how agy resolves hook command paths and cwd (docs, `agy --help`, binary strings for a plugin-root variable such as `${...PLUGIN...}` in hook commands). Record the finding in design.md D1: use the variable if supported, else install-time absolute generation.
- [ ] 1.2 Confirm the hook payload keys agy actually sends (camelCase vs snake_case) from docs/log samples; keep fallbacks regardless (D4).

## 2. install.sh generates absolute hook command

- [ ] 2.1 `adapters/agy/hooks.json`: replace `./hooks/bus-hook.py` with `__AGENT_BUS_PLUGIN_DIR__/hooks/bus-hook.py` placeholder in all three events.
- [ ] 2.2 `adapters/agy/install.sh`: after copying the bundle, generate the installed `hooks.json` by substituting the placeholder with the resolved `${AGY_PLUGIN_DIR}` (portable sed/python3 one-liner; fail loudly if the placeholder is absent). Document the placeholder in a comment in install.sh.
- [ ] 2.3 Reinstall (`bash adapters/agy/install.sh`) and verify `~/.gemini/config/plugins/agent-bus/hooks.json` contains absolute paths; reinstall again to confirm idempotency.

## 3. bus-hook.py failure surfacing

- [ ] 3.1 `_run_bus`: on nonzero rc/timeout/OSError, append one bounded line to `/tmp/agent-bus-$UID/agy-hook.log` (ts, event if known, argv0, rc, stderr tail truncated ~300 chars); keep returning stdout-or-None. Wrap logging in try/except; `AGENT_BUS_AGY_HOOK_LOG=off` disables.
- [ ] 3.2 Cap the log: if file > ~256KB before append, rewrite keeping the last ~2000 lines.
- [ ] 3.3 Log the missing-conversation-id bail and unknown-event fallthrough (with conversation id present) the same way.

## 4. bus-hook.py resolution and defaults

- [ ] 4.1 Payload fallbacks: `conversation_id`, `hook_event_name` (exact-case priority preserved).
- [ ] 4.2 `_register_args`: default `--listen normal` for non-subagents when `AGENT_BUS_LISTEN` unset/invalid; subagents remain `--listen off`.
- [ ] 4.3 `_bus_bin()`: add `~/.local/lib/agent-bus/bin/agent-bus` between local-bin and PATH.

## 5. Tests

- [ ] 5.1 Extend agy-hook tests (`tests/test_spools_and_wait.py` / `tests/test_subagent_isolation.py` patterns, stub bus binary recording argv): snake_case SessionStart registers; plain SessionStart registers with `--listen normal`; `AGENT_BUS_LISTEN=off` honored; subagent payload stays `off`.
- [ ] 5.2 Failure logging: stub bus binary exits 3 with stderr -> hook stdout `{}`, log line contains rc=3 and stderr tail; `AGENT_BUS_AGY_HOOK_LOG=off` -> no line; missing conversation id -> `{}` + bail log line, stub not called.
- [ ] 5.3 Cwd independence: run the *installed* hooks.json SessionStart command verbatim via shell from an unrelated temp cwd (stub bus bin via candidates) -> register argv recorded. Plus a generation test: run install.sh with temp `AGY_PLUGIN_DIR`/`HOME` fixtures -> hooks.json has absolute path, no placeholder remains.
- [ ] 5.4 Full suite green: `python3 -m unittest discover -s tests -v`.

## 6. Docs and manual verification

- [ ] 6.1 README/skills: note the placeholder in repo hooks.json + reinstall step; troubleshooting line pointing at `/tmp/agent-bus-$UID/agy-hook.log`.
- [ ] 6.2 Manual: start a fresh agy session from an unrelated workspace cwd; confirm it appears in `agent-bus peers` with `listen=normal` WITHOUT typing `/agent-bus`.
