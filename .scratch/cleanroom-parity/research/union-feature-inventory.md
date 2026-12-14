# Union feature inventory (ticket 02)

Method: read-only pass over orig `src/agent_bus/`, clean-room `cleanroom/src,bin,adapters,packages`, the spec `cleanroom/Agent-Bus-TypeScript-SPEC.md`, the skill reference `~/.local/lib/agent-bus/adapters/claude/skills/agent-bus/SKILL.md`, and assets/. Port `port/src/` is a file-for-file mirror of orig (same module names, `.ts`), so `P` means "mirror, no difference known" unless a row names a port finding (P1..P25 in assets/orig-port-findings.md). There is no `openspec/specs` content inside `cleanroom/` (the zip was not needed; `cleanroom/Agent-Bus-TypeScript-SPEC.md` is the extracted OpenSpec, and `evidence/result.json` counts 90 requirements / 178 scenarios).

Legend. Sources: `O` = orig file:line under src/agent_bus; `P` = port mirror; `CI` = clean-room implementation file:line (under cleanroom/); `CS` = clean-room spec, line in Agent-Bus-TypeScript-SPEC.md; `SK` = skill reference section. Status: present / partial / absent / disabled-in-managed (works standalone, refused by the managed fence at `cleanroom/src/service.ts:447-453`, regex `claim|release-claim|fanout|cancel|swarm.|tasks.|lease.|leader.|model.` plus any `queue:` target). Codes/exit codes/JSON shapes are not rows (01 Q3b). Disposition vocabulary: adopt / adapt / reject-recorded / pending:<ticket>. "adopt" on a present row means "keep, add the scenario test required by 01 Q14". Where no 01 rule covers a row, the default (union rule, clean-room wins conflicts) is applied and marked `(default)`.

Pending ticket names used (none exist yet except the first; names are proposals for the parent session): `Choose a route for sandboxed callers` (named in 01 A2), `Slice OpenSpec changes per checkpoint`, `Decide model switch handlers`, `Decide MCP tool surface`, `Decide file-backed context packs`, `Decide TUI board views`, `Finish the skill-manager comparison` (named in orig-port-findings.md), `Decide web console scope`, `Decide managed applicability of git effects`.

## Count summary

263 feature rows. Clean-room status (first word of the status column): present 66, partial 71, absent 104, disabled-in-managed 22. Disposition: adopt 204, adapt 21, reject-recorded 6, pending 32 (Decide-* tickets 15, Finish the skill-manager comparison 7, Slice OpenSpec changes per checkpoint 9, Choose a route for sandboxed callers 1; some rows carry both an adopt and a pending tag and are counted by the first word). Rows per area: identity 33, messaging 38, board 8, trust/filters 17, context packs 10, swarm/tasks/fanout 25, leader/lease 13, waves/worktrees 12, daemon/health/gc 19, headless 11, quota/model 12, monitor/status 9, TUI/views/web 9, MCP 6, skill-manager 10, adapters 13, runtime/CLI contract 18.
Note: "adopt" includes 66 present rows that only need their dual-mode scenario test (01 Q14); the real build gap is 104 absent + 71 partial + 22 disabled-in-managed = 197 rows.

## Cross-cutting findings the table surfaces

1. Managed mode is fenced for every coordination feature (service.ts:447-453): rows marked disabled-in-managed all need the CP1 unfence. Standalone behaviour exists for them but is reduced (see per-row notes).
2. Spec vs owner decision conflict to resolve: CS:1291 and CS:1324 say managed v1 SHALL disable landing, destructive cleanup, workspace reuse and destructive maintenance, while 01 Q4/Q14 require adopted rows to run in both modes and the route includes git plumbing and daemon safety. Row W1-W9 and D8-D12 are tagged `pending:Decide managed applicability of git effects`.
3. CS:1395 says managed v1 is pull-only (no auto-injection). 01 A4 says push-based wait. Reconciled here as: wait is push (hint subscription), but no model-turn injection; rows M24-M30.
4. Features that only exist in the spec (role cards/handoff states, budgets, planner park, write-enabled console, Plan Builder) have no orig counterpart and no clean-room code; they are listed under Spec-only so the checklist is complete. Owner has not said whether they are in the parity destination; defaulted to `pending`.
5. Three clean-room items that look like features but are dead or inert: `model.applied/failed/cleared` parse (commands.ts:69-71) but fall to `fail("unsupported profile")` (work.ts:383); hints are written (service.ts:409-431) but nothing in the repo reads `<root>/hints`; `--tui` is accepted (commands.ts:62, bin/bus.ts:174) but prints the same JSON frame as `--dump-frame`.

---

## 1. Identity and registration

