# Decision: 24 Decide skill-manager parity scope

Weighing half. Picks are final under the owner's pre-agreement. Weights sum to 1.0 per table.

## 1. Fact corrections

- F7: `skill-definitions/` has 20 definitions, not ~27. Source mix: git 11, local 5, marketplace 4, npm 4, skills-cli 2 (sums above 20 because several definitions carry `target_sources`). The key is `source.type`, not `kind`. Consequence: git is the dominant real source kind.
- F3: orig skill_manager totals 2635 lines (incl. `__init__`, cli.py, ui.py 265), not ~2554. Immaterial.
- F1/F2 framing: RELEASE.md:39 does not list network/archive/plugin as non-goals. It lists them as what the pilot lacks (an open-work column). Only CLI.md:65 says "No network ... deliberately supports a single local text source", and that sentence describes the pilot binary, not a position the spec takes. The SPEC (1404-1431) requires acquisition (SHALL), so spec and CLI.md disagree.
- Orig pins: git needs a full 40/64-hex commit, npm and marketplace need exact semver, skills-cli needs `content_sha256`. Local has no pin in orig (agent-bus.json). The drafter's Q12 "unpinned fails" already holds for the four network kinds. The only gap is local.
- Everything else in F1-F12 checked against the sources and held (CLI verbs, caps, packages dir list, targets, 81-line impl).

## Scope ruling: clean-room "non-goal" vs the union

A clean-room non-goal is an absence, not a conflict, so the union fills it. Grounds from 01: Q2 makes parity the union of four sources, and the clean-room SPEC is one of them. The "clean-room wins" rule (Q3a) settles disagreements about how a feature behaves (A4 cursors, A7 permissions, A8 copy). It does not delete features the pilot never built. Here the SPEC itself requires acquisition, approval, archive safety and rollback, so CLI.md describes unfinished work and does not oppose it. The one real behavioural conflict (single-file catalog with `target` beside the catalog vs per-harness destinations) is resolved by the clean-room-wins rule where the spec says so (digest pins, plan hash approval, separate replace consent), and by the union elsewhere. CLI.md and RELEASE.md sentences must be amended per 01 Q15 when the checkpoint lands. This ruling is rule-driven, not OWNER-JUDGEMENT. Any pick below that drops an orig feature is flagged.

## 2. Questions

### Q1 End-state ambition (decides everything)

| Option | Pros | Cons | Weight |
|---|---|---|---|
| A single-file local only | Cheapest, matches CLI.md | Drops orig features and unmet SPEC SHALLs; 15/20 real definitions unusable | 0.03 |
| B local multi-target, no network | Offline, smaller attack surface | Drops git/npm/skills-cli (the bulk of the real catalog, 17 of 20 use them); spec req 2 unmet | 0.12 |
| C full orig parity as end-state, slicing left to 25 | Matches union rule, SPEC and real catalog | Largest; network code and tar reader in a zod-only core | 0.55 |
| D C staged inside this ticket | Same end-state | Ordering belongs to 25 | 0.30 |

Pick: C as the end-state. D's staging is ticket 25's job (not decided here). A and B would be rule-out-of-scope and OWNER-JUDGEMENT; neither chosen. Q10 moot (to 25).

### Q2 Data model

| Option | Pros | Cons | Weight |
|---|---|---|---|
| A replace with orig definition schema | Real definitions load | Loses clean-room digest pin | 0.20 |
| B two forms, two loaders | Keeps both | Duplicate code and docs | 0.05 |
| C superset: definition directory, `local` source carries a required digest | One loader; spec "unpinned fails" and clean-room digest feature kept; schema compat not required | Five local definitions need a one-time digest added | 0.68 |
| D clean-room only | Smallest | Real definitions unusable | 0.07 |

Pick: C. Local digest required (clean-room wins; `plan` prints the current digest). Destinations come from harness targets, not the catalog dir, so the clean-room `target` filename field goes. Keep a "catalog dir not writable by others" check (adapt of the private-dir rule). Zod `strictObject` for the schema.

