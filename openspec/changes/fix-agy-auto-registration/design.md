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
| E7 | `register_session` defaults `listen_mode="normal"` (`messaging.py:263`). 135/162 agy rows are `listen_mode='off'` because reap/deregister set them off (`messaging.py:423,519`: `status='offline', listen_mode='off'`; `:513` stopped). The hook passes no `--listen` unless `AGENT_BUS_LISTEN` is set, so it relies on — and is defeated by — that server default on resumed rows (E9) | bus.db `sessions`; `messaging.py` |
| E8 | agy log records only `hooks_manager.go: loaded 2 named hooks from 2 hooks.json file(s)` at startup; zero hook-invocation or hook-error lines in recent logs | `~/.gemini/antigravity-cli/log/cli-20261211_*.log` |
| E9 | Resumed-offline trap: `PreInvocation` runs `heartbeat --status busy`; on an existing offline row heartbeat **succeeds** (rc=0, no re-register), flipping `status='busy'` while `listen_mode` stays `'off'` and `pid`/`pid_start` stay stale; the hook then reads state, sees `listen_mode == 'off'`, and bails with `{}` — on every invocation, until manual `/agent-bus` | `bus-hook.py` PreInvocation branch (`_session_state` check) |

Note on E1/E6: registrations with workspace cwds prove the hook *can* run today (agy may resolve `./hooks/...` against the plugin root, or those rows came from the manual `/agent-bus` flow). The relative path is therefore a fragility to eliminate, not a proven sole cause — the proven defects are E9 (resumed trap) and the invisible-failure construction (E2/E3/E8).

## Root causes

- **RC1 — Silent failure by construction (primary).** Every failure mode (script not found, binary not found, register rc!=0, 5s timeout, schema mismatch, malformed payload) collapses to `{}` with no log anywhere. This alone explains "sometimes doesn't register and nobody can tell why".
- **RC2 — Cwd/PATH-dependent resolution.** Relative hook command (E1) + PATH fallback (E5) make registration depend on agy hook-process cwd and hook-env PATH — both outside the hook's control.
- **RC3 — Resumed sessions never recover listening (explains the `/agent-bus` ritual).** A reaped row (`offline` + `listen=off` + stale pid) resumes via PreInvocation heartbeat, which succeeds without re-registering (E9); the hook's listen-off bail then repeats forever. SessionStart does not fire again for a resumed conversation, so nothing ever re-registers it.
- **RC4 — Payload brittleness.** Exact-case keys (E4) plus the pre-dispatch bail on missing conversation id (E3) mean a payload-shape or timing difference (id assigned after SessionStart, snake_case from another agy version) silently skips registration for that event; the PreInvocation lazy path only rescues events whose payloads carry the id — and then hits RC3.

## Design decisions

### D1 — Absolute hook command via install-time rewrite (repo file unchanged)
`install.sh` rewrites `./hooks/bus-hook.py` -> `${AGY_PLUGIN_DIR}/hooks/bus-hook.py` in the *installed* `hooks.json` only. The repo `hooks.json` keeps the relative path, so pointing agy directly at a repo checkout (no install) keeps working. Absolute paths resolve under both possible agy cwd semantics (plugin-root or workspace). First implementation task verifies whether agy substitutes a plugin-root variable in hook commands (docs/help/strings); if a supported variable exists, use it instead and skip the rewrite. The rewrite fails loudly (nonzero exit) if the expected relative string is absent, so a template drift cannot silently reinstall a broken command.

