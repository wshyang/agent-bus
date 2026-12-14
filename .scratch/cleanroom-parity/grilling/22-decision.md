# 22 Decide TUI board views: decision (weighing half)

Assumptions on parallel tickets: 18 (worktree data) may land a worktree list; the locks view shows worktree/overlap lines only if such a read exists. 20 (MCP) is independent; TUI uses the CLI/daemon read path, not MCP. 21 (packs) decides the pack read shape; the artifacts view consumes `context.list` whatever it returns. 23 (web console) is separate; this ticket does not borrow its views. 25 (slicing) consumes the picks.

## 1. Fact corrections

- Line anchors in tui.py are off. Actual: `load_board_snapshot` :39, `BoardAppState` :119, `apply_key` :170, `render_screen` :339, `dump_board_frame` :553, `_submit_compose` :568, `run_board_tui` :608 (non-TTY refusal :609, `PRAGMA data_version` :624/:669). Floor message at :348-349. Behaviour claims (views, 40x12 floor, data_version, refusal text pointing to `board`/`--dump-frame`) are correct.
- "master" label: orig title bar prints `master=<id>(e<epoch>)` (tui.py:364-367). Correct as drafted.
- CLI.md:49 "TUI is a snapshot" sits in the sentence list beside "watch returns a finite event snapshot": it describes the pilot's flattened `--tui`, not a design intent. It does not conflict-block Q13; treat as to-be-amended (reword to "`--dump-frame` is a snapshot; `--tui` is interactive").
- Everything else in F1-F15 that I spot-checked (bin/bus.ts dump-frame at :170, GLOSSARY terms, inventory rows U1/U2/U4, ticket 14 contents) matches.
- Drafter understated one thing for Q11: ticket 14's `wait` marks mail delivered and counts as a heartbeat, so a TUI must not use it (see Q11).

## 2. Per-question tables and picks

### Q1 Views
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A. board, artifacts, locks (orig three); locks limited to Project Master/epoch + leases (+ worktree lines if a read exists) | Only existing contract in orig, port, spec :1669; zero new scope | Locks thin until 18 | 0.70 |
| B. A + escalations/swarm/events views | Richer | No source row; overlaps web console (23) | 0.10 |
| C. board + locks, artifacts into inspector | Smaller | Drops a union feature (U1) | 0.05 |
| D. A, with the inventory-listed escalations/stalls kept as the overview strip (as orig) rather than a view | Keeps orig overview content | Same as A in view count | 0.15 |
Pick: A, with D's overview strip (stalls/progress counters) retained. Deciding reason: union parity says all three views, nothing more.

### Q2 Artifacts view
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A. Merged newest-first timeline of post artifact refs, context packs, swarm-task artifacts; each source optional, "none" when absent; rows show ref/name, never a host path | Full orig feature; degrades gracefully while 21 is open | Needs three reads | 0.60 |
| B. Posts + packs only | Fewer reads | Drops swarm artifacts | 0.15 |
| C. Leave sources to 21/15 | No coupling | Leaves the view undefined | 0.25 |
Pick: A. Reason: orig merge is the union; optional sources decouple from 21. Clean-room refs are opaque content ids, so display id/name (path-policy C2).

### Q3 Keys
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A. Full orig table (q/Esc a l b Tab z p f Space Enter [ ] j k g G c r) | Matches both reference test suites; table is copyable | More key tests | 0.65 |
| B. Minus zoom | Slightly less | Drops a feature without evidence | 0.10 |
| C. Minimal | Least to test | Drops p/f/expand union features | 0.25 |
Pick: A. Reason: spec asks for "functional navigation"; each key is a pure `applyKey` row, cheap to test. Key identity is not parity, so the spec states functions and defaults, not byte keys.

### Q9 Identity (moved ahead; Q4 depends on it)
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A. Caller's session credentials profile | Same as every clean-room write; daemon verifies | None | 0.35 |
| B. Human fallback identity | Orig parity | Needs an operator concept the spec limits | 0.10 |
| C. A, and with no usable profile the TUI starts read-only, compose keys disabled with a status line | Safe, usable for observers | One more state | 0.55 |
Pick: C (A plus read-only fallback). Reason: no human-fallback path exists in clean-room (F13); observation should not need credentials. OWNER-JUDGEMENT only if the owner wants a human identity; not assumed.

### Q4 Compose/reply
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A. Post + reply | Union feature U4; orig behaviour | Write path from TUI | 0.60 |
| B. Reply only | Smaller | Drops post | 0.10 |
| C. Read-only | No credential question | Drops a union feature | 0.30 |
Pick: A, gated by Q9=C. OWNER-JUDGEMENT: U4 was "pending"; evidence favours keeping (union rule) but a read-only TUI is defensible if the owner prefers a smaller surface.

