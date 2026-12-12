# Design: artifact-readability-guard

All references are to `main @ bde8a45` in the primary checkout.

## Evidence

- E1 `sessions.meta_json TEXT NOT NULL DEFAULT '{}'` already exists
  (`src/agent_bus/db.py:48`); `SCHEMA_VERSION = 9` (`db.py:12`).
  A dedicated column would need a migration and would collide with
  in-flight schema work; meta storage needs neither.
- E2 `register_session(..., meta: dict | None)` already exists
  (`messaging.py:268`) and is dumped at `messaging.py:295`.
  BUT the upsert replaces meta wholesale
  (`meta_json = excluded.meta_json`, `messaging.py` INSERT block):
  a key written bare on first register is wiped on re-register
  unless the caller re-passes it. Precedent for self-preservation:
  `eff_auto_compact` falls back to the existing row when the
  argument is `None` (`messaging.py:338-341`).
- E3 Harness comes from `parse_session_id(session_id)`
  (`messaging.py:272`). Known harnesses include `pi`, `opencode`,
  `claude-headless` (`COMPACT_HARNESSES`, `firewall.py:97`), `agy`
  (`identity.py:23`), and interactive `claude`.
- E4 `sessions.cwd` is `TEXT NOT NULL` (`db.py:28`) and is stored
  resolved: `eff_cwd = str(Path(cwd).expanduser().resolve())`
  (`messaging.py:290`). Blank cwd cannot arise via `register`.
- E5 `FirewallError(code, message)` (`firewall.py:40-43`) is mapped
  by the CLI to exit 2 (`cli.py:1834-1839`), with the code in
  `--json` output. This is the established rejection contract.
- E6 `validate_artifacts` (`firewall.py:191-204`) already resolves
  every artifact (`Path.expanduser().resolve()`) and raises
  `ARTIFACT_NOT_FOUND` for missing/non-file paths before any
  storage. The guard therefore only sees resolved, existing files;
  nonexistence keeps its existing, earlier error.
- E7 `artifacts_dir(root)` = `<bus_root>/artifacts`
  (`paths.py:60-61`); `stage-artifact` writes there
  (`cli.py:306-307`, `cli.py:725-734`; dest built at
  `firewall.py:293`). Per the brief, this dir is readable by agy
  sandboxes (under `/tmp`).
- E8 Board mentions: `extract_mentions(body, explicit)`
  (`firewall.py:63-75`) yields `@alias` / `<harness>:<id>` tokens;
  `post_board_message` extracts them before envelope validation
  (`messaging.py:862+`, extraction near line 888).
  `reply_message` board path delegates to `post_board_message`
  with the parent author as an explicit mention
  (`messaging.py:1483-1505`), so one board-side guard covers
  board replies too.
- E9 (H1 empirical gate, proven 2026-12-12): from a live agy
  Standard Sandbox session (`BypassSandbox: false`,
  `agy:c28dcec2-5df9-421c-928c-a7398890626a`):
  `head -n 1 /private/tmp/agent-bus-501/artifacts/1796976835306_claude-adv-review`
  -> EXIT 0 (readable), and
  `head -n 1 /Users/SIAW_Woei_Shyang/Downloads/agent-bus/README.md`
  -> EXIT 0 (readable). So both `<bus_root>/artifacts/` and the
  registered workspace cwd are readable by sandboxed agy — the
  D4 rule's two clauses match the real sandbox boundary.
  Caveat: a session launched outside a workspace (e.g.
  `cwd=/Users/SIAW_Woei_Shyang`) may not read its own cwd.

## Decisions

### D1 — Storage: meta key, no schema bump (zero migration)

Store `read_outside_cwd: bool` inside `sessions.meta_json`,
resolved in `register_session` with precedence:

1. explicit `read_outside_cwd` argument (new kwarg, `bool | None`);
2. existing row's meta key (self-preserved across bare
   re-registers, mirroring `eff_auto_compact`);
3. harness default (D2).

The resolved bool is merged into the meta dict before the dump at
`messaging.py:295`. Readers use one helper,
`read_outside_cwd_of(meta_json, harness) -> bool`, so legacy rows
without the key still resolve via the harness default — no
backfill anywhere.

