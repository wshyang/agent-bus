# Verify path views across the sandbox boundary
Type: research
Status: resolved
Blocked by: none
Phase: 1

## Question
Does a path a sandboxed harness reports (cwd, worktree, pack source) resolve to the same file for the unsandboxed daemon on pinned Linux and macOS (realpath, /private/tmp vs /tmp, $TMPDIR)? Needed by [Decide file-backed context packs](21-file-backed-context-packs.md) approved roots. agy part waits on the deferred agy probe.

Scope note (2026-12-14): macOS first; answer for macOS now, record Linux as a deferred follow-up.

## Answer
Decided 2026-12-15 by wayfinder loop (drafter + adversarial arbiter, clean contexts) at 52ebcd2. macOS answered; Linux deferred (follow-up); agy waits on the deferred agy probe (17).

Findings (macOS, probed): Seatbelt restricts access but does not remap names, so a sandbox-reported path names the same inode as the daemon's view (dev:ino equal across /tmp and /private/tmp spellings; daemon view itself not probed unsandboxed). Divergences are spelling only: root-owned symlinks under / (/etc, /tmp, /var, /home on this host), firmlink spelling /System/Volumes/Data/..., per-parent $TMPDIR (sandbox /tmp/claude-501 vs user /var/folders/.../T/), and case (APFS case-insensitive; JS realpathSync keeps input case, realpathSync.native returns on-disk case).

Options weighed: O1 canonical-or-refuse; O2 canonicalise then contain (still needs a separate symlink walk); O3 dev/ino ancestor walk (more code, same result); O4 status quo (case variants falsely refused, symlink check skipped when spelled via alias, context.ts:213-220).

Attacks that landed on the draft: hardcoded /tmp,/var alias table is incomplete; draft contradicted itself (rewrite aliases vs refuse /tmp spelling); "22 realpath sites" was wrong (16 calls in src+packages) and switching them all is out of 5.10 scope; readSource has no hardlink-count check (precedent common.ts:104).

Locked (O1, amended):
- Alias table built at daemon start from root-owned symlinks directly under /. Rule: rewrite a leading alias, then require `realpathSync.native(x) === x`. One comparison enforces no-symlink and on-disk case; delete `checkNoSymlinkComponents`.
- Paths with a /System/Volumes/Data prefix are refused.
- A path under an approved root spelled via /tmp is accepted after the rewrite.
- At read: open the canonical path O_NOFOLLOW; on the fd require isFile, nlink == 1, owner uid, and dev:ino equal to the pre-open lstat.
- Scope: readSource, packRoots and `pack-source add` only. Storage root case handling (storage.ts:65) is a separate follow-up.

Residual risks: a multi-swap race on a middle directory cannot be closed in Node (no openat); DESIGN.md:9 accepts same-UID as trusted. Linux and agy unanswered.

## Reconciliation 2026-12-15 (pi second-opinion loop + neutral arbiter; supersedes conflicting lines above)
- Order: rewrite the leading alias, then refuse the /System/Volumes/Data prefix, then require `realpathSync.native(x)===x`. /home -> /System/Volumes/Data/home on this host, so /home-spelled paths are refused and `pack-source add` refuses roots under /home.
- Alias table computed lazily and memoised once per process, both modes (standalone runs the service inside the CLI, bin/bus.ts:313,329; never runs daemon start).
- One shared containment helper for readSource and `pack-source add` (relative()-based). The prefix check at context.ts:273 only misfires for root `/` and fails closed.
