## ADDED Requirements

### Requirement: Command Code identity names the interactive harness
Cleanroom SHALL recognize `cmd:<native-id>` using the existing principal format. Provider and model selection SHALL NOT affect harness identity. The operator SHALL verify the actual `cmd` host and native ID before provisioning. The daemon SHALL verify the live process binding, not infer executable identity. A Mod report SHALL NOT provision or replace a binding.

#### Scenario: Harness and provider are independent
- **WHEN** a Pi session selects a Command Code provider and an interactive `cmd` session selects a non-Command Code provider
- **THEN** the Pi session remains `pi:<native-id>` and the operator may provision the independently verified `cmd` session as `cmd:<native-id>`

#### Scenario: Binding evidence does not match
- **WHEN** no operator binding exists, the native ID is absent, malformed or wrong, the connector is outside the registered live process tree, or the project or grant generation does not match
- **THEN** the adapter cannot bind, renew or act under that binding and no replacement identity is provisioned automatically

### Requirement: Managed Command Code integration is explicit and pull-only
The optional Mod and managed adapter SHALL require operator activation, digest approval and the existing bounded supervisor. The adapter SHALL allow only scoped status, manual inbox, explicit ACK and heartbeat. It SHALL NOT add harness launch, resume, prompting, transcript access, observation, workflow, queue or MCP capabilities.

#### Scenario: Manual pull and ACK without a model turn
- **WHEN** a separately authorized client sends a message to a bound `cmd` session and the operator opens its inbox
- **THEN** scoped mail is displayed locally with no model admission and stays unread until explicitly ACKed; if an ACK reply is lost, a retry using the original operation ID recovers the receipt under current authorization

#### Scenario: The package and supervisor enforce the operation ceiling
- **WHEN** a Command Code manifest includes an operation outside the four allowed operations, or a request exceeds the ceiling, catalogue scope or approved grant or uses a retired generation
- **THEN** inspection and staging reject the excess manifest, and the supervisor rejects the excess grant or request before execution, without affecting unrelated hosts

#### Scenario: Operator verifies the Mod artifact before loading
- **WHEN** the exact staged Mod artifact is missing or its hash differs from the approved manifest
- **THEN** the operator does not load it or activate the profile; supervisor approval of the adapter alone does not attest the Mod loaded by `cmd`

#### Scenario: Standalone does not spawn the managed adapter
- **WHEN** an operator requests the Command Code adapter in standalone mode
- **THEN** the native adapter is unavailable without spawning it or switching modes, and ordinary authorized standalone CLI messaging remains usable

### Requirement: Native liveness is maintained outside model turns
For an enabled and verified binding, the Mod SHALL renew it independently of model turns. Only one current Mod instance per binding SHALL emit heartbeat; reload, session change, revocation and host exit SHALL retire or fence stale work. Transport liveness alone SHALL NOT prove host liveness.

#### Scenario: Idle renewal survives reload without duplicate producers
- **WHEN** an approved idle `cmd` session is reloaded without changing its bound native ID
- **THEN** the old instance cannot start another request, its outstanding work is cancelled or drained before the replacement starts, and renewal continues without reading or acknowledging mail

#### Scenario: Revocation stops renewal
- **WHEN** the operator revokes the adapter before deregistering the host while the Mod is still running
- **THEN** a late heartbeat cannot renew or revive the session

### Requirement: Command Code activates a single classified connection
The bus and Command Code expose several connection types. This change SHALL activate only the operator-approved interactive Mod plus the existing managed supervised adapter for a bound `cmd` session. Hooks, headless/ACP, native messaging and MCP/provider surfaces SHALL NOT register, bind, heartbeat, pull, bridge or mint authority, and SHALL NOT form a second producer; headless and ACP remain unverified and unbound.

#### Scenario: Alternative host surfaces do not bind or produce
- **WHEN** command hooks fire, a headless or ACP `cmd` process runs, or Command Code built-in session messaging is used without the approved interactive Mod binding
- **THEN** no bus session, heartbeat or pull is started from that surface, no native messaging is bridged, and a hook, headless or ACP process cannot register, replace or revive the binding; the existing interactive binding and durable CLI access are unaffected

#### Scenario: No parallel producer across hooks, reload or overlapping children
- **WHEN** hooks and the Mod are both present, or a session reload, headless child or host exit overlaps the live Mod timer
- **THEN** only the single approved Mod instance emits heartbeat or pull, stale or overlapping children are fenced or drained, and no detached helper outlives the host or replays a retired grant

### Requirement: Command Code content, queue and rollout connections stay gated
No content profile, decoder, transcript reader, `demand`/`publish`/`signal`, Follow lease, `queue:cmd` route or new MCP tool SHALL be enabled for Command Code; scoped inbox, ACK and heartbeat over the supervised connection remain available. The rollout seam and native connector/bridge are reused only via published contracts; managed native rollout stays gated on `phase1-harness-extensions` 6.2–6.3 and at `hold` until that merges and qualifies.

