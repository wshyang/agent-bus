# 21 Decision: file-backed context packs
Weighing half. Ticket: issues/21-file-backed-context-packs.md. Binding: 01 (parity = union, clean-room wins, planning only), A8 (independent copy, 0400, plus --fork), 12 (MCP/hooks relay or excludedCommands; root /tmp/agent-bus-ts-<uid>).

## 1. Fact corrections
Verified F1-F17 against cleanroom/src/service.ts:283-302, storage.ts:111-133, spec :709-713, :975-983, :1020-1023, :1058-1064, orig context_packs.py. All hold. Additions the drafter missed, which change picks:
- X1. Clean-room wire frames are capped at 65536 bytes (wire.ts:19-27, :60), one request per connection. File bytes cannot ride one request. This is the deciding fact for Q9 (a daemon-read route avoids a chunked-upload protocol).
- X2. F9 nuance: `context.create` and `stage-artifact` share one case today, so existing packs have id = hash(kind+"\n"+body) and no file manifest. Keeping that formula for file-less packs costs nothing and avoids a second id scheme.
- X3. F6 leader-checkpoint fallback: clean-room has `leader.checkpoint` (commands.ts:53, domain.ts:109, work.ts:153) so the fallback is implementable; it is not a new leader feature, only a read of the existing field.
- X4. Drafter section 4 defers Q14/Q17 and resume brief to other tickets "for convenience"; judged below against the union (see Follow-ups).

## 2. Per-question tables and picks
Weights sum to 1.0 per table.

### Q1 Pack identity
| Option | Pros | Cons | W |
|---|---|---|---|
| A content hash of canonical manifest (kind, summary, sorted file name+size+sha256) | Matches clean-room dedupe and spec "content-addressed snapshot"; idempotent retries free; verify-on-show | Duplicate authorship needs Q6 handling | 0.65 |
| B random ctx_ id (orig) | No first-author question | Retries duplicate; contradicts clean-room (wins conflicts) | 0.10 |
| C random id + stored hash | Both props | Extra field; two identities; dedupe not real | 0.25 |
Pick A. Clean-room wins and spec says content-addressed. File-less packs keep today's formula (X2). Hash sha256, canonical manifest encoding = sorted-key JSON; exact bytes are an implementer detail.

### Q6 Dedupe attribution (needs Q1)
| Option | Pros | Cons | W |
|---|---|---|---|
| A first author only (current) | Zero change | Silent mis-attribution; second author's "last pack" lost | 0.10 |
| B same id, append author to a creators list, audit entry per create | Honest attribution, cheap, one stored copy | One list field | 0.50 |
| C one row per (author, content), bytes shared | Per-author rows | Two ids or row-per-author breaks "id = content"; more state | 0.15 |
| B + per-session last-pack pointer set on every create including dedupe hits | B plus fork-by-alias and resume stay correct for the second author | Same field cost as B | 0.25 -> merged into B |
Pick B including the per-session pointer (a dedupe hit counts as a create for that session). Reason: fixes the attribution defect without breaking "id = content". Not owner-judgement.

### Q8 Which pack a session "owns"
| Option | Pros | Cons | W |
|---|---|---|---|
| A last pack created (incl. dedupe hit per Q6) | Orig parity; predictable | None serious | 0.70 |
| B also last forked/received | Warm start | Changes "latest" meaning on every handoff | 0.10 |
| C explicit --set-current | Explicit | New flag, easy to forget, breaks orig alias-fork | 0.20 |
Pick A. Reason: orig F7 and the union; B/C are invented features.

