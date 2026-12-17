## 1. Kernel delivery monitor substrate

- [ ] 1.1 Add a managed-only `delivery.monitor` (or equivalent) registry action/connector scope authorized only for an approved session/connector; mode-fence it, keep `wait`/`listen` owner/session and heartbeat non-MCP; do not grant content/Follow/transcript/`demand`/`publish`/`signal`/`observe`, send-as-authority, or auto-ACK.
- [ ] 1.2 Implement the daemon-held long-lived subscription over `waitMail`/long-poll + hub: 1.5 s coalesce, delivery-marks, listen hints, `off`/`mute`/`reject`, block/allow, `@mention`, subagent/non-UI `listen=off`, `low` never auto-wakes; framed `wake`/`digest`/`heartbeat`/`revoke`/`eof`.
- [ ] 1.3 Bind profile + session/handle + private nonce/generation/digest, connector handle-fence/ancestry, one stream per binding, lease/EOF/stale-generation/revoke/timeout, hub source/queue caps; supervisor-side credentials, empty-env helper, no operator token to the shim.
- [ ] 1.4 Keep the existing one-shot `run`/`bridge`/`sample`/`metadata` paths, grants, ceilings and 4 s lifecycle unchanged; delivery monitor is additive and parallel.

## 2. Supervisor/SDK connector + synthetic tests

- [ ] 2.1 Add the thin host-shim connector protocol + SDK client (`adapters/sdk` or a monitor module) and `bin/extensions.ts` monitor/stream launcher + grant/ceiling/inspect validation; no long-lived broad adapter child.
- [ ] 2.2 Synthetic daemon + fake connector tests: free wait with no model turn; coalesce; urgent/normal/low policy; listen off/mute/reject; block/allow; subagent `listen=off`; untrusted framing + no authority; no auto-ACK; monitor cannot content/Follow/transcript/publish/demand/signal/send/ACK; grant/generation/EOF/revoke; one stream per binding; one-shot adapter + no-extensions/kernel-only fallback unchanged; standalone `wait`/`listen` unchanged.
- [ ] 2.3 `openspec validate add-delivery-wake --strict`; `npm run check` (`tsc`, `tests/audit.ts`, `cli-docs`, `shasum -a 256 -c SHA256SUMS`); `node bin/build.ts` + checksum refresh if package/SDK inputs change.

## 3. pi reference host shim (first)

- [ ] 3.1 Port `adapters/pi/index.ts` watcher/delivery to the cleanroom stream: offset/cursor, urgent `steer` / normal 1.5 s `followUp` at idle, `low` never, listen-off/subagent/non-UI no watcher, `/bus-listen`, idle/compaction hooks; untrusted framing, no auto-ACK.
- [ ] 3.2 Synthetic connector coverage for the pi shim; real pi native inject recorded only behind host evidence/hold.

## 4. cmd / Mod shim

- [ ] 4.1 Mod holds the delivery stream via timer/process/local command; notify/badge + explicit `inbox`/`ack`/`heartbeat` first (current 4-op ceiling); no background inbox read or model turn.
- [ ] 4.2 Framed idle/turn-end digest/inject for cmd only after the in-process Mod, `command-code@1.98.0` native-id/ancestry/reload canary, owner injection-policy amendment (see `add-commandcode-harness`), and hold/evidence; no headless/ACP/content/Follow.

## 5. claude + opencode shims

- [ ] 5.1 Port `bus_monitor.py`/`session-hook.py`/`monitors.json`/owners and the ESM `fs.watch`+`promptAsync` plugin to the cleanroom stream + idle/turn-end digest; preserve owners/PID survival and subagent isolation; real-host evidence/hold; zero MCP.

## 6. agy shim

- [ ] 6.1 Port `hooks/bus-hook.py` + blocking `wait --once --heartbeat --coalesce-ms`/kqueue + Stop `decision:"continue"` to the cleanroom stream; subagent/`listen=off` returns no waiter; interactive agy hold, headless-only evidence.

## 7. L3 live interrupt + qualification/docs

- [ ] 7.1 After the digest path is proven and owner policy/evidence allows, add urgent mid-turn steer/interrupt with the same framing, grant, revoke and evidence model.
- [ ] 7.2 Per-host qualification: exact-version canary, owner opt-in, ticket-16/Linux smoke, standalone/managed and privacy evidence; default `hold`; do not weaken canary/content gates. Update `HOSTS.md`/`RELEASE.md` and separate evidence; refresh `SHA256SUMS`.
