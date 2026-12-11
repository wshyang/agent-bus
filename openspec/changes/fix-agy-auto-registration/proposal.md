# Proposal

## Why

agy sessions sometimes never appear on the bus: the owner has to type `/agent-bus` to make the session register. Investigation against live evidence (repo @ `bde8a45`, installed plugin at `~/.gemini/config/plugins/agent-bus/`, agy logs, bus audit DB) found the failure is silent by construction and has three compounding causes:

1. **Every hook failure is swallowed.** `adapters/agy/hooks/bus-hook.py:_run_bus` discards exit codes and stderr (5s timeout), and `SessionStart` prints `{}` even when `register` failed. agy's own log only records "hooks loaded" (`hooks_manager.go: loaded 2 named hooks`) — hook invocations and failures leave no trace anywhere, so a broken registration is indistinguishable from a working one.
2. **Registration depends on relative-path and PATH luck.** `hooks.json` invokes `python3 ./hooks/bus-hook.py`, which resolves only if agy runs hooks with cwd = plugin root (the hook payload `cwd` is the workspace). `_bus_bin()` falls back to a bare `agent-bus` PATH lookup when `~/.local/bin/agent-bus` is absent; hook environments may not carry that PATH, and the resulting `OSError` is swallowed per (1).
3. **PreInvocation state handling strands resumed conversations.** `register_session` already defaults `listen_mode="normal"` (`messaging.py:263`, `cli.py:223`) — the hook's listen default is NOT the bug. Live DB check (2026-12-11): `offline+off+tomb=0: 134`, `offline+off+tomb=1: 1`, `offline+normal+tomb=0: 24`. Rows land `offline+off` via stopped-slot expiry (`liveness.py:103`), tombstone (`tombstone.py:151`), deregister (`messaging.py:519`), or explicit `listen off` — `liveness.py:126-166` reap itself only flips status to `stopped`. When such a conversation resumes, `PreInvocation` runs `heartbeat --status busy` on the existing row: heartbeat **succeeds**, flipping `offline+off` into `busy+off` (busy but deaf, stale pid) — then the hook sees `listen_mode == 'off'` and bails silently forever. SessionStart does not fire again for a resumed conversation, so nothing re-registers it; the owner types `/agent-bus`. Additionally each bus call gets its own 5s timeout, so one hook invocation can burn 3×5s=15s against hooks.json's 10s timeout.

DB evidence: 166 `session.registered` events / 162 distinct agy sessions, cwd spread over 9 workspace dirs (expert-winner 89, AAI3 56, agent-bus 5, …) — registrations do happen when the paths above line up; failures leave no rows and no logs.

## What Changes

- `hooks.json` command becomes install-time absolute: `install.sh` rewrites the *installed* `hooks.json` via `python3` `json.load`/`json.dump` (no sed), replacing `./hooks/bus-hook.py` with `${AGY_PLUGIN_DIR}/hooks/bus-hook.py`, idempotently. The repo `hooks.json` stays untouched (relative path) so direct repo checkouts keep working. How agy executes `command` (shell vs direct argv split) is verified first (Task 1) — no blind `shlex.quote`; if execution mode stays unknown, emit the unquoted absolute path and refuse install when `AGY_PLUGIN_DIR` contains whitespace. (If a supported agy plugin-root variable exists, prefer it.)
- `bus-hook.py` failure surfacing: `_run_bus` captures rc/stderr; every invocation appends **one concise outcome line** (event, outcome, rc, brief cwd breadcrumb — never argv, inbox output, or message bodies) to `<bus_root>/agy-hook.log`. `<bus_root>` = `$AGENT_BUS_DIR` else `/tmp/agent-bus-$UID` with ensure-root-style ownership/mode check. Hardened open: `O_NOFOLLOW|O_NONBLOCK`, then `fstat` (`S_ISREG`, uid match, `fchmod 0o600`); CR/LF escaped, stderr tail redacted/bounded; single atomic rotation `os.replace` to `agy-hook.log.1` past 256KB. `AGENT_BUS_AGY_HOOK_LOG=off` disables. Stdout contract unchanged; hooks still never block the agent.
- `PreInvocation` reorder + shared deadline + tri-state state (the RC3 fix, Phase 1 scope): query state **first** (`whoami`/`_session_state` tri-state: `missing` / `error` / row+status+listen) under **one shared ~8s deadline** for all subprocess calls in the invocation. Rules: `missing` -> lazy-register then proceed; **live + `listen=off`** -> still `heartbeat --status busy` (a deliberately deaf-but-live session must not be reaped), then bail `{}`; **`offline`/`stopped` + `listen=off`** -> do NOT heartbeat (never flip `offline+off` to `busy+off`), bail `{}`; **`offline`/`stopped` + `listen!=off`** -> re-register (fresh pid; deregister always sets off, so zero ambiguity) then proceed; otherwise heartbeat -> inbox. `Stop` re-register is **dropped** (out of scope).
- `_bus_bin()` candidates, in order: `~/.local/bin/agent-bus`, `~/.local/lib/agent-bus/bin/agent-bus`, then PATH — executability via `os.access(..., os.X_OK)`, not `.exists()`.
- Tests: installed-command cwd independence + install rewrite (`tests/test_installers.py` fixtures), hardened-log behavior (symlink/FIFO refusal, 0o600, rotation, env-off, one-line-per-invocation), full PreInvocation tri-state matrix (incl. live-off-still-heartbeats and offline-off-no-heartbeat), shared-deadline timeout safety, missing-id bail logging.

## Known limitations (explicitly NOT fixed in Phase 1)

- **Resumed `offline+off` sessions stay deaf until manual `/agent-bus`.** Deliberately deregistered/tombstoned sessions must NEVER be auto-resurrected, and a reaped `offline+off` row is indistinguishable from a deliberately-off one without more state — so Phase 1 prevents making it worse (no `busy+off` flip) and logs the bail, but does not resurrect. Revisit only with a safe discriminator (e.g. tombstone/deregister reason + resume-TTL window).

## Capabilities

### New Capabilities
- `agy-auto-registration`: agy lifecycle hooks register sessions reliably on SessionStart/PreInvocation (missing-row lazy-register), handle live/offline/listen state correctly without stranding or resurrecting sessions, independent of hook cwd/PATH, under one shared deadline, with hardened diagnosable logging.

## Impact

- Modules: `adapters/agy/install.sh` (python-json rewrite of installed hooks.json), `adapters/agy/hooks/bus-hook.py` (shared-deadline `_run_bus`, tri-state `_session_state`, PreInvocation reorder/rules, hardened outcome log, `_bus_bin` X_OK). Repo `adapters/agy/hooks.json` unchanged. Installed copy refreshed by reinstalling.
- No core `src/agent_bus/*` changes; bus CLI contract unchanged. No new dependencies (stdlib only).
- Out of scope: Stop-hook re-register (Stop only reordered to state-first triage in the Claude review-fix pass); resurrecting deregistered/reaped `offline+off` sessions (known limitation above); listen-default changes (already `normal` server-side); payload-key fallbacks (agy's camelCase protojson is authoritative — partial snake_case support dropped as misleading).
