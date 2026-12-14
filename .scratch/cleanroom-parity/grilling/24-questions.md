# Grilling questions: 24 Decide skill-manager parity scope

Drafting half only. No pick, no weights. Paths relative to repo root unless prefixed `.scratch/cleanroom-parity/` (= SCR).

## 1. Facts (looked up)

F1. Clean-room skill-manager = 81-line single-file local installer. Catalog `{version:1, source:"SKILL.md", digest, target}`; verbs `plan` and `install PLAN_ID approve-write [replace]`; private dir required; dirLock; 64 KiB source cap; temp-file `wx` 0600 + hash recheck of source/catalog/dest + atomic `renameSync`; stage cleanup warning on stderr. `cleanroom/bin/skill-manager.ts:12-77`. Deliberate non-goal: "No network, arbitrary source commands, archives, package discovery, plugin installation or implicit user writes" `cleanroom/CLI.md:65`; RELEASE lists multi-target rollback, network/archive acquisition, marketplace detection, plugin installation as open acceptance work `cleanroom/RELEASE.md:39`.
F2. The clean-room SPEC is wider than its impl. "Skill distribution" has 3 requirements: declarative catalog (source, exact version/digest, targets; opt-in project discovery; linked/package-owned copies read-only; invalid catalog inert), bounded approved acquisition (preview + approval before network/subprocess, code-owned allowlist, provenance, safe archives, limits; unsupported full plugins / missing exact marketplace version fail, no refresh), conflict-safe install and rollback (separate confirm for write and replace, hash recheck before rename, swap failure restores previous content and reports primary + cleanup failure). `cleanroom/Agent-Bus-TypeScript-SPEC.md:1404-1431`. Inventory: spec scenarios exist but impl partial: K7 present, K8 partial (adopt), K1-K6, K9 pending this ticket `research/union-feature-inventory.md:318-332`.
F3. Orig (Python, ~2554 lines): catalog dir of JSON definitions (strict, dup-key rejecting, source kinds local/git/npm/skills-cli/marketplace, `target_sources`, `install_mode`, provenance) `src/agent_bus/skill_manager/catalog.py:12-60`; CLI `--catalog`, `--project`, `--validate-catalog`, requires TTY, else exit 2 `cli.py:18-47`; curses TUI `ui.py`; sources.py 480, commands.py 431, targets.py 457, manager.py 368, state.py 235 (private per-user manifest of managed installs, distinguishes update from local edit).
F4. Port is a near line-by-line copy of orig (sources.ts, commands.ts, manager.ts, targets.ts, state.ts, ui.ts, catalog.ts). Divergences only: no process-group kill on timeout, successful-child stderr leaks to terminal, stdin pipe not /dev/null, TUI resize/Ctrl-C/first-byte read, install root dir mode lost. `SCR/research/skill-manager-diff.md`, `SCR/issues/09-skill-manager-diff.md`. Fixing port bugs is out of scope (01 Q16), but they are requirements-by-contrast: orig behaviour (pgroup kill, stdin /dev/null, 1 MiB combined cap) is the target.
F5. Clean-room coverage matrix (diff doc): present/partial = plan+approve token, pre-rename recheck, empty child env and stderr ignored in extensions host (`cleanroom/bin/extensions.ts:141,173`, a different tool), atomic rename. Absent = all source kinds, network confirm preview, argv allowlist, tar extraction, per-harness targets/discovery, state store, TUI, backup/rollback of previous file, symlink-tree walk, subpath.
F6. Per-harness targets (orig == port): agy `~/.gemini/config/skills` + `~/.gemini/antigravity/skills`; claude `~/.claude/skills`; pi `~/.pi/agent/skills` + `~/.agents/skills`; opencode `~/.config/opencode/skills` + `~/.agents/skills` + read-only `~/.claude/skills`; project `.agents`/`.claude` roots under home. `SCR/research/skill-manager-diff.md` (targets rows).
F7. Real catalog exists: ~27 JSON definitions in `skill-definitions/` (mirrored at `~/.local/lib/agent-bus/skill-definitions/`), e.g. wayfinder.json (source github mattpocock/skills pinned). Includes `ecc-rust-reviewer-plugin.json` (full-plugin case) and `agent-bus.json`.
F8. Related orig feature outside skill_manager: `status` skill drift (`find_skill_drift`, digest compare of installed agent-bus SKILL.md copies) `src/agent_bus/watch.py:36-60,210,310`; inventory N2 absent/adopt (default), tracked in monitor/status area, not here.
F9. Rules from 01: parity = union (orig, port, clean-room impl, clean-room spec) minus schema compat; features not codes/JSON shapes; clean-room wins conflicts except P5/P6/P7/P9 (none touch skill-manager); zod kept, core zod-only; Ink TUI in a separate package under `cleanroom/packages/` (existing: agy claude handoff-kit opencode pi web), no JSX; Q14 proof = inventory row + scenario test per adopted row, both modes; A5 rejects Python/polyglot; Windows out. `SCR/issues/01-charting-decisions.md`.
F10. Mode relevance: skill-manager has no bus Session and no daemon (spec F2, GLOSSARY). "Both modes" (standalone/managed) therefore does not apply meaningfully; no DB, socket or root used. Network is the sole exception and is confirmation-gated (GLOSSARY:7-8).
F11. Sandbox: claude seatbelt blocks unix sockets by default (04), irrelevant here, but git/npm subprocess and network egress under sandboxed callers will be blocked; the manager is a human-run CLI, not a relay tool (12 pins MCP/hooks relay for bus ops only).
F12. Existing tooling coupling: clean-room spec/CLI keep catalog single-file with `target` a bare filename `[A-Za-z0-9_-]{1,48}.md` in the catalog dir (the destination IS beside the catalog, not a harness dir) `skill-manager.ts:15-17,30-33`. Orig catalog is a directory of definitions and destinations are harness skill dirs. These two data models are incompatible, not mergeable.

