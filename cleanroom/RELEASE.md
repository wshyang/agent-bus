# Release decision · private evaluation only

**Hold rollout.** This is a clean-room, testable implementation of a subset of the contract. Release gates remain open. The tests are representative, with several conformance cases per test in places. The 178 scenario titles in evidence/scenarios.tsv describe the target contract. Their presence says nothing about passing. No preexisting Agent Bus source, tests, Git metadata, source pointers, actual transcripts or comparison runtime were used. No host launch, account installation, publication or mutation of live state occurred.

## Evidence

Final combined run passed 39 of 39 tests with zero skipped or cancelled. Strict TypeScript and static audit passed on 77 files. Strict validation of the pending OpenSpec change also passed. No real-host acceptance or exact legacy parity is inferred.

Build and test environment was Linux 6.18.64 x86-64, local overlay, util-linux flock 2.41.5, Node 24.22.3, SQLite 3.54.1, npm 11.19.1, TypeScript 5.9.3, @types/node 24.19.5 and Zod 4.1.12. The compiler template retains every constraint. The include set also checks assembled TypeScript package files. tests/audit.ts rejects unsafe syntactic escapes, selected execution forms and disallowed static network imports. Its compiler fixtures exercise unchecked array access, implicit any, catch narrowing and absent-only optionals. This is a targeted AST audit. It cannot prove total semantic validation of every ingress.

The machine logs are in evidence/. Run the README commands for the final revision. The source archive omits node_modules. Manifest hashes bind the actual staged artifacts to their full file sets. Verify the archive after extraction with `sha256sum -c SHA256SUMS` before rebuilding.

| TDD slice | Initial observed failure | Subsequent evidence |
| --- | --- | --- |
| Core and compatibility | red-core.txt, missing public entry and red-scope.txt, valid principal rejected | unix.txt, suite.txt |
| Policy, atomicity and storage | red-policy.txt, no CLI or service | unix.txt, suite.txt |
| Stdio | red-core.txt, absent executable, red-mcp-error-shape.txt, test read a JSON-RPC error as success | mcp.txt, suite.txt |
| Extension staging and Web | red-packages.txt, red-web.txt, missing launcher and layout | web-and-packages.txt |
| Four transcript decoders | red-transcript.txt, missing decoder module | green-transcript.txt |
| Viewing and saturation | red-follow.txt, missing hub | green-follow.txt |
| Projection through installed decoder and skill manager | red-end-to-end.txt, rejected sample and absent manager | green-end-to-end.txt |
| Independent review | red-review.txt, missing verifier option | green-review.txt |
| Quotas and metadata | red-boundaries.txt, quota ignored and missing metadata mode | green-boundaries.txt |
| Privacy and fairness | red-privacy.txt, hidden actor visible and four readers monopolized quota | green-privacy.txt, suite.txt |

Early module-load failures establish test-first ordering only. The intermediate MCP error case was a test assertion defect. The negative assertion now inspects the response envelope. Timings are observations under shared-host load. No latency SLA or power-loss result follows.

## Capability-by-capability boundary

