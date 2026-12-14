# Design: swarm-plan-dispatch-builder (Phase 2 of local-web-configurator)

Verified against this branch (`pi/pi-fleet-model-switch`): `SCHEMA_VERSION = 13`
at `src/agent_bus/db.py:16` (v13 = `swarm-finding-03-pi-child-usage-logging`:
`sessions.parent_session_id` + `usage_events`), Phase 1 present at
`tools/agent-bus-ui/` (`server.py` 697 lines, `static/app.js` 529 lines), and
`grep -rn depends_on src/agent_bus/` still empty. Every CLI verb/flag cited
below was checked in `src/agent_bus/cli.py` / `src/agent_bus/ledger.py`.

## Context

- Phase 1's canvas is containment-only because there is no dependency storage:
  `swarm_tasks` (`src/agent_bus/db.py:229-253`) is
  `id, run_id, project, workstream, title, state, owner_session_id,
  waited_on_session_id, verifier_target, linked_message_id, worktree_name,
  context_pack_id, artifact_path, notes, review_msg_id, implementer_vendor,
  wave_id, merged_at, created_at, updated_at` — no edges. Phase 1's own
  `design.md` §Future scoped this change exactly: its own schema/CLI design
  first, then a builder dispatching via already-verified verbs (`swarm init`,
  `tasks add/update`, `post --mention`, `send --kind task.assign
  --require-model --verifier --idempotency-key`, `cancel --reason`).
- Existing verbs this change builds on (all verified in `cli.py`):
  - `tasks add --title --workstream --owner --verifier --worktree --project`
    (parser `cli.py:526-532`; handler `cli.py:1487-1500` → `ledger.add_task`).
  - `tasks update <id> --state --owner --waited-on --workstream --artifact
    --notes` (`cli.py:533-541`); `tasks list --project --state --workstream`
    (`cli.py:542-546`, handler prints `id [workstream] state owner=… title`).
  - `send --to --kind --subject --body --require-model --verifier
    --idempotency-key …` (`cli.py:330-343`); `post --subject --body --mention
    --idempotency-key …` (`cli.py:347-360`); `cancel <target_id> --reason`.
  - `swarm init --title --goal --verifier --independent-verify …`
    (`cli.py:499-511`). Run-level `verifier_target` exists
    (`swarm_runs.verifier_target`, `db.py:216`); a task's effective verifier
    already falls back to it in `add_task` (`ledger.py:344-347`).
- Phase 1 UI facts this design reuses (verified in
  `tools/agent-bus-ui/server.py`): `run_cli(root, argv)` (line 190 — argv list,
  `shell=False`, `timeout=30`, `--bus-dir <root> --json` prepended, env
  inherited unmodified); `refuse_agent_env()` startup gate (line 104, mirrors
  `trust.HUMAN_ONLY_ENV_KEYS` + `AGENT_BUS_HARNESS`/
  `AGENT_BUS_NATIVE_SESSION_ID`, non-TTY refusal); `connect_ro()` is the sole
  SQL factory (`mode=ro`, line 152); `REQUIRED_SCHEMA` startup guard (line 66,
  currently `swarm_tasks` without any dependency column); POST routes in
  `_route_post` (line 609); `/api/tasks` is `_sql_list("swarm_tasks", …)`
  `SELECT *` (line 405); `app.js` renders exclusively via `el()`/`textContent`
  (line 28), canvas chips per run (lines 176-200), task inspector shows
  verifier/worktree/artifact (lines 386-399).

## Goals / Non-Goals

**Goals**
- Durable, validated plan edges: a task can declare the tasks it depends on;
  invalid edges (unknown, cross-run, self, cyclic) are rejected at write time,
  never stored.
- A Builder view in the Phase 1 UI that creates plan tasks with their pins
  (target, worktree, expected artifact, T1/T2 verifiers, dependencies) and
  dispatches a task **only when every dependency is `done`**, manually, via
  the existing CLI verbs.