| ID | Feature | Sources | Clean-room status and evidence | Disposition |
|---|---|---|---|---|
| I1 | Native identity `<harness>:<native_id>`, validated harness/native id/alias/role/model slugs | O identity.py:31-124; P; CS:698 | present: sid/name regexes `src/common.ts:33-36`, `register` validates `src/service.ts:80-82,97-98` | adopt |
| I2 | Identity auto-detected from harness env vars (PI_SESSION_ID, CLAUDE_CODE_SESSION_ID, ANTIGRAVITY_CONVERSATION_ID, OPENCODE_SESSION_ID); `human:<user>` fallback in a plain shell | O identity.py:143-204; SK s1 | absent: identity comes only from a profile token (`bin/bus.ts:76-79`, `service.ts:43-61`); spec forbids env as identity (CS:792). Operator kind plays the human role (`domain.ts:203-205`) | reject-recorded (clean-room wins, 01 Q3a; add to decision records) |
| I3 | Operator-provisioned register / rotate / revoke with scoped session credential file | CS:792,1096; CI only | present: `service.ts:69-159`, `bin/bus.ts:134-173` | adopt |
| I4 | register: `--alias` unique per project | O messaging.py:283; CS:698 | present: duplicate alias/session refused `service.ts:83-86` | adopt |
| I5 | register: `--role` | O cli.py:234; messaging.py:283 | present: `service.ts:97`, role used by queues `work.ts:57` | adopt |
| I6 | register: `--mode` (peer/orchestrator/subagent-host) | O cli.py:235; SK s1 | absent: no `mode` field in peer schema `domain.ts:18-43` | adopt (default) |
| I7 | register: `--model` recorded on session (and `model_vendor`) | O identity.py:67-118; cli.py:237 | partial: `vendor` field set at provision `service.ts:98`; `p.model` initialised "" `service.ts:109`, never set after (only desired via model.set) | adopt (default) |
| I8 | register: `--parent` link for spawned children | O cli.py:241; SK s11 | absent: no parent field; `usage.report` takes `spawn` only `work.ts:350` | adopt (default) |
| I9 | register/heartbeat: `--worktree` binding (auto-detect linked worktree cwd) used by health probes | O messaging.py:250-283; SK s9 | absent | adopt (default); needs health probes D13 |
| I10 | register: `--resume-ttl` stopped-slot retention (default 86400) | O cli.py:238; CS:708 | partial: 24 h hard-coded only for `--allow-offline` sends `domain.ts:298`; no resume window | adopt |
| I11 | Process attestation: pid + process start time captured at register, compared on every use | O trust.py:52-74, liveness.py:14-59; CS:792 | present: `owner(pid)` at register `service.ts:96`, `verified()` `domain.ts:181-187`, re-checked on write `service.ts:593` | adopt |
| I12 | Start-time rule: read start from OS at register, refuse if unreadable, one exact format, exact compare, backfill from next heartbeat/send, unverified until then | 01 Q3d; O liveness.py:14 (P11 same-second match bug in port) | partial: refuse-if-unreadable and exact compare exist (`common.ts:124-170`, shim uses `ps` on macOS); no backfill path, no "unverified until then" state | adopt (01 Q3d) |
| I13 | Kernel peer pid at accept (SO_PEERCRED / pidfd) bound to the principal's pid+start | 01 A1; review A1; O trust.py (ancestry) | absent: `wire.ts:108-131` authenticates by token and endpoint signature only | adapt (01 A1: keep tokens AND add kernel pid) |
| I14 | Caller must be the session's own process tree; ancestry walk (depth 32); `register --pid` must be self or ancestor | O trust.py:40-74; SK s2 | absent: no ancestry anywhere in CI | adapt (01 Q12: daemon-side ancestry check; standalone unverified with hint) |
| I15 | Managed identity checks run in the unsandboxed daemon (ancestry, start time, kernel pid) | 01 Q12 | absent | adopt (01 Q12) |
| I16 | whoami | O cli.py:307 | present: `service.ts:308-319` | adopt |
| I17 | `waiter_active` exposed in whoami | SK s8; O spool.py:121 | absent | adapt (with M28 waiter lock) |
| I18 | deregister marks stopped, releases claims | O messaging.py:885; SK s1 | partial: sets `stopped`, `listen=false` `service.ts:326-329`; claims not released, leases kept | adopt |
| I19 | deregister `--purge` (release slot at once), `--keep-leases`, `--prune-worktrees` | O cli.py:246-248 | absent | adopt (default) |
| I20 | Resumable stopped slot: re-register same alias reclaims slot, returns `resume_brief`, keeps worktrees, ledger tasks, queued mail | O messaging.py:283-554; SK s1; CS:708-718 | absent: duplicate alias is refused `service.ts:83` | adopt |
| I21 | Tombstones: peers checks harness session store; gone session frees alias, orphans queued direct mail, direct send refused; unreadable store = unknown | O tombstone.py:134; SK s1; CS:708-718 | absent (no tombstone code in CI) | adopt |
| I22 | Subagent isolation: nested subagents listen-off, hidden from default peers and broadcasts | O SK s1; CS:737 | present: `nested` flag `service.ts:104`, peers hide `service.ts:162`, broadcast skip `domain.ts:287`, listen refused `service.ts:331` | adopt |
| I23 | Subagent detection by harness hooks (`AGENT_BUS_SUBAGENT`, agy isSubagent payload, pi `!hasUI`), env overrides `AGENT_BUS_ROLE/LISTEN` | O adapters/agy hooks, adapters/pi/index.ts; SK s1 | absent in core (core has no env); adapters are synthetic decoders only | adapt (real-host profiles, see A) |
| I24 | peers listing `--project`, `--all` (includes subagents, offline, TOMBSTONED) | O messaging.py:1188; SK s1 | partial: `peers` lists non-nested + self `service.ts:160-177`; no `--all`, no offline/tombstone annotation | adopt |
| I25 | Live peer conflict: different process cannot replace a live registration or alias | CS:700 | present: `service.ts:83-86`, stale-binding check `service.ts:478-486` | adopt |
| I26 | Heartbeat: busy/idle state, ~30 s, last-seen, 300 s stale window | O messaging.py:966; CS:704 | present: adapter-only `service.ts:320-325`, stale 300 s `domain.ts:189` | adopt |
| I27 | Heartbeat `--status online/idle/busy` incl. `online`; leader TTL renewal by heartbeat | O cli.py:251-254 | partial: idle/busy only `service.ts:323`; leader renewal present `service.ts:324` | adopt |
| I28 | Quota-paused session heartbeat does not resume it | CS:704 | present: heartbeat never touches `paused` `service.ts:320-325` | adopt |
| I29 | Liveness reaping (`reap_stale`: dead pid / TTL expiry marks offline, releases claims) | O liveness.py:74 | partial: liveness evaluated lazily per call `domain.ts:188`, no state transition or claim release | adopt (default) |
| I30 | listen on/off; off stops auto prompts but pull still works | O messaging.py:1037; CS:738 | partial: bool on/off `service.ts:330-333`; orig has listen modes (`ALLOWED_LISTEN_MODES`) and updates `--mode/--role/--alias/--model/--auto-compact` in the same verb | adopt (default) |
| I31 | Project auto-detect (git repo name or `_global`); `gc --project ""` detects project (P9 orig wins) | O cli.py:231; 01 Q3e P9 | absent: project must be named at provision `service.ts:74` | adopt (orig wins P9) for CLI project inference; (default) elsewhere |
| I32 | Canonical workspace identity: aliases of one repo share project identity, protected roots enforced | CS:812-821 | absent | adopt (default) |
| I33 | Bounded owner discovery within hook deadline; recycled pid rejected | CS:812-818 | partial: `owner()` spawns `ps` on macOS (`common.ts:124-170`), no deadline budget | adopt (default) |

## 2. Messaging and delivery

