## Why

The original Python agent-bus gave every harness a cheap, model-free persistent waiter: a harness-side monitor (`bus_monitor.py`, the pi/opencode spool watcher, or agy's blocking `wait`/kqueue) held the wait, coalesced normal mail over roughly 1.5 s, and surfaced one digest at idle/turn-end — urgent immediately, `low` never auto-pushed, silent when listening was off, with subagents and non-UI sessions opted out. The TypeScript cleanroom (`airlock-bus`) is pull/long-poll first: kernel `wait`/`listen` are owner/session-scoped, the supervised adapter is one-shot with a short deadline, and mail is deliberately kept out of model context. Hosts therefore have no persistent, zero-token way to be woken when mail arrives.

This change reintroduces that free wait + wake/delivery model on cleanroom primitives, **additively and in parallel** with the existing one-shot supervisor adapter, `inbox/ack/heartbeat/status`, kernel `wait`/`listen`, and the shipped `cmd` messaging package. It does not remove or replace the pull path, the Python bus, or the content/Follow observation bridge.

## What Changes

- Add a managed-daemon authenticated **delivery monitor** subscription: the trusted daemon/kernel holds the long-poll wait, 1.5 s coalescing, delivery-marks and listen policy; an approved connector receives framed `wake` / `digest` / `heartbeat` / `revoke` / `eof` frames. The persistent endpoint is the harness-native host shim (pi extension, cmd Mod, claude/opencode plugin, agy hook); no new long-lived supervisor-spawned untrusted adapter child.
- Define a narrow **messaging-only monitor grant**: delivery/wake, coalesced inbox data and heartbeat. It MUST NOT authorize content/Follow/transcript/`demand`/`publish`/`signal`/`observe`, send-as-authority, or auto-ACK; ACK and send remain explicit separate actions. The content/observation bridge (`realGrantActive`, Follow, transcript reader, canary/hold) is a separate channel and is unchanged.
- Port the Python delivery policy as kernel/daemon-enforced behavior: `off`/`mute`/`reject`, block/allow, `@mention` wake, subagent/non-UI `listen=off`, untrusted-message framing with `owner > dispatcher > agent`, idle/turn-end-only digest, `low` never auto-wakes, no background inbox reads, no auto-ACK. Live urgent interrupt is a later phased level (L3), not part of the first substrate.
- Add a thin host-shim/connector protocol and SDK client; sequence reference shims **pi → cmd/Mod → claude + opencode → agy**. Native model injection ships only where the harness supports it, the owner delivery/injection policy is approved, and per-host hold/canary/evidence gates pass.
- Reuse existing supervisor credentials/nonce/generation/digest, profile + session/handle binding, connector handle-fencing/ancestry, one-stream-per-binding, EOF/stale-generation/revoke/lease/timeout, and hub/queue caps. Standalone owner/session `wait`/`listen` and the one-shot adapter path are unchanged.
- New synthetic tests with a fake connector; no real-host qualification is claimed. This OpenSpec change precedes implementation; source code follows proposal acceptance.

## Capabilities

### New Capabilities

- `delivery-wake`: model-free persistent wait, coalesced wake/digest delivery, listen/trust policy, authenticated monitor lifecycle, and per-host shim gating for harness messaging delivery — distinct from content/Follow/transcript observation.

### Modified Capabilities

None within this change. `delivery-wake` is introduced as a new capability; the existing `adapter-extensions` supervisor/package contract and the in-flight `commandcode-harness` change are reused, not redefined. A related phasing amendment to the in-flight `commandcode-harness` capability is made in the separate `add-commandcode-harness` change set.

## Impact

Cleanroom only: `src/registry.ts` (monitor/delivery action + connector scope), a new `src/delivery.ts`/`src/monitor.ts` subscription/coalesce module, minimal `src/service.ts`/`src/wire.ts`/`src/hub.ts` reuse, `bin/extensions.ts` monitor/stream helper + grant/ceiling, an `adapters/sdk` connector client, new `connectors/<h>/` host shims (pi first), `packages/*` only if build inputs change, new `tests/delivery-wake.test.ts`, and `SHA256SUMS`. No storage migration, no new kernel content authority, and no Python bus (`adapters/`, `src/agent_bus/`) changes. Real-host inject/canary evidence and the cmd in-process Mod are explicitly out of the synthetic first phase.
