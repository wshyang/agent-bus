# Tasks

## 1. Register cwd warnings (F1)
- [x] 1.1 `src/agent_bus/messaging.py`: cwd-warning helper in `register_session` (unreadable short-circuits; `detect_repo_root` no-git check, suppressed when `project is None` and effective project is `_global`; live-peer root comparison capped at 20 peers, newest first, under ONE shared wall-clock budget `CWD_PROBE_BUDGET_SECONDS = 1.0` checked before every probe: short-circuit when newest peer cwd == `eff_cwd`, dedupe peer cwds, ≤5 distinct peer probes, fail-open skip on budget expiry/git error); conditional `out["warnings"]` key only when non-empty; registration never blocked.
- [x] 1.2 `src/agent_bus/cli.py`: register handler prints each warning to stderr (`warning: ...`), exit stays 0; `--json` carries the key via the record.
- [x] 1.3 Tests: unreadable cwd warns `cwd_unreadable` and registers; readable non-git cwd with explicit `--project` warns `cwd_no_git_root`, but implicit `_global` registration warns nothing; differing live-peer root warns `cwd_differs_from_peers` naming the peer; healthy cwd has no `warnings` key; CLI stderr + JSON surfaces asserted; subprocess-count test (monkeypatch `detect_repo_root` with a counter): 20 peers over few distinct cwds ⇒ ≤5 peer probes and no probe when newest peer cwd == `eff_cwd`; sleeping-stub test (`detect_repo_root` sleeps seconds) ⇒ register still completes promptly (budget fail-open).

## 2. Monitor: stopped/offline unacked task alert (F1)
- [x] 2.1 `src/agent_bus/monitor.py`: check #6 `STOPPED_UNACKED_TASK` per design Decision 2 (kind `IN ('task.assign','handoff')`, state `IN ('queued','delivered')`, age ≥ `ack_threshold` via `COALESCE(delivered_at, created_at)`, non-`low`; recipient `stopped` OR `offline` with `now - last_seen ≤ 21600` (6h); when an active run exists, `created_at ≥ run.created_at`; ORDER BY `waiting_since` ASC capped at 5 findings with total count in each summary; evidence names assigner + `waiting_since`; `unstick_target` = live leader, else live assigner, else none; existing fingerprint/cooldown machinery reused).
- [x] 2.2 Tests (`tests/test_ledger_and_monitor.py`): stopped recipient fires with assigner+leader; recently-offline recipient fires; still-`queued` aged assign (died-before-fetch) fires; `handoff` kind fires; no-leader case falls back to live assigner as `unstick_target`; offline >6h stays silent; pre-run assign stays silent when an active run exists; 7 matches ⇒ exactly 5 findings (oldest) with total in summaries; fresh (< threshold), acked, `orphaned`, and `low` stay silent; live recipient fires only `UNACKED_DELIVERY` (disjointness).

## 3. Noise filtering (F7)
- [x] 3.1 `src/agent_bus/monitor.py`: exclude `role=subagent` from the `analyze_stalls` session set; retain live listen-off peers; no change to the `list_peers` default filter.
- [x] 3.2 Tests: peers default excludes offline+subagent and `--all` restores both (pinning); monitor: busy subagent does not suppress `ALL_IDLE_OPEN_WORK`; subagent unacked delivery does not fire `UNACKED_DELIVERY`.

## 4. Swarm ledger drift warning (F2)
- [x] 4.1 `src/agent_bus/monitor.py`: check #7 `SWARM_LEDGER_DRIFT` per design Decision 4 (active run, ≥1 task, all `pending`; board posts `created_at ≥ run.created_at` excluding authors `run.created_by` and the current live leader; Python regex `^(\[#[^\]]+\]\s*)?(LANDED|VERIFIED)\b` case-insensitive on **subject only**; evidence capped at 5 ids; no state mutation).
- [x] 4.2 Tests: AAI3 replay fires once per run (worker-authored `[#board] LANDED …` subject); `UNVERIFIED` subject silent; body-only `LANDED` silent; leader/`created_by`-authored `#roster` post quoting `LANDED` silent; pre-run posts silent; any non-`pending` task silent; closed run silent.

## 5. Harness-reported model + visibility (F8)
- [x] 5.1 `adapters/pi/index.ts`: prefer live `ctx.model` (`<provider>/<id>`) at register, `AGENT_BUS_MODEL` fallback; preflight `^[A-Za-z0-9._:/-]{1,128}$` on the live-model string and omit `--model` when it fails (registration never breaks).
- [x] 5.2 `adapters/claude/hooks/session-hook.py`: pass `AGENT_BUS_MODEL` env at register (parity with `bus_monitor.py`); opportunistically pass non-empty string `payload["model"]` when present, with the same preflight/omit guard. agy/opencode: env paths verified, no code change (note in adapter README if it lists sources).
- [x] 5.3 `src/agent_bus/cli.py`: monitor handler adds aggregate `model_diversity` scoped to live non-subagent sessions (`status NOT IN ('offline','stopped') AND role != 'subagent'` — stopped models deliberately excluded, documented in design Decision 5/L3), computed after `analyze_stalls` (post-reap); JSON key + `models:` text line, omitted when no live model recorded; `analyze_stalls` shape unchanged. Peers `model=` printing pinned by test.
- [x] 5.4 Tests: pi adapter static (live ctx model preferred, env fallback, preflight guard present); claude hook static (env model passed, guard present); `validate_model` accepts `openrouter/meta/muse-ember-1.1:free`; monitor diversity present (live only — offline/stopped/subagent rows excluded)/absent; peers row shows `model=`.

## 6. F6 `last_turn_at` — deferred by design
- [x] 6.1 No code. `design.md` Decision 6 records the deferral rationale and the revisit trigger (agy turn-end event verified); if implementation later proves the trigger met, add as a follow-up change sequencing schema v11 after `pi-fleet-model-switch`.

## 7. Protocol documentation hygiene (P2)
- [x] 7.1 `skills/agent-bus/SKILL.md`: §1 sprint-start checklist (`trust project` once per sprint; passcode-persistence note); §4 (leader claim + fresh checkpoint before `#roster`; `APPROVED-T2` id/waiver before `LANDED`; keep `swarm_tasks` current or expect `SWARM_LEDGER_DRIFT`; `STOPPED_UNACKED_TASK` operator action); §5/§6 (`#seams` pin + shim-strip checklist item; `--compact`/rotation between waves).
- [x] 7.2 `README.md`: one short paragraph under the monitor/peers area (cwd warnings, new monitor codes, model diversity) — only if the quick-command block needs the new surfaces discoverable.

## 8. Verification
- [x] 8.1 New/updated tests in `tests/test_ledger_and_monitor.py`, register/peers tests, adapter static tests; full suite green via `python3 -m unittest discover -s tests` including `tests/test_audit_hygiene.py` (no schema bump: `SCHEMA_VERSION` unchanged).
