## 1. Identity, package & rollout registration

- [x] 1.1 Add `freehand` to `sid` in `src/common.ts` and audit all principal/session consumers (`src/identity.ts`, `src/domain.ts`, `src/harness.ts`, `tests/`). Register `builtin:harness-freehand` on the shared rollout seam defaulting to `hold`, without altering the four-host `tests/evidence.test.ts` gate or `queue:` managed fence.
- [x] 1.2 Implement `adapters/freehand/decoder.ts` (append-only `log/journal.jsonl` decoder with privacy redaction and gap handling; never reads rewritten `transcript.json`) and `adapters/freehand/main.ts` via `host("freehand", decoder)`. Build stageable `packages/freehand/` in `bin/build.ts` and refresh `SHA256SUMS`.

## 2. Interactive hook & headless worker connector

- [x] 2.1 Implement `connectors/freehand/index.ts`:
  - `on_session_start` hook entrypoint parsing `{"event","session","cwd"}` from `stdin`, opting out non-TTY/subagent sessions (`AGENT_BUS_SUBAGENT=1` / `role=subagent`), and spawning background `DeliveryMonitorClient` → `bin/extensions.ts monitor --mode wake` with owner-PID liveness (`isAlive`) and zero credentials exposed to FreeHand.
  - Headless worker runner consuming `delivery-wake` `digest` frames (policy-gated) and piping daemon-framed untrusted payloads to `freehand -p - --json --resume <id>` via `stdin`, confirming `delivered` only on accept and never auto-ACKing.
  - Optional `pre_bash` guardrail script blocking model `bash` reads of bus credential/profile paths (non-zero exit with concise stderr refusal).

## 3. Synthetic tests & verification

- [x] 3.1 Add `tests/freehand-harness.test.ts`: `freehand:` principal validation; provider independence; interactive `wake`-only monitor (zero body reads, zero model turns, owner-PID liveness, `revoke` terminal); subagent/non-TTY opt-out; headless `-p --resume` `digest` dispatch + confirm-gated `delivered` + no auto-ACK + `hold` refusal of `digest`; `journal.jsonl` append-only decoder + `LEAK_RE` privacy redaction; `pre_bash` guardrail blocks credential path; standalone no-spawn; `acp`/`web`/MCP fail-closed; existing one-shot adapter and four-host gate unchanged.
- [x] 3.2 Run `openspec validate add-freehand-harness --strict`, `npm run check` (`tsc`, `tests/audit.ts`, `cli-docs`, `SHA256SUMS`), and `node --test tests/freehand-harness.test.ts`.

## 4. Real-host qualification (`freehand@0.1.5`)

- [ ] 4.1 On a disposable macOS arm64 root with installed `freehand@0.1.5`, verify `~/.freehand/config.json` `on_session_start` background monitor survival, connector PID ancestry, `log/journal.jsonl` live record shapes, `freehand -p - --json --resume` headless round-trip, zero polling turns, and privacy pass.
- [ ] 4.2 Document `freehand` (default `hold`, operator setup, `pre_bash` guardrail, `acp`/`web` deferred) in `HOSTS.md`/`RELEASE.md`, record separate evidence JSON without altering `tests/evidence.test.ts`, and refresh `SHA256SUMS`.
