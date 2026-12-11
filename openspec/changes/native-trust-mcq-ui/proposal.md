# Proposal

## Why

When `claude` or `pi` is used as a peer, the initial trust question often falls back to plain text instead of the harness's native MCQ UI:

1. `FIRST_CONTACT_NOTE` (`src/agent_bus/firewall.py:313`, emitted at `firewall.py:380-381`) is only rendered when trust state is `first-contact` (attested + passcode-verified, `src/agent_bus/trust.py:369-371`). Messages sent without a passcode arrive as `state == "unverified"` with zero prompt guidance — the LLM may act on them without asking anyone.
2. Even when the note IS emitted, it never names the native MCQ tool (`AskUserQuestion` in Claude, `ask_question` in agy). That rule only lives in `skills/agent-bus/SKILL.md`, so a cold session woken by a monitor/hook before loading the skill asks in plain text. The core note also must not claim pi prompts automatically: pi prompting is adapter-side, UI-only behavior, not a core guarantee.
3. In `pi`, the adapter injects untrusted digests straight into `pi.sendMessage(...)` (`flushDeliveries`, `adapters/pi/index.ts:124ff`), and the fetch (`--auto-ack-info`) marks mail delivered before any human has seen a trust question — burning LLM tokens on mail the user might decline outright, with no chance to stop it.

## What Changes

- **`src/agent_bus/firewall.py`**: reword the trust-prompt note to name the tools correctly ("Use your harness's native Ask-User / MCQ UI (`AskUserQuestion` / `ask_question`) if available; otherwise ask in plain text. Never answer on the user's behalf.") and emit it on BOTH `first-contact` and `unverified` untrusted envelopes, so cold sessions use their native MCQ UI immediately without SKILL.md loaded. `declined` gets no prompt note (the user already decided); `RESET_NOTE` stays first-contact-only; envelope heads unchanged.
- **`src/agent_bus/cli.py` (+ `fetch_inbox`)**: `inbox --json` gains an additive per-message `rendered` field (the exact `format_untrusted_message` text per message), and inbox gains selective mark-after-answer support (`--mark-ids`) so the pi adapter can fetch with `--no-mark`, ask first, and only then transition the answered messages to delivered.
- **`adapters/pi/index.ts`**: per-sender native gate in `flushDeliveries`:
  - Fetch with `--no-mark`; fast-path `trusted`/`project`/`declined` messages immediately so untrusted prompts never block trusted mail.
  - Prompt **per unique untrusted sender** via `ctx.ui.select(...)` (sanitized sender/subject/preview, attested vs unattested shown), guarded by `promptPending` placed before any urgent/queue-wake consumption.
  - `first-contact` (attested + passcode-verified): options **Allow once** / **Decline**, plus **Trust this peer** only when `ctx.ui.input` is supported (passcode collected there, placed only in the `trust add` child env, asked twice). No project-trust option.
  - `unverified`: only **Allow once** / **Decline** (never Trust this peer).
  - Accepted mail is assembled from per-message `rendered` blocks with an out-of-envelope `[agent-bus ui-decision: ...]` line; declined senders are omitted completely. Headless/no-UI leaves mail queued instead of implicitly declining it.

## Capabilities

### New Capabilities
- `native-trust-mcq-ui`: Tool-named trust prompting on untrusted envelopes (core) and a per-sender native MCQ pre-delivery gate in the pi adapter, with optional user-entered-passcode trust persistence for `first-contact` senders.

### Modified Capabilities
<!-- None: openspec/specs/ has no main specs yet. -->

## Impact

- Core: `src/agent_bus/firewall.py` (note wording + emission states) and `src/agent_bus/cli.py`/`src/agent_bus/messaging.py` (`fetch_inbox` additive `rendered` field + selective `--mark-ids` transition). `trust.py`/`trust_state()` untouched; no schema change; no managed secret file.
- Adapter: `adapters/pi/index.ts` only (still only `execFile`/`execFileSync`, zero network imports — `tests/test_audit_hygiene.py` must pass untouched).
- Docs: `skills/agent-bus/SKILL.md` Peer Trust sync (reworded note, pi gate behavior); `GLOSSARY.md` verified unchanged.
- Tests: firewall + inbox (`rendered`, selective mark) + peer-trust regression (handoff passcode-proof drop stays intact) + pi adapter node-driver tests.
- Non-goals: no `trust_state()` passcode-less branch; no claude/agy adapter changes (they rely on the tool-named note); `opencode` out of scope; no prompt for queue wakes; no project-trust shortcut from the adapter.