Term check: GLOSSARY "Skill-Distribution Harness" covers it; "Harness" is overloaded (the catalog `targets` are Harnesses; orig also uses "target" for harness name and for destination dir; clean-room `target` = filename). See section 4.

## 2. Design tree

### Round 1 (answerable now)

Q1. Overall ambition: what is the target shape of the clean-room skill-manager?
- A. Stay single-file local (ratify F1 as deliberate); only close spec/impl gaps that fit it (rollback of previous file, K8). Matches CLI.md/RELEASE.md as written; leaves spec requirements 1-2 unmet (spec amended down per 01 Q15). Cheapest. Orig/port users lose git/npm/marketplace/multi-harness.
- B. Local multi-target: directory catalog, per-harness targets, discovery, state store, TUI, rollback; no network sources. Closes K1,K3,K6,K9,K2; still no acquisition. Moderate; covers offline use; spec requirement 2 still partly unmet.
- C. Full orig-feature parity: all source kinds, confirmation, discovery, state, TUI, rollback, process-group kill. Largest (orig ~2.5k lines); matches union rule literally and the spec; adds network-capable code and a tar parser to a zod-only core.
- D. Staged: define the full target (C) in the plan but slice into checkpoints where a local core ships first (A/B) and acquisition is a later gated checkpoint. Ordering/slicing is ticket 25's domain; here only the end-state must be fixed.
Dependencies: A closes Q2-Q9 as moot (record non-goals). B closes Q2, Q3-Q5 (acquisition) as moot. C/D open all rounds.

Q2. Data model: how reconcile F12 (single-file catalog vs orig definition directory)?
- A. Replace clean-room catalog with the orig definition schema (id,name,source{kind},targets,target_sources,install_mode,provenance); destinations from targets. Schema compat is explicitly not required, but definitions are the user's real data (F7); lets existing `skill-definitions/` load unchanged.
- B. Keep the clean-room catalog as the minimal form and add a second "definition" form for multi-target; two loaders. More code, two formats to document.
- C. Superset: single-file catalog becomes one `local` source kind with digest pin inside the orig schema (digest field optional in orig for local, required in clean-room). One loader; need to decide whether digest pin is mandatory for local.
- D. Keep clean-room only; do not read orig definitions (existing 27 definitions unusable).
Applies if Q1 != A.

Q3. (if Q1 in C/D) Which source kinds? (multi-select; each independently adopt / adapt / reject)
- local path (+subpath, symlink/size/file-count refusal). Cheap; already partial.
- git https by full SHA (init/fetch/checkout, no redirects, `GIT_ALLOW_PROTOCOL`). Needs git on PATH, subprocess supervision.
- npm pack + tar subpath extraction (caps 10000 entries/1000 files/25 MiB). Hand-parsed tar or a library; largest attack surface; P25 typeflag-7 leniency exists in orig.
- skills-cli (run `skills add` in staged HOME, digest pin). Executes a third-party tool.
- marketplace (claude-code cache/checkout, antigravity plugin dir, version match, symlink refusal, full-plugin = unsupported/detect-only). Local reads only; no network by itself. Spec requires full-plugin to fail without installer (F2).
Cost/risk differs sharply: marketplace+local are offline; git/npm/skills-cli need Q4-Q5.