Rejected alternative: dedicated `sessions.read_outside_cwd`
column. Cleaner queries, but forces `SCHEMA_VERSION` 9 -> 10 while
schema-9 work is in flight elsewhere, plus a migration to keep
idempotent. Meta key is smaller and sufficient: the guard needs
the value only when a session row is already being read.

### D2 — Harness defaults

`RESTRICTED_HARNESSES = {"agy"}` (sandboxed: cannot read outside
its `cwd`). Default is `False` for those, `True` for `pi`,
`claude`, `claude-headless`, `opencode`, and — deliberately — for
unknown harnesses: restriction is opt-in per known sandbox, so a
new harness is unrestricted until someone adds it to the set with
a test. Rationale: fail-open for unknown harnesses keeps existing
handoffs working; the known-bad case (agy) is closed today. Adding a new
sandboxed harness later: add its name to `RESTRICTED_HARNESSES`
plus a registration-default test asserting `read_outside_cwd=false`
for it (procedure also noted in `GLOSSARY.md`).

### D3 — Enforcement points

One predicate in `firewall.py`,
`check_artifacts_readable(recipients, artifacts, root)`, raising
`ARTIFACT_OUTSIDE_RECIPIENT_CWD` for the first restricted recipient
with unreadable paths. Call sites in `messaging.py`:

- `send_message` direct path: after the recipient session row is
  resolved, before insert. Board targets delegate to
  `post_board_message` (existing branch), so they are covered by
  the board rule below, not double-checked.
- `send_message` `project:*` broadcast (per-peer inserts at
  `messaging.py:1219-1291`): explicitly SKIPPED, documented.
  Broadcast is announcement semantics (like an unmentioned board
  post): one restricted peer must not block a whole-project
  announcement, and the sender intent is "whoever is listening".
- `reply_message` direct path: NO second check. Direct reply
  delegates to `send_message` (`messaging.py:1546`), including
  the `task.result` live-leader reroute (`messaging.py:1524-1544`),
  so the guard in `send_message` covers direct reply and the
  reroute automatically — evaluated against the actual
  (possibly rerouted) recipient. `reply_message` only threads
  the `allow_unreadable_artifacts` parameter through. Board
  replies flow through `post_board_message` as before.
- `post_board_message`: run the check on the exact recipient
  ids returned by the existing `_resolve_mention_recipients`
  (`messaging.py:817-858`, call site `:944`) — load those
  session rows, check those. No second resolution query: this
  guarantees delivery parity (alias reclaims, prefix
  resolution) and inherits its semantics: `offline` rows are
  skipped, `stopped` rows are eligible and therefore checked.
  Unregistered mentions keep existing `allow_unregistered`
  behavior. Posts with no restricted mention never blocked.
- `fanout_tasks` (`messaging.py:2105`): does NOT route through
  `send_message` — slice rows are inserted directly (loop at
  `messaging.py:~2302`) with `artifacts_json = shared_artifacts`
  (staged brief + fork-pack artifacts; fanout has no user
  `--artifact` parameter). Add the check inside `fanout_tasks`
  after `resolved_to` resolution (direct/alias targets only),
  inside the transaction before slice inserts; on violation the
  tx aborts and nothing is stored (board summary included).
  Queue targets have no resolved recipient yet: skipped (Q2).
  The staged brief lives under `artifacts_dir` and passes by
  D4; fork-pack artifacts are the gated case. With no bypass flag
on fanout/handoff in v1, their violation hint adds a third
retry: "or recipient must re-register from its workspace".
- `handoff_task` (`messaging.py:1947`): reassigns an existing
  message whose `artifacts_json` (plus fork-pack additions,
  `merged_artifacts` at `messaging.py:~2014`) travels to the new
  recipient. Add the same check against `resolved_to` for
  direct/alias targets after resolution; queue targets skipped
  (Q2). No bypass flag on handoff in v1 (internal-artifact
  flow; stage/copy first, then hand off).
- Self-send (`recipient == sender`) skips the check: the sender
  attached the path itself; the guard exists for cross-agent
  handoffs.

