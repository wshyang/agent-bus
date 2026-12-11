# Design

## Evidence (verified during investigation + Claude/Agy 2-round review, read-only)

| # | Finding | Source |
|---|---|---|
| E1 | Hook command is `python3 ./hooks/bus-hook.py` (relative) for SessionStart/PreInvocation/Stop, identical in repo and installed copy | `adapters/agy/hooks.json`; `~/.gemini/config/plugins/agent-bus/hooks.json` |
| E2 | `_run_bus` returns `None` on any nonzero rc, timeout (5s), or `OSError`; stderr captured and discarded; SessionStart prints `{}` regardless of register outcome | `adapters/agy/hooks/bus-hook.py` (`_run_bus`, `main`) |
| E3 | Empty `conversationId` (payload + `ANTIGRAVITY_CONVERSATION_ID` env both absent) returns `{}` before any event dispatch — no register, no heartbeat, no log | `bus-hook.py:main` |
| E4 | Payload keys are camelCase (agy protojson): `conversationId`, `hookEventName`, `cwd`, `invocationNum`, … Partial snake_case fallbacks would miss `continuationActive`/`isSubagent`, so Phase 1 keeps camelCase only | `bus-hook.py` payload reads |
| E5 | `_bus_bin()`: `~/.local/bin/agent-bus` if `.exists()` else bare `agent-bus` (PATH). Runtime dir `~/.local/lib/agent-bus/bin/agent-bus` (required by `install.sh`) is not a candidate, and `.exists()` accepts non-executable files | `bus-hook.py:_bus_bin`, `adapters/agy/install.sh` |
| E6 | 162 agy sessions in live DB; 166 `session.registered` events; cwd spread over 9 workspaces (expert-winner 89, AAI3 56, home 6, agent-bus 5, …) — registration works when paths line up | `/tmp/agent-bus-501/bus.db` (read-only) |
| E7 | `register_session` defaults `listen_mode="normal"` (`messaging.py:263`; CLI default `cli.py:223`). Live DB (review check): `offline+off+tomb=0: 134`, `offline+off+tomb=1: 1`, `offline+normal+tomb=0: 24`. Rows get `listen=off` from stopped-slot expiry (`liveness.py:103`), tombstone (`tombstone.py:151`), deregister (`messaging.py:519`), or explicit `listen off` — NOT from `liveness.py:126-166` reap (status-only flip to `stopped`) and NOT from the hook subagent default (135/162 are mostly reaped/deregistered rows) | bus.db; `messaging.py`, `liveness.py`, `tombstone.py` |
| E8 | agy log records only `hooks_manager.go: loaded 2 named hooks from 2 hooks.json file(s)` at startup; zero hook-invocation or hook-error lines in recent logs | `~/.gemini/antigravity-cli/log/cli-20261211_*.log` |
| E9 | Resumed-offline trap: `PreInvocation` runs `heartbeat --status busy`; on an existing `offline+off` row heartbeat **succeeds** (rc=0, no re-register), flipping it to `busy+off` with stale `pid`/`pid_start`; the hook then sees `listen_mode == 'off'` and bails `{}` — every invocation, until manual `/agent-bus`. Each subprocess call also gets its own 5s timeout (3 calls = 15s > hooks.json 10s) | `bus-hook.py` PreInvocation branch; `hooks.json` timeout |

Note on E1/E6: registrations with workspace cwds prove the hook *can* run today (agy may resolve `./hooks/...` against the plugin root, or those rows came from the manual `/agent-bus` flow). The relative path is a fragility to eliminate, not a proven sole cause — the proven defects are E9 (state handling) and the invisible-failure construction (E2/E3/E8).

## Root causes

