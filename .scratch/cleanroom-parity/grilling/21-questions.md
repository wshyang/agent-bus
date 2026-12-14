# 21 Questions: file-backed context packs
Drafting half only. No picks, no weights. Ticket: issues/21-file-backed-context-packs.md.

## 1. Facts
F1. Orig pack = DB row + dir `<root>/context-packs/<ctx_id>/` (0700), files copied/linked in at 0400; summary <=8192 UTF-8 bytes, non-empty; name slugged to [A-Za-z0-9._-]{1,64} (src/agent_bus/context_packs.py:22-29,64-155; paths.py:68; __init__.py:7).
F2. Orig dedupe: none. Every create mints a fresh `ctx_` id (context_packs.py:90). Dedupe is clean-room only: id = hash(kind+"\n"+body); a second author with the same body is silently attributed to the first (cleanroom/src/service.ts:283-295; assets/cleanroom-parity-review.md:17; inventory C7).
F3. Orig snapshot: files inside bus root are HARDLINKED then chmod 0400 (chmods the shared inode), external files copy2'd (context_packs.py:32-50). Spec and 01 A8 reject this: independent copy, original mode untouched, published pack never changes (spec :975-979, gaps asset "Context Pack snapshot").
F4. Orig artifact check = exists and is regular file after resolve; no approved-root policy, no symlink-identity recheck, no per-file or total size cap (firewall.py:227-239). Spec requires approved-root path policy, symlink/identity-change failure with no partial state, and "validate paths, manifest, sizes and hashes" (spec :975,:983,:1020-1023). Clean-room has no stage file today.
F5. Orig `stage-artifact` writes bytes to `<root>/artifacts/<ms>_<slug>` at 0600 O_EXCL (firewall.py:326-335). Spec: Context Packs accept "coherent immutable staged content or a content-addressed snapshot" (spec :1020).
F6. Orig `--fork` accepts pack id (`ctx_`), `@alias`, or session id; resolution order: alias -> session's `last_context_pack_id` -> newest pack by that creator -> leader checkpoint synthesized as `ckpt:<proj>` -> raw id (context_packs.py:184-259). Forking merges the pack's artifact paths into the message artifacts and records `fork: pack_id` in the idempotency hash (messaging.py:1312-1338,1591-1620,2440-2445,2653). Wired on send, post, fanout, handoff-task (cli.py:335,356,402,424).
F7. Orig `sessions.last_context_pack_id` is set only on create by the creator (context_packs.py:137-141).
F8. Orig stopped-resume: re-registering an alias held by a `stopped` session copies `last_context_pack_id` and returns `resume_brief{latest_context_pack, open_tasks, active_worktrees, migrated mail counts}`, audit `session.resumed_slot` (messaging.py:332-372,505-550). Pack lookup failure degrades to null.
F9. Clean-room current: `context.create`/`stage-artifact` are one alias of an 8192B body stored in JSON state; `show` re-verifies hash; `list` returns ids only; commands take only `body` (service.ts:283-302; commands.ts:45-48). Send/reply/post accept an `artifact` text field (commands.ts:20-22). No `--fork`, name, files, project filter.
F10. Clean-room stopped state exists (`stopped` timestamp, 24h window `domain.ts:298`, `service.ts:328`) but no resume brief or pack rebind. Spec: resumption "valid work and context references rebind together" (spec :709-713). Inventory C8 absent.
F11. Handoff spec: transfer claim, worktree, leases and "bounded Context Pack reference"; "transfer unapproved artifacts" is forbidden; failure leaves owner and pointers unchanged (spec :1058-1064; inventory S20).
F12. Review dispatch: drop implementer-created packs, label `CLAIM:`, `REQUEST_PACK:` on every slice (inventory C10; GLOSSARY.md:87). Clean-room carries request ref only (work.ts:340-345).
F13. Clean-room root validation rejects any entry not in {marker, store*, bus.sock, hints} as "foreign state" and requires private mode on the rest (storage.ts:111-133). A packs directory needs an allowlist/validator change.
F14. Atomic publish: single transaction today (service.ts:622, inventory C9); spec "publish complete private bytes before any ready DB reference; staged orphans grant no authority" (spec :1021-1023).
F15. Managed mode: only the unsandboxed daemon writes the root; sandboxed callers reach it via MCP/hooks relay or excludedCommands CLI (issue 12 Answer Q1,Q3). Standalone: CLI writes the root directly. Standalone and managed roots are separate.
F16. GLOSSARY Context Pack: "bundle of repository facts, decisions, and linked local artifacts" (GLOSSARY.md:66). Inventory C3,C4,C5,C6,C9,C10 are already `adopt/adapt`; only C7 (dedupe attribution) and C8 (stopped-resume) are pending here.
F17. 01 A8 already settled: independent copy, 0400, plus --fork. Not reopened below.

