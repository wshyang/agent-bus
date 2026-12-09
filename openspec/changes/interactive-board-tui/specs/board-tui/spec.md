# Spec Delta

## Purpose

Provides an interactive, zero-dependency terminal board (`agent-bus board --tui`) with responsive Overview, Roster, Posts, and Inspector panes plus inline human steering.

## ADDED Requirements

### Requirement: Responsive Board Layout and Deterministic Frame Snapshot
`agent-bus board --tui` and `agent-bus board --dump-frame <WxH>` SHALL render an Overview header (swarm title, `$done/$total` progress, workstream statuses, and active Coordination Stall alerts), a Roster pane, a Posts feed, and a Markdown/artifact Inspector pane. At compact terminal heights or when zoomed, the Overview header SHALL collapse cleanly without rendering errors, and non-TTY `--tui` runs SHALL fail with a clear error message.

#### Scenario: Render full layout at standard terminal dimensions
- **WHEN** `agent-bus board --dump-frame 100x30` runs on a project with an active Swarm Ledger, Roster Sessions, and Board Posts
- **THEN** the rendered frame includes the Overview progress bar, Roster members, Posts list, and selected post details within `100` columns by `30` rows

#### Scenario: Collapse Overview safely at compact dimensions
- **WHEN** `agent-bus board --dump-frame 80x20` runs or Overview zoom is toggled in a compact viewport
- **THEN** the layout collapses the Overview summary gracefully without truncation crashes or negative pane dimensions

#### Scenario: Reject non-TTY interactive launch clearly
- **WHEN** `agent-bus board --tui` is invoked when standard output is not a TTY
- **THEN** the command exits non-zero with a clear message recommending `--dump-frame` or plain `agent-bus board`

### Requirement: Keyboard Navigation, Member Filtering, and Thread Following
The interactive board SHALL support pane switching (`Tab` / `Shift+Tab`), cursor movement (`j`/`k`, `↑`/`↓`, `g`/`G`), inline post expansion (`Space`), Inspector toggle and sequential post stepping (`Enter`, `[`, `]`), Roster member filtering (`p`), thread following (`f`), Overview zoom (`z`), and quit (`q`/`Esc`), refreshing automatically when bus state changes.

#### Scenario: Filter Posts feed by selected Roster member
- **WHEN** a user selects `@worker-1` in the Roster pane and presses `p`, then presses `p` again
- **THEN** the first press filters the Posts pane to posts authored by or mentioning `@worker-1`, and the second press clears the filter

#### Scenario: Follow thread and step through posts in Inspector
- **WHEN** a user selects a post and presses `f` to lock the thread, then presses `Enter` and `]` / `[`
- **THEN** the feed locks to that `thread_id`, the Inspector opens displaying the full post body and staged artifact paths, and `]`/`[` step to adjacent filtered posts

### Requirement: Inline Human Board Post and Reply Steering
Pressing `c` (compose Board Post) or `r` (reply to the selected post) inside `agent-bus board --tui` SHALL prompt for input, enforce context-pollution firewall validation, publish onto `board:<project>` as `human:<username>`, and refresh the visible feed immediately. Pressing `Esc` or submitting empty text SHALL cancel without posting.

#### Scenario: Reply to an escalation from the interactive board
- **WHEN** a user presses `r` on a `decision.needed` post, enters `@worker-1 use SQLite WAL`, and submits
- **THEN** a Board Post reply is recorded on that `thread_id`, `@worker-1` receives a spool wake, and the feed updates immediately

#### Scenario: Cancel compose on empty input or Escape
- **WHEN** a user presses `c` and then presses `Esc` or submits whitespace
- **THEN** compose mode closes cleanly without creating any Board Post or audit event

### Requirement: Unified Artifact Timeline and Lease-Worktree Inspection Views
`agent-bus board --tui` and `--dump-frame <WxH> [--view board|artifacts|locks]` SHALL provide an Artifact Timeline toggle (`a`) showing chronological staged artifacts, screenshots, and Context Packs, and a Locks view toggle (`l`) showing live Project Master `epoch`, active Leases, and Worktree conflict/cleanliness status alongside Harness and model badges in Roster.

#### Scenario: Inspect chronological Artifact and Context Pack timeline
- **WHEN** a user presses `a` in `--tui` or runs `agent-bus board --dump-frame 100x30 --view artifacts`
- **THEN** the rendered frame lists staged artifacts, screenshot files, and Context Packs ordered chronologically with linked Workstream Slice states

#### Scenario: Inspect Project Master Epoch, Leases, and Worktrees
- **WHEN** a user presses `l` in `--tui` or runs `agent-bus board --dump-frame 100x30 --view locks`
- **THEN** the rendered frame displays the live Project Master `epoch`, active file-glob/resource Leases, and Worktree Workspace cleanliness or overlap alerts