- Zero change to Phase 1's security model and zero networking in
  `src/agent_bus/`.

**Non-Goals** (fixed decisions, restated in proposal.md §Out of scope)
Headless spawning; remote access; auto-dispatch on dependency completion;
editing `swarm_runs`; any new `swarm_tasks` column besides `depends_on_json`;
editing dependencies after creation; direct SQL writes from the UI.

## Decisions

### 1. Schema v14: `swarm_tasks.depends_on_json`, guarded migration

- `SCHEMA_VERSION` 13 → 14 (`src/agent_bus/db.py:16`).
- Fresh DBs: add to `SCHEMA_SQL` in the `swarm_tasks` `CREATE TABLE`
  (`db.py:229-253`):
  `depends_on_json TEXT NOT NULL DEFAULT '[]'` — a JSON array of task-id
  strings, e.g. `["tsk_…","tsk_…"]`. Existing rows need no backfill (default).
- Existing DBs: `_migrate_v13_to_v14(conn)` following the
  `_migrate_v12_to_v13` pattern (`db.py:766-788`): guarded by
  `_table_columns(conn, "swarm_tasks")` — `ALTER TABLE swarm_tasks ADD COLUMN
  depends_on_json TEXT NOT NULL DEFAULT '[]'` only if absent; registered as
  `(14, _migrate_v13_to_v14)` in `MIGRATIONS` (`db.py:791-804`). Idempotent:
  re-running `open_db` on a v14 DB is a no-op (the
  `ver < SCHEMA_VERSION` loop in `open_db`, `db.py:833-842`, skips it).
- No other table changes. The insert paths that do not name the column
  (`sync_tasks_on_fanout`, `ledger.py:599`; wave review task, `ledger.py:892`)
  get `'[]'` from the column default — no edits needed there.
- **Version-numbering risk (recorded, not relitigated):** Phase 1 docs said
  "v10" against old `main @ bde8a45` (`SCHEMA_VERSION = 9` then). On this
  branch v13 is taken by `swarm-finding-03`; `swarm-finding-02`'s spec also
  anticipates its column at "v14+". This change fixes **v14**; whichever of
  #02/this change merges second renumbers to v15 (one-line `SCHEMA_VERSION`
  bump + migration tuple entry + function rename) at merge time. Renumbering
  is mechanical because migrations are additive and named by target version.

### 2. `ledger.add_task(..., depends_on=[...])`: validation + cycle check

Signature: add keyword-only `depends_on: Iterable[str] | None = None` to
`add_task` (`ledger.py:316-330`). Default `None` ≡ today's behaviour (stored
`'[]'`, audit details unchanged apart from the new key below). All validation
runs **inside** the existing `immediate_tx` (`ledger.py:338`), after the
active-run lookup, in this order:

1. **Normalize:** strip each entry, drop empties, de-duplicate preserving
   first-seen order. (CLI parsing already splits/drops; the ledger is the
   enforcement point for direct callers.)
2. **Generate the id first** (`task_id = gen_id("tsk")`, moved before
   validation), then **self-dep check:** if `task_id in deps` → `ValueError`.
   (Via the CLI a user cannot guess the generated id; the check protects
   direct ledger callers and future id-supplying paths.)
3. **Same-run existence:** for each dep, `SELECT run_id FROM swarm_tasks
   WHERE id = ?`; missing row or `run_id != active_run.id` → `ValueError`
   naming the dep id. Cross-run/cross-project edges are never stored —
   a closed run's tasks can never become dependencies of an active run.
