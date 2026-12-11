# Tasks

## 1. Register cwd warnings (F1)
- [ ] 1.1 `src/agent_bus/messaging.py`: cwd-warning helper in `register_session` (unreadable short-circuits; `detect_repo_root` no-git check; live-peer root comparison capped at 20 peers, newest first, with the design subprocess budget: dedupe peer cwds, `peer.cwd == eff_cwd` matched with zero subprocesses, ≤5 distinct peer `detect_repo_root` calls, fail-open skip on git error); conditional `out["warnings"]` key only when non-empty; registration never blocked.
- [ ] 1.2 `src/agent_bus/cli.py`: register handler prints each warning to stderr (`warning: ...`), exit stays 0; `--json` carries the key via the record.
- [ ] 1.3 Tests: unreadable cwd warns `cwd_unreadable` and registers; readable non-git cwd warns `cwd_no_git_root`; differing live-peer root warns `cwd_differs_from_peers` naming the peer; healthy cwd has no `warnings` key; CLI stderr + JSON surfaces asserted; subprocess-count test (monkeypatch `detect_repo_root` with a counter): 20 peers over few distinct cwds ⇒ ≤5 peer probes and no probe for same-cwd peers.

## 2. Monitor: stopped/offline unacked task alert (F1)
- [ ] 2.1 `src/agent_bus/monitor.py`: check #6 `STOPPED_UNACKED_TASK` per design Decision 2 (kind `task.assign`, state `IN ('queued','delivered')`, age ≥ `ack_threshold` via `COALESCE(delivered_at, created_at)`, recipient `stopped`/`offline`, non-`low`; evidence names assigner + `waiting_since`; `unstick_target` = live leader, else live assigner, else none; existing fingerprint/cooldown machinery reused).
- [ ] 2.2 Tests (`tests/test_ledger_and_monitor.py`): stopped recipient fires with assigner+leader; offline recipient fires; still-`queued` aged assign (died-before-fetch) fires; no-leader case falls back to live assigner as `unstick_target`; fresh (< threshold), acked, `orphaned`, and `low` stay silent; live recipient fires only `UNACKED_DELIVERY` (disjointness).

## 3. Noise filtering (F7)
- [ ] 3.1 `src/agent_bus/monitor.py`: exclude `role=subagent` from the `analyze_stalls` session set; retain live listen-off peers; no change to the `list_peers` default filter.
- [ ] 3.2 Tests: peers default excludes offline+subagent and `--all` restores both (pinning); monitor: busy subagent does not suppress `ALL_IDLE_OPEN_WORK`; subagent unacked delivery does not fire `UNACKED_DELIVERY`.

## 4. Swarm ledger drift warning (F2)
- [ ] 4.1 `src/agent_bus/monitor.py`: check #7 `SWARM_LEDGER_DRIFT` per design Decision 4 (active run, ≥1 task, all `pending`, board post at/after `run.created_at` with `LANDED`/`VERIFIED` substring in upper(subject/body); evidence capped at 5 ids; no state mutation).
- [ ] 4.2 Tests: AAI3 replay fires once per run; body-only and subject-only matches fire; pre-run posts silent; any non-`pending` task silent; closed run silent.

## 5. Harness-reported model + visibility (F8)
- [ ] 5.1 `adapters/pi/index.ts`: prefer live `ctx.model` (`<provider>/<id>`) at register, `AGENT_BUS_MODEL` fallback; preflight `^[A-Za-z0-9._:/-]{1,128}$` on the live-model string and omit `--model` when it fails (registration never breaks).
- [ ] 5.2 `adapters/claude/hooks/session-hook.py`: pass `AGENT_BUS_MODEL` env at register (parity with `bus_monitor.py`); opportunistically pass non-empty string `payload["model"]` when present, with the same preflight/omit guard. agy/opencode: env paths verified, no code change (note in adapter README if it lists sources).
- [ ] 5.3 `src/agent_bus/cli.py`: monitor handler adds aggregate `model_diversity` scoped to live non-subagent sessions (`status NOT IN ('offline','stopped') AND role != 'subagent'`), computed after `analyze_stalls` (post-reap); JSON key + `models:` text line, omitted when no live model recorded; `analyze_stalls` shape unchanged. Peers `model=` printing pinned by test.
- [ ] 5.4 Tests: pi adapter static (live ctx model preferred, env fallback, preflight guard present); claude hook static (env model passed, guard present); `validate_model` accepts `openrouter/meta/muse-ember-1.1:free`; monitor diversity present (live only — offline/stopped/subagent rows excluded)/absent; peers row shows `model=`.

## 6. F6 `last_turn_at` — deferred by design
- [ ] 6.1 No code. `design.md` Decision 6 records the deferral rationale and the revisit trigger (agy turn-end event verified); if implementation later proves the trigger met, add as a follow-up change sequencing schema v11 after `pi-fleet-model-switch`.

## 7. Protocol documentation hygiene (P2)
- [ ] 7.1 `skills/agent-bus/SKILL.md`: §1 sprint-start checklist (`trust project` once per sprint; passcode-persistence note); §4 (leader claim + fresh checkpoint before `#roster`; `APPROVED-T2` id/waiver before `LANDED`; keep `swarm_tasks` current or expect `SWARM_LEDGER_DRIFT`; `STOPPED_UNACKED_TASK` operator action); §5/§6 (`#seams` pin + shim-strip checklist item; `--compact`/rotation between waves).
- [ ] 7.2 `README.md`: one short paragraph under the monitor/peers area (cwd warnings, new monitor codes, model diversity) — only if the quick-command block needs the new surfaces discoverable.

## 8. Verification
- [ ] 8.1 New/updated tests in `tests/test_ledger_and_monitor.py`, register/peers tests, adapter static tests; full suite green via `python3 -m unittest discover -s tests` including `tests/test_audit_hygiene.py` (no schema bump: `SCHEMA_VERSION` unchanged).
