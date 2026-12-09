# Proposal: wave-playbook (v2, cut)

## Why
Masters run waves by hand: fan out slices into worktrees, merge them into an integration branch, review, fix, land, clean up. The bus already has fanout, worktrees, leases, ledger and the Verifier Gate, but no record tying a wave together, and source-worktree cleanup after integration refuses (`_probe_cleanliness` measures against `repo_root` HEAD).

## What changes
- `worktree remove --merged-into <ref>`.
- `swarm_waves` (open|landed|abandoned) + `swarm_tasks.wave_id`, `swarm_tasks.merged_at`.
- `wave open|status|integrate|land|abandon`; `fanout --wave <id> --worktree-per-slice`.
- Wave review reuses the Verifier Gate with a vendor set.
- Failover adopts open waves.

Customisation stays in the master's hands: it chooses slices, base, when to integrate, whether to review/independent-review, when to land. No playbook DSL.

## Non-goals
Running build/test commands; playbook JSON; squash merges; gate tables; fix-round counters; new monitor checks.

## Impact
`db.py` (v6 shares migration with peer-trust), `worktrees.py`, `messaging.py` (fanout), `ledger.py` (`_independent_of_vendor`), `leader.py`, `cli.py`, new `waves.py`.
