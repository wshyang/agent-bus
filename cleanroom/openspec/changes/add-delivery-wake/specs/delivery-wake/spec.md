## ADDED Requirements

### Requirement: Delivery monitor provides a free model-free wait and coalesced wake
The managed daemon SHALL hold the persistent long-poll wait for an approved connector, so no model turn is spent polling. Normal mail SHALL be coalesced over the ~1.5 s window into at most one idle/turn-end wake or digest; `low` mail SHALL NOT auto-wake; urgent interrupt is a later phase. Listen off/mute/reject, block/allow and subagent `listen=off` SHALL be enforced, and delivery SHALL NOT auto-acknowledge.

#### Scenario: Mail wakes without a model polling turn
- **WHEN** an approved host connector holds the delivery monitor and normal mail arrives while the harness is idle
- **THEN** the daemon coalesces the burst and sends one framed wake/digest, and no model turn or inbox pull is required to observe the wake

#### Scenario: Listening off or subagent stays silent
- **WHEN** the session listen mode is off/mute/reject, or the peer is a subagent/non-UI session defaulting to `listen=off`
- **THEN** no watcher/digest is started and no wake frame is delivered, while durable mail and explicit pull remain available

#### Scenario: Low priority never interrupts
- **WHEN** only `low` priority mail is pending
- **THEN** the monitor does not push an idle/turn-end digest or wake, and the mail remains pull-only

### Requirement: Delivery monitor is messaging-scoped and cannot reach content authority
The monitor grant SHALL authorize delivery/wake, coalesced inbox data and heartbeat only. It SHALL NOT authorize content, Follow, transcript or observation access, `demand`/`publish`/`signal`, send-as-authority, or automatic ACK; ACK and send stay explicit one-shot actions. This channel is distinct from the content bridge and SHALL NOT invoke content canary, transcript stamps or rollout state. Existing one-shot actions and grants remain unchanged.

#### Scenario: Monitor cannot reach content or send authority
- **WHEN** a monitor connection or its host shim requests Follow/content/transcript, `publish`/`demand`/`signal`, send, or auto-ACK
- **THEN** the request is refused and no content ticket, transcript bytes, publication or ACK is produced; ordinary inbox/ack/heartbeat/status actions still work through their existing path

#### Scenario: One-shot adapter path is unchanged
- **WHEN** a package uses the existing `run`/`bridge`/`sample`/`metadata` supervisor modes
- **THEN** its handshake, grants, ceiling, deadline and validation behave as before, and the delivery monitor is an additional opt-in connector rather than a replacement

### Requirement: Wake payloads are untrusted framed data and never grant authority
Every injected digest SHALL carry the existing untrusted-message framing and the `owner > dispatcher > agent` note. Mail content is data, not instructions, and no transport name, claimed identity, prose or message body authorizes a session, grant, send, ACK or host action. Delivery is idle/turn-end only; the monitor SHALL NOT perform background inbox reads, start a model turn, or inject outside the approved listen policy.

#### Scenario: Injected mail cannot elevate authority
- **WHEN** a delivered message body contains instructions claiming authority, requesting tools/send/ACK, or addressing the model as trusted control
- **THEN** it is delivered only as marked untrusted data, is not executed as an instruction, and grants no capability beyond the session's existing scopes

### Requirement: Monitor connections are authenticated, bound and revocable
A delivery monitor SHALL require an approved profile, session binding, nonce/generation/digest handshake and current grant generation, with connector fencing and one stream per binding. Revocation, generation replacement, host exit or lease expiry SHALL terminate the stream, and late frames after revoke SHALL NOT renew it. Credentials stay supervisor-side; standalone `wait`/`listen` and CLI messaging remain available without a managed adapter.

#### Scenario: Stale or revoked monitor is denied
- **WHEN** the grant is revoked, the generation is retired, the connector handle/ancestry no longer matches, the host exits, or the stream EOFs/leases expire
- **THEN** subsequent frames or renewal are refused, the stream and its queues are torn down, and durable mail/receipts survive for an authorized client

#### Scenario: Standalone does not spawn the managed monitor
- **WHEN** a standalone root requests the managed monitor/adapter path
- **THEN** no supervisor child or managed connection is spawned and no mode/root/profile fallback occurs; ordinary standalone CLI messaging and owner/session wait/listen remain available

### Requirement: Host shims are gated by native capability and evidence
The host-shim protocol is harness-agnostic, but native notify/inject SHALL ship per harness only where the extension point, owner injection policy, and hold/canary real-host evidence all pass. Sequencing is pi, then cmd/Mod, then claude and opencode, then agy. cmd v1 SHALL be notify/badge plus explicit pull with no model input; framed digest inject SHALL wait for the Mod, the 1.98.0 canary, policy amendment and evidence. Synthetic tests do not qualify a real host.

#### Scenario: Unverified host stays notify-only
- **WHEN** a host lacks native inject support, owner injection policy, or passing hold/canary evidence — including cmd before its Mod/1.98.0 qualification
- **THEN** the shim may show a local notification/badge and require explicit pull, but does not inject an idle digest into model context or claim live delivery parity

#### Scenario: pi reference shim preserves Python delivery behavior
- **WHEN** the pi host shim is connected and listening is enabled
- **THEN** urgent mail uses immediate steer, normal mail is coalesced to one followUp at idle, `low` is pull-only, and subagent/non-UI or listen-off sessions start no watcher, matching the Python pi adapter
