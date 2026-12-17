## Why

Microsoft Research's minimalist coding agent harness **FreeHand** (`freehand@0.1.5`, installed locally at `freehand` / `freehand-ai`) cannot participate in cleanroom `agent-bus` messaging, zero-token delivery wake, headless dispatch, or content/Follow observation today. FreeHand is provider-neutral (OpenAI Responses, Anthropic, Copilot, OpenRouter, Gemini, DeepSeek, Ollama, etc.); provider choice does not change harness identity — a FreeHand session using Anthropic is still `freehand:<session-id>`.

Source inspection of `freehand@0.1.5` (`hooks.py`, `session.py`, `cli.py`, `runtime/agent.py`) confirms four high-leverage integration seams:
1. User-only lifecycle hooks in `~/.freehand/config.json` (`on_session_start`, `pre_bash`, `post_bash`, `post_turn`) receiving `{"event","session","cwd"}` on `stdin`, with explicit `TemporaryFile()` plumbing so background processes spawned from hooks survive hook exit.
2. An append-only session journal (`$FREEHAND_HOME/sessions/<id>/log/journal.jsonl`) alongside rewritten `transcript.json`, matching cleanroom's existing append-only `adapters/sdk/host.ts` (`fileStamp` + byte-offset) contract with zero reader changes.
3. First-class headless execution (`freehand -p - --json --resume <SESSION>`), enabling 1-to-1 zero-token headless worker parity with `headless claude`.
4. Additional surfaces (`freehand acp`, `freehand web --background --json`) that must be explicitly classified and gated.

## What Changes

- Add `freehand:<native-id>` to cleanroom principal validation (`src/common.ts` `sid` union) and stage a managed adapter package (`adapters/freehand/{main,decoder}.ts`, `packages/freehand/`), initially defaulting to `hold`.
- Integrate interactive FreeHand with `delivery-wake` via a user-configured `on_session_start` hook + `connectors/freehand/index.ts` spawning the trusted `bin/extensions.ts monitor` stdio helper (supervisor-side credentials, zero polling turns, active `ping`/`pong` liveness, owner-PID survival, subagent/non-TTY opt-out).
- Start interactive FreeHand in metadata-only `wake` mode (zero background body reads, zero model turns) because `post_turn` in `freehand@0.1.5` is observational (`blocking=False`) and cannot spontaneously wake an idle terminal session.
- Add a cleanroom headless worker path (`freehand -p - --json --resume <SESSION>`) consuming `delivery-wake` `digest` frames (behind owner policy + canary evidence) for full zero-token auto-dispatch parity.
- Add an append-only `log/journal.jsonl` decoder (`adapters/freehand/decoder.ts`) for the separate content/Follow observation bridge, gated behind `hold`/`canary`, privacy redaction, `fileStamp`, and drift checks (never conflated with messaging `delivery-wake`).
- Provide an optional `pre_bash` guardrail hook (blocking non-zero exit) to protect supervisor credential files from FreeHand's unsandboxed `bash` tool, and classify `freehand acp` / `freehand web` as deferred/unactivated in v1.

## Capabilities

### New Capabilities

- `freehand-harness`: native `freehand:<native-id>` identity, hook-spawned `delivery-wake` monitoring, headless `-p --resume` zero-token dispatch, append-only `journal.jsonl` observation decoding, `pre_bash` credential hygiene, and version-gated `hold|canary` rollout for `freehand@0.1.5`.

### Modified Capabilities

None. Reuses the existing `adapter-extensions` supervisor contract, the `delivery-wake` monitor substrate, and the landed `phase1-harness-extensions` rollout seams without weakening four-host phase-1 release gates.

## Impact

Cleanroom only: `src/common.ts` (`sid` union), `src/harness.ts` (`freehand` profile + `builtin:harness-freehand` at `hold`), `adapters/freehand/{main,decoder}.ts`, `packages/freehand/`, `connectors/freehand/index.ts` (hook + headless worker runner), `tests/freehand-harness.test.ts`, `HOSTS.md`, `RELEASE.md`, separate evidence JSON, and `SHA256SUMS`. No storage schema migration, no new MCP tools, and no changes to the deprecated Python bus.
