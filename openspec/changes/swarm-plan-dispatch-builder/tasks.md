# Tasks

Implementation checklist for the follow-up change. Dependency-ordered: core
schema/ledger (§1) → CLI (§2) → core tests (§3) → UI server (§4) → UI
frontend (§5) → UI tests, docs, verification (§6). Planning artifacts only in
this change; no task here is started until implementation is assigned.
All paths/flags verified on branch `pi/pi-fleet-model-switch` (design.md).

## 1. Core — Schema v14 + Ledger (src/agent_bus/)

- [x] 1.1 `src/agent_bus/db.py`: bump `SCHEMA_VERSION` 13 → 14
  (`db.py:16`); add `depends_on_json TEXT NOT NULL DEFAULT '[]'` to the
  `swarm_tasks` CREATE TABLE in `SCHEMA_SQL` (`db.py:229-253`); add guarded
  `_migrate_v13_to_v14` following `_migrate_v12_to_v13` (`db.py:766-788`):
  `ALTER TABLE swarm_tasks ADD COLUMN depends_on_json TEXT NOT NULL DEFAULT
  '[]'` only when `"depends_on_json" not in _table_columns(conn,
  "swarm_tasks")`; register `(14, _migrate_v13_to_v14)` in `MIGRATIONS`
  (`db.py:791-804`). No `swarm_runs` changes; fanout/wave-review inserts
  (`ledger.py:599`, `ledger.py:892`) untouched (column default `'[]'`).
- [x] 1.2 `src/agent_bus/ledger.py`: add keyword-only
  `depends_on: Iterable[str] | None = None` to `add_task`
  (`ledger.py:316-330`); inside the existing `immediate_tx`, after the
  active-run lookup: generate `task_id` first, normalize deps (strip, drop
  empties, dedupe preserving order), reject self-dep, reject any dep that is
  missing or in a different run (`ValueError` naming the dep), run the DFS
  cycle check over the run's `{id: depends_on}` graph plus the provisional
  new edge (GRAY-revisit = cycle; malformed stored JSON = `ValueError` naming
  that task), then INSERT with `depends_on_json` and add `"depends_on": deps`
  to the `swarm.task_added` audit details (`ledger.py:372-378`). Default
  `None` must be behaviour-identical to today apart from the stored `'[]'`.
- [x] 1.3 `src/agent_bus/ledger.py`: `_parse_depends_on(raw)` helper +
  surface parsed `depends_on` in `add_task` return, `list_tasks`
  (`ledger.py:556-576`), and `get_swarm_status` embedded tasks
  (`ledger.py:306-312`); malformed raw JSON in reads → `depends_on: []` +
  `depends_on_error: <task_id>` on that row, never an exception.

## 2. Core — CLI (src/agent_bus/cli.py)

- [x] 2.1 `tasks add`: add `--depends-on` (`action="append"`, repeatable,
  each occurrence comma-splittable) at the parser site (`cli.py:526-532`);
  handler (`cli.py:1487-1500`) flattens/splits and passes `depends_on=[…]` to
  `add_task`. `tasks update` gains **no** `--depends-on` (create-time only).
- [x] 2.2 `tasks list`: text lines gain `depends=<id1,id2|->`
  (`cli.py:1533-1537` site); `--json` rows carry parsed `depends_on` (§1.3).
  Errors from §1.2 surface via the existing operational exit path (exit 1),
  no new exit codes.

## 3. Core Tests (tests/test_swarm_dependencies.py, new file)

- [x] 3.1 Migration: v13 DB with existing `swarm_tasks` rows → open under v14
  preserves rows with `depends_on_json == '[]'`; re-open is a no-op; fresh DB
  has the column; `PRAGMA user_version == 14`.
- [x] 3.2 `add_task`: dep in same run stored + returned parsed; dep unknown →
  `ValueError`, no row inserted; dep in a different (closed) run → rejected;
  duplicate/blank deps normalized; no `depends_on` argument → `'[]'`
  (regression vs existing `tests/test_ledger_and_monitor.py` expectations).
- [x] 3.3 Self-dep + cycle: patch `ledger.gen_id` to a known id and pass it as
  a dep → rejected; seed a corrupt cycle directly in SQL (A↔B bypassing the
  ledger), then `add_task(depends_on=[A])` → cycle `ValueError` (proves the
  DFS fires even though append-only creation cannot produce a cycle).
- [x] 3.4 CLI: `tasks add --depends-on a,b` and repeated
  `--depends-on a --depends-on b` both succeed on a scratch bus; unknown dep
  exits non-zero; `tasks list` text shows `depends=…` and `--json` shows
  `depends_on`; fanout-created tasks still default to `[]`.

## 4. UI Server (tools/agent-bus-ui/server.py only)

