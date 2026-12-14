# Tasks: phase-1 core extension kernel

Groups follow the roadmap's draft checkpoint order (`.scratch/cleanroom-parity/assets/phase1-core-roadmap.md`). Ticket 25 may split them into separate changes. Tasks marked **[pending NN]** must not start until ticket NN resolves. Run the clean-room suite on macOS, outside the sandbox (`npm test` from `cleanroom/`), in both modes. Every adopted phase-1 inventory row gets a dual-mode scenario test (ticket 01 Q14).

## 1. Registry refactor (no behaviour change)

Exit check: derived fence, allowlist, forms, reads and MCP tool-list tests equal frozen copies of today's literals, and `npm test` passes with no edited expectations.

- [x] 1.1 Add frozen-literal snapshot tests of today's `forms`, `reads`, the managed regex set (including `to=queue:`), the adapter and view allowlists and the MCP tool list. Verify: tests pass against current code before any refactor.
- [x] 1.2 Add `src/registry.ts` with the `CommandDef`/`Registry` types (design D2) and kernel and builtin defs generated from today's `forms`/`reads`, with string-only zod schemas equal to `validate()`. Verify: 1.1 snapshot tests are derived from the registry and pass.
- [x] 1.3 Make `forms`, `reads`, `validate` and the `parse` group list in `src/commands.ts` derived exports of the registry, with importers (`bin/bus.ts`, `bin/extensions.ts`, tests) unchanged. Verify: `npm test` is green and `npm run check` passes.
- [x] 1.4 Move the `execute` switch bodies (`src/service.ts:196-407`) and `src/work.ts` verbatim into `src/builtin/{messaging,trust,work,leader,context,usage,model}.ts` and kernel handlers. Each handler receives today's `Context` through the temporary `privileged` capability (OJ5). Verify: `npm test` is green, and a per-builtin `privileged` usage count is reported by a test.
- [x] 1.5 Replace the managed regex (`src/service.ts:447-452`) with `modes` and the view/adapter lists (`:455-470`) with `scopes` (adapter `inbox` is `read-form`). Verify: a derived-fence test equals the 1.1 regex set, a derived-allowlist test equals the 1.1 lists, and error precedence tests are unchanged.
- [x] 1.6 Build `src/mcp.ts` `tools/list` and `tools/call` from `mcp`-flagged defs (the ticket-20 tool set, 17 tools) gated by caller kind, each tool's input shape a preserved transport contract validated against `def.args` at load (fail closed on mismatch); the 4 legacy shapes (`inbox status send ack`) stay byte-identical and writes require an explicit op. Verify: the MCP tool-list snapshot is unchanged and the existing MCP tests pass. (Amended at integration: generative `z.toJSONSchema(def.args)` + exactly-4 superseded by ticked 4.3/ticket-20 behaviour; see command-registry spec.)
- [x] 1.7 Route the `bin/extensions.ts` frame check through the registry and intersect the package grant with `allowed(kind)`. Verify: `tests/extensions.test.ts` is green, and a new test shows that a grant outside the catalogue is refused.
- [x] 1.8 Add a CLI.md note that the command-by-mode table is generated from the registry. Verify: the doc review shows the table matches the derived fence.

## 2. Managed unfence + concurrency

Exit check: kill/restart fault injection on claim, lease and leader epoch shows no double claim and no stale lease after restart (ticket 11). The derived-fence test is updated to the new set.

- [x] 2.1 Kernel: daemon generation on start, lease revocation, claims marked recovery-required, and the leader kept only if re-verified alive (ticket 11). Verify: restart scenario tests in managed mode.
- [x] 2.2 Kernel: monotonic daemon time for expiries, exposed to builtins as `clock.mono`. Verify: wall-clock jump tests do not extend or expire leases.
- [x] 2.3 Flip `modes.managed` to true for `builtin:work` and `builtin:leader` defs (data-only change). `model.*` stays standalone-only (phase 2+). Verify: the derived-fence test diff equals exactly the flipped actions, plus dual-mode scenario tests for claim, fanout, cancel, swarm, tasks, leader and lease.
- [x] 2.4 Kernel: any verified request counts as a heartbeat for pull clients (ticket 11). Verify: managed pull-client liveness test.

## 3. Identity and attestation

Exit check: on darwin-arm64 the helper attests peer pids, the start-time rule refuses mismatches, and the six safety behaviours from ticket 01 Q11 have passing tests, in both modes.