| ID | Feature | Sources | Clean-room status and evidence | Disposition |
|---|---|---|---|---|
| M1 | Direct send by session id or `@alias`; unambiguous resolution | O messaging.py:1507; CS:842 | present: `domain.ts:191-198,292-303` | adopt |
| M2 | `project:<slug>` broadcast (skips subagents, listen-off, filtered) | O SK s1,s2; CS:828 | present: `domain.ts:282-291` | adopt |
| M3 | Role-queue targets `queue:<harness or any>/<role>` | O firewall.py:172; SK s4 | disabled-in-managed (standalone present `domain.ts:217,292`; fence `service.ts:447-453`) | adopt (CP1) |
| M4 | Envelope limits: body 4096 (task.result 8192), subject <=160 bytes single line, trimmed non-empty | O firewall.py:57,242; CS:828 | present: `domain.ts:264-269`; blank check via `bounded()` `common.ts:239` | adopt |
| M5 | Body blank/trim rule uses Python `strip()` character set (P7 orig wins) | 01 Q3e P7; O firewall.py | partial: JS `.trim()` `domain.ts:266`, `bin/bus.ts:133` differs in edge characters | adopt (orig wins P7) |
| M6 | Truncation never splits a character (code point, not UTF-16 unit) | 01 Q11; O (port bug P23) | present: `bounded()` rejects rather than truncates, byte-aware `common.ts:239-245` | adopt |
| M7 | Ten message kinds incl. `leader.changed` default normal | O cli.py ALLOWED_KINDS; CS:828 | present: `domain.ts:45-56` | adopt |
| M8 | Priority tiers and target-aware defaults (urgent for blocker/decision.needed/task.cancel; direct notice normal; project/board notice low) | O firewall.py:46; SK s2; CS:834 | partial: urgent set and project notice low present `domain.ts:273-279`; a board post notice defaults normal, not low (board is not `bulk`) | adopt |
| M9 | Urgent wakes immediately; normal coalesced digest (1500 ms) at idle/turn end; low pull-only | O spool.py, firewall.py:450; SK s2; CS:871 | partial: hint written for non-low when listening `domain.ts:358`; no coalescing/digest and no consumer | adapt (01 A4; CS:1395 managed pull-only, no injection) |
| M10 | Untrusted-message framing: body always quoted, framed envelope, control-like text escaped | O firewall.py:338-450; CS:963 | partial: body returned as `data.untrustedText` field `domain.ts:417`; no rendered frame (JSON-shape feature, not required) | adopt (framing guarantee only) |
| M11 | Direct send to offline/stopped/dead-pid session fails unless `--allow-offline` (resumable slot only) | O messaging.py:130-160; SK s1; CS:843 | present: `domain.ts:295-300`; `allow-offline` in form `commands.ts:36` | adopt |
| M12 | Tombstoned recipient refuses direct send, outranks `--allow-offline` | O messaging.py:162; CS:849 | absent (depends on I21) | adopt |
| M13 | Self-reply refused; `--allow-self` override | O messaging.py:1720-1945; cli.py:343,389 | partial: self-reply refused `domain.ts:261`; no override flag | adopt (default) |
| M14 | Reply routes to original counterparty; replying to own message goes to recipient | O messaging.py:1861; CS:845 | present: `domain.ts:256-260` | adopt |
| M15 | task.result / decision.needed / blocker replies auto-route to live project leader when stranded | O messaging.py:1861+; SK s1; CS:843 | absent | adopt (default) |
| M16 | Reply `--private` (board reply otherwise stays public on same thread) | O cli.py:386; SK s3 | absent: board parent always replies to board `domain.ts:256-258` | adopt (default) |
| M17 | Thread continuity; `--thread` explicit thread id on send/post | O cli.py:338,358 | partial: thread inherited from parent `domain.ts:326`; no explicit flag | adopt (default) |
| M18 | Idempotent writes (`--idempotency-key` / stable operation id), replay returns original result, conflict on changed args | O messaging.py:198-248; CS:424-445 | present (adapted): receipts `service.ts:487-531`, op ids `commands.ts:154` | adopt |
| M19 | Multiple `--artifact` refs per message | O cli.py:333 | partial: one `artifact` `commands.ts:36`, `domain.ts:304` | adopt (default) |
| M20 | `--require-model` (glob) on send/fanout/claim; claim skips non-matching model | O identity.py:82; SK s5; CS:1044 | absent | adopt |
| M21 | `--verifier` target on send | O cli.py:336 | absent | adopt (default) |
| M22 | `--epoch` fencing on master-scoped send/post/fanout/cancel/lease acquire (stale master rejected before change) | O leader.py:94; SK s7; CS:1214 | absent: `send` form has no epoch `commands.ts:36`; `leader(c)` used only by leader/swarm/tasks `work.ts:149,170,214,293` | adopt |
| M23 | Body from stdin / `--body` / `--body-file` | O cli.py:331-332 | partial: stdin or inline `bin/bus.ts:122-133` (65536 cap); no file option | adapt (stdin only is fine; default) |
| M24 | inbox: unacknowledged messages for recipient, paged | O messaging.py:2055; CS:860 | present: `domain.ts:382-428` (default 20, offset) | adopt |
| M25 | inbox filters `--include-low`, `--unread-only`, `--urgent-only`, `--no-mark`, `--auto-ack-info` | O cli.py:562-566 | partial: low always included, never marks (clean-room wins A4/CS:860); `--urgent-only` absent | adapt (clean-room wins; add urgent-only filter) |
| M26 | Explicit ACK; reads never ack; auto-ack is a frozen mutation | O messaging.py:2196; CS:860,931 | present: `domain.ts:369-381`, auto-ack write flag `service.ts:444` | adopt |
| M27 | ack multiple ids in one call | O cli.py:571 | partial: one id `commands.ts:29` | adopt (default) |
| M28 | wait: block until mail, timeout, parent-gone detection (`--parent`/`--owner-pid`) | O messaging.py:3015; cli.py:588-597; SK s8 | partial: 250 ms poll loop `bin/bus.ts:101-121`; parent-gone present `bin/bus.ts:104-109` | adapt (01 A4 push-based wait) |
| M29 | Wait timeout distinguishable from "bus unavailable" | O cli.py:859 (124); 01 A3/Q10 | partial: timeout returns same code 1 as managed-unavailable `bin/bus.ts:120`, `wire.ts:65-69` | adopt (feature; mechanism left to implementer) |
| M30 | wait `--coalesce-ms` (1500 default), `--heartbeat`/`--heartbeat-interval` (30 s), `--queues`, `--auto-claim` | O cli.py:592-596; SK s8 | absent | adapt (heartbeat/queue parts follow adapters; default) |
| M31 | Single per-session waiter lock (flock), `listen off` wakes and stops waiter | O spool.py:79-150; SK s8 | absent | adapt (A4: push subscription replaces spool waiter) |
| M32 | Wake-hint spool (NDJSON, bounded, committed-state recheck) | O spool.py:26-340; CS:871,1393 | partial: hint table + file writer `service.ts:409-431`, rotation drops oldest `:425`; no reader in repo | adapt (01 A4: DB truth, no durable byte cursor; reader-or-remove left to implementer) |
| M33 | Durable byte cursor for spool | O spool.py:242; 01 A4 | absent (by design CS:1394) | reject-recorded (01 A4) |
| M34 | Muted/ineligible recipient stored low, no wake; broadcasts skip silently | O filters.py; CS:966 | present: `domain.ts:346-359` | adopt |
| M35 | Compact-after-result: `--compact` on task.assign/fanout, supported targets only, duplicate-proof, auto-compact per session | O firewall.py:100-134; SK s4; CS:1088 | absent (no compact field anywhere) | adopt |
| M36 | Model-vendor/independent routing of review messages | O ledger.py:55-80 | partial: see S-area | adopt |
| M37 | Escalation-only planner delivery, model admission ordering | CS:907-946 | absent; spec itself says later push-certified profile | pending:Slice OpenSpec changes per checkpoint |
| M38 | Latest-epoch coalescing of leader.changed notices | CS:1241; O leader.py:123 | absent (no leader.changed broadcast, see L4) | adopt (default) |

## 3. Board

| ID | Feature | Sources | Clean-room status and evidence | Disposition |
|---|---|---|---|---|
| B1 | Board post: one canonical project-visible record, subject/body/kind/priority/artifact | O messaging.py:1263; CS:853 | present: `post` form `commands.ts:35`, `domain.ts:245,270-271` | adopt |
| B2 | `@mention` selective wake, skips code spans / quoted text, only live listening non-nested permitted peers | O firewall.py:63; SK s3; CS:853 | present: `domain.ts:223-229,282-291` | adopt |
| B3 | Explicit `--mention` list and `--allow-unregistered-mentions` | O cli.py:353-354 | absent (mentions parsed from body only) | adopt (default) |
| B4 | Ambiguous mention does not wake | CS:853 | present: alias unique per project `service.ts:83` | adopt |
| B5 | board listing with `--limit`; paging | O messaging.py:1441; CS:860 | present: offset/limit `domain.ts:386-404` | adopt |
| B6 | board filters `--after-seq/--before-seq/--thread/--mention/--kind` | O cli.py:365-370 | absent (offset/limit only `commands.ts:36`) | adopt (default; seq vs offset is mechanism, clean-room wins) |
| B7 | thread view | O messaging.py:2999 | present: `domain.ts:395-399` | adopt |
| B8 | Board posts readable by all project peers; reply stays on thread | CS:853 | present: `domain.ts:256-258,390` | adopt |

## 4. Trust and filters

