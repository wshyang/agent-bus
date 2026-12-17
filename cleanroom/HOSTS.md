# Independent packages and evidence gates

**Per-host release status (macOS darwin arm64, Node v24.23.0; Linux smoke deferred per spec):** All four harnesses — `pi` (`1.10.0`), `claude` (`2.1.348`, live `MessageDisplay` `delta`+`final` capture T26), `opencode` (`2.5.1`, live `step_start`/`text`/`step_finish` capture T27), and `agy` headless (`1.5.31`, live `stream-json` `event: "init"|"step_update"|"result"` capture T28 + Standard Sandbox probe T17) — have passed macOS canary acceptance (fixtures, corpus sweeps/captures, privacy canary, both-mode runs, and redacted live-producer `ext bridge` witnesses recorded in [evidence/phase1-harness-witnesses.json](evidence/phase1-harness-witnesses.json)) and are eligible for operator opt-in canary. Interactive Agy has no transcript parser and remains out of scope. Per T17, `agy 1.5.31` in Standard Sandbox returns `EPERM` connecting to an unsandboxed Unix socket under `/tmp/agent-bus-<uid>` (this is a sandbox limitation — managed-mode Agy requires unsandboxed access, not a managed-in-sandbox pass), while `/tmp/agent-bus-<uid>/spools` writes (`SPOOL_OK`) and `$TMPDIR` Unix socket bind/listen (`LISTEN_OK`) succeed. The executable adapters require an already provisioned host identity and do not discover, attach to, spawn, drive, resume or install into a harness.

| Package | Installed entry exercised in a disposable directory | Target content input | Real release status |
| --- | --- | --- | --- |
| pi | Pull, explicit ACK, heartbeat and metadata relay | Bound Pi v3 header, committed assistant messages and retries | Canary eligible (`1.10.0` verified on macOS; 141 files / 140,834 records swept, 0.058% unknown, 0 crashes) |
| claude | Pull | Live `MessageDisplay` (`delta`+`final`) and `StopFailure` | Canary eligible (`2.1.348` verified on macOS; T26 live hook captured; 143 files / 66,486 records swept, 0 crashes) |
| opencode | Pull | Live `opencode --format json` (`step_start`/`text`/`step_finish`) and persisted SQLite records | Canary eligible (`2.5.1` verified on macOS; T27 live stream captured; 197 sessions / 60,285 rows swept, 0 crashes) |
| agy | Pull | Already authorized headless NDJSON `event: "init"|"step_update"|"result"` only | Canary eligible for headless (`1.5.31` verified on macOS; T28 live stream captured, T17 sandbox probe completed; interactive unavailable) |
| web | Loopback service, auth, GET projection, synthetic Follow and denial after revoke | Typed projections only | Prototype, browser and real-source gates open |
| handoff-kit | Staged card preview and read-only inbox | None | Pilot |

## Staging

After the managed README example, in the same Bash session

```bash
npm run build
ext() { node bin/extensions.ts "$@"; }
ext inspect "$PWD/packages/pi"
ext inspect "$PWD/packages/web"
```

Review the complete trusted local bytes, grants and digest against an independently approved copy. Inspection never executes the package. An example with explicit operator-supplied approvals follows. Substitute both full digests. Never derive automatic trust from the output of inspect.

```bash
pi_sha=APPROVED_PI_SHA256
web_sha=APPROVED_WEB_SHA256
ext stage "$PWD/packages/pi" "$d/stage" "$pi_sha"
ext stage "$PWD/packages/web" "$d/stage" "$web_sha"
bus operator grant adapter pi:p --project demo --package "$pi_sha" --out "$d/adapter"
bus operator grant view --project demo --package "$web_sha" --out "$d/view"
pi_args=("$d/stage/$pi_sha" "$pi_sha" "$d/root" "$d/adapter")
printf '%s\n' '{"native":"p","action":"inbox","args":{}}' | ext run "${pi_args[@]}"
bus operator observe pi:p --project demo --state on
printf '%s\n' '{"native":"p","action":"signal","args":{"seq":"1"}}' | ext run "${pi_args[@]}"
ext run "$d/stage/$web_sha" "$web_sha" "$d/root" "$d/view"
```