- [x] 3.1 Kernel: static C attestation helper source plus checksummed darwin-arm64 prebuilt, with the accepted socket passed as fd 3 and `LOCAL_PEERPID` (ticket 13). The linux-x64 prebuilt is deferred. Verify: checksum test and an attestation test on macOS.
- [x] 3.2 Kernel: start-time capture at register (refuse if unreadable), exact compare, and backfill from the next heartbeat or send (01 Q3d). Daemon-side checks in managed mode (01 Q12). Verify: identity scenario tests in both modes.
- [x] 3.3 Expose the kernel identity result as `Caller.verified`, and confirm that no extension op can set it. Verify: a fixture test asserts that `caller` is frozen and that a fixture cannot mint proofs.
- [x] 3.4 Daemon restart / generation mismatch revokes trust: restart clears peer+project trust (fail-closed lazy transition before dispatch). Verify: restart-kills-trust scenario test. (Dispatch-defined scope confirmed by coordinator; literal ticket-01-Q11 six-behaviours enumeration is not in-repo — any behaviours beyond 3.1/3.2/this slice to be enumerated before the §3 exit check.)

## 4. Delivery + MCP surface

Exit check: managed long-poll and standalone hint-watch wait tests pass (ticket 14). MCP conformance is table-driven from the registry with a CLI-vs-MCP same-key race test and a wait test (ticket 20). Sandbox EPERM is reported as its own state.

- [x] 4.1 Kernel `wait`: managed long-poll with 1500 ms coalescing and urgent immediate delivery. Standalone hint watch plus DB recheck plus 2 s backstop. Skip low mail, mark delivered, count as a heartbeat, and rotate the hint file (ticket 14). Verify: wait scenario tests in both modes.
- [ ] 4.2 **[pending 36]** Decide the binding-check outcome for a verified request on a stale binding, and implement it in the kernel pipeline step. Verify: a stale-binding scenario test per the ticket 36 answer.
- [x] 4.3 Set `mcp` metadata for the ticket 20 tool set (`send inbox ack status reply post board thread peers whoami listen quota_pause quota_resume wait block_list allowlist_list trust_list`), require `op` on writes, and allow standalone MCP (`bin/bus.ts:97-99`). Verify: the tool-list test equals the ticket 20 list, and MCP tests pass in both modes.
- [ ] 4.4 **[pending 37]** Add `mcp` flags for the phase-1 workflow ops (claims, fanout, swarm/tasks, leader, leases) and pack/artifact tools that ticket 37 admits. Verify: the tool-list test equals the ticket 37 list.
- [x] 4.5 Pin the default root to realpath `/tmp/agent-bus-ts-<uid>`, report EPERM as "blocked by sandbox" with a hint naming the MCP relay and `excludedCommands` (ticket 12), and write the `daemon_requests` rejection decision record. Verify: root and EPERM tests, and the decision record exists in `docs/adr/`.
- [x] 4.6 Amend SPEC so "only four MCP tools" becomes the derived rule. Verify: spec diff review.

## 5. Extension loader + events + built-ins

Exit check: one external fixture is loaded and exercised in both modes, every failing fixture behaves per `specs/extension-framework`, no builtin uses `privileged`, and the `privileged` capability is deleted from the API.

- [x] 5.1 Amend `Agent-Bus-TypeScript-SPEC.md` section 9 and Adapter extensions per `specs/adapter-extensions`, and write the decision record (in-process override, no signing, guardrail not sandbox, `worker` reserved) in `docs/adr/`. This is a gate before 5.3 merges. Verify: spec diff review and the decision record exists.
- [x] 5.2 Add `src/ext/api.ts` with the published types (design D3) and `API_VERSION = 1`. Verify: `npm run check`, and a type-only import from a fixture compiles under native type stripping.
- [x] 5.3 Add `src/ext/load.ts`: `$AGENT_BUS_TS_HOME` discovery (0700, same-UID checks reusing `uidOk`/`modeOk`), `settings.json` parsing with `+/-builtin:` and `name@sha256`, digest recheck, `apiVersion`/`host`/kind/capability checks, topological load order, a staged registrar with a cooperative registration timeout only (deadline checked at yield/registration points; a blocking factory is not preempted and module import/evaluation is not covered), and registry freeze. Call it from `src/executor.ts` at worker start and from `bin/bus.ts` before `service()` in standalone. Verify: loader unit tests, plus `-builtin:usage` dual-mode test.
- [x] 5.4 Add `bus extensions list|inspect|stage|enable|disable` as front-door local commands that require an operator profile, and the kernel read `extensions.status` (owner only, not on MCP). Verify: session-profile refusal test, an RPC/MCP unreachability test and an inspect warning test.
- [x] 5.5 Add the kernel read `describe` (scope-filtered catalogue) and managed CLI/MCP positional mapping for external actions. Verify: managed external command test, and a test showing that a kernel command needs no `describe` round trip.
- [x] 5.6 Add the handler context (`src/ext/context.ts`): frozen redacted snapshot, `MailOps`, `OwnState` with a per-extension cap (named constant), `CoreOps` with section ownership, and atomic rollback (no separate effect list is built; write ops apply directly to the transaction draft). Add `State.ext` with a storage schema marker bump. Verify: frozen snapshot, redaction, atomicity and slice cap tests in both modes.
- [x] 5.7 Add `src/ext/events.ts`: post-commit notify delivery in load order, buffered emits dropped on rollback, swallowed and logged throws, and builtin-only fail-closed gates (`command.before`, `mail.before_send`). Verify: notify and gate fixture tests in both modes.
- [x] 5.8 Narrow builtins off `privileged` in order `usage`, `context`, `trust`, `leader`, `messaging`, `work`, `model`, each onto `MailOps`/`CoreOps`. Verify: `npm test` is green after each builtin, and the `privileged` count decreases to 0.
- [x] 5.9 Context packs in `builtin:context` per ticket 21 dispatched slice (content-hash ids, 0400 copies, caps, temp-then-rename publish, `context.fork` pack/alias/session/last/checkpoint dual-mode, `stage-artifact`). Verify: pack scenario tests in both modes. (send/handoff `--fork` attach Q13/Q14 not in this slice — follow-up messaging slice.)
- [ ] 5.10 **[pending 35, 34]** Approved-root allowlist location, editors and defaults (35), and macOS path-view resolution across the sandbox boundary (34) for pack sources. Verify: approved-root tests per the answers.
- [x] 5.11 Add the external fixture `tests/fixtures/ext-hello/` (own-state write and read, mail send) and the failing fixtures (factory throw, handler throw, async handler, bad apiVersion, worker host, digest mismatch, gate throw, external gate, action shadowing, project-local dir). Verify: dual-mode fixture tests pass.
- [x] 5.12 Delete the `privileged` capability and type. Verify: the escape-hatch count test asserts 0 and that the API has no `privileged` export.
- [x] 5.13 Update DESIGN.md and CLI.md for the extension seam and the `extensions` group. Verify: doc review.

