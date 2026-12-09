# Design: wave-playbook (v2, cut)

## 1. Schema (v6)

    CREATE TABLE swarm_waves(
      id TEXT PRIMARY KEY, project TEXT NOT NULL, run_id TEXT NOT NULL,
      base_ref TEXT NOT NULL, integration_branch TEXT NOT NULL, integration_worktree TEXT,
      state TEXT NOT NULL CHECK(state IN ('open','landed','abandoned')),
      leader_epoch INTEGER, created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    ALTER TABLE swarm_tasks ADD COLUMN wave_id TEXT;
    ALTER TABLE swarm_tasks ADD COLUMN merged_at INTEGER;

## 2. Commands
- `wave open --base <ref> [--branch <name>]`: reuses the project's active swarm run if one exists (`idx_swarm_runs_active` allows one), else creates one; creates integration worktree/branch (default `wave-<id>-int`) from `base`. `base` is resolved to a local branch name at open (`HEAD` → `git symbolic-ref --short HEAD`; detached → `DETACHED_BASE_REF`). Fenced by leader epoch.
- `fanout --wave <id> --worktree-per-slice [--base <ref>]`: one worktree+lease per slice from `base` (default `base_ref`; fix rounds pass the integration branch). **Before creating anything**, check requested slice globs pairwise with `leases.patterns_conflict`; any overlap → `SLICE_OVERLAP a,b` and nothing is created (`_find_conflicts` skips same-session leases, `leases.py:129`). Also precheck other sessions' leases (`LEASE_CONFLICT`) before worktree #1. If a later `git worktree add` fails, remove worktrees already created in this call.
- `wave integrate <id> [--review [--independent]] [--cleanup]`: for tasks `wave_id=<id> AND state='done' AND merged_at IS NULL AND worktree_name IS NOT NULL` ordered by `created_at` (excludes the review task), `git merge --no-ff` each slice branch into the integration worktree in task order; on conflict stop, `git merge --abort`, report the slice, leave earlier merges. Set `merged_at` per merged slice. `--cleanup` removes merged source worktrees via `--merged-into <integration_branch>`. `--review [--verifier <target>]` creates one review task (see 4).
- `wave status <id>`: slices, states, merged_at, review state.
- `wave land <id> [--force] [--keep-worktree]`: see 5. Refuses `REVIEW_PENDING` if the wave's review task exists and is not `done` (unless `--force`). After landing: sets `landed`, removes the integration worktree via `--merged-into <base_ref>` (unless `--keep-worktree`), releases wave leases.
- `wave abandon <id>`: sets `abandoned`, releases wave leases; worktrees left for manual removal.

## 3. `worktree remove --merged-into <ref>`
`_probe_cleanliness` counts unmerged commits as `rev-list --count <ref>..<wt_branch>` instead of against `repo_root` HEAD. Dirty tree still refuses. No-ff merges only, so a merged branch always counts 0.

## 4. Review via Verifier Gate
`--review` creates a ledger task owned by the master (`worktree_name` NULL, `state='in_review'`) whose `implementer_vendor` is the sorted comma-joined set of slice implementer vendors, enqueues a review `task.assign` naming the integration branch to `--verifier` (default `swarm_runs.verifier_target`), and stores `review_msg_id`. Under `--independent`, any slice owner whose vendor is unknown fails closed with `UNKNOWN_IMPLEMENTER_VENDOR`. `ledger._independent_of_vendor` becomes `reviewer_vendor not in implementer_vendor.split(',')`; existing single-vendor rows are a 1-element set (no behaviour change). `--independent` sets the run's `independent_verify`. Requeue already notifies the task owner (the master), who then runs a fix fanout. No wave state machine.

## 5. Land
- If `base_ref` is checked out in `repo_root`: require clean tree, `git merge --ff-only <integration_branch>`.
- Else: `git fetch . <integration_branch>:<base_ref>` (no `+`, so ff-only; git refuses if checked out elsewhere).
- Otherwise refuse `LAND_REFUSED <reason>`. Never force.

## 6. Failover
`leader.claim_leader` additionally: `UPDATE swarm_waves SET leader_epoch=<new>` for open waves of the project, transfers integration worktree `owner_session_id` and its leases to the new leader. Wave commands check epoch → `STALE_EPOCH`.

## 7. Bus never runs checks
Builds/tests are the workers' and reviewer's job, reported via `task.result` and artifacts.

## 8. Code-review hardening (applied)
- `reap_stale` keeps leases bound to an open wave's integration/slice worktrees (dead holder or expired TTL), so failover can adopt them; land/abandon release them. Adoption only takes waves from the departed leader or a dead owner.
- `--merged-into` fails closed: an unknown ref → `UNKNOWN_REF`, a failed count → `MERGE_CHECK_FAILED`; nothing is removed.
- Removing a worktree (or landing/abandoning) never deletes a lease still bound to another active worktree (fix rounds reuse same-session leases).
- `land` refuses `LAND_REFUSED` when a done slice is unmerged and `REVIEW_PENDING` when the latest review predates later merges (both overridable with `--force`).
- A git timeout becomes a failed command (exit 124) instead of a traceback, so integrate aborts the merge cleanly. Integrate still holds the write lock while merging (known limit).
