# Spec Delta

## Purpose

Records a wave (fan out slices, integrate, review, land) so masters can run it with bus-enforced safety while keeping every choice in their own hands. The bus does git plumbing only and never runs build or test commands.

## ADDED Requirements

### Requirement: Merged-Into Worktree Removal
`worktree remove --merged-into <ref>` SHALL count unmerged commits against `<ref>` instead of `repo_root` HEAD; a dirty tree SHALL still refuse.

#### Scenario: Merged slice removed
- **WHEN** a slice branch was merged `--no-ff` into the integration branch
- **THEN** `worktree remove --merged-into <integration_branch>` succeeds

#### Scenario: Unmerged slice refused
- **WHEN** the slice branch has commits not in `<ref>`
- **THEN** removal refuses

### Requirement: Wave Lifecycle
`wave open --base <ref>` SHALL create a wave in state `open` with an integration branch and worktree from `<ref>`, reusing the project's active swarm run if any, resolving `<ref>` to a local branch (detached HEAD fails `DETACHED_BASE_REF`), fenced by leader epoch. `wave abandon` SHALL set `abandoned` and release wave leases. `wave status` SHALL list slices, states and `merged_at`.

#### Scenario: Stale leader fenced
- **WHEN** a former leader runs a wave command after failover
- **THEN** it fails with `STALE_EPOCH`

### Requirement: Wave Fanout Overlap Check
`fanout --wave <id> --worktree-per-slice` SHALL check requested slice globs pairwise before creating any worktree or lease; any overlap SHALL fail with `SLICE_OVERLAP`, and any conflicting lease held by another Session SHALL fail with `LEASE_CONFLICT`; both create nothing.

#### Scenario: Overlapping slices
- **WHEN** two slices request `src/a/**` and `src/a/b.py`
- **THEN** fanout fails with `SLICE_OVERLAP` and no worktree exists

### Requirement: Wave Integrate
`wave integrate <id>` SHALL merge `--no-ff`, in task order, every slice task with `state = 'done'` and `merged_at` NULL, setting `merged_at` per merged slice. On conflict it SHALL abort that merge, keep earlier merges and report the slice. `--cleanup` SHALL remove merged source worktrees via `--merged-into`.

#### Scenario: Merge conflict aborts cleanly
- **WHEN** a slice conflicts with the integration branch
- **THEN** the merge is aborted, earlier slices stay merged, and the conflicting slice is reported with `merged_at` NULL

#### Scenario: Fix round skips merged slices
- **WHEN** integrate runs again after a fix fanout
- **THEN** only the new done slices are merged

### Requirement: Wave Review Independence
`wave integrate --review` SHALL create one review task owned by the master whose implementer vendor set is every slice implementer vendor. Under `--independent`, a reviewer whose vendor is in the set SHALL fail with `NOT_INDEPENDENT`. Existing single-vendor tasks SHALL behave unchanged.

#### Scenario: Same-vendor reviewer refused
- **WHEN** slices were built by anthropic and google models and a google-model session verifies the independent review
- **THEN** it fails with `NOT_INDEPENDENT`

#### Scenario: Unknown vendor fails closed
- **WHEN** `--independent` review is requested and a slice owner has no known model vendor
- **THEN** it fails with `UNKNOWN_IMPLEMENTER_VENDOR` and no review task is created

### Requirement: Wave Land
`wave land <id>` SHALL fast-forward `base_ref` to the integration branch: via `git merge --ff-only` when `base_ref` is checked out clean in `repo_root`, else via `git fetch . <int>:<base>`; otherwise it SHALL fail with `LAND_REFUSED` and never force. Success SHALL set `landed`.

#### Scenario: Dirty checkout refused
- **WHEN** `base_ref` is checked out in a dirty `repo_root`
- **THEN** land fails with `LAND_REFUSED`

#### Scenario: Non-fast-forward refused
- **WHEN** `base_ref` has commits not in the integration branch
- **THEN** land fails with `LAND_REFUSED` and `base_ref` is unchanged

#### Scenario: Not-checked-out base fast-forwarded
- **WHEN** `base_ref` is not checked out anywhere
- **THEN** land fast-forwards it via `git fetch . <int>:<base>` and the wave is `landed`

#### Scenario: Review pending
- **WHEN** the wave review task is not `done` and `--force` is absent
- **THEN** land fails with `REVIEW_PENDING`

### Requirement: Wave Failover Adoption
`leader claim` SHALL move open waves' `leader_epoch`, integration worktree ownership and leases to the new leader.

#### Scenario: New leader owns integration
- **WHEN** a new leader claims the project
- **THEN** it owns each open wave's integration worktree and leases