#### Scenario: Content, queue and transport connections stay closed
- **WHEN** a Command Code package, Mod or MCP client requests `signal`, `demand`, `publish`, Follow, observation, a transcript reader, a `queue:cmd` route or a new MCP tool
- **THEN** the request is refused or absent and no `synthetic.cmd-*` content source is registered, while scoped inbox, explicit ACK and heartbeat over the supervised managed connection continue to work

### Requirement: Command Code qualification is independent and version-specific
The shared rollout gate SHALL own the Command Code profile, initially at `hold`. Promotion SHALL require operator opt-in and exact-version evidence on disposable macOS arm64. Operators SHALL verify version and artifact at activation and rebind. The phase-1 package set, Pi first-witness requirement and content gates SHALL remain unchanged.

#### Scenario: Promotion requires applicable evidence in both modes
- **WHEN** an operator requests promotion for a specific version
- **THEN** evidence must cover managed pre-turn binding and connector ancestry, scoped pull and ACK, idle renewal, reload, denial cases, zero model-run and model-request events, and standalone CLI messaging and native-adapter refusal

#### Scenario: Missing or mismatched activation evidence keeps the profile at hold
- **WHEN** version or artifact evidence is missing or mismatched at activation or rebind, or the operator plans a host or Mod change
- **THEN** normal native admission stays or returns to audited `hold` until the exact version and artifact are verified again; authorized CLI access and other hosts continue without mail loss

### Requirement: Command Code delivery wake and model injection are phased and gated
The v1 Command Code adapter and Mod SHALL surface only status, manual inbox pull, explicit ACK and heartbeat, with no watcher, badge, model injection or turn start. Metadata-only `wake` badges (v1.5, zero body reads/turns) and framed idle `digest` injection (v2) via the `delivery-wake` Mod shim are SEPARATE later phases; v2 additionally requires the Mod, an owner injection-policy amendment, and `command-code@1.98.0` canary evidence. Headless/ACP/content/Follow and L3 interrupt stay non-goals.

#### Scenario: No watcher, badge or model injection in the v1 messaging slice
- **WHEN** mail arrives for a cmd session with only the v1 messaging adapter/Mod heartbeat active and no `delivery-wake` shim enabled
- **THEN** no background watcher runs, no badge or body read occurs, no model turn is started, and mail stays unread until the operator explicitly opens the inbox

#### Scenario: Future digest inject stays gated behind wake-only default
- **WHEN** a `delivery-wake` Mod shim requests idle `digest` injection before owner policy approval or the 1.98.0 Mod canary/evidence is complete
- **THEN** `digest` mode is refused and cmd stays at most on metadata-only `wake` (notify/badge plus explicit pull, zero body reads); the generic delivery stream grants no content, Follow, transcript, send-authority or automatic ACK

**Amendment (2026-12-24): owner injection-policy approval and shim landing.** The owner granted the cmd idle/turn-end framed-digest injection-policy amendment, and the v2 Mod shim client is implemented in `connectors/cmd/index.ts` (`mode: "digest"`, daemon-framed `digest` to `sendUserMessage`/`prompt.submit`, `state busy`/`confirm`, lease and reload teardown; metadata-only `wake`/notify remains the default). This approves the policy and lands the synthetic, unit-tested shim path only. It is NOT 1.98.0 Mod canary evidence, standalone/Linux/privacy evidence, hold-to-canary promotion, or auto-approval: the managed daemon/helper runtime authorization for a live hold cmd session stays fail-closed (the `AIRLOCK_DELIVERY_DIGEST_HOSTS` cmd exclusion in `src/service.ts`, the `bin/extensions.ts` cmd digest refusal, cmd outside `HARNESS_HOSTS`, and the `delivery-wake` gate test all remain), L3 interrupt stays cmd-excluded, and content/Follow/transcript/`demand`/`publish`/`signal`/`queue:cmd`/MCP stay closed.

#### Scenario: Amended policy still leaves live managed digest gated on canary and promotion
- **WHEN** the owner has granted the injection-policy amendment and the cmd shim requests `digest` mode, but no `command-code@1.98.0` in-process Mod canary, native-id/ancestry/reload evidence, standalone/Linux/privacy evidence, or hold-to-canary promotion exists
- **THEN** the synthetic shim injects canonical framed digest in tested/opt-in conditions and confirms the batch, while the managed daemon/helper still refuses a live hold cmd digest stream, cmd remains outside the canary host set and L3, and no evidence or host promotion is claimed; durable explicit `inbox`/`ack`/`heartbeat`/`status` pull is unchanged