| Capability | Implemented and exercised | Open acceptance work |
| --- | --- | --- |
| runtime-and-cli | Explicit isolated roots, directory lock, atomic marker, two repair barriers, scoped receipts, manual replay, no implicit fallback, shared worker, signed Unix challenge, four-tool stdio | Exact legacy outputs, all parser permutations, disk-full injection, multi-filesystem durability, full scoped terminal pledges, cancellation and control-load testing. The reserve covers selected ACK, not every workflow terminal. No supported migration or clone. |
| sessions-and-adapters | Operator-provisioned PID/start/boot identity, scoped aliases, pause/listen, stopped direct-mail checks, four staged executable shims | Host-native installation and verified ownership chains, real lifecycle scheduling, waiter singleton, rebind/tombstone policy, macOS, native child results and compaction. Explicit heartbeat needs the trusted adapter. Long standalone sessions lack a complete renewal profile. |
| messaging-and-board | Direct/alias/project/queue/board, common thread replies, filters, durable selection, explicit ACK, advisory spool, priority and byte bounds | Full quote grammar, stranded leader fallback, every legacy flag, hint cursor and recovery across all fault boundaries. Outbox replay is opportunistic on subsequent writes. Pull remains authoritative. No delivered-turn accounting. |
| trust-and-artifacts | Per-recipient filters, project trust, one-use proof schema, framed bodies and immutable project text snapshots, read-only staged policy previews | Exact legacy proof shapes and negative host evidence, file-backed Context Pack paths, source snapshot publication, complete grant history, first-turn policy bindings. Snapshots in this pilot are stored by digest in the aggregate. |
| work-queues-and-review | Standalone competing claims, transactional batch rollback, ordinary ledger dependencies, independent vendor checks, request and revision, separate verdict and ACK | Full model capability checks, recovery/handoff, scoped dispatch, review expiry and rework budgets. No managed claims, optimized attempt admission or DAG scheduler. |
| leadership-and-workspaces | Standalone owner epochs, TTLs, transfer and stale-epoch rejection, conservative resource conflicts | Full glob semantics, milestone/succession proofs, workspace intents, Git profile, reviewed integration and landing. External effects disabled. |
| operations-and-model-control | Durable bounded audit, basic blocker, stale mail and queue reports, frame snapshot, usage dedupe and unknown coverage | Complete monitor graph, live watch, confirmed model changes, deployment telemetry, matched wave and p90 evidence. No maintenance or headless launch. |
| skill-distribution | Local exact SHA-256 catalog, separate write/replacement decisions, conflict detection and atomic rename | Multi-target rollback, network/archive acquisition, marketplace detection and plugin installation. Local manager does not alter a harness automatically. |
| adapter-extensions | Six separate digest-staged directories, explicit operator grants, private handshake, bounded launcher, credential replacement, handoff-kit | Vendor-specific host API qualification, runtime binary content pinning, durable supervisor leases, process flood/stall matrix, upgrades and full rollback reconciliation. Same-user trust only. |
| operator-console | Separate loopback service, view credential and browser token, distinct observation grant, bounded metadata, layout, inspector, text evidence, readiness projection, read-only GET | No raster previews, full cross-record drift engine, real-host signal or keyboard/browser/load certification. Managed workflow writes are gated so Wave Map is ordinarily empty. Prototype status remains visible. |
| session-transcript-observation | Four isolated synthetic decoder suites, Pi exact-handle incremental reader, synthetic Pi end-to-end staged projection, scoped ticket, bounded events and independent revoke | No verified installed host versions, no real-source enablement. Native field names are provisional. Decoder state is process-local. Follow is single-view per project and lease-based. Persistent reconnect, input accounting across live hosts and full four-host acceptance remain open. |

## Gate order and failure handling

1. Keep the current deployment selected. Review this source privately. Verify exact CLI fixtures using only redacted black-box output under independent authorization. Validate the file manifest and runtime outside live paths.
2. Test a new root and operator file. Use a complete profile for the selected mode and executable. The owner file is irreplaceable for that root. A partial initializer with a valid owner and marker can use repair. Invalid, foreign or incompatible state must remain untouched. Preserve evidence after uncertain outcomes.
3. Qualify managed messaging under representative traffic and storage faults before cutover. Resolve operation IDs by the same authorized principal. Never infer empty mail from a connection failure. Rotate a compromised or incomplete binding through the separate operator. Never use a hidden database path or switch modes to mask an outage.
4. Stage and approve one digest at a time, validate a real Pi witness and a different approved non-MCP client against the unchanged service. Verify each additional host independently. If the previous profile must be restored, reissue fresh authority for the approved earlier digest. Do not restore old tokens or merge stores.
5. Keep console observation independent. Require real zero-payload evidence before describing the UI as usable. The separately activated content profile requires all four installed host gates. Never use transcripts to rank panes. Synthetic selectors are test-only. The browser token can be retired by stopping the Web supervisor. Separately revoke the projection and observation grants.
6. Console writes, automatic model admission, unattended recovery, destructive maintenance, external effects, tier changes and optimized deputy-led execution remain off. No automatic fallback or implicit upgrade path is supplied.

