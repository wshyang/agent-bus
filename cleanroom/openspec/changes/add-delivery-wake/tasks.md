## 1. Kernel delivery monitor substrate

- [x] 1.1 Register managed-only, non-MCP `delivery.monitor` in `src/registry.ts` (adapter scope, `modes: { standalone: false, managed: true }`, mode option `wake | digest` with daemon policy enforcement refusing `digest` on unverified/hold hosts); keep `wait`/`listen` owner/session and `heartbeat` non-MCP; do not grant content/Follow/transcript/`demand`/`publish`/`signal`/`observe`, send-as-authority, or auto-ACK.
- [x] 1.2 Add dedicated streaming socket pool + bidirectional JSONL frame routing in `src/wire.ts` and `src/executor.ts`: route `delivery.monitor` into a separate `monitors` map (`MAX_MONITORS = 32`, `server.maxConnections = 96`) so persistent streams never consume the 24-slot non-control RPC `pending` pool; lift the 3 s single-RPC timer in favor of active `ping` (30 s) / `pong` (10 s) liveness.
- [x] 1.3 Implement `src/delivery.ts` (`DeliveryMonitorRegistry`, completely separate from `src/hub.ts`): event-driven wake hooked to `send()` commit in `executor.ts`/`service.ts` (no 50 ms DB polling; 5 s / idle-transition backstop only), 1.5 s coalesce window for `normal` (0 ms for `urgent` when idle), `WAIT_BATCH_BYTES = 60000` batch cap with `truncated`/`remaining`, `busy: true` deferral, and confirm-gated `delivered` mark commits (`confirm {batchId}` within 5 s before marking `delivered`).
- [x] 1.4 Enforce cleanroom policy mapping with zero storage migration: `peer.listen === false || peer.paused` (`off`), `mail.muted` downgraded to `low` (`mute`), `peer.block` (`reject`), `@mention` board wake, `peer.nested || role === "subagent"` (`listen=off`, refused/no watcher), `low` never auto-wakes, dynamic `listen` off → on re-evaluation, metadata-only `wake` frames (no bodies) vs canonical daemon-framed `digest` frames (`[agent-bus untrusted-message …]` + `owner > dispatcher > agent`).
- [x] 1.5 Bind profile + session/handle + private nonce/generation/digest, connector handle-fence/ancestry, one active stream per `(project, session)` binding (duplicate live open refused fail-closed), active `pong`-gated `peer.seen` updates, and terminal `revoke`/stale-generation teardown; keep existing one-shot `run`/`bridge`/`sample`/`metadata` paths, grants, ceilings and 4 s lifecycle unchanged.

## 2. Supervisor helper, SDK connector + synthetic tests

- [x] 2.1 Add trusted `bin/extensions.ts monitor` stdio helper (reads supervisor-side `credentials(...)`, authenticates to `bus.sock`, relays only framed JSONL `wake`/`digest`/`ping`/`revoke`/`eof` ↔ `state`/`confirm`/`pong`/`close`, never exposes tokens/root/grants to the host shim; no long-lived untrusted adapter child) plus a thin `adapters/sdk` connector client with bounded backoff reconnect on transient EOF and terminal stop on `revoke`/stale-generation.
- [x] 2.2 Synthetic daemon + fake connector tests (`tests/delivery-wake.test.ts`): zero polling turns + event-driven wake on `send` commit; 1.5 s `normal` coalesce + 0 ms `urgent` at idle; `low` & allowlist-muted never wake; `listen=off`/`paused`, `block`, `@mention`, dynamic `listen` off→on, subagent `nested` refused; `busy: true` hold + disconnect-before-`confirm` leaves `delivered` unmarked and re-offers on reconnect; `wake` metadata-only (no bodies) vs `digest` canonical untrusted framing + no authority; no auto-ACK; monitor cannot content/Follow/transcript/publish/demand/signal/send/ACK; `src/hub.ts` untouched; 32 monitors do not starve 24-slot RPC `pending` pool; active `pong` required for `peer.seen`; `revoke`/stale-generation terminal no-reconnect; one stream per binding; standalone no-spawn; one-shot adapter + no-extensions/kernel-only fallback unchanged.
- [x] 2.3 `openspec validate add-delivery-wake --strict`; `npm run check` (`tsc`, `tests/audit.ts`, `cli-docs`, `shasum -a 256 -c SHA256SUMS`); `node bin/build.ts` + checksum refresh if package/SDK inputs change.

