# Proposal: peer-trust (v2.1, PID attestation + passcodes)

## Why
Sender identity on the bus is self-asserted (`--session`, `AGENT_BUS_SESSION_ID`). Round-1 PID attestation was bypassable (`AGENT_BUS_OWNER_PID=<victim_pid>`, `identity.py:320`) and cannot tell apart sessions that share an owner process (agy siblings, child subagents). Agents must re-prompt the user on every peer message because nothing proves who sent it.

## What changes
Two layers, both required for trust:
- **PID attestation (hardened).** `verify_caller()` checks the caller's owner `(pid, pid_start)` against the registered session; `AGENT_BUS_OWNER_PID` is honoured only if that PID is an ancestor of the caller. Stops cross-process impersonation.
- **Per-destination passcodes.** A sender sets a passcode per recipient (env `AGENT_BUS_PASSCODE`). The bus stores only a salted HMAC-SHA256 digest; the recipient never sees it. A send that matches is `passcode_ok=1`; a send that mismatches an existing passcode is rejected. Covers what PID cannot: siblings/children sharing an owner process.
- **Recipient grants.** First verified contact triggers the harness MCQ (Trust this peer / Trust once / Decline). Grants are one row per (recipient, sender), bound to the sender's passcode generation. Grant and reset commands require an attested caller; grant commands also require the recipient's own `@trust` passcode.
- **Framing.** Every body line is quoted `> `. Trusted messages get a nonced header. JSON gets a `trust` object.
- **Headless.** `--accept-from` allowlist with pinned passcode generation; only attested, passcode-verified listed senders run.
- **Schema v6** with a newer-schema refusal guard in `open_db`.

## Non-goals
Defending against same-UID native code that writes `bus.db` directly; inbox confidentiality; human-vs-agent detection; lineage/project-wide grants; TTLs.

## Impact
`identity.py` (`verify_caller`, ancestry check), `db.py` (v6), `messaging.py` (send/reply check, register guard, reader annotation), new `trust.py`, `firewall.py` (quoting, trusted frame), `cli.py` (`passcode`, `trust`, `headless --accept-from`), `headless.py`, `skills/agent-bus/SKILL.md`, adapter test fixtures.
