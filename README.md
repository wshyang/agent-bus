# agent-bus

A **100% hand-rolled, zero-dependency, strictly local** coordination bus for independent AI coding harnesses (`pi`, `claude`, `agy`, `opencode`, and any future harness via the 5-point adapter contract), with a separate, confirmation-gated skill-distribution harness.

## Why

- **No cross-harness process spawning**: Run 0, 1, or N independent processes per harness; each is uniquely identified as `<harness>:<native_session_id>`.
- **Offline coordination core**: Pure Python 3 standard library + SQLite WAL + local NDJSON spools in `/tmp/agent-bus-$UID` (`0700`). The bus core makes no network calls and spawns no harness CLI; `tests/test_audit_hygiene.py` enforces this boundary. The separate skill manager has a narrow, user-confirmed Git/npm/skills-CLI source-operation exception.
- **Context-pollution firewall**:
  - Strict typed envelopes (`task.assign`, `task.result`, `task.cancel`, `query`, `reply`, `handoff`, `blocker`, `decision.needed`, `notice`, `leader.changed`).
  - Hard CLI-enforced inline byte caps (`<= 4096` bytes default, `<= 8192` bytes for `task.result` and Context Packs); oversized payloads are rejected with an `--artifact` hint.
  - Priority-tiered delivery + 1.5s coalescing (`urgent` interrupts safely; `normal` coalesces on idle/turn-end; `low` is pull-only; live push is `normal` by default; opt out with `AGENT_BUS_LISTEN=off` or `agent-bus listen off`).
  - Uniform `[agent-bus untrusted-message ...]` framing preserving `owner > dispatcher > agent`.
- **Cross-harness swarm & bus coordination**:
  - **Shared Project Board & Selective `@mentions`**: Canonical `board:<project>` posts (`agent-bus post` / `board`) readable by every Session while waking only explicitly mentioned peers.
  - **Portable Context Packs & Stopped-Slot Resume**: `agent-bus context create` + `--fork <pack_id|@alias>` with `0400` artifacts, plus resumable `stopped` `@alias` slots across restarts.
  - **Isolated Git Worktrees + Atomic Leases**: `agent-bus worktree create` (`share`/`branch`) bound atomically to file-glob/resource Leases, `worktree conflicts` overlap checks, and dirty/unmerged deletion guards (exit code `7`).
  - **Model Tags, Quota Pause & Grounded Handoff**: Voluntary `--model`, `agent-bus quota pause|resume`, `--require-model` queue filtering, and `agent-bus handoff-task` transferring Worktrees, Leases, and Context Packs across Harnesses.
  - **Sharded Fanout, Verifier Gate & Semantic Stall Monitor**: Atomic `fanout` + scoped `cancel`, `swarm` / `tasks` ledger with `tasks verify` gate, `monitor` stall detection (incl. `STOPPED_UNACKED_TASK`, `SWARM_LEDGER_DRIFT`, live `models:` diversity) + cooldown nudges, register cwd launch warnings, and full-swarm Project Master failover (`epoch`, `STALE_EPOCH`).
  - **Cross-Harness Team Protocol**: `swarm init --request-file` anchors the original request as a Context Pack every slice and review carries (`REQUEST_PACK:`); `--independent-verify` makes the bus refuse review claims/approvals from a Session sharing the implementer's model vendor (unknown models fail closed, `human:*` always allowed) and strips implementer-authored packs from reviews.
  - **Interactive Terminal Command Center**: Zero-dependency stdlib `curses` TUI (`agent-bus board --tui` or `--dump-frame 100x28 --view board|artifacts|locks`) with Overview, Roster, Posts, Inspector, Artifact Timeline (`a`), Locks/Epoch (`l`), and inline human compose/reply (`c`/`r`).

## Install & Refresh

Because macOS sandboxes block `~/Downloads`, `install.sh` syncs the runnable runtime into `~/.local/lib/agent-bus/` (stage-then-swap), links `~/.local/bin/agent-bus`, then runs each harness's own installer `adapters/<harness>/install.sh`. The closing `agent-bus status` smoke check also migrates the bus DB schema.

