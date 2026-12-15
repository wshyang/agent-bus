# Configure the approved-root allowlist
Type: grilling
Status: resolved
Blocked by: none
Phase: 1

## Question
Where does the operator's approved-root allowlist for pack sources live, who may edit it (human-only per spec trust rules), and what is in it by default?

## Answer
Decided 2026-12-15 by wayfinder loop (drafter + adversarial arbiter, clean contexts) at 52ebcd2. Canonical form per ticket 34's answer.

Options weighed: L1 directory-as-allowlist (status quo `<home>/pack-sources/`; no editable list, no human gate, unwritable from sandbox); L2 `packSources` key in `<home>/settings.json`; L3 kernel state row via owner-scope registry op (adds an op surface ticket 37 must rule on, no extra trust); L4 env var or flag (agent-controlled, rejected).

Attacks that landed: L2 inside settings.json breaks extension loading (strict schema, ext/load.ts:119; writer :637 writes only `{extensions}`, so every extensions toggle would erase the list). Deferring project-tree approval would re-baseline resolved ticket 21 Q5.

Locked:
- Location: separate file `<home>/pack-sources.json`, own strict schema, 0600 write-temp-then-rename (pattern of ext/load.ts:631-642). `<home>` comes from `extensionHome()` realpathed, not raw env/homedir (context.ts:183).
- Entries: `{path, project}`; `project` required, `*` explicit for all projects. Matched against the attested `Caller.project` (domain.ts:195-201), same check style as `manifestProjectOk`. This realises 21 Q5 (attested session's project tree) as an operator-declared tree per project; no new binding field.
- Editor: owner-kind front door only (`pack-source add|remove|list`, pattern bin/bus.ts:302). No registry op, no MCP tool. Human-only means operator-token possession (DESIGN.md:9).
- Defaults: empty list. Bus-owned `<root>/artifacts` and `<root>/context-packs` approved by construction. Fixed `<home>/pack-sources` dir dropped (update tests/ext-packs.test.ts:162-376).
- Sandboxed agents' $TMPDIR files are refused because TMPDIR is not an approved root. Accepted: inline stage-artifact covers <= 8192 bytes; larger sources come from an operator-declared project tree.
- 5.10 acceptance (outside the sandbox, both modes): no file -> <home>/pack-sources file rejected; /tmp-spelled path under an approved root accepted; case variant, intermediate symlink (either spelling), symlink escape, firmlink prefix, hardlinked file all refused; entry for project P refused for caller in project Q; `*` entry accepted; non-owner `pack-source add` gets "operator required"; no MCP tool; dev:ino change between lstat and open fails create.

Residual risks: same-UID process can edit pack-sources.json (accepted by DESIGN.md:9); `{path, project}` matching plausible, not executed.

## Reconciliation 2026-12-15 (pi second-opinion loop + neutral arbiter; supersedes conflicting lines above)
- `pack-source add` refuses `/` and any entry that contains or is inside the bus root or <home>.
- Precedence: bus-owned roots matched first (`find` picks the kind, context.ts:272-290). Operator roots allow any depth, files only.
- pack-sources.json read once per create, after lstat checks: isFile, nlink 1, uidOk, mode 0600, and <home> passes safeDir. Any failure refuses all operator roots.
- Home: today context.ts:182-183 reads raw env (the Locked line is a required change). If realpath fails, resolveHome falls back to the unresolved path (load.ts:378-382), so also require safeDir.
