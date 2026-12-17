## Why

The original Python agent-bus gave every harness a cheap, model-free persistent waiter: a harness-side monitor (`bus_monitor.py`, the pi/opencode spool watcher, or agy's blocking `wait`/kqueue) held the wait, coalesced normal mail over roughly 1.5 s, and surfaced one digest at idle/turn-end — urgent immediately, `low` never auto-pushed, silent when listening was off, with subagents and non-UI sessions opted out. The TypeScript cleanroom (`airlock-bus`) is pull/long-poll first: kernel `wait`/`listen` are owner/session-scoped, the supervised adapter is one-shot with a short deadline, and mail is deliberately kept out of model context. Hosts therefore have no persistent, zero-token way to be woken when mail arrives.

This change reintroduces that free wait + wake/delivery model on cleanroom primitives, **additively and in parallel** with the existing one-shot supervisor adapter, `inbox/ack/heartbeat/status`, kernel `wait`/`listen`, and the shipped `cmd` messaging package. It does not remove or replace the pull path, the Python bus, or the content/Follow observation bridge.

## What Changes

- Add a managed-daemon authenticated **delivery monitor** subscription: the trusted daemon/kernel holds an event-driven persistent subscription (woken on `send` commit, not 50 ms DB polling), 1.5 s coalescing, confirm-gated delivery-marks and listen policy over an isolated streaming pool in `wire.ts`/`executor.ts`. The host shim spawns the trusted `bin/extensions.ts monitor` stdio helper (which holds supervisor-side credentials and never passes tokens/roots/grants to the shim) and receives framed `wake` (metadata-only hint) / `digest` (daemon-framed untrusted bodies) / `ping` / `revoke` / `eof` frames; no new long-lived untrusted adapter child is spawned.
- Define a narrow **messaging-only monitor grant**: delivery/wake, coalesced inbox data (when `digest` mode is policy-approved) and active `ping`/`pong` heartbeat. It MUST NOT authorize content/Follow/transcript/`demand`/`publish`/`signal`/`observe`, send-as-authority, or auto-ACK; ACK and send remain explicit separate actions. The content/observation bridge (`realGrantActive`, Follow, transcript reader, `src/hub.ts`, canary/hold) is a separate channel and is unchanged.
- Port the Python delivery policy onto existing cleanroom `peer` fields with zero storage migration: `listen=false`/`paused=true` (`off`), allowlist-muted `mail.muted` downgraded to `low` (`mute`), `peer.block` (`reject`), `@mention` board wake, subagent/non-UI `nested`/default `listen=off`, canonical daemon/SDK untrusted-message framing with `owner > dispatcher > agent`, idle/turn-end digest (`urgent` skips the 1.5 s coalesce delay at idle; live mid-turn interrupt is opt-in L3 via `AIRLOCK_DELIVERY_L3_HOSTS`), `low` never auto-wakes, zero polling turns while idle, and no auto-ACK.
- Add a thin host-shim/connector protocol and SDK client (`state` busy/idle, `confirm` batchId, `pong` liveness); sequence reference shims **pi → cmd/Mod → claude + opencode → agy**. Native model injection (`digest` mode) ships only where the harness supports it, the owner delivery/injection policy is approved, and per-host hold/canary/evidence gates pass; unverified hosts stay on metadata-only `wake` (notify/badge + explicit pull).
- Reuse existing supervisor credentials/nonce/generation/digest, profile + session/handle binding, connector handle-fencing/ancestry, one-stream-per-binding, EOF/stale-generation/revoke/lease/timeout, and a dedicated `DeliveryMonitorRegistry` with its own caps (separate from `src/hub.ts` and the 24-slot RPC `pending` pool). Standalone owner/session `wait`/`listen` and the one-shot adapter path are unchanged.
- New synthetic tests with a fake connector; no real-host qualification is claimed. This OpenSpec change precedes implementation; source code follows proposal acceptance.

## Capabilities

### New Capabilities

- `delivery-wake`: model-free persistent wait, coalesced wake/digest delivery, listen/trust policy, authenticated monitor lifecycle, and per-host shim gating for harness messaging delivery — distinct from content/Follow/transcript observation.

### Modified Capabilities

None within this change. `delivery-wake` is introduced as a new capability; the existing `adapter-extensions` supervisor/package contract and the in-flight `commandcode-harness` change are reused, not redefined. A related phasing amendment to the in-flight `commandcode-harness` capability is made in the separate `add-commandcode-harness` change set.

## Impact

Cleanroom only: `src/registry.ts` (managed-only `delivery.monitor` action + connector scope), a new `src/delivery.ts` event-driven `DeliveryMonitorRegistry`/coalesce/framing module (not `src/hub.ts`), dedicated streaming connection pool + bidirectional frame plumbing in `src/wire.ts` and `src/executor.ts`, `src/service.ts` post-commit wake hook + confirm-gated delivery-mark helper, `bin/extensions.ts` trusted `monitor` stdio helper + grant/ceiling, an `adapters/sdk` connector client, new `connectors/<h>/` host shims (pi first), `packages/*` only if build inputs change, new `tests/delivery-wake.test.ts`, and `SHA256SUMS`. No storage migration (reuses existing `peer.listen`/`paused`/`nested`/`block`/`allow` and `mail.muted`/`delivered`), no new kernel content authority, and no Python bus (`adapters/`, `src/agent_bus/`) changes. Real-host inject/canary evidence and the cmd in-process Mod are explicitly out of the synthetic first phase.
