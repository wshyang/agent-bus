## Context

The Python agent-bus delivered mail without spending model turns: a persistent, non-model harness watcher held the wait and injected coalesced output at idle/turn-end. Reference implementations: `adapters/pi/index.ts` (`fs.watch`+poll spool, urgent `deliverAs:"steer"` `triggerTurn`, normal 1.5 s `deliverAs:"followUp"`, `low` never, subagent/non-UI no watcher, `/bus-listen`, idle/compaction hooks), `adapters/claude/bin/bus_monitor.py` + `hooks/session-hook.py` + `monitors/monitors.json` + `owners/claude-<pid>`, `adapters/opencode/index.js` (`fs.watch`+poll → `client.session.promptAsync`, idle/busy heartbeat, compaction), and `adapters/agy/hooks/bus-hook.py` + `agent-bus wait --once --heartbeat --coalesce-ms 1500` (kqueue) + Stop `decision:"continue"`.

The cleanroom (`airlock-bus`) already has the kernel half of cheap waiting: `wait` long-poll with a 1.5 s coalesce window and delivery-marks (`src/service.ts` ~1034, `src/wire.ts`), `listen` push hints (`src/registry.ts` ~186), hub/Follow/fan-out (`src/hub.ts`, `src/observation.ts`), and an authenticated supervised connector with nonce/generation/digest, handle-fence, grant/stamp and EOF/revoke (`bin/extensions.ts` bridge mode, `adapters/sdk/host.ts`, `src/observation.ts` `realGrantActive`, `src/harness.ts`). But `wait`/`listen` are owner/session-scoped (not adapter), the one-shot supervisor child has a short deadline, and cleanroom policy is "Pull only. No timer-driven model work" with mail kept out of model context. This change adds the missing persistent delivery/wake channel without crossing into content observation.

## Decisions

1. **Daemon/kernel-held waiter + thin host shim (chosen).** The managed daemon owns the long-lived authenticated delivery subscription, coalescing, delivery-marks and listen policy over the existing Unix-socket/RPC + hub primitives. The harness-native shim (pi extension, cmd Mod, claude/opencode plugin, agy hook) is a small persistent endpoint that authenticates with its staged profile/grant and maps `wake`/`digest` frames to native notify/inject. Rejected alternatives: a new long-lived supervisor-spawned monitor child (expands the one-shot/empty-env/4 s adapter surface and authority), and host-local spool/kqueue watchers (duplicates wait/coalesce/grant and reintroduces Python ndjson spool state the cleanroom does not have).

2. **Two channels, not one.** Messaging delivery/wake (this change) carries bus mail the session is authorized for: coalesced inbox data, wake hints, heartbeat. It does NOT call `realGrantActive`, demand content tickets, read host transcripts, open Follow/observation leases, or reach `publish`/`demand`/`signal`/`observe`. The content/observation bridge (`bridge`/`sample`/`metadata`, Follow, transcript `reader`, canary/hold, `HARNESS_HOSTS`/`builtin:harness-*`) is unchanged and remains real-host/evidence gated. A delivery monitor grant is not a content grant.

3. **Trust and injection policy.** Wake/digest payloads are untrusted bus data, framed with the existing `[agent-bus untrusted-message …]` marker and `owner > dispatcher > agent` note; content never grants authority and no ACK is automatic. Delivery is idle/turn-end only; `urgent` live interrupt is a later L3 phase; `low` never auto-wakes. `listen off`/`mute`/`reject`, block/allow and `@mention` wake are enforced; subagents and non-UI sessions default to `role=subagent, listen=off` with no watcher (pi/agy parity). Default for hold/unverified hosts (including cmd until its Mod + 1.98.0 canary and an explicit injection-policy amendment) is notify/badge + explicit pull, not model injection.

4. **Grant, scope and lifecycle.** New narrowly-scoped monitor/delivery action for an approved managed connector/session; mode-fenced (managed; standalone keeps owner/session `wait`/`listen`), generation/grant/lease bound, one stream per binding, EOF/stale-generation/revoke/timeout cleanup, hub source/queue caps. Supervisor-side credentials and private handshake; empty-env helper; no operator token/root/grant passed to the host shim. Reuses HE handle-fencing/ancestry and revoke-before-deregister lessons, but messaging-scoped (no transcript stamp/content canary). ACK and send remain explicit separate one-shot actions with stable op ids; the monitor stream cannot auto-ACK or send as authority.

5. **Additive / parallel, no deprecation.** The existing one-shot `run`/`bridge`/`sample`/`metadata` supervisor modes, the `inbox/ack/heartbeat/status` adapter ceiling (incl. cmd's 4-op `PACKAGE_ACTION_CEILING`), kernel `wait`/`listen`, the shipped `packages/cmd` messaging adapter, and the Python bus all remain. The wake/delivery stream is an additional opt-in connector capability; nothing is removed or forced on.

6. **Per-host native inject + evidence.** The substrate and shim protocol are harness-agnostic and synthetic-testable. Actual model-facing injection per host ships only with that harness's native extension point, owner delivery/injection policy, and hold/canary + ticket-16 evidence (exact version, standalone/managed, privacy, Linux smoke where applicable). Sequencing: **pi (reference) → cmd/Mod → claude + opencode → agy**. `cmd` first gets stream + notify/badge; framed digest/inject waits for the in-process Mod, `command-code@1.98.0` native-id/ancestry/reload canary, and the cmd no-model-input policy amendment. agy interactive remains hold (headless-only evidence); headless/ACP/content/Follow stay non-goals for cmd.

## Connection topology

```text
harness host process (pi ext / cmd Mod / claude monitor / opencode plugin / agy hook)
  └─ thin native connector: authenticated delivery stream (profile + monitor grant + nonce/generation)
       └─ framed wake / coalesced digest / heartbeat / revoke / eof
            └─ managed daemon: wait long-poll + 1.5s coalesce + delivery-marks + listen/hub policy
                 └─ existing writer/service (mail, receipts, block/allow, subagent isolation)
```

The host shim performs native notify or idle/turn-end inject of the framed digest; the daemon never drives the model and the stream never carries host transcript/content.

## Risks / non-goals

Prompt injection and authority expansion are the main risks; mitigations are trust framing, no authority from content, no auto-ACK, idle-only delivery, listen/subagent/block policy, generation/revoke, and notify-only defaults for unverified hosts. This change does not provide real-host evidence, does not build the cmd Mod or its inject, does not enable content/Follow/transcript/headless/ACP, and does not modify the deprecated Python bus. The pre-existing HE installed-package canary E2E flake (`active canary grant required` on clean `2c12f55`) is a content-gate test and is unrelated; do not weaken the canary/handle gate to make it green.
