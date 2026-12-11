# Proposal

## Why

When `claude` or `pi` is used as a peer, the initial trust question often falls back to plain text instead of the harness's native MCQ UI:

1. `FIRST_CONTACT_NOTE` (`src/agent_bus/firewall.py:313`, emitted at `firewall.py:380-381`) is only rendered when trust state is `first-contact` (attested + passcode-verified, `src/agent_bus/trust.py:369-371`). Messages sent without a passcode arrive as `state == "unverified"` with zero prompt guidance — the LLM may act on them without asking anyone.
2. Even when the note IS emitted, it never names the native MCQ tool (`AskUserQuestion` in Claude, `ask_question` in agy). That rule only lives in `skills/agent-bus/SKILL.md`, so a cold session woken by a monitor/hook before loading the skill asks in plain text.
3. In `pi`, the LLM has no built-in MCQ tool; `ctx.ui.select(...)` lives on the Extension API (`adapters/pi/index.ts`, same surface as the existing `ctx.ui.notify` at `index.ts:313`). The adapter currently injects untrusted digests straight into `pi.sendMessage(...)` (`flushDeliveries`, `index.ts:124ff`) without prompting the user first — burning LLM tokens on mail the user might decline outright.

## What Changes

- **`src/agent_bus/firewall.py`**: emit a concise, tool-named trust-prompt note on BOTH `first-contact` and `unverified` untrusted envelopes (naming `AskUserQuestion` for Claude and `ask_question` for agy; options Trust this peer / Trust once / Decline), so cold sessions use their native MCQ UI immediately without SKILL.md loaded. `declined` gets no prompt note (the user already decided); `RESET_NOTE` stays first-contact-only. Coalesced digests inherit this per-message via `format_untrusted_message` with no digest-format change.
- **`adapters/pi/index.ts`**: when `ctx.hasUI` is true and a fetched inbox batch contains any `first-contact`/`unverified` message, prompt natively via `ctx.ui.select(...)` BEFORE `pi.sendMessage(...)`:
  - **Decline** (or dismiss/Esc): skip injection entirely — zero LLM tokens burned, no automatic `trust deny` recorded; notify how many messages were skipped (they remain reviewable in `agent-bus inbox`).
  - **Trust once**: deliver to the LLM exactly as today.
  - **Trust this peer**: persist via the existing `agent-bus trust add` seam using an adapter-managed `@trust` passcode (0600 secret file under the 0700 bus root; user-supplied `AGENT_BUS_PASSCODE` in the pi environment wins when set), then deliver. Any failure there degrades to Trust-once delivery + a notify — never blocks the user's answer.
  - Non-UI (`!ctx.hasUI`), `trusted`/`project`/`declined` batches, and subagent-host queue wakes: never prompt, current behavior unchanged.

## Capabilities

### New Capabilities
- `native-trust-mcq-ui`: Tool-named trust prompting on untrusted envelopes (core) and a native `ctx.ui.select` pre-delivery gate in the pi adapter, including adapter-managed `@trust` persistence for "Trust this peer".

### Modified Capabilities
<!-- None: openspec/specs/ has no main specs yet. -->

## Impact

- Core: `src/agent_bus/firewall.py` (note emission condition + wording only; no trust-state semantics change, no schema change).
- Adapter: `adapters/pi/index.ts` (`flushDeliveries` gate in the inbox callback; `node:crypto` for secret generation; still only `execFile`/`execFileSync`, zero network imports — `tests/test_audit_hygiene.py` must pass untouched).
- Docs: `skills/agent-bus/SKILL.md` Peer Trust section sync (note now also covers `unverified`; pi prompts natively).
- Tests: firewall envelope unit tests + pi adapter node-driver tests (prompt/deliver/decline/trust/non-UI paths).
- Non-goals: no claude/agy adapter changes (they rely on the tool-named note); no change to passcode/trust data model; no prompt for queue wakes or `low` priority mail.
