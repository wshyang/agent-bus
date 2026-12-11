# Tasks

## 1. Verify agy hook semantics

- [ ] 1.1 Determine how agy executes hook `command` (shell vs direct argv split) and whether a plugin-root variable is substituted (docs, `agy --help`, binary strings). Record in design.md D1; this decides quoting (never blind `shlex.quote`).
- [ ] 1.2 Confirm `whoami`/state-query and `heartbeat` outputs carry what D6 tri-state needs (missing vs error vs `status`+`listen_mode`); pin exact CLI calls + parse rules.
- [ ] 1.3 Verify `resolve_owner_pid` (`identity.py:279-333`) on a live/simulated agy hook with the installed absolute-path command from an arbitrary cwd (owner pid attribution correct).

## 2. install.sh rewrites installed hook command

- [ ] 2.1 `adapters/agy/install.sh`: rewrite the *installed* `hooks.json` via `python3` (`json.load`/`json.dump`, no sed): `./hooks/bus-hook.py` -> `${AGY_PLUGIN_DIR}/hooks/bus-hook.py` for all events; idempotent; exit nonzero with a clear message if the expected string is absent. Refuse install if execution mode unknown (1.1) and `${AGY_PLUGIN_DIR}` contains whitespace.
- [ ] 2.2 Extend `tests/test_installers.py` (existing fixture; `install.sh:10` copies from `${RUNTIME_DIR}/adapters/agy`): installed hooks.json has absolute paths, repo file untouched, second run idempotent, whitespace-dir refusal where applicable.

## 3. bus-hook.py hardened outcome log

- [ ] 3.1 `_bus_root()` honoring `AGENT_BUS_DIR` else `/tmp/agent-bus-$UID`, with ensure-root-style ownership/mode check on the root.
- [ ] 3.2 Log open: `os.open(O_NOFOLLOW|O_NONBLOCK|O_CREAT|O_APPEND, 0o600)` + `fstat` (`S_ISREG`, uid match, `fchmod 0o600`); refuse (no write, no stall) on symlink/FIFO/wrong-uid. All writes best-effort try/except.
- [ ] 3.3 Rotation: size > 256KB -> atomic `os.replace(path, path+".1")`, reopen fresh.
- [ ] 3.4 Exactly one outcome line per invocation: `ts event= outcome= rc= cwd=<basename>` (+ redacted/CR-LF-escaped/bounded stderr tail on errors). Never log argv beyond argv0, inbox output, or bodies. `AGENT_BUS_AGY_HOOK_LOG=off` disables.

## 4. bus-hook.py deadline, tri-state, PreInvocation rules

- [ ] 4.1 `_run_bus(argv, deadline)`: per-call timeout = remaining budget of one shared ~8s monotonic deadline per hook invocation; expired -> failure path (logged outcome, valid response).
- [ ] 4.2 `_session_state` tri-state: `missing` / `error` / row(`status`, `listen_mode`) via the 1.2-pinned calls.
- [ ] 4.3 PreInvocation reorder per D6: state first; `missing` -> register+proceed; live+off -> heartbeat busy then bail; `offline`/`stopped`+off -> no heartbeat, bail; `offline`/`stopped`+listen!=off -> re-register (fresh pid) + proceed; `error` -> bail, no mutation; listening -> heartbeat + inbox (existing urgent/coalesce logic preserved).
- [ ] 4.4 `_bus_bin()`: candidates `~/.local/bin/agent-bus`, `~/.local/lib/agent-bus/bin/agent-bus`, PATH; accept filesystem candidate only if `os.access(..., os.X_OK)`.
- [ ] 4.5 No Stop changes; no listen-default changes; no payload fallbacks (D3/D4 dropped).

## 5. Tests

- [ ] 5.1 Hook tests (extend `tests/test_spools_and_wait.py` / `tests/test_subagent_isolation.py` patterns, stub bus binary/state): full tri-state matrix — missing->register; live+off->heartbeat called + bail, inbox NOT called; offline+off->heartbeat NOT called, bail; offline+normal->register called + inbox proceeded; error->bail no mutation; listening->heartbeat+inbox.
- [ ] 5.2 Log tests (temp `AGENT_BUS_DIR`): stub exits 3 -> one outcome line w/ rc; mode `0o600`; symlinked path refused (target untouched); FIFO path refused without stall; >256KB -> `.1` rotation via replace; env-off -> zero lines; body/argv content absent from log.
- [ ] 5.3 Deadline test: stub bus sleeping past budget -> hook returns valid `{}` within ~8s (assert elapsed < 10s), later calls skipped.
- [ ] 5.4 `_bus_bin` test: non-executable `~/.local/bin/agent-bus` skipped for executable runtime-dir candidate (HOME fixtures).
- [ ] 5.5 Cwd independence: run the *installed* hooks.json SessionStart command verbatim from an unrelated temp cwd (stub bus via candidates) -> register recorded.
- [ ] 5.6 Full suite green: `python3 -m unittest discover -s tests -v`.

## 6. Docs and manual verification

- [ ] 6.1 README/skills: install-time hooks.json rewrite; troubleshooting pointer to `<bus_root>/agy-hook.log`; Known limitation: resumed `offline+off` sessions stay deaf until `/agent-bus` (by design — never resurrect deregistered sessions).
- [ ] 6.2 Manual: fresh agy session from an unrelated workspace cwd appears in `agent-bus peers` WITHOUT typing `/agent-bus`.
- [ ] 6.3 Manual: a live agy session deliberately `listen off` keeps heartbeating on prompts (stays online, receives nothing); a reaped `offline+off` conversation resumed by a prompt stays deaf with the bail visible in `agy-hook.log` (limitation confirmed, not "fixed").