| ID | Feature | Sources | Clean-room status and evidence | Disposition |
|---|---|---|---|---|
| T1 | block add/remove/list on own blocklist | O filters.py:294-360; SK s2 | partial: session ids only (`sid.parse` `service.ts:373`); no `@alias` / `role:` patterns, no `--reason` | adopt |
| T2 | Blocked direct send fails synchronously, nothing queued or woken | O filters.py:150-212; CS:964 | present: `domain.ts:294` | adopt |
| T3 | Blocked attempts audited; 3rd within 5 min escalates; status shows BLOCKED_SENDER warning | O filters.py:71-148,212; SK s2 | absent: no audit row on block (`service.ts:605-613` audits successful actions only) | adopt (default) |
| T4 | allowlist set/add/remove/off/list | O filters.py:361-499 | partial: `service.ts:379-385`, session ids only | adopt |
| T5 | allowlist `--mode reject` (synchronous refusal) vs `mute` (store low, no wake) | O cli.py:730-734; CS:964 | partial: mute only `domain.ts:348-352`; reject absent | adopt |
| T6 | Allowlist matches only attested senders (spoofed `--session` cannot match) | O filters.py; SK s2 | partial: sender identity is token-bound, so spoofing impossible by construction; no attested-only distinction | adapt |
| T7 | Precedence: `human:*` never blocked > explicit block > allowlist; block beats allowlist even for urgent | O filters.py:150; SK s2 | partial: block-first order `domain.ts:218-222`; no human exemption (operator cannot send as a session) | adopt |
| T8 | Edit another session's filters from a human shell (`--for`) | O cli.py:719-741 | absent (recipient scope only, CLI.md table) | adopt (default) |
| T9 | trust add / deny / revoke / list (per-peer, incarnation-bound grants) | O trust.py:167-251; SK s2 | present: `service.ts:359-404` (live target required `:391`) | adopt |
| T10 | trust deny wins over per-peer grant and project trust; `--block` combined step | O trust.py:304-391; cli.py:708 | partial: deny wins `domain.ts:354`; no combined `--block` | adopt (default) |
| T11 | Project trust, human-only, one slug, never covers subagents | O trust.py:252-300; SK s2; CS:985 | present: `service.ts:269-272` (operator only), `domain.ts:355` excludes nested | adopt |
| T12 | Provenance states: unverified / attested / trusted / declined / project | O trust.py:304; CS:952 | partial: unverified, attested, granted, muted `domain.ts:418-424`; "declined" not rendered distinct | adopt |
| T13 | Send-time sender snapshot (pid, pid_start, role, project), incarnation-changed warning, proof dropped on reassignment | O messaging.py:69-83; SK s2 | partial: `attested` boolean only `domain.ts:309-322,336`; no snapshot/incarnation warning | adapt (01 A1: tokens plus kernel pid) |
| T14 | Structured attestation: single-use token bound to op, TTL 10 s, consumed in the send transaction, mint only by direct adapter child | O trust.py:97-160; SK s2; CS:1012 | present: mint `service.ts:348-358` (adapter only), consume `domain.ts:309-322`, proof binds op+fingerprint | adopt |
| T15 | Trust commands only valid from the recipient's own session (`CALLER_UNVERIFIED`); human-only actions | O trust.py:74-82,252 | present (adapted): token scoping `service.ts:43-61`, `human()` `domain.ts:203` | adopt |
| T16 | Passcodes retired; no passcode/env token | SK s2 | present (none exist) | adopt |
| T17 | Trust never persists raw authorization material | CS:985 | present: only hashes stored `service.ts:62-68` | adopt |

## 5. Context packs and artifacts

| ID | Feature | Sources | Clean-room status and evidence | Disposition |
|---|---|---|---|---|
| C1 | stage-artifact (bounded stdin to private staged ref) | O firewall.py:326; cli.py:321 | partial: body stored in DB project JSON, id = hash(kind+"\n"+body) `service.ts:283-295`; no `--name/--from-file`, no staged file | adapt (01 A8 file-backed; pending detail) |
| C2 | Artifact path policy (regular readable files under approved roots, no traversal/symlink) | O firewall.py:227; CS:974-983 | absent as such (refs are content ids; `file()` guards `common.ts:99`) | adapt |
| C3 | context create (`--name`, summary <=8192, `--files`, `--artifact`) | O context_packs.py:64; SK s2 | partial: one text blob <=8192, no name/files/artifacts `service.ts:285` | adopt |
| C4 | Pack snapshot copies are independent, read-only 0400 (hardlink rejected) | O context_packs.py:32; 01 A8; CS:975 | absent (no files) | adapt (01 A8: independent copy, 0400) |
| C5 | `--fork <pack or @alias>` on send/post/fanout/handoff-task | O context_packs.py:184; cli.py:335,356,402 | absent | adopt (01 A8 "plus --fork") |
| C6 | context show / list (`--limit`, `--project`) | O context_packs.py:158-183 | partial: show/list present `service.ts:296-302`; list has no filters | adopt |
| C7 | Pack dedupe by content hash; second author attributed to first | review B3 | present as clean-room behaviour (`service.ts:287`) | pending:Decide file-backed context packs |
| C8 | Stopped-resume brings packs back (resume_brief) | O messaging.py:283; map "Not yet specified" | absent | pending:Decide file-backed context packs |
| C9 | Publication atomic: no partial pack visible | CS:1029 | present: single transaction `service.ts:622` | adopt |
| C10 | Review drops implementer-created packs and labels summary `CLAIM:`; `REQUEST_PACK:` on every slice | O ledger.py:92,713; SK s4 | partial: request ref carried on review message `work.ts:340-345`; no CLAIM label, no pack filtering | adopt |

## 6. Swarm, tasks, fanout, claims, verify

All rows in this area are standalone-only in clean-room today (fence `service.ts:447-453`).

| ID | Feature | Sources | Clean-room status and evidence | Disposition |
|---|---|---|---|---|
| S1 | swarm init (title, goal, verifier queue, request pack) | O ledger.py:143; SK s4 | disabled-in-managed (standalone partial: `id/epoch/request/verifier` `work.ts:213-227`, no title/goal) | adopt (CP1) |
| S2 | swarm title edit | O ledger.py:222 | absent | adopt (default) |
| S3 | swarm close (only when all tasks terminal) / status | O ledger.py:265,342; CS:1066 | disabled-in-managed (standalone present `work.ts:228-242`) | adopt (CP1) |
| S4 | Run rollup (counts by state) in status | O ledger.py:105 | absent (`work.ts:241` returns raw list) | adopt (default) |
| S5 | `--independent-verify` flag: only different-vendor model may claim/verify; unknown vendor refused; human allowed | O ledger.py:55-80; SK s4; CS:1073 | partial: always enforced when a review exists (`independent()` `work.ts:24-33,50-58,264`); no opt-in flag | adapt (clean-room wins) |
| S6 | tasks add (title, workstream, owner, verifier, worktree, depends-on) | O ledger.py:362; cli.py:523-530 | disabled-in-managed (standalone partial `work.ts:294-308`: id/title/deps/epoch only) | adopt (CP1) |
| S7 | tasks update (state, owner, waited-on, workstream, artifact, notes); cannot set done | O ledger.py:458; cli.py:531-538; SK s4 | disabled-in-managed (standalone partial: state/revision/deps `work.ts:325-347`; done excluded `:326-334`) | adopt (CP1) |
| S8 | tasks verify approve / requeue with reason; claim before verify | O ledger.py:525; SK s4; CS:1080 | disabled-in-managed (standalone partial: verdict approve/reject, revision-bound `work.ts:250-292`, no reason) | adopt (CP1) |
| S9 | tasks list filters (`--state`, `--workstream`) | O cli.py:545-548 | absent | adopt (default) |
| S10 | Dependencies: resolve within run, dedupe, reject cycles, never auto-schedule | O ledger.py:297-340; CS:1066 | disabled-in-managed (standalone present `work.ts:312-324`; DFS closed as not-a-bug by 01 B4) | adopt (CP1) |
| S11 | Ledger auto-sync on fanout/claim/reply/cancel (task state follows messages) | O ledger.py:653-899; SK s4 | partial: in_review creates review message `work.ts:336-346`; claim/result/cancel do not touch tasks | adopt (default) |
| S12 | Rework: rejected slice returns to working, old review settled, owner notified | O ledger.py:525; CS:1084 | disabled-in-managed (standalone present `work.ts:273-290`) | adopt (CP1) |
| S13 | Wave review tasks (`plan_wave_review`, create review task per integrated wave) | O ledger.py:900-988 | absent | adopt (follows W-area) |
| S14 | claim: eligible role/harness work, priority then enqueue order, 900 s default TTL, not while stopped/paused/nested | O messaging.py:2222; CS:1037 | disabled-in-managed (standalone partial `work.ts:39-72`: fixed 900 s, no `--queue`, `--ttl`; ordering by priority only, stable order) | adopt (CP1) |
| S15 | release-claim; claim expiry makes work reclaimable | O messaging.py:2340; CS:1037 | disabled-in-managed (standalone present `work.ts:73-85`) | adopt (CP1) |
| S16 | Atomic claim race: exactly one winner; bound workspace transfers with claim | CS:1040 | disabled-in-managed (standalone: single transaction; no workspace) | adopt (CP1) |
| S17 | fanout batch: validate all slices first, commit together; count/slice templating (`--slice`, `--count`, `--brief`, `--brief-file`) | O messaging.py:2531; SK s4; CS:1048 | disabled-in-managed (standalone partial: JSON array body <=16 slices all-or-nothing `work.ts:86-114`; no templating/brief file) | adopt (CP1) |
| S18 | fanout options: `--priority`, `--require-model`, `--fork`, `--verifier`, `--epoch`, `--idempotency-key`, `--compact` | O cli.py:393-410 | absent (priority/epoch/require-model/fork/compact not in form) | adopt |
| S19 | cancel message or fanout batch with reason; notify only live claimants/recipients; settled work untouched | O messaging.py:2873; CS:1055 | disabled-in-managed (standalone partial `work.ts:115-143`; no `--reason`, no epoch) | adopt (CP1) |
| S20 | handoff-task (`--to`, `--require-model`, `--worktree`, `--fork`): transfer claim + worktree + leases + pack coherently, atomic | O messaging.py:2373; SK s5; CS:1059 | absent (not in forms) | adopt |
| S21 | Verifier gate review message re-claimable only by independent reviewer | O ledger.py:70-90 | disabled-in-managed (standalone present `work.ts:47-58`) | adopt (CP1) |
| S22 | Optimized dispatch playbook: lane record, plan revision recheck, overlap refusal, idempotent dispatch | CS:1095-1117 | absent | pending:Slice OpenSpec changes per checkpoint |
| S23 | Per-attempt execution budgets and aggregate budget reservations | CS:1118,1177 | absent | pending:Slice OpenSpec changes per checkpoint |
| S24 | Finite review/milestone traffic, rework allowance | CS:1129 | absent | pending:Slice OpenSpec changes per checkpoint |
| S25 | Plan Builder dispatch (write-enabled console): roster first, idempotent assigns, retry/reassign, depends gating | O tools/agent-bus-ui/server.py; SK s12; CS:1194 | absent | pending:Decide web console scope |