The process-crash tests deliberately SIGKILL disposable owners at named boundaries. The AIR_TEST_FAULT environment switch is a test-only mechanism. Leave it unset in all other use. Stable storage under external power loss or hostile same-UID modification is outside the validated envelope.

## Reproduction records

- The pending change's delta specs passed OpenSpec 2.4.1 strict validation. From the extracted specification root with that validator available, use `OPENSPEC_TELEMETRY=0 DO_NOT_TRACK=1 CI=1 openspec validate greenfield-agent-bus-typescript --strict`. This checks the structure of the contract only. The source-pointer appendix is unnecessary and was excluded from the validation workspace.
- A second, clean source copy installed pinned dependencies from a primed cache with `npm ci --offline --ignore-scripts --no-audit --no-fund`, rebuilt all package files with identical hashes and ran the standalone entry point. See evidence/reinstall.txt. A first installation without the cache needs registry access.
- Stages contain private local code. Use only the artifacts verified and approved by the operator. The hash list in this distribution detects accidental drift. It is not an independent signature.

## Phase-1 harness extensions (tasks 6.2–6.6) release notes

- **Four independent harness extensions (`builtin:harness-{pi,claude,opencode,agy}`):** each can be enabled/disabled via `settings.json` (`extensions enable|disable`) without affecting the kernel, core builtins, or other hosts. Per-host rollout (`hold` | `canary`), drift guard (rolling 500 judged after 50, >1% threshold), and automatic revert to `hold` with audit are active in `src/harness.ts` and `src/observation.ts`.
- **pi (`1.10.0`, canary eligible on macOS):** fixtures 100%, corpus sweep 141 files / 140,834 records (0 crashes, 0 clipped promotions, 82 unknown/incomplete = 0.058% <= 1%), privacy canary pass, both-mode (`standalone` + `managed`) pass, `packages/pi` supervisor green.
- **claude (`2.1.348`, canary eligible on macOS):** live `MessageDisplay` + `Stop` hook payloads captured (ticket 26, confirming `delta`+`final` field names) and decoder updated in `adapters/claude/decoder.ts`; fixtures 100%, corpus sweep 143 files / 66,486 records (0 crashes), privacy canary pass, both-mode pass.
- **opencode (`2.5.1`, canary eligible on macOS):** live `opencode run --format json` event stream captured (ticket 27: `step_start`, `text`, `step_finish`, `retry`, `error`) and decoder updated in `adapters/opencode/decoder.ts`; SQLite corpus sweep 197 sessions / 60,285 rows (0 crashes, 8 known record types), fixtures 100%, privacy canary pass, both-mode pass.
- **agy headless (`1.5.31`, canary eligible on macOS in unsandboxed managed mode; interactive unavailable):** Ticket 28 live `agy --output-format stream-json` normal turn captured (`event: "init"|"step_update"|"result"`) and decoded in `adapters/agy/decoder.ts`; Ticket 17 Standard Sandbox probe completed (`EPERM` on unsandboxed `/tmp/agent-bus-<uid>/*.sock` is a sandbox limitation — managed-mode Agy requires unsandboxed access, while `/tmp/agent-bus-<uid>/spools` writes `SPOOL_OK` and `$TMPDIR` bind/listen `LISTEN_OK`); redacted per-host live-producer `ext bridge` witnesses (no historical replay, post-attach excerpt, reconnect no-replay, privacy canary suppression, revoke clearing projection) are checked in at `evidence/phase1-harness-witnesses.json` for all four harnesses (`pi`, `claude`, `opencode`, unsandboxed `agy` headless) using daemon-observed attach-time EOF (`--source <profile>@<ver>#<canonical-path>`, `observedBy: "daemon"`, owner-controlled `(mode & 0o022) === 0` source guard). Interactive Agy protobuf decoding remains out of scope. Linux smoke is deferred per spec and is not a phase-1 exit criterion.
