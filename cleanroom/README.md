# Airlock · Agent Bus for TypeScript

Private clean-room engineering pilot based on the owner's OpenSpec v5. **Hold production rollout.** The tests use synthetic local identities and invented records. The four live content profiles remain unavailable. Start with [release gates](RELEASE.md), [design decisions](DESIGN.md), [CLI contract](CLI.md) and [extension verification](HOSTS.md).

## Reproduce

Use Bash on Linux x86-64, Node **24.22.3** with native TS and node:sqlite, npm 11 and /usr/bin/flock. Use a private directory on a local filesystem. Unzip outside node_modules. From the directory containing this file run

```bash
node --version
npm ci --ignore-scripts --no-audit --no-fund
npm run check
npm test
```

The test pre-step assembles the optional packages from source. No registry install happens when staging an extension. The service runs with Zod as its only runtime dependency. No global install, background startup, connection to a harness or browser preview is required. Tests allocate fresh /tmp/air-* roots. They leave disposable evidence on disk. Do not use a user's HOME, harness store or active bus for any rehearsal.

## Standalone

```bash
d=$(mktemp -d)
chmod 700 "$d"
bus() { local p=$1; shift; node bin/bus.ts --root "$d/root" --profile "$d/$p" "$@"; }
bus operator init standalone
bus operator register pi:p --project demo --pid $$ --alias one --out "$d/a"
bus operator register claude:c --project demo --pid $$ --alias two --out "$d/b"
bus a send @two hello --op send1
bus b inbox
bus b status
```

Those sessions use the current shell as their disposable owner. No harness runs. A view does not ACK. To confirm a chosen item run `bus b ack MESSAGE_ID --op ack1`. The default root if omitted is /tmp/agent-bus-ts-UID, overridden by AGENT_BUS_TS_ROOT and then --root. Provisioning is explicit. A profile must live outside the root. Keep it private. Only the owner has a signing key. Treat all same-UID processes as trusted local code.

## Managed

Use the same function with a new d, still in the same Bash session. This changes the root and provisioned profiles together.

```bash
d=$(mktemp -d)
bus operator init managed
node bin/bus.ts --root "$d/root" --profile "$d/operator" daemon start >"$d/ready" &
daemon_pid=$!
for i in {1..100}; do grep -q ready "$d/ready" && break; sleep .1; done
grep ready "$d/ready"
bus operator register pi:p --project demo --pid $$ --alias one --out "$d/a"
bus operator register claude:c --project demo --pid $$ --alias two --out "$d/b"
bus b send @one 'fixture only' --op item1
bus a inbox
```

Use [HOSTS.md](HOSTS.md) to stage optional packages while this root is running. Use `kill -TERM "$daemon_pid"` and `wait "$daemon_pid"` to stop this disposable daemon. No command starts it implicitly. For a recovery drill, retry the retained operation ID and identical arguments against the same root and principal. An ordinary send with another ID is a new effect. There is no merge or mode conversion.

## Source guide

| Path | Responsibility |
| --- | --- |
| bin/bus.ts | CLI, profile pinning, standalone and managed routing |
| src/storage.ts, src/service.ts | Ownership, schema, transactions, authorization, receipts, outbox |
| src/domain.ts, src/work.ts | Envelopes, filters, queue, review, epochs, leases, usage |
| src/wire.ts, src/executor.ts, src/mcp.ts | Signed challenge, Unix server and client, SQL worker, stdio |
| src/observation.ts, src/hub.ts | Scoped projection and ephemeral bounded tickets |
| adapters/, packs/, packages/ | Extension sources, declarative cards and individually stageable bundles |
| bin/build.ts, bin/extensions.ts | Assembly and external supervisor |
| bin/skill-manager.ts | Separate local catalog planner and atomic writer |
| tests/, evidence/ | Test source and captured red/green evidence including incomplete gates |

No prior implementation, source repository, real log, account credential, or harness binary is part of this distribution.