## 7. Leader and leases

| ID | Feature | Sources | Clean-room status and evidence | Disposition |
|---|---|---|---|---|
| L1 | leader claim: epoch 1 or epoch+1 takeover; fails while holder alive | O leader.py:209; SK s7; CS:1213 | disabled-in-managed (standalone partial `work.ts:144-157`: refuses on unexpired lease, ignores holder pid liveness, so dead holder with unexpired TTL still blocks) | adopt (CP1) |
| L2 | Takeover adopts direct mail, board mentions, swarm runs, open waves, leases, worktrees | O leader.py:209-489; SK s7 | absent (`work.ts:150-154` only swaps holder) | adopt |
| L3 | Default 120 s lease TTL, renewed only by actual holder's heartbeat | O cli.py:651; CS:1214 | disabled-in-managed for claim; heartbeat renewal present `service.ts:324` | adopt |
| L4 | leader.changed broadcast on epoch change | O leader.py:123 | absent | adopt (default) |
| L5 | leader checkpoint (`--ledger`, `--summary`), bounded | O leader.py:489; SK s7 | disabled-in-managed (standalone partial `work.ts:178-181`: body <=2048, no ledger path) | adopt (CP1) |
| L6 | leader release (holder only) / status | O leader.py:539,82 | disabled-in-managed (standalone present `work.ts:158-177`) | adopt (CP1) |
| L7 | leader transfer: human force-transfer (convention only in orig) | O cli.py:659; SK s7 | disabled-in-managed (standalone: requires current holder + epoch `work.ts:168-177`, so the dead-holder succession case cannot be served) | adopt (default; owner to confirm human gate) |
| L8 | Stale epoch rejected before any change | O leader.py:94; CS:1216 | disabled-in-managed (standalone `domain.ts:206-216`; non-integer epoch rejected by exact string compare) | adopt (01 Q11 non-integer epochs) |
| L9 | Resumable wave checkpoints with successor revalidation | CS:1248 | absent | pending:Slice OpenSpec changes per checkpoint |
| L10 | lease acquire/check/renew/release/list for globs, tasks, named resources; TTL 1800; atomic multi-lease | O leases.py:146-398; CS:1220 | disabled-in-managed (standalone partial `work.ts:182-212`: resources only, renew/release by resource name, no kinds, no `--id`, no `--force`) | adopt (CP1) |
| L11 | Exact glob overlap (segment DP) vs prefix-only compare | O leases.py:38-105; review B4 | partial: prefix before first `*` `work.ts:15-23` (conservative false positives only) | adopt (B4 fix, optional) |
| L12 | Lease force-release by leader/human | O cli.py:639 | absent | adopt (default) |
| L13 | Planner/lead separation, ACTIVE handoff states, planner parking | CS:1256-1288 | absent | pending:Slice OpenSpec changes per checkpoint |

## 8. Worktrees and waves

| ID | Feature | Sources | Clean-room status and evidence | Disposition |
|---|---|---|---|---|
| W1 | worktree create (share/branch modes, base-ref, globs, resources, ttl) with lease binding, cleanup on git failure | O worktrees.py:159; SK s6; CS:1227 | absent (not in `commands.ts` forms; CLI.md "Refused") | adopt; pending:Decide managed applicability of git effects |
| W2 | worktree list / inspect / conflicts (read-only) | O worktrees.py:310-378 | absent | adopt; same pending |
| W3 | worktree remove refuses dirty/unmerged, `--force`, `--merged-into` | O worktrees.py:379-469; SK s6 | absent | adopt; same pending |
| W4 | Primary checkout never removed; no silent removal of unrelated files | CS:1228 | absent | adopt |
| W5 | wave open (integration branch + worktree, base HEAD resolved, detached base refused) | O waves.py:110; SK s6 | absent | adopt; same pending |
| W6 | fanout `--wave --worktree-per-slice --base` (one worktree + lease per slice; SLICE_OVERLAP) | O waves.py:224; SK s6 | absent | adopt |
| W7 | wave integrate (merge --no-ff done slices, conflict aborts, `--review --independent --verifier --cleanup`) | O waves.py:310 | absent | adopt |
| W8 | wave land ff-only, refuses unless verified tip, never forces, `--keep-worktree` | O waves.py:447; CS:1234 | absent | adopt |
| W9 | wave status / abandon | O waves.py:190,520 | absent | adopt |
| W10 | Landing requires fresh approval for current tip | CS:1237 | absent | adopt |
| W11 | Exit-7 class for worktree errors (feature = distinct dirty/unmerged refusal) | O cli.py; CS:1662 | absent | adopt (feature only; code excluded) |
| W12 | External effect persisted intent and CAS refs (future profile) | CS:1290 | absent | pending:Decide managed applicability of git effects |

## 9. Daemon, health, housekeeping, gc