4. **Cycle check (DFS):** build the run's graph
   `{task_id: parsed depends_on_json}` from `SELECT id, depends_on_json FROM
   swarm_tasks WHERE run_id = ?`, add the provisional edge
   `graph[task_id] = deps`, then iterative DFS with WHITE/GRAY/BLACK marks
   seeding from each dep: following `depends_on` edges, reaching a GRAY node
   (on the current stack) is a cycle → `ValueError` naming the cycle entry
   point. Malformed stored JSON on any existing row (hand-edited DB) →
   `ValueError` naming that task (fail closed on the write path; reads are
   lenient — §3). Cost is O(V+E) over one run's tasks, inside the write tx.
   *Honesty note:* with append-only creation a cycle through the new node is
   unreachable via the public API today (a new node can only point at older
   nodes, which cannot point back). The DFS is defence-in-depth against
   hand-edited/corrupt rows and any future deps-editing path — it is cheap,
   and the test suite seeds a corrupt cycle directly in SQL to prove it fires
   (tasks.md §3).
5. **Store:** `INSERT … depends_on_json` with
   `json.dumps(deps, separators=(",", ":"))`; audit `swarm.task_added`
   details gain `"depends_on": deps` (`ledger.py:372-378` site).
6. **Return:** the task dict gains a parsed `depends_on` list (see §3).

### 3. Read surface: parsed `depends_on` everywhere tasks are read

- Parsing helper in `ledger.py`: `_parse_depends_on(raw) -> list[str]` —
  `json.loads`, must be a list of strings; on malformed input raises
  `ValueError` for write paths (above) — read paths catch it (below).
- `list_tasks()` (`ledger.py:556-576`) and `add_task()` returns, and
  `get_swarm_status()`'s embedded tasks (`ledger.py:306-312`), surface
  `depends_on` (parsed list) alongside the raw `depends_on_json` column
  (`row_to_dict`, `db.py:923-926`, passes columns through verbatim). Malformed
  raw JSON in a read → `depends_on: []` plus `depends_on_error: <task_id>`
  on that row dict; never an exception that breaks `tasks list` for a whole
  run because of one corrupt row.
- CLI `tasks list` text lines gain `depends=<id1,id2|->` appended
  (`cli.py:1533-1537` formatting site); `--json` output carries `depends_on`
  per row via the above. `swarm status` summary counts are unchanged
  (rollup ignores edges).

### 4. CLI: `tasks add --depends-on <id>[,<id>]` (repeatable)

- Parser (`cli.py:526-532` site): `sp.add_argument("--depends-on",
  dest="depends_on", action="append", default=[], metavar="ID[,ID…]")` —
  repeatable, and each occurrence may itself be comma-separated.
- Handler (`cli.py:1487-1500` site): flatten `[d for chunk in args.depends_on
  for d in chunk.split(",")]` (strip/drop-empty happens again in the ledger),
  pass `depends_on=flat` to `add_task`. No other `tasks` subcommand changes;
  `update_task` deliberately gains no `--depends-on` (edges are create-time
  only in this change).
- Errors surface as `ValueError` → existing operational exit path (exit 1),
  message naming the offending dep id / cycle. No new exit codes.

### 5. Builder form: what persists vs what is dispatch-time only

The form fields split by whether core storage exists for them. **v14 adds no
column besides `depends_on_json`** (fixed decision), so:

