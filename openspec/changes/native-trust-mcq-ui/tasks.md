# Tasks

## 1. Core Trust-Prompt Note (`firewall.py`)
- [ ] 1.1 Replace/extend `FIRST_CONTACT_NOTE` emission in `format_untrusted_message` so the tool-named prompt note (AskUserQuestion / ask_question, Trust/Trust-once/Decline) renders for both `first-contact` and `unverified`; keep `RESET_NOTE` first-contact-only and emit nothing extra for `declined`/`project`/trusted.
- [ ] 1.2 Confirm coalesced-digest behavior unchanged apart from per-message notes (note on qualifying messages only) and envelope heads byte-identical.

- [ ] 1.3 Add the §1b `trust_state()` branch in `src/agent_bus/trust.py` (after project-trust, before the `passcode_ok != 1` return): `sender_verified == 1` (already gated) + active `allow` grant + `gen is None` + `grant.passcode_generation is None` → `trusted` with grant id; deny/project precedence unchanged.

## 2. Pi Adapter MCQ Gate (`adapters/pi/index.ts`)
- [ ] 2.1 Parse `messages[].trust.state` in the inbox callback; add the `ctx.hasUI` gate with one `ctx.ui.select` per prompting batch (distinct senders named), `promptPending` coalescing, and pinned Trust-once/Decline/dismiss semantics (Decline = skip only prompting messages, notify count, no `trust deny`).
- [ ] 2.2 Implement "Trust this peer" via `execFile` `trust add` per distinct sender with secret resolution (env `AGENT_BUS_PASSCODE` → `<bus_root>/trust-passcode` 0600 generated file via `node:crypto`); failure degrades to Trust-once delivery + notify, no automatic reset.
- [ ] 2.3 Verify non-UI, `trusted`/`project`/`declined`/missing-state, and subagent-host queue-wake paths never call `ctx.ui.select` (confirm exact `ctx.ui.select` TS signature against installed pi types first).

## 3. Docs
- [ ] 3.1 Sync `skills/agent-bus/SKILL.md` Peer Trust: note now covers `unverified` too and names the native tools inline; document pi's automatic MCQ gate + managed `@trust` secret file and its manual-reset caveat.
- [ ] 3.2 Add a short `README.md` note under the peer-trust description (native MCQ prompting; pi adapter-managed secret) if the section exists in that form.

## 4. Tests & Verification
- [ ] 4.1a `trust_state` unit tests: passcode-less attested sender with allow grant (both generations `None`) → `trusted`; same sender after registering a passcode (gen 1) → `first-contact` re-prompt; deny stays `declined`; project-trust precedence unchanged; unattested (`sender_verified != 1`) never `trusted` via this branch.
- [ ] 4.1 Firewall unit tests: note present for `first-contact` and `unverified`, absent for `declined`/`project`/trusted; `RESET_NOTE` only on first-contact reset; digest carries the note only on qualifying messages.
- [ ] 4.2 Pi adapter node-driver tests (fake ExtensionAPI with `ctx.ui.select` stub): UI + first-contact → select called → Trust once delivers; Decline/dismiss → no `pi.sendMessage`; Trust this peer → `trust add` invoked, managed secret file created `0600`, grant row exists, later mail renders `trusted`; mixed batch (trusted + unverified) Decline → trusted block still delivered, prompting block skipped; passcode-less Trust-this-peer → next attested message renders `trusted` with no prompt; non-UI → no select, delivers; trusted-only batch → no select.
- [ ] 4.3 Run full pytest suite including `tests/test_audit_hygiene.py` (zero network imports in the adapter) and `openspec validate native-trust-mcq-ui --strict`.