| ID | Feature | Sources | Clean-room status and evidence | Disposition |
|---|---|---|---|---|
| D1 | daemon start (foreground or background child), single instance lock | O daemon.py:140; SK s9 | partial: `daemon start` runs the managed exchange in foreground `wire.ts:77-157`; single owner via root flock `storage.ts` (`dirLock`); no background mode, no sweep | adopt |
| D2 | daemon stop (human-only, SIGTERM to lockfile pid after pid+start verify) | O daemon.py:234 | absent (no stop verb; `SIGTERM` handler `wire.ts:155-156`) | adopt |
| D3 | daemon status with lockfile info and `DAEMON_VERSION_DRIFT` | O daemon.py:87; 01 A2 | partial: informational mode/root only `bin/bus.ts:82-86` | adopt (runtime_hash drift, 01 A2) |
| D4 | runtime_hash drift detection | O daemon.py:44; 01 A2 | absent | adopt (01 A2) |
| D5 | launchd plist print-only (never installs, no leader flags) | O daemon.py:256; 01 A2; CS:1662 | absent | adopt (01 A2) |
| D6 | Tuning flags on start: `--sweep-interval`, `--worktree-idle-ttl`, `--transcript-idle-ttl`, `--no-probe-logs`, `--reap-grace-seconds`, `--stale-target-hours` | O cli.py:278-287 | absent | adopt (default) |
| D7 | Sweep loop: reap_stale, tombstone retirement, `monitor --notify` nudges, health probes, drain requests | O daemon.py:529-619 | absent | adopt |
| D8 | daemon_requests table for sandboxed callers (enqueue-only reap-peer / prune-worktree / prune-targets / sweep; completed rows pruned 7 days; result notice from `system:daemon`) | O daemon.py:281-517; SK s9; 01 A2 | absent (managed socket replaces it, CS:403) | pending:Choose a route for sandboxed callers |
| D9 | reap-peer: leader-only (live holder, exact epoch, not subagent), target same-project pi/claude/opencode, pid_start match, comm allowlist | O housekeeping.py:57-148; SK s9 | absent | adopt (01 A2); pending:Decide managed applicability of git effects for managed gating |
| D10 | Two-tick reap: SIGTERM then re-verify pid+start before SIGKILL, abort on pid reuse | O housekeeping.py:154-264; 01 A2 | absent | adopt (01 A2) |
| D11 | `--allow-leader-reap` / `--allow-leader-cleanup` opt-ins (off by default); disabled requests rejected with notice | O cli.py:284-285; SK s9; 01 A2 | absent | adopt (01 A2) |
| D12 | prune-worktree (clean, merged-into-ref linked worktrees only) / prune-targets (non-symlink `target/` older than N hours inside linked worktrees; `--dry-run`) | O housekeeping.py:264-396; SK s9 | absent | adopt; dry-run fails safe (01 Q11; port bug P20) |
| D13 | Worker health probes: WORKER_STALLED (no worktree change + no transcript growth), WORKER_LOG_ERROR classes (quota_429, out_of_credits, network_timeout, api_5xx, harness_error) from bounded 64 KB JSONL tail | O health.py:243-534; SK s9; CS:1315 | absent (metadata decoders exist for observation only: `adapters/*/decoder.ts`) | adopt |
| D14 | Health alert retried when a leader appears later (no silent drop) | 01 Q11; port/orig bug P21 | absent | adopt (01 Q11) |
| D15 | gc `--reap-hung` (flags WORKER_STALLED then SIGTERM) and `--prune-targets` (human-only, `--dry-run`) | O cli.py:693-698; SK s9; housekeeping.py:397 | absent (CLI.md: "GC refused") | adopt (default) |
| D16 | Bounded DB executor off the listener event loop; busy backpressure | CS:1388; CI | present: `executor.ts`, `wire.ts:83-131` (24/32 in-flight caps) | adopt |
| D17 | Stop promptly on SIGTERM (daemon, headless worker) | 01 Q11 | partial: daemon stops `wire.ts:147-156`; headless absent | adopt (01 Q11) |
| D18 | Optional exclusive maintenance ownership (one sidecar at a time) | CS:1323 | partial: root flock gives single owner | adopt |
| D19 | `--bus-dir` root override | O cli.py:222 | present as `--root` `bin/bus.ts:71-75` | adopt |

## 10. Headless worker

| ID | Feature | Sources | Clean-room status and evidence | Disposition |
|---|---|---|---|---|
| H1 | `headless claude` worker: runs each task.assign/query through `claude -p --resume`, replies result or blocker | O headless.py:272; SK s4 | absent (CLI.md "headless refused") | adopt |
| H2 | Human-launched only; core never spawns another harness | O SK s1; CS:1345 | present (no spawn code in CI) | adopt |
| H3 | Permission default | O headless.py (`bypassPermissions` default cli.py:609); 01 A7/Q18 | absent | adopt as `acceptEdits` default (01 A7/Q18); bypass default reject-recorded |
| H4 | Refuses outside a bus worktree unless `--allow-outside-worktree`; wider modes only by explicit flag | 01 Q18 | absent | adopt (01 Q18) |
| H5 | `--accept-from` attested sender list; re-registered sender incarnation rejected | O SK s2; headless.py:172 | absent | adopt |
| H6 | Untrusted framing on every task; never executes board posts; results >8192 go to artifact | O headless.py:77-152 | absent | adopt |
| H7 | Heartbeat + claim renewal while child runs; requeue unprocessed mail if killed | O headless.py:152-262 | absent | adopt |
| H8 | Never double-run a task after keepalive failure (orig leaves child running, port kills) | 01 Q11; P19 | absent | adopt (01 Q11) |
| H9 | Stops promptly on SIGTERM (orig exits, port only sets flag) | 01 Q11; P18 | absent | adopt (01 Q11) |
| H10 | `--session-uuid` resume, `--alias`, `--role`, `--queues`, `--timeout`, `-- extra claude args`, `--claude-bin` | O cli.py:600-616 | absent | adopt (default; extra args subject to H3/H4) |
| H11 | `claude-headless` as compact-capable target | O firewall.py:100; SK s4 | absent | adopt with M35 |

## 11. Quota and model

| ID | Feature | Sources | Clean-room status and evidence | Disposition |
|---|---|---|---|---|
| Q1 | quota pause: reason, `--resume-after` seconds, `--requeue-claimed` | O messaging.py:1097; SK s5 | partial: bare pause bool `service.ts:334-337` | adopt |
| Q2 | quota resume (`--model` scoped) | O messaging.py:1152 | partial: bare resume `service.ts:334-337` | adopt |
| Q3 | Paused session cannot claim | CS:704, O | present: `work.ts:41` (standalone; claims disabled in managed) | adopt |
| Q4 | model set `<provider>/<id>[:thinking]` with generation-versioned desired state, pi-only targets, `--to`, `--project` fleet form, epoch required for agents, human bypass | O messaging.py:703-833; firewall.py:135-166; SK s5 | disabled-in-managed (standalone partial `service.ts:273-282`: operator only, pi target live, desired + generation) | pending:Decide model switch handlers |
| Q5 | Non-pi targets rejected without writing (fleet form lists rejected entries) | O firewall.py:158; SK s5 | partial: single-target refusal `service.ts:277` | pending:Decide model switch handlers |
| Q6 | model applied / failed / cleared confirmations (adapter-internal, attested self only, stale generation cannot overwrite newer) | O messaging.py:843-885; CS:1334 | partial/dead: forms parsed `commands.ts:69-71`, no handler (`work.ts:383`) | pending:Decide model switch handlers |
| Q7 | pending_resume for stopped/listen-off pi targets; reconcile on session_start | O messaging.py:703+; SK s5 | absent | pending:Decide model switch handlers |
| Q8 | Status shows `desired=<model>#<gen>` | SK s5 | partial: `desired`,`generation` in peers list `service.ts:174-175` | adopt |
| Q9 | Usage report: spawn-id idempotent, tokens input/output/cache read/write, cost, turns, context tokens, source self/parent, authorisation rules | O messaging.py:554-700; SK s11 | partial: spawn-id idempotent with five metrics `work.ts:350-364`; no parent/child/agent/model/turns/context, no authorisation split | adopt |
| Q10 | usage summary (events, fresh_output, cost, `unknown_spawns`), filters by session/parent/project | O ledger.py:989; SK s11; CS:1352 | partial: totals + `known` counts `work.ts:365-381`, no unknown_spawns | adopt |
| Q11 | Unknown usage never counted as zero | CS:1343,1359 | present: null metrics `work.ts:352-362` | adopt |
| Q12 | Explicit model tier selection, tier ladders | CS:1370; SK s10 | absent | pending:Slice OpenSpec changes per checkpoint |