### Q10 Compose parsing
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A. Orig: kind query, normal priority, "subject: body" split if prefix <=60 else first 60 chars | Parity | Port P25 leak | 0.35 |
| B. A, with every failure shown on the status line, never a crash, and 60 counted in characters not splitting a character | Parity + 01 Q11 | Same cost | 0.55 |
| C. Two prompts | Simpler parsing | Diverges, no gain | 0.10 |
Pick: B. Reason: A's behaviour plus the binding "never split a character" rule; clean-room is new code so the P25 leniency is simply not reproduced (not fixing orig).

### Q5 Terminal size
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A. Keep 40x12 floor + overview collapse <24 rows | Both suites assert | Implicit constants | 0.25 |
| B. A as named spec constants; dump bounds stay 20-240 x 4-100, so dumps below 40x12 return the "too small" frame, exit success | Resolves the dump/floor overlap explicitly | None | 0.65 |
| C. Drop "too small" | Never blank | Loses a tested behaviour | 0.10 |
Pick: B. Reason: CLI.md bounds (20x4) sit under the floor; state the interaction once.

### Q6 Determinism contract
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A. Exact H x W grid, space padded, no ANSI, no clock text | Golden-testable | TTL text needs a clock | 0.15 |
| B. A, and the frame is a pure function of (snapshot incl. `now`, UI state, W, H); tests inject `now`/snapshot | Reproducible TTL/stall lines; matches orig `ts` in snapshot | Snapshot carries `now` | 0.70 |
| C. Structural only | Robust | Weak guard | 0.15 |
Pick: B, with golden text for 3 views x 3 sizes and structural checks only for the Ink-drawn live screen. Reason: spec :461/:1647 want deterministic dump frames.

### Q7 Dump output shape
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A. Plain text rows only; under `--json` the standard envelope | Current behaviour; JSON shapes are not parity | None | 0.70 |
| B. `{project, frame}` | Orig | Shapes not parity | 0.30 |
Pick: A. Reason: Q3b. Low stakes.

### Q8 Architecture
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A. Pure `loadSnapshot -> applyKey -> renderGrid` module in core (zod-only, no Ink); Ink package only reads keys and draws the grid; dump prints the same grid | Dump runs without Ink; one renderer; mirrors orig/port split; tests need no TTY | Ink layout power unused | 0.70 |
| B. Ink components, dump via Ink test renderer | Idiomatic | Dump needs Ink at runtime; breaks core zod-only | 0.10 |
| C. Two renderers + parity test | Native Ink layout | Doubles code | 0.20 |
Pick: A. Reason: Q13b core stays zod-only and dump is a core CLI feature; pixel parity is rejected anyway, so a text grid is the contract. Q8a moot.

### Q11 Live update
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A. Timer poll (1 s) of read commands, redraw when a content hash changes; no direct SQLite | Works in both modes; read commands never reap/ack (N9) | Up to 1 s lag; several reads per tick | 0.65 |
| B. Subscribe to wait/hint push | Lower latency | `wait` marks mail delivered and heartbeats (ticket 14): a viewer would consume mail and look alive; hint watching standalone-only | 0.10 |
| C. Manual refresh only | Matches CLI.md literal | Not interactive | 0.10 |
| D. A, plus optional hint-file nudge later | Latency win | YAGNI | 0.15 |
Pick: A (D deferred as fog). Reason: an observer must be side-effect free; ticket 14's wait is not. Interval is a named constant.

### Q12 Terminal handling acceptance tests
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A. Restore terminal on quit/SIGINT/SIGTERM, resize, chunked/split escape input, non-TTY refusal | Spec :1647 literal | Needs test harness | 0.35 |
| B. A + clipping that never splits a character (grapheme-safe) and counts display width for wide chars | 01 Q11 binding; correct grids | Width table cost | 0.55 |
| C. Quit + non-TTY only | Cheap | Fails spec | 0.10 |
Pick: B. Reason: 01 Q11 forces character-safe truncation; width-aware keeps grids exactly W columns. Tests drive Ink via injected fake stdin/stdout streams (no native pty dependency); one real-terminal smoke is manual and documented. Bracketed paste: fog.

### Q13 Rendered content safety
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A. Strip control/format chars and escape sequences, live and dump | Baseline | No trust cue | 0.30 |
| B. A + provenance marker on untrusted/unverified posts | Uses existing `provenance` | Few columns | 0.55 |
| C. B + hide muted | Cleaner | Silently changes counts | 0.15 |
Pick: B. Reason: peer text enters the terminal; provenance already exists; hiding is a policy change. OWNER-JUDGEMENT on marker styling only.

### Q14 Locks view today
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A. Project Master + epoch, leases (kind, pattern, holder, ttl); worktree/overlap lines only if a worktree read exists | Uses `leader.status`, `lease.list` | Thin | 0.70 |
| B. + swarm/wave rows | Richer | No source row | 0.10 |
| C. Leader only | Smallest | Drops leases | 0.20 |
Pick: A. Naming: label is **Project Master** (glossary); "leader" stays command vocabulary (`leader.status`); title bar may clip it. Reason: GLOSSARY.

