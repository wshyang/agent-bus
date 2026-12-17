## ADDED Requirements

### Requirement: Delivery monitor provides a free model-free wait and coalesced wake
The managed daemon SHALL hold an event-driven delivery subscription (woken on `send` commit, not DB polling) in an isolated socket pool so zero model turns are spent polling. Normal mail SHALL coalesce over ~1.5 s into one idle/turn-end `wake` or `digest`; `urgent` skips coalesce when idle (live interrupt is opt-in L3); `low` never auto-wakes. Existing `peer` listen/pause/block/mute/subagent rules SHALL apply without migration, with no auto-ACK and confirm-gated `delivered` marks.

#### Scenario: Mail wakes without a model polling turn
- **WHEN** an approved host connector holds the delivery monitor and normal mail arrives while the harness is idle (`busy: false`)
- **THEN** the daemon wakes event-driven on `send` commit, coalesces the burst over ~1.5 s, emits one framed `wake` (notify-only) or `digest` (injection-approved), and zero model turns are spent polling while no wake-worthy mail arrives

#### Scenario: Busy-turn crash does not silently lose mail
- **WHEN** mail arrives while the shim reports `busy: true`, or a `digest` frame is sent and the shim disconnects before replying `confirm`
- **THEN** no `delivered` mark is committed for the unconfirmed batch, and a subsequent reconnect re-offers the same mail while durable `inbox` pull remains intact

#### Scenario: Listening off or subagent stays silent
- **WHEN** the session has `listen=false` or `paused=true`, or the peer is a subagent/non-UI session (`nested=true` or `role=subagent`) defaulting to `listen=off`
- **THEN** subagents/non-UI start no monitor and interactive `listen=off` sessions receive no `wake`/`digest` frames, while durable mail and explicit pull remain available; toggling an interactive session back to `listen=on` resumes delivery for undelivered non-low mail

#### Scenario: Low priority and allowlist-muted mail never auto-wake
- **WHEN** only `low` priority mail or allowlist-muted mail (downgraded to `low`) is pending
- **THEN** the monitor does not push an idle/turn-end `wake` or `digest`, and the mail remains pull-only

### Requirement: Opt-in L3 urgent mid-turn interrupt
The daemon SHALL enable live mid-turn interrupt only for hosts in `AIRLOCK_DELIVERY_L3_HOSTS` (default empty; `cmd` hard-excluded). When enabled on a `digest` monitor and urgent mail arrives while `busy: true`, it SHALL bypass the busy hold and emit canonical framed `digest` with `interrupt: true`, confirm-gated and never auto-ACKed. When disabled, busy urgent mail stays held. Pi SHALL route mid-turn `interrupt: true` to `steer`, else `followUp`.

#### Scenario: L3 enabled urgent mail interrupts a busy turn
- **WHEN** a digest monitor's host is listed in `AIRLOCK_DELIVERY_L3_HOSTS`, the shim reports `busy: true`, and urgent mail arrives
- **THEN** the daemon emits a canonical framed `digest` with `interrupt: true` without waiting for idle, and the Pi shim sends it with `deliverAs: "steer"` and `triggerTurn: true`, confirming only after enqueue succeeds and never auto-ACKing

#### Scenario: L3 disabled or non-urgent mail stays held while busy
- **WHEN** the host is not listed in `AIRLOCK_DELIVERY_L3_HOSTS` (including the default empty policy and `cmd`), or the pending mail is normal priority
- **THEN** the daemon keeps the existing busy hold, emits no interrupt digest, and delivers only after the shim reports idle

### Requirement: Delivery monitor is messaging-scoped and cannot reach content authority
The monitor grant SHALL authorize `wake` hints, coalesced `digest` data (when approved), and active `ping`/`pong` liveness only. It SHALL NOT authorize content, Follow, transcript/observation access, `demand`/`publish`/`signal`, send-as-authority, or auto-ACK. It SHALL use a dedicated `DeliveryMonitorRegistry` separate from `src/hub.ts` and the content bridge, leaving existing one-shot actions and grants unchanged.