- **RC1 — Silent failure by construction (primary).** Every failure mode (script not found, binary not found, register rc!=0, timeout, schema mismatch, malformed payload) collapses to `{}` with no log anywhere. "Sometimes doesn't register and nobody can tell why".
- **RC2 — Cwd/PATH-dependent resolution.** Relative hook command (E1) + PATH/`exists()` fallback (E5) make registration depend on agy hook-process cwd, hook-env PATH, and file executability — all outside the hook's control.
- **RC3 — PreInvocation state handling strands resumed conversations (restated after review).** The server listen default is already `normal` (E7). The strand mechanism is E9: heartbeat-first flips `offline+off -> busy+off`, then the listen-off bail repeats forever; SessionStart never re-fires for a resumed conversation. Phase 1 fixes the *handling* (state-first triage, no busy+off flip, live-off still heartbeats) but deliberately does NOT resurrect `offline+off` rows — see Known limitations.
- **RC4 — Deadline miss.** Per-call 5s timeouts (×3) exceed hooks.json's 10s timeout; agy may kill slow hooks mid-invocation, compounding RC1's silence.

## Design decisions

### D1 — Absolute hook command via install-time python-json rewrite (repo file unchanged)
`install.sh` rewrites the **installed** `hooks.json` with `python3` (`json.load` -> replace `./hooks/bus-hook.py` with `${AGY_PLUGIN_DIR}/hooks/bus-hook.py` in each event's command -> `json.dump`), idempotently; no `sed`. Repo `adapters/agy/hooks.json` keeps the relative path (direct checkouts keep working). Task 1 verifies how agy executes `command` (shell vs direct argv split) and whether a plugin-root variable exists: prefer the variable if supported; never blindly `shlex.quote` (wrong under argv-split). If execution mode remains unknown: emit the unquoted absolute path and **refuse install if `${AGY_PLUGIN_DIR}` contains whitespace**. Rewrite fails loudly if the expected relative string is absent. Tests live in `tests/test_installers.py` reusing its existing fixture (`install.sh:10` copies from `${RUNTIME_DIR}/adapters/agy`).

### D2 — Hardened, one-line-per-invocation diagnostic log
`<bus_root>` = `$AGENT_BUS_DIR` else `/tmp/agent-bus-$UID`, with ensure-root-style ownership/mode check on the root (mirror existing bus-root helpers; keeps tests isolated). Open `<bus_root>/agy-hook.log` with `O_NOFOLLOW|O_NONBLOCK|O_CREAT|O_APPEND`, then `fstat`: require `S_ISREG`, uid match with the root owner, `fchmod 0o600` — this kills TOCTOU symlink attacks and planted-FIFO stalls (O_NONBLOCK on a FIFO open would otherwise block). Rotation: when size > 256KB, single atomic `os.replace(path, path + ".1")` and reopen (drop any line-rewrite scheme). Every invocation appends **exactly one concise outcome line**: `ts event=<name> outcome=<registered|heartbeat|inbox|bail:<reason>|error> rc=<n|-> cwd=<basename>` — so silence is never ambiguous. Failure lines include a redacted, CR/LF-escaped, length-bounded stderr tail. **Never** log argv beyond argv0, inbox output, or message bodies. `AGENT_BUS_AGY_HOOK_LOG=off` disables all logging. Logging is best-effort (try/except; never breaks the hook response). Stdout contract and 10s hooks.json timeout unchanged.

### D3 — DROPPED (review cut): explicit `--listen normal`
Server default is already `normal` (`cli.py:223`, `messaging.py:263`); the hook passing nothing is correct for non-subagents. Subagent branch keeps `--listen off`; `AGENT_BUS_LISTEN` env override unchanged. No change.

### D4 — DROPPED (review cut): snake_case payload fallbacks
agy payloads are camelCase protojson (`conversationId`, `hookEventName`, `continuationActive`, `isSubagent`, …). Partial fallbacks for only two keys would be misleading dead code. Keep exact camelCase reads; missing-id bail is logged per D2.

### D5 — Bus binary candidates with executability check
`_bus_bin()`: `~/.local/bin/agent-bus`, `~/.local/lib/agent-bus/bin/agent-bus`, then PATH `agent-bus`. Accept a candidate only if `os.access(path, os.X_OK)` (replacing `.exists()`, which accepts non-executable files).

### D6 — PreInvocation reorder: state-first triage under one shared deadline
`_run_bus` takes a **deadline**: each hook invocation computes one monotonic deadline (~8s, inside hooks.json's 10s) and every subprocess call gets `timeout=max(0, deadline-now)`; on expiry, treat as failure (log outcome, emit valid response). `_session_state` becomes **tri-state**: `missing` (whoami rc!=0 / not-found), `error` (timeout/unparseable), else row state (`status`, `listen_mode`). PreInvocation order and rules:

1. **Read state first** (`whoami`/state query) — before any heartbeat can flip `offline+off -> busy+off` (E9).
2. `missing` -> lazy-register (`_register_args`), then proceed (heartbeat/inbox as today).
3. **live (`online`/`busy`/`idle`) + `listen=off`** -> **still call `heartbeat --status busy`** (a deliberately deaf-but-live session must not be reaped into offline), then bail `{}`. Stays deaf, stays alive.
4. **`offline`/`stopped` + `listen=off`** -> do **NOT** heartbeat; bail `{}` (never manufacture `busy+off`).
5. **`offline`/`stopped` + `listen!=off`** -> **re-register** (re-attests fresh `pid`/`pid_start`; register is idempotent, restores live status) then proceed to heartbeat/inbox. Safe: deregister/tombstone always set `listen=off`, so `listen!=off` rows carry zero deliberate-deregister ambiguity (24 live `offline+normal` rows recover automatically). This rule added at Claude sign-off (GO-AHEAD amendment).
6. `error` -> bail `{}` (logged; next invocation retries — no state mutation on uncertainty).
7. Otherwise (listening) -> `heartbeat --status busy` -> inbox, as today.

`Stop` keeps its Phase-1 behavior except ordering (Claude review-fix pass): it now reads state FIRST and only heartbeats `idle` for a live listening row, so a reaped `offline+off` row is never flipped to `idle+off`; no re-register on Stop. Registration stays idempotent server-side, so the missing-row path is safe to re-run.

## Known limitations (explicit, Phase 1)

- **Resumed `offline+off` sessions remain deaf until manual `/agent-bus`.** A reaped row and a deliberately deregistered/tombstoned row look identical (`offline+off`, 134+1 live rows); auto-resurrecting would resurrect sessions the owner/user deliberately deregistered. Phase 1 stops making it worse (rule 4: no busy+off flip; bail is logged) but does not recover listening. (`offline`+`listen!=off` rows DO recover via rule 5 — no deregister ambiguity there.) Revisit the `off` case only with a safe discriminator (deregister reason/tombstone state + resume-TTL window).
- Heartbeat does not refresh `pid`/`pid_start` on a resumed row in Phase 1; stale-owner attribution for resumed `offline+off` rows persists (see Task 1 `resolve_owner_pid` verification). Rule 5 re-register refreshes pid for `listen!=off` recoveries.

## Compatibility / risks

- Installed plugin refreshed by reinstalling; installed hooks.json differs from repo only in command path. Rewrite reads the pristine repo file each install (idempotent under re-install).
- D6 adds a state-first query to PreInvocation (the hook already calls `_session_state` there today) — net subprocess count unchanged in the listening path; deadline (D6) bounds worst case under hooks.json's 10s.
- Log under bus root, `0o600`, symlink/FIFO-safe (D2); argv0/event/rc/cwd-basename only — no message bodies, no inbox content.

## Verification tasks flagged by review

- **T1:** On a live/simulated agy hook, verify `resolve_owner_pid` (`identity.py:279-333`) behavior for agy sessions (owner pid attribution under the installed absolute-path command, arbitrary cwd).
- **T2:** Verify agy `command` execution mode (shell vs argv split) + plugin-root variable availability (feeds D1 quoting decision). **Outcome (implementation time):** `agy --help` exposes no plugin-root variable; binary strings probe inconclusive (compressed binary). Conservative path taken per D1: unquoted absolute path emitted, install refuses whitespace in `${AGY_PLUGIN_DIR}`.
- **T3:** Verify `whoami`/heartbeat outputs carry the fields the D6 tri-state needs (missing vs error vs row); pin exact CLI calls in implementation.
