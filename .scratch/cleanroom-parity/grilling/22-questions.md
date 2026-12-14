# 22 Decide TUI board views: questions (drafting half; no picks)

## 1. Facts

F1. Orig TUI = `src/agent_bus/tui.py` (677 lines): views `board|artifacts|locks` (`ALLOWED_TUI_VIEWS`, tui.py:24), panes roster/posts/inspector (tui.py:25). Port = `port/src/tui.ts` (1078 lines), 1:1 mirror with raw-mode stdin + ANSI instead of curses (header comment tui.ts:1-15).
F2. Pure core is already split from I/O in orig and port: `load_board_snapshot` (tui.py:40), `BoardAppState` (tui.py:111), `apply_key(state, snapshot, key) -> (state, submission)` (tui.py:155), `render_screen(state, snapshot, w, h) -> exactly h lines of w chars` (tui.py:296), `dump_board_frame` (tui.py:521). Tests drive these without a TTY: `tests/test_board_tui.py:114,170`, `port/tests/test_board_tui.ts:87,138`.
F3. Snapshot contents (tui.py:40-107): roster (sessions), leader/epoch, leases, queues, escalations, swarm summary, board posts (limit 100), worktrees + overlap conflicts, context packs (limit 50), stalls, a merged artifact timeline (post artifacts, packs, swarm-task artifact paths) sorted newest first.
F4. Keys (tui.py:155-290): q/Esc quit; a toggle artifacts; l toggle locks; b board; Tab/Shift-Tab pane; z zoom overview; p member filter; f follow thread; Space expand body; Enter inspector; [ ] step post; j/k/Up/Down, g/G move; c compose post; r reply to selected. Compose: Esc cancel, Enter submit, Backspace, printable chars. Footer hint line lists them (tui.py:372).
F5. Render rules: floor 40x12 else "Terminal too small (WxH; min 40x12)" (tui.py:~303; tests assert it); overview header collapses below 24 rows ("Overview collapsed"); roster width 24..42 (40%); locks view lists Project Master + epoch, worktree overlaps, `[lease]`, `[worktree]` lines.
F6. Compose submission (tui.py:540-578): actor from `detect_identity(allow_human_fallback=True)`; reply -> `reply_message` kind reply; post -> `post_board_message` kind query, normal priority; "subject: body" split if prefix <=60 chars, else first 60 chars. Errors shown in status line. Known port leniency: "TUI compose error scope" (assets/orig-port-findings.md P25), P13 printable check differs.
F7. Live loop (tui.py:581-677): refuses non-TTY with message pointing at `board` / `--dump-frame`; 500 ms timeout; reloads snapshot when SQLite `PRAGMA data_version` changes. Port: Ctrl-C/SIGINT/SIGTERM quit cleanly, split escape sequences not reassembled, SIGWINCH -> resize (tui.ts:1-15, 894-1005; spec line 1647 asks to test chunked input and terminal restoration).
F8. Orig CLI: `board --tui`, `--dump-frame WxH` (cli.py:163 parse), `--view` choices board/artifacts/locks, default board (cli.py:372-374,1142-1150). Dump prints the frame (JSON `{project, frame}` with --json).
F9. Clean-room today: `board --dump-frame`/`--tui` parsed in `cleanroom/bin/bus.ts:160-187`: it runs the `board` command, JSON-stringifies the data, strips control chars (`projectFrame`, common.ts:253), replaces non-printables with "?", chops into WxH rows. Bounds 20-240 x 4-100 (CLI.md:49, `num(w,240,20)`). `--tui` is identical to dump (inventory note 5, line 20). No `--view`. Test only checks length 49*7 and bad dims -> exit 2 (`tests/release.test.ts:85-91`).
F10. Spec (Agent-Bus-TypeScript-SPEC.md): "Translate TUI functionality using a bounded terminal renderer or equivalent; keep deterministic frame output for automation" (:177); "Keep commands, views and functional navigation, deterministic dump frames; test partial/chunked input and terminal restoration. No byte-for-byte curses parity" (:1647); keep `board --tui` and `--dump-frame` "with view surfaces" (:1669); installed-CLI test: valid dims give expected bounded frame, malformed fail distinctly (:461); CLI.md:49 "TUI is a snapshot".
F11. Decided (01): Ink in separate package under `packages/`, no JSX (createElement or htm), core stays zod-only, pixel parity rejected (A6, Q13, Q13b). Note `cleanroom/packages/` already exists but holds host adapters (agy, claude, opencode, pi, handoff-kit, web); no Ink/React dependency anywhere (cleanroom/package.json deps: zod only; devDeps types, prettier, typescript).
F12. Clean-room data available for a board: `board`/`thread`/`inbox` return `messages` with id, at, thread, parent, kind, from, to, priority, subject, `data.untrustedText`, single `artifact` ref, provenance (domain.ts:382-425); board paginated, offset/limit, limit max 20. Read commands exist for `status peers monitor escalations leader.status lease.list swarm.status tasks.list context.list` (commands.ts:83). No worktree list: worktrees refused in both modes (CLI.md:28; ticket 15/18 open/claimed), so an orig-style locks "worktree" section and overlaps have no clean-room source yet. Posts carry one artifact content ref, not a path list.
F13. Clean-room writes need a credentialed profile (`--out`/profile, `call("lead", ...)` in tests); there is no human-fallback identity like orig `detect_identity(allow_human_fallback=True)`. Managed mode: callers use the daemon socket; read commands never reap/ack (inventory N9).
F14. Inventory rows: U1 (adapt), U2 (adopt, frame determinism; pending), U3 reject, U4 compose/reply (pending). Web console (U5-U8) is a separate ticket (read-only; "web console scope").
F15. Ticket 20 (MCP surface) and 25 (slicing) are open/claimed siblings; 25 consumes this answer. Ticket 14 delivery gives push/hint signals a TUI could subscribe to instead of data_version polling.

