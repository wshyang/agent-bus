# Tasks: wave-playbook (v2)

- [x] 1.1 v6 migration (shared with peer-trust): `swarm_waves`, `swarm_tasks.wave_id|merged_at`. Test on v3/v5 fixtures.
- [x] 2.1 `worktree remove --merged-into`. Tests: merged no-ff branch removes; unmerged refuses; dirty refuses.
- [x] 3.1 `wave open|status|abandon`. Tests: epoch fencing, abandon releases leases, reuses active run, `HEAD` resolves to branch, detached → `DETACHED_BASE_REF`.
- [x] 3.2 `fanout --wave --worktree-per-slice` with pairwise overlap check. Tests: overlapping globs → `SLICE_OVERLAP`, nothing created; other-session lease → `LEASE_CONFLICT`, nothing created; disjoint → N worktrees+leases.
- [x] 3.3 `wave integrate`. Tests: merges only done+unmerged; second round skips merged/deleted slices; conflict aborts cleanly; `--cleanup`.
- [x] 3.4 Vendor-set independence. Tests: reviewer vendor in set → `NOT_INDEPENDENT`; outside → allowed; legacy single vendor unchanged; unknown slice vendor → `UNKNOWN_IMPLEMENTER_VENDOR`; requeue notifies master.
- [x] 3.5 `wave land`. Tests: checked-out clean ff; checked-out dirty refuses; not-checked-out fetch ff; non-ff refuses; review pending → `REVIEW_PENDING`; integration worktree removed after land.
- [x] 4.1 Failover adoption. Test: new leader owns integration worktree/leases; old leader `STALE_EPOCH`.
- [x] 5.1 SKILL.md wave section; GLOSSARY.