Q4. (if any network/subprocess kind adopted) Confirmation model.
- A. Orig/spec model: preview of exact argv, cwd, env, network yes/no; decline aborts; before every source operation. Matches F2 and orig `commands.py:288-311,395-431`.
- B. Clean-room token style: `plan` shows operations, `install PLAN_ID approve-write` also authorizes them (no separate prompt, scriptable, non-interactive). Fits existing verbs; spec says "preview and obtain user approval before source operation" which this satisfies only if plan runs before acquisition (acquisition currently occurs in plan in orig since digest needed). Ordering problem: digest of fetched content is unknown until fetched.
- C. Two-phase: approve acquisition (token), then approve write (second token) after seeing content diff. Most conservative; two round trips.
Interaction: if Q8 = no TUI, A needs a non-TUI prompt (tty line read) or flags.

Q5. (if subprocess kinds adopted) Subprocess supervision requirements (all derive from F4 contrast).
- A. Adopt orig behaviour: new session + process-group SIGTERM then SIGKILL on timeout/overflow, stdin /dev/null, stderr captured, combined 1 MiB cap, child env = exe dir + node/git dirs + defpath, `LANG=C`, absolute-PATH-only lookup. Matches orig; most complete; ~150 lines.
- B. Reuse the extensions host child-launcher pattern (`extensions.ts`: empty env, stderr ignored, SIGKILL child only) adjusted to add group kill. Less code, but needs PATH for git/npm so empty env is insufficient.
- C. Port behaviour (execFileSync, direct-child kill) as-is. Known defects F4 would be re-introduced; contradicts 01 safety rule "stop promptly".
Note A matches 01 Q11 "stop promptly" and covers orig/port gap; C is listed for completeness as the literal port.

Q6. Harness targets and discovery (if Q1 != A).
- A. Full: per-harness dirs F6 + installation discovery (plugin caches, agy plugin glob, claude cache/marketplace glob, npm package dirs, realpath dedup prefer writable) + project discovery opt-in; linked/package-owned read-only. Matches orig/spec.
- B. Static per-harness dirs only (F6), no discovery globbing, read-only set for opencode `~/.claude/skills`. Fewer filesystem walks; loses package-owned detection (spec: package-owned copies read-only).
- C. Operator-supplied target paths in the catalog (as clean-room does today), no harness knowledge in the manager. Smallest; harness layout knowledge stays outside, but every definition repeats paths.
Open: whether project discovery stays `--project [path]` opt-in (spec says opt-in, so only the CLI shape is free).

Q7. State store (K9) and "update vs local edit" detection.
- A. Adopt orig `state.py` (private per-user manifest, content hash gates silent replace, no-clobber of local edits). Required for multi-target update/current/read-only planning.
- B. No store; derive from destination hash vs plan (clean-room today: `replace` flag required to overwrite any differing file). Simpler; cannot tell "managed old version" from "local edit", so every update needs `replace`.
- C. Store minimal (path -> last installed hash) as a sidecar in the destination dir instead of a per-user file. Differs from orig location; fewer global files.

Q8. Interactive selection UI (K2).
- A. None: non-interactive verbs only (plan/install/--validate-catalog); orig TUI dropped as a feature with a decision record. Cheap; loses interactive selection that orig/port have. Union rule requires an explicit reject record (like A6).
- B. Ink view in `cleanroom/packages/` reusing Q13 TUI package conventions (selector, plan screen, results, j/k/space/enter/y/n, q/ESC); no JSX. Adds ink dependency to a separate package only; resize/Ctrl-C behaviours are free from Ink.
- C. Minimal tty prompt (numbered list + y/n, no full-screen). Covers confirm flow (Q4-A) without a TUI package.
Dependency: if ticket 22 settles one shared Ink TUI package, B means a new view there.

Q9. Install atomicity and rollback (K8; spec requirement 3 scenario "Swap fails").
- A. Orig: stage tree + backup of previous + atomic rename, restore on failure, hash recheck, backup-cleanup warning; directory-skill capable.
- B. Current clean-room file swap only (rename is atomic; original untouched on failure, so rollback is vacuous for a single file) and spec wording amended to match.
- C. A plus keeping orig mode/mtime of source root (fixes port loss F4) or not (port-equivalent 0700 root).
Applies to multi-file skills only if Q3 includes directory sources (local dir/git/npm); with single-file sources B suffices.

