# Proposal: artifact-readability-guard

## Why

Workers hand off artifacts from git worktrees that sit outside the
recipient agent's working directory. Some harnesses (agy, in its
sandbox) cannot read paths outside their own `cwd`, so a `send` /
`reply` / `post` with `--artifact <worktree-path>` delivers a message
whose file the recipient can never open. The failure surfaces late,
inside the recipient, with no hint that the path was the problem.

The bus should catch this at send time: if a recipient is known to be
unable to read outside its `cwd`, and an attached artifact resolves
outside that `cwd` (and outside the shared staged-artifacts dir),
reject the send with a clear, actionable error so the sender can copy
or stage the file somewhere readable and retry.

## What Changes

- Sessions gain a `read_outside_cwd` capability, resolved at
  `register` time and stored in the existing `sessions.meta_json`
  (no schema bump). Defaults by harness: `agy` cannot read outside
  its `cwd`; `pi`, `claude`, `claude-headless`, `opencode` can.
  `register` accepts `--read-outside-cwd` /
  `--no-read-outside-cwd` overrides; an explicit override survives
  later bare re-registers.
- `send`, `reply`, and board `post` validate attached artifacts
  against each direct recipient's capability + `cwd`. Board posts
  are gated only through mentioned recipients (reusing the
  delivery mention resolution); unmentioned board posts are
  never blocked by this guard. Direct reply is covered via the
  send path (including live-leader reroute). `fanout` slices and
  `handoff` reassignments check their carried artifacts against
  resolved direct/alias recipients. `project:*` broadcast sends
  are explicitly not gated (announcement semantics).
- A path is readable by a restricted recipient iff it resolves
  under the recipient's `cwd` or under `<bus_root>/artifacts/`
  (where `stage-artifact` writes — readable even in agy's sandbox).
- Violations fail with `FirewallError("ARTIFACT_OUTSIDE_RECIPIENT_CWD")`
  (exit 2), naming the recipient, its `cwd`, the offending paths,
  and the two retries: copy into `<cwd>/.agent-bus/handoff/` or
  `agent-bus stage-artifact`. Nothing is stored.
- Senders who know better can pass `--allow-unreadable-artifacts`;
  bypassed recipients are recorded in the result.

## Impact

- `src/agent_bus/firewall.py`: capability resolution + path
  predicate + guard raising the error (stdlib only).
- `src/agent_bus/messaging.py`: `register_session` resolves/stores
  the capability; guard call sites in `send_message` (covers
  direct `reply_message` via delegation), `post_board_message`,
  `fanout_tasks`, `handoff_task`.
- `src/agent_bus/cli.py`: `--read-outside-cwd` /
  `--no-read-outside-cwd` on `register`;
  `--allow-unreadable-artifacts` on `send` / `reply` / `post`.
- No schema migration. `tests/test_audit_hygiene.py` must stay green.
- New tests in `tests/test_artifact_readability.py`.

## Non-Goals

- No claim-time re-check for `queue:any/*` targets (claimer is
  unknown at send time; see design Q2).
- No blocking of unmentioned board posts.
- No gating of `project:*` broadcast sends (announcement
  semantics; one restricted peer must not block a project-wide
  announcement).
- No environment-variable override at register (the agy hook
  registers bare and gets the restricted default, which is the
  desired behavior).
- No scanning of file paths mentioned inline in message bodies
  (only `--artifact` attachments are gated).
