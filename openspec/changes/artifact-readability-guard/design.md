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
handoffs working; the known-bad case (agy) is closed today.

### D3 — Enforcement points

One predicate in `firewall.py`,
`check_artifacts_readable(recipients, artifacts, root)`, raising
`ARTIFACT_OUTSIDE_RECIPIENT_CWD` for the first restricted recipient
with unreadable paths. Call sites in `messaging.py`:

- `send_message` direct path: after the recipient session row is
  resolved, before insert. Board targets delegate to
  `post_board_message` (existing branch), so they are covered by
  the board rule below, not double-checked.
- `reply_message` direct path: same check on the resolved
  recipient. Board replies flow through `post_board_message`.
- `post_board_message`: after `extract_mentions` and envelope
  validation, resolve each mention token to its session row in
  the project (alias or exact session id) and check only those
  rows. Unregistered mentions are skipped (no row, no known
  `cwd`/capability; `allow_unregistered_mentions` behavior is
  unchanged). Posts with no restricted mention are never blocked.
- Self-send (`recipient == sender`) skips the check: the sender
  attached the path itself; the guard exists for cross-agent
  handoffs.
- `fanout` sends per-target via `send_message`, so slices to
  restricted recipients are gated individually by construction.

### D4 — Path rule

Readable iff resolved artifact `is_relative_to` resolved recipient
`cwd`, or `is_relative_to` resolved `artifacts_dir(root)`.
Resolve both sides (`Path.resolve()`): `validate_artifacts`
already resolved the artifact, but recipient `cwd` and
`artifacts_dir` are resolved too, neutralizing macOS
`/tmp` -> `/private/tmp` symlink differences. Staged artifacts
(`<ts>_<slug>` files under `artifacts_dir`) pass by the second
clause for every recipient, restricted or not.

### D5 — Fail-safe edges

- Artifact missing/not a file: existing `ARTIFACT_NOT_FOUND`
  from `validate_artifacts` fires first (E6). Unchanged.
- Recipient `cwd` blank in meta/row terms (only possible via
  manual DB edits; E4): fail closed — a restricted recipient with
  no verifiable `cwd` reads nothing, and the error says so.
  Silently allowing would defeat the guard exactly where the
  data is already corrupt.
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
the band `cwd` is stale (session resumed elsewhere) and the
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

## Open Questions for Adversarial Review

- Q1 Stopped/offline restricted mention on a board post: checking
  its (stale) `cwd` may block a post the resumed session could
  read after re-registering elsewhere. Proposal: check any
  resolved row regardless of status (cwd stays meaningful);
  attackers: argue skip-non-live vs current proposal.
- Q2 `queue:any/<role>` targets: claimer unknown at send time, so
  the guard cannot run. Proposal: skip (documented non-goal);
  a claim-time check is a possible follow-up change.
- Q3 Mention resolution by alias when the alias was reclaimed:
  guard uses the row resolved at send time in that project —
  the same row delivery would use. Confirm no cheaper correct
  source exists.