## 6. Harness extensions

Exit check: pi passes its real-host canary per ticket 16 in both modes on macOS. claude and opencode reach canary or stay at hold with recorded reasons. agy is at hold with synthetic fixtures. Release evidence has per-host entries.

- [ ] 6.1 **[pending 40]** Fix the harness extension contract: the bus-side vs host-side split, in-process vs supervisor parts, install and uninstall, the per-host allowlist, heartbeat outside model turns, decoder placement, inventory rows A1, A3-A11, and agy acceptability. Update `specs/harness-extensions` and the design D11 accordingly. Verify: ticket 40 answer reflected and `openspec validate --strict` passes.
- [ ] 6.2 **[pending 40]** Per-host rollout state (`hold|canary`), drift guard (rolling 500, judged after 50, 1% threshold) and automatic revert to hold with audit (ticket 16). Verify: drift, revert and independent-gating tests.
- [ ] 6.3 **[pending 40]** pi harness extension as the first witness on the chosen seams. Verify: real-host canary evidence in both modes, and the `packages/pi` supervisor test stays green.
- [ ] 6.4 **[pending 40; needs T1 (26)]** claude harness extension, with live hook payload capture before canary. Verify: fixture 100% pass, corpus sweep within thresholds, privacy canary-phrase test.
- [ ] 6.5 **[pending 40; needs T2 (27)]** opencode harness extension, with decoder fields corrected against the captured event stream. Verify: as in 6.4.
- [ ] 6.6 **[pending 40]** agy harness extension at hold on synthetic fixtures, with canary promotion refused until 17 and 28 run. Verify: promotion refusal test, and release notes stating that agy is unverified.
- [x] 6.7 Move `evidence/result.json` to per-host entries (host, verified versions, fixture pass, sweep counts, privacy pass, rollout state, both-mode runs), with Linux smoke marked deferred. Verify: evidence schema test.

## 7. TUI dump-frame + views

Exit check: deterministic W x H dump frames for the board, artifacts and locks views pass the frame fixtures in both modes. No direct SQLite access and no `wait`.

- [ ] 7.1 **[pending 31]** Fix the snapshot read set and per-poll request budget for `builtin:views`. Verify: a read-set test asserts the exact read commands issued per frame.
- [x] 7.2 Add a pure render module in core (zod-only) (registration as `builtin:views` views `board`/`artifacts`/`locks` rides 7.1/7.3 wiring — split-tick amendment per sol re-review M6). The frame is a pure function of snapshot, UI state, W and H with an injected clock. Control sequences are stripped, provenance markers are shown, clipping is character- and width-safe, the floor is 40x12, and dump bounds are 20-240 x 4-100 (ticket 22). Verify: frame fixture tests, including too-small and malformed sizes.
- [ ] 7.3 Wire `board --dump-frame WxH --view <name>` through the normal front door in both modes, using read commands only. Verify: dual-mode dump tests and a test asserting that `wait` is never called.
- [ ] 7.4 Amend CLI.md TUI wording ("snapshot"), `--view` and the frame determinism rule. Verify: doc review.

## 8. Phase-1 integration check

- [ ] 8.1 Run the full suite and the dual-mode inventory scenarios on macOS, with all builtins plus the external fixture loaded, and again with `--no-extensions`. Verify: both runs are green except for commands expected to be unsupported, and the escape-hatch count is 0.
