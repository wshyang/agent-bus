# Can sandboxed sessions reach the managed bus socket?

Ticket: issues/04-sandbox-socket-reach.md. Date: 2026-12-14. Host: macOS (Darwin 25.6), Node v24.23.0, uid 501.

## Short answer
- Claude Code seatbelt Bash (default config): NO. Connecting to an existing unix socket is denied (EPERM) unless the socket path is in `sandbox.network.allowUnixSockets` (macOS) or `allowAllUnixSockets` is true. Listening is also denied unless `allowLocalBinding` is true. Default for both: blocked.
- agy (Antigravity) terminal sandbox: UNKNOWN / unverified. Public docs describe a seatbelt profile (allow-default, network gated by a "Sandbox Allow Network" toggle, writes limited to workspace + temp) but nothing about unix sockets. Treat as "may or may not". The sandbox is opt-in (off by default; on in Secure Mode).
- File channels survive unevenly: writes outside the sandbox write-allow list fail for Claude (including `/tmp/agent-bus-*`); reads of the bus root succeed. agy has demonstrably written spool files to `/tmp/agent-bus-501/spools/` on this host (agy_*.ndjson present), so its sessions, in whatever mode they ran, could write the orig spool dir.
- Implication for the clean-room: managed mode (socket-only RPC to `<root>/bus.sock`) cannot be assumed reachable from a sandboxed Claude shell. A sandboxed caller needs either a settings allow-entry (`allowUnixSockets: [<root>/bus.sock]`) or a non-socket route (feeds ticket 12).

## Paths in play
- Clean-room default root: `join(realpathSync(tmpdir()), "agent-bus-ts-" + uid)` (cleanroom/bin/bus.ts:74); socket at `<root>/bus.sock` (cleanroom/src/wire.ts:40,86). Note: inside a Claude sandbox `tmpdir()` realpaths to `/private/tmp/claude-501`, i.e. a different root from the unsandboxed caller's `/var/folders/...`, so root discovery diverges between sandboxed and unsandboxed callers unless `--root`/`AGENT_BUS_TS_ROOT` is set.
- Orig root `/tmp/agent-bus-$UID` has NO socket: SKILL.md section 9 states "There is no socket"; daemon coordination is `daemon.lock` + `daemon_requests` table (src/agent_bus/daemon.py) and spools.

## Claude Code (macOS seatbelt)

### Probes (run inside this session's sandboxed Bash)
Probe scripts in `$TMPDIR` (/tmp/claude-501): `probe.mjs` (net.createServer + listen on path, then connect) and `c.mjs` (connect only, print error code).

| Command | Result |
|---|---|
| `node probe.mjs $TMPDIR/probe1.sock` (listen in writable $TMPDIR) | `listen EPERM` |
| `node probe.mjs /tmp/agent-bus-probe-501.sock` | `listen EPERM` |
| `node probe.mjs $HOME/probe-home.sock` | `listen EPERM` |
| `node probe.mjs /private/var/tmp/probe.sock` | `listen EPERM` |
| `node c.mjs /var/run/mDNSResponder` (existing system socket) | `EPERM` |
| `node c.mjs /tmp/claude-501/nonexist.sock /tmp/agent-bus-501/bus.sock /private/tmp/agent-bus-ts-501/bus.sock $HOME/nonexist.sock` | all `ENOENT` (path lookup precedes policy; not evidence of allow) |
| `touch /tmp/agent-bus-501/spools/.probe` | `Operation not permitted` (write denied; dir mode 700, outside write allow-list) |
| `test -r /tmp/agent-bus-501/bus.db` | readable (read allowed; DB not opened) |
| `touch $TMPDIR/x` | ok |

Reading: bind/listen is denied even in a writable dir, so a listening socket cannot be created inside the sandbox (matches `allowLocalBinding` default false). Connect to an existing socket (mDNSResponder) is denied with EPERM. I could not place a listening socket outside the sandbox without disabling it (forbidden), so "connect to a real `<root>/bus.sock`" was not tested directly; the EPERM on an existing system socket plus the documented default is the evidence. Confidence: high for default-deny, medium that an unallowed `<root>/bus.sock` behaves identically (should: seatbelt denies network-outbound to unix paths not allow-listed).

### Docs
- `sandbox.network.allowUnixSockets`: "List the Unix socket paths sandboxed commands can connect to on macOS. Claude Code ignores this list on Linux and WSL2, where the seccomp filter can't inspect socket paths; use allowAllUnixSockets there instead." Default unset, "so the macOS sandbox blocks every Unix socket".
- `sandbox.network.allowAllUnixSockets`: connect to every unix socket; default false; on Linux/WSL2 seccomp blocks `socket(AF_UNIX, ...)`.
- `sandbox.network.allowLocalBinding`: macOS only; default false; "sandboxed commands on macOS can't listen on a port or connect directly to servers on localhost".
- Default writes: working dirs, `$TMPDIR`, a few others; hooks, local MCP servers, excluded commands and unsandboxed retries run outside the sandbox (so a hook/MCP-server relay can reach the socket).
- Sources: https://code.claude.com/docs/en/settings-reference.md ; https://code.claude.com/docs/en/sandbox-reference.md ; https://code.claude.com/docs/en/sandboxing.md