## 3. pi reference host shim (first)

- [x] 3.1 Port `adapters/pi/index.ts` watcher/delivery to the `extensions.ts monitor` stdio helper + SDK client: send `state {busy}` on turn start/end, `confirm {batchId}` on enqueue, `pong` on `ping`; deliver `urgent` immediately at idle (`followUp`, deferring mid-turn `steer` to L3), `normal` 1.5 s coalesced `followUp` at idle, `low` never, subagent/non-UI no monitor, `/bus-listen` toggle, idle/compaction hooks; use daemon-framed `digest` text, no auto-ACK.
- [x] 3.2 Synthetic connector coverage for the pi shim; real pi native inject recorded only behind host evidence/hold.

## 4. cmd / Mod shim

- [x] 4.1 v1.5 notify-only: Mod spawns `extensions.ts monitor --mode wake` (metadata-only `wake` frames, zero body reads, zero model turns); renders local notification/badge and relies on explicit `inbox`/`ack`/`heartbeat` (existing 4-op ceiling).
- [x] 4.2a cmd v2 digest **shim client + owner amendment** (2026-12-24): owner injection-policy amendment granted; `connectors/cmd` implements `mode:"digest"` framed idle/turn-end injection (`sendUserMessage`/`prompt.submit`), `busy`/`confirm`, lease/reload teardown, wake default, and a fake-client unit test; OpenSpec `add-commandcode-harness` amendment recorded. Synthetic client only — the managed runtime gate stays fail-closed (4.2b).
- [ ] 4.2b cmd managed runtime activation: remove the `AIRLOCK_DELIVERY_DIGEST_HOSTS`/`extensions.ts` cmd digest refusal and promote only after the in-process flat `mod.js` + `command-code@1.98.0` native-id/ancestry/reload canary, standalone/Linux/privacy + zero-model-run evidence, and explicit owner hold-to-canary promotion; no headless/ACP/content/Follow; L3 stays cmd-excluded.

## 5. claude + opencode shims

- [x] 5.1 Port OpenCode ESM plugin (`promptAsync`, idle/busy `state`, compaction) to `extensions.ts monitor`. For Claude Code, explicitly verify and document the idle-wake seam (background monitor + host-native idle input/notify seam vs. turn-boundary `SessionStart`/`Stop` hook fallback, since hooks alone do not fire while idle); preserve owners/PID survival and subagent isolation; real-host evidence/hold; zero MCP.

## 6. agy shim

- [x] 6.1 Port `hooks/bus-hook.py` + `Stop` `decision:"continue"` blocking wait to the cleanroom monitor/wait path; subagent/`listen=off` returns no waiter; document turn-end blocking semantics vs interactive `agy` `hold` (headless-only evidence).

## 7. L3 live interrupt + qualification/docs

- [x] 7.1 After idle `digest` delivery is proven and owner policy/evidence allows, add L3 urgent mid-turn interrupt (`deliverAs: "steer"` on Pi and equivalent host seams) with the same canonical framing, `confirm`, grant, revoke and evidence model. Implemented behind explicit opt-in `AIRLOCK_DELIVERY_L3_HOSTS` (default empty, `cmd` hard-excluded): busy urgent emits `digest` with `interrupt: true`, and Pi routes `interrupt` mid-turn to `steer`; synthetic tests cover disabled hold vs enabled steer + confirm/no-auto-ACK.
- [ ] 7.2 Per-host qualification: exact-version canary, owner opt-in, ticket-16/Linux smoke, standalone/managed and privacy evidence; default `hold`; do not weaken canary/content gates. Update `HOSTS.md`/`RELEASE.md` and separate evidence; refresh `SHA256SUMS`.