## 12. Monitor, status, watch

| ID | Feature | Sources | Clean-room status and evidence | Disposition |
|---|---|---|---|---|
| N1 | status / monitor / escalations as distinct readouts | O watch.py:70,100; monitor.py:55; 01 map "status/monitor/escalations split" | partial: one shared case returns the same structure `service.ts:224-252` | adopt (split pending in map; review P0) |
| N2 | status `--all` (include offline), BLOCKED_SENDER warning, skill drift (`find_skill_drift`) | O watch.py:36-216 | absent | adopt (default) |
| N3 | monitor stall classes: WAIT_CYCLE, ALL_IDLE_OPEN_WORK, UNACKED_DELIVERY, UNSTAFFED_QUEUE, ORPHANED_ESCALATION | O monitor.py:55-287; SK s4; CS:1315 | partial: overdue unacked and unfilled-queue lists only `service.ts:235-247`; no wait-cycle, all-idle, orphaned escalation | adopt |
| N4 | monitor thresholds (`--idle/--ack/--queue-threshold`, `--cooldown`) and `--notify` targeted dedup nudges to leader | O cli.py:551-557; monitor.py:287 | absent (fixed 300 s / 120 s constants) | adopt |
| N5 | escalations list (blockers/decisions, unacked) | O watch.py:70 | partial: `blockers` array in the shared status case `service.ts:236-238` | adopt (with N1) |
| N6 | watch events stream (`--poll-ms`, `--since`) | O watch.py:350 | partial: finite audit snapshot `service.ts:219-221` (CLI.md says finite) | adapt (clean-room wins) |
| N7 | archive export (`--dest`), non-mutating | O watch.py:388; CS:1311 | partial: same audit snapshot, no export file | adopt |
| N8 | Audit log with stable event identities, no raw tokens, bounded | O db.py audit; CS:1309 | present: `service.ts:605-616` (keeps 10000) | adopt |
| N9 | Read-only commands never reap/compact/ack | CS:1309 | present: reads skip receipts/write `service.ts:444,500` | adopt |

## 13. TUI, views, web console

| ID | Feature | Sources | Clean-room status and evidence | Disposition |
|---|---|---|---|---|
| U1 | `board --tui` interactive curses board: roster/posts/inspector panes, views board/artifacts/locks, keys a/l/c/r, compose/reply | O tui.py:24-677; SK s3 | partial/stub: `--tui` accepted, prints flattened JSON text frame `bin/bus.ts:170-187`, no interaction | adapt (01 Q13: Ink, separate package under packages/, no JSX; reject pixel parity A6) |
| U2 | `board --dump-frame WxH --view <view>` deterministic terminal frame, bounded dims | O tui.py:553; CS:460; CLI.md (20-240 x 4-100) | partial: bounds present `bin/bus.ts:174-186`; no `--view`; content is truncated JSON, not a board layout | adopt (frame determinism) ; pending:Decide TUI board views |
| U3 | Curses pixel parity | O tui.py; 01 A6 | absent (deliberately) | reject-recorded (01 A6) |
| U4 | Compose / reply from TUI | O tui.py:568 | absent | pending:Decide TUI board views |
| U5 | Web console (clean-room): loopback, read-only, 4 views (Live Sessions, Needs Attention, Wave Map, Events), Live Mosaic with pin/pause | CS:537-620; CI adapters/web | present: `adapters/web/main.ts`, `browser.ts:43`, `layout.ts:1-16` (prototype; real-source gate open per HOSTS.md) | adopt |
| U6 | Peer inspector, authorized evidence preview, readiness/maintenance preview, structured trust/ledger drift | CS:577-605 | partial: inspect button `browser.ts:122`; previews/drift unverified | pending:Decide web console scope |
| U7 | Orig web mission control (stdlib server, tokened loopback, human mutations via CLI): attention, runs, tasks, worktrees, leases, audit, artifacts, SSE events, Builder | O tools/agent-bus-ui/server.py:360-470; SK s12 | absent as such (clean-room console is read-only by spec) | pending:Decide web console scope |
| U8 | Write-enabled console (trust, filters, daemon, GC controls) | CS:606 | absent | pending:Decide web console scope |
| U9 | Transcript observation (metadata activity default; content grant, Follow, sanitized excerpts, 20 sources, 4 reads/s, 64 KiB queues) | CS:621-691; CI `observation.ts`, `hub.ts` | present for synthetic profiles only (`observation.ts:25`, `hub.ts:57-123`); real profiles unverified (evidence/result.json) | adopt (real hosts = stretch, 01 Q5) |

## 14. MCP

| ID | Feature | Sources | Clean-room status and evidence | Disposition |
|---|---|---|---|---|
| X1 | Local stdio MCP bridge (JSON-RPC, initialize/tools list/call, serialized, explicit op on mutations) | CS:402; CI mcp.ts | present: `mcp.ts:24-118`, `bin/bus.ts:97-100` (managed session only) | adopt |
| X2 | MCP tools: inbox, status, send, ack | CS:408; CI | present: `mcp.ts:5-17` | adopt |
| X3 | MCP tools beyond those four (board, claim, leader, tasks, ...) | orig has no MCP; CS:1398 defers | absent | pending:Decide MCP tool surface |
| X4 | MCP op default `read` for read tools | review B4 | present; closed as not a bug (01 B4) | adopt |
| X5 | Remote/HTTP MCP | CS:407 | absent (deferred in spec) | pending:Decide MCP tool surface |
| X6 | Generic MCP client is a pull client, not a wakeable worker | CS:797 | present: no registration by MCP | adopt |

## 15. Skill manager (orig `skill_manager/`, clean-room `bin/skill-manager.ts`)

orig-port-findings.md marks skill_manager internals as unchecked; rows below come from orig function inventory, clean-room code and CS:1404-1431 only.

| ID | Feature | Sources | Clean-room status and evidence | Disposition |
|---|---|---|---|---|
| K1 | Catalog of definitions (source, version/digest, targets) loaded from a directory; `--validate-catalog` | O skill_manager/catalog.py:235; cli.py:25-40; CS:1408 | partial: single-file catalog `{version,source,digest,target}` `bin/skill-manager.ts:13-18`; no directory, no multi-target | pending:Finish the skill-manager comparison |
| K2 | Interactive TUI selection of skills per harness | O skill_manager/ui.py; cli.py:42 | absent (plan/install verbs only) | pending:Finish the skill-manager comparison |
| K3 | Project discovery `--project` (opt-in) | O skill_manager/cli.py:24; CS:1409 | absent | pending:Finish the skill-manager comparison |
| K4 | Source kinds: local path, git (https), npm pack, skills CLI, plugin/marketplace; allowlisted commands, previews, size/time limits | O sources.py:415, commands.py:149-393; CS:1415 | absent (local text source only, CLI.md) | pending:Finish the skill-manager comparison |
| K5 | Tree digest and safe tar extraction (no traversal/symlinks; typeflag 7 leniency P25) | O sources.py:141,234 | partial: sha256 of one file `bin/skill-manager.ts:41` | pending:Finish the skill-manager comparison |
| K6 | Per-harness target adapters and installation discovery (pi, claude, agy, opencode; plugin/package-owned copies read-only) | O targets.py:54-283; CS:1409 | absent | pending:Finish the skill-manager comparison |
| K7 | Plan then approve-write; replace needs explicit flag; destination hash re-checked immediately before atomic replace | O manager.py:103-220; CS:1422 | present (single file): plan hash, `approve-write`, `replace`, recheck `bin/skill-manager.ts:43-62` | adopt |
| K8 | Rollback restore of previous content on failed swap, report primary and cleanup failure | CS:1429 | partial: temp-file stage + `renameSync` (atomic), original untouched on failure, cleanup warning on stderr `bin/skill-manager.ts:53-70` | adopt |
| K9 | Persistent managed-install state store | O state.py | absent | pending:Finish the skill-manager comparison |
| K10 | Independent of bus session and DB; opens no bus DB | CS:1408 | present: only `dirLock` + files | adopt |

