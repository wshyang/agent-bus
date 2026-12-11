# Design

## Evidence (verified during investigation, read-only)

| # | Finding | Source |
|---|---|---|
| E1 | Hook command is `python3 ./hooks/bus-hook.py` (relative) for SessionStart/PreInvocation/Stop, identical in repo and installed copy | `adapters/agy/hooks.json`; `~/.gemini/config/plugins/agent-bus/hooks.json` |
| E2 | `_run_bus` returns `None` on any nonzero rc, timeout (5s), or `OSError`; stderr captured and discarded; SessionStart prints `{}` regardless of register outcome | `adapters/agy/hooks/bus-hook.py` (`_run_bus`, `main`) |
| E3 | Empty `conversationId` (payload + `ANTIGRAVITY_CONVERSATION_ID` env both absent) returns `{}` before any event dispatch — no register, no heartbeat, no log | `bus-hook.py:main` |
| E4 | Key handling is exact-case only: `conversationId`, `hookEventName`, `cwd` (camelCase); unknown/missing `hookEventName` falls through to final `{}` | `bus-hook.py:main` |
| E5 | `_bus_bin()`: `~/.local/bin/agent-bus` if present else bare `agent-bus` (PATH). Runtime dir `~/.local/lib/agent-bus/bin/agent-bus` (required by `install.sh`) is not a candidate | `bus-hook.py`, `adapters/agy/install.sh` |
| E6 | 162 agy sessions in live DB; 166 `session.registered` events; cwd spread over 9 workspaces (expert-winner 89, AAI3 56, home 6, agent-bus 5, …) — registration works when paths line up | `/tmp/agent-bus-501/bus.db` (read-only) |
| E7 | 135/162 agy rows are `listen_mode='off'`; hook passes no `--listen` unless `AGENT_BUS_LISTEN` is set | bus.db `sessions`; `bus-hook.py:_register_args` |
| E8 | agy log records only `hooks_manager.go: loaded 2 named hooks from 2 hooks.json file(s)` at startup; zero hook-invocation or hook-error lines in recent logs | `~/.gemini/antigravity-cli/log/cli-20261211_*.log` |

Note on E1/E6: registrations with workspace cwds prove the hook *can* run today (agy may resolve `./hooks/...` against the plugin root, or those rows came from the manual `/agent-bus` flow). The relative path is therefore a fragility to eliminate, not a proven sole cause — the proven defect is that when anything in this chain fails, it fails invisibly (E2/E3/E8).

## Root causes

- **RC1 — Silent failure by construction (primary).** Every failure mode (script not found, binary not found, register rc!=0, 5s timeout, schema mismatch, malformed payload) collapses to `{}` with no log anywhere. This alone explains "sometimes doesn't register and nobody can tell why".
- **RC2 — Cwd/PATH-dependent resolution.** Relative hook command (E1) + PATH fallback (E5) make registration depend on agy hook-process cwd and hook-env PATH — both outside the hook's control.
- **RC3 — Registered-but-off.** Hook registrations default `listen=off` (E7), so even successful auto-registration looks like non-registration (no live delivery) until the manual flow enables listening.
- **RC4 — Payload brittleness.** Exact-case keys (E4) plus the pre-dispatch bail on missing conversation id (E3) mean a payload-shape or timing difference (id assigned after SessionStart, snake_case from another agy version) silently skips registration for that event; the PreInvocation lazy-register only rescues events whose payloads carry the id.

## Design decisions

### D1 — Absolute hook command, generated at install time
`install.sh` generates the installed `hooks.json` from the repo file by replacing a documented placeholder (`__AGENT_BUS_PLUGIN_DIR__`) with the resolved `${AGY_PLUGIN_DIR}`. Absolute paths resolve under both possible agy cwd semantics (plugin-root or workspace). First implementation task verifies whether agy substitutes a plugin-root variable in hook commands (docs/help/strings); if a supported variable exists, use it instead and keep generation as fallback. The repo `hooks.json` keeps the placeholder (JSON has no comments — document the placeholder in install.sh/README instead).

### D2 — Bounded, off-switchable hook debug log
`_run_bus` keeps returning stdout-or-None for control flow, but failures (rc!=0 with stderr tail, timeout, OSError) and bail-outs (missing conversation id, unknown event with a conversation id present) append one line each to `/tmp/agent-bus-$UID/agy-hook.log`: `ts event=<name> argv0=<cmd> rc=<n> err=<stderr tail, truncated>`. The file is truncated to its last ~2000 lines when it exceeds ~256KB (check size before append; stdlib only). `AGENT_BUS_AGY_HOOK_LOG=off` disables all logging. Stdout hook contract and 10s hooks.json timeout unchanged; logging is best-effort (try/except around the write — a logging failure must never break the hook response).

### D3 — Listen defaults to normal for non-subagents
`_register_args`: if `AGENT_BUS_LISTEN` is set and valid, use it (unchanged); else if subagent, `--listen off` (unchanged); else `--listen normal`. Rationale: pi sessions register listening; an agy session the owner started interactively expects live delivery. Env override preserves the old behavior for anyone who wants off.

### D4 — Payload fallbacks
`conversationId` -> `conversation_id` -> env; `hookEventName` -> `hook_event_name`; `cwd` -> `workdir`/`workspaceRoot` (only if observed — otherwise keep `cwd` + `os.getcwd()`). Keep exact-case priority so current agy behavior is unchanged.

### D5 — Bus binary candidates
`_bus_bin()`: `~/.local/bin/agent-bus`, `~/.local/lib/agent-bus/bin/agent-bus`, then `agent-bus` (PATH). Existence check via `Path.exists()` as today.

## Compatibility / risks

- Installed plugin must be refreshed by reinstalling (`adapters/agy/install.sh`); the generated hooks.json differs from the repo template only in the command path. Uninstall/reinstall idempotency is already handled by install.sh's `rm -rf` + copy.
- D3 changes live-delivery exposure for every interactive agy session (more eager wakes). Mitigation: env override + existing `listen off` per-session control; flagged as open question Q2 for the reviewer.
- Debug log under `/tmp/agent-bus-$UID` follows the bus's existing local-state convention; it contains argv/stderr tails of local CLI calls only (no message bodies).

## Open questions for review

- **Q1:** Does agy support a plugin-root variable in hook commands (preferred over install-time generation)? Verify before implementing D1.
- **Q2:** Is `--listen normal` the right default for *all* non-subagent agy sessions, or should it stay opt-in with only the failure-surfacing fixes (RC1/RC2/RC4)?
- **Q3:** Is `/tmp/agent-bus-$UID/agy-hook.log` acceptable, or should failures go to hook stderr (agy may surface it) INSTEAD of a file?
