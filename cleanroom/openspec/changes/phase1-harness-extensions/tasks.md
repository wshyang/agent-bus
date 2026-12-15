# Tasks: phase-1 harness extensions (H)

Split from `phase1-core-extension-kernel` (K) per ticket 25 Locked E (2026-12-15). Kernel prerequisites owed by K: 4.4c (rollout admission + drift window in `publish`), 4.4a/4.4b (lease `--force`, fanout fence). Tasks marked **[pending NN]** must not start until ticket NN resolves. Run the clean-room suite on macOS, outside the sandbox (`npm test` from `cleanroom/`), in both modes where the task says so.

## 6. Harness extensions

Exit check: pi passes its real-host canary per ticket 16 (per-feature scope: messaging both-mode, content/Follow managed-only) on macOS. claude and opencode reach canary or stay at hold with recorded reasons. agy is at hold with synthetic fixtures. Release evidence has per-host entries (K task 6.7).

- [x] 6.1 Fix the harness extension contract: the bus-side vs host-side split, in-process vs supervisor parts, install and uninstall, the per-host allowlist, heartbeat outside model turns, decoder placement, inventory rows A1, A3-A11, and agy acceptability. Update `specs/harness-extensions` and the design D11 accordingly. Verify: ticket 40 answer reflected and `openspec validate --strict` passes.
- [ ] 6.2 Per-host rollout state (`hold|canary`), drift guard (rolling 500, judged after 50, 1% threshold) and automatic revert to hold with audit (ticket 16). Verify: drift, revert and independent-gating tests.
- [ ] 6.3 pi harness extension as the first witness on the chosen seams. Verify: real-host canary evidence in both modes (per-feature scope above), and the `packages/pi` supervisor test stays green.
- [ ] 6.4 **[needs T1 (26)]** claude harness extension, with live hook payload capture before canary. Verify: fixture 100% pass, corpus sweep within thresholds, privacy canary-phrase test.
- [ ] 6.5 **[needs T2 (27)]** opencode harness extension, with decoder fields corrected against the captured event stream. Verify: as in 6.4.
- [ ] 6.6 agy harness extension at hold on synthetic fixtures, with canary promotion refused until 17 and 28 run. Verify: promotion refusal test, and release notes stating that agy is unverified.