```bash
~/Downloads/agent-bus/install.sh                                   # auto: every harness whose CLI is on PATH
~/Downloads/agent-bus/install.sh --harnesses all                   # all supported: agy claude opencode pi
~/Downloads/agent-bus/install.sh --harnesses claude,agy            # a subset
```

| Harness | Installer | What it wires |
|---|---|---|
| `pi` | `adapters/pi/install.sh` | `pi install ~/.local/lib/agent-bus` (skill + extension from `package.json`) |
| `claude` | `adapters/claude/install.sh` | stages `SKILL.md`, `claude plugin validate`, local marketplace `agent-bus-local`, `claude plugin install agent-bus@agent-bus-local` |
| `agy` | `adapters/agy/install.sh` | copies bundle + `SKILL.md` to `~/.gemini/config/plugins/agent-bus` (`AGY_PLUGIN_DIR` overrides) |
| `opencode` | `adapters/opencode/install.sh` | symlinks `plugins/agent-bus.js` and `skills/agent-bus` under `~/.config/opencode` (`OPENCODE_CONFIG_DIR` overrides) |

A failing harness does not block the others; the script reports it and exits 1. Adapter installers can be re-run alone after the runtime is synced (e.g. `adapters/claude/install.sh`).

Uninstall:
```bash
~/Downloads/agent-bus/uninstall.sh                         # every adapter + runtime + CLI link
~/Downloads/agent-bus/uninstall.sh --harnesses opencode    # just that adapter; runtime and CLI kept
```

## Skill Manager

`bin/skill-manager` is a separate skill-distribution harness; it does not create an agent-bus Harness Session or use bus state. The bus remains offline. The manager reads one data-only JSON file per skill from `skill-definitions/`; adding or removing a definition does not change manager code. Definitions identify pinned local/Git/npm/skills-CLI or locally cached marketplace sources and Agy, Claude, Pi, or OpenCode targets. JSON never supplies commands or prompt content.

```bash
bin/skill-manager                         # per-user discovery; installed pairs start checked
bin/skill-manager --validate-catalog      # validate and list definitions without launching curses
bin/skill-manager --project                # explicitly include the current project (must be under HOME)
```

The curses UI previews installs and updates before writing. Network fetches, allowlisted source commands, replacement of untracked/local edits, and filesystem changes each require confirmation. Project scope is opt-in; default discovery is per-user. Linked and plugin/package-owned copies are read-only. Marketplace sources currently resolve only exact versions already cached locally; full-plugin entries are labeled separately and detection-only until a version-pinned native installer is supported. Unsupported or unavailable sources fail closed. Manager state is stored in `$XDG_STATE_HOME/agent-bus/skill-manager/` (default `~/.local/state/agent-bus/skill-manager/`), independently of bus state.

## Quick Commands

