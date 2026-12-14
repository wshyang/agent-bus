# Design: TypeScript port + pi-style bus plugins

Proposal-only design. No code in this change. All counts measured
2026-12-13 on the dirty tree of `pi/pi-fleet-model-switch`; re-measure at
Phase 0 exit after the schema freeze lands (dirty `cli.py`/`db.py`/
`messaging.py`/`ledger.py` will move).

## 1. Verified inventory

| Area | Files | LOC | Notes |
|---|---|---:|---|
| Core top-level `src/agent_bus/*.py` | 25 | 15,854 | see below |
| `src/agent_bus/skill_manager/*.py` | 9 | 2,554 | own bin `bin/skill-manager` |
| **Total core Python** | **34** | **18,408** | stdlib imports only (AST-verified, §2) |
| `adapters/pi/index.ts` | 1 | 839 | TS, `execFileSync(agent-bus)` shell-out |
| `adapters/opencode/index.js` | 1 | 387 | JS ESM, same shell-out pattern |
| `adapters/claude/bin/bus_monitor.py` + `hooks/session-hook.py` | 2 | 283+136 | Python, harness-invoked |
| `adapters/agy/hooks/bus-hook.py` | 1 | 246 | Python, harness-invoked |
| `bin/agent-bus`, `bin/skill-manager` | 2 | 16+16 | `python3` shebang → `cli.main` / `skill_manager.cli.main` |
| `tools/agent-bus-ui/` (in-flight, separate change) | 5 | 2,709 | Python server 1,000 + vanilla JS 980 + tests 729 |
| `tests/*.py` | 39 | 11,484 | 517 `test_` fns, all `unittest` |

Largest core modules (port risk roughly follows this order, inverse):

| Module | LOC | Role |
|---|---:|---|
| `messaging.py` | 3,256 | send/post/reply/fanout/inbox/ack/wait/spool — **port last** |
| `cli.py` | 2,037 | argv router, ~40 verbs, exit codes — port as thin router early, fill gradually |
| `ledger.py` | 1,067 | swarm runs/tasks |
| `db.py` | 934 | `SCHEMA_SQL`, `open_db`, migrations — schema frozen (§3) |
| `tui.py` | 677 | curses board — fate: owner decision (§9) |
| `daemon.py` | 619 | optional flock sidecar sweeps |
| `waves.py` / `leader.py` / `health.py` / `identity.py` | 603/581/534/406 | wave playbook, election, worker health, attestation |
| `firewall.py` / `filters.py` / `trust.py` | 469/515/401 | envelope limits, sender filters, PID attestation — port **before** messaging |
| `worktrees.py`/`housekeeping.py`/`leases.py`/`watch.py`/`spool.py`/`monitor.py`/`headless.py`/`context_packs.py`/`liveness.py`/`paths.py`/`tombstone.py` | 259–469 ea | leaf/store modules |
| `skill_manager/{catalog,commands,manager,sources,state,targets,ui,cli}.py` | 47–480 ea | standalone skill distribution, allowlisted subprocess only |

Adapters share one contract (pi header, `adapters/pi/index.ts:1-18`): native
session id → `register`, 30s heartbeat, spool at
`/tmp/agent-bus-$UID/spools/<safe_id>.ndjson`, urgent=steer-immediate,
normal=1.5s-coalesced digest, low=never pushed, commands to toggle listen/
role. TS adapters already duplicate `busBin()/busRoot()/spoolPathFor()/
runBusSync()` verbatim — Phase 2 extracts that duplication into one shared
TS module; Python hooks (`session-hook.py`, `bus-hook.py`) reimplement the
same argv calls in Python.

