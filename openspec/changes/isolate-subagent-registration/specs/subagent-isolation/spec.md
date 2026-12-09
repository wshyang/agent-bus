# Spec Delta

## Purpose

Prevent harness-spawned subagents from polluting peer discovery, receiving project broadcasts, or being held open by `agy` Stop hooks.

## ADDED Requirements

### Requirement: Subagent Registration Isolation in Adapters
When a harness adapter detects a subagent session (`agy` hook payload indicating a subagent/parent conversation, `pi` running without UI `!ctx.hasUI` when `AGENT_BUS_LISTEN` is unset, or explicit `AGENT_BUS_SUBAGENT=1`), it SHALL register the session with `role="subagent"` and `listen_mode="off"` rather than `role="peer"` and `listen_mode="normal"`.

#### Scenario: Headless pi subagent does not listen by default
- **WHEN** a `pi` deputy spawns a child `pi` subagent (`ctx.hasUI === false`) without `AGENT_BUS_LISTEN` set
- **THEN** the `pi` adapter registers it as `role=subagent, listen=off` and does not start a spool watcher

#### Scenario: Explicit AGENT_BUS_LISTEN overrides non-UI default
- **WHEN** a non-UI `pi` session starts with `AGENT_BUS_LISTEN=normal` and `AGENT_BUS_ROLE=worker`
- **THEN** the `pi` adapter honors the explicit env vars and registers `role=worker, listen=normal`

### Requirement: Agy Stop Hook Never Traps Subagents
The `agy` `Stop` hook (`adapters/agy/hooks/bus-hook.py`) SHALL return `{}` (allow termination) without blocking or prompting to arm `agent-bus wait` whenever the session's `role == "subagent"`, `listen_mode == "off"`, or the hook payload marks the conversation as a subagent.

#### Scenario: Agy read-only review subagent finishes cleanly
- **WHEN** an `agy` subagent completes its turn with `terminationReason == "NO_TOOL_CALL"`
- **THEN** `bus-hook.py` outputs `{}` and does not emit a `decision: "continue"` waiter prompt

### Requirement: Default Peers and Broadcasts Exclude Subagents
`agent-bus peers` (without `--all`) SHALL exclude sessions with `role == "subagent"`. `agent-bus peers --all` SHALL include them. Project broadcasts (`--to project:<slug>`) SHALL skip sessions with `role == "subagent"` or `listen_mode == "off"`.

#### Scenario: Peers list shows only routable team members
- **WHEN** `AAI3` has 1 `agy` orchestrator (`role=peer`), 5 `pi` deputies (`role=peer`), and 20 active `pi` subagents (`role=subagent`)
- **THEN** `agent-bus peers --project AAI3` returns only the 6 non-subagent sessions, while `agent-bus peers --project AAI3 --all` returns all 26

#### Scenario: Project broadcast skips subagents
- **WHEN** a peer sends a message to `project:AAI3`
- **THEN** no message row is fanned out to any session with `role == "subagent"` or `listen_mode == "off"`
