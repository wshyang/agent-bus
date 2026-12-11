# Tasks

## 1. Verify Pi UI API + Core Support
- [ ] 1.1 Verify installed pi ExtensionUIContext signatures FIRST: `ctx.ui.select` (options/return/abort), `ctx.ui.input` (incl. any masked/password mode), `ctx.hasUI`, `ctx.ui.notify`. Pin exact shapes before writing adapter code; if `input` (or masking) is unsupported, plan Trust-this-peer as not offered.
- [ ] 1.2 Reword the trust-prompt note in `src/agent_bus/firewall.py` to the converged text (names `AskUserQuestion`/`ask_question`, plain-text fallback, "Never answer on the user's behalf", NO pi auto-prompt claim) and emit it for both `first-contact` and `unverified`; `RESET_NOTE` stays first-contact-only; nothing extra for `declined`/`project`/trusted; envelope heads byte-identical.
- [ ] 1.3 Add per-message `rendered` (`format_untrusted_message` text) to `inbox --json` in `src/agent_bus/cli.py` (additive field; `digest`/`count` unchanged).
- [ ] 1.4 Add selective delivered-marking: `fetch_inbox(..., mark_message_ids=...)` filtering the existing UPDATE block to the given ids, plus CLI `inbox --mark-ids`; default marking behavior for existing callers unchanged.

## 2. Pi Adapter Per-Sender MCQ Gate (`adapters/pi/index.ts`)
- [ ] 2.1 Restructure `flushDeliveries`: `promptPending` guard BEFORE `pendingUrgent`/`pendingQueueWakes` consumption (dirty-flag coalescing, one follow-up flush), fresh ctx per flush (no stale captured ctx across awaits), abort-on-shutdown + bounded timeout around prompts (abort = leave queued, never Decline; record aborted ids in an in-memory per-session skipped-id set so the coalesced follow-up flush does not re-prompt them — clear the set when new mail arrives or on the next agent turn).
- [ ] 2.2 Fetch with `--no-mark`; fast-path `trusted`/`project`/`declined` from `rendered` blocks immediately (no-prompt batches deliver exactly as today); group prompting messages per distinct sender and `ctx.ui.select` sequentially per sender with SANITIZED sender/subject/preview (strip control chars/ANSI/newlines in TS, truncate) and explicit attested (`sender_verified === 1`) vs unattested label.
- [x] 2.3 Options are exactly Allow once / Decline for every prompting state; prompt title carries the terminal hint (`agent-bus trust add --from <sender>`). No project-trust option. Decline/dismiss → omit that sender completely, no `trust deny`.
- [x] 2.4 No adapter passcode collection (rev. 2 B1): `ctx.ui.input` never called; persisting trust is the terminal hint only (§4).
- [ ] 2.5 Assemble accepted deliveries from `rendered` blocks prefixed with out-of-envelope `[agent-bus ui-decision: user chose ... for <sender>]` lines; after answers, re-fetch with `--mark-ids <answered ids>`; headless/no-UI (`!ctx?.hasUI`) fetches `--no-mark`, injects nothing for prompting states, leaves mail queued.

## 3. Docs
- [ ] 3.1 Sync `skills/agent-bus/SKILL.md` Peer Trust: reworded note text, per-sender pi gate behavior (incl. headless leave-queued), Trust-this-peer only for `first-contact` via entered passcode; remove any claim that core notes promise pi auto-prompting.
- [ ] 3.2 Verify `GLOSSARY.md` trust terms unchanged (no passcode-less trust term added) and add a short `README.md` peer-trust note if the section fits.

## 4. Tests & Verification
- [ ] 4.1 Firewall tests: note present (reworded, tool-named, no pi claim) for `first-contact` and `unverified`; absent for `declined`/`project`/trusted; `RESET_NOTE` only on first-contact reset; digest carries the note only on qualifying messages.
- [ ] 4.2 Core inbox tests: `rendered` field equals per-message digest block text (additive, legacy fields unchanged); `--mark-ids` transitions ONLY the listed queued ids (direct + board mention scoped), others stay queued; `--no-mark` fetch transitions nothing.
- [ ] 4.3 Peer-trust regression: `tests/test_peer_trust.py` (incl. `test_handoff_drops_passcode_proof`) green and untouched; `trust_state()` behavior unchanged (audit event `trust.trust`).
- [ ] 4.4 Pi adapter node-driver tests (fake ExtensionAPI): per-sender sequential prompts with sanitized preview + attested label; `unverified` and `first-contact` prompts offer exactly two options, show the terminal hint, never call `ctx.ui.input`, and Allow once records no grant; mixed batch Decline → trusted fast-path delivered, declined sender omitted, ui-decision line on accepted mail; `promptPending` coalescing (flush during prompt → no stacked select, one follow-up flush); abort/timeout leaves mail queued and the immediate follow-up flush does NOT re-prompt those ids (skipped-id set), while a later flush after new mail/new turn does; headless/no-UI → `--no-mark`, nothing injected, mail stays queued; non-prompting batch → no select, delivery unchanged.
- [ ] 4.5 Run full pytest suite including `tests/test_audit_hygiene.py` and `openspec validate native-trust-mcq-ui --strict`.