### D2 — Bounded, permission-safe, off-switchable hook debug log
Log path resolves as `<bus_root>/agy-hook.log` where `<bus_root>` is `$AGENT_BUS_DIR` when set, else `/tmp/agent-bus-$UID` — mirroring `_bus_root()` in `adapters/claude/hooks/session-hook.py` (keeps test isolation working). The file is created with mode `0o600` (`os.open` with `O_CREAT|O_WRONLY|O_APPEND, 0o600`), and the hook **refuses to write if the path is a symlink** (no follow). `_run_bus` keeps returning stdout-or-None for control flow, but failures (rc!=0 with stderr tail, timeout, OSError) and bail-outs (missing conversation id, unknown event with a conversation id present) append one line each: `ts event=<name> argv0=<cmd> rc=<n> err=<stderr tail, truncated>`. Size capped: when the file exceeds ~256KB before append, rewrite keeping the last ~2000 lines (preserving mode). `AGENT_BUS_AGY_HOOK_LOG=off` disables all logging. Stdout hook contract and 10s hooks.json timeout unchanged; logging is best-effort (try/except around the write — a logging failure must never break the hook response).

### D3 — Explicit listen normal for non-subagents (clarity, matches server default)
`_register_args`: if `AGENT_BUS_LISTEN` is set and valid, use it (unchanged); else if subagent, `--listen off` (unchanged); else `--listen normal` **explicitly**. Behavior matches `register_session`'s existing default (`messaging.py:263`); the explicit flag makes hook intent independent of server-default drift and self-documenting in argv logs. (Reviewer Q2 answer: yes, explicit normal.)

### D4 — Payload fallbacks
`conversationId` -> `conversation_id` -> env; `hookEventName` -> `hook_event_name`; `cwd` -> `workdir`/`workspaceRoot` (only if observed — otherwise keep `cwd` + `os.getcwd()`). Keep exact-case priority so current agy behavior is unchanged.

### D5 — Bus binary candidates
`_bus_bin()`: `~/.local/bin/agent-bus`, `~/.local/lib/agent-bus/bin/agent-bus`, then `agent-bus` (PATH). Existence check via `Path.exists()` as today.

### D6 — Resumed-session recovery in PreInvocation (and Stop)
Before the listen-off bail, the hook determines prior row state via `_session_state` (extended if needed to also return `status`): if the session is **missing** or its prior `status` is `offline`/`stopped`, it re-runs register (fresh `pid`/`pid_start`, recovered `listen_mode`) — `AGENT_BUS_LISTEN` still wins inside `_register_args`, so an explicit env-off stays off. If the row is **live** (`busy`/`idle`) with `listen=off` set deliberately (e.g. user ran listen-off), the hook respects it and does not re-register (no fight-loop). Ordering matters: heartbeat flips `offline -> busy`, erasing the evidence — so state must be read **before** heartbeat, or recovery keyed on `(prior_status, pid staleness)`. First implementation task checks what `heartbeat` returns and what `_session_state` can see, then implements the check in that order. `Stop` gets the same lazy re-register guard (currently Stop only heartbeats-down; a resumed-then-stopped conversation should leave a live, correctly-attributed row, not a zombie). Registration is idempotent server-side, so an occasional redundant register is harmless.

## Compatibility / risks

- Installed plugin must be refreshed by reinstalling (`adapters/agy/install.sh`); the installed hooks.json differs from the repo file only in the command path. Uninstall/reinstall idempotency is already handled by install.sh's `rm -rf` + copy; the rewrite must be idempotent under re-install (source is always the pristine repo file).
- D6 adds one state read (+ occasional register) per PreInvocation — the hook already calls `_session_state` there; register only fires on missing/offline/stopped priors.
- Debug log lives under the bus root (`/tmp/agent-bus-$UID` default, `AGENT_BUS_DIR` respected) with `0o600` + symlink refusal; it contains argv/stderr tails of local CLI calls only (no message bodies).

## Resolved review questions

- **Q1 (plugin-root var):** verify in Task 1.1; otherwise D1 install-time rewrite (repo file untouched).
- **Q2 (listen default):** explicit `--listen normal` (D3) + resumed-trap fix (D6). The server default was already normal; E7/RC3 corrected accordingly.
- **Q3 (log location):** `<bus_root>/agy-hook.log`, `AGENT_BUS_DIR`-aware, `0o600`, symlink-refused (D2) — agy does not surface hook stderr in normal runs.