## 16. Adapters (real hosts)

Clean-room adapters are trusted local executable packages with synthetic decoders; nothing is verified against an installed harness (HOSTS.md, evidence/result.json `installed_harness_versions_verified: []`, `rollout: hold`).

| ID | Feature | Sources | Clean-room status and evidence | Disposition |
|---|---|---|---|---|
| A1 | Pi extension: session_start/shutdown register + deregister, agent_start/settled busy/idle, model_select, bus_send/bus_reply/bus_trust_confirm tools with adapter-minted attestation, `/bus-listen`, `/bus-compact`, `/bus-role`, `/bus-status`, `/bus-board` | O adapters/pi/index.ts:426-839; SK s2,s4,s5 | partial: `packages/pi` pull adapter (inbox, send, ack, heartbeat, signal) + synthetic `synthetic.pi-v3` decoder `adapters/pi/decoder.ts`; no slash commands, no mint tools, no compact | adopt (01 Q5 real-host stretch) |
| A2 | Pi applies pending model switch at agent_settled and confirms generation | O adapters/pi/index.ts:544; SK s5 | absent | pending:Decide model switch handlers |
| A3 | Claude hooks: SessionStart/UserPromptSubmit/Stop, bus_monitor push with monitor rebind on conversation change | O adapters/claude/hooks/*.py, bin/bus_monitor.py; CS:723 | partial: `packages/claude` pull + `synthetic.claude-display` decoder | adopt (stretch) |
| A4 | Agy hooks: Stop guard with waiter re-arm, `AGENT_BUS_AGY_AUTO_WAIT`, subagent never trapped, kqueue waiter | O adapters/agy/hooks/bus-hook.py; SK s8 | partial: `packages/agy` pull + headless NDJSON decoder only; interactive unavailable | adopt (stretch) |
| A5 | OpenCode plugin: session binding from `event` hook, child sessions excluded, session.idle compaction | O adapters/opencode/index.js:345-387 | partial: `packages/opencode` pull + `synthetic.opencode-local` | adopt (stretch) |
| A6 | Installers (`install.sh`/`uninstall.sh` per harness, skill mount, package.json mounts) | O adapters/*/install.sh; skills/agent-bus | partial: `bin/extensions.ts` inspect/stage/run approved immutable packages; no host installer | adapt (CS:480 no script execution; default) |
| A7 | Adapter operation allowlist and attestation boundaries (inbox, status, ack, send, heartbeat, signal, demand, publish) | CS:508; CI `service.ts:456-471` | present | adopt |
| A8 | Supervised executable plugin protocol (nonce handshake, framed IPC, stripped env, bounded frames) | CS:486-507; HOSTS.md | present: `bin/extensions.ts`, `adapters/sdk/*`, `packages/*/manifest.json` | adopt |
| A9 | Data packs (handoff-kit role cards + inbox view) | CS:526; CI `packs/handoff-kit`, `packages/handoff-kit` | present | adopt |
| A10 | Real-host version evidence and verified profiles (pi v3, claude display, opencode local, agy headless), rollout hold to canary | evidence/result.json; HOSTS.md; 01 Q5 | absent | adopt (01 Q5, final stretch) |
| A11 | Adapter-side heartbeat ~30 s outside model turns; prompt admission confirmation | CS:721,785 | partial: heartbeat op exists `service.ts:320`; no host hook installed (HOSTS.md) | adopt (stretch) |
| A12 | Fanout aggregate model-visible cap 8192 bytes in host fanout results | CS:748 | absent | adopt (stretch) |
| A13 | One-turn role intake from verified role cards; no separate bootstrap turn | CS:766,992-1011,1152-1176 | partial: card files built `bin/build.ts:21-24`; intake/acceptance protocol absent | pending:Slice OpenSpec changes per checkpoint |

## 17. Runtime, storage and CLI contract

| ID | Feature | Sources | Clean-room status and evidence | Disposition |
|---|---|---|---|---|
| R1 | Independent state root, refuses legacy/foreign/symlinked/unmarked roots | CS:336; CI storage.ts:77-261 | present | adopt |
| R2 | Explicit standalone vs managed root; no silent downgrade | CS:376; CI | present: `bin/bus.ts:77-96`, managed failure never opens SQLite `wire.ts:64-71` | adopt |
| R3 | Kernel flock ownership per root; crash-safe init/repair | CS:376-400 | present (`dirLock` Linux flock; macOS mkdir shim, PORTING.md) | adopt |
| R4 | Durable operation receipts, replay recovery, pruning, capacity reserve | CS:424-451 | present: `service.ts:487-531`, tests `capacity.test.ts` | adopt |
| R5 | Commit-then-hint atomicity (failed transaction emits no wake; crash after commit keeps message) | CS:347 | present: `service.ts:622-631`, `fault("committed")` | adopt |
| R6 | Managed Unix RPC with endpoint proof before payload; wrong socket refused | CS:402-422 | present: `wire.ts:39-76,108-131` | adopt |
| R7 | Pinned runtime Linux x86-64 Node v24.22.3; macOS dev/test only; Windows excluded | 01 Q4; B5 | present: `bin/bus.ts:62-66`, PORTING.md shims | adopt |
| R8 | Strict TypeScript, AST audit, no dynamic shell, zero network in core | CS:369 | present: `tests/audit.ts`, `npm run check` | adopt |
| R9 | zod as sole runtime dependency vs zero-dependency orig/port | 01 Q9 | present (zod) | reject-recorded (keep zod, decision record) |
| R10 | Polyglot launcher with Python fallback after cutover | 01 A5; CS:453 | absent | reject-recorded (01 A5) |
| R11 | Option-name abbreviations (argparse prefix matching, P1) | 01 Q3c | absent (exact options `commands.ts:151-165`) | reject-recorded (01 Q3c) |
| R12 | Dash-leading option values rejected (P5 orig wins) | 01 Q3e; O argparse | partial: value taken blindly `commands.ts:168` (`argv[++i]`) | adopt (orig wins P5) |
| R13 | Integer argv accepts "+5" (P6 orig wins) | 01 Q3e | partial: `num()` `common.ts:246` strictness to verify | adopt (orig wins P6) |
| R14 | Non-integer epoch ("3.7") rejected, not rounded | 01 Q11; P24 | present: exact string compare `domain.ts:211` | adopt |
| R15 | Global flags `--session`, `--harness`, `--bus-dir`, `--json`, `--help`, `--version` | O cli.py:221-225; CS:1662 | partial: `--root/--profile/--json/--help/--version` (`commands.ts:162-175`, `bin/bus.ts:51-61`); session via profile | adapt (clean-room wins) |
| R16 | `human:*` actor concept (CLI from plain shell) | O trust.py:252 | present as operator kind `domain.ts:203` | adopt |
| R17 | Receipt/op id `--op`, `--out` private profile issuance | CI only | present: `bin/bus.ts:134-173` | adopt |
| R18 | Installed-launcher conformance and rollback fixtures | CS:453,1712 | partial: tests/release.test.ts | pending:Slice OpenSpec changes per checkpoint |

---

## Notes on port-only and orig-port divergence rows

Port findings P2, P3, P4, P8, P10-P17, P20, P22, P25 are fixes-out-of-scope (01 Q16) and produce no clean-room rows except where cited above (P5, P6, P7, P9 = Q3e exceptions; P18, P19, P21, P23, P24 = Q11 behaviours; P1 = Q3c). P10 (macOS start-time format) is covered by I12.
