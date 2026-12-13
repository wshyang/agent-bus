# TS port WAVE 2 — brief (shared)

Repo: `/Users/SIAW_Woei_Shyang/Downloads/agent-bus` — work in `port/` only.
Spec: Python sources `src/agent_bus/<mod>.py` + `openspec/changes/typescript-port-and-plugins/design.md` §3–§5.
Wave-1 ported modules already in `port/src/` (db, paths, ledger, messaging, cli,
trust, firewall, filters, leader, leases, waves, daemon, watch, monitor, health,
spool, identity, skill_manager/). **Read the landed files you import from** —
they mirror Python names 1:1 (snake_case). Wave-1 files contain flagged private
mirrors of some wave-2 helpers (health.ts, daemon.ts, watch.ts, messaging.ts):
do NOT edit wave-1 files; land canonical modules and the integrator dedupes.

## Common rules (all slices)

- Node ≥24, erasable TS only (no enums/namespaces/parameter properties),
  relative imports carry `.ts` extension, `node:` builtins ONLY, zero deps,
  zero network imports, subprocesses via `execFile` argv only (never a shell).
- STRICTEST types per `port/tsconfig.json`: annotate every param/return, no
  implicit `any`, no `as any`/`ts-ignore`; `noUncheckedIndexedAccess` → narrow
  index reads explicitly; catch variables are `unknown` → narrow with
  `instanceof`; `exactOptionalPropertyTypes` care; no unused locals/params.
- Exports mirror the Python module's public API 1:1. Before writing, grep
  `port/src` for `from "./<mod>.ts"` to see exactly which names landed wave-1
  files already import from you — match those signatures first.
- Frozen contracts: bus.db schema v14 (see `port/src/db.ts`), CLI argv/`--json`/
  exit codes (design §3). Python `Error` messages reproduced verbatim.
- NO test porting (that phase comes after implementation verification).
  NO commits. Write ONLY your slice's files.
- Installed `agent-bus` CLI is broken against this DB (v14 vs v12,
  `BUS_SCHEMA_NEWER`) — do not use it for verification.
- Verify: `node -e "await import('./port/src/<mod>.ts')"` smoke-import in the
  real tree; if a sibling wave-2 file is missing, verify via a `/tmp` staging
  copy with faithful stubs (say so in your report). `tsc` is not installed in
  `port/`; a typescript tree may exist under `/tmp` from wave 1 — use it if
  trivially available, otherwise state "tsc not run".
- Report back: bus reply / `bus_send` kind `task.result` to
  `pi:01a26ceb-b011-73bb-88f8-2820e04a58c9` subject `WAVE2 <slice> STATUS`
  with: files+line counts, verification commands+output, gaps/approximations,
  any signatures you had to assume.

## Slice A — support set (unblocks real-tree imports)

Python: `liveness.py` (263L), `tombstone.py` (172L). NOTE: there are NO
`errors.py`/`version.py` Python modules (errors live in firewall.py etc.,
version is `SCHEMA_VERSION` in db.ts already ported) — do not invent them.
Write: `port/src/liveness.ts`, `port/src/tombstone.ts`
landed importers already expect e.g. `check_holder_liveness`, `reap_stale`,
`is_pid_alive` (liveness); `SessionStores`/`tombstone_dead_sessions` shapes via
health.ts mirror. Grep first, match exactly.

## Slice B — context packs + worktrees

Python: `context_packs.py`, `worktrees.py`
Write: `port/src/context_packs.ts`, `port/src/worktrees.ts`
ledger.ts calls `create_context_pack(conn, snake_case opts)`; waves.ts +
messaging.ts expect worktree names (`create_worktree`, `remove_worktree_tx`,
`_run_git` → `{returncode, stdout, stderr}`, `unshared_lease_ids`). Grep first.

## Slice C — housekeeping + headless

Python: `housekeeping.py`, `headless.py`
Write: `port/src/housekeeping.ts`, `port/src/headless.ts`
daemon.ts contains a flagged inline `HOOK:housekeeping` subset
(`verify_leader`/`verify_target`, reap/prune paths) — mirror the Python
module canonically; do not edit daemon.ts. headless spawns worker processes:
`execFile` argv only, faithful env/argv construction.
