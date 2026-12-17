## Why

Command Code's interactive `cmd` harness cannot participate in cleanroom messaging as a native session today. Command Code also sells API access and ships provider extensions for other harnesses. Those are model routes, not harnesses: a Pi session using the Command Code provider is still Pi, and `cmd` using another provider is still Command Code.

## What Changes

- Add `cmd:<native-id>` and a separately staged managed adapter for interactive `cmd`, with an explicitly loaded, operator-approved local mod. Reuse the cleanroom supervisor, grants, binding, receipts, and rollout controls.
- Start with status, manual inbox pull, explicit ACK, and native heartbeat outside model turns. No background inbox reads or model wake. Users can send and reply through existing authorized CLI paths; the mod does not add those operations.
- Default to `hold`. Qualify `command-code@1.98.0` on authorized disposable macOS arm64. Require operator verification of the exact installation, staged Mod and new process binding at activation and rebind; return to hold before a known host or Mod change. This slice does not detect upstream upgrades automatically. Standalone retains its ordinary CLI path, not a native adapter path.
- Do not add Follow, transcript access, content or metadata projection, queue/worker routing, headless or ACP integration, new MCP tools, or changes to the deprecated agent-bus implementation. This is a separate follow-on, not a change to the four-harness phase-1 release gate or Pi's first-witness status.
- Classify the multiple bus and host connection types — standalone in-process CLI vs managed daemon/Unix-socket supervisor vs MCP stdio; the supervised one-shot package vs the in-process extension seam vs the unmerged HE native connector/rollout; and the cmd Mod vs command hooks/headless/ACP/native messaging vs content/Follow — and activate only the managed interactive Mod plus the existing supervised adapter, reusing or explicitly deferring/refusing the rest with fail-closed tests. This consolidates the in-flight `add-commandcode-harness` draft with the earlier `phase2-commandcode-harness` branch proposal (`cmd:` id, adapter-extensions-only); the `cmd` wire id and `1.98.0` pin are decided, while the HE 6.2–6.3 rollout dependency and exact-host canary evidence remain the open confirmations recorded in `design.md`.

## Capabilities

### New Capabilities

- `commandcode-harness`: native session identity, explicitly scoped managed pull and ACK, outside-turn liveness, and version-gated rollout for interactive `cmd`.

### Modified Capabilities

None. The `commandcode-harness` delta defines the follow-on’s narrower package ceiling and qualification rules; it does not change the shared adapter contract or phase-1 rollout requirements.

## Impact

Cleanroom only: principal validation, package build/staging and supervisor grant checks, host-side Mod, shared rollout registration, and separate follow-on evidence. Implementation depends on the completed per-host rollout controls and Pi managed witness (`phase1-harness-extensions` tasks 6.2–6.3). No new kernel dependency, public wire operation, or storage schema is proposed.