### Q3 Source kinds (each adopt/reject)

| Option | Pros | Cons | Weight |
|---|---|---|---|
| local + marketplace (offline) only | No network | Drops git/npm/skills-cli | 0.08 |
| + git + npm | 15/20 definitions covered | Needs supervision and tar | 0.17 |
| all five incl. skills-cli | Full union; fixed allowlisted command, same confirmation | Runs a third-party tool; only 2/20 definitions | 0.70 |
| all but skills-cli | Less exposure | Drops an orig feature the SPEC allows under allowlist | 0.05 |

Pick: all five. Full-plugin definitions stay detect-only/unsupported with no installer (SPEC scenario).

### Q4 Confirmation model

| Option | Pros | Cons | Weight |
|---|---|---|---|
| A orig preview + y/n per operation | Matches spec and orig | Needs a tty; no scripting | 0.20 |
| B single `approve-write` authorizes ops | Scriptable | Digest unknown until fetched, so approval cannot precede acquisition; violates "approval before network" | 0.05 |
| C two phases: `plan` prints operation preview and PREVIEW_ID, `approve-network` runs it and returns content plan + PLAN_ID, then `install PLAN_ID approve-write [replace]`; tty and the Ink view are the same steps with y/n | Honours spec order; keeps clean-room token verbs; scriptable | Two round trips for network sources (local-only skips phase 1) | 0.70 |
| D A on tty, C token off-tty | Both | Two code paths | 0.05 |

Pick: C. Preview shows exact argv, cwd, env and network yes/no (orig). Decline = no subprocess started.

### Q5 Subprocess supervision

| Option | Pros | Cons | Weight |
|---|---|---|---|
| A orig: new session, process-group TERM then KILL, stdin /dev/null, stderr captured, 1 MiB combined cap with early kill, rebuilt child env (exe dir + node/git dirs + defpath, LANG=C), absolute-PATH lookup, 300 s max | Meets 01 Q11 "stop promptly"; closes the F4 contrast | About 150 lines | 0.82 |
| B extensions-host launcher | Reuse | Empty env cannot find git/npm; kills only child | 0.08 |
| C port as-is | Smallest | Reintroduces known defects | 0.10 |

Pick: A. Node: `spawn` with `detached`, `process.kill(-pid)`.

### Q6 Targets and discovery

| Option | Pros | Cons | Weight |
|---|---|---|---|
| A full: F6 dirs, installation discovery (plugin/agy/claude caches, npm package dirs, realpath dedup), opt-in `--project [path]`, linked and package-owned copies read-only | Union and spec | Filesystem walks | 0.75 |
| B static dirs only | Simple | Loses spec "package-owned read-only" | 0.15 |
| C operator-supplied paths | Smallest | Pushes harness knowledge into every definition | 0.10 |

Pick: A. Project discovery stays opt-in. Project roots must lie under home (orig check).

### Q7 State store

| Option | Pros | Cons | Weight |
|---|---|---|---|
| A private per-user manifest (orig state.py) | Tells update from local edit; needed for spec "separately confirm replacement of local edits" without nagging on every update | One more file, strict parsing | 0.72 |
| B none | Simple | Every update looks like a local edit | 0.13 |
| C sidecar in destination dir | No global file | Pollutes skill dirs, may be shipped | 0.15 |

Pick: A. Location is the implementer's choice but never the bus root or DB (spec: independent state).

### Q8 Interactive UI (drops orig feature if A)

| Option | Pros | Cons | Weight |
|---|---|---|---|
| A none | Cheapest | Drops orig K2; OWNER-JUDGEMENT | 0.10 |
| B Ink view in the TUI package under `cleanroom/packages/`, no JSX, thin client over the engine's verbs | Matches Q13/Q13b; A6 only rejects pixel parity | Depends on 22's package shape | 0.55 |
| C tty prompts only | Covers confirm flow | Still drops selection UI | 0.10 |
| D verbs and tty prompts first (needed by Q4 anyway), Ink view layered on | Engine usable and testable without Ink | Same end-state as B | 0.25 |