| Form field | Persisted at create? | Mechanism |
|---|---|---|
| Title | Yes | `tasks add --title` |
| Depends-on (multi-select from run's tasks) | Yes | `tasks add --depends-on a,b` (§4) |
| T1 verifier target | Yes | `tasks add --verifier <t1>` → `swarm_tasks.verifier_target` (falls back to run's verifier when blank, `ledger.py:344-347`) |
| Worktree | Yes | `tasks add --worktree <name>` → `worktree_name` |
| Owner (optional) | Yes | `tasks add --owner <ref>` |
| Target harness/role/model | **No** — dispatch-time | No such columns/flags on `tasks add`; composed at dispatch as `--to queue:<harness>/<role>` + `--require-model <model>` (§7) |
| Expected artifact | **No** — dispatch-time | Free text put in the `task.assign` body at dispatch. Deliberately NOT `tasks update --artifact`: `artifact_path` is the *completion* artifact (inspector preview, overwritten on reply sync, `ledger.py:736-762`), not the expected one |
| T2 verifier target | **No** — dispatch-time | Named in the `[#roster]` post + assign body as the follow-on Tier-2 reviewer (SKILL §10.3 ladder). Only one `--verifier` slot exists on `send`/`swarm_tasks`; T1 occupies it. T2 gating stays the playbook's board-post discipline, not a ledger column |

Dispatch-time fields are re-enterable in the dispatch confirm dialog
(prefilled from the create form's last values held in page state) and become
durable exactly where the playbook already records such pins: the `[#roster]`
board post body (§7). Reloading the page loses un-dispatched dispatch-time
values — accepted for v1 of the builder; adding columns for them is a future
change, not this one.

### 6. UI server endpoints (all via existing `run_cli`; no direct SQL writes)

New POST routes in `_route_post` (`server.py:609`), same token/Host/Origin
gate and 64 KiB body cap as Phase 1; reads added to existing routes:

| Endpoint | Body | CLI argv (after `--bus-dir`, `--json`) | Notes |
|---|---|---|---|
| `POST /api/builder/tasks` | `{project?, title, owner?, verifier_t1?, worktree?, depends_on[]}` | `tasks add --title … [--owner …] [--verifier …] [--worktree …] [--depends-on a,b] [--project …]` | One `--depends-on` comma-joined flag (server-validated id shape: non-empty strings). 400 on missing title. Returns `run_cli` result verbatim |
| `POST /api/dispatch` | `{project?, items:[{task_id, harness, role, model?, verifier_t2?, expected_artifact?}]}` | `post` (roster) then per-item `send` (§7) | Server-side eligibility re-check (§7); 409 before any CLI call if ineligible |
| `POST /api/builder/retry` | `{task_id}` | `tasks update <id> --state pending` | Then operator dispatches again (§8) |
| `POST /api/builder/reassign` | `{task_id, owner}` | `tasks update <id> --owner <ref>` | Ledger owner only; does not reroute a sent message (§8) |

Read changes: `REQUIRED_SCHEMA["swarm_tasks"]` gains `"depends_on_json"`
(startup fails closed naming `swarm_tasks.depends_on_json` on a pre-v14 DB —
operator runs any `agent-bus` CLI once, which migrates via `open_db`, then
relaunches the UI); `/api/tasks` rows gain parsed `depends_on` (server parses
`depends_on_json`; malformed → `depends_on: []` + `depends_on_error`, mirroring
§3, endpoint stays 200). `/api/meta` already reports `user_version` (shows 14
post-migration). No new GET endpoints; Builder reuses the Phase 1
`refreshAll` task fetch (`app.js:412-432`).

### 7. Dispatch sequencing (manual only; deps-done gate; roster → sends)

`POST /api/dispatch` executes, in order, stopping at the first failure and
reporting exactly what completed:

1. **Pre-check (no CLI calls yet).** Re-read the run's tasks via `connect_ro`
   (never trust client-sent state — §9 of the team protocol: carry observed
   state to the mutation and re-check atomically-ish at mutation time). For
   every item: task exists in the requested project/run; `state == "pending"`
   (failed/blocked tasks must go through Retry first, §8); every id in its
   `depends_on` exists and is in state **`done`** — `cancelled`, `failed`,
   `in_review`, corrupt-JSON deps do **not** satisfy the gate. Malformed
   `depends_on_json` on any item/dep → refuse naming the task. Any failure →
   `409 {error, task_id, unmet:[…]}` with **zero** CLI invocations. Item count
   capped (20) so the roster body stays within the 4096-byte board limit.
2. **Roster post (once per dispatch call).**
   `post --subject "[#roster] <run title> builder dispatch" --body …`
   following the SKILL §10.7 roster template shape (lanes with
   `depends=`, verifier/T2 per lane, worktree, expected artifact), plus
   `--project` when set and `--idempotency-key builder-roster:<run_id>:<max
   updated_at of items>` (double-click of an unchanged set replays instead of
   double-posting; any `tasks update` in between changes `updated_at` and so
   the key). Mentions: none synthesized for queue targets (`post --mention`
   takes `@alias`/`<harness>:<sid>`, not `queue:…`); the roster is a record,
   the sends are the wakes. **Roster failure → abort, no sends.**
3. **Per-item sends, sequentially, stop-on-first-error.**
   `send --to queue:<harness>/<role> --kind task.assign --subject <task
   title, ≤160 bytes> --body … [--require-model <model>]
   [--verifier <task.verifier_target>] --idempotency-key
   builder:<task_id>:<updated_at> [--project …]`.
   Body lines (mirroring the verifier-enqueue format at `ledger.py:774-790`):
   `SWARM_TASK_ID: <id>`, title, `WORKTREE:`, `EXPECTED_ARTIFACT:`,
   `T2_VERIFIER:`, `DEPENDS_ON: <ids|none>`. `--verifier` omitted when the
   task's stored `verifier_target` is empty (run fallback was already applied
   at create). `--require-model` omitted when model blank. Server rejects
   `expected_artifact` > 1024 chars (400) so body assembly stays ≤4096 bytes.
   On a send failure: stop, return `{roster_id, sent:[ids…], failed:{task_id,
   run_cli result}}` — sent messages are real and cannot be unsent (board
   posts and sends have no retract verb; `cancel` targets messages, §8);
   the operator retries the remainder (idempotency replays make re-clicking
   a succeeded item safe).
4. **No ledger state change at dispatch.** Task state stays `pending` until
   claimed/completed through the normal ledger paths — see the known
   limitation in §9 for why claim/reply sync does not fire automatically and
   what the operator does instead.

Per-node Dispatch button = this endpoint with a one-item `items` list; a
"Dispatch ready" button sends all currently-ready pending tasks in one call
(one roster, sequential sends). There is **no** automatic dispatch when a dep
transitions to `done` — SSE refresh only re-renders readiness.

### 8. Retry / Reassign via existing verbs

- **Retry** (failed/blocked/stalled node): dialog states the exact argv, then
  `POST /api/builder/retry` → `tasks update <id> --state pending`. This bumps
  `updated_at`, which is precisely what makes the next dispatch's
  idempotency key fresh (§7.3). The node is then Dispatchable again (§7
  pre-check). Retry does **not** cancel any still-queued original message —
  if the original `task.assign` is still live, the dialog says so and the
  operator uses CLI `cancel <message_id> --reason …` first (existing verb,
  `sync_tasks_on_cancel` sets linked tasks `cancelled` where linked).
- **Reassign**: `POST /api/builder/reassign` → `tasks update <id> --owner
  <ref>` (`update_task` owner resolution, `ledger.py:384-448`). This changes
  the ledger owner only. It does **not** reroute an already-sent message
  (queue messages are claimed by whoever claims them); to move live work the
  operator cancels + re-dispatches to the new target. The confirm dialog
  states this verbatim.

### 9. Known limitation: builder dispatch does not link `linked_message_id`

Verified in code: claim sync (`ledger.sync_task_on_claim`,
`ledger.py:632-640`, called from `messaging.py:2313`) and reply sync
(`ledger.sync_task_on_reply`, `ledger.py:725-726`, called from
`messaging.py:2040`) match tasks by `linked_message_id`. Only `fanout`
(`sync_tasks_on_fanout`, `ledger.py:589+`) and wave review creation set that
column; a direct `send --kind task.assign` does not, and `tasks add` creates
rows with `linked_message_id = NULL`. Therefore a builder-dispatched task's
ledger state will **not** auto-advance on claim/reply in this change, and the
ledger's automatic verifier enqueue on reply (`ledger.py:759-802`) will not
fire for it either. Mitigations inside this change's fixed scope (no linking
verb, no new columns): the assign body carries `SWARM_TASK_ID: <id>` (§7.3)
so the worker/verifier can name the slice; the leader advances state with
existing verbs (`tasks update --state working|in_review`, then `tasks verify
--approve|--requeue`); the deps-done gate (§7.1) reads whatever state the
ledger holds, however it got there. Adding a linking step (e.g. a future
`tasks update --linked-message` or fanout-based dispatch) is explicitly a
follow-up change — recorded here so this spec never promises auto-advance it
cannot deliver.

### 10. Frontend: Builder view (vanilla JS, `textContent`-only)

- `index.html`: new `<section aria-label="Swarm Plan Builder">` below the
  canvas: create form (title text input; harness select
  `pi|claude|agy|opencode|any`; role text; model text; worktree text;
  expected-artifact text; T1 text; T2 text; depends-on multi-select populated
  from the selected run's existing tasks) + task list.
- `app.js`: `renderBuilder(tasks)` reusing `refreshAll` data — per task chip:
  title, state, `depends=<titles|ids>`, readiness badge ("ready" iff
  `state == pending` and all deps `done`, mirroring §7.1 for display only —
  the server re-checks), and Dispatch / Retry / Reassign buttons gated
  client-side by the same predicates (Retry only for
  `failed|blocked`, Reassign always for non-`done` tasks). All bus-derived
  strings (titles, ids, verifier targets) via `el()`/`textContent` (§10 of
  Phase 1 design, unchanged — `innerHTML` ban extends to the new view).
  Every action goes through the existing `confirmCli()` argv-displaying
  dialog (`app.js:70-76`); dispatch dialog additionally shows the roster +
  send argv that will run and the dispatch-time fields (harness/role/model/
  T2/expected artifact, prefilled, editable).
- `style.css`: builder form/list styling only; no external assets (Phase 1
  zero-external-refs grep test continues to cover the new markup).

## Risks / Trade-offs

- **Migration renumbering at merge** (§1): v14 may be claimed by
  `swarm-finding-02` first. Mechanical fix at merge; flagged in proposal.md
  Impact so the merger expects it.
- **Append-only DFS never firing via public API** (§2.4): accepted —
  defence-in-depth, proven by a SQL-seeded corrupt-cycle test rather than
  claimed as reachable through `tasks add`.
- **Unlinked dispatch** (§9): the main functional limitation; mitigated by
  `SWARM_TASK_ID` in the body + documented manual state advancement. The
  deps-done gate is only as fresh as the ledger state the leader maintains.
- **Dispatch-time fields not persisted** (§5): page reload loses them;
  the roster post is the durable record. Accepted for builder v1.
- **Idempotency-key granularity**: keys derive from `updated_at` (1-second
  resolution, `ledger.py` timestamps). Two distinct state changes within the
  same second share a key — replay returns the first result instead of
  double-sending, which fails safe (no duplicate work), at the cost of a
  possible no-op retry. Accepted; revisit if `updated_at` gains sub-second
  resolution.
- **UI startup on pre-v14 DB** now fails closed on the new required column
  (§6) — deliberate Phase 1-consistent behaviour; remedy is one CLI invocation
  (which migrates), documented in the UI README update.

## Migration Plan

- Implementation lands core-first (v14 migration + ledger + CLI), then UI;
  each step runnable without the next (v14 DB + old UI: old UI's startup guard
  does not know the new column and reads by named columns — works; new UI +
  v13 DB: refuses until a CLI run migrates).
- Rollback: stop the UI (delete `tools/agent-bus-ui` additions = Phase 1
  state); core rollback = revert the three core files and restore the pre-v14
  `bus.db` copy (`open_db` refuses newer-schema DBs by design,
  `db.py:814-819` — so DB rollback is file-level, as with every prior schema
  version).

## Open Questions

- Should T2 targets eventually persist (a column or a second verifier slot)?
  Deferred — roster/body text in this change; revisit only if the playbook's
  T2 discipline proves unenforceable from board posts alone.
- Should Dispatch prefill dispatch-time fields from the stored task row
  (worktree/verifier already persist; harness/role/model/T2/expected do not)?
  Proposed: worktree/T1 prefilled from the row, the rest from page state.
