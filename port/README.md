# agent-bus — TypeScript port (greenfield)

Greenfield port of the Python implementation in `../src/agent_bus` to
TypeScript, built to the same spec: the Python sources are the
specification, the `bus.db` schema (v14 on this branch) and the CLI
argv/`--json`/exit-code contract stay frozen
(`../openspec/changes/typescript-port-and-plugins/design.md` §3).

Rules for port code:

- Node >= 24, `node:sqlite` (`DatabaseSync`), **zero runtime dependencies**
  (dev-only tooling allowed later; nothing in `node_modules` at runtime).
- Erasable-syntax TS only (no enums/namespaces/parameter properties) —
  Node type-stripping executes `.ts` directly. Relative imports carry the
  `.ts` extension.
- Zero network imports/calls in core; subprocesses via `execFile` argv only.
- Exported names mirror the Python modules 1:1 (same function/error names)
  so the later test port is mechanical.

Status: cutover done. `bin/agent-bus` and `bin/skill-manager` are Node
launchers into `port/src/` (`cli.ts`, `skill_manager/cli.ts`); the Python
implementation in `../src/` is retained unmodified as reference/fallback —
to fall back, restore the Python launchers from git history.

Run/test: `node --test tests/test_*.ts` from `port/`, and the shipped
entry points via `../bin/agent-bus` (e.g. `../bin/agent-bus --version`).