Pick: B as end-state, with D as how it lands (engine plus prompt flow comes first; slicing is 25's). Engine stays in core zod-only; only the view lives in the package. Whether the view sits in 22's package or its own is a follow-up. Resize, Ctrl-C and chunked input are required behaviours (tested like 22's partial/chunked input).

### Q9 Install atomicity and rollback

| Option | Pros | Cons | Weight |
|---|---|---|---|
| A stage tree plus backup of previous, atomic swap, restore on failure, hash recheck, report primary and cleanup failures | Needed for directory skills; SPEC "Swap fails" scenario | More code | 0.70 |
| B file rename only, amend spec | Smallest | Directory skills cannot swap atomically | 0.05 |
| C = A plus preserve source root mode (orig), not the port's 0700 loss | Matches orig target | Slight extra | 0.25 |

Pick: C (A with root mode preserved).

### Q10 Slicing. Moot here; goes to ticket 25. Record dependency only.

### Q11 Limits and archive reading

| Option | Pros | Cons | Weight |
|---|---|---|---|
| A orig caps: 10000 entries, 1000 files, 25 MiB, 1 MiB command output, 1 MiB per definition; named constants; hand-written tar/pax reader in core with `node:zlib`; reject non-regular, non-directory entries (so typeflag 7 is not tolerated) | No dependency; safe; same numbers as the target behaviour | About 200 lines to own | 0.62 |
| B clean-room 64 KiB for everything | Tighter | Breaks real skill trees | 0.05 |
| C configurable | Flexible | YAGNI | 0.05 |
| D vetted tar library | Less code | Dependency in zod-only core (01 Q9) | 0.13 |
| E system `tar` | No parser | Extra subprocess, GNU/BSD drift, extracts before validating | 0.15 |

Pick: A. The 64 KiB cap stays for the single SKILL.md body check (clean-room present feature), the tree caps apply to directories.

### Q12 Validation strictness

| Option | Pros | Cons | Weight |
|---|---|---|---|
| A adopt all: strict fields, duplicate keys rejected, full-SHA git ref, exact semver, no unknown source | Spec "invalid catalog inert" | A small duplicate-key scan | 0.85 |
| B looser (tags with warning) | Convenient | Violates spec | 0.15 |

Pick: A. Invalid catalog starts no subprocess, opens no bus DB, writes nothing.

### Q13 Mode applicability

| Option | Pros | Cons | Weight |
|---|---|---|---|
| A omit from matrix | Quick | Q14 "both modes" left unanswered | 0.20 |
| B add one explicit N/A row (no Session, no daemon, no DB) | Closes Q14 cleanly | Documentation only | 0.70 |
| C also state sandbox route | Complete | Ticket 12 already pins excludedCommands for CLIs | 0.10 |

Pick: B, plus one sentence that the manager is a human-run CLI and network under a sandbox is blocked (ticket 12 excludedCommands applies).

### Q14 Proof

| Option | Pros | Cons | Weight |
|---|---|---|---|
| A hermetic fixtures only | Repeatable | git is https-only, so no stub without a seam | 0.20 |
| B in-process injectable command runner (a function argument, never an env var or flag), local git repo and npm tarball fixtures behind it, real-child tests for the supervisor (pgroup kill, overflow, stdin) and hostile-tar fixtures | Tests the argv allowlist and parser; no production test hook | A seam to keep narrow | 0.65 |
| C live smoke | Real | Not repeatable | 0.05 |
| D B plus a recorded live smoke as non-gating evidence | Adds real-world check | More work | 0.10 |

Pick: B, with D allowed as evidence. A test-only override reachable from the CLI is rejected (it would widen the command allowlist).

### Q15 `--validate-catalog` verb

Pick: keep as a `validate` verb (works without a tty, spec scenario needs it; Q8 does not make it moot). Weights: keep 0.8, fold into plan 0.15, drop 0.05.

### Q16 Skill drift in `status`

Pick: stays in monitor/status (inventory N2). Weights: stay 0.85, pull here 0.15.

## 3. Answer draft

- End-state is full orig parity (all five source kinds, discovery, state store, rollback, UI); clean-room non-goals are absences the union fills, not conflicts, because the SPEC itself requires acquisition. Slicing goes to ticket 25.
- Data model: orig-style definition directory with `strictObject` validation, duplicate keys rejected, every source pinned (local needs a digest); destinations come from harness targets. Single-file catalog and its `target` field are replaced.
- Confirmation: two-phase tokens, `plan` shows exact argv/cwd/env/network and a PREVIEW_ID, `approve-network` acquires, `install PLAN_ID approve-write [replace]` writes; tty and Ink steps map one-to-one.
- Subprocess supervision follows orig: new session, process-group kill, stdin /dev/null, captured stderr, 1 MiB combined cap, rebuilt child env, absolute PATH lookup, 300 s max.
- Targets: all per-harness dirs plus installation discovery; linked and package-owned copies read-only; `--project` opt-in.
- Private per-user state manifest tells update from local edit; never in the bus root or DB.
- Ink view in the TUI package (no JSX), thin client over the engine; engine and prompts land first.
- Install = stage plus backup plus atomic swap, restore on failure, report both failures, preserve source root mode.
- Limits: orig tree caps and 1 MiB output; hand-written tar reader with `node:zlib`, reject non-regular entries.
- Proof: injectable command-runner seam, local fixtures, real-child supervisor tests; mode matrix gets an N/A row; `validate` verb kept; drift in `status` stays with monitor.

## 4. Map gist

- [Decide skill-manager parity scope](issues/24-skill-manager-parity.md): full orig parity as end-state (all five source kinds, discovery, state store, rollback, Ink view), non-goals in CLI.md are absences the union fills; directory catalog with required pins, two-phase approval tokens, orig process supervision, hand-written tar reader, injectable runner for proof; slicing left to 25.

## 5. Proposed glossary terms

- **Skill Definition**: one data-only JSON record naming a skill, its pinned source and its Harness targets. A **Catalog** is the set of definitions. _Avoid_: manifest, recipe.
- **Install Plan**: the per-destination list of actions (install, update, read-only, current, unsupported) the user approves, identified by a plan id. _Avoid_: the clean-room use of "plan" as a bare digest.
- **Managed Install**: a skill copy recorded in the manager's own state so updates can be told from local edits. _Avoid_: "managed" alone (collides with Managed Daemon/mode).

"Target" overload (harness vs destination) is resolved by naming "Harness target" and "Install destination" in text; no extra glossary entry needed.

## 6. Decision records needed

- ADR: skill-manager keeps network-capable source kinds under confirmation (git, npm, skills-cli) in a zod-only core with a hand-written tar reader. Hard to reverse once definitions depend on it, surprising against CLI.md "no network", real trade-off (attack surface vs parity).

## 7. Follow-ups

- Ticket: "Place the skill-manager Ink view". Question: does the selector/plan/results view live in 22's TUI package or its own package, and how does it call the engine without a Session? Blocked by 22.
- Ticket (small, grilling): "Skill-manager state manifest location and migration". Question: where does the per-user manifest live on pinned Linux and macOS, and does it read the orig manifest? Blocked by none.
- Fog for Not yet specified: exact subprocess timeout and output caps per source kind, skills-cli allowlist argv, and marketplace provider discovery paths on Linux (only macOS dev paths verified in orig).
- Rule out of scope: fixing port skill-manager defects (01 Q16); `find_skill_drift` in `status` (belongs to monitor/status); curses pixel parity (A6); Windows harness paths; rollout of existing `skill-definitions/` (01 Q17, but adding a digest to five local definitions is a one-time migration to mention in the checkpoint).
- OWNER-JUDGEMENT: none among the picks. The options that would drop orig features (Q1 A/B, Q3 minus skills-cli, Q8 A/C) were not chosen; if the owner overrides toward any of them, list the dropped features under "rule out of scope".
