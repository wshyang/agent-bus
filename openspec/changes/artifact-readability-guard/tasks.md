# Tasks: artifact-readability-guard

Planning-only change. Implementation order below is the contract
for the follow-up implementation task.

## 0. Empirical gate

- [x] 0.1 H1 proven (2026-12-12): live agy Standard Sandbox
  session reads both `<bus_root>/artifacts/` files and its
  registered workspace cwd (EXIT 0 on both probes).
  Recorded as design.md Evidence E9. Re-run if agy sandbox
  semantics change.

## 1. Capability storage and registration

- [x] 1.1 Add `RESTRICTED_HARNESSES = {"agy"}` and
  `read_outside_cwd_of(meta_json, harness) -> bool` helper
  (`src/agent_bus/firewall.py` or `identity.py`): meta key wins,
  else harness default (False if restricted, else True).
- [x] 1.2 `register_session(..., read_outside_cwd: bool | None =
  None)` in `src/agent_bus/messaging.py`: resolve explicit >
  preserved existing meta key > harness default; merge resolved
  bool into meta before dump. No signature break for existing
  callers (default None).
- [x] 1.3 CLI `register`: add `--read-outside-cwd` /
  `--no-read-outside-cwd` (`BooleanOptionalAction`), threaded to
  (1.2). No env var.
- [x] 1.4 Surface computed `read_outside_cwd` in `whoami` session
  payload (`src/agent_bus/messaging.py` `whoami`).

## 2. Enforcement

- [x] 2.1 `check_artifacts_readable(recipients, artifacts, root)`
  in `firewall.py`: resolve artifact + recipient cwd +
  `artifacts_dir(root)`; readable iff under cwd or artifacts dir;
  restricted + blank cwd fails closed; raise
  `FirewallError("ARTIFACT_OUTSIDE_RECIPIENT_CWD", msg)` naming
  recipient, cwd, offending paths, and both retries
  (`<cwd>/.agent-bus/handoff/`, `stage-artifact --name <slug> <
  <file>`). Unrestricted recipients short-circuit.
- [x] 2.2 Wire into `send_message` direct path (post-resolution,
  pre-insert; skip self-send). NO second check in
  `reply_message`: direct reply delegates to `send_message`
  (incl. live-leader reroute) — thread only
  `allow_unreadable_artifacts: bool = False` through it.
  Bypassed recipient ids recorded as `artifact_guard_bypassed`
  in result. `project:*` broadcast branch explicitly skipped
  (documented in code comment).
- [x] 2.3 Wire into `post_board_message`: check the session rows
  for the ids returned by existing `_resolve_mention_recipients`
  (delivery parity; offline skipped, stopped checked);
  unregistered mentions keep existing behavior; board replies
  covered via parent-author mention.
- [x] 2.4 Wire into `fanout_tasks` (direct INSERTs, not
  `send_message`): check `shared_artifacts` against resolved
  direct/alias recipient inside the tx before slice inserts;
  queue targets skipped. Wire into `handoff_task`: check
  `merged_artifacts` against resolved direct/alias recipient;
  queue targets skipped; no bypass flag in v1.
- [x] 2.5 CLI: add `--allow-unreadable-artifacts` to `send`,
  `reply`, `post` subparsers; thread through.

## 3. Tests

- [x] 3.1 Registration: agy default false, pi default true,
  explicit override preserved on bare re-register, legacy row
  (no key) resolves by harness; `whoami` surfaces the value.
- [x] 3.2 Direct guard: restricted+outside rejected (exit 2,
  `ARTIFACT_OUTSIDE_RECIPIENT_CWD`, nothing stored), inside-cwd
  allowed, staged (`artifacts_dir`) allowed, unrestricted
  allowed, self-send allowed, symlinked `/tmp` no false
  positive, direct reply gated (incl. rerouted leader target),
  `project:*` broadcast not gated.
- [x] 3.3 Board guard: mentioned restricted blocks, unmentioned
  restricted does not, board reply to restricted parent author
  blocked, unregistered mention skipped, stopped mentioned
  restricted blocks, offline mentioned restricted skipped.
- [x] 3.4 Fanout/handoff: fanout to restricted alias with
  outside fork-pack artifact rejected + nothing stored; staged
  brief passes; handoff to restricted recipient with unreadable
  carried artifact rejected.
- [x] 3.5 Contract: error message contents (recipient/cwd/paths/
  both retries); bypass flag allows + records
  `artifact_guard_bypassed`; missing artifact still
  `ARTIFACT_NOT_FOUND`; blank-cwd restricted fails closed for
  cwd paths but staged artifacts still allowed.
- [x] 3.6 Full suite: `python3 -m unittest discover -s tests`
  green (note: machine load may require splitting slow files;
  accounting must cover every test file).