`bus.db` tables (dirty tree, `db.py` `CREATE TABLE` sites): `sessions`,
`project_leaders`, `messages`, `board_mentions`, `idempotency_keys`,
`leases`, `worktrees`, `context_packs`, `swarm_runs`, `swarm_tasks`,
`stall_nudges`, `audit_events`, `peer_trust`, `attest_nonces`,
`project_trust`, `session_filters`, `daemon_requests`, `session_health`,
`swarm_waves`, `usage_events`. WAL mode, `BEGIN IMMEDIATE` transactions,
`PRAGMA user_version` gate with newer-schema refusal (`BUS_SCHEMA_NEWER`).

## 2. Ground-truth corrections to the brief

1. **pi 1.9.1 paths do not exist here.** Only pi 1.10.0 is installed
   (`/opt/homebrew/Cellar/pi-coding-agent/1.10.0/`). All pi claims below cite
   1.10.0 `docs/extensions.md` / `examples/extensions/`. If pi 1.9.1 differs,
   Phase 2 re-verifies against the owner's pinned pi version.
2. **Schema is not simply "v14 on this branch":** dirty tree v14, committed
   HEAD v12 (`git show HEAD:src/agent_bus/db.py:16`), `origin/main` v11.
   The v14 delta is uncommitted UI work (`swarm_tasks.depends_on_json`).
3. **`tools/agent-bus-ui` is not TS-adjacent in the backend:** Python stdlib
   `http.server` + vanilla JS frontend. Only its static JS is JS at all.
4. Divergence measured: `git rev-list --left-right --count origin/main...HEAD`
   = `54  3` (54 main-only, 3 HEAD-only).

## 3. Frozen contracts (all phases)

- `bus.db` schema: byte-identical `SCHEMA_SQL` + migration chain replayed by
  the TS DB layer; `SCHEMA_VERSION` unchanged; newer-schema refusal kept.
- CLI argv: every verb/flag currently in `cli.py` `add_parser` tree, `--json`
  output shapes, and exit codes (0/1/2/3/4/5/6/7 per `cli.py` exception map:
  `FirewallError→2`, `LeaseConflictError→4`, `LeaderConflictError→5`,
  `StaleEpochError→6`, `WorktreeError→7`, wait-parent-gone→3).
- Storage layout: `/tmp/agent-bus-$UID`, spool/artifact paths and names,
  `daemon.lock` format, envelope size/quoting rules (`firewall.py`).
- Invariants: zero network imports/calls in core, `execFile` only (never
  shell strings/`execSync`), never spawn a harness CLI except the sanctioned
  `headless claude` owner process. Enforced today by
  `tests/test_audit_hygiene.py`; Phase 1 adds its TS twin (§7).
- Rollback: `install.sh` already stage-swaps runtimes
  (`~/.local/lib/agent-bus.new.$$` → swap, `.old` deleted after smoke).
  Until cutover, both runtimes ship; `bin/agent-bus` selects via
  `AGENT_BUS_CORE=node|python` (default flips only at cutover phase). Any
  phase rolls back by re-pointing the bin/symlink — no data migration exists
  to undo, because schema never changes.

## 4. Runtime decision: Node >= 24, not Bun

| | Node 24 (chosen) | Bun 1.4.5 (rejected) |
|---|---|---|
| Present today | Required already: pi adapter runs *inside* pi's Node process; opencode plugin is Node ESM | Nothing in the fleet requires Bun; extra install prerequisite for claude/agy-only users |
| SQLite | `node:sqlite` `DatabaseSync` — verified locally on v24.23.0 without flags (sync API mirrors Python `sqlite3`: `prepare().get/run`, `exec`, explicit transactions) | `bun:sqlite` works locally but is a different API (`db.run/query`) and only exists in Bun |
| TS execution | Erasable-syntax `.ts` runs directly on Node 24.23 (verified: interface+typed const executes); pi itself loads TS via jiti in-process | Native TS, but plugins must then run under Bun while pi adapters run under Node — two loaders to reason about |
| Plugin hosting | Same runtime/semantics as pi extensions the design mirrors (`ExtensionAPI` factory, `pi.on`, `pi.registerTool`) | Plugins written/tested against Bun APIs would not load in a Node-hosted context |

