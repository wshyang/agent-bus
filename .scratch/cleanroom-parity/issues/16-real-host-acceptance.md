# Define real-host profile acceptance
Type: grilling
Status: resolved
Blocked by: 10

## Question
What evidence moves rollout from hold to canary: verified versions, legacy_observed, decoder accuracy on captured transcripts, privacy checks?

## Answer
Decided with the owner 2026-12-14 (options tables in session; inputs: harness versions research, captured fixtures, cleanroom/RELEASE.md, HOSTS.md, evidence/result.json).
- Canary = operator opt-in real-source enablement of one host profile on one machine, revocable. Criteria beyond canary are out of scope (cutover).
- Gate per host independently (spec amendment: replaces "all four installed host gates", RELEASE.md step 5).
- Verified version = exact version that passed; newer patches in the same minor allowed behind the drift guard; a new minor needs re-verification.
- `legacy_observed` is informational, not a gate: orig classifiers are known wrong (claude) or missing (opencode, agy); real transcripts are the oracle.
- Decoder bar: 100% of captured fixtures pass, plus a local read-only sweep of the full transcript corpus with zero crashes, zero clipped-record promotions and <=1% unknown records (counts only leave the machine).
- Live capture of each host's content input channel is required before canary (claude MessageDisplay/StopFailure hook payloads, opencode session.text.ended, agy headless stream). Error classes never seen on disk (claude 429/529, API retry) may ship as provisional, modelled on vendor docs.
- Privacy proof: the fixture scrubber self-check runs in tests, plus a canary-phrase test on real sources asserting no raw bytes in the bus root, audit or telemetry (as tests/e2e.test.ts:82-94 does synthetically).
- Platform: macOS-captured fixtures are fine for decoder verification; one live smoke test per host on pinned Linux x86-64 Node v24.22.3 is required.
- Revert: automatic drop to hold on drift guard over threshold, decoder crash, privacy test failure or a version outside the verified set; recorded in audit; re-enable only after re-verification. Pull stays authoritative, so no mail is lost.
- Drift guard: rolling 500 records per source, judged only after 50 records, threshold 1% unknown record types/keys.
- agy: canary path is headless stream-json (`agy -p`) only; interactive protobuf decoding is out of scope.
- Evidence: evidence/result.json moves to per-host entries (host, verified versions, fixture pass, sweep counts, privacy pass, Linux smoke pass, rollout state hold|canary); `legacy_observed` kept as informational.
- Canary evidence per host covers both standalone and managed mode.
- Rejected: all-four joint gate (agy blocks forever), exact-version-only pins (claude churns weekly), any-version self-check (silent misdecode), legacy comparison gate, capturing every error class live (needs a real outage), alert-only revert.
- New tickets: Capture claude hook payloads live, Capture the opencode event stream, Capture the agy headless stream, Check harness installability on pinned Linux.

## Amendment owed 2026-12-15 (from ticket 40 owner ruling, relayed by pi session; confirmed by owner in claude session 2026-12-15)
Both-mode canary evidence is per feature: content/Follow evidence is managed-only (process-local hub); messaging evidence stays both-mode via session-kind hooks. No other carve-out.
