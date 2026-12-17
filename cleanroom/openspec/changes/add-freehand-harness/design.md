## Context

Extend the cleanroom Phase 1 kernel, `delivery-wake` substrate, and `phase1-harness-extensions` rollout seams to support Microsoft Research's **FreeHand** (`freehand@0.1.5`). Standalone retains ordinary CLI messaging and `wait`/`listen` with zero adapter spawn or fallback. The original four-host phase-1 evidence gate (`tests/evidence.test.ts`) stays unchanged; FreeHand records separate follow-on evidence and defaults to `hold`.

## Decisions

1. **Wire ID and version pin.** Use `freehand` as the wire ID: principals `freehand:<native-id>`, adapter `adapters/freehand/`, package `packages/freehand/`, connector `connectors/freehand/`, and rollout builtin `builtin:harness-freehand`. Pin initial qualification to installed `freehand@0.1.5` (Python 3.14, darwin arm64). Provider/model choice (`--provider`, `--model`, `config.json`) never alters `freehand:` identity.

2. **Wrapper-owned sibling monitor + user-configured hooks (no `ppid=1` reparenting).** FreeHand loads hooks strictly from `~/.freehand/config.json` (never from repositories). Live testing on `freehand@0.1.5` confirmed that a background monitor detached from a short-lived `on_session_start` shell hook is reparented by POSIX to `ppid=1` (`launchd`), which cleanroom's `selfOrDescendant` ancestry check rightly refuses fail-closed (`stale binding` / `grant mismatch`). Instead, `connectors/freehand/index.ts` provides a thin operator-registered wrapper (`launchFreehandWithMonitor`, PID `W`) that spawns both `freehand` (inheriting the TTY) and `bin/extensions.ts monitor` as live sibling children of `W` — preserving strict `selfOrDescendant` ancestry and tearing down the monitor cleanly when `freehand` exits (zero orphans). `on_session_start` stays an observational/session-ID hook (never spawning detached `ppid=1` monitors), and `pre_bash` enforces credential hygiene. Credentials stay strictly supervisor-side; neither `~/.freehand/config.json` nor the model's `bash` environment holds bus tokens or roots.

3. **Two delivery tiers: interactive `wake`-only vs. headless `-p --resume` `digest` parity.**
   - **Interactive CLI (`freehand`):** `post_turn` in `freehand@0.1.5` is observational (`blocking=False`) and FreeHand has no in-process plugin API. Interactive FreeHand therefore runs in metadata-only `wake` mode (zero background body reads, zero model turns, local notify + explicit `inbox`/`ack` pull). Spontaneous interactive idle injection is deferred until either FreeHand adds a continuation hook or a separately audited `freehand web` local API bridge is approved.
   - **Headless worker (`freehand -p - --json --resume <id>`):** Consumes `delivery-wake` `digest` frames (when owner injection policy + canary pass), pipes canonical `[agent-bus untrusted-message …]` framed text to `freehand -p - --json --resume <id>` on `stdin`, confirms `delivered` only after the run is accepted, and never auto-ACKs. This gives full zero-token wake + auto-dispatch parity with `headless claude`.

4. **Append-only `log/journal.jsonl` for Content/Follow (not `transcript.json`).** FreeHand rewrites `transcript.json` after every turn (and lets the model edit it directly via `bash` or `/context`), which would break cleanroom's append-only `fileStamp` + byte-offset reader in `adapters/sdk/host.ts`. However, `freehand/runtime/agent.py` writes an append-only `$FREEHAND_HOME/sessions/<id>/log/journal.jsonl` (every call/tool/note). `adapters/freehand/decoder.ts` decodes `journal.jsonl` on the existing append-only `host.ts` contract with full `LEAK_RE` privacy redaction, `fileStamp`, and drift guard — kept completely separate from `delivery-wake`.

5. **Unsandboxed `bash` hardening (`pre_bash` guardrail).** Because FreeHand exposes a single unsandboxed `bash` tool with same-user permissions, ship an optional `pre_bash` hook (non-zero exit blocks execution and returns stderr to the model) that refuses obvious credential-file exfiltration (e.g., reading bus profile/token files or operator credentials) while leaving ordinary workspace commands untouched.

6. **Surface classification (fail-closed).**

| FreeHand surface | Role | v1 disposition |
| --- | --- | --- |
| Interactive CLI + `~/.freehand/config.json` hooks (`on_session_start`, `post_turn`, `pre_bash`) | Native session ID, background `extensions.ts monitor` (`wake`), optional `pre_bash` hygiene | **Activated (managed, `hold` default).** `wake`-only; no model injection. |
| Headless `freehand -p - --json --resume <id>` | Supervised zero-token worker loop via `connectors/freehand/` | **Activated (managed, `hold` default, policy-gated `digest`).** Canonical untrusted framing, no auto-ACK, owner-PID/grant fenced. |
| `log/journal.jsonl` (`adapters/freehand/decoder.ts`) | Separate Content/Follow observation bridge | **Activated behind content `hold`/`canary`.** Distinct from `delivery-wake`; never reads rewritten `transcript.json`. |
| `freehand acp` (stdio ACP v1) | Editor/client-owned ACP session | **Deferred/unactivated.** Must not register, bind, or form a second producer in v1. |
| `freehand web --background --json` | Localhost `127.0.0.1` web UI daemon | **Deferred/unactivated.** Candidate future seam for interactive idle wake after separate security/auth review. |
| FreeHand `/mcp` servers | Model-invoked tools | **Not a harness connection.** No new MCP tools and no MCP `heartbeat`/`delivery.monitor`. |

## Connection topology

```text
Operator-registered wrapper (`launchFreehandWithMonitor`, PID W)
  ├─ child 1: `freehand` (interactive CLI, inherits TTY; ~/.freehand/config.json `pre_bash` guardrail)
  └─ child 2: trusted `bin/extensions.ts monitor --mode wake` (live descendant of W; zero ppid=1 orphans)
       └─ Unix socket `bus.sock` → managed daemon (`src/delivery.ts`, zero polling turns)

Headless FreeHand Worker (`connectors/freehand` worker)
  └─ trusted `bin/extensions.ts monitor --mode digest` (policy + canary gated)
       └─ pipes daemon-framed untrusted digest → `freehand -p - --json --resume <id>`
            └─ confirms `delivered` on accept; explicit `ack` remains separate

Content/Follow Bridge (separate channel, content-canary gated)
  └─ `bin/extensions.ts bridge` → `packages/freehand/main.ts` → append-only `log/journal.jsonl`
```

## Risks / non-goals

- **Unsandboxed `bash` prompt injection:** Mitigated by canonical daemon untrusted framing, `wake`-only default for interactive CLI, no auto-ACK, supervisor-side credentials, optional `pre_bash` guardrail, and `hold` rollout default.
- **Orphaned background monitors:** Mitigated by owner-PID liveness checks (`isAlive` + active `ping`/`pong`) and single-stream-per-binding enforcement.
- **Non-goals:** No interactive L3 mid-turn `steer`, no `transcript.json` mutation by the bus, no `freehand acp` or `freehand web` activation in v1, no new MCP tools, and no changes to the deprecated Python bus.