## 2. Design tree

### Round 1 (answerable now)

Q1. Pack identity: how is a pack id formed?
- A. Content hash of canonical manifest (summary + file names + file hashes). Same content = same pack (matches clean-room dedupe and spec "content-addressed snapshot"). Idempotent retries free; identical packs share one dir.
- B. Random `ctx_` id per create (orig). No dedupe, no first-author question; retries create duplicates unless idempotency keys are used.
- C. Random id plus a stored content hash used only to detect/report duplicates. Both properties, extra field.

Q2. Where do bytes live and what does the DB hold?
- A. DB row = metadata + manifest (names, sizes, sha256, summary); files in `<root>/context-packs/<id>/` at 0400 (orig layout; summary stays in DB).
- B. Summary also written as a file (e.g. summary.txt 0400); DB holds only manifest/ref. Pack is fully self-contained on disk; DB is index.
- C. Keep summary DB-only blob; files optional, added later (smaller first slice, but C3/C4 stay partial).

Q3. Snapshot copy mechanics (A8 fixes "independent, 0400"; this picks the mechanism).
- A. Copy via O_NOFOLLOW open + fstat identity check + stream hash while copying, then rename into a temp dir published atomically (matches spec stale-path scenario).
- B. Plain copy then hash after (simpler; TOCTOU window the spec scenario forbids).
- C. Copy-on-write clone (reflink) where available, else A. Faster for big files; filesystem-dependent, not on pinned Linux by default.

Q4. Size and count limits (orig has none beyond 8192 summary).
- A. Keep 8192 summary only; add nothing (orig parity; unbounded disk use).
- B. Add per-file and per-pack byte caps and file-count cap as named constants (spec says validate "sizes"). Choice of numbers is a follow-up (Q4a).
- C. Per-pack cap only, no per-file cap.
Q4a (if Q4 = B/C): values, and does exceeding fail the whole create (no partial state, spec :983) or truncate? Truncation conflicts with "no partial pack"; list as fixed unless owner says otherwise.

Q5. Approved path policy for source files (orig = any regular file).
- A. Any regular readable file the caller can open, no symlink follow, identity recheck (orig + spec traversal clause only).
- B. Only under approved roots: project worktree/cwd, bus `artifacts/` stage dir, explicit allowlist (spec :975 "approved local path policy").
- C. B plus daemon-side check in managed mode, since the sandboxed caller's path view may differ (see Q9).

Q6. Dedupe rule on duplicate content (only if Q1 = A or C).
- A. Return the existing pack; creator = first author; second author gets same id (current clean-room).
- B. Return existing id and append the second author to an `also_created_by` list; audit entry per create.
- C. Same id for the artifact bytes but one pack row per (author, content); bytes stored once.
- D. No dedupe (Q1 = B makes this moot).
Notes: A can mis-attribute and hides a second author's `last_pack` pointer unless Q8 handles it; B/C cost a schema field; C keeps per-author `last pack` and fork-by-alias correct.

Q7. `--fork` reference grammar and resolution (F6).
- A. Full orig grammar: ctx id, `@alias`, session id, leader-checkpoint fallback.
- B. Pack id and `@alias` only (inventory C5 says "pack or @alias"); no session id, no checkpoint synth.
- C. A plus a checkpoint fallback only when leader checkpoint is non-empty, labelled so it is not mistaken for a real pack (it has no files, id `ckpt:<proj>` is not a stored pack).

Q8. Which pack does a session "own" for alias-fork and resume?
- A. Last pack the session created (orig F7).
- B. Last pack created OR forked/received by the session (broader warm start, but then handoff-by-fork changes attribution of "latest").
- C. Explicit pointer set by `context create --set-current` (or none), no implicit tracking.

### Round 2 (depends on round 1)