**Floor:** Node >= 24.0 for the TS core and plugin loader (erasable TS +
unflagged `node:sqlite` were verified on 24.23.0, the installed version;
24.0.0 exact behaviour is a Phase-0 spike check, not assumed).
**Fallback:** on Node 22.5–23 the bin wrapper re-execs with
`--experimental-sqlite` (the flag that module required pre-stabilisation);
below the floor the installer refuses and the Python runtime remains —
never a silent downgrade. Bun's SQLite sync API is close enough that a
future Bun bin was considered; rejected because it buys nothing today and
splits the plugin runtime from pi's.

TypeScript posture: core sources are `.ts`, type-checked with `tsc`
(devDependency only, nothing at runtime). Plugins may ship `.ts`
(erasable syntax only — no enums/namespaces/parameter properties) or `.js`;
the loader uses dynamic `import()`. No jiti/TypeBox/ajv runtime dependency:
tool/action parameter schemas are plain JSON Schema literals validated by a
small hand-written checker in core (pi validates via pi-schema; bus keeps
the zero-runtime-dep invariant, accepting a smaller schema subset, §6).

## 5. Migration phases (strangler; each independently shippable)

Ordering rationale: start where the bus.db/argv blast radius is zero
(standalone `skill_manager`, already-TS adapters), then read paths, then
writes, and `messaging.py` — the module carrying trust/firewall/filter
interplay and spool semantics — absolutely last among core modules.
Rejected alternatives: core-first (highest risk first), DB-first (forces
the schema-freeze question before any value ships), big-bang (no rollback).

| # | Phase | Scope | Exit criteria (all required) |
|---|---|---|---|
| 0 | **Freeze + contracts** | Owner reconciles `origin/main`↔branch, names frozen schema target; baseline measurements (verb latency on fixture DB); golden corpus captured from Python: argv→`--json`/exit-code cases + script-generated fixture DBs | Reconciled base commit named in `tasks.md` of the apply change; corpus green against Python; Node floor spike (24.0 `node:sqlite`+strip-types) recorded pass/fail → floor adjusted if fail |
| 1 | **Toolchain + `skill_manager`** | TS skeleton (`tsconfig`, `node --test` harness, TS audit-hygiene twin); port `skill_manager/` (2,554 LOC) incl. allowlisted commands (`git/npm/skills` IDs unchanged); `bin/skill-manager` gains node/python selector | TS skill-manager passes ported parity tests for every Python `test_skill_*.py` case; audit twin green (no network imports, `execFile` allowlist); Python path still default-off selectable; rollback = selector flip |
| 2 | **Adapters + hooks boundary** | pi (839) + opencode (387) retyped, shared spool/heartbeat/exec helper extracted, still `execFile → agent-bus` CLI only; claude monitor/hook (419) + agy hook (246) ported to Node scripts behind **identical** hook JSON/stdin/stdout/exit-code contracts; `hooks.json` command strings switch only per-harness after smoke, Python siblings ship alongside until cutover | Existing adapter tests pass (`test_opencode_session_binding`, `test_installers`, claude monitor rebind); each harness smoke-registers/heartbeats/delivers spool mail against Python core; agy sandbox `node` resolution verified on owner machine before agy hook switches (else agy hook stays Python — explicit allowed end state) |
| 3 | **DB layer + read paths** | `db.py` (934) → `node:sqlite` `DatabaseSync`, `SCHEMA_SQL` verbatim, migration replay + newer-schema refusal; `paths/identity/liveness/tombstone/monitor/health` reads; TS opens `mode=ro` for read verbs while Python remains sole writer (`tools/agent-bus-ui` already proves the `mode=ro` + schema-guard pattern) | Contract tests: TS reads fixture DBs at frozen version, `--json` diff vs Python (normalised) empty for `status/peers/inbox/board/monitor/whoami`; migration replay from v(n-1) fixture identical `user_version`+table list; read-latency within Phase-0 baseline band |
| 4 | **Write core, messaging last** | In order: `leases`, `leader`, `ledger`, `waves`, `worktrees`, `housekeeping`, `daemon`, `context_packs`, `spool`, `watch`; then `trust`+`firewall`+`filters`; then `messaging.py` (3,256); `cli.py` grows as router over ported modules, verbs flip one-by-one behind selector; `headless.py` ports with messaging (owns `claude -p` child, `execFile` argv) | Per-module: ported test file green + dual-run contract diff empty; messaging phase additionally: full `test_team_protocol/test_direct_routing_guards/test_sender_filters/test_peer_trust/test_spools_and_wait` parity, spool delivery smoke across all 4 harnesses, exit-code matrix check |
| 5 | **Plugins + cutover** | Plugin loader (§6) in TS core; `agent-bus extensions …` verbs; config files; `install.sh` stages `dist/`; Python tree removed only in a final commit after one full release on Node default | Example plugins (pi `hello.ts`/`event-bus.ts` analogs) load from user+project dirs, gate+notify semantics tested (§6); audit twin covers core+loader; rollback becomes `git revert` of cutover commit (documented, since Python no longer ships) |