## 2. Design tree

### Round 1 (answerable now)

Q1. Which views are required?
- A. Orig three: board, artifacts, locks (union of orig+port+spec naming). Locks view limited to leader/epoch + leases until worktrees land.
- B. Orig three plus new clean-room views (e.g. escalations/stalls, swarm tasks, events) mirroring the web console views.
- C. Board + locks only; artifacts folded into the post inspector (clean-room posts have one artifact ref each).
Notes: A matches the only existing contract (`--view` choices in orig and port; spec :1669 "view surfaces"). B adds scope with no source row. C drops a union feature (inventory U1 lists artifacts).

Q2. What does the artifacts view show given clean-room data (F12)?
- A. Timeline of post artifact refs + context packs + swarm-task artifacts (full orig merge); needs `context.list`, `tasks.list` reads, and path-vs-content-ref display decision.
- B. Post artifact refs and context packs only; swarm-task artifacts omitted until ticket 21 (packs) lands.
- C. Whatever ticket 21/15 produce; view renders available sources and shows "none" otherwise (source list left open).
Notes: orig shows file paths; clean-room refs are opaque content ids, so rows show id/name not path (privacy/firewall path policy, inventory C2).

Q3. Which keys are required?
- A. Full orig set (F4) including z zoom, p member filter, f thread follow, g/G, Space expand.
- B. Orig set minus zoom (z); keep filter/follow/expand/inspector/compose.
- C. Minimal: navigation, view toggles (a/l/b), inspector, compose/reply, quit.
Notes: spec says "functional navigation", not key identity; A is cheapest to specify (copy table) and matches both reference test files; C least to test. Key table also needs partial/chunked input handling (spec :1647) in all options.

Q4. Compose/reply (U4) in scope?
- A. Yes, both post and reply, as orig.
- B. Reply only (post stays CLI).
- C. Read-only TUI; compose/reply dropped (matches web console v1 read-only stance).
Notes: A/B require an identity for the actor (see Q9) and daemon write path; C removes the credential question and the "compose error scope" leniency (P25) entirely but loses a union feature (U4 rated pending, no adopt yet).