- [x] 4.1 Schema guard: add `"depends_on_json"` to
  `REQUIRED_SCHEMA["swarm_tasks"]` (`server.py:74-79`) — pre-v14 DB refuses to
  start naming `swarm_tasks.depends_on_json`. `/api/tasks`
  (`server.py:404-405`) rows gain parsed `depends_on` (malformed →
  `depends_on: []` + `depends_on_error`, still 200).
- [x] 4.2 `POST /api/builder/tasks` in `_route_post` (`server.py:609`):
  validate `{title}` (+ optional project/owner/verifier_t1/worktree;
  `depends_on` list of non-empty strings), run exactly
  `tasks add --title … [--owner …] [--verifier …] [--worktree …]
  [--depends-on a,b] [--project …]` via existing `run_cli` (argv list,
  `shell=False`, inherited env). No SQL writes — `connect_ro` stays the only
  SQL factory.
- [x] 4.3 `POST /api/dispatch`: items ≤ 20; server re-reads tasks `mode=ro`
  and refuses (409, **zero** CLI calls) unless every item is `pending` in the
  target run and every dep is `done` (corrupt dep JSON → refuse naming the
  task; `expected_artifact` > 1024 chars → 400). Then one roster `post`
  (`[#roster] …`, `--idempotency-key builder-roster:<run_id>:<max
  updated_at>`; failure aborts), then sequential `send --to
  queue:<harness>/<role> --kind task.assign --subject <title ≤160B> --body
  … [--require-model …] [--verifier <stored verifier_target>]
  --idempotency-key builder:<task_id>:<updated_at>` per item, stopping at the
  first failure and returning `{roster_id, sent:[…], failed:{…}}`.
- [x] 4.4 `POST /api/builder/retry` → `tasks update <id> --state pending`;
  `POST /api/builder/reassign` → `tasks update <id> --owner <ref>`. Both via
  `run_cli`, both behind the existing token/Host/Origin gate; startup
  `refuse_agent_env()` gate untouched, no env scrubbing added.

## 5. UI Frontend (tools/agent-bus-ui/static/)

- [x] 5.1 `index.html`: Builder section below the canvas — create form
  (title; harness select `pi|claude|agy|opencode|any`; role; model; worktree;
  expected artifact; T1 verifier; T2 verifier; depends-on multi-select from
  the run's tasks) and builder task list container.
- [x] 5.2 `app.js`: `renderBuilder(tasks)` fed by existing `refreshAll` data
  (`app.js:412-432`) — per task: title/state/`depends=…`, readiness badge
  (display-only mirror of the §7.1 gate), Dispatch/Retry/Reassign buttons
  (Retry only `failed|blocked`; Reassign for non-`done`). Create submit and
  every action go through existing `confirmCli()` (`app.js:70-76`) showing
  exact argv; dispatch dialog carries editable dispatch-time fields
  (harness/role/model/T2/expected artifact). **All** bus-derived strings via
  `el()`/`textContent` — zero `innerHTML`/`insertAdjacentHTML`/`outerHTML`
  in the new code (Phase 1 static-audit test extended to cover it).
- [x] 5.3 `style.css`: builder form/list/readiness styling only; zero external
  references added.

## 6. UI Tests, Docs & Verification

- [x] 6.1 UI tests (`tools/agent-bus-ui/tests/`, stub-`agent-bus` argv-recording
  pattern): schema guard refuses DB missing `depends_on_json`;
  `/api/tasks` parses `depends_on` (malformed row → `[]` + error field, 200);
  create-task argv exact incl. single `--depends-on a,b`; dispatch with unmet
  dep → 409 and stub log empty; dispatch ready → roster `post` argv first,
  then `send` argv per item with `--kind task.assign`, `--require-model`
  (only when model set), `--verifier` (only when stored), exact
  `builder:<id>:<updated_at>` key; roster failure → no send; second send
  failure → stops, first id reported sent; retry/reassign argv exact;
  static audits still green (no `innerHTML` sinks, no external refs, no
  `shell=True`, `mode=ro`-only factory, `src/agent_bus/` untouched by UI).
- [x] 6.2 Docs: `tools/agent-bus-ui/README.md` — Builder view, dispatch
  sequencing, persisted-vs-dispatch-time fields table, the unlinked-dispatch
  limitation + manual `tasks update`/`verify` advancement, pre-v14 DB startup
  refusal remedy; `skills/agent-bus/SKILL.md` — short pointer from the swarm
  playbook to `tasks add --depends-on` + Builder dispatch (no playbook rule
  changes).
- [ ] 6.3 Verification: `pytest tests/test_swarm_dependencies.py
  tests/test_ledger_and_monitor.py tests/test_db_and_firewall.py
  tests/test_audit_hygiene.py`; full backend suite green;
  `python3 -m pytest tools/agent-bus-ui/tests` green; manual smoke on a
  scratch bus (init run → create A, B depends-on A → Dispatch B refused →
  mark A done via CLI → Dispatch B sends roster+assign → Retry/Reassign round
  trip); `openspec validate swarm-plan-dispatch-builder --strict` exit 0.
