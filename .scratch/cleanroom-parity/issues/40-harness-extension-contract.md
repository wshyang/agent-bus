# Define the harness extension contract
Type: grilling
Status: resolved
Blocked by: 38
Phase: 1

## Question
Phase 1 ships the core plus four harness support extensions: pi, claude, opencode, agy. What does each harness extension package contain, and on which seam from [Design the Pi-style extension framework](38-plugin-api-trust.md)? Cover:
- The split between the bus-side extension and the host-side adapter: pi extension, claude hooks and MCP, opencode plugin, agy hooks.
- What runs in process vs on the existing out-of-process supervisor (cleanroom/bin/extensions.ts, adapters/sdk).
- Install and uninstall, and the operation allowlist per host.
- Heartbeat outside model turns.
- Decoders and real-host profile acceptance per [Define real-host profile acceptance](16-real-host-acceptance.md).
- Which inventory rows A1, A3-A11 land in phase 1. Pi model-switch apply (A2) stays with model switch, phase 2+.

Given: agy capture and sandbox probe are deferred (out of agy usage), so the agy extension ships in phase 1 as an unverified profile (synthetic fixtures, rollout state hold) until those tasks run. Decide whether that is acceptable or agy moves to phase 2+.

## Answer
Decided 2026-12-15 by wayfinder loop (drafter + adversarial arbiter, clean contexts) at 52ebcd2. Builds on design D1-D14, which already encode 38's givens; re-open only if 38's close moves D11.

Options weighed:
- Seam: A supervisor-only (no durable process for drift counters or rollout state: every supervisor mode except `metadata` is one-shot, bin/extensions.ts:256-320); B-narrow bus-side `builtin:harness-<host>` plus supervised adapter; C in-process decoders (untrusted parsing in the single writer).
- agy: ship at hold unverified; move to phase 2+ (amends ADR 0001 and owner's "four"); ship source outside the package set.

Attacks that landed: "hold is a label only" refuted, hold is enforced today by the kernel's synthetic-only source enum (src/observation.ts:20-30) and the supervisor `sample` profile check; "any verified request is a heartbeat" is session-kind only (service.ts:516-520), adapters need explicit `heartbeat`; a child heartbeat timer cannot work because a `run` child lives for one event; the pi "all unavailable" result is a scrubber artifact (hashed `<id:...>` fails `ref()` at adapters/sdk/safe.ts:18-19; ids normalised decode excerpt/error/retry); slicing belongs to ticket 25; pulling a Linux smoke into exits contradicts phase-1 macOS-only scope.

Locked:
- Seam B-narrow. Bus-side `builtin:harness-<host>`: profile, rollout state, drift counters, `hold_reason`. It gates `real.<host>-*` sources at `content` admission through the builtin-only `command.before` gate (task 5.7); promotion means changing admission there. Drift counters fed bus-side from `publish` (observation.ts `hub.put`). It never decodes or does host I/O. Supervised host-side adapter: decoding and host I/O.
- Heartbeat outside turns: the supervisor `metadata` loop (extensions.ts:227-255) sends a throttled `heartbeat busy|idle`, about one rpc per 30 s; no new child mode. Falsifier: if `metadata` cannot run unattended, heartbeat stays a host hook step (HOSTS.md:50).
- agy ships in phase 1 at hold, unverified. No agy-specific refusal code: promotion is refused by the generic "no acceptance evidence entry" rule (specs/harness-extensions:49-54). Status and evidence carry per-host `hold_reason` (`unverified-host` for agy, `awaiting-evidence` for the others). RELEASE.md names agy unverified.
- Install: two explicit steps, `bus extensions stage|enable` (bin/bus.ts:100) for the bus-side builtin and supervisor `ext stage` (extensions.ts:113-128) for the adapter; host wiring (claude hooks + MCP, opencode plugin, agy hooks) is an operator step. Uninstall: disable the builtin, revoke the adapter grant, remove the staged dir.
- Op allowlist per host: status quo, the 8 manifest grants (inbox, status, ack, send, heartbeat, signal, demand, publish) intersected with the adapter catalogue (extensions.ts:182-183).
- Decoders stay in the supervised child. opencode: one source only (delete or re-point adapters/opencode/decoder.ts), re-pin the manifest digest (needs re-approval).
- Real-host acceptance per ticket 16 params (rolling 500 / after 50 / 1% / audited revert); exits macOS only. Ticket 16:18's Linux smoke is superseded for phase 1 by 25 scope, 39:15 and spec harness-extensions:50; it is carried in 39.
- Inventory: A1, A3, A4 (long-poll only), A8, A10 phase 1; A11 pi first, others once the metadata heartbeat lands; A9 phase 2+; A5-A7 recorded rejections; A2 excluded (model switch).
- Evidence order (planned, not decided): 0) fix the scrubber id format or normalise ids in the test loader; 1) pi 6.2+6.3 as first witness, in parallel with 26 (claude capture; 429/529 provisional) and 27 (opencode capture, then decoder rewrite, tests from captures, the 12 session_message fixtures become negative tests); 2) 6.4/6.5; 3) 17 before 28, both block agy canary only; 4) 8.1 last, evidence re-pinned to new HEAD (currently 6281e31).
- 6.1 acceptance: `openspec validate --strict` passes (fix the two >500-char requirement warnings); a bus-side part registering an adapter-scope command beyond kernel/builtin is refused; host "worker" manifest refused (ADR 0001 decision 4). 6.2: promotion refused without both-mode evidence; window/threshold/revert as ticket 16; pull still delivers after revert. 6.6: promotion refused via missing-evidence rule; no real-source admission at hold; RELEASE.md names agy unverified.

