# Decide skill-manager parity scope
Type: grilling
Status: resolved
Blocked by: none

## Question
The clean-room skill-manager is a local digest-pinned single-file installer; the orig installer has network sources with confirmation, harness discovery, a UI, backup/rollback and process-group kill. Which of these does the clean-room rebuild? (see research/skill-manager-diff.md)

## Answer
Decided 2026-12-14 by weighted pick (owner pre-approved), via grilling/24-questions.md and grilling/24-decision.md (full option tables there).

- End-state is full orig parity (all five source kinds, discovery, state store, rollback, UI); clean-room non-goals are absences the union fills, not conflicts, because the SPEC itself requires acquisition. Slicing goes to ticket 25.
- Data model: orig-style definition directory with `strictObject` validation, duplicate keys rejected, every source pinned (local needs a digest); destinations come from harness targets. Single-file catalog and its `target` field are replaced.
- Confirmation: two-phase tokens, `plan` shows exact argv/cwd/env/network and a PREVIEW_ID, `approve-network` acquires, `install PLAN_ID approve-write [replace]` writes; tty and Ink steps map one-to-one.
- Subprocess supervision follows orig: new session, process-group kill, stdin /dev/null, captured stderr, 1 MiB combined cap, rebuilt child env, absolute PATH lookup, 300 s max.
- Targets: all per-harness dirs plus installation discovery; linked and package-owned copies read-only; `--project` opt-in.
- Private per-user state manifest tells update from local edit; never in the bus root or DB.
- Ink view in the TUI package (no JSX), thin client over the engine; engine and prompts land first.
- Install = stage plus backup plus atomic swap, restore on failure, report both failures, preserve source root mode.
- Limits: orig tree caps and 1 MiB output; hand-written tar reader with `node:zlib`, reject non-regular entries.
- Proof: injectable command-runner seam, local fixtures, real-child supervisor tests; mode matrix gets an N/A row; `validate` verb kept; drift in `status` stays with monitor.