The console prints a private loopback URL with a one-process browser token in its fragment. Open only locally, never copy it to a remote service. The shell is public to that loopback port, all data needs the browser credential. Reload after fragment removal requires the original private URL. Stop the supervisor to retire that URL. A separate server-side grant is needed on each projection. No CORS access, arbitrary path, SQL, mutation forwarding or HTTP daemon is exposed. Use `bus operator view revoke --project demo` to retire the view. Use `bus operator observe pi:p --project demo --state off` for metadata alone. Role or viewer changes require new credentials and a fresh process. Regranting an adapter replaces its active binding. `revoke pi:p --project demo` as operator revokes both the session and adapter.

Optional supervised stat-only mode after observation approval, using a new disposable file

```bash
printf 'baseline' >"$d/only-for-stat"
ext metadata "${pi_args[@]}" "$d/only-for-stat"
```

Append synthetic bytes from a separate local terminal to test growth. This process calls lstat and realpath only on the signal file. The metadata sampler never opens payloads. Replacement or shrink reports gap. Never point the rehearsal at a real log. Session liveness is separate. The metadata loop has no heartbeat. A trusted lifecycle hook must explicitly send idle or busy heartbeat events about every 30 seconds. No native host hook is installed automatically.

## Protocol

Each package has a strict manifest with version 1.0.0, wire 1, Linux Node 24.22.3 or macOS arm64 Node 24.23.0 (the pinned host runtime that built it), exact argv, file SHA-256s and allowlisted operations. There are no package install scripts or external runtime dependencies for the children. The manifest hash covers the file map. Stage only into a new private local directory. The CLI owns launcher selection. The supervisor validates the profile, obtains the authorized session and current generation, issues a private nonce challenge over child pipes, expects its exact echo and routes a decoded request. It strips the child environment, ignores child diagnostics, bounds frames and retains credentials in the supervisor. Child execution is trusted, with no same-user sandbox guarantee. Use a different digest and a new --out path for upgrade. Re-approve the prior bytes and issue a new generation for rollback. A failed replacement must be investigated explicitly. There is no automatic reversion.

One UTF-8 JSON line per run, max 65536 bytes. Accepted hook fields are native without harness prefix, action, args with string values and optional op. Always provide a stable op for mutations. Exposed actions are status, inbox, heartbeat, send, ack and signal. Example payloads

```jsonl
{"native":"p","action":"heartbeat","args":{"state":"idle"},"op":"healthy1"}
{"native":"p","action":"send","args":{"to":"@two","body":"fixture"},"op":"notice1"}
{"native":"p","action":"ack","args":{"id":"MESSAGE_ID"},"op":"ack1"}
```

Response envelopes larger than the adapter cap are refused. Pull smaller pages with limit and offset. The approved core CLI is also usable directly as the separate non-MCP path. No additional MCP tools are registered. Inspect packages/handoff-kit and stage exactly as above. Run `ext run STAGE_PATH SHA ROOT SESSION_PROFILE card lead` or `ext run STAGE_PATH SHA ROOT SESSION_PROFILE inbox`. Cards are data and grant no work authority.

## Follow and synthetic conformance

Only test sources prefixed synthetic. are implemented. The four profile names are synthetic.pi-v3, synthetic.claude-display, synthetic.opencode-local and synthetic.agy-headless. A grant alone creates no reader. An authenticated pinned Follow request leases a short-lived viewing slot. A supervised sample can request a ticket and only then consume a single fixture array from stdin. Never pipe a host stream into this rehearsal command. The real profiles remain unavailable even if software is installed.

```bash
bus operator content pi:p --project demo --state on --source synthetic.pi-v3
# In the disposable UI, pin the exact session and request excerpts first.
printf '%s\n' '[{"type":"session","id":"p","version":3},{"type":"message","id":"e1","message":{"role":"assistant","stopReason":"stop","content":[{"type":"text","text":"Synthetic canary"}]}}]' | ext sample "${pi_args[@]}"
bus operator content pi:p --project demo --state off
```

