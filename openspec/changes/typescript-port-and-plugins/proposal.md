# Proposal

## Why

`agent-bus` core is Python-only (18,408 LOC, stdlib imports only — AST-verified:
zero non-stdlib modules), yet two of four harness adapters are already
Node/TypeScript (`adapters/pi/index.ts` 839, `adapters/opencode/index.js` 387)
shelling out to the Python CLI via `execFile` (`adapters/pi/index.ts:62-73`).
Keeping core in Python forces every cross-harness feature twice, once per
runtime, and blocks a pi-style extension system without another shim layer.

Today the only "plugins" are the four built-in adapters: no discovery,
manifest, registration API, or enable/disable config to hang bus behaviour
(audit sinks, routing gates, spool consumers) off the lifecycle without
forking core. pi already solved this shape — default-export
factory receiving `ExtensionAPI`, `pi.on(...)` lifecycle hooks,
`pi.registerTool`/`registerCommand`, auto-discovery from
`~/.pi/agent/extensions/` and project `.pi/extensions/`, `package.json` `pi`
key manifest (pi 1.10.0 `docs/extensions.md`, verified below) — and
`agent-bus` should mirror it rather than invent a divergent mechanism.

This change is **proposal + design only**. No code, schema, or CLI edits.

### Verified baseline (2026-12-13, dirty tree on `pi/pi-fleet-model-switch`)

- Core: 25 top-level modules, 15,854 LOC; `skill_manager/` 9 files, 2,554 LOC;
  total `src/agent_bus/**/*.py` 18,408 LOC. Largest: `messaging.py` 3,256,
  `cli.py` 2,037, `ledger.py` 1,067, `db.py` 934.
- Entry: `bin/agent-bus`/`bin/skill-manager` (16 lines each, `python3` →
  `cli.main`); `install.sh` stage-swaps runtime to `~/.local/lib/agent-bus`,
  symlinks `~/.local/bin/`, runs adapter installers, smokes `--version`/`status`.
- `bus.db`: SQLite WAL, `PRAGMA user_version` schema. **Three versions exist
  simultaneously:** dirty tree `SCHEMA_VERSION = 14` (`src/agent_bus/db.py:16`,
  uncommitted, adds `swarm_tasks.depends_on_json` for the in-flight UI),
  committed HEAD `= 12`, `origin/main` `= 11`. `origin/main` is 54 commits not
  in HEAD; HEAD is 3 commits not in `origin/main`. This divergence is the
  single largest port risk (see Impact / design §8).
- Adapters: pi (TS, 839), opencode (JS ESM, 387) call the CLI as a subprocess;
  claude (`bus_monitor.py` 283 + `session-hook.py` 136) and agy
  (`bus-hook.py` 246) are Python scripts invoked by harness hook config
  (`python3 .../session-hook.py`, 10s timeout). All four implement the same
  5-point contract: capture native session id, register, 30s heartbeat, spool
  watch under `/tmp/agent-bus-$UID/spools/`, opt-in listen.
- Precedent `local-web-configurator` (`tools/agent-bus-ui/`, dirty): **not**
  TS — Python stdlib `server.py` (1,000) + vanilla JS (980) + `unittest` (729).
  Reusable pattern: verb-first CLI reads + SQLite `mode=ro` behind schema guard.
- Tests: 39 files, 11,484 LOC, 517 `test_` fns, all `unittest`; invariants in
  `tests/test_audit_hygiene.py` (no network/third-party imports, no
  `shell=True`/`eval`; JS banned from `node:http/net/...`, `fetch`, `execSync`).
- pi ground truth: brief's pi 1.9.1 paths do not exist here; only 1.10.0 is
  installed. Design cites 1.10.0 `docs/extensions.md` (3,408 lines) +
  `examples/extensions/{hello,event-bus,tools}.ts`; substitution recorded.

## What Changes

- **Runtime: Node.js (>=24) with `node:sqlite` `DatabaseSync`**, not Bun.
  Verified locally: Node v24.23.0 loads `node:sqlite` unflagged, runs
  erasable-syntax `.ts` directly, and is already required by the pi/opencode
  adapters; Bun 1.4.5 also works locally but is a second runtime nothing else
  needs and has a different SQLite API. Fallback and version floor in
  `design.md` §4.
- **Strangler migration, schema and argv frozen throughout.** Each phase is
  independently shippable and rollback-able (Python runtime stays installed
  and selectable until final cutover). Order is lowest-risk seams first:
  (0) contract freeze + golden fixtures, (1) `skill_manager` (separate bin,
  no `bus.db` writes), (2) adapters/hooks boundary (pi/opencode retyped,
  claude/agy hooks ported behind identical hook JSON contracts),
  (3) `node:sqlite` DB layer + read paths (`mode=ro` first, Python still
  writer), (4) write modules then `trust/firewall/filters` then `messaging`
  last, with `cli.py` as a thin argv router preserving every verb, flag,
  `--json` shape, and exit code (`0` ok, `1` operational, `2` Firewall,
  `3` wait-parent-gone, `4` Lease, `5` Leader, `6` StaleEpoch, `7` Worktree),
  (5) plugin loader + cutover. No phase bumps `SCHEMA_VERSION`.
