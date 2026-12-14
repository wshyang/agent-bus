# Decide TUI board views
Type: grilling
Status: resolved
Blocked by: none

## Question
Which board views and keys must the Ink TUI package cover (board, artifacts, locks/epoch, compose/reply, dump-frame), and how does --dump-frame stay testable? (see research/union-feature-inventory.md rows tagged pending)

## Answer
Decided 2026-12-14 by weighted pick (owner pre-approved), via grilling/22-questions.md and grilling/22-decision.md (full option tables there).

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