The sample command is one bounded fixture batch per invocation with a fresh decoder. Decoder state continuity across calls belongs to a persistent authorized host binding and remains a real-host gate. Display events never change activity rank. The daemon accepts only typed normalized outputs. The hub retains at most 20 active sources, reserves at most four 64 KiB reads in a rolling second, and permits one per source per second. This pilot supports one active console generation per project. Its event queues have a 48 KiB/source cap and an additional 128-event cap. Each projection drains the subscribed queue. Tickets expire after ten seconds. Unrefreshed viewing leases expire after 3.5 seconds. Revocation clears the affected queue and subsequent projection. The UI clears on loss of access or visibility. Already viewed content cannot be recalled. Display redaction is conservative and incomplete. Treat excerpts as sensitive.

## Reproducible host-verification procedure

1. On an authorized disposable Linux host only, record the exact OS build, harness package version from the approved installation inventory, runtime, package digest and source profile. No harness version was available under such authorization here. Never launch or resume a harness for this check.
2. Run the profile-specific synthetic preflight on that machine and verify the staged entry point. Use an already running disposable native host only if separately authorized. Substitute its externally verified PID and native ID in operator registration instead of the shell fixture. Bind via the exact separately reviewed hook integration. A shell fixture or manually forged event cannot certify native ownership.

```bash
node --test --test-name-pattern='Pi|LF|authorized exact' tests/logs.test.ts
node --test --test-name-pattern='Claude' tests/logs.test.ts
node --test --test-name-pattern='OpenCode' tests/logs.test.ts
node --test --test-name-pattern='Agy' tests/logs.test.ts
node --test tests/host.test.ts tests/extensions.test.ts
node --test tests/e2e.test.ts tests/web.test.ts tests/follow.test.ts
```

3. Use the staged `ext run` command with the approved binding for the hook's actual native event. Verify a scoped pull and explicit ACK against a different approved client, wrong-native denial, disable and stale generation denial, dead-host denial and zero model admissions. Hook-specific field translation, consent and version mapping require local verification. The pilot does not supply a vendor installation or auto-discovery command.
4. Content acceptance uses the handle-fenced `ext bridge <stage_dir> <sha> <root> <adapter_profile> <source_file>` connector (`bin/extensions.ts` + `src/bridge.ts`), which enforces a daemon-observed attach-time `#<canonical-path>` handle (`observedBy: "daemon"`, retiring any legacy caller-baseline grants on upgrade). Source trust policy enforced on the exact opened fd at both daemon attach (`src/observation.ts`) and bridge read (`adapters/sdk/reader.ts`, `adapters/sdk/host.ts`): owner UID, regular file, `nlink === 1`, canonical `realpath` (`O_NOFOLLOW | O_NONBLOCK`), and no group/other write bits (`(mode & 0o022) === 0` — compatible with `0o600` Claude/spool logs and `0o644` Pi session logs while rejecting group/world-writable files). The bridge reads LF-complete records with bounded 64 KiB discard-to-LF progress, observes the installed binary `--version`, and submits chronological `flags[]` + content-free crash/privacyFail reports. `ext sample` remains strictly `synthetic.*`-only. Redacted per-host live-producer witnesses (post-attach finals, no historical replay, reconnect no-replay, privacy canary suppression, and revoke clearing projection) are checked in at [evidence/phase1-harness-witnesses.json](evidence/phase1-harness-witnesses.json) for `pi` (`1.10.0`), `claude` (`2.1.348`), `opencode` (`2.5.1`), and unsandboxed `agy` headless (`1.5.31`; T17 Standard Sandbox `/tmp/agent-bus-<uid>` socket `EPERM` documented as a sandbox limitation; interactive Agy remains unavailable).

## Public wire reference

The sdk directory contains draft 2020-12 JSON Schemas for the public manifest, private handshake echo, one-shot hook input, command envelope and reply envelope. These schemas are structural. Semantic restrictions are additional. Executables must have exactly ["main.ts"] as argv. The allowlist in a host manifest is inbox, status, ack, send, heartbeat, signal, demand, publish, in that order. The console can request projection alone. A data pack has empty argv, only inbox and card grants and Markdown assets of at most 2048 bytes each. Only supervisor-controlled sample mode can request content tickets and publish normalized samples. No hook event sets the principal, root, project, session binding or grant. JSON frames use a single LF, without banners or diagnostics. A credential is never included in the child handshake. The private echo must reproduce the received JSON line exactly.