`tools/agent-bus-ui` is not ported in any phase (separate in-flight change);
if it lands mid-port, its `server.py` stays Python and keeps invoking the CLI
— the argv contract makes that safe by construction.

## 6. Plugin system (mirroring pi 1.10.0)

### 6.1 pi reference points (verified)

- Factory: `export default function (pi: ExtensionAPI) { pi.on(...);
  pi.registerTool({...}); pi.registerCommand(...) }`, sync or async (awaited
  before `session_start`); TS via jiti, no compile step
  (`docs/extensions.md:186-213`, `:68-122` Quick Start).
- Discovery (one level deep): `~/.pi/agent/extensions/*.ts|js`,
  `*/index.ts|js`, `*/package.json` with `pi.extensions`; project
  `.pi/extensions/` same layouts, only after project trust; extra paths via
  `settings.json` (`packages: npm:/git:`, `extensions: [paths]`)
  (`:123-154`).
- Events: `session_start`/`session_shutdown` (reason-tagged), handlers run in
  load+registration order; patterns notification / in-place mutation /
  chained transform / gate; errors logged-and-continue except gate hooks
  which fail closed (`:307-412`, `:3291-3300`).
- `pi.events.on/emit` inter-extension bus (`examples/extensions/event-bus.ts`);
  `pi.registerTool` with TypeBox JSON-Schema params + `execute(id, params,
  signal, onUpdate, ctx)` (`examples/extensions/hello.ts`); state via tool
  `details` reconstruction + `pi.appendEntry(customType, data)`
  (`:1683-1700`, `:2171-2207`); `pi.getSettings()` merged global+project
  (`:2167`); shutdown duty: defer background resources to `session_start`,
  close in `session_shutdown` (`:252-256`).

### 6.2 Bus mapping

