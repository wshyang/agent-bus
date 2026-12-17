## ADDED Requirements

### Requirement: FreeHand identity names the harness independently of provider
Cleanroom SHALL recognize `freehand:<native-id>` using the existing principal format. Provider and model selection (`--provider`, `--model`, `config.json`) SHALL NOT affect harness identity. The operator SHALL verify the FreeHand host and native session ID (from `on_session_start` / `$FREEHAND_HOME/sessions/<id>`) before provisioning; hooks SHALL NOT auto-provision or replace bindings.

#### Scenario: Provider choice does not change FreeHand identity
- **WHEN** a FreeHand session runs with Anthropic, OpenAI, or Ollama and a Pi session uses the same provider
- **THEN** the FreeHand session binds as `freehand:<native-id>` and the Pi session remains `pi:<native-id>`

#### Scenario: Invalid or mismatched binding is refused
- **WHEN** no operator binding exists, the native ID is missing/wrong, the connector is outside the registered process tree, or the grant generation is retired
- **THEN** the monitor and adapter cannot bind, renew, or act, and no replacement identity is provisioned automatically

### Requirement: Interactive FreeHand uses wrapper-owned wake monitoring with zero polling turns
Interactive FreeHand SHALL connect via the operator-registered wrapper (`launchFreehandWithMonitor`) owning both `freehand` and `bin/extensions.ts monitor --mode wake` in the same process tree (preventing `ppid=1` reparenting from detached hooks). Zero model turns SHALL be spent polling, zero bodies read in the background, and credentials SHALL stay supervisor-side. Non-TTY/subagent runs SHALL start no monitor.

#### Scenario: Interactive FreeHand receives metadata-only wake without polling
- **WHEN** an approved interactive FreeHand session holds `extensions.ts monitor --mode wake` and normal mail arrives while listening is on
- **THEN** the shim receives a metadata-only `wake` frame (no message bodies, no model turn started) and notifies the operator to pull via explicit `inbox` and `ack`

#### Scenario: Subagent or standalone FreeHand spawns no managed monitor
- **WHEN** a nested/subagent FreeHand process starts or FreeHand runs against a standalone bus root
- **THEN** no managed monitor or adapter child is spawned, no mode/root fallback occurs, and ordinary CLI messaging remains available

### Requirement: Headless FreeHand worker supports policy-gated zero-token digest dispatch
When owner injection policy and canary evidence pass, the `connectors/freehand/` headless worker SHALL consume `delivery-wake` `digest` frames and dispatch daemon-framed untrusted payloads to `freehand -p - --json --resume <id>` via `stdin`. Delivery SHALL commit `delivered` only after explicit `confirm`, SHALL NEVER auto-ACK, and SHALL refuse `digest` mode while the host remains at `hold`.

#### Scenario: Headless worker dispatches framed digest and preserves explicit ACK
- **WHEN** an approved headless FreeHand worker receives a coalesced `digest` frame
- **THEN** it pipes the canonical `[agent-bus untrusted-message …]` payload to `freehand -p - --json --resume <id>`, confirms `delivered` only upon accept, and leaves mail unacked until explicit `ack`

#### Scenario: Unapproved host cannot enable headless digest mode
- **WHEN** a FreeHand connector requests `digest` mode without owner injection policy approval
- **THEN** the daemon refuses `digest` mode and permits at most metadata-only `wake`

### Requirement: FreeHand content observation reads append-only journal.jsonl separately from messaging
FreeHand Content/Follow observation SHALL decode only the append-only `$FREEHAND_HOME/sessions/<id>/log/journal.jsonl` via `adapters/freehand/decoder.ts` on the existing `fileStamp` + byte-offset contract, never rewritten `transcript.json`. It SHALL stay strictly separated from `delivery-wake`, apply `LEAK_RE` privacy redaction and drift guards, and default to `hold`.

#### Scenario: Append-only journal decodes safely without touching messaging grants
- **WHEN** `bin/extensions.ts bridge` reads a FreeHand `log/journal.jsonl` under an approved content grant
- **THEN** LF-complete records are decoded with privacy redaction and handle fencing, while a `delivery.monitor` grant cannot read `journal.jsonl` or mint content tickets

### Requirement: FreeHand surfaces are classified and hardened fail-closed
Only the interactive hook (`wake`), headless `-p --resume` worker (policy-gated `digest`), and separate `journal.jsonl` content bridge SHALL be activated. `freehand acp`, `freehand web`, and `/mcp` SHALL NOT bind, heartbeat, or form a second producer in v1. An optional `pre_bash` guardrail hook SHALL block unsandboxed model `bash` commands targeting bus credential files.

#### Scenario: Unactivated surfaces cannot bind or produce
- **WHEN** `freehand acp`, `freehand web`, or an MCP client runs without an approved binding
- **THEN** no bus monitor, heartbeat, or second producer is started, and no new MCP tool is exposed

#### Scenario: pre_bash guardrail blocks bus credential access
- **WHEN** a FreeHand model invokes `bash` attempting to read supervisor bus profile/token files with the `pre_bash` guardrail enabled
- **THEN** the hook exits non-zero and blocks the command before execution