### D4 — Path rule

Readable iff resolved artifact `is_relative_to` resolved recipient
`cwd`, or `is_relative_to` resolved `artifacts_dir(root)`.
Resolve both sides (`Path.resolve()`): `validate_artifacts`
already resolved the artifact, but recipient `cwd` and
`artifacts_dir` are resolved too, neutralizing macOS
`/tmp` -> `/private/tmp` symlink differences. Staged artifacts
(`<ts>_<slug>` files under `artifacts_dir`) pass by the second
clause for every recipient, restricted or not. The artifacts-dir
clause assumes the default bus root under `/tmp`
(`/tmp/agent-bus-$UID`), readable in the agy Standard Sandbox
per the brief; a custom `AGENT_BUS_DIR` outside readable space
weakens this clause to cwd-only in practice. A staged artifact
under `artifacts_dir` stays readable even when the recipient
`cwd` is blank: the fail-closed blank-cwd rule (D5) governs
only the cwd clause, never the artifacts-dir clause.
Enforcement compares against the strict registration `cwd`
(`sessions.cwd` as stored at register, E4) — never a
re-detected repo root (`detect_repo_root`): the agy sandbox
scope is the registered workspace cwd, so the stored value is
the readable boundary.

### D5 — Fail-safe edges

- Artifact missing/not a file: existing `ARTIFACT_NOT_FOUND`
  from `validate_artifacts` fires first (E6). Unchanged.
- Recipient `cwd` blank in meta/row terms (only possible via
  manual DB edits; E4): fail closed for the cwd clause — a
  restricted recipient with no verifiable `cwd` reads nothing
  via cwd, and the error says so. The `artifacts_dir` clause
  still applies (D4): staged artifacts remain readable.
  Silently allowing cwd reads would defeat the guard exactly
  where the data is already corrupt.
- Recipient row unresolvable (unknown target): existing target
  resolution errors take precedence; the guard runs only after
  successful resolution.
- Unrestricted recipient: predicate short-circuits to allowed.

### D6 — Error contract and escape hatch

Error: `FirewallError("ARTIFACT_OUTSIDE_RECIPIENT_CWD", msg)`
exit 2 (E5). Message names: recipient session id (and alias when
present), recipient `cwd`, each offending resolved path, and both
retries verbatim: copy into `<cwd>/.agent-bus/handoff/` or run
`agent-bus stage-artifact --name <slug> < <file>`, then resend.
Nothing is stored on violation (guard runs pre-insert,
pre-spool).

Escape hatch: `--allow-unreadable-artifacts` on `send` / `reply` /
`post` (threaded as `allow_unreadable_artifacts: bool = False`).
Assessed as necessary, not harmful: legitimate cases exist where
the recorded `cwd` is stale (session resumed elsewhere) and the
sender knows the path is readable. It is sender-explicit, off by
default, and bypassed recipients are recorded in the returned
message dict as `artifact_guard_bypassed: [session_id, ...]` so
the bypass is visible in-band rather than silent.

### D7 — Registration surface

CLI `register` gains `--read-outside-cwd` /
`--no-read-outside-cwd` via `argparse.BooleanOptionalAction`
(precedent: `--auto-compact`, `cli.py:228`), threaded to
`register_session(read_outside_cwd=...)`. No env var: the agy
hook registers bare and receives the restricted default, which is
the requirement; manual registrations can pass the flag. The
resolved capability is also surfaced in the `whoami` session
payload (computed field, not stored separately) so senders can
pre-check without a failed send.

## Review Resolutions (Round 1)

- Q1/Q3 RESOLVED by construction: reusing
  `_resolve_mention_recipients` (`messaging.py:817-858`) means
  the guard checks exactly the rows delivery resolves —
  `offline` rows skipped, `stopped` rows checked, alias
  reclaims resolve identically. No separate policy needed.
- Q2 RESOLVED (agreed skip): `queue:any/<role>` claimer is
  unknown at send/fanout/handoff time, so those targets skip
  the guard in v1 (documented non-goal). A claim-time check is
  a possible follow-up change.