Residual risks: metadata-loop heartbeat and the `command.before` content gate are plausible, not executed (unchecked whether `command.before` sees `content` args before the source enum parses them); in-process builtins can read the DB and a hung handler stalls the writer (ADR 0001 consequences); claude 429/529 never observed on disk.

## Reconciliation 2026-12-15 (pi second-opinion loop + neutral arbiter; supersedes conflicting lines above)
Both loops' rollout mechanisms fail the code facts; the seam split, agy-at-hold, install, allowlist, macOS-only exits and evidence plan above stand.
- STRUCK: gating `real.*` at `content` via builtin `command.before`. Gate payloads are action-only (ext/api.ts:238, service.ts:233), and the kernel source enum admits synthetic only (observation.ts:20-30), so a builtin can deny but never admit.
- STRUCK: drift counters fed from `publish`. publish is read-access, non-transactional (registry.ts:851-858, service.ts:763); hub state needs a viewer (hub.ts:43,86), nothing shared in standalone. Same flaw kills stats-in-publish-body.
- No rollout/drift/canary code exists; Peer is a strictObject with no package/version fields (domain.ts:21-46).
- Replacement (hypothesis, not executed): kernel `content` (write, human, audited) admits `real.<host>-*` only when project state holds rollout=canary for that host. Promotion and hold are audited operator writes. The adapter reports drift counts on a write-access adapter op; the kernel keeps the 500-record window per source in state; after 50 records, over 1% unknown, it sets hold and clears `p.source` in the same transaction. One-shot supervisor, no streaming mode. `builtin:harness-<host>` keeps profile, `hold_reason` and status only. This is kernel work (see 25).
- OWNER-JUDGEMENT counter op: (a) new `rollout.report` once per 50 records or 30 s, bounded writes; amends FROZEN_FORMS and FROZEN_ADAPTER, 9th grant, manifest re-pin; weight 0.65, pick. (b) `publish` becomes write-access when a `stats` arg is present; receipt and audit row per call, up to ~12/s; 0.35.
- OWNER-JUDGEMENT standalone canary evidence: ticket 16:23 requires both modes, but streaming works only in the daemon today. Owner must state what standalone canary evidence means (per feature; messaging is feasible in both modes via session hooks, content/Follow is managed-bound).

## Owner rulings 2026-12-15 (relayed by pi session pi:01a27757; confirmed by owner in claude session 2026-12-15)
- Drift-counter transport: option (b). Stats travel inside the existing `publish` op as an attribute; `publish` becomes write-access when stats are present so hold and audit persist; stats applied before visibility. No `rollout.report` op. Overrides the 0.65 lean. Accepted cost: receipt and audit row per stats-bearing publish (up to ~12/s); FROZEN_FORMS access change for publish.
- Standalone canary evidence: per-feature split. content/Follow is managed-only (process-local hub); messaging is both-mode via session-kind hooks. Scoped amendment owed to ticket 16 and spec both-mode wording, naming only the content/Follow carve-out.