### Q15 Slicing
| Option | Pros | Cons | Weight |
|---|---|---|---|
| A. One change in delivery+surfaces | Simple | Late for a cheap win | 0.20 |
| B. Split: pure snapshot/state/render + `--dump-frame --view` as soon as board/lease/context reads exist (checkpoint chosen by 25, no Ink needed); Ink interactive + compose in delivery+surfaces | Early deterministic win; compose after identity checkpoint | Two changes | 0.65 |
| C. A with manual smoke | Cheapest | Late | 0.15 |
Pick: B. Exit checks: golden frames (3 views x 3 sizes, both modes; managed via the daemon), pure key-table tests, fake-stream tests for chunked input and restoration. Reason: Q8=A makes the split free; compose needs credentials.

## 3. Answer draft

- Views: board, artifacts, locks (`--view`, default board); overview strip keeps stalls/progress counters. No new views.
- Artifacts view: newest-first merge of post artifact refs, context packs, swarm-task artifacts; each source optional; shows ref/name, never host paths.
- Keys: full orig function set (quit, view toggles, pane cycle, zoom, member filter, thread follow, expand, inspector, step, move, g/G, compose, reply); spec states functions, not byte keys.
- Compose/reply: kept; actor = caller's credentials profile; with no usable profile the TUI starts read-only. Post is kind query/normal; "subject: body" split at 60 characters; failures only on the status line.
- Size: 40x12 floor with "too small" frame, overview collapses under 24 rows; dump bounds stay 20-240 x 4-100.
- Determinism: frame is a pure function of snapshot (including `now`), UI state, W, H; exact W x H grid, no ANSI; plain text output.
- Architecture: pure snapshot/state/render module in core (zod-only); Ink package draws the grid and reads keys; dump needs no Ink.
- Live updates: 1 s timer poll of read commands with a content hash; no direct SQLite; never `wait` (it marks delivered and heartbeats).
- Terminal tests: restoration on quit/SIGINT/SIGTERM, resize, chunked escape input, non-TTY refusal, character- and width-safe clipping; fake streams, manual real-terminal smoke.
- Safety: strip control/escape sequences live and dump; mark untrusted/unverified posts by provenance; muted posts not hidden.
- Locks view: Project Master + epoch and leases; worktree lines when a worktree read exists. Label is Project Master.
- Slicing: dump-frame/views early (no Ink); Ink interactive + compose in delivery+surfaces. CLI.md "TUI is a snapshot" amended.

## 4. Map gist

- [Decide TUI board views](issues/22-tui-board-views.md): board/artifacts/locks views, full key set, compose/reply on caller credentials (read-only without), pure render in core with Ink drawing the grid, 1 s read-poll (no wait), deterministic W x H frame with injected clock, character/width-safe clipping and provenance markers; dump early, Ink in delivery+surfaces.

## 5. Proposed glossary terms

- **Board View**: One of the named screens of the terminal board (board, artifacts, locks). _Avoid_: tab, page, mode.
- **Frame**: The fixed-size text grid a board view renders for a given width and height, identical for identical input. _Avoid_: screenshot, snapshot (snapshot is used for read commands).
Conflict note: "master" in orig labels = **Project Master**; "leader" only as command name.

## 6. Decision records needed

None. The pure-core/Ink-draws-grid split is easy to reverse and follows Q13b. No new ADR.

## 7. Follow-ups

- New ticket "Specify board snapshot read set": which reads (`board`, `peers`/`status`, `leader.status`, `lease.list`, `context.list`, `tasks.list`, stalls/escalations) make one TUI snapshot, and how many requests per poll are acceptable in managed mode. Blocked by 18, 21 (shapes); feeds 25.
- Spec amendments to fold into 25: CLI.md line 49 wording; spec :1669 `--view`; Frame determinism clause; poll-not-wait rule.
- Fog (Not yet specified): bracketed paste and wide-char edge cases beyond CJK/emoji; hint-file nudge to cut poll latency; human/operator identity for compose; escalations/swarm views (belongs with 23 if wanted).
- Out of scope: curses pixel parity (A6); web console views (23); worktree data (18); MCP exposure of board reads (20); real-host transcript viewing (observation hub U9); fixing P13/P25 in orig/port.
- Cross-ticket assumptions: 18 may add a worktree read (locks lines appear only then); 21's pack read exposes id/name (no paths); 25 places the dump-frame slice at the earliest checkpoint with board/lease/context reads in both modes.

## Owner-judgement flags

- Q4 (keep compose/reply vs read-only): evidence favours keeping, taste could differ.
- Q9 (no human-fallback identity): assumes owner does not want an operator identity.
- Q13 (provenance marker styling).