### Q2 Where bytes live
| Option | Pros | Cons | W |
|---|---|---|---|
| A manifest + summary in store; files at `<root>/context-packs/<id>/` 0400 (dir 0700) | Orig layout; cheap show/list; spec allows | Summary not on disk | 0.60 |
| B summary also a file | Fully self-contained dir | Two sources of truth to verify | 0.15 |
| C summary-only first, files later | Smaller slice | C3/C4 stay partial: fails parity | 0.25 -> rejected (parity) |
Pick A. Show re-verifies manifest hashes against files (extends today's hash check).

### Q5 Approved path policy for sources
| Option | Pros | Cons | W |
|---|---|---|---|
| A any regular readable file, no symlink follow | Orig parity | Lets an agent publish any file (keys) to other sessions; spec says "approved local path policy" | 0.15 |
| B approved roots only: attested session's project worktree/cwd tree, bus `artifacts/`, explicit operator allowlist; no symlink follow; identity recheck | Meets spec :975/:983 | Config surface for the allowlist | 0.60 |
| C B + daemon-side enforcement in managed mode | Policy lives in the trusted process | Only differs from B if the daemon does not read (see Q9) | 0.25 -> folded in by Q9=B |
Pick B, enforced by whoever reads the file (the daemon in managed mode, per Q9). Reason: spec binding. OWNER-JUDGEMENT only for the allowlist contents (default: worktree tree + artifacts; extras via operator config).

### Q9 Who reads source files (depends Q5, X1)
| Option | Pros | Cons | W |
|---|---|---|---|
| A client reads, streams bytes to daemon | Daemon never touches caller paths | 64 KiB frame cap forces a chunked upload protocol; policy enforced by the less trusted side | 0.20 |
| B daemon reads paths itself under Q5 policy (approved root derived from the attested session) | No byte relay; policy and snapshot (O_NOFOLLOW, fstat, stream-hash) in one trusted place; works for relay and excludedCommands callers; standalone is the same code in-process | Daemon needs read access to caller's tree (same UID, unsandboxed by design); path views must match | 0.55 |
| C two-step staged bytes, packs reference staged ids only | Matches spec "staged content" literally | Needs chunked upload (X1); extra round trip | 0.25 |
Pick B. Deciding reason: frame cap (X1) plus trusted-side policy; spec accepts "content-addressed snapshot", so staged content is not mandatory. Path-view mismatch risk goes to follow-up F-A. Same-UID only (spec :1024).

### Q10 stage-artifact shape
| Option | Pros | Cons | W |
|---|---|---|---|
| A content-addressed `artifacts/<sha256>` 0400, idempotent; body bounded by frame cap | Immutable, dedupes, matches C1 "adapt" | New dir needs Q12; orphan cleanup | 0.55 |
| B orig timestamped 0600 file | Orig parity | Mutable, not coherent per spec | 0.15 |
| C keep alias of small text context | Zero work | Leaves C1 partial: fails parity | 0.30 -> rejected |
Pick A. A pack may reference a staged artifact by id as a source (it is under the approved `artifacts/` root) and is still copied independently (A8).

### Q3 Snapshot mechanism (A8 fixes independent 0400)
| Option | Pros | Cons | W |
|---|---|---|---|
| A O_NOFOLLOW open, fstat identity, stream sha256 while copying into temp dir | Spec stale-path/symlink scenario; coherent | Slightly more code | 0.70 |
| B copy then hash | Simple | TOCTOU the spec forbids | 0.05 |
| C reflink where available else A | Fast on big files | FS-dependent; caps make it unneeded | 0.25 |
Pick A. Re-stat after copy; any identity change fails the whole create. Source mode never touched.

### Q4 Size and count limits
| Option | Pros | Cons | W |
|---|---|---|---|
| A summary 8192 only | Parity with orig | Unbounded disk; spec says validate sizes | 0.10 |
| B per-file, per-pack, file-count caps as named constants; exceed = whole create fails | Spec :983 "validate sizes"; no partial state | Numbers are a judgement | 0.70 |
| C per-pack only | Simpler | One huge file fills the pack | 0.20 |
Pick B. Defaults proposed: 16 files, 1 MiB per file, 8 MiB per pack (frame cap no longer binds under Q9=B). Truncation rejected (spec: no partial pack). OWNER-JUDGEMENT on the numbers; the existence of caps is spec-driven.

### Q11 Publication order and orphans
| Option | Pros | Cons | W |
|---|---|---|---|
| A write `.tmp-<rand>/`, fsync, rename, then store insert; sweep stale temps | Spec :1021-1023 order; orphans powerless | Needs a sweep | 0.65 |
| B pending row then flip ready | Visible lifecycle | Extra state; readers must filter | 0.15 |
| C rename inside txn, no sweep | Simple | Orphan dirs accumulate | 0.20 |
Pick A; sweep runs at daemon start and opportunistically before create (no dependency on the unbuilt daemon-sweep ticket).

### Q12 Root validator
| Option | Pros | Cons | W |
|---|---|---|---|
| A allow `context-packs`, `artifacts` (+ `.tmp-*`) with recursive mode check (dirs 0700, files 0400) | One root = one state; single writer | Validator grows | 0.85 |
| B packs outside root | Simple validator | Breaks managed single-writer and "foreign state" model | 0.15 |
Pick A. Required change to storage.ts:111-133 or the pack dir is rejected as foreign state.

### Q7 --fork grammar (union; clean-room has no grammar)
| Option | Pros | Cons | W |
|---|---|---|---|
| A full orig: pack id, @alias, session id, checkpoint | Union parity | Checkpoint pseudo-pack is not a stored pack | 0.30 |
| B pack id + @alias only | Inventory C5 wording | Drops orig session-id and checkpoint features | 0.15 |
| C A, with the checkpoint result labelled `checkpoint` (no files, not storable as a pack id) and only when the leader checkpoint is non-empty | Parity, honest labelling; X3 shows it is cheap | Label convention to define | 0.55 |
Pick C. Resolution order alias -> that session's last pack -> newest pack by that creator -> checkpoint. Reason: parity with union. Not owner-judgement.

### Q13 Fork effect on messages
| Option | Pros | Cons | W |
|---|---|---|---|
| A attach pack id as a reference only | Spec "reference, not inline" | Receiver must call show to get paths | 0.25 |
| B orig: also merge pack file paths into message artifacts | Orig parity | Bypasses visibility check; copies paths | 0.10 |
| C A + receiver view exposes pack file paths only after current scope/visibility re-check | Spec "reads use current scope"; receiver still gets paths | Extra check on read | 0.65 |
Pick C. Idempotency key includes the (content) pack id. Reason: clean-room spec wins over orig.

### Q14 Handoff-task fork (semantics only)
| Option | Pros | Cons | W |
|---|---|---|---|
| A task's bound pack travels with claim; --fork replaces it | Spec "bounded Context Pack reference"; one pack | Replacing loses the original | 0.30 |
| B always forward, --fork adds second ref (list) | Nothing lost | Unbounded list contradicts "bounded" | 0.15 |
| C A + receiver visibility check; failure fails the whole handoff, owner unchanged | Spec atomic failure :1064 | Same as A plus check | 0.55 |
Pick C (A plus the atomic check). Mechanics of the handoff transaction stay with the handoff ticket.

### Q15 Stopped-resume (depends Q8)
| Option | Pros | Cons | W |
|---|---|---|---|
| A port full resume_brief now | Full orig parity | Needs worktrees/mail/tasks that do not exist in clean-room yet; steals the tombstone ticket's scope | 0.10 |
| B this ticket owns pack rebind and the pack field of the brief; rest of brief (open tasks, worktrees, mail counts) is assigned to the tombstone/resume work as required content | Spec :709-713 "rebind together"; no duplicated scope; nothing dropped | Needs a named follow-up | 0.70 |
| C defer all, only store pointer | Minimal | Leaves C8 unowned | 0.20 |
Pick B. On re-register of a stopped alias within 24h: copy the session's last-pack pointer, return the pack summary; lookup failure degrades to null (orig). Q15a: pack persists, pointer follows the slot (i). Reason: slot expiry must not delete shared content; retention is Q16.

### Q16 Retention and GC
| Option | Pros | Cons | W |
|---|---|---|---|
| A never delete (orig) | Parity; safe; caps + dedupe bound growth | Disk grows slowly | 0.55 |
| B human-scoped GC of unreferenced packs after N days (like worktree gc) | Bounded disk | New feature beyond orig; reference tracking | 0.35 |
| C LRU eviction | Automatic | Surprising deletion of referenced packs | 0.10 |
Pick A for now; GC ships with the daemon-sweep ticket as human-scoped, off in managed v1 (07). OWNER-JUDGEMENT (priority).

### Q17 Review dispatch (detail)
Pick B: filter drops a pack when the implementer is in the pack's creators list (Q6); `CLAIM:` label and `REQUEST_PACK:` per slice stay C10 "adopt". Alternative A (key on first author) is wrong under Q6=B. Conservative direction (drops more) is safe. Implementation belongs to the review-dispatch slice.

### Round 3
- Q18: sha256; caps per Q4; constants in one module. Canonical encoding as in Q1.
- Q19 list filters: pick orig `--limit`, `--project` (union parity); `--creator`/`--name` rejected as unrequested features (weights 0.75 / 0.25).
- Q20 name: optional display label, not part of the hash (so same bytes dedupe regardless of label; first label wins). Orig required it, but the id no longer needs it. Files keep slugged basenames [A-Za-z0-9._-]{1,64}; slug collisions fail the whole create. OWNER-JUDGEMENT (taste): alternative is required as in orig.

## 3. Answer draft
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

## 4. Map gist
- [Decide file-backed context packs](issues/21-file-backed-context-packs.md): content-hash ids with creators list and per-session last-pack pointer; daemon-read 0400 independent copies under approved roots with caps and temp-dir-then-rename publish; --fork (id/@alias/session/checkpoint) as a reference with receiver-side visibility check; pack rebind on stopped-resume; no GC yet.

## 5. Glossary
- Update (not new): Context Pack is an immutable snapshot (summary plus zero or more read-only copies), not a live view.
- **Staged Artifact**: a read-only, content-addressed file placed in the bus's private area so it can be referenced or snapshotted later. _Avoid_: stage file, artifact (unqualified).
- **Pack Fork**: attaching an existing Context Pack to a new message or handoff as a reference. _Avoid_: fork (clashes with git fork and session fork), copy pack.
Skip Pack Manifest and Pack File: implementation detail.

## 6. Decision records
None required. Content-addressed ids and daemon-read are reversible within the checkpoint and follow spec text; Q6 attribution is not surprising once stated. (If the owner overrides Q9 to B->C, a record would be warranted because it changes the wire protocol.)

## 7. Follow-ups
New tickets
- F-A. "Verify path views across the sandbox boundary": does the path a sandboxed harness reports (cwd, worktree) resolve to the same file for the unsandboxed daemon on pinned Linux and macOS? Blocked by: none (agy part blocked by 17).
- F-B. "Define resume-brief content in the tombstone/resume ticket": brief must include latest pack, open tasks, worktrees, migrated mail counts, with pack rebind per Q15. Blocked by: this ticket, tombstone/resume decision.
- F-C. "Decide pack and staged-artifact GC": human-scoped, off in managed v1, how references (tasks, messages, stopped slots) are counted. Blocked by: daemon-sweep ticket.
- F-D. "Approved-root allowlist configuration": where the operator allowlist lives and who may edit it (human-only per spec trust rules). Blocked by: none.
Fog (Not yet specified)
- Pack and staged-artifact numeric caps final values after real usage.
- Exact `checkpoint` label and display convention for the --fork fallback.
Ruled out of scope (with why)
- MCP exposure of context verbs: issue 20 owns the tool surface; this ticket only fixes semantics.
- Web console pack views: separate console-scope ticket.
- Handoff transaction mechanics and review-dispatch implementation: stay with their slices, but their pack semantics are fixed here (Q14, Q17); not dropped from the destination.
- Reflink copy, `--creator`/`--name` list filters, `--set-current`: unrequested by any source in the union.
