# Tasks: artifact-readability-guard

Planning-only change. Implementation order below is the contract
for the follow-up implementation task.

## 1. Capability storage and registration

- [ ] 1.1 Add `RESTRICTED_HARNESSES = {"agy"}` and
  `read_outside_cwd_of(meta_json, harness) -> bool` helper
  (`src/agent_bus/firewall.py` or `identity.py`): meta key wins,
  else harness default (False if restricted, else True).
- [ ] 1.2 `register_session(..., read_outside_cwd: bool | None =
  None)` in `src/agent_bus/messaging.py`: resolve explicit >
  preserved existing meta key > harness default; merge resolved
  bool into meta before dump. No signature break for existing
  callers (default None).
- [ ] 1.3 CLI `register`: add `--read-outside-cwd` /
  `--no-read-outside-cwd` (`BooleanOptionalAction`), threaded to
  (1.2). No env var.
- [ ] 1.4 Surface computed `read_outside_cwd` in `whoami` session
  payload (`src/agent_bus/messaging.py` `whoami`).

## 2. Enforcement

- [ ] 2.1 `check_artifacts_readable(recipients, artifacts, root)`
  in `firewall.py`: resolve artifact + recipient cwd +
  `artifacts_dir(root)`; readable iff under cwd or artifacts dir;
  restricted + blank cwd fails closed; raise
  `FirewallError("ARTIFACT_OUTSIDE_RECIPIENT_CWD", msg)` naming
  recipient, cwd, offending paths, and both retries
  (`<cwd>/.agent-bus/handoff/`, `stage-artifact --name <slug> <
  <file>`). Unrestricted recipients short-circuit.
- [ ] 2.2 Wire into `send_message` direct path (post-resolution,
  pre-insert; skip self-send) and `reply_message` direct path.
  Add `allow_unreadable_artifacts: bool = False` param; bypassed
  recipient ids recorded as `artifact_guard_bypassed` in result.
- [ ] 2.3 Wire into `post_board_message`: check only resolved
  mentioned recipients (alias/<harness>:<id> via existing
  `extract_mentions`); unregistered mentions skipped; board
  replies covered via parent-author mention.
- [ ] 2.4 CLI: add `--allow-unreadable-artifacts` to `send`,
  `reply`, `post` subparsers; thread through.

## 3. Tests

- [ ] 3.1 Registration: agy default false, pi default true,
  explicit override preserved on bare re-register, legacy row
  (no key) resolves by harness; `whoami` surfaces the value.
- [ ] 3.2 Direct guard: restricted+outside rejected (exit 2,
  `ARTIFACT_OUTSIDE_RECIPIENT_CWD`, nothing stored), inside-cwd
  allowed, staged (`artifacts_dir`) allowed, unrestricted
  allowed, self-send allowed, symlinked `/tmp` no false positive.
- [ ] 3.3 Board guard: mentioned restricted blocks, unmentioned
  restricted does not, board reply to restricted parent author
  blocked, unregistered mention skipped.
- [ ] 3.4 Contract: error message contents (recipient/cwd/paths/
  both retries); bypass flag allows + records
  `artifact_guard_bypassed`; missing artifact still
  `ARTIFACT_NOT_FOUND`; blank-cwd restricted fails closed.
- [ ] 3.5 Full suite: `python3 -m unittest discover -s tests`
  green (note: machine load may require splitting slow files;
  accounting must cover every test file).