```bash
# Inspect all active harnesses, masters, swarms, worktrees, leases, queues, and escalations
# (each session shows status=busy|idle from harness hooks + doing="<claimed task>"; zero model tokens)
agent-bus status

# Open the interactive terminal board (or dump a snapshot frame)
agent-bus board --tui
agent-bus board --dump-frame 100x28 --view board

# Post on the shared project board with selective @mention wakeup
agent-bus post --subject "Sprint Brief" --body "@worker-a own auth; @worker-b own UI"

# Create an isolated worktree bound to file-glob/resource leases
agent-bus worktree create auth-wt --mode branch --glob "src/auth/**"

# Fan out sharded tasks with a shared brief and Verifier Gate
agent-bus swarm init --title "Auth Refactor" --goal "Extract verifier" --verifier queue:any/reviewer
agent-bus fanout --to queue:any/worker --subject "Tests" --brief-file brief.md --slice "date" --slice "currency"
agent-bus send --to pi:<sid> --kind task.assign --subject "Fix" --body "..." --compact   # worker compacts after task.result
agent-bus headless claude --alias hw1 --queues   # headless claude worker (defaults to bypassPermissions)

# Cross-harness team: anchored request + review by a different model vendor
agent-bus swarm init --title "CSV export" --verifier queue:any/reviewer --request-file request.md --independent-verify

# Detect Coordination Stalls (WAIT_CYCLE, ALL_IDLE_OPEN_WORK, UNACKED_DELIVERY, UNSTAFFED_QUEUE,
# ORPHANED_ESCALATION, STOPPED_UNACKED_TASK, SWARM_LEDGER_DRIFT); register warns on bad launch cwd
agent-bus monitor --notify

# Per-session sender filters: blocklist + PID-attested allow-list (schema v8)
agent-bus block add claude:<sid> --reason "past this point, read-only"
agent-bus block list
agent-bus allowlist set @orchestrator --mode reject   # or --mode mute (stored low, no wake)
agent-bus trust deny --from <sender> --block          # deny + block in one step
# Replies you solicited (verified direct contact you initiated within 2h) render as
# non-prompting trust=solicited untrusted data; deny/passcode failures still win

# Optional sidecar daemon (schema v9): periodic reaping, stall nudges, worker-health probes
agent-bus daemon start   # human terminal only; bus stays fully serverless when off
agent-bus daemon status  # lockfile + DAEMON_VERSION_DRIFT; no socket involved
agent-bus daemon reap-peer <session_id> --epoch <n>   # enqueue bounded housekeeping (daemon re-verifies at execution)
agent-bus gc --reap-hung [--dry-run]                  # human terminal only

# Switch models on pi sessions (pi-only, schema v10); fleet form lists non-pi targets as rejected
agent-bus model set openai/gpt-5.4 --to pi:<sid>     # explicit pi target
agent-bus model set openai/gpt-5.4:high --project <slug>   # fleet: leader+--epoch for agents, human bypasses; exit 0 iff >=1 pi accepted, 2 if none, 6 STALE_EPOCH
# `model applied|failed|cleared --generation <n>` are adapter-internal confirmations (attested self only)

# Stream live cross-harness audit events or snapshot DB
agent-bus watch
agent-bus archive

# Stage files for handoff under <main-repo-root>/.agent-bus/handoff/ (never arbitrary /tmp paths)
# .agent-bus/ is auto-kept git-ignored (check-ignore first; --local-exclude uses .git/info/exclude)
agent-bus stage-artifact --from-file report.md          # prints the staged path
agent-bus handoff-path review.md                          # reserve a path for direct writes
agent-bus stage-artifact --tmp --from-file raw.log        # legacy /tmp fallback (e.g. sandboxed harnesses)
agent-bus leader transfer --project <repo> --to <harness>:<native_session_id>
```

## Sender Filters

Each session can block senders (`agent-bus block add|remove|list`) or switch to an allow-list (`agent-bus allowlist set|add|remove|off|list`, `--mode reject|mute`). Patterns are `<harness>:<sid>`, `@alias`, or `role:<role>`. A blocked direct send fails immediately with `RECIPIENT_BLOCKED` (exit 2 — stop retrying); attempts are audited, a 3rd within 5 minutes escalates (`REPEATED_BLOCKED_SEND`) and shows as `BLOCKED_SENDER` in `agent-bus status`. Allow-list patterns only match PID-attested senders; `human:*` senders are never filtered, a block beats an allow (even urgent), and broadcasts/board mentions/queue wakes silently skip filtered recipients. A human terminal may edit another session's filters with `--for <session>`.

## Optional Sidecar Daemon

`agent-bus daemon start|stop|status|launchd-plist` runs an optional host-side companion guarded by an `flock` on `<bus_root>/daemon.lock` (JSON with pid, start time, version, and a SHA-256 `runtime_hash` over `src/agent_bus/*.py` + `bin/agent-bus`). There is no socket transport: sandboxed callers enqueue bounded requests in the `daemon_requests` table (schema v9) and the daemon drains them atomically, replying with a `notice` from `system:daemon`. Sweeps run stale-session reaping, tombstone retirement, stall nudges, and 7-day completed-request pruning. `daemon start`/`stop` are human-terminal only (`HUMAN_ONLY`, exit 2 from agents); `launchd-plist` prints to stdout only and never installs. When the daemon is off or unreachable, every other command behaves identically via direct SQLite + spool access. `agent-bus status` surfaces `DAEMON_VERSION_DRIFT` when the running daemon's runtime hash differs from the installed sources.

