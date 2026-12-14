# Verify path views across the sandbox boundary
Type: research
Status: open
Blocked by: none
Phase: 1

## Question
Does a path a sandboxed harness reports (cwd, worktree, pack source) resolve to the same file for the unsandboxed daemon on pinned Linux and macOS (realpath, /private/tmp vs /tmp, $TMPDIR)? Needed by [Decide file-backed context packs](21-file-backed-context-packs.md) approved roots. agy part waits on the deferred agy probe.

Scope note (2026-12-14): macOS first; answer for macOS now, record Linux as a deferred follow-up.