Q5. Minimum terminal size and responsive behaviour?
- A. Keep orig floor 40x12 notice and overview-collapse at <24 rows.
- B. Floor and breakpoints kept but restated as spec constants; dump bounds stay 20-240 x 4-100, so dumps below 40x12 yield the "too small" frame.
- C. Drop the "too small" frame; always render something truncated.
Notes: A/B are what both reference test suites assert; dump bounds (CLI.md) allow 20x4, which is below the floor, so the interaction must be stated either way.

Q6. Dump-frame determinism contract: what is fixed by the frame?
- A. Exact height x width grid, padding with spaces, no ANSI, no clock-dependent text (no relative time), given a fixed snapshot; the golden-text test per view/size.
- B. Same as A, but snapshot `timestamp` is an explicit input (e.g. injectable `now`) so lease TTL/stall lines are reproducible.
- C. Structural only (line count, width, markers like "Roster"), not exact text.
Notes: orig `render_screen` takes snapshot with `ts` and shows `ttl_remaining`; B needs a clock seam in the clean-room read path. C is weakest as a regression guard but least brittle against Ink layout changes. Ties to CLI contract: exit code and JSON shape are not parity items.

Q7. Frame-output wrapping: `--dump-frame` currently prints one line per row with trailing newline (49*7 test). Keep plain text lines, or emit the `{project, frame}` shape under `--json` as orig?
- A. Plain text only (current clean-room behaviour).
- B. Plain text by default and structured `{project, frame}` under --json (orig behaviour).
Notes: JSON shapes are not parity (01 Q3b), so B is feature-neutral; choose for scripting convenience.

### Round 2 (depends on Round 1)

Q8. Architecture for testability (depends on Q1, Q3, Q6): how do `--dump-frame` and the live TUI share rendering?
- A. Shared pure functions (snapshot -> state -> line grid), as orig; Ink only draws the grid (a Text row per line) and dump prints the same grid. No Ink needed to run dump.
- B. Ink components render real layout (Box/Text); dump uses Ink's `render` into a fake stdout stream/ink-testing-library with fixed columns/rows, capturing the final frame.
- C. Two renderers: pure grid for dump and automation; Ink layout for interactive, with a parity test that key facts appear in both.
Notes: A matches F2 and keeps `bus` core free of Ink (dump must run from the core CLI, since core is zod-only per 01 Q13b; the Ink package is separate). B makes dump require the Ink package at runtime or the core to import it, conflicting with F11 unless the launcher delegates. C doubles rendering code. If Q8 = B, ask Q8a: how does `bus board --dump-frame` find the package (optional dependency, subprocess, error if absent)?

Q9. Actor identity for compose (if Q4 = A or B): 
- A. Session credentials profile of the invoking caller (as every clean-room command).
- B. Human/operator identity via a human-fallback path like orig (needs a clean-room operator concept; spec limits human policy).
- C. TUI opens in read-only when no usable profile, compose keys disabled with a status message.
Notes: orig used human fallback (F6); clean-room has no equivalent (F13). Managed mode: identity checks run in the daemon (01 Q12). Q4 = C skips this.

Q10. Compose parsing and validation (if Q4 = A/B): reproduce "subject: body" split and 60-char subject rule?
- A. Copy orig behaviour (post kind query, normal priority, split rule).
- B. Port behaviour with the P25 leniency fixed (compose errors surface to the status line only, no crash).
- C. Compose collects subject and body in two prompts.
Notes: A is the parity item; B/C diverge from union source with no stated gain; cost small. Reply must verify the target post is still visible and parent exists (clean-room `reply` already enforces).

