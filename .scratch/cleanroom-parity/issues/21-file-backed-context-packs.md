# Decide file-backed context packs
Type: grilling
Status: resolved
Blocked by: none

## Question
Context packs are an 8192-byte DB blob deduped by hash(kind+body). Decide the file-backed design: 0400 copies, --fork on send/handoff, stopped-session resume, size limits, author attribution on duplicate bodies. (see research/union-feature-inventory.md rows tagged pending)

## Answer
Decided 2026-12-14 by weighted pick (owner pre-approved), via grilling/21-questions.md and grilling/21-decision.md (full option tables there).

- Q1 Pack id = sha256 of canonical manifest (kind, summary, sorted file name+size+hash); file-less packs keep hash(kind+"\n"+body). Clean-room wins; spec says content-addressed.
- Q2 Manifest and summary in the store; files at `<root>/context-packs/<id>/` (0700 dir, 0400 files); show re-verifies file hashes.
- Q3 Snapshot = O_NOFOLLOW open, fstat identity, hash while copying into a temp dir; any change fails the whole create; source mode never touched.
- Q4 Caps as named constants, whole-create failure, no truncation. Proposed defaults 16 files, 1 MiB per file, 8 MiB per pack (owner-tunable).
- Q5 Sources limited to approved roots (attested session's project tree, bus `artifacts/`, operator allowlist), symlinks refused.
- Q6/Q8 Dedupe returns the existing id, appends the author to a creators list, audits each create; each creating session (including dedupe hits) gets its own last-pack pointer.
- Q7 --fork accepts pack id, @alias, session id, and the leader checkpoint labelled as a checkpoint (not a stored pack); order alias -> last pack -> newest by creator -> checkpoint.
- Q9 The daemon (in-process when standalone) reads the files, so no byte relay (64 KiB frame cap) and policy is enforced on the trusted side; same UID only.
- Q10 stage-artifact = content-addressed `artifacts/<sha256>` 0400, idempotent, bounded by frame cap; usable as a pack source.
- Q11 Publish order: temp dir, fsync, rename, then store insert; stale temps swept at daemon start and before create.
- Q12 Root validator allowlists `context-packs` and `artifacts` with recursive mode checks.
- Q13 Fork attaches the pack id as a reference; the receiver sees file paths only after a current scope check; idempotency key includes the pack id.
- Q14 Handoff carries the task's bound pack; `--fork` replaces it; invisible-to-receiver fails the whole handoff.
- Q15 This ticket owns pack rebind on stopped-resume (pointer + pack summary, null on failure); the rest of the resume brief is required content of the tombstone/resume work. Pack outlives the slot; only the pointer expires.
- Q16 No pack GC in this slice (orig parity); human-scoped GC rides with daemon sweep.
- Q17 Review dispatch filters packs whose creators include the implementer; CLAIM:/REQUEST_PACK: unchanged.
- Q19/Q20 list = `--limit`, `--project`; name optional label outside the hash.
