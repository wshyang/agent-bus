# Cross-platform testability tweaks

This copy of the clean-room implementation lives in `agent-bus/cleanroom/`
alongside the original Python implementation and its TS port. As shipped in
the zip it only ran on Linux x86-64 with Node exactly `v24.22.3`. The goal of
these tweaks: **the test suite runs on macOS and Linux** (Windows is
unsupported in both standalone and managed modes; see limits below), with
production behavior on the pinned Linux runtime unchanged. The runtime pin now
explicitly allows Linux x86-64 Node `v24.22.3` and macOS arm64 Node `v24.23.0`;
other runtimes still need the env opt-in.

## How to run the tests anywhere

```sh
cd cleanroom
npm ci          # Node >= 24 (node:sqlite + native TS stripping)
npm test        # builds packages/, then runs node --test tests/*.test.ts
npm run check   # tsc --noEmit + tests/audit.ts (AST hygiene audit)
```

No manual env needed for tests: `tests/util.ts` sets
`AIRLOCK_ALLOW_UNPINNED_RUNTIME=1` in the test process env, which spawned
`bin/bus.ts` children inherit (the four fault-injection spawns that pass an
explicit `env:` now spread `...process.env`).

To run the CLI unpinned by hand: `AIRLOCK_ALLOW_UNPINNED_RUNTIME=1 node bin/bus.ts ...`.

## What changed (and what did not)

Linux production paths are byte-for-byte the original logic; every shim is
gated on platform or on the env opt-in above.

| Site | Before | Now |
|---|---|---|
| `bin/bus.ts` runtime pin | hard `linux && v24.22.3` | exact `linux && v24.22.3` or `darwin arm64 && v24.23.0`, plus `AIRLOCK_ALLOW_UNPINNED_RUNTIME=1`; default root via `realpath(tmpdir())` (macOS `/tmp` is a symlink) |
| `src/common.ts` `owner()` | `/proc/<pid>/stat` + `/proc/sys/.../boot_id` | Linux unchanged; macOS: `/bin/ps -o state=,uid=,lstart=`; Windows: PowerShell `StartTime.Ticks`. Same hash-of-incarnation contract, still fail-closed (`unverified host`) |
| `src/common.ts` `dirLock()` (new) | `/usr/bin/flock` on dir fd, inline in storage/skill-manager | Linux: identical flock-via-fd. macOS (Darwin): sibling `dir + ".lock"` opened with Darwin `O_EXLOCK` kernel lock (mode 0600), released only on close or process exit, never unlinked; 5s wait / 0s no-wait like `flock -w`. Other platforms: unsupported (`unsupported platform for dirLock`) |
| `src/storage.ts` | flock spawn, linux statfs whitelist, uid/mode checks | lock via `dirLock()` (returns a release fn); statfs whitelist applies on Linux only; uid/mode checks skipped where the OS has no uid/mode bits (Windows) via `uidOk`/`modeOk` in `common.ts` |
| `bin/skill-manager.ts` | inline `/usr/bin/flock` | `dirLock(dir, false)` |
| `bin/extensions.ts`, `bin/build.ts` | manifest schema pinned to literal `v24.22.3`/`linux` | manifest records the generating runtime (`process.version`/`process.platform`); `extensions.ts` still requires manifest == current runtime. On the pinned Linux runtime the generated values are identical to the originals |
| `adapters/sdk/{activity,reader}.ts` | `st.uid !== process.getuid?.()` | uid clause skipped on Windows (no `getuid`) |
| `tests/util.ts` | `mkdtempSync("/tmp/air-")` | `realpathSync(mkdtempSync(join(tmpdir(), "air-")))` — storage requires `realpath(p) === p` |
| `package.json` engines | exactly `24.22.3` | `>=24.0.0` (the runtime pin is enforced by `bin/bus.ts`, not npm) |

## Known limits

- **Windows is not supported in either standalone or managed mode**: `src/wire.ts`
  uses a Unix socket at `<root>/bus.sock`, and `dirLock` / `src/storage.ts` fail
  closed on non-Linux/non-macOS platforms.
- `dirLock` uses `/usr/bin/flock` on Linux and Darwin `O_EXLOCK` on macOS
  (stable sibling `dir + ".lock"`, never unlinked); other platforms,
  including Windows, are unsupported and fail closed.
- **Darwin mixed-version cutover / rollback rule**: pre-`O_EXLOCK` builds used
  `<dir>.lockdir` while `O_EXLOCK` builds use `<dir>.lock`; the two lock paths
  do not coordinate with each other. This applies to both the bus DB root and
  the shared settings home (`AGENT_BUS_TS_HOME`, locked in `src/ext/load.ts`).
  Always stop all old-version processes before starting new-version processes
  (and vice versa on rollback) on any shared root or `AGENT_BUS_TS_HOME`, or
  use isolated roots **and** isolated `AGENT_BUS_TS_HOME` directories. Never
  unlink an active sibling `.lock` file.
- `packages/` manifests and `SHA256SUMS` are regenerated on the host that
  runs `npm test`/`bin/build.ts`; expect diffs across platforms.
- No real-host adapter profiles were added; decoders remain synthetic.

## Verification

On macOS (darwin arm64, Node v24.23.0): `npm run check` clean (154 TypeScript files
audited), `npm test` **281/281 pass** (~299s). Linux pinned-runtime behavior is
intended to be unchanged; re-run `npm test` on Linux x86-64 / Node v24.22.3
before relying on that.