Q9. Who reads the source files (depends on Q5 and F15)?
- A. The CLI process reads files and streams bytes to the daemon (managed) or writes directly (standalone). Works for sandboxed callers only if their sandbox allows reading; daemon never touches caller paths.
- B. The daemon reads paths itself (needs Q5 = C check, avoids shipping bytes through the relay, but widens daemon read authority to the caller's paths).
- C. Two-step: caller `stage-artifact` (bytes via socket/MCP) first, then pack references staged ids only; no arbitrary path ever reaches the daemon.
Notes: C matches spec "coherent immutable staged content" and issue 12 MCP route; costs an extra round trip and means `--files/--artifact` take staged ids or the CLI auto-stages.

Q10. `stage-artifact` shape (if Q9 = C or A with staging).
- A. Content-addressed staged object under `<root>/artifacts/<sha256>` 0400; staging is idempotent.
- B. Orig timestamped private file (0600) then copied into pack at create.
- C. No staging area; clean-room keeps stage-artifact as an alias of a small text context (current).

Q11. Publication order and orphan cleanup (F14).
- A. Write to `context-packs/.tmp-<rand>/`, fsync, rename to final, then DB insert in one transaction; sweep orphan temp dirs at daemon/sweep start. Orphans carry no authority.
- B. DB insert with `pending` state first, flip to `ready` after rename; readers only see ready.
- C. Single transaction with rename inside it (crash between rename and commit leaves orphan dir; same as A but without the sweep spec'd).

Q12. Root validator change (F13).
- A. Add `context-packs` and `artifacts` to the allowlist with recursive mode check (0700 dirs, 0400/0600 files).
- B. Keep packs outside the validated root (e.g. sibling dir); simpler validator, but breaks "one root = one state" and managed single-writer ownership.

Q13. Fork effect on messages (F6; depends on Q7).
- A. Fork attaches pack id as a reference on the message (`context_pack_id`), receiver reads pack via `context show`/MCP; no artifact paths are copied (spec "reference, not inline", F11).
- B. Orig behavior: also merge the pack's artifact paths into the message artifact list.
- C. A, plus receiver-side view exposes pack file paths only after visibility check (scope = project, current authorization re-checked; spec "reads use current scope").
Includes: idempotency hash includes pack id (orig) vs content hash of pack (only differs if Q1 = B).

Q14. Handoff-task fork (F11; depends on Q13).
- A. `--fork` on handoff replaces the task's bound pack; without `--fork` the original task pack travels with the claim.
- B. Handoff always forwards the task's pack; `--fork` adds a second reference (list of packs).
- C. Pack travels only if receiver passes project/visibility check; otherwise handoff fails whole (spec atomic failure).

Q15. Stopped-resume (F8,F10; depends on Q8).
- A. Port orig `resume_brief` fully: latest pack, open tasks, worktrees, mail counts; pack rebinds with alias.
- B. Rebind pack pointer only; brief limited to pack + task refs (worktrees/mail belong to the tombstone/resume ticket).
- C. Defer entirely to the tombstone/resume checkpoint; pack ticket only guarantees `last pack` is stored per session so the later work can rebind.
Sub-question Q15a: does the stopped slot's pack outlive the 24h retention (pack kept, pointer dropped) or follow the slot? Options: (i) pack persists, pointer expires with slot; (ii) pack GC'd with slot; (iii) pack persists indefinitely, no GC.

Q16. Pack retention and GC (not in orig; orig never deletes).
- A. Never delete (orig).
- B. GC packs unreferenced by any live task/message/stopped slot after N days, human-scoped like worktree gc (07 notes gc human-scoped, off in managed v1).
- C. Size-pressure eviction (LRU).

Q17. Review dispatch behavior (F12; C10 already adopt, detail only).
- A. Port: filter implementer packs from reviewer inputs, `CLAIM:` summary label, `REQUEST_PACK:` on each slice.
- B. Same but the filter keys on pack author-set (needs Q6 B/C; with Q6 A the "implementer-created" test is ambiguous when two authors made identical bytes).

### Round 3 (leaf choices)
Q18. (if Q4 = B) numeric caps and constants location. (if Q1 = A) hash algorithm and canonical manifest encoding.
Q19. `context list` filters: `--limit`, `--project` only (orig) vs plus `--creator`, `--name`.
Q20. Name field: required (orig), optional, or dropped.

## 3. Glossary and terms
- Context Pack (GLOSSARY.md:66) says "bundle of facts, decisions, artifacts"; add that a pack is an immutable snapshot (summary + zero or more 0400 copies), not a live view.
- Term clash: "artifact" means (a) staged file under artifacts/, (b) a ref on a message, (c) pack file. Propose **Staged Artifact** (a) and **Pack File** (c).
- Term clash: "fork" here = attach/reference an existing pack (--fork), not git fork, not "session fork" (spec :1671 lumps "session fork" with context). Propose **Pack Fork** or keep `--fork` and add to _Avoid_ for the others.
- Clash: "stopped" (Stopped Slot) vs `stopped` timestamp in code; no change needed.
- Proposal **Pack Manifest** (names, sizes, hashes) if Q1 = A.

## 4. Possibly out of scope
- Resume brief content beyond packs (open tasks, worktrees, mail migration): belongs to tombstones/resume and wave/worktree tickets (inventory rows C8 overlap).
- Review-dispatch filtering (Q17) and handoff-task transfer (Q14) mechanics: belong to swarm/handoff tickets; this ticket owns only the pack reference semantics.
- Pack GC (Q16): daemon sweep ticket; maybe owner-deferred.
- MCP exposure of context verbs: issue 20.
- Web console views of packs: separate "web console scope" ticket.
- Leader-checkpoint fallback inside fork (Q7 C): leader checkpoint is a leader/lease feature.