#### Scenario: Monitor cannot reach content or send authority
- **WHEN** a monitor connection or its host shim requests Follow/content/transcript, `publish`/`demand`/`signal`, send, or auto-ACK
- **THEN** the request is refused and no content ticket, transcript bytes, publication or ACK is produced; ordinary `inbox`/`ack`/`heartbeat`/`status` actions still work through their existing path

#### Scenario: One-shot adapter path and RPC capacity are unchanged
- **WHEN** packages use the existing `run`/`bridge`/`sample`/`metadata` supervisor modes or clients issue `send`/`inbox`/`ack` RPCs while persistent delivery monitors are connected
- **THEN** one-shot handshake, grants, ceiling, deadline and validation behave as before, and active monitors do not consume the 24-slot non-control RPC pending pool

### Requirement: Wake payloads are untrusted framed data and never grant authority
Every `digest` frame SHALL carry canonical untrusted-message framing (`[agent-bus untrusted-message …]` and `owner > dispatcher > agent`) built by the daemon or connector SDK. `wake` frames SHALL carry metadata hints only (no message bodies or background body reads). Mail content never grants authority, and event-driven model turns SHALL occur only in `digest` mode at idle/turn-end for qualified hosts.

#### Scenario: Injected mail cannot elevate authority
- **WHEN** a delivered `digest` message body contains instructions claiming authority, requesting tools/send/ACK, or addressing the model as trusted control
- **THEN** it is delivered only inside the daemon/SDK canonical untrusted frame, is not executed as an instruction, and grants no capability beyond the session's existing scopes

### Requirement: Monitor connections are authenticated, bound and revocable
A delivery monitor SHALL run via the trusted `bin/extensions.ts monitor` stdio helper (keeping credentials supervisor-side, never passed to the shim) with profile, session, nonce/generation/digest handshake, connector fencing, and one active stream per binding. Active `ping`/`pong` SHALL be required to renew `peer.seen`. Revocation or stale generation SHALL terminate without reconnect; transient EOF may reconnect with backoff. Standalone stays CLI/`wait`/`listen` only.

#### Scenario: Stale or revoked monitor is denied
- **WHEN** the grant is revoked, the generation is retired, the connector handle/ancestry no longer matches, the host exits, or `pong`/lease expires
- **THEN** subsequent frames or renewal are refused, the stream and its queues are torn down, the shim does not auto-reconnect on `revoke`/stale-generation, and durable mail/receipts survive for an authorized client

#### Scenario: Standalone does not spawn the managed monitor
- **WHEN** a standalone root requests the managed monitor/adapter path
- **THEN** no supervisor helper or managed connection is spawned and no mode/root/profile fallback occurs; ordinary standalone CLI messaging and owner/session `wait`/`listen` remain available

### Requirement: Host shims are gated by native capability and evidence
The host-shim protocol is harness-agnostic, but native `digest` inject SHALL ship per harness only where the extension point, owner injection policy, and hold/canary evidence pass (sequence: pi → cmd/Mod → claude + opencode → agy). cmd v1 SHALL be manual pull + heartbeat only; cmd v1.5 SHALL be metadata-only `wake`; framed `digest` inject SHALL wait for the Mod, 1.98.0 canary, policy amendment and evidence. Synthetic tests do not qualify a real host.

#### Scenario: Unverified host stays wake-only
- **WHEN** a host lacks native inject support, owner injection policy, or passing hold/canary evidence — including cmd before its Mod/1.98.0 qualification
- **THEN** the daemon permits at most metadata-only `wake` frames (local notification/badge + explicit pull) and refuses `digest` mode, without reading bodies into model context or claiming live delivery parity

#### Scenario: pi reference shim preserves idle Python delivery behavior in Phase 1
- **WHEN** the pi host shim is connected in approved `digest` mode and listening is enabled
- **THEN** urgent mail skips the 1.5 s coalesce delay and delivers immediately at idle (`followUp`), normal mail is coalesced over 1.5 s into one `followUp` at idle, `low` is pull-only, and subagent/non-UI or listen-off sessions receive no wakes; mid-turn urgent `steer` occurs only when the host is opted into L3