### Round 2 (depends on Round 1)

Q10. (if Q1 = D) Slicing granularity: which part is checkpoint 1 vs deferred.
- A. Local+rollback+state first, acquisition later. B. Marketplace/local discovery offline first, then git, then npm/skills-cli. C. Everything in one change. (Ordering belongs to 25; this records dependency only.)

Q11. (if Q3 includes npm/git) Archive and size limits: adopt orig numbers (10000 entries, 1000 files, 25 MiB, 1 MiB output, 64 KiB catalog? orig 1 MiB definition) or tighten to clean-room norms (64 KiB per file as today).
- A. Orig numbers. B. Clean-room (smaller) caps with a recorded delta. C. Configurable constants. Tar parsing: hand-parse (as port) vs a vetted library (needs 01 Q9 zod-only/dependency check) vs delegate to system `tar` (extra subprocess, argv allowlist).

Q12. (if Q2 = A/C) Validation strictness: orig rejects duplicate keys, unknown fields, unpinned sources (git ref must be commit SHA, npm exact version); spec says "unpinned source" fails. Adopt all, or allow looser pins (tags) with warning. Zod `strictObject` handles unknown fields; duplicate-key detection needs a custom JSON parser step.

Q13. (if Q1 != A) Mode applicability: A. Skill-manager stays out of managed/standalone mode matrix (no Session, no root). B. Add it to the command-by-mode matrix as "N/A" row only. C. Run only via unsandboxed human CLI and state that sandboxed callers get no route (consistent with 12). Mostly documentation; confirm F10 interpretation of 01 Q4/Q14 ("scenario test in both modes" does not apply).

Q14. Proof (Q14 of 01): scenario tests per adopted row; network kinds tested against local git repo / local npm tarball fixtures and fault injection (timeout pgroup kill, overflow, hostile tar) vs a recorded fixture only. Options: A. Hermetic fixtures only (file:// ... but git is https-only so need a local https stub or an injected transport seam); B. Allow a test-only transport override; C. Live smoke on one machine. (Open if network kinds adopted.)

### Round 3

Q15. (if Q8 = A or C) Does `--validate-catalog` (orig non-TTY check) survive as a verb? Options: keep as `validate`; fold into `plan`; drop.
Q16. Skill drift in `status` (F8): confirm it stays with monitor/status ticket rather than this one (A: stay there; B: pull here as read-only "doctor" verb).

## 3. Cross-question dependencies
- Q1=A closes Q2-Q7, Q9-Q16 (record non-goals; amend spec requirements 1-2 per 01 Q15).
- Q1=B closes Q3-Q5, Q11, Q14 (no acquisition).
- Q4 and Q8 interact (confirm channel). Q5/Q11/Q14 exist only if Q3 selects git/npm/skills-cli.
- Q2 gates Q6, Q7, Q12.

## 4. Glossary conflicts / proposed terms (proposals only)
- "target": orig = harness name and also destination skill dir; clean-room catalog `target` = destination filename (`skill-manager.ts:15-17`). Propose: Harness target (which Harness), Install destination (path), and rename clean-room field if Q2 != D.
- "catalog": orig = directory of definitions; clean-room = single JSON file. GLOSSARY says "data-only JSON definitions": propose Skill Definition (one JSON) vs Catalog (the set).
- "source": five kinds vs one local file; propose Source Kind term if Q3 expands.
- "plan": clean-room `plan` = digest id; orig plan = per-target action list (install/update/read-only/current/unsupported). Propose Install Plan with id.
- "Managed" in this ticket means managed install state (state.py), colliding with Managed Daemon/managed mode: propose Managed Install (skill record) vs Managed Mode (bus).
- Existing GLOSSARY line stays valid ("never registers a Session; network only after confirmation").

## 5. Possibly out of scope for the destination
- Fixing port skill-manager defects (F4): 01 Q16; use as requirements only.
- find_skill_drift in `status` (F8): belongs to monitor/status area, not skill-manager.
- Web/curses pixel parity of the TUI (A6 rejected); Ink view only if Q8=B.
- Windows paths for harness dirs (excluded); macOS dev only.
- Rollout/cutover of existing `skill-definitions/` users (01 Q17).
- Slicing and order of any chosen scope (ticket 25).