### Channels left for a sandboxed Claude shell
- Socket: only if the user adds the exact `<root>/bus.sock` to `allowUnixSockets` (macOS) / `allowAllUnixSockets` (Linux; broad, opens Docker socket). Root path must be fixed (not tmpdir-derived) for this to be configurable. Production is Linux, where per-path allow does not exist (path list ignored), so socket access means all-or-nothing there.
- DB file write: only if the root (or the DB dir) is within allowed write paths (cwd, `$TMPDIR`, `sandbox.filesystem.allowWrite`). `/tmp/agent-bus-501` is not (observed). A root under `$TMPDIR` is writable but is per-sandbox-instance, not shared with the host's other sessions.
- Spool files: same write constraint. Reads of the root work.
- Non-sandboxed relays: Claude hooks and local MCP servers run unsandboxed, so they can speak to the socket or write the DB on the sandboxed shell's behalf (no extra setup beyond installing them).
- Also noted in repo: clean-room test suite fails inside seatbelt (map.md line 16); port `ps` identity probing gets EPERM (assets/orig-port-findings.md P10).

## agy (Antigravity)

### Local evidence
- adapters/agy/hooks/bus-hook.py:210,228 and skills/agent-bus/SKILL.md:217 instruct launching `agent-bus wait` via `run_command` with `BypassSandbox=false`, so agy's `run_command` has a sandbox flag and the bus is designed to run inside it.
- SKILL.md:224: "The bus is fully serverless (SQLite WAL + `/tmp` spools) with the daemon off, including inside sandboxed `agy` sessions ... There is no socket." So the original design deliberately avoids sockets, and states the DB+spool path works in sandboxed agy.
- `/tmp/agent-bus-501/spools/agy_b495624c-....ndjson` exists, i.e. an agy session wrote a spool under the orig root. (Caveat: cannot tell whether that session was sandboxed.)
- identity.py:205,297: libproc used because `/bin/ps` is blocked in sandbox ("sandbox-safe"), another sign the sandbox forbids process-spawn/info features.

### Public docs (secondary: third-party write-ups; Google's first-party sandbox doc not located)
- Opt-in terminal sandbox, macOS seatbelt (`sandbox-exec`); Linux reported in later CLI versions. Writes limited to workspace/temp/build caches; network separately gated by "Sandbox Allow Network"; per-command "Bypass Sandbox" in Request Review mode. https://www.vibesparking.com/en/blog/ai/2026-01-26-google-antigravity-terminal-sandboxing/
- Profile is `(allow default)` denylist style, per Pillar Security (full profile in sandbox-wrapper.sh not quoted). An allow-default profile does not by itself block unix-socket connect; whether the shipped deny rules cover `network-outbound` to unix paths is unconfirmed. https://www.pillar.security/blog/escaping-antigravitys-allow-default-seatbelt
- General seatbelt fact (from search summary of another project's PR): unix connect is gated as network-outbound, not file access. https://github.com/ersinkoc/Agora/pull/477 (not verified against agy).
- No source states unix-socket behaviour for agy. Not probed (no agy session available to me).

### Channels left for agy
- Socket: unknown; if the "Sandbox Allow Network" toggle off denies all `network-outbound`, unix connect likely denied too; if on, likely allowed. Needs a one-line probe from inside an agy session (connect to a live `<root>/bus.sock`).
- DB/spool writes: workspace + temp only per docs; root under `/tmp/...` is "temp" so plausible, and local evidence shows an agy spool in `/tmp/agent-bus-501`. Needs a one-line probe of `touch <root>/spools/x` from agy.
- `BypassSandbox=true` per command is the user-approval escape; not suitable for an automatic route.

## Recommendation inputs for ticket 12
- Do not make socket reachability a precondition for sandboxed Claude shells: default-deny, and on Linux no per-path allow exists.
- A file-based route (DB write or request queue/spool in a root the sandbox may write) is needed for sandboxed callers, or an unsandboxed relay (hook/MCP). The orig `daemon_requests` table is the existing precedent (serverless CLI inserts, daemon drains).
- Pin a root path that is identical for sandboxed and unsandboxed callers (not `tmpdir()`-derived), else sandboxed Claude resolves `/private/tmp/claude-501/agent-bus-ts-501`.

## Confidence
- Claude default-deny connect/bind: high (docs + probes).
- Claude with unlisted real `<root>/bus.sock` exactly EPERM: medium (not directly reproducible without a host listener).
- agy: low. No first-party doc or probe on unix sockets; only local design assumption and third-party descriptions.
- Follow-up probes needed from an agy session: `node c.mjs <live bus.sock>`; `touch <root>/spools/x`.