| pi | agent-bus analog | Notes |
|---|---|---|
| `pi.on("session_start")` | `bus.on("session_start", h)` on register | fired by register/heartbeat path |
| `pi.on("session_shutdown")` | `bus.on("session_end", h)` on deregister/shutdown | brief-named; pi name kept in comment only |
| `pi.on("tool_call")` gate | `bus.on("message_before_send", h)` | can block/modify envelope pre-persist; error ⇒ block (fail-closed, mirrors pi `tool_call`) |
| (no pi analog) | `bus.on("message_before_deliver", h)` | pre-spool-write on delivery path; may annotate/drop spool copy; error ⇒ drop+ audit |
| `pi.on("tool_result")` chained | `bus.on("command_result", h)` | after CLI verb executes; receives `{verb, argv, exitCode, json}`; may append `details` annotations into result JSON line; error ⇒ logged, result unchanged |
| lifecycle misc | `bus.on("peer_registered" \| "leader_changed" \| "lease_acquired" \| "task_claimed" \| "message_delivered" \| "daemon_sweep", h)` | notification-only; `message_delivered` fires post-spool-write |
| `pi.registerCommand(name, {handler})` | `bus.registerCommand(name, {description, handler})` | exposed as **`agent-bus ext <name>`** — namespaced so frozen core verbs can never collide |
| `pi.registerTool({...})` | `bus.registerTool({name,label,description,parameters,execute})` | exposed via `agent-bus tool <name> --json`; core has no LLM loop, so nothing is injected into any prompt (pi-adapter tool exposure is a pi-extension concern, §6.5) |
| `pi.events.on/emit` | `bus.events.on/emit` | in-process only, per invocation |
| `pi.appendEntry` + branch rebuild | `bus.state.get/set` | JSON file `<busRoot>/extensions/<id>/state.json` (0600), durable across invocations; no branch semantics |
| `pi.exec` | `bus.execFile(bin, args, opts)` | `execFile` only, 5s default timeout (matches adapters); no shell strings, ever |
| `pi.getSettings()` | `bus.getSettings()` | merged user+project config (§6.4) |

Error semantics copied from pi deliberately: notification-handler errors are
logged to `audit_events` and execution continues; gate-handler errors block
the gated operation. Handler order = discovery order, then registration
order. Async factory awaited (bounded 5s) before `session_start` handlers
run, mirroring pi; background resources are the plugin's duty to start on
`session_start` and close on `session_end`.

### 6.3 Discovery, manifest, lazy loading