Worker health is flag-and-notify only: sessions bind a worktree at `register`/`heartbeat --worktree <path>` (or via linked-worktree `cwd` auto-detection), and probes combine a bounded worktree mtime scan with a read-only 64 KB tail of pi/claude JSONL transcripts (offset cursor; shrink resets to EOF; partial lines held). Only structured error records are classified (`quota_429`, `out_of_credits`, `network_timeout`, `api_5xx`, `harness_error`) — raw transcript text is never stored. Edge-triggered `WORKER_STALLED` / `WORKER_LOG_ERROR` alerts go once to the live project leader; nothing is killed automatically. Disable log tailing with `agent-bus daemon start --no-probe-logs`.

Bounded housekeeping (opt-in, off by default) lets a live project leader enqueue `daemon reap-peer <session_id> --epoch <n>`, `daemon prune-worktree <name> --merged-into <ref> --epoch <n>`, and `daemon prune-targets --project <slug> --epoch <n> [--dry-run]`; enqueueing prints a request id and executes nothing. The human enables execution at `daemon start` with `--allow-leader-reap` / `--allow-leader-cleanup` (plus `--reap-grace-seconds`, `--stale-target-hours`). Because `daemon_requests` rows are unauthenticated same-uid DB writes, the daemon re-verifies at execution time: live leader holder + exact epoch + non-subagent role, same-project `pi`/`claude`/`opencode` target (never `agy`, never a pid shared with another live session), positive `pid_start` equality and allowlisted `comm`. Reap is two-tick (`SIGTERM`, re-verify on a later tick, then single-PID `SIGKILL`; pid reuse aborts), worktree pruning only removes clean merged linked worktrees (never the primary checkout), and target pruning only deletes stale non-symlink `target/` dirs in linked worktrees. Outcomes return as `system:daemon` notices. Human terminals can also run `gc --reap-hung [--project <slug>] [--dry-run]` and `gc --prune-targets --project <slug> [--older-than-hours 24] [--dry-run]` directly (agents get `HUMAN_ONLY`).

## Optional Local Web UI

`python3 tools/agent-bus-ui/server.py` launches an optional loopback-only web mission control & configurator (peer cards, swarm canvas, inspector, listen/filter/trust/daemon/GC controls) from `tools/agent-bus-ui/` — outside the core package, zero schema changes, human-terminal only (it refuses to start under an agent environment). See `tools/agent-bus-ui/README.md` for launch, threat-model notes, and tests.

Fleet model switch (schema v10) is **pi-only**: `agent-bus model set <provider>/<model-id>[:<thinking>] [--to <session|@alias>] [--project <slug>] [--epoch <n>]` records generation-versioned desired state (`desired_model*`) and spools a `set_model` post_action; `sessions.model` changes only when the target pi adapter confirms `model applied` (self-only, attested; `model failed --reason MODEL_NOT_FOUND|NO_AUTH` retains desired state and blocks same-generation retry; manual `/model` sends `model cleared`). Non-pi targets (incl. pi subagents, incl. via `@alias`) are `MODEL_SWITCH_UNSUPPORTED` — stored nowhere; fleet form lists each as a rejected entry and exits 0 iff at least one pi target accepted (2 if none, 6 on `STALE_EPOCH`). Agent switches to others/fleet need the live leader lease + exact `--epoch` (`human:*` bypasses; attested self-switch exempt; `mode='orchestrator'` grants nothing). Stopped/listen-off pi targets are `pending_resume` and reconcile on `/bus-listen`.

## Verification & Audit

```bash
python3 -m unittest discover -s ~/Downloads/agent-bus/tests -v
```