- **Plugin system mirroring pi:** discovery in `~/.agent-bus/extensions/`
  (user) and `.agent-bus/extensions/` (project-local, loaded only after
  project trust — reusing existing project-trust), plus explicit paths/npm/
  git specifiers in config; `package.json` `"agent-bus"` manifest key
  (analogous to pi's `"pi"` key, already used by this repo's root
  `package.json`); default-export factory `(bus: AgentBusAPI) => void |
  Promise<void>`; `bus.on(event, handler)` for `session_start`,
  `session_end`, `message_before_send`, `message_before_deliver`,
  `command_result` (tool-result equivalent), and bus lifecycle events;
  `bus.registerCommand` (namespaced `agent-bus ext <name>`),
  `bus.registerTool` (CLI-exposed only; core has no LLM loop),
  `bus.events.on/emit` (inter-plugin, pi's `pi.events` analog),
  `bus.state` persistence (pi `appendEntry` analog). Plugins are loaded
  lazily by declared hook from the manifest, never imported for verbs that
  cannot fire them. Enable/disable via `agent-bus extensions
  list|enable|disable|install|remove` + config file. Honest trust model:
  plugins run in-process, same UID, full Node APIs — capabilities in the
  manifest are declarative audit/policy labels, **not a sandbox** (pi states
  the same for its extensions).
- **Zero-runtime-dependency invariant carried over:** core uses only
  `node:*` builtins (`node:sqlite`, `node:fs`, `node:path`,
  `node:child_process` `execFile` only); TypeScript is a devDependency.
  No network code is added anywhere in core; `npm:`/`git:` plugin installs
  are explicit user-initiated commands, never runtime fetches.

## Capabilities

### New Capabilities

- `typescript-core-port`: Node >=24 TypeScript core replacing the Python
  modules phase-by-phase behind a frozen `bus.db` schema and CLI argv/JSON/
  exit-code contract, with per-phase parity tests and rollback to the Python
  runtime until cutover.
- `bus-extension-plugins`: pi-style discovery, manifest, registration API,
  lazy hook loading, declarative capabilities, and enable/disable config for
  user/project bus extensions.

### Modified Capabilities

- None yet. `openspec/specs/` is empty repo-wide (`openspec list --specs`:
  "No specs found"), so there are no main specs to modify. Delta specs are
  deliberately not invented in this proposal-only change; they belong to the
  first implementation phase's change set.

## Impact

- **Coordination precondition (blocking):** before Phase 0 exits, the owner
  must reconcile `origin/main` (54 ahead, schema v11) with this branch
  (HEAD v12, dirty v14) and name the single frozen schema version the port
  targets. Porting against v14 while `main` is v11 would widen the merge gap
  by a whole schema generation. Freeze rule for the whole port: zero schema
  changes; any future schema bump is a separate OpenSpec change on the
  reconciled base.
- Files touched across phases (not in this change): `src/agent_bus/**/*.py`
  → TS under a new `src/` layout, `bin/agent-bus`/`bin/skill-manager`
  shebangs, `install.sh` staging (stages `dist/`), `adapters/{pi,opencode,
  claude,agy}/`, `tests/` (per-module parity ports), `openspec/config.yaml`
  invariant text (Python-stdlib clause becomes Node-builtins clause at
  cutover, enforced by a TS port of `test_audit_hygiene.py`).
- `tools/agent-bus-ui/` (in-flight `local-web-configurator`) is **out of
  scope for porting here**; it lands on the reconciled base first, and its
  already-TS-adjacent static JS is a later, separate decision.

### Out of scope

- Any `bus.db` schema change, migration, or new table (including plugin
  state tables — plugin state is files under the bus root, not `bus.db`).
- Renaming/removing any CLI verb, flag, `--json` field, or exit code;
  any network transport (still strictly local, zero-network core).
- A plugin sandbox, hot reload (`/reload` analog), or runtime update checks.
- Porting `tools/agent-bus-ui/server.py` or the curses TUI
  (`src/agent_bus/tui.py`, 677 LOC) in the core phases — TUI fate is an
  explicit owner decision in `design.md` §9 (no zero-dependency TS curses
  equivalent exists in stdlib).
- New harness adapters, headless-spawn behaviour changes, or changes to the
  5-point adapter contract content (session ids, spool paths, heartbeat
  cadence stay as-is).