Q11. Live update source (depends on ticket 14 delivery and Q8):
- A. Poll via the read commands on a timer (e.g. 500 ms-2 s), reload when content hash changes (no SQLite access from the TUI package; clean-room forbids direct SQLite for consoles per spec :169, apply by analogy).
- B. Subscribe to the daemon/hint push signal from ticket 14 where available; fall back to timer.
- C. No live update; refresh on a key press only ("TUI is a snapshot", CLI.md:49).
Notes: orig used `PRAGMA data_version`, not available to a package that avoids direct SQLite. C contradicts "interactive" but matches CLI.md literally; the spec's "snapshot" wording may mean the dump only (record as fact conflict: CLI.md says TUI is a snapshot; spec :177 says translate TUI functionality).

Q12. Terminal handling requirements (Ink provides raw mode, resize, alt screen). Which behaviours become acceptance tests?
- A. Terminal restoration on quit/SIGINT/SIGTERM, resize, and chunked/split escape sequences (spec :1647), non-TTY refusal message.
- B. A plus bracketed paste and wide/combining characters clipping (orig `_clip` is len-based; width-aware clipping new).
- C. Only non-TTY refusal and quit.
Notes: A is the spec literal. B adds fixed-width/unicode correctness; orig/port clip by code points, clean-room "never split a character when truncating" (01 Q11) is a required safety behaviour and applies to clipping, so some form of B is implied by 01 for truncation; the open part is display width (CJK, emoji).

Q13. Safety of rendered content (depends on Q1, Q8): peer-authored text (subject, body, alias, artifact names) enters a terminal.
- A. Strip control and format chars as `projectFrame` does today (common.ts:253), plus escape sequences, in both live and dump.
- B. A and mark untrusted text per provenance (muted/unverified markers from `provenance`), e.g. prefix tag in the post row.
- C. A and additionally hide `muted` posts.
Notes: the clean-room read already tags provenance (F12); orig had no provenance in snapshot. B/C use existing data; C changes which posts count in "Posts (n)".

### Round 3

Q14. (if Q1 includes locks and ticket 15/18 leave worktrees refused): what does the locks view show today?
- A. Project Master + epoch, leases (kind/pattern/holder/ttl); worktree lines appear only when worktrees exist.
- B. A plus swarm/wave map rows.
- C. Leader/epoch only until leases are readable in managed mode.
Notes: `lease.list` and `leader.status` exist (commands.ts:49,58). Depends on ticket 15/18 outcomes for worktree and overlap lines; a deferral note may be needed for slicing (25).

Q15. Packaging and slicing (depends on Q8, Q4): in which checkpoint does the TUI land, and what is the exit check?
- A. Delivery+surfaces checkpoint (route in 01 Q19) as one change: dump-frame golden tests for 3 views x 3 sizes in both modes + key-table unit tests on the pure state machine + one pty smoke test.
- B. Split: dump-frame/view surface in quick wins (no Ink needed under Q8 = A), Ink interactive in delivery+surfaces.
- C. Same as A but pty smoke is manual/documented only.
Notes: B moves a cheap deterministic win earlier; requires Q8 = A or C. Per 01 Q14 each adopted row needs a scenario test in both modes (dump in managed mode goes through the daemon).

## 3. Glossary notes (proposals)
- GLOSSARY.md has Session, Project Master, Epoch, Board Post, Lease; no entries for Board View, Frame, Roster, Inspector. Proposal: add **Board View** (one of board/artifacts/locks), **Frame** (the bounded WxH text grid produced by dump-frame). Alias note: "locks" view shows leases plus Project Master/epoch; "Roster" = live Session list (do not call it "Peers"; the CLI verb `peers` differs).
- Conflict: orig "master" label in the title bar vs glossary **Project Master**; clean-room uses "leader". Pick one rendered label.
- Conflict: "TUI is a snapshot" (CLI.md:49) vs interactive Ink TUI (01 Q13); settle meaning before writing the spec amendment.

## 4. Out of scope / deferred
- Curses pixel parity (01 A6).
- Web console views, write-enabled console, Plan Builder (U5-U8; "web console scope" ticket).
- Worktree listing/overlap data (tickets 15/18); TUI only consumes whatever they decide.
- MCP exposure of board reads (ticket 20).
- Real-host (pi/claude) transcript viewing in the TUI; spec places it in the observation hub (U9), not the board.