Dirs (checked in order, later wins on id clash — recorded in audit):
1. project `.agent-bus/extensions/` — **only if project trusted** (reuse
   `project_trust` row / pi's `project_trust` gate shape), else skipped+audited;
2. user `~/.agent-bus/extensions/`;
3. explicit specifiers in config (`extensions` array): absolute/relative
   paths, `npm:<pkg>@<ver>`, `git:<repo>@<ref>` (install-time fetch by
   explicit user command only — no runtime update checks; pi checks on
   startup, bus forbids it to keep the zero-network core invariant).

Layouts (one level deep, pi-identical): `*.ts|*.js` single file,
`*/index.ts|js`, `*/package.json` with manifest key. Manifest:

```json
{
  "name": "@you/bus-watchdog",
  "version": "1.0.0",
  "agent-bus": {
    "extensions": ["./src/index.ts"],
    "capabilities": ["observe:message", "gate:message_before_send"],
    "hooks": ["session_start", "message_before_send", "command_result"]
  }
}
```

**Lazy loading is load-bearing:** short-lived CLI verbs (heartbeat every 30s
per adapter) must not import every plugin. Phase 5 loader reads manifests
only, indexes `hooks`, and `import()`s a plugin solely when an event it
declared is about to fire on this invocation, or its command/tool is invoked
via `ext`/`tool`. Manifest-less single files default to `hooks: []` +
all-notification events discovered after import only via `session_start`
(the one event every invocation path can check cheaply) — stated plainly so
Phase 5 exit criteria can test import-count == 0 for a pure `status` verb
with a gate-only plugin installed.

Registration sketch (pi-shaped, bus names):

```ts
import type { AgentBusAPI } from "agent-bus-types"; // types-only, zero runtime dep for plugins

export default async function (bus: AgentBusAPI) {
  bus.on("session_start", async (event, ctx) => {
    ctx.audit("watchdog armed", { session: event.sessionId });
  });
  bus.on("message_before_send", async (event) => {
    if (event.envelope.kind === "task.assign" && event.envelope.bodyBytes > 4096)
      return { block: true, reason: "oversize assign: stage an artifact instead" };
  });
  bus.registerCommand("watchdog", {
    description: "native watchdog verb: agent-bus ext watchdog",
    handler: async (args, ctx) => ({ ok: true, detail: ctx.state.get("lastVerdict") ?? null }),
  });
  bus.registerTool({
    name: "bus_watchdog_check",
    label: "Watchdog check",
    description: "Report last gate verdict (CLI-exposed only)",
    parameters: { type: "object", properties: { session: { type: "string" } }, required: ["session"] },
    async execute(_id, params, ctx) {
      return { content: [{ type: "text", text: `ok:${params.session}` }], details: { session: params.session } };
    },
  });
  bus.events.on("other:ping", (d) => bus.state.set("lastPing", d));
}
```

### 6.4 Config / enable-disable / trust honesty

- Config: `~/.agent-bus/config.json` (user) + `.agent-bus/config.json`
  (project, trusted-only) merged project-over-user, pi-settings shape:
  `{"extensions": [...specifiers], "disabledExtensions": [...ids]}`.
- Verbs: `agent-bus extensions list|enable <id>|disable <id>|install <spec>|
  remove <id>` (new, additive verbs; core contract untouched).
- Capabilities are **declarative**: loader refuses to fire a gate event for a
  plugin that did not declare the matching capability, lists capabilities in
  `extensions list`, and audits every load/gate decision. They confer **no
  sandbox**: a plugin is arbitrary Node in-process, same UID, can read
  `bus.db`, env, and files — identical honesty to pi's "load extensions only
  from sources you trust" (`docs/extensions.md:7`). Project-local plugins
  additionally require project trust. There is no permission prompt engine in
  v1; that is a stated non-goal, not an oversight.

### 6.5 What `registerTool` deliberately does not do

Core never talks to an LLM; exposing bus tools into a pi session is the pi
adapter's job (a pi extension may query `agent-bus tool … --json` or import
the shared adapter helper). `bus.registerTool` exists for CLI/adapter
consumers and pi-shape familiarity, with a JSON-Schema subset (objects,
strings, numbers, booleans, arrays, enums — no TypeBox refinements/codecs,
mirroring pi's own documented non-JSON-Schema exclusions).

## 7. Test strategy & parity

- Runner: Node built-in `node --test` (zero new deps), mirroring how Python
  suite uses stdlib `unittest`. One TS test file per Python test file, created
  in the same phase its module ports; Python file deleted only at that
  module's cutover commit. Dual-run gate: both suites must pass on the phase
  branch until cutover.
- Mapping (representative, exhaustive table is built in Phase 0):
  `test_skill_*.py` (8) → Phase 1; `test_opencode_session_binding`/
  `test_installers`/`test_claude_monitor_rebind`/`test_session_*` → Phase 2;
  `test_db_and_firewall` (db half) → Phase 3; `test_queues_and_leases`,
  `test_leader_failover`, `test_waves`, `test_worktrees`, `test_daemon_*`,
  `test_board_tui` (tui decision §9) → Phase 4 order; `test_team_protocol`,
  `test_direct_routing_guards`, `test_sender_filters`, `test_peer_trust`,
  `test_attest_v11`, `test_model_switch`, `test_spools_and_wait`,
  `test_fanout_and_cancel` → Phase 4 messaging/trust tail.
- Contract tests (the real parity guarantee, runner-independent):
  Phase-0 golden corpus = script-generated fixture DBs (generated by a
  checked-in Python script at test setup into tmp dirs — no binary `.db`
  blobs in git, plus one checked-in golden snapshot DB for read-compat) +
  argv cases; each case runs both binaries with `--json`, normalises
  (key sort, uuid/timestamp/path scrubbing), diffs, and diffs exit codes.
  Corpus grows with every verb flip in Phase 4.
- Audit twin: TS port of `test_audit_hygiene.py` rules — core+loader sources
  scanned for `node:http/https/net/tls/dgram/dns`, `fetch(`, `execSync(`,
  shell-`exec`, and non-`node:` bare imports (runtime `dependencies` must
  stay empty in root `package.json`; `typescript`/`@types/node` dev-only).
  The existing JS-pattern list in that test is the template.
- Not run during this proposal: implementation tests (none exist yet);
  `openspec validate` result reported in the return packet.

## 8. Risks

1. **Branch/schema divergence (critical).** 54 main-only commits, schema
   v11-vs-v12-vs-(dirty)v14. If the port starts before reconciliation it
   widens the gap by construction and every phase rebase compounds it.
   Mitigation: Phase 0 exit criterion is a named reconciled base + frozen
   version; port branch rebases per phase; schema bumps are forbidden in
   port phases. If `main` keeps moving during the port, reconciliation is a
   recurring per-phase task, costed in §5, not a one-off.
2. **Hook transition breakage.** claude/agy hooks sit on session-start
   critical paths with 10s timeouts; a broken Node hook can silently stop
   registration for that harness. Mitigation in §5 Phase 2 (identical
   contracts, dual-ship Python siblings, per-harness switch after smoke,
   agy-sandbox node check). Residual: agy may legitimately stay Python.
3. **Stdlib-invariant erosion.** Temptations: jiti (loader), TypeBox/ajv
   (schemas), a curses/TUI lib, `better-sqlite3` (native dep) instead of
   `node:sqlite`. Each is refused in §4/§6.5 by design; the audit twin makes
   erosion a test failure, not a preference breach.
4. **SQLite perf/behaviour drift.** `DatabaseSync` blocks the event loop;
   CLI verbs are short-lived so this matches Python's synchronous model, but
   the daemon sweep loop and `wait` must yield between sweeps/waits
   (`setTimeout` slicing), and WAL/`BEGIN IMMEDIATE` busy-timeout semantics
   must be re-verified against the Phase-0 latency baseline (Phase 3 gate).
   Multi-process contention behaviour (4 adapters + daemon) is tested by the
   existing spool/daemon suites ported in Phase 4, not assumed.
5. **Plugin load cost + supply chain.** Lazy-by-hook loading (§6.3) bounds
   import cost per verb, but `npm:`/`git:` specifiers are code execution by
   design; install is explicit, version-pinnable, audited, and never
   auto-updated. Plugins bypass firewall attestation by being local code —
   hence §6.4 honesty; a plugin that wants to send must still go through
   `message_before_send` like any sender, enforced in core, not trusted to
   plugin goodwill.
6. **Dirty-tree drift.** Inventory numbers here are from a tree with
   uncommitted `cli/db/messaging/ledger` changes and the whole
   `tools/agent-bus-ui` change staged. Phase 0 re-measures on the reconciled
   base; design phase boundaries are module-based, not line-count-based, so
   drift changes estimates, not the plan shape.

## 9. Owner decisions required before apply

1. Reconciled base + frozen schema version (which of v11/v12/v14 line is
   canonical, and who lands the `origin/main` reconciliation). Blocks Phase 0 exit.
2. `tui.py` (677 LOC, stdlib curses): port as minimal ANSI/readline board,
   keep Python shim for `board` TUI only, or drop interactive TUI (keep
   `--json`/paginated board)? No zero-dependency TS curses exists in Node
   stdlib; each option changes Phase 4 scope.
3. Agy hook end-state if Node is unavailable in its sandbox: permanent
   Python sibling (allowed in §5) vs replacing the hook mechanism.
4. Plugin gate default: `message_before_send` blocking (fail-closed, pi
   `tool_call` analog, recommended) vs notify-only until a plugin opts in per
   project config.
5. Node floor confirmation: accept >=24 (fastest path, matches installed
   24.23) or require the 22.5+ `--experimental-sqlite` fallback path to be
   tested in Phase 0 — affects how many machines can run the TS core.
